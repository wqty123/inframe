import assert from 'node:assert/strict';
import test from 'node:test';
import { SpatialObjectGraph } from '../src/spatial.js';

test('SpatialObjectGraph keeps stable ids and derives containment/directional relations', () => {
  const graph = new SpatialObjectGraph();
  graph.updateFromCandidates([
    { id: 'uia:1:window', kind: 'uia.window', label: 'PDF', box: { x: 0, y: 0, width: 800, height: 600 } },
    { id: 'uia:1:figure', kind: 'uia.image', label: 'Figure 1', box: { x: 100, y: 100, width: 120, height: 80 } },
    { id: 'uia:1:caption', kind: 'uia.text', label: '图 1', box: { x: 100, y: 190, width: 120, height: 24 } },
  ], 1000);
  const figure = graph.get('uia:1:figure');
  assert.equal(figure?.relations.insideOf, 'uia:1:window');
  assert.equal(figure?.relations.below, 'uia:1:caption');
  assert.equal(graph.listActive(2000).length, 3);
});

test('SpatialObjectGraph tracks overlay objects across local paint updates', () => {
  const graph = new SpatialObjectGraph();
  const base = {
    op: 'upsert' as const,
    id: 'annotation',
    rect: { x: 10, y: 10, width: 100, height: 30 },
    kind: 'callout' as const,
    content: 'first',
  };
  graph.updateFromPaint(base, 1000);
  graph.updateFromPaint({ ...base, content: 'renamed' }, 2000);
  const object = graph.get('overlay:annotation');
  assert.equal(object?.label, 'renamed');
  assert.equal(object?.firstSeenTs, 1000);
  graph.updateFromPaint({ op: 'remove', id: 'annotation' }, 3000);
  assert.equal(graph.get('overlay:annotation'), undefined);
});

test('gaze confidence 0.25 flows adapter to resolveFocus end-to-end (issue #66)', async () => {
  const { AttentionEngine, ExternalGazeStreamAdapter } = await import('../src/attention.js');
  const engine = new AttentionEngine();
  const adapter = new ExternalGazeStreamAdapter({ engine, screen: { width: 2560, height: 1600 } });
  const ts = Date.now();
  for (let i = 0; i < 30; i++) {
    adapter.pushSample({ tsMs: ts - 1000 + i * 33, xNorm: 0.5, yNorm: 0.5, confidence: 0.25, sourceSigmaPx: 40 });
  }
  const focus = engine.resolveFocus(ts, [{
    id: 'c1', kind: 'control', label: 'c1', box: { x: 1200, y: 720, width: 160, height: 80 }, prior: 0.5,
  }]);
  assert.ok(focus.gaze, 'gaze sample at confidence 0.25 must reach the engine');
  assert.equal(focus.resolvedCandidate?.id, 'c1');
});

test('active gaze beats a stationary mouse after stillness decay (issue #66)', async () => {
  const { AttentionEngine } = await import('../src/attention.js');
  const engine = new AttentionEngine();
  const ts = Date.now();
  // Mouse parked inside control A 4 seconds ago and never moved since.
  engine.ingest({ kind: 'pointer', x: 200, y: 200, ts: ts - 4000 });
  // Active confident gaze on control B right now.
  for (let i = 0; i < 20; i++) {
    engine.ingest({ kind: 'gaze', x: 1500, y: 800, confidence: 0.6, sigmaPx: 40, dwellMs: 300, ts: ts - 600 + i * 30 });
  }
  const focus = engine.resolveFocus(ts, [
    { id: 'mouse-control', kind: 'control', label: 'mouse', box: { x: 150, y: 150, width: 120, height: 100 }, prior: 0.5 },
    { id: 'gaze-control', kind: 'control', label: 'gaze', box: { x: 1450, y: 750, width: 120, height: 100 }, prior: 0.5 },
  ]);
  assert.equal(focus.resolvedCandidate?.id, 'gaze-control', 'stationary mouse must not outrank active gaze');
});
