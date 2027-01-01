/**
 * EyeTrax gaze sidecar integration (issue #65 locked selection).
 *
 * The upstream EyeTrax pipeline (MIT) runs as a python subprocess
 * (`native/win-layer1/scripts/eyetrax_sidecar.py`) and streams screen-space gaze as NDJSON.
 * All tracking math is upstream: MediaPipe-iris features, ridge regression to screen
 * pixels, Kalman smoothing, blink detection; fixation detection uses vendored EyeTrackLib
 * I-DT. This module only owns the subprocess lifecycle and event parsing — no gaze math.
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Writable, Readable } from 'node:stream';
import {
  GazeConsumerGate,
  GAZE_DROPOUT_CANCEL_PREFETCH_MS,
  GAZE_MIN_CONFIDENCE,
  type GazeGateOutput,
} from './multimodal-gates.js';
import type { Point } from './types.js';

/** Hard cap for one NDJSON stdout line (issue #106/#115): a runaway helper that
 * never emits a newline must not grow the runtime heap without bound. */
export const GAZE_MAX_STDOUT_LINE_BYTES = 1_048_576;

/** Confidence ceiling for off-screen samples (issue #138 proposal 16). The sidecar
 * reports off-screen predictions (raw point clamped to the desktop edge) with
 * confidence 0.2, just above the attention adapter's 0.18 quality gate, so without
 * a decay they could still open or extend a fixation. 0.15 matches the existing
 * layer1-client policy (pushExternalGazeSample) so both paths agree. */
export const OFF_SCREEN_CONFIDENCE_CAP = 0.15;

/** Pure confidence policy: only off-screen samples are decayed via a cap; on-screen
 * samples pass through unchanged and the cap is idempotent. */
export function decayOffScreenConfidence(confidence: number, offScreen: boolean): number {
  if (typeof confidence !== 'number' || !Number.isFinite(confidence)) return 0;
  const bounded = Math.max(0, confidence);
  return offScreen ? Math.min(bounded, OFF_SCREEN_CONFIDENCE_CAP) : bounded;
}

/** Strict numeric parser: only actual finite numbers pass (no Number(null/''/false)=0 coercion). */
function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export interface GazeStdoutScan {
  /** Complete, trimmed, non-empty lines in arrival order. */
  lines: string[];
  /** Trailing partial line to carry into the next chunk (at most maxLineBytes). */
  remainder: string;
  /** Count of complete or partial lines dropped for exceeding maxLineBytes. */
  oversizedLinesDropped: number;
  /** True when the remainder was dropped and scanning resumes at the next newline. */
  discardingOversizedLine: boolean;
}

/**
 * Scan one decoded stdout chunk with an index cursor (issue #138 proposal 16).
 * Joining the previous trailing partial line happens once, and complete lines are
 * sliced out by cursor instead of re-slicing the whole remaining buffer per line
 * (which was O(n^2) for a large NDJSON chunk). Only the trailing partial line is
 * retained as `remainder`. Lines longer than maxLineBytes are dropped without
 * parsing; an incomplete oversized remainder is dropped and scanning resumes
 * after the next newline.
 */
export function scanGazeStdoutChunk(
  buffer: string,
  chunk: string,
  discardingOversizedLine: boolean,
  maxLineBytes = GAZE_MAX_STDOUT_LINE_BYTES,
): GazeStdoutScan {
  const safeMaxLineBytes = typeof maxLineBytes === 'number' && Number.isFinite(maxLineBytes) && maxLineBytes >= 0
    ? Math.min(Math.floor(maxLineBytes), GAZE_MAX_STDOUT_LINE_BYTES)
    : GAZE_MAX_STDOUT_LINE_BYTES;
  const text = buffer + chunk;
  let cursor = 0;
  let discarding = discardingOversizedLine;
  let oversizedLinesDropped = 0;
  const lines: string[] = [];
  for (;;) {
    const newline = text.indexOf('\n', cursor);
    if (newline < 0) break;
    const start = cursor;
    cursor = newline + 1;
    if (discarding) {
      // Resume after the newline that terminates the previously dropped line.
      discarding = false;
      continue;
    }
    if (newline - start > safeMaxLineBytes) {
      oversizedLinesDropped += 1;
      continue;
    }
    const line = text.slice(start, newline).trim();
    if (line) lines.push(line);
  }
  let remainder = discarding ? '' : text.slice(cursor);
  if (!discarding && remainder.length > safeMaxLineBytes) {
    remainder = '';
    discarding = true;
    oversizedLinesDropped += 1;
  }
  return { lines, remainder, oversizedLinesDropped, discardingOversizedLine: discarding };
}

export interface GazeSidecarSample {
  tsMs: number;
  xNorm: number;
  yNorm: number;
  confidence: number;
  sourceSigmaPx: number;
  /** True when the raw prediction fell outside the virtual desktop and was
   * clamped — calibration drift signal, consumers may discount the sample. */
  offScreen?: boolean;
}

export interface SidecarFixation {
  startMs: number;
  endMs: number;
  cx: number;
  cy: number;
  durMs: number;
}

export interface GazeSidecarOptions {
  pythonExe: string;
  scriptPath: string;
  cameraIndex?: number;
  width?: number;
  height?: number;
  onSample: (sample: GazeSidecarSample) => void;
  onFixation?: (fixation: SidecarFixation) => void;
  onBlink?: (tsMs: number) => void;
  onStatus?: (state: string, detail?: Record<string, unknown>) => void;
  onError?: (message: string) => void;
  /** #374 P-5: optional gated gaze stream (confidence < 0.65 pointer fallback, OneEuro, >200ms dropout cancel). */
  onGatedSample?: (gated: GazeGateOutput, raw: GazeSidecarSample) => void;
  minConfidence?: number;
  dropoutCancelMs?: number;
}

export class GazeSidecar {
  private child: ChildProcessByStdio<Writable, Readable, Readable> | null = null;
  private buffer = '';
  private discardingOversizedLine = false;
  /** Delayed-kill fallback armed by stop(); cleared when its child exits so no
   * timer outlives the process it belongs to (and none can hit a later child). */
  private killTimer: ReturnType<typeof setTimeout> | null = null;
  private killTimerChild: ChildProcessByStdio<Writable, Readable, Readable> | null = null;
  private screenWidth = 0;
  private screenHeight = 0;
  private readonly gazeGate: GazeConsumerGate;

  constructor(private readonly options: GazeSidecarOptions) {
    this.gazeGate = new GazeConsumerGate(
      options.minConfidence ?? GAZE_MIN_CONFIDENCE,
      options.dropoutCancelMs ?? GAZE_DROPOUT_CANCEL_PREFETCH_MS,
    );
  }

  /** Update the pointer fallback coordinates consumed when gaze confidence < 0.65. */
  updatePointerFallback(point: Point): void {
    this.gazeGate.updatePointerFallback(point);
  }

  /** PID of the spawned python sidecar, for lifecycle registration with the daemon's
   * connection-scoped Job Object (issue #68: kernel-level reaping, zero zombies). */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  start(): void {
    if (this.child) return;
    const args = [this.options.scriptPath];
    if (this.options.cameraIndex !== undefined) args.push('--camera', String(this.options.cameraIndex));
    if (this.options.width) args.push('--width', String(this.options.width));
    if (this.options.height) args.push('--height', String(this.options.height));
    const child = spawn(this.options.pythonExe, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }) as unknown as ChildProcessByStdio<Writable, Readable, Readable>;
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      // A stale child that emits buffered stdout after stop()/start() must never
      // append to the replacement child's partial-line state or emit samples.
      if (this.child !== child) return;
      const scan = scanGazeStdoutChunk(this.buffer, chunk, this.discardingOversizedLine);
      this.buffer = scan.remainder;
      this.discardingOversizedLine = scan.discardingOversizedLine;
      for (let i = 0; i < scan.oversizedLinesDropped; i += 1) {
        this.options.onError?.(`gaze sidecar stdout line exceeded ${GAZE_MAX_STDOUT_LINE_BYTES} bytes; dropped`);
      }
      for (const line of scan.lines) this.handleLine(line);
    });
    let errBuf = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      errBuf = (errBuf + chunk).slice(-2000);
    });
    child.on('exit', (code) => {
      this.clearKillTimer(child);
      // A stopped child can exit after start() has already spawned its
      // replacement: only the current child may clear the slot and stream
      // state, otherwise a stale exit would wipe the new child's partial line.
      if (this.child === child) {
        this.child = null;
        this.resetStreamState();
      }
      this.options.onError?.(`gaze sidecar exited with code ${code}${errBuf ? `: ${errBuf.trim().slice(-300)}` : ''}`);
    });
    child.on('error', (err) => {
      // A stale child's late error must not clobber a replacement child or its
      // buffered stream state. Only the current child owns lifecycle cleanup.
      if (this.child === child) {
        this.clearKillTimer(child);
        this.child = null;
        this.resetStreamState();
      }
      this.options.onError?.(`gaze sidecar spawn failed: ${err.message}`);
    });
  }

  /** Drop buffered partial stdout and oversized-line discard state so a restarted
   * sidecar cannot prepend half a line to its first legal NDJSON event. */
  private resetStreamState(): void {
    this.buffer = '';
    this.discardingOversizedLine = false;
  }

  /** Clear the delayed-kill fallback (optionally only when it belongs to child). */
  private clearKillTimer(child?: ChildProcessByStdio<Writable, Readable, Readable>): void {
    if (this.killTimer === null) return;
    if (child !== undefined && this.killTimerChild !== child) return;
    clearTimeout(this.killTimer);
    this.killTimer = null;
    this.killTimerChild = null;
  }

  stop(): void {
    const child = this.child;
    this.child = null;
    this.resetStreamState();
    if (!child) return;
    // Only one fallback timer is tracked; release any previous child's timer so
    // a stop/start/stop cycle cannot leave an orphaned handle behind.
    this.clearKillTimer();
    // Prefer the sidecar's own stdin-EOF watchdog so shutdown is graceful; the
    // daemon's connection-scoped Job Object is the kernel-level hard guarantee on
    // Windows, and the delayed kill only covers a noncompliant helper. No legacy
    // synchronous powershell/WMI scan belongs on this latency-sensitive path (#68).
    if (!child.stdin.destroyed && child.stdin.writable && !child.stdin.writableEnded) {
      child.stdin.end();
    }
    // Give the stdin-EOF watchdog a realistic startup grace window: on a loaded
    // machine spawn + first event-loop turn can exceed 250ms, and killing sooner
    // masks the graceful exit code with a forced-termination null. The full test
    // suite (parallel Node workers) has shown 1.5s is still too tight; this fallback
    // is only for noncompliant helpers — the Job Object is the hard guarantee.
    const killTimer = setTimeout(() => {
      if (this.killTimer === killTimer) {
        this.killTimer = null;
        this.killTimerChild = null;
      }
      child.kill();
    }, 5_000);
    this.killTimer = killTimer;
    this.killTimerChild = child;
    killTimer.unref();
  }

  get running(): boolean {
    return this.child !== null;
  }

  private handleLine(line: string): void {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (event === null || typeof event !== 'object' || Array.isArray(event)) return;
    const type = event.type;
    if (type === 'status') {
      const screenWidth = finiteNumber(event.screenWidth);
      if (screenWidth !== undefined && Number.isInteger(screenWidth) && screenWidth > 0) this.screenWidth = screenWidth;
      const screenHeight = finiteNumber(event.screenHeight);
      if (screenHeight !== undefined && Number.isInteger(screenHeight) && screenHeight > 0) this.screenHeight = screenHeight;
      const state = typeof event.state === 'string' && event.state.length > 0 ? event.state : 'unknown';
      this.options.onStatus?.(state, event);
      return;
    }
    if (type === 'gaze') {
      const tsMs = finiteNumber(event.tsMs);
      const xNorm = finiteNumber(event.xNorm);
      const yNorm = finiteNumber(event.yNorm);
      const rawConfidence = event.confidence === undefined ? 1 : finiteNumber(event.confidence);
      if (tsMs === undefined || tsMs < 0 || xNorm === undefined || xNorm < 0 || xNorm > 1
        || yNorm === undefined || yNorm < 0 || yNorm > 1
        || rawConfidence === undefined || rawConfidence < 0 || rawConfidence > 1) return;
      // DPI-adaptive uncertainty + offScreen passthrough (issue #85): the fixed
      // 60px sigma disconnected the error radius from physical pixels on 4K/200%
      // screens, and the offScreen flag was dropped even though the sidecar
      // already computes it honestly.
      const sigmaPx = Math.round(60 * Math.max(1, this.screenHeight / 1080));
      const offScreen = typeof event.offScreen === 'boolean' ? event.offScreen : undefined;
      // Off-screen (clamped) predictions are calibration drift: decay confidence
      // below the attention quality gate so they never trigger focus (#138).
      const confidence = decayOffScreenConfidence(rawConfidence, offScreen === true);
      const sample: GazeSidecarSample = {
        tsMs,
        xNorm,
        yNorm,
        confidence,
        sourceSigmaPx: sigmaPx,
        ...(offScreen !== undefined ? { offScreen } : {}),
      };
      this.options.onSample(sample);
      if (this.options.onGatedSample) {
        const pxX = this.screenWidth > 0 ? xNorm * this.screenWidth : xNorm;
        const pxY = this.screenHeight > 0 ? yNorm * this.screenHeight : yNorm;
        const gated = this.gazeGate.ingest({ x: pxX, y: pxY, confidence, tsMs });
        this.options.onGatedSample(gated, sample);
      }
      return;
    }
    if (type === 'blink') {
      const tsMs = finiteNumber(event.tsMs);
      // Reject missing/NaN timestamps instead of leaking them into attention timing (#106/#115).
      if (tsMs === undefined || tsMs < 0) return;
      this.options.onBlink?.(tsMs);
      return;
    }
    if (type === 'fixation') {
      const startMs = finiteNumber(event.startMs);
      const endMs = finiteNumber(event.endMs);
      const cx = finiteNumber(event.cx);
      const cy = finiteNumber(event.cy);
      const durMs = finiteNumber(event.durMs);
      if (startMs === undefined || endMs === undefined || cx === undefined || cy === undefined || durMs === undefined
        || startMs < 0 || endMs < startMs || cx < 0 || cy < 0 || durMs < 0) return;
      this.options.onFixation?.({ startMs, endMs, cx, cy, durMs });
    }
  }
}
