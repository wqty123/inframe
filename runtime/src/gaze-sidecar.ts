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
}

export class GazeSidecar {
  private child: ChildProcessByStdio<Writable, Readable, Readable> | null = null;
  private buffer = '';
  private discardingOversizedLine = false;
  private screenWidth = 0;
  private screenHeight = 0;

  /** Hard cap for one NDJSON stdout line (issue #106/#115): a runaway helper that
   * never emits a newline must not grow the runtime heap without bound. */
  private static readonly MAX_STDOUT_LINE_BYTES = 1_048_576;

  constructor(private readonly options: GazeSidecarOptions) {}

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
      this.buffer += chunk;
      if (this.discardingOversizedLine) {
        const newline = this.buffer.indexOf('\n');
        if (newline < 0) {
          this.buffer = '';
          return;
        }
        this.buffer = this.buffer.slice(newline + 1);
        this.discardingOversizedLine = false;
      }
      for (;;) {
        const newline = this.buffer.indexOf('\n');
        if (newline < 0) break;
        if (newline > GazeSidecar.MAX_STDOUT_LINE_BYTES) {
          // Complete but oversized line: drop it without JSON-parsing or retaining it.
          this.buffer = this.buffer.slice(newline + 1);
          this.options.onError?.(`gaze sidecar stdout line exceeded ${GazeSidecar.MAX_STDOUT_LINE_BYTES} bytes; dropped`);
          continue;
        }
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (line) this.handleLine(line);
      }
      if (this.buffer.length > GazeSidecar.MAX_STDOUT_LINE_BYTES) {
        // Drop the incomplete oversized line and discard everything until the next
        // newline so subsequent valid events can still be parsed.
        this.buffer = '';
        this.discardingOversizedLine = true;
        this.options.onError?.(`gaze sidecar stdout line exceeded ${GazeSidecar.MAX_STDOUT_LINE_BYTES} bytes; dropped`);
      }
    });
    let errBuf = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      errBuf = (errBuf + chunk).slice(-2000);
    });
    child.on('exit', (code) => {
      this.child = null;
      this.options.onError?.(`gaze sidecar exited with code ${code}${errBuf ? `: ${errBuf.trim().slice(-300)}` : ''}`);
    });
    child.on('error', (err) => {
      this.child = null;
      this.options.onError?.(`gaze sidecar spawn failed: ${err.message}`);
    });
  }

  stop(): void {
    const child = this.child;
    this.child = null;
    if (!child) return;
    // Prefer the sidecar's own stdin-EOF watchdog so shutdown is graceful; the
    // daemon's connection-scoped Job Object is the kernel-level hard guarantee on
    // Windows, and the delayed kill only covers a noncompliant helper. No legacy
    // synchronous powershell/WMI scan belongs on this latency-sensitive path (#68).
    child.stdin.end();
    // Give the stdin-EOF watchdog a realistic startup grace window: on a loaded
    // machine spawn + first event-loop turn can exceed 250ms, and killing sooner
    // masks the graceful exit code with a forced-termination null. The full test
    // suite (parallel Node workers) has shown 1.5s is still too tight; this fallback
    // is only for noncompliant helpers — the Job Object is the hard guarantee.
    const killTimer = setTimeout(() => child.kill(), 5_000);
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
    const type = event.type;
    if (type === 'status') {
      if (typeof event.screenWidth === 'number' && Number.isFinite(event.screenWidth)) this.screenWidth = event.screenWidth;
      if (typeof event.screenHeight === 'number' && Number.isFinite(event.screenHeight)) this.screenHeight = event.screenHeight;
      this.options.onStatus?.(String(event.state ?? 'unknown'), event);
      return;
    }
    if (type === 'gaze') {
      const tsMs = Number(event.tsMs);
      const xNorm = Number(event.xNorm);
      const yNorm = Number(event.yNorm);
      const confidence = Number(event.confidence ?? 1);
      if (![tsMs, xNorm, yNorm, confidence].every(Number.isFinite)) return;
      // DPI-adaptive uncertainty + offScreen passthrough (issue #85): the fixed
      // 60px sigma disconnected the error radius from physical pixels on 4K/200%
      // screens, and the offScreen flag was dropped even though the sidecar
      // already computes it honestly.
      const sigmaPx = Math.round(60 * Math.max(1, this.screenHeight / 1080));
      this.options.onSample({
        tsMs,
        xNorm,
        yNorm,
        confidence,
        sourceSigmaPx: sigmaPx,
        ...(event.offScreen !== undefined ? { offScreen: Boolean(event.offScreen) } : {}),
      });
      return;
    }
    if (type === 'blink') {
      const tsMs = Number(event.tsMs);
      // Reject missing/NaN timestamps instead of leaking them into attention timing (#106/#115).
      if (!Number.isFinite(tsMs)) return;
      this.options.onBlink?.(tsMs);
      return;
    }
    if (type === 'fixation') {
      const startMs = Number(event.startMs);
      const endMs = Number(event.endMs);
      const cx = Number(event.cx);
      const cy = Number(event.cy);
      const durMs = Number(event.durMs);
      if (![startMs, endMs, cx, cy, durMs].every(Number.isFinite)) return;
      this.options.onFixation?.({ startMs, endMs, cx, cy, durMs });
    }
  }
}
