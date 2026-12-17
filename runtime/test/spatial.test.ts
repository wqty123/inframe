import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SpatialObjectGraph, iou } from '../src/spatial.js';
import type { SceneCandidate } from '../src/index.js';

const charts: readonly SceneCandidate[] = [
  { id: 'uia-1', kind: 'chart', label: 'Q1 收入', box: { x: 20, y: 40, width: 60, height: 40 } },
  { id: 'uia-2', kind: 'chart', label: 'Q2 收入', box: { x: 100, y: 40, width: 60, height: 40 } },
  { id: 'uia-3', kind: 'chart', label: 'Q3 收入', box: { x: 180, y: 40, width: 60, height: 40 } },
  { id: 'uia-4', kind: 'chart', label: 'Q4 收入', box: { x: 260, y: 40, width: 60, height: 40 } },
];

describe('P3 spatial object graph — stable ids and 3-round local editing', () => {
  it('keeps object ids across re-observation and resolves spatial selectors', () => {
    const graph = new SpatialObjectGraph();
    const first = graph.ingest(charts);
    assert.deepEqual(first.added, ['obj-1', 'obj-2', 'obj-3', 'obj-4']);
    assert.equal(first.updated.length, 0);

    const moved = charts.map((c) => ({ ...c, box: { ...c.box, x: c.box.x + 3 } }));
    const second = graph.ingest(moved);
    assert.deepEqual(second.added, []);
    assert.deepEqual(second.updated.sort(), ['obj-1', 'obj-2', 'obj-3', 'obj-4']);
    assert.equal(graph.get('obj-2')!.box.x, 103);
    assert.equal(iou(charts[1]!.box, moved[1]!.box) >= 0.5, true);

    assert.deepEqual(graph.resolve({ kind: 'kind', value: 'chart' }).map((o) => o.id), ['obj-1', 'obj-2', 'obj-3', 'obj-4']);
    assert.equal(graph.resolve({ kind: 'point', x: 115, y: 60 })[0]!.id, 'obj-2');
    assert.equal(graph.resolve({ kind: 'selector', selector: 'leftmost', matchKind: 'chart' })[0]!.id, 'obj-1');
    assert.equal(graph.resolve({ kind: 'selector', selector: 'center', matchKind: 'chart' })[0]!.id, 'obj-3');
    const topology = graph.topology('obj-2')!;
    assert.equal(topology.center.x, 133);
    const directions = topology.neighbors.map((n) => n.direction);
    assert.ok(directions.includes('left') && directions.includes('right'), directions.join(','));
  });

  it('handles layout -> rename -> recolor without changing target ids', () => {
    const graph = new SpatialObjectGraph();
    graph.ingest(charts);
    const ids = graph.resolve({ kind: 'kind', value: 'chart' }).map((o) => o.id);
    graph.setGroup(ids, 'charts');

    // Round 1: "把所有图表排成心形" — layout only, ids stable.
    const arranged = graph.arrange(ids, 'heart', { x: 0, y: 200, width: 320, height: 200 });
    assert.deepEqual(arranged.map((o) => o.id), ids);
    assert.equal(graph.snapshot().every((o) => o.groupId === 'charts'), true);
    assert.equal(arranged.some((o) => o.box.y !== 40), true);
    assert.equal(
      new Set(arranged.map((o) => `${o.box.x}:${o.box.y}`)).size,
      arranged.length,
      'heart layout must place every chart on a distinct point',
    );

    // Round 2: "图表名字都改成中文" — text mutation on an existing id.
    const middle = graph.resolve({ kind: 'selector', selector: 'center', matchKind: 'chart' })[0]!;
    const renamed = graph.rename(middle.id, '收入趋势');
    assert.equal(renamed.id, middle.id);
    assert.equal(graph.get(middle.id)!.text, '收入趋势');
    assert.equal(graph.get(middle.id)!.box.x, middle.box.x, 'rename must not move the object');

    // Round 3: "把中间的图标换成白色" — style-only local update.
    const recolored = graph.recolor(middle.id, '#ffffff');
    assert.equal(recolored.id, middle.id);
    assert.equal(graph.get(middle.id)!.style.fill, '#ffffff');
    assert.equal(graph.get(ids[0]!)!.style.fill, undefined, 'other objects stay untouched');
    assert.equal(graph.forget([middle.id]), 1);
    assert.equal(graph.resolve({ kind: 'id', id: middle.id }).length, 0);
  });
});
