import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AttentionEngine, IdtFixationDetector } from '../src/attention.js';
import { InframeRuntime } from '../src/bridge.js';
import { InMemoryRecallLedger, openSqliteRecallLedger } from '../src/ledger.js';
import { OverlaySurfaceManager } from '../src/overlay.js';
import { SpatialObjectGraph } from '../src/spatial.js';
import { InMemorySpatialLayerFS, openSqliteSpatialLayerFS } from '../src/spatial-layerfs.js';
import { InteractionTraceRecorder } from '../src/trace.js';
import type { PaintOp } from '../src/types.js';

const rect = { x: 10, y: 10, width: 40, height: 20 };
const upsert = (id: string, content: string): PaintOp => ({
  op: 'upsert', id, rect, kind: 'callout', content,
});

test('overlay applyFast merges rich delta/ready fields and recycles expired streams (#93/#102/#105)', () => {
  const overlay = new OverlaySurfaceManager();
  const evicted: string[] = [];
  overlay.onEvict((id) => evicted.push(id));
  overlay.applyFast({ op: 'begin', streamId: 's1', rect, kind: 'callout', content: 'a' }, 100);
  overlay.applyFast({
    op: 'delta', streamId: 's1', contentDelta: 'b',
    quizDeck: { questions: [{ question: 'q', options: [{ id: 'a', label: 'A' }] }] },
    chart: { chartType: 'bar', series: [{ label: 'x', values: [1] }] },
    table: { columns: ['a'], rows: [['1']] },
    figure: { format: 'svg', content: '<svg/>' },
    liveSurface: { expression: 'x^2' },
    surfaceMode: 'replace_in_place',
    ttlMs: 1_000,
  } as unknown as PaintOp, 110);
  overlay.applyFast({ op: 'ready', streamId: 's1', surfaceMode: 'margin', ttlMs: 1_000 } as unknown as PaintOp, 120);
  const layer = overlay.get('s1');
  assert.equal(layer?.content, 'ab');
  assert.equal(layer?.surfaceMode, 'margin');
  assert.equal(layer?.liveSurface?.expression, 'x^2');
  assert.equal(layer?.quizDeck?.questions.length, 1);
  assert.equal(layer?.chart?.series.length, 1);
  assert.equal(layer?.table?.columns[0], 'a');
  assert.equal(layer?.figure?.format, 'svg');
  assert.equal(layer?.ttlMs, 1_000);
  assert.equal(overlay.activeStreams().length, 0);
  // TTL started at ready time (120), so 120 + 1000 remains until 1120.
  overlay.listActive(1_119);
  assert.ok(overlay.get('s1'));
  overlay.listActive(1_120);
  assert.equal(overlay.get('s1'), undefined);
  assert.deepEqual(evicted, ['s1']);
  assert.deepEqual(overlay.drainEvictions(), ['s1']);
});

test('overlay eviction backlog stays bounded (#105)', () => {
  const overlay = new OverlaySurfaceManager();
  for (let i = 0; i < 1_100; i += 1) {
    overlay.applyFast({ op: 'upsert', id: `ttl-${i}`, rect, kind: 'callout', content: 'x', ttlMs: 10 } as PaintOp, 0);
  }
  overlay.listActive(100);
  const drained = overlay.drainEvictions();
  assert.equal(drained.length <= 1_024, true);
  assert.equal(drained.at(-1), 'ttl-1099');
});

test('Spatial LayerFS summaries are clone-free, undo is bounded, and delta rich fields persist (#93/#105/#115)', () => {
  const store = new InMemorySpatialLayerFS(8);
  const host = { hostKey: 'h1' };
  store.applyFast(host, upsert('a', 'a'), 'main', 100);
  for (let i = 0; i < 40; i += 1) store.applyFast(host, upsert('a', `v${i}`), 'main', 101 + i);
  const summary = store.listStatusSummaries()[0];
  assert.equal(summary?.entryCount, 1);
  assert.equal(summary?.uncommittedCount, 8);
  assert.equal(summary?.rewindDepth, 8);
  assert.deepEqual(summary?.entries, []);
  assert.equal(store.rewind('h1', 'main', 8), true);
  const restored = store.status('h1', 'main')?.entries[0]?.op;
  assert.equal(restored?.op === 'upsert' && restored.content, 'v31');

  store.applyFast(host, { op: 'begin', streamId: 's2', rect, kind: 'callout', content: 'a' }, 'main', 200);
  store.applyFast(host, {
    op: 'delta', streamId: 's2', contentDelta: 'b',
    quizDeck: { questions: [{ question: 'q', options: [{ id: 'a', label: 'A' }] }] },
    chart: { chartType: 'line', series: [{ label: 'y', values: [2] }] },
    table: { columns: ['c'], rows: [['v']] },
    figure: { format: 'svg', content: '<svg/>' },
    liveSurface: { expression: 'sin(x)' },
    surfaceMode: 'replace_in_place',
    ttlMs: 5_000,
  } as unknown as PaintOp, 'main', 210);
  store.applyFast(host, { op: 'ready', streamId: 's2', contentDelta: 'c' } as unknown as PaintOp, 'main', 220);
  const streamed = store.status('h1', 'main')?.entries.find((entry) => entry.entryId === 's2')?.op;
  assert.equal(streamed?.op === 'upsert' && streamed.content, 'abc');
  assert.equal(streamed?.op === 'upsert' && streamed.liveSurface?.expression, 'sin(x)');
  assert.equal(streamed?.op === 'upsert' && streamed.surfaceMode, 'replace_in_place');
  assert.equal(streamed?.op === 'upsert' && streamed.ttlMs, 5_000);
  assert.equal(streamed?.op === 'upsert' && streamed.quizDeck?.questions.length, 1);
  assert.equal(streamed?.op === 'upsert' && streamed.chart?.chartType, 'line');
  assert.equal(streamed?.op === 'upsert' && streamed.table?.columns[0], 'c');
  assert.equal(streamed?.op === 'upsert' && streamed.figure?.format, 'svg');
});

test('SQLite Spatial LayerFS lazy-loads per host and syncs optimistic state cache (#105)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'inframe-audit127-spatial-'));
  const dbPath = path.join(dir, 'spatial.sqlite');
  try {
    const first = await openSqliteSpatialLayerFS(dbPath);
    first.applyFast({ hostKey: 'h1' }, upsert('n1', 'persisted'), 'main', 100);
    first.commit('h1', 'main', 'base', 110);
    assert.equal(first.updateStateOptimistic('h1', 'main', { v: 1 }, 0, 120)?.version, 1);
    first.close();
    const reopened = await openSqliteSpatialLayerFS(dbPath);
    assert.equal(reopened.listCommits('h1').length, 1);
    assert.equal(reopened.status('h1', 'main'), undefined);
    assert.equal(reopened.mount({ hostKey: 'h1' }, 'main', 200).entries.length, 1);
    assert.equal(reopened.readState<{ v: number }>('h1', 'main')?.version, 1);
    assert.equal(reopened.updateStateOptimistic('h1', 'main', { v: 2 }, 1, 130)?.version, 2);
    assert.equal(reopened.updateStateOptimistic('h1', 'main', { v: 9 }, 1, 131), null);
    assert.equal(reopened.readState<{ v: number }>('h1', 'main')?.state.v, 2);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('InMemoryRecallLedger caps capacity and SQLite ledger uses trigram/LIKE fallback, hot ring and index (#92/#111)', async () => {
  const memory = new InMemoryRecallLedger(3);
  for (let i = 0; i < 5; i += 1) memory.append({ ts: i, kind: 'observe', text: `t${i}` });
  assert.deepEqual(memory.query({ limit: 10 }).map((entry) => entry.text), ['t4', 't3', 't2']);

  const dir = mkdtempSync(path.join(tmpdir(), 'inframe-audit127-recall-'));
  const dbPath = path.join(dir, 'recall.sqlite');
  try {
    const ledger = await openSqliteRecallLedger(dbPath);
    ledger.append({ ts: 1, kind: 'observe', text: 'alpha' });
    ledger.append({ ts: 2, kind: 'observe', text: '微信消息' });
    // 2-char CJK query takes the parameterized LIKE fallback; 4-char uses trigram FTS.
    assert.equal(ledger.query({ text: '微信', limit: 10 }).length, 1);
    assert.equal(ledger.query({ text: '微信消息', limit: 10 }).length, 1);
    // kind-only query is served from the memory hot ring (DB opened empty).
    assert.equal(ledger.query({ kind: 'observe', limit: 10 }).length, 2);
    ledger.clear();
    assert.equal(ledger.query({ kind: 'observe', limit: 10 }).length, 0);
    ledger.close();
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    const index = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='recall_entries_kind_ts_id'").get();
    assert.ok(index);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('trace pins explicit interaction ids and never falls back to unrelated frames (#105/#121)', () => {
  const recorder = new InteractionTraceRecorder();
  recorder.beginCapture(1, 10, 1, 1_000);
  assert.equal(recorder.beginInteraction('u1'), true);
  recorder.beginCapture(2, 20, 2, 1_010);
  assert.equal(recorder.beginInteraction('u2'), true);
  assert.equal(recorder.annotateLatestModelTiming({ t_prefill: 7 }, undefined, 'u1'), true);
  assert.equal(recorder.recordDispatch(3, undefined, 'u1'), true);
  assert.equal(recorder.recordAppResponse(9, undefined, 'u1'), true);
  const traces = recorder.listRecent(4);
  const t1 = traces.find((trace) => trace.frameSeq === 1);
  const t2 = traces.find((trace) => trace.frameSeq === 2);
  assert.deepEqual([t1?.t_prefill, t1?.t_dispatch, t1?.t_app, t1?.complete], [7, 3, 9, true]);
  assert.equal(t2?.t_prefill, 0);
  assert.equal(t2?.complete, false);
  // No live pin: annotations are dropped instead of being written onto the newest frame.
  assert.equal(recorder.beginInteraction('u3'), true);
  assert.equal(recorder.recordAppResponse(1, undefined, 'u3'), true);
  assert.equal(recorder.annotateLatestModelTiming({ t_prefill: 99 }), false);
  assert.equal(recorder.recordDispatch(5), false);
  assert.equal(recorder.latest()?.t_prefill, 0);
  // Default timestamps come from the anchored monotonic clock (close to wall time).
  recorder.beginCapture(3, 30, 1);
  const fresh = recorder.latest();
  assert.equal(Math.abs((fresh?.updatedTs ?? 0) - Date.now()) < 60_000, true);
});

test('runInInteraction pins concurrent async interactions through AsyncLocalStorage (#105/#121)', async () => {
  const recorder = new InteractionTraceRecorder();
  recorder.beginCapture(1, 10, 1, 1_000);
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const first = recorder.runInInteraction('paint:a', async () => {
    recorder.beginInteraction();
    assert.equal(recorder.currentInteractionId(), 'paint:a');
    await gate;
    assert.equal(recorder.annotateLatestModelTiming({ t_prefill: 11 }), true);
    assert.equal(recorder.recordDispatch(4), true);
    assert.equal(recorder.recordAppResponse(9), true);
  });
  recorder.beginCapture(2, 20, 2, 1_010);
  const second = recorder.runInInteraction('paint:b', async () => {
    recorder.beginInteraction();
    assert.equal(recorder.currentInteractionId(), 'paint:b');
    await gate;
    assert.equal(recorder.annotateLatestModelTiming({ t_prefill: 22 }), true);
    assert.equal(recorder.recordDispatch(7), true);
    assert.equal(recorder.recordAppResponse(13), true);
  });
  release();
  await Promise.all([first, second]);
  const traces = recorder.listRecent(4);
  const t1 = traces.find((trace) => trace.frameSeq === 1);
  const t2 = traces.find((trace) => trace.frameSeq === 2);
  assert.deepEqual([t1?.t_prefill, t1?.t_dispatch, t1?.t_app, t1?.complete], [11, 4, 9, true]);
  assert.deepEqual([t2?.t_prefill, t2?.t_dispatch, t2?.t_app, t2?.complete], [22, 7, 13, true]);
  // Outside the async context the legacy pin is untouched and no implicit id leaks.
  assert.equal(recorder.currentInteractionId(), undefined);
  assert.equal(recorder.recordDispatch(5), false);
});

test('IdtFixationDetector is incremental and preserves centroid/duration/confidence (#95)', () => {
  const detector = new IdtFixationDetector(45, 100);
  const samples: Array<[number, number]> = [[100, 100], [110, 105], [105, 95], [300, 300]];
  let fix = null as ReturnType<IdtFixationDetector['push']>;
  samples.forEach(([x, y], index) => {
    const out = detector.push(x, y, 0.8, 1_000 + index * 50);
    if (out) fix = out;
  });
  assert.ok(fix);
  assert.equal(fix?.cx, 105);
  assert.equal(fix?.cy, 100);
  assert.equal(fix?.durationMs, 100);
  assert.equal(Math.abs((fix?.confidence ?? 0) - 0.8) < 1e-9, true);
  assert.equal(detector.flush(), null);

  const flushDetector = new IdtFixationDetector(45, 20);
  flushDetector.push(1, 1, 0.5, 0);
  flushDetector.push(2, 2, 0.7, 30);
  const flushed = flushDetector.flush();
  assert.equal(flushed?.cx, 1.5);
  assert.equal(flushed?.confidence, 0.6);
});

test('bindUtterance rejects expired utterances and observe shares one gaze trail (#103/#106)', () => {
  const engine = new AttentionEngine({ windowMs: 1_000, eyeVoiceLeadMs: 100 });
  engine.ingest({ kind: 'pointer', x: 10, y: 10, ts: 10_000 });
  assert.equal(engine.bindUtterance('stale', 5_000), null);
  assert.ok(engine.bindUtterance('fresh', 9_900));
  const trail = engine.gazeTrail(2_000, 10_000);
  const blockage = engine.detectCognitiveBlockage(10_000, trail);
  assert.equal(blockage.detected, false);
  assert.equal(blockage.regressionSaccades, 0);
});

test('SpatialObjectGraph directional relations are orientation-correct in all four axes (#116)', () => {
  const graph = new SpatialObjectGraph();
  graph.updateFromCandidates([
    { id: 'center', kind: 'ocr.word', label: 'center', box: { x: 100, y: 100, width: 20, height: 20 } },
    { id: 'left', kind: 'ocr.word', label: 'left', box: { x: 0, y: 100, width: 20, height: 20 } },
    { id: 'right', kind: 'ocr.word', label: 'right', box: { x: 200, y: 100, width: 20, height: 20 } },
    { id: 'above', kind: 'ocr.word', label: 'above', box: { x: 100, y: 0, width: 20, height: 20 } },
    { id: 'below', kind: 'ocr.word', label: 'below', box: { x: 100, y: 200, width: 20, height: 20 } },
  ], 1_000);
  const center = graph.get('center', 1_000);
  assert.equal(center?.relations.leftOf, 'left');
  assert.equal(center?.relations.rightOf, 'right');
  assert.equal(center?.relations.above, 'above');
  assert.equal(center?.relations.below, 'below');
});

test('SpatialObjectGraph get() prunes expired objects and hwnd snapshots evict only that window ghosts (#116)', () => {
  const graph = new SpatialObjectGraph(1_000);
  graph.updateFromCandidates([{ id: 'win-a:1', kind: 'uia.Button', label: 'a1', box: rect }], 1_000, 101);
  graph.updateFromCandidates([{ id: 'win-b:1', kind: 'uia.Button', label: 'b1', box: rect }], 1_000, 202);
  graph.updateFromCandidates([{ id: 'win-b:2', kind: 'uia.Button', label: 'b2', box: rect }], 2_000, 202);
  assert.equal(graph.get('win-b:1', 2_000), undefined);
  assert.ok(graph.get('win-a:1', 2_000));
  // Expired node is pruned by get() itself, without waiting for listActive().
  assert.equal(graph.get('win-a:1', 2_001), undefined);
  graph.evictHwnd(202);
  assert.equal(graph.listActive(2_001).some((object) => object.hwnd === 202), false);
});

test('runtime observe filters by lastSeenTs, resolves smallest-area gaze leaf, and paintFast returns compact ack (#93/#95/#106)', async () => {
  const rt = new InframeRuntime();
  await rt.start();
  try {
    rt.spatialObjects.updateFromCandidates([{ id: 'obj', kind: 'ocr.word', label: 'obj', box: rect }], 1_000);
    rt.spatialObjects.updateFromCandidates([{ id: 'obj', kind: 'ocr.word', label: 'obj', box: rect }], 2_000);
    const incremental = rt.observe({ sinceTs: 1_500, includeOverlays: false, viewMode: 'full' }, 2_000);
    assert.equal(incremental.spatialObjects?.some((object) => (object as { objectId?: string }).objectId === 'obj'), true);

    const leafRt = new InframeRuntime();
    await leafRt.start();
    try {
      leafRt.ingestSceneCandidates([
        { id: 'window', kind: 'uia.Window', label: 'Win', box: { x: 0, y: 0, width: 500, height: 500 } },
        { id: 'leaf', kind: 'uia.Button', label: 'Leaf', box: { x: 200, y: 200, width: 100, height: 100 } },
      ], 777);
      leafRt.attention.ingest({ kind: 'gaze', x: 250, y: 250, confidence: 0.9, sigmaPx: 20, dwellMs: 50, ts: 1_000 });
      const observed = leafRt.observe({ viewMode: 'full' }, 1_200);
      assert.equal(observed.gazePronouns?.[0]?.candidateId, 'leaf');
      const ack = leafRt.paintFast({ op: 'upsert', id: 'fast-card', rect, kind: 'callout', content: 'hi' }, 3_000);
      assert.equal(ack.ok, true);
      assert.equal(ack.id, 'fast-card');
      assert.equal(ack.rev > 0, true);
      assert.equal(ack.activeCount, 1);
      assert.deepEqual(Object.keys(ack).sort(), ['activeCount', 'id', 'ok', 'rev']);
      assert.equal(leafRt.overlay.get('fast-card')?.content, 'hi');
      assert.equal(leafRt.overlay.listActive(3_000).length, 1);
    } finally {
      await leafRt.stop();
    }

    const baseline = rt.latestVoiceEventStamp();
    const waiter = rt.waitForVoiceEvent(baseline, 50);
    rt.ingestVoiceEvents([{ text: 'hi', kind: 'transcript', startMs: 0, endMs: 0, isFinal: true }]);
    assert.equal(await waiter, true);
    assert.equal(rt.latestVoiceEventStamp() > baseline, true);
    assert.equal(rt.latestVoiceEventSeq(), rt.latestVoiceEventStamp());
  } finally {
    await rt.stop();
  }
});
