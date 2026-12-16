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
