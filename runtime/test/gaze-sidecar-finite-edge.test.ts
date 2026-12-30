import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GazeSidecar,
  GAZE_MAX_STDOUT_LINE_BYTES,
  decayOffScreenConfidence,
  scanGazeStdoutChunk,
} from '../src/gaze-sidecar.js';
import type { GazeSidecarSample, SidecarFixation } from '../src/gaze-sidecar.js';

interface SidecarSeams {
  handleLine(line: string): void;
  child: { stdout: { listeners(name: string): Array<(chunk: string) => void> } } | null;
  screenWidth: number;
  screenHeight: number;
}

function harness() {
  const samples: GazeSidecarSample[] = [];
  const fixations: SidecarFixation[] = [];
  const blinks: number[] = [];
  const statuses: Array<{ state: string; event: Record<string, unknown> }> = [];
  const sidecar = new GazeSidecar({
    pythonExe: 'unused',
    scriptPath: 'unused',
    onSample: (sample) => samples.push(sample),
    onFixation: (fixation) => fixations.push(fixation),
    onBlink: (tsMs) => blinks.push(tsMs),
    onStatus: (state, event) => statuses.push({ state, event: event ?? {} }),
  });
  const seams = sidecar as unknown as SidecarSeams;
  return { sidecar, seams, samples, fixations, blinks, statuses, send: (obj: unknown) => seams.handleLine(JSON.stringify(obj)) };
}

test('coercible empty/null/false/missing gaze fields never produce a ghost (0,0) sample', () => {
  const h = harness();
  const badEvents: unknown[] = [
    { type: 'gaze', tsMs: 1, xNorm: '', yNorm: '', confidence: 0.9 },
    { type: 'gaze', tsMs: 1, xNorm: null, yNorm: 0.5, confidence: 0.9 },
    { type: 'gaze', tsMs: 1, xNorm: 0.5, yNorm: null, confidence: 0.9 },
    { type: 'gaze', tsMs: 1, xNorm: false, yNorm: false, confidence: 0.9 },
    { type: 'gaze', tsMs: 1, yNorm: 0.5, confidence: 0.9 },
    { type: 'gaze', tsMs: 1, xNorm: 0.5, confidence: 0.9 },
    { type: 'gaze', xNorm: 0.5, yNorm: 0.5, confidence: 0.9 },
    { type: 'gaze', tsMs: '', xNorm: 0.5, yNorm: 0.5, confidence: 0.9 },
    { type: 'gaze', tsMs: null, xNorm: 0.5, yNorm: 0.5, confidence: 0.9 },
    { type: 'gaze', tsMs: false, xNorm: 0.5, yNorm: 0.5, confidence: 0.9 },
    { type: 'gaze', tsMs: 1, xNorm: '0.5', yNorm: 0.5, confidence: 0.9 },
    { type: 'gaze', tsMs: '1', xNorm: 0.5, yNorm: 0.5, confidence: 0.9 },
    { type: 'gaze', tsMs: 1, xNorm: 0.5, yNorm: 0.5, confidence: '' },
    { type: 'gaze', tsMs: 1, xNorm: 0.5, yNorm: 0.5, confidence: null },
    { type: 'gaze', tsMs: 1, xNorm: 0.5, yNorm: 0.5, confidence: false },
    { type: 'gaze', tsMs: 1, xNorm: 0.5, yNorm: 0.5, confidence: '0.9' },
  ];
  for (const event of badEvents) h.send(event);
  // Non-finite JSON literals are not valid JSON: must be rejected by the parser, not coerced.
  h.seams.handleLine('{"type":"gaze","tsMs":1,"xNorm":NaN,"yNorm":0.5,"confidence":0.9}');
  h.seams.handleLine('{"type":"gaze","tsMs":1,"xNorm":0.5,"yNorm":Infinity,"confidence":0.9}');
  assert.equal(h.samples.length, 0, 'no malformed gaze event may become a ghost sample');

  // Explicit numeric zeros are legitimate (never confuse them with coerced empty values).
  h.send({ type: 'gaze', tsMs: 0, xNorm: 0, yNorm: 0, confidence: 1 });
  assert.equal(h.samples.length, 1);
  assert.equal(h.samples[0]?.xNorm, 0);
  assert.equal(h.samples[0]?.yNorm, 0);
  assert.equal(h.samples[0]?.tsMs, 0);
  // Missing confidence keeps the documented default; malformed confidence does not.
  h.send({ type: 'gaze', tsMs: 2, xNorm: 0.25, yNorm: 0.75 });
  assert.equal(h.samples.length, 2);
  assert.equal(h.samples[1]?.confidence, 1);
});

test('gaze fields are finite-number-only and range-bounded; malformed offScreen is ignored safely', () => {
  const h = harness();
  const base = { type: 'gaze', tsMs: 1, xNorm: 0.5, yNorm: 0.5, confidence: 0.9 };
  for (const patch of [
    { tsMs: -1 }, { xNorm: -0.01 }, { xNorm: 1.01 }, { yNorm: -0.01 }, { yNorm: 1.01 },
    { confidence: -0.01 }, { confidence: 1.01 }, { confidence: Number.NaN as unknown as number },
  ]) h.send({ ...base, ...patch });
  assert.equal(h.samples.length, 0);
  assert.equal(decayOffScreenConfidence(Number.NaN, false), 0);
  assert.equal(decayOffScreenConfidence(Number.POSITIVE_INFINITY, true), 0);
  assert.equal(decayOffScreenConfidence(-1, false), 0);
  assert.equal(decayOffScreenConfidence(0.9, false), 0.9);
  assert.equal(decayOffScreenConfidence(0.9, true), 0.15);

  // A non-boolean offScreen value must not be coerced with Boolean('false') === true.
  h.send({ ...base, confidence: 0.9, offScreen: 'false' });
  assert.equal(h.samples.length, 1);
  assert.equal(h.samples[0]?.offScreen, undefined);
  assert.equal(h.samples[0]?.confidence, 0.9);
  h.send({ ...base, offScreen: true });
  assert.equal(h.samples[1]?.offScreen, true);
  assert.equal(h.samples[1]?.confidence, 0.15);
});

test('screen sizes, status, blink and fixation parsing reject malformed/timestamp-inverted events', () => {
  const h = harness();
  // Valid status sets integer screen dimensions.
  h.send({ type: 'status', state: 'tracking', screenWidth: 3840, screenHeight: 2160 });
  assert.equal(h.seams.screenWidth, 3840);
  assert.equal(h.seams.screenHeight, 2160);
  // Malformed sizes (empty string/null/false/zero/negative/fractional/overflow) leave prior values.
  for (const size of ['', null, false, 0, -1080, 1920.5, '3840']) {
    h.send({ type: 'status', state: 'tracking', screenWidth: size, screenHeight: size });
  }
  h.seams.handleLine('{"type":"status","screenWidth":Infinity}');
  assert.equal(h.seams.screenWidth, 3840);
  assert.equal(h.seams.screenHeight, 2160);
  assert.equal(h.statuses[0]?.state, 'tracking');
  h.send({ type: 'status', state: { bad: true } });
  assert.equal(h.statuses[h.statuses.length - 1]?.state, 'unknown');

  // Malformed JSON primitives must never throw in the data parser.
  for (const raw of ['null', '[]', '5', '"text"', '{']) h.seams.handleLine(raw);
  h.send({ type: 'gaze', tsMs: 1, xNorm: 0.5, yNorm: 0.5, confidence: 0.9 });
  assert.equal(h.samples.length, 1);
  assert.equal(h.samples[0]?.sourceSigmaPx, 120, 'screenHeight 2160 yields 120px sigma');

  // Blink accepting only non-negative finite numbers; null/false/'' are not zeros.
  for (const ts of ['', null, false, '12', -1]) h.send({ type: 'blink', tsMs: ts });
  assert.deepEqual(h.blinks, []);
  h.send({ type: 'blink', tsMs: 0 });
  h.send({ type: 'blink', tsMs: 12 });
  assert.deepEqual(h.blinks, [0, 12]);

  const validFixation = { type: 'fixation', startMs: 1, endMs: 8, cx: 960, cy: 540, durMs: 7 };
  const badFixations: unknown[] = [
    { ...validFixation, startMs: '' }, { ...validFixation, endMs: null }, { ...validFixation, cx: false },
    { ...validFixation, cy: '' }, { ...validFixation, durMs: '7' },
    { ...validFixation, startMs: -1 }, { ...validFixation, endMs: 0 }, { ...validFixation, cx: -1 },
    { ...validFixation, cy: -1 }, { ...validFixation, durMs: -1 },
    { startMs: 1, endMs: 8, cx: 960, cy: 540, durMs: 7 },
  ];
  for (const fixation of badFixations) h.send(fixation);
  assert.equal(h.fixations.length, 0, 'malformed fixation fields never get coerced into zeros');
  h.send(validFixation);
  assert.equal(h.fixations.length, 1);
  assert.deepEqual(h.fixations[0], { startMs: 1, endMs: 8, cx: 960, cy: 540, durMs: 7 });
});

test('stdout scan limit falls back/clamps for non-finite or out-of-range maxLineBytes', () => {
  const max = GAZE_MAX_STDOUT_LINE_BYTES;
  const oversized = 'x'.repeat(max + 1) + '\n';
  for (const limit of [Number.NaN, Number.POSITIVE_INFINITY, -1, max * 4]) {
    const scan = scanGazeStdoutChunk('', oversized, false, limit);
    assert.equal(scan.lines.length, 0, 'limit ' + String(limit));
    assert.equal(scan.oversizedLinesDropped, 1, 'limit ' + String(limit));
  }
  const normal = scanGazeStdoutChunk('', '{"ok":true}\n', false, Number.POSITIVE_INFINITY);
  assert.deepEqual(normal.lines, ['{"ok":true}']);
  const partial = scanGazeStdoutChunk('', 'y'.repeat(max + 1), false, Number.NaN);
  assert.equal(partial.remainder, '');
  assert.equal(partial.discardingOversizedLine, true);
  assert.equal(partial.oversizedLinesDropped, 1);
});

test('stale child stdout after stop/restart is ignored and repeated stop/start is idempotent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inframe-gaze-finite-edge-'));
  const scriptPath = join(dir, 'fake-sidecar.cjs');
  writeFileSync(scriptPath, "process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); setInterval(() => {}, 1000);");
  const samples: GazeSidecarSample[] = [];
  const sidecar = new GazeSidecar({
    pythonExe: process.execPath,
    scriptPath,
    onSample: (sample) => samples.push(sample),
  });
  const seams = sidecar as unknown as { child: { stdout: { emit(event: string, chunk: string): boolean } } | null };
  try {
    sidecar.start();
    sidecar.start();
    assert.equal(sidecar.running, true, 'repeated start is idempotent');
    const firstChild = seams.child!;
    sidecar.stop();
    sidecar.stop();
    assert.equal(sidecar.running, false, 'repeated stop is idempotent');
    const line = JSON.stringify({ type: 'gaze', tsMs: 1, xNorm: 0.5, yNorm: 0.5, confidence: 0.9 }) + '\n';
    firstChild.stdout.emit('data', line);
    assert.equal(samples.length, 0, 'a stopped child must not emit samples');

    sidecar.start();
    const second = seams.child!;
    assert.notEqual(second, firstChild);
    firstChild.stdout.emit('data', line);
    assert.deepEqual(samples, [], 'a stale child stdout must not pollute the replacement stream');
    sidecar.stop();
    assert.equal(sidecar.running, false);
    assert.equal(sidecar.pid, undefined);
  } finally {
    sidecar.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
