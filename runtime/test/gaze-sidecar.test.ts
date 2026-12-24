import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GazeSidecar } from '../src/gaze-sidecar.js';

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('EyeTrax gaze sidecar lifecycle', () => {
  it('keeps stdin open and parses status, gaze, fixation, and blink events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inframe-gaze-sidecar-'));
    const scriptPath = join(dir, 'fake-sidecar.cjs');
    writeFileSync(scriptPath, `
      process.stdin.resume();
      process.stdin.on('end', () => process.exit(0));
      const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
      emit({ type: 'status', state: 'tracking', screenWidth: 1920, screenHeight: 1080 });
      emit({ type: 'gaze', tsMs: 10, xNorm: 0.5, yNorm: 0.25, confidence: 0.9 });
      emit({ type: 'fixation', startMs: 1, endMs: 8, cx: 960, cy: 540, durMs: 7 });
      emit({ type: 'blink', tsMs: 12 });
      setInterval(() => {}, 1000);
    `);
    const statuses: string[] = [];
    const samples: Array<{ xNorm: number; yNorm: number; confidence: number }> = [];
    const fixations: Array<{ cx: number; cy: number }> = [];
    const blinks: number[] = [];
    const errors: string[] = [];
    const sidecar = new GazeSidecar({
      pythonExe: process.execPath,
      scriptPath,
      onSample: (sample) => samples.push(sample),
      onFixation: (fixation) => fixations.push(fixation),
      onBlink: (tsMs) => blinks.push(tsMs),
      onStatus: (state) => statuses.push(state),
      onError: (message) => errors.push(message),
    });
    try {
      sidecar.start();
      // Generous startup window: spawning a helper process on a loaded CI machine can
      // take well over 300ms before the first event arrives.
      for (let i = 0; i < 200 && (samples.length === 0 || fixations.length === 0 || blinks.length === 0); i += 1) {
        await wait(10);
      }
      assert.equal(sidecar.running, true, 'sidecar must stay alive when stdin is piped and held open');
      assert.deepEqual(statuses, ['tracking']);
      assert.equal(samples[0]?.xNorm, 0.5);
      assert.equal(samples[0]?.confidence, 0.9);
      assert.equal(fixations[0]?.cx, 960);
      assert.deepEqual(blinks, [12]);
      assert.deepEqual(errors, []);
    } finally {
      sidecar.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stop closes stdin so watchdog sidecars exit without an external reaper', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inframe-gaze-sidecar-stop-'));
    const scriptPath = join(dir, 'fake-sidecar.cjs');
    writeFileSync(scriptPath, `
      process.stdin.resume();
      process.stdin.on('end', () => process.exit(0));
      setInterval(() => {}, 1000);
    `);
    const errors: string[] = [];
    const sidecar = new GazeSidecar({
      pythonExe: process.execPath,
      scriptPath,
      onSample: () => {},
      onError: (message) => errors.push(message),
    });
    try {
      sidecar.start();
      assert.equal(sidecar.running, true);
      sidecar.stop();
      for (let i = 0; i < 600 && errors.length === 0; i += 1) {
        await wait(10);
      }
      assert.match(errors[0] ?? '', /exited with code 0/, 'stdin EOF must let the sidecar watchdog exit cleanly');
    } finally {
      sidecar.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never invokes the legacy synchronous PowerShell reaper', () => {
    const sourcePath = fileURLToPath(new URL('../../src/gaze-sidecar.ts', import.meta.url));
    const source = readFileSync(sourcePath, 'utf8');
    assert.equal(source.includes('spawnSync'), false);
    assert.equal(source.includes('Get-CimInstance'), false);
  });

  it('rejects non-finite blink/fixation fields and recovers after an oversized stdout line', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inframe-gaze-sidecar-hardening-'));
    const scriptPath = join(dir, 'fake-sidecar.cjs');
    writeFileSync(scriptPath, `
      process.stdin.resume();
      process.stdin.on('end', () => process.exit(0));
      const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
      emit({ type: 'blink', tsMs: 'NaN' });
      emit({ type: 'fixation', startMs: 1, endMs: 8, cx: 'oops', cy: 540, durMs: 7 });
      // Oversized line without a newline until the trailing marker.
      process.stdout.write('x'.repeat(1100000) + '\\n');
      emit({ type: 'blink', tsMs: 42 });
      setInterval(() => {}, 1000);
    `);
    const blinks: number[] = [];
    const fixations: Array<{ cx: number; cy: number }> = [];
    const errors: string[] = [];
    const sidecar = new GazeSidecar({
      pythonExe: process.execPath,
      scriptPath,
      onSample: () => {},
      onFixation: (fixation) => fixations.push(fixation),
      onBlink: (tsMs) => blinks.push(tsMs),
      onError: (message) => errors.push(message),
    });
    try {
      sidecar.start();
      for (let i = 0; i < 300 && blinks.length === 0; i += 1) {
        await wait(10);
      }
      assert.deepEqual(fixations, []);
      assert.deepEqual(blinks, [42]);
      assert.ok(errors.some((message) => /exceeded/.test(message)), `expected oversized-line error, got ${JSON.stringify(errors)}`);
    } finally {
      sidecar.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
