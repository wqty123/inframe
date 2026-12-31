import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { NewtypeRuntime } from '../src/bridge.js';
import { openSqliteSpatialLayerFS } from '../src/spatial-layerfs.js';
import type { PaintOp } from '../src/types.js';

function msSince(start: number): number {
  return Number((performance.now() - start).toFixed(3));
}

const dir = mkdtempSync(path.join(tmpdir(), 'newtype-spatial-bench-'));
try {
  const dbPath = path.join(dir, 'spatial.sqlite');
  const host = { hostKey: 'pdf:sha256:bench', fingerprint: 'bench' };
  const patch: PaintOp = {
    op: 'upsert',
    id: 'bench-note',
    rect: { x: 10, y: 10, width: 120, height: 40 },
    kind: 'callout',
    content: 'bench annotation',
  };

  const first = await openSqliteSpatialLayerFS(dbPath);
  first.apply(host, patch, 'main', 1000);
  first.commit(host.hostKey, 'main', 'bench', 1100);
  first.close();

  const openStart = performance.now();
  const reopened = await openSqliteSpatialLayerFS(dbPath);
  const openMs = msSince(openStart);
  const mountStart = performance.now();
  const mounted = reopened.mount(host, 'main', 1200);
  const mountMs = msSince(mountStart);
  reopened.close();

  const runtime = new NewtypeRuntime();
  await runtime.start();
  runtime.paint(patch, 1300);
  const moveStart = performance.now();
  runtime.paint({ ...patch, rect: { ...patch.rect, x: 20 } }, 1400);
  const moveMs = msSince(moveStart);
  const rewindStart = performance.now();
  runtime.rewindSpatialWorkspace('screen', 'main', 1, 1500);
  const rewindMs = msSince(rewindStart);
  await runtime.stop();

  console.log(JSON.stringify({
    openMs,
    mountMs,
    mountedEntries: mounted.entries.length,
    localMoveMs: moveMs,
    localRewindMs: rewindMs,
    meets: {
      mountUnder100ms: mountMs < 100,
      microOpUnder30ms: moveMs < 30 && rewindMs < 30,
    },
  }, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
