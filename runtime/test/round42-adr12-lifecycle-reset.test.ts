import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NewtypeRuntime,
  InMemoryRecallLedger,
  InMemorySpatialLayerFS,
  Layer1RuntimeConnector,
} from '../src/index.js';
import { PORTAL_REFRESH_STATE_MAX } from '../src/layer1-client.js';
import type {
  InputNackEvent,
  Layer1Rpc,
  NativeObserveResult,
  NativeSharedMemoryDescriptor,
  PaintOp,
  Rect,
  SceneCandidate,
  UiEvent,
  VoiceEvent,
} from '../src/index.js';

interface BridgeInternals {
  sceneCandidates: readonly SceneCandidate[];
  visualSamples: unknown[];
  speculativeContext: unknown;
  lastSceneHwnd: number | undefined;
  uiEvents: UiEvent[];
  voiceEvents: VoiceEvent[];
  inputNacks: InputNackEvent[];
  fieldRevs: Map<string, number>;
  fieldDigests: Map<string, string>;
  stateRev: number;
  overlayStateRevs: Map<string, unknown>;
  liveSurfaceBaselines: Map<string, unknown>;
  activeSpatialBranches: Map<string, string>;
  spatialHostByPaintId: Map<string, { hostKey: string; hwnd?: number }>;
  spatialHwndByHostKey: Map<string, number>;
  observeDiff: unknown;
  uiaDiffSnapshot: unknown;
  externalWindowActivity: unknown[];
  spatialSnapshotValue: unknown | null;
}

function bridgeInternals(rt: NewtypeRuntime): BridgeInternals {
  return rt as unknown as BridgeInternals;
}

const BOX: Rect = { x: 10, y: 20, width: 80, height: 30 };

test('round42 ADR-12 stop() -> start() resets bridge transient state, keeps ledger/LayerFS and treats the old sinceRev watermark as a full baseline', async () => {
  const ledger = new InMemoryRecallLedger();
  const layerFS = new InMemorySpatialLayerFS();
  const rt = new NewtypeRuntime({
    permissionMode: 'full_access',
    ledger,
    ownsLedger: false,
    spatialLayerFS: layerFS,
    ownsSpatialLayerFS: false,
  });
  await rt.start();
  const now = 50_000;
  try {
    rt.mountSpatialWorkspace({ hostKey: 'doc:round42', hwnd: 101 }, 'alt', now);
    rt.ingestSceneCandidates(
      [{ id: 'round42-old-node', kind: 'uia.Button', label: 'Old node', box: BOX }],
      101,
    );
    rt.paint({
      op: 'upsert',
      id: 'round42-old-card',
      rect: BOX,
      kind: 'callout',
      content: 'old card',
      anchor: {
        hwnd: 101,
        rect: BOX,
        coordinateSpace: 'clientPixels',
        hostKey: 'doc:round42',
      },
    }, now);
    rt.paint({
      op: 'upsert',
      id: 'round42-old-live',
      rect: BOX,
      kind: 'callout',
      content: 'old live',
      liveSurface: { expression: 'a*x', sliders: [{ id: 'a', min: 0, max: 1, value: 0.5 }] },
    }, now);
    rt.ingestUiEvents([{ cardId: 'round42-old-card', action: 'quiz_submit', selectedIds: ['a'], tsMs: now }]);
    rt.ingestVoiceEvents([{ text: 'old voice', kind: 'transcript', startMs: now, endMs: now, isFinal: true, emittedTsMs: now }]);
    rt.ingestInputNacks([{ seq: 1, tsMs: now, kind: 'key', reason: 'old nack' }]);
    rt.ingestExternalWindowActivity([{ hwnd: 101, reason: 'pointer_entered', tsMs: now }]);
    rt.ingestVisualSamples([{
      rect: BOX, marginPx: 2, backgroundRgb: [0, 0, 0], marginRgb: [255, 255, 255],
      contrast: 3, marginWhitespaceRatio: 0.5,
    }]);
    rt.ingestSpeculativeContext({
      source: 'local_zero_token', roi: BOX, warmedTs: now, gaze: { x: 1, y: 2 },
      candidates: [], ocrWords: [], visualSamples: [],
    });
    rt.traces.beginCapture(1, 10, 2, now);
    // Instantiate the CoW overlay snapshot store before the reset.
    assert.ok(rt.spatialSnapshots.objects.length > 0);

    // First observe (with showDiff) records a UIA diff baseline and the ledger entry.
    const baseline = rt.observe({ viewMode: 'full', intent: 'persist round42 ledger marker', showDiff: true }, now + 10);
    rt.ingestObserveDiff({ diffSupported: true, diffFallback: false, diffOccupation: 0.5 });
    const baseline2 = rt.observe({ viewMode: 'full', sinceRev: baseline.rev }, now + 12);
    // A one-shot external reminder that has not been consumed by an observe yet.
    rt.ingestExternalWindowActivity([{ hwnd: 101, reason: 'pointer_entered', tsMs: now + 13 }]);

    const internals = bridgeInternals(rt);
    const oldRev = rt.stateRevision;
    assert.ok(oldRev > 0);
    assert.ok(internals.uiEvents.length > 0);
    assert.ok(internals.voiceEvents.length > 0);
    assert.ok(internals.inputNacks.length > 0);
    assert.ok(internals.fieldRevs.size > 0);
    assert.ok(internals.fieldDigests.size > 0);
    assert.ok(internals.overlayStateRevs.size > 0);
    assert.ok(internals.liveSurfaceBaselines.size > 0);
    assert.ok(internals.activeSpatialBranches.size > 0);
    assert.ok(internals.spatialHostByPaintId.size > 0);
    assert.ok(internals.spatialHwndByHostKey.size > 0);
    assert.ok(internals.observeDiff !== undefined);
    assert.ok(internals.uiaDiffSnapshot !== undefined);
    assert.ok(internals.externalWindowActivity.length > 0);
    assert.ok(internals.spatialSnapshotValue !== null);
    assert.ok(rt.spatialObjects.listActive(now).length > 0);
    assert.ok(rt.latestSceneCandidates().length > 0);
    assert.ok((layerFS.status('doc:round42', 'alt')?.entries.length ?? 0) > 0);
    const recallBefore = rt.recall({ text: 'round42' }).length;
    assert.ok(recallBefore > 0);

    await rt.stop();

    // All transient fields are cleared by stop().
    assert.equal(internals.sceneCandidates.length, 0);
    assert.equal(internals.uiEvents.length, 0);
    assert.equal(internals.voiceEvents.length, 0);
    assert.equal(internals.inputNacks.length, 0);
    assert.equal(internals.fieldRevs.size, 0);
    assert.equal(internals.fieldDigests.size, 0);
    assert.equal(internals.stateRev, 0);
    assert.equal(internals.overlayStateRevs.size, 0);
    assert.equal(internals.liveSurfaceBaselines.size, 0);
    assert.equal(internals.activeSpatialBranches.size, 0);
    assert.equal(internals.spatialHostByPaintId.size, 0);
    assert.equal(internals.spatialHwndByHostKey.size, 0);
    assert.equal(internals.observeDiff, undefined);
    assert.equal(internals.uiaDiffSnapshot, undefined);
    assert.equal(internals.externalWindowActivity.length, 0);
    assert.equal(internals.spatialSnapshotValue, null);
    assert.equal(internals.visualSamples.length, 0);
    assert.equal(internals.speculativeContext, undefined);
    assert.equal(internals.lastSceneHwnd, undefined);
    assert.equal(rt.spatialObjects.listActive(now + 20).length, 0);
    assert.equal(rt.traces.latest(), undefined);
    // Persistent, externally owned stores survive stop().
    assert.equal(ledger.query({ text: 'round42' }).length, recallBefore);
    assert.ok((layerFS.status('doc:round42', 'alt')?.entries.length ?? 0) > 0);

    await rt.start();
    // The old watermark is numerically ahead of the fresh revision and must be
    // ignored (full baseline), so nothing from the previous session filters it.
    const after = rt.observe({ viewMode: 'full', sinceRev: oldRev }, now + 20);
    assert.equal(after.rev, 1);
    assert.deepEqual(after.uiEvents, []);
    assert.deepEqual(after.voiceEvents, []);
    assert.deepEqual(after.inputNacks, []);
    assert.deepEqual(after.spatialObjects, []);
    assert.deepEqual(after.visualSamples, []);
    assert.deepEqual(after.activeOverlays, []);
    assert.deepEqual(after.externalWindowActivity, []);
    assert.equal(rt.latestSceneCandidates().length, 0);
    assert.equal(rt.spatialObjects.listActive(now + 20).length, 0);
    assert.equal(rt.overlay.listActive(now + 20).length, 0);

    // The new session has its own revision baseline: a quiet delta is empty.
    const quiet = rt.observe({ viewMode: 'full', sinceRev: after.rev }, now + 21);
    assert.deepEqual(Object.keys(quiet).sort(), ['rev', 'ts', 'viewMode']);
    assert.equal(quiet.rev, after.rev);
    // Ledger / LayerFS still serve the new session.
    assert.equal(rt.recall({ text: 'round42' }).length, recallBefore);
    assert.ok((rt.spatialLayerFS.status('doc:round42', 'alt')?.entries.length ?? 0) > 0);
  } finally {
    await rt.stop();
    ledger.close();
  }
});

const ROI_DESCRIPTOR: NativeSharedMemoryDescriptor = {
  name: 'Local\\newtype-round42-adr12-roi', sizeBytes: 128, headerBytes: 64, width: 30, height: 40,
  originX: 10, originY: 20, format: 'bgra8', frameSeq: 1,
};

function emptyObserve(): NativeObserveResult {
  return { tsMs: 1, ocrWords: [], uia: [], hotkeyEvents: [], gazeSamples: [], asrWordEvents: [] };
}

function makeRpc(
  captureRoi: (roi: Rect, sourceHwnd?: number) => Promise<NativeSharedMemoryDescriptor>,
): Layer1Rpc {
  return {
    observe: async () => emptyObserve(),
    windowInfo: async (hwnd: number) => ({ hwnd, title: '', className: '', processId: 0 }),
    paint: async () => {},
    prepareAction: async () => 'token',
    previewAction: async () => {},
    commitAction: async () => {},
    rollbackAction: async () => {},
    aiStatus: async () => ({
      onnxLoaded: false, asrEnabled: false, asrRunning: false, visionEnabled: false, bufferedAsrEvents: 0,
    }),
    segmentPoint: async () => ({
      width: 8, height: 8, threshold: 0, predictedIou: 0, counts: [0, 1], foregroundPixels: 1,
    }),
    segmentPointShared: async () => ({ shared: ROI_DESCRIPTOR, predictedIou: 0, foregroundPixels: 1 }),
    captureRoi,
    detectElements: async () => [],
    shutdown: async () => {},
    close: () => {},
  };
}

function flushAsync(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

function portalOp(id: string, refreshMs = 100): PaintOp {
  return {
    op: 'upsert',
    id,
    rect: { x: 100, y: 120, width: 80, height: 60 },
    kind: 'image_patch',
    content: '',
    semantics: {
      role: 'portal',
      sourceRect: { x: 10, y: 20, width: 30, height: 40 },
      parameters: { refreshMs },
    },
  };
}

interface ConnectorPortalInternals {
  portalLastRefreshTs: Map<string, number>;
  portalCaptureFailureWarnTs: Map<string, number>;
  portalRefreshInFlight: Set<string>;
}

test('round42 ADR-12 portalLastRefreshTs prunes inactive ids, stays <=128, and close() clears both portal maps', async () => {
  const runtime = new NewtypeRuntime({ permissionMode: 'full_access' });
  await runtime.start();
  const realWarn = console.warn;
  console.warn = () => {};
  try {
    let fail = false;
    const connector = new Layer1RuntimeConnector(runtime, makeRpc(async () => {
      if (fail) throw new Error('E_OCCLUDED: source ROI unavailable');
      return ROI_DESCRIPTOR;
    }));
    const maps = connector as unknown as ConnectorPortalInternals;
    const syncAndFlush = async (): Promise<void> => {
      await connector.syncOnce(false);
      await flushAsync();
      await flushAsync();
    };

    await connector.paint(portalOp('round42:portal-a'));
    await connector.paint(portalOp('round42:portal-b'));
    await syncAndFlush();
    assert.equal(maps.portalLastRefreshTs.has('round42:portal-a'), true);
    assert.equal(maps.portalLastRefreshTs.has('round42:portal-b'), true);

    // Removing an active portal drops its refresh timestamp on the next refresh pass.
    await connector.paint({ op: 'remove', id: 'round42:portal-a' });
    await syncAndFlush();
    assert.equal(maps.portalLastRefreshTs.has('round42:portal-a'), false);
    assert.equal(maps.portalLastRefreshTs.has('round42:portal-b'), true);

    // Many active portals cannot grow the table beyond the hard bound.
    for (let i = 0; i < PORTAL_REFRESH_STATE_MAX + 2; i += 1) {
      await connector.paint(portalOp('round42:portal-bulk-' + i));
    }
    await syncAndFlush();
    assert.ok(maps.portalLastRefreshTs.size <= PORTAL_REFRESH_STATE_MAX);
    assert.equal(maps.portalLastRefreshTs.size, PORTAL_REFRESH_STATE_MAX);
    assert.equal(PORTAL_REFRESH_STATE_MAX, 128);

    // Populate the failure-warning throttle map through the real failure path.
    fail = true;
    await connector.paint(portalOp('round42:portal-fail'));
    await syncAndFlush();
    assert.equal(maps.portalCaptureFailureWarnTs.has('round42:portal-fail'), true);
    assert.equal(maps.portalLastRefreshTs.has('round42:portal-fail'), true);

    await connector.close();
    assert.equal(maps.portalLastRefreshTs.size, 0);
    assert.equal(maps.portalCaptureFailureWarnTs.size, 0);
    assert.equal(maps.portalRefreshInFlight.size, 0);
  } finally {
    console.warn = realWarn;
    await runtime.stop();
  }
});
