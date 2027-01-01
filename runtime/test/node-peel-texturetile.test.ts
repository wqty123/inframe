import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NewtypeRuntime,
  startNewtypeMcpHttpServer,
  t0TileFieldRegionStats,
  type BackdropSynthesisResult,
  type PaintImageSource,
  type Rect,
  type T0TileFieldSnapshot,
} from '../src/index.js';

function parseSseJson(text: string): any {
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  assert.ok(dataLine, 'missing SSE data line');
  return JSON.parse(dataLine.slice('data: '.length));
}

async function postMcp(url: string, body: unknown) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { res, text, json: res.status === 200 ? parseSseJson(text) : null };
}

let nextId = 0;
function actCall(action: unknown) {
  nextId += 1;
  return { jsonrpc: '2.0', id: nextId, method: 'tools/call', params: { name: 'newtype.act', arguments: { action } } };
}

function descriptorForRoi(roi: Rect): PaintImageSource {
  return {
    name: 'roi-test',
    sizeBytes: 64 + roi.width * roi.height * 4,
    headerBytes: 64,
    width: roi.width,
    height: roi.height,
    originX: roi.x,
    originY: roi.y,
    format: 'bgra8',
    frameSeq: 1,
  };
}

const TARGET = { x: 500, y: 300, width: 80, height: 40 };
const TARGET_ID = 'uia:4242:peel-target';

function addTarget(runtime: NewtypeRuntime): void {
  runtime.spatialObjects.updateFromCandidates([
    { id: TARGET_ID, kind: 'uia.button', label: 'peel target', box: TARGET },
  ], Date.now(), 4242);
}

/** 1024x768 T0 grid: the four tiles intersecting TARGET are all texture. */
const FIELD_COLS = 16;
const FIELD_ROWS = 12;
function tileFieldWithKinds(texture: boolean): T0TileFieldSnapshot {
  const kinds: Array<'flat' | 'texture'> = new Array(FIELD_COLS * FIELD_ROWS).fill('flat');
  if (texture) {
    for (const row of [4, 5]) {
      for (const col of [7, 8, 9]) kinds[row * FIELD_COLS + col] = 'texture';
    }
  }
  return { width: FIELD_COLS * 64, height: FIELD_ROWS * 64, tileSize: 64, kinds };
}

const TEXTURE_FIELD = tileFieldWithKinds(true);
const FLAT_FIELD = tileFieldWithKinds(false);

function patchResult(): BackdropSynthesisResult {
  const patch: PaintImageSource = {
    name: 'backdrop-patch-test', sizeBytes: 64 + 80 * 40 * 4, headerBytes: 64,
    width: 80, height: 40, originX: TARGET.x, originY: TARGET.y, format: 'bgra8', frameSeq: 1,
  };
  return { method: 'solid_median', width: 80, height: 40, rmse255: 0, inlierRate: 1, autocorrPeak: 0, elapsedUs: 12, shared: patch };
}

test('#374 node.peel derives textureTile=true from the ingested T0 TileField region stats', async () => {
  const runtime = new NewtypeRuntime({ bareObserveDesktopProbe: null });
  const captureCalls: Rect[] = [];
  const synthCalls: boolean[] = [];
  const handle = await startNewtypeMcpHttpServer(runtime, {
    captureRoi: async (roi: Rect): Promise<PaintImageSource> => { captureCalls.push(roi); return descriptorForRoi(roi); },
    synthesizeBackdrop: async (_image: PaintImageSource, _bbox: Rect, textureTile: boolean): Promise<BackdropSynthesisResult> => {
      synthCalls.push(textureTile);
      return patchResult();
    },
  });
  try {
    addTarget(runtime);
    runtime.ingestTileFieldStats(TEXTURE_FIELD);
    const stats = runtime.tileFieldStatsForRegion(TARGET);
    assert.ok(stats);
    assert.equal(stats.texture, 6);
    assert.equal(stats.totalTiles, 6);

    const result = await postMcp(handle.url, actCall({ id: 'peel-auto', kind: 'node.peel', summary: 'peel', payload: { nodeId: TARGET_ID } }));
    assert.equal(result.res.status, 200);
    const sc = result.json.result.structuredContent;
    assert.equal(sc.ok, true);
    assert.equal(sc.details.peeled, true);
    assert.equal(sc.details.textureTile, true);
    assert.equal(sc.details.textureTileSource, 't0_tile_field');
    assert.equal(sc.details.textureTileReason, 'T0_BACKGROUND_TEXTURE_DOMINANT');
    assert.deepEqual(synthCalls, [true]);
    // Derived texture path gets the full 128px context margin.
    assert.deepEqual(captureCalls, [{ x: 372, y: 172, width: 336, height: 296 }]);
    const painted = runtime.overlay.get('peel:' + TARGET_ID);
    assert.equal(painted?.op, 'upsert');
    if (painted?.op !== 'upsert') throw new Error('peel paint missing');
    assert.equal(painted.semantics?.parameters?.peelTextureTile, true);
    assert.equal(painted.semantics?.parameters?.peelTextureTileSource, 't0_tile_field');
  } finally {
    await handle.close();
    await runtime.stop();
  }
});

test('#374 node.peel keeps explicit true/false overrides and falls back when T0 stats are unavailable', async () => {
  const runtime = new NewtypeRuntime({ bareObserveDesktopProbe: null });
  const captureCalls: Rect[] = [];
  const synthCalls: boolean[] = [];
  const handle = await startNewtypeMcpHttpServer(runtime, {
    captureRoi: async (roi: Rect): Promise<PaintImageSource> => { captureCalls.push(roi); return descriptorForRoi(roi); },
    synthesizeBackdrop: async (_image: PaintImageSource, _bbox: Rect, textureTile: boolean): Promise<BackdropSynthesisResult> => {
      synthCalls.push(textureTile);
      return patchResult();
    },
  });
  try {
    addTarget(runtime);

    // 1) explicit false beats texture-dominant T0 stats and keeps the 8px ring path.
    runtime.ingestTileFieldStats(TEXTURE_FIELD);
    let result = await postMcp(handle.url, actCall({
      id: 'peel-explicit-false', kind: 'node.peel', summary: 'peel', payload: { nodeId: TARGET_ID, textureTile: false },
    }));
    let sc = result.json.result.structuredContent;
    assert.equal(sc.details.textureTile, false);
    assert.equal(sc.details.textureTileSource, 'explicit');
    assert.equal(synthCalls.at(-1), false);

    // 2) explicit alias true beats flat T0 stats and gets the 128px texture margin.
    runtime.ingestTileFieldStats(FLAT_FIELD);
    result = await postMcp(handle.url, actCall({
      id: 'peel-explicit-true', kind: 'node.peel', summary: 'peel', payload: { nodeId: TARGET_ID, isTextureTile: true },
    }));
    sc = result.json.result.structuredContent;
    assert.equal(sc.details.textureTile, true);
    assert.equal(sc.details.textureTileSource, 'explicit');
    assert.equal(synthCalls.at(-1), true);
    assert.deepEqual(captureCalls.at(-1), { x: 372, y: 172, width: 336, height: 296 });

    // 3) flat T0 stats without an override derive false via the T0 path.
    result = await postMcp(handle.url, actCall({ id: 'peel-flat', kind: 'node.peel', summary: 'peel', payload: { nodeId: TARGET_ID } }));
    sc = result.json.result.structuredContent;
    assert.equal(sc.details.textureTile, false);
    assert.equal(sc.details.textureTileSource, 't0_tile_field');
    assert.equal(sc.details.textureTileReason, 'T0_BACKGROUND_NOT_TEXTURE');
    assert.deepEqual(captureCalls.at(-1), { x: 492, y: 292, width: 96, height: 56 });

    // 4) clearing the T0 snapshot means unavailable -> safe fallback false, no pixel invented.
    runtime.ingestTileFieldStats(undefined);
    assert.equal(runtime.tileFieldStatsForRegion(TARGET), null);
    result = await postMcp(handle.url, actCall({ id: 'peel-fallback', kind: 'node.peel', summary: 'peel', payload: { nodeId: TARGET_ID } }));
    sc = result.json.result.structuredContent;
    assert.equal(sc.details.peeled, true);
    assert.equal(sc.details.textureTile, false);
    assert.equal(sc.details.textureTileSource, 'fallback');
    assert.equal(sc.details.textureTileReason, 'T0_TILE_FIELD_UNAVAILABLE');
    assert.equal(synthCalls.at(-1), false);
    assert.deepEqual(captureCalls.at(-1), { x: 492, y: 292, width: 96, height: 56 });
  } finally {
    await handle.close();
    await runtime.stop();
  }
});

test('#374 node.peel accepts a tileFieldStats provider, swallows provider failures, and reset clears T0 state', async () => {
  const runtime = new NewtypeRuntime({ bareObserveDesktopProbe: null });
  const synthCalls: boolean[] = [];
  let providerMode: 'texture' | 'throw' | 'null' = 'texture';
  const stats = t0TileFieldRegionStats(TEXTURE_FIELD, TARGET);
  assert.ok(stats);
  const handle = await startNewtypeMcpHttpServer(runtime, {
    captureRoi: async (roi: Rect): Promise<PaintImageSource> => descriptorForRoi(roi),
    synthesizeBackdrop: async (_image: PaintImageSource, _bbox: Rect, textureTile: boolean): Promise<BackdropSynthesisResult> => {
      synthCalls.push(textureTile);
      return patchResult();
    },
    tileFieldStats: () => {
      if (providerMode === 'throw') throw new Error('stats provider offline');
      if (providerMode === 'null') return null;
      return stats;
    },
  });
  try {
    addTarget(runtime);
    // Provider supplies stats even though runtime has no T0 snapshot.
    let result = await postMcp(handle.url, actCall({ id: 'peel-provider', kind: 'node.peel', summary: 'peel', payload: { nodeId: TARGET_ID } }));
    assert.equal(result.json.result.structuredContent.details.textureTile, true);
    assert.equal(result.json.result.structuredContent.details.textureTileSource, 't0_tile_field');

    // Provider failure must not break node.peel: fall back to textureTile=false / plane path.
    providerMode = 'throw';
    result = await postMcp(handle.url, actCall({ id: 'peel-provider-throws', kind: 'node.peel', summary: 'peel', payload: { nodeId: TARGET_ID } }));
    assert.equal(result.res.status, 200);
    assert.equal(result.json.result.structuredContent.ok, true);
    assert.equal(result.json.result.structuredContent.details.textureTile, false);
    assert.equal(result.json.result.structuredContent.details.textureTileSource, 'fallback');

    providerMode = 'null';
    result = await postMcp(handle.url, actCall({ id: 'peel-provider-null', kind: 'node.peel', summary: 'peel', payload: { nodeId: TARGET_ID } }));
    assert.equal(result.json.result.structuredContent.details.textureTile, false);

    // Runtime ingest is also cleared by resetTransientState (no stale T0 reuse).
    runtime.ingestTileFieldStats(TEXTURE_FIELD);
    assert.ok(runtime.tileFieldStatsForRegion(TARGET));
    runtime.resetTransientState();
    assert.equal(runtime.latestTileFieldStats(), undefined);
    assert.equal(runtime.tileFieldStatsForRegion(TARGET), null);
  } finally {
    await handle.close();
    await runtime.stop();
  }
});
