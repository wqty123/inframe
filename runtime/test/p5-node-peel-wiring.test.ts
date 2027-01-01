import test from 'node:test';
import assert from 'node:assert/strict';
import { NewtypeRuntime, startNewtypeMcpHttpServer } from '../src/index.js';
import type { BackdropSynthesisResult, PaintImageSource, Rect } from '../src/types.js';

function parseSseJson(text: string): any {
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  assert.ok(dataLine, `missing SSE data line in ${text}`);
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

test('P-5 node.peel captures the padded ROI, synthesizes and paints an image patch', async () => {
  const runtime = new NewtypeRuntime({ bareObserveDesktopProbe: null });
  const captureCalls: Rect[] = [];
  const synthCalls: Array<{ image: PaintImageSource; bbox: Rect; textureTile: boolean }> = [];
  const patch: PaintImageSource = { name: 'backdrop-patch-test', sizeBytes: 64 + 80 * 40 * 4, headerBytes: 64, width: 80, height: 40, originX: TARGET.x, originY: TARGET.y, format: 'bgra8', frameSeq: 1 };
  const handle = await startNewtypeMcpHttpServer(runtime, {
    captureRoi: async (roi: Rect): Promise<PaintImageSource> => { captureCalls.push(roi); return descriptorForRoi(roi); },
    synthesizeBackdrop: async (image: PaintImageSource, bbox: Rect, textureTile: boolean): Promise<BackdropSynthesisResult> => {
      synthCalls.push({ image, bbox, textureTile });
      return { method: 'solid_median', width: 80, height: 40, rmse255: 0, inlierRate: 1, autocorrPeak: 0, elapsedUs: 12, shared: patch };
    },
  });
  try {
    assert.equal(runtime.getState(), 'ACTIVE');
    addTarget(runtime);
    const result = await postMcp(handle.url, actCall({ id: 'peel-1', kind: 'node.peel', summary: '剥离', payload: { nodeId: TARGET_ID } }));
    assert.equal(result.res.status, 200);
    const sc = result.json.result.structuredContent;
    assert.equal(sc.ok, true);
    assert.equal(sc.details.peeled, true);
    assert.equal(sc.details.nodeId, TARGET_ID);
    assert.deepEqual(captureCalls, [{ x: 492, y: 292, width: 96, height: 56 }]);
    assert.equal(synthCalls.length, 1);
    assert.deepEqual(synthCalls[0]!.bbox, { x: 8, y: 8, width: 80, height: 40 });
    assert.equal(synthCalls[0]!.textureTile, false);
    assert.equal(synthCalls[0]!.image.originX, 492);
    const painted = runtime.overlay.get('peel:' + TARGET_ID);
    assert.equal(painted?.op, 'upsert');
    if (painted?.op !== 'upsert') throw new Error('peel paint missing');
    assert.equal(painted.kind, 'image_patch');
    assert.deepEqual(painted.rect, TARGET);
    assert.equal(painted.image?.name, 'backdrop-patch-test');
    assert.equal(painted.semantics?.role, 'annotation');
    assert.equal(painted.semantics?.parameters?.peelOf, TARGET_ID);
    assert.equal(painted.semantics?.parameters?.backdropMethod, 'solid_median');
  } finally {
    await handle.close();
    await runtime.stop();
  }
});

test('P-5 node.peel uses the 128px texture context and never fakes a ghost-slot image patch', async () => {
  const runtime = new NewtypeRuntime({ bareObserveDesktopProbe: null });
  const captureCalls: Rect[] = [];
  let seenTextureFlag = false;
  const handle = await startNewtypeMcpHttpServer(runtime, {
    captureRoi: async (roi: Rect): Promise<PaintImageSource> => { captureCalls.push(roi); return descriptorForRoi(roi); },
    synthesizeBackdrop: async (_image: PaintImageSource, _bbox: Rect, textureTile: boolean): Promise<BackdropSynthesisResult> => {
      seenTextureFlag = textureTile;
      return { method: 'ghost_slot_fallback', width: 80, height: 40, rmse255: 0, inlierRate: 0, autocorrPeak: 0, elapsedUs: 9 };
    },
  });
  try {
    addTarget(runtime);
    const result = await postMcp(handle.url, actCall({ id: 'peel-ghost', kind: 'node.peel', summary: '剥离', payload: { nodeId: TARGET_ID, textureTile: true } }));
    assert.equal(result.res.status, 200);
    const sc = result.json.result.structuredContent;
    assert.equal(sc.ok, true);
    assert.equal(sc.details.peeled, false);
    assert.equal(sc.details.reason, 'ghost_slot_fallback');
    assert.equal(seenTextureFlag, true);
    assert.deepEqual(captureCalls, [{ x: 372, y: 172, width: 336, height: 296 }]);
    assert.equal(runtime.overlay.get('peel:' + TARGET_ID), undefined);
  } finally {
    await handle.close();
    await runtime.stop();
  }
});

