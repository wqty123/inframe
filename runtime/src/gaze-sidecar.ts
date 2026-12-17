/**
 * OpenSeeFace gaze sidecar integration (issue #62 vendored-gaze architecture).
 *
 * The vendored upstream OpenSeeFace pipeline runs as a python subprocess
 * (`third_party/openseeface/gaze_sidecar.py`) and streams normalized pupil positions as
 * NDJSON. This module owns the subprocess lifecycle, parses the stream, applies the
 * deployment-local affine screen calibration (localization glue — the tracking math itself
 * is entirely upstream), and feeds the runtime {@link ExternalGazeStreamAdapter} with the
 * standard `{tsMs, xNorm, yNorm, confidence, sourceSigmaPx}` contract.
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { readFileSync } from 'node:fs';

export interface GazeSidecarSample {
  tsMs: number;
  xNorm: number;
  yNorm: number;
  confidence: number;
  sourceSigmaPx: number;
  right?: [number, number];
  left?: [number, number];
}

export interface AffineGazeCalibration {
  /** Maps camera-frame normalized pupil position to screen-normalized position. */
  a: number[];
  b: number[];
}

export interface GazeSidecarOptions {
  pythonExe: string;
  scriptPath: string;
  modelDir: string;
  cameraIndex?: number;
  width?: number;
  height?: number;
  /** Path to the JSON affine calibration file. Missing file = uncalibrated (pass-through). */
  calibrationPath?: string;
  onSample: (sample: GazeSidecarSample) => void;
  onError?: (message: string) => void;
}

export function loadAffineGazeCalibration(path: string): AffineGazeCalibration | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<AffineGazeCalibration>;
    if (Array.isArray(parsed.a) && Array.isArray(parsed.b) && parsed.a.length === 3 && parsed.b.length === 3) {
      return { a: parsed.a.map(Number), b: parsed.b.map(Number) };
    }
  } catch {
    // uncalibrated pass-through
  }
  return null;
}

export function applyAffine(calibration: AffineGazeCalibration | null, x: number, y: number): [number, number] {
  if (!calibration) {
    return [x, y];
  }
  const [a0, a1, a2] = [calibration.a[0] ?? 0, calibration.a[1] ?? 0, calibration.a[2] ?? 0];
  const [b0, b1, b2] = [calibration.b[0] ?? 0, calibration.b[1] ?? 0, calibration.b[2] ?? 0];
  const sx = a0 * x + a1 * y + a2;
  const sy = b0 * x + b1 * y + b2;
  return [Math.min(1, Math.max(0, sx)), Math.min(1, Math.max(0, sy))];
}

export class GazeSidecar {
  private child: ChildProcessByStdio<null, Readable, Readable> | null = null;
  private buffer = '';
  private calibration: AffineGazeCalibration | null = null;

  constructor(private readonly options: GazeSidecarOptions) {}

  start(): void {
    if (this.child) return;
    if (this.options.calibrationPath) {
      this.calibration = loadAffineGazeCalibration(this.options.calibrationPath);
    }
    const args = [
      this.options.scriptPath,
      '--models', this.options.modelDir,
      '--camera', String(this.options.cameraIndex ?? 0),
      '--width', String(this.options.width ?? 640),
      '--height', String(this.options.height ?? 480),
    ];
    const child = spawn(this.options.pythonExe, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    child.stdout.on('data', (chunk: Buffer) => this.onData(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      this.options.onError?.(chunk.toString('utf8').slice(0, 200));
    });
    child.on('exit', () => {
      this.child = null;
    });
  }

  stop(): void {
    const child = this.child;
    this.child = null;
    child?.kill('SIGTERM');
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    for (;;) {
      const nl = this.buffer.indexOf('\n');
      if (nl < 0) return;
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof frame.tsMs !== 'number' || typeof frame.xNorm !== 'number' || typeof frame.yNorm !== 'number') {
        continue; // ready/error frames
      }
      const [xNorm, yNorm] = applyAffine(this.calibration, frame.xNorm, frame.yNorm);
      this.options.onSample({
        tsMs: frame.tsMs,
        xNorm,
        yNorm,
        confidence: typeof frame.confidence === 'number' ? frame.confidence : 0,
        sourceSigmaPx: typeof frame.sourceSigmaPx === 'number' ? frame.sourceSigmaPx : 65,
        ...(Array.isArray(frame.right) ? { right: frame.right as [number, number] } : {}),
        ...(Array.isArray(frame.left) ? { left: frame.left as [number, number] } : {}),
      });
    }
  }
}
