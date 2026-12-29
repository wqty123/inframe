import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AttentionEngine,
  DEICTIC_PHRASE_MAX_CHARS,
  IdtFixationDetector,
  OneEuroFilter2D,
  RingBuffer,
  UIA_DIFF_MAX_NODES,
  UNIVERSAL_MCP_TOOL_NAMES,
  buildAttentionSpotlight,
  buildUiaDiffSnapshot,
  diffUiaSnapshots,
  estimateTokens,
} from '../src/index.js';
import type { FocusFrame, SceneCandidate } from '../src/index.js';

function uia(id: string, label: string, overrides: Partial<SceneCandidate> = {}): SceneCandidate {
  return {
    id, kind: 'uia.Button', label, text: label,
    box: { x: 40, y: 40, width: 20, height: 20 }, prior: 0.5,
    ...overrides,
  };
}

function focusAt(x: number, y: number): FocusFrame {
  return { ts: 1000, pointer: { x, y }, selection: null, gaze: null, resolvedCandidate: null, deicticRefs: [] };
}

test('OneEuroFilter2D rejects non-finite and non-increasing samples without poisoning filter state', () => {
  const filter = new OneEuroFilter2D();
  assert.equal(filter.filter(Number.NaN, 10, 1000), null);
  assert.equal(filter.filter(10, Number.POSITIVE_INFINITY, 1000), null);
  assert.equal(filter.filter(10, 10, Number.NaN), null);
  assert.equal(filter.filter(10, 10, Number.POSITIVE_INFINITY), null);
  // The rejected inputs left no NaN in the filter: the first valid sample initialises raw.
  assert.deepEqual(filter.filter(10, 10, 1000), { x: 10, y: 10 });
  const smoothed = filter.filter(20, 20, 1016);
  assert.ok(smoothed !== null);
  assert.ok(Number.isFinite(smoothed.x) && Number.isFinite(smoothed.y));
  // Zero dt and rolled-back timestamps fail closed without changing filter state.
  assert.equal(filter.filter(100, 100, 1016), null);
  assert.equal(filter.filter(100, 100, 1015), null);
  assert.equal(filter.filter(Number.NaN, 100, 1030), null);
  const continued = filter.filter(21, 21, 1032);
  assert.ok(continued !== null && Number.isFinite(continued.x) && Number.isFinite(continued.y));
  assert.ok(continued.x < 21, 'the rejected samples did not reset or poison smoothing');
  filter.reset();
  assert.deepEqual(filter.filter(50, 50, 1), { x: 50, y: 50 }, 'reset starts a fresh timestamp epoch');
});

test('IdtFixationDetector fails closed on non-finite samples and non-increasing timestamps', () => {
  const detector = new IdtFixationDetector(45, 100);
  assert.equal(detector.push(Number.NaN, 10, 0.9, 1000), null);
  assert.equal(detector.push(10, 10, 0.9, Number.NaN), null);
  assert.equal(detector.push(10, 10, 0.9, 1000), null, 'first accepted sample only opens the window');
  assert.equal(detector.push(11, 11, 0.9, 1000), null, 'zero dt is rejected');
  assert.equal(detector.push(11, 11, 0.9, 999), null, 'rolled-back ts is rejected');
  assert.equal(detector.push(10, 10, 0.9, 1010), null);
  assert.equal(detector.push(10, 10, 0.9, 1100), null);
  const fixation = detector.flush();
  assert.ok(fixation);
  assert.equal(fixation.durationMs, 100);
  assert.equal(fixation.cx, 10);
  assert.equal(fixation.cy, 10);
  assert.ok(Number.isFinite(fixation.confidence));
  // reverse-order / duplicate timestamps after a flush are still rejected.
  detector.flush();
  assert.equal(detector.push(10, 10, 0.9, 1100), null);
  assert.equal(detector.push(10, 10, 0.9, 1099), null);
  assert.equal(detector.push(10, 10, 0.9, 1110), null, 'new window after flush accepts a forward timestamp');
  detector.reset();
  assert.equal(detector.push(1, 1, 0.9, 1), null, 'reset begins a fresh timestamp epoch');
});

test('AttentionEngine drops malformed stream inputs and deictic ring stays bounded and timer-free', () => {
  const engine = new AttentionEngine({ windowMs: 1_000, eyeVoiceLeadMs: 0 });
  engine.ingest({ kind: 'pointer', x: Number.NaN, y: 5, ts: 1000 });
  assert.equal(engine.resolveFocus(1000).pointer, null, 'invalid pointer was not stored');
  engine.ingest({ kind: 'pointer', x: 10, y: 10, ts: 1100 });
  assert.deepEqual(engine.resolveFocus(1100).pointer, { x: 10, y: 10 });
  engine.ingest({ kind: 'gaze', x: 20, y: 20, confidence: 0.9, sigmaPx: 10, dwellMs: 0, ts: 1200 });
  engine.ingest({ kind: 'gaze', x: Number.NaN, y: 20, confidence: 0.9, sigmaPx: 10, dwellMs: 0, ts: 1250 });
  assert.equal(engine.resolveFocus(1250).gaze?.x, 20, 'invalid gaze did not overwrite the last good gaze');
  assert.equal(engine.bindUtterance('', 1200), null);
  assert.equal(engine.bindUtterance('   ', 1200), null);
  assert.equal(engine.bindUtterance('x'.repeat(DEICTIC_PHRASE_MAX_CHARS + 1), 1200), null);
  assert.ok(engine.bindUtterance('this', 1200));

  const big = new AttentionEngine({ windowMs: 1_000_000, eyeVoiceLeadMs: 0 });
  big.ingest({ kind: 'pointer', x: 1, y: 1, ts: 1_000_000 });
  for (let i = 0; i < 40; i += 1) assert.ok(big.bindUtterance('p' + i, 999_000 + i));
  const refs = big.resolveFocus(1_000_000).deicticRefs;
  assert.equal(refs.length, 32, 'deictic ring stays bounded at 32');
  assert.equal(refs.at(-1)?.phrase, 'p39');
  assert.equal(refs[0]?.phrase, 'p8');
  const ring = new RingBuffer<number>(4);
  for (let i = 0; i < 10; i += 1) ring.push(i);
  assert.equal(ring.size, 4);
  assert.deepEqual(ring.toArray(), [6, 7, 8, 9]);

  const originalSetTimeout = globalThis.setTimeout;
  let timers = 0;
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => { timers += 1; return originalSetTimeout(...args); }) as typeof setTimeout;
  try {
    const f = new OneEuroFilter2D();
    f.filter(1, 1, 1); f.filter(2, 2, 2);
    const d = new IdtFixationDetector();
    d.push(1, 1, 0.9, 1); d.push(1, 1, 0.9, 101);
    engine.ingest({ kind: 'pointer', x: 1, y: 1, ts: 1260 });
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
  assert.equal(timers, 0, 'attention primitives schedule no timers on idle paths');
});

test('buildUiaDiffSnapshot is deterministic with duplicate handles, malformed labels and oversized node lists', () => {
  const dup = [uia('h:1', 'first'), uia('h:1', 'second'), uia('h:0', 'zero')];
  const snap1 = buildUiaDiffSnapshot(dup);
  const snap2 = buildUiaDiffSnapshot(dup);
  assert.deepEqual(snap1, snap2);
  assert.deepEqual(snap1.map((node) => node.handle), ['h:0', 'h:1', 'h:1'], 'duplicates stay raw and handle-sorted');
  assert.deepEqual(snap1.filter((node) => node.handle === 'h:1').map((node) => node.label), ['first', 'second']);
  const diff = diffUiaSnapshots([uia('h:1', 'old')], [uia('h:1', 'first'), uia('h:1', 'second')]);
  assert.equal(diff.changeCount, 1);
  assert.equal(diff.changes[0]?.kind, 'changed');
  assert.equal(diff.changes[0]?.fields?.find((field) => field.field === 'label')?.after, 'second');

  const malformed = [
    { ...uia('m:1', 'x'), label: undefined as unknown as string },
    { ...uia('m:2', 'x'), label: null as unknown as string },
    { ...uia('m:3', 'x'), label: 42 as unknown as string },
  ];
  const malformedSnap = buildUiaDiffSnapshot(malformed);
  assert.deepEqual(malformedSnap.map((node) => node.label), ['', '', '42']);
  assert.equal(diffUiaSnapshots(malformed, malformed.map((candidate) => ({ ...candidate }))).changeCount, 0);
  assert.doesNotThrow(() => buildUiaDiffSnapshot([null as unknown as SceneCandidate, {} as unknown as SceneCandidate, { kind: 42 } as unknown as SceneCandidate]));

  const huge = Array.from({ length: 600 }, (_, i) => uia('uia:big:' + String(i).padStart(4, '0'), 'L' + i));
  const hugeSnap = buildUiaDiffSnapshot(huge);
  assert.equal(hugeSnap.length, UIA_DIFF_MAX_NODES);
  assert.equal(UIA_DIFF_MAX_NODES, 512);
  assert.deepEqual(buildUiaDiffSnapshot(huge), hugeSnap);
  assert.deepEqual(hugeSnap.map((node) => node.handle), hugeSnap.map((node) => node.handle).slice().sort());
  const mixed = [
    ...Array.from({ length: 20 }, (_, i) => uia('ocr:' + i, 'text', { kind: 'ocr.word' })),
    ...huge,
  ];
  assert.equal(buildUiaDiffSnapshot(mixed).length, UIA_DIFF_MAX_NODES, 'non-UIA prefix does not consume the cap');

  // Removed handles vanish from later snapshots; an unchanged diff emits nothing.
  const before = [uia('uia:1', 'A'), uia('uia:2', 'B')];
  const after = [uia('uia:1', 'A')];
  const removed = diffUiaSnapshots(before, after);
  assert.equal(removed.changeCount, 1);
  assert.equal(removed.changes[0]?.handle, 'uia:2');
  assert.equal(removed.changes[0]?.kind, 'removed');
  assert.equal(diffUiaSnapshots(after, after).changeCount, 0);
  assert.equal(JSON.stringify(removed).includes('uia:1'), false, 'unchanged handle is not retained in the diff');
});

test('three-ring spotlight bounds oversized candidate intake, dedupes handles and normalizes malformed labels', () => {
  const focus = focusAt(50, 50);
  const duplicates: SceneCandidate[] = [
    uia('dup', 'First Dup', { text: 'First' }),
    uia('dup', 'Second Dup', { text: 'Second' }),
  ];
  const spot = buildAttentionSpotlight({ focus, candidates: duplicates, tokenBudget: 400 });
  assert.equal(spot.fovea.controls.filter((control) => control.id === 'dup').length, 1);
  assert.equal(spot.fovea.controls.find((control) => control.id === 'dup')?.name, 'Second Dup');

  const malformed = [
    { ...uia('m:1', 'x'), label: undefined as unknown as string },
    { ...uia('m:2', 'x'), label: 7 as unknown as string },
  ];
  const malformedSpot = buildAttentionSpotlight({ focus, candidates: malformed, tokenBudget: 400 });
  assert.equal(malformedSpot.fovea.controls.find((control) => control.id === 'm:1')?.name, '');
  assert.equal(malformedSpot.fovea.controls.find((control) => control.id === 'm:2')?.name, '7');

  const filler: SceneCandidate[] = Array.from({ length: 1024 }, (_, i) => ({
    id: 'f' + i, kind: 'uia.Button', label: 'F' + i,
    box: { x: 2000 + i, y: 2000, width: 5, height: 5 },
  }));
  const lateTarget = uia('late-target', 'Late', { box: { x: 50, y: 50, width: 10, height: 10 } });
  const bounded = buildAttentionSpotlight({ focus, candidates: [...filler, lateTarget], tokenBudget: 400 });
  const ids = [
    ...bounded.fovea.controls.map((entry) => entry.id),
    ...bounded.fovea.texts.map((entry) => entry.id),
    ...bounded.parafovea.landmarks.map((entry) => entry.id),
  ];
  assert.equal(ids.includes('late-target'), false, 'candidate scan is capped at 1024 unique handles');
  assert.ok(estimateTokens(bounded) <= 400);

  const huge: SceneCandidate[] = Array.from({ length: 2000 }, (_, i) => ({
    id: 'b' + i, kind: 'uia.Button', label: 'B' + i,
    box: { x: 40 + (i % 10) * 2, y: 40 + Math.floor(i / 10) * 2, width: 8, height: 8 },
  }));
  const hugeSpot = buildAttentionSpotlight({ focus, candidates: huge, tokenBudget: 400 });
  assert.ok(estimateTokens(hugeSpot) <= 400);
  assert.equal(JSON.stringify(buildAttentionSpotlight({ focus, candidates: huge, tokenBudget: 400 })), JSON.stringify(hugeSpot));
  assert.deepEqual([...UNIVERSAL_MCP_TOOL_NAMES], [
    'inframe.observe', 'inframe.paint', 'inframe.act', 'inframe.recall',
  ]);
});
