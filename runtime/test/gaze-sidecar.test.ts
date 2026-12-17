import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
      for (let i = 0; i < 30 && (samples.length === 0 || fixations.length === 0 || blinks.length === 0); i += 1) {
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
});
