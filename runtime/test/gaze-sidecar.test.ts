import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GazeSidecar, OFF_SCREEN_CONFIDENCE_CAP, decayOffScreenConfidence, scanGazeStdoutChunk } from '../src/gaze-sidecar.js';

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

  it('scans a 1,000-line NDJSON chunk with an index cursor and keeps only the trailing partial line', () => {
    const lines = Array.from({ length: 1000 }, (_, i) => JSON.stringify({
      type: 'gaze',
      tsMs: i + 1,
      xNorm: 0.5,
      yNorm: 0.5,
      confidence: 0.9,
      pad: 'x'.repeat(128),
    }));
    const partial = '{"type":"blink","tsMs":1001}';
    const scan = scanGazeStdoutChunk('', lines.join('\n') + '\n' + partial, false);
    assert.equal(scan.lines.length, 1000);
    assert.equal(scan.remainder, partial);
    assert.equal(scan.oversizedLinesDropped, 0);
    assert.equal(scan.discardingOversizedLine, false);
    assert.equal((JSON.parse(scan.lines[0] ?? '{}') as { tsMs: number }).tsMs, 1);
    assert.equal((JSON.parse(scan.lines[999] ?? '{}') as { tsMs: number }).tsMs, 1000);
    const completed = scanGazeStdoutChunk(scan.remainder, '\n', scan.discardingOversizedLine);
    assert.equal(completed.lines.length, 1);
    assert.equal((JSON.parse(completed.lines[0] ?? '{}') as { tsMs: number }).tsMs, 1001);
    assert.equal(completed.remainder, '');
  });

  it('drops oversized complete or partial lines and resumes after the next newline', () => {
    const max = 64;
    assert.deepEqual(scanGazeStdoutChunk('', 'x'.repeat(max) + '\n', false, max).lines, ['x'.repeat(max)]);
    const oversized = scanGazeStdoutChunk('', 'x'.repeat(max + 1) + '\n', false, max);
    assert.deepEqual(oversized.lines, []);
    assert.equal(oversized.oversizedLinesDropped, 1);
    const partial = scanGazeStdoutChunk('', 'y'.repeat(max + 1), false, max);
    assert.equal(partial.remainder, '');
    assert.equal(partial.discardingOversizedLine, true);
    assert.equal(partial.oversizedLinesDropped, 1);
    const tail = scanGazeStdoutChunk(partial.remainder, 'still-oversized', partial.discardingOversizedLine, max);
    assert.equal(tail.remainder, '');
    assert.equal(tail.discardingOversizedLine, true);
    const resumed = scanGazeStdoutChunk(tail.remainder, 'tail\n{"ok":true}\n', tail.discardingOversizedLine, max);
    assert.deepEqual(resumed.lines, ['{"ok":true}']);
    assert.equal(resumed.remainder, '');
    assert.equal(resumed.discardingOversizedLine, false);
  });

  it('parses a 1,000-line NDJSON burst from one stdout write end to end', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inframe-gaze-sidecar-burst-'));
    const scriptPath = join(dir, 'fake-sidecar.cjs');
    const script = [
      'process.stdin.resume();',
      "process.stdin.on('end', () => process.exit(0));",
      'const out = [];',
      'for (let i = 0; i < 1000; i += 1) {',
      "  out.push(JSON.stringify({ type: 'gaze', tsMs: i + 1, xNorm: 0.5, yNorm: 0.5, confidence: 0.9, pad: 'x'.repeat(128) }));",
      '}',
      "process.stdout.write(out.join('\\n') + '\\n');",
      'setInterval(() => {}, 1000);',
    ].join('\n');
    writeFileSync(scriptPath, script);
    const samples: Array<{ tsMs: number; confidence: number }> = [];
    const errors: string[] = [];
    const sidecar = new GazeSidecar({
      pythonExe: process.execPath,
      scriptPath,
      onSample: (sample) => samples.push(sample),
      onError: (message) => errors.push(message),
    });
    try {
      sidecar.start();
      for (let i = 0; i < 600 && samples.length < 1000; i += 1) {
        await wait(10);
      }
      assert.equal(samples.length, 1000);
      assert.equal(samples[0]?.tsMs, 1);
      assert.equal(samples[999]?.tsMs, 1000);
      assert.equal(samples[999]?.confidence, 0.9);
      assert.deepEqual(errors, []);
    } finally {
      sidecar.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('decays off-screen confidence below the attention quality gate and leaves on-screen samples untouched', () => {
    assert.equal(decayOffScreenConfidence(0.9, false), 0.9);
    assert.equal(decayOffScreenConfidence(0.9, true), OFF_SCREEN_CONFIDENCE_CAP);
    assert.equal(decayOffScreenConfidence(0.2, true), OFF_SCREEN_CONFIDENCE_CAP);
    assert.equal(decayOffScreenConfidence(0.1, true), 0.1);
    assert.ok(OFF_SCREEN_CONFIDENCE_CAP < 0.18, 'off-screen samples must fail the 0.18 attention gate');
  });

  it('applies the off-screen confidence decay to parsed gaze events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inframe-gaze-sidecar-offscreen-'));
    const scriptPath = join(dir, 'fake-sidecar.cjs');
    const script = [
      'process.stdin.resume();',
      "process.stdin.on('end', () => process.exit(0));",
      "const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
      "emit({ type: 'gaze', tsMs: 1, xNorm: 0.25, yNorm: 0.5, confidence: 0.9 });",
      "emit({ type: 'gaze', tsMs: 2, xNorm: 0, yNorm: 0, confidence: 0.2, offScreen: true });",
      "emit({ type: 'gaze', tsMs: 3, xNorm: 0.5, yNorm: 0.5, confidence: 0.9, offScreen: false });",
      'setInterval(() => {}, 1000);',
    ].join('\n');
    writeFileSync(scriptPath, script);
    const samples: Array<{ tsMs: number; confidence: number; offScreen?: boolean }> = [];
    const sidecar = new GazeSidecar({
      pythonExe: process.execPath,
      scriptPath,
      onSample: (sample) => samples.push(sample),
    });
    try {
      sidecar.start();
      for (let i = 0; i < 300 && samples.length < 3; i += 1) {
        await wait(10);
      }
      assert.deepEqual(
        samples.map((sample) => [sample.tsMs, sample.confidence, sample.offScreen]),
        [[1, 0.9, undefined], [2, OFF_SCREEN_CONFIDENCE_CAP, true], [3, 0.9, false]],
      );
    } finally {
      sidecar.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
