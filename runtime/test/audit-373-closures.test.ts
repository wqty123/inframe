import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ActError,
  estimateTokens,
  Layer1RuntimeConnector,
  NewtypeRuntime,
  NewtypeSettingsStore,
  normalizeWindowThousandthsAction,
  openWindowsSharedMemory,
  physicalToWindowThousandths,
  readSharedMemorySeqlock,
  setEyetraxPythonProbeForTests,
  setSharedMemoryKernel32ApiForTests,
  SHARED_MEMORY_HEADER_BYTES,
  SHARED_MEMORY_MAGIC,
  SHARED_MEMORY_SEQLOCK_OFFSET,
  SHARED_MEMORY_VERSION,
  SPOTLIGHT_DEFAULT_TOKEN_BUDGET,
  startLayer1McpRuntime,
  validateWindowThousandthsAction,
  windowChangedReason,
  WORKING_STATE_KERNEL_MAX_TOKENS,
  WorkingStateKernel,
} from '../src/index.js';

function buildValidSharedBuffer(seqlock = 8, payloadBytes = 16): ArrayBuffer {
  const buf = new ArrayBuffer(SHARED_MEMORY_HEADER_BYTES + payloadBytes);
  const view = new DataView(buf);
  view.setUint32(0, SHARED_MEMORY_MAGIC, true);
  view.setUint32(4, SHARED_MEMORY_VERSION, true);
  view.setUint32(8, 2, true);
  view.setUint32(12, 2, true);
  view.setInt32(16, 0, true);
  view.setInt32(20, 0, true);
  view.setUint32(24, payloadBytes, true);
  view.setBigUint64(28, 7n, true);
  Atomics.store(new Uint32Array(buf, SHARED_MEMORY_SEQLOCK_OFFSET, 1), 0, seqlock);
  new Uint8Array(buf, SHARED_MEMORY_HEADER_BYTES, payloadBytes).fill(0x5a);
  return buf;
}

test('#373: openWindowsSharedMemory populates seqlock and readSharedMemorySeqlock uses Atomics.load', async (t) => {
  const backing = buildValidSharedBuffer(14, 16);
  setSharedMemoryKernel32ApiForTests({
    OpenFileMappingW: () => ({ handle: 1 }),
    MapViewOfFile: () => ({ addr: 2 }),
    view: () => backing,
    UnmapViewOfFile: () => 1,
    CloseHandle: () => 1,
  });
  t.after(() => setSharedMemoryKernel32ApiForTests(null));

  assert.equal(readSharedMemorySeqlock(backing), 14);
  const opened = await openWindowsSharedMemory({
    name: 'Local\\newtype-roi-test-s0-g1',
    sizeBytes: backing.byteLength,
    headerBytes: SHARED_MEMORY_HEADER_BYTES,
    width: 2,
    height: 2,
    originX: 0,
    originY: 0,
    format: 'bgra8',
    frameSeq: 7,
  });
  try {
    assert.equal(opened.seqlock, 14);
    assert.equal(opened.payload.byteLength, 16);
    assert.equal(opened.payload[0], 0x5a);
  } finally {
    opened.close();
  }
});

test('#373: default spotlight observe() clamps outer JSON envelope to <= 400 tokens when tokenBudget is omitted', async () => {
  const runtime = new NewtypeRuntime({ bareObserveDesktopProbe: null });
  await runtime.start();
  try {
    const hugeCandidates = Array.from({ length: 45 }, (_, idx) => ({
      id: `cand-${idx}`,
      kind: 'paragraph',
      label: `Long document paragraph ${idx}: ` + 'semantic desktop overlay context '.repeat(6),
      text: `Untrusted screen body ${idx}: ` + 'alpha beta gamma delta epsilon zeta '.repeat(8),
      box: { x: 100 + (idx % 5) * 40, y: 100 + Math.floor(idx / 5) * 30, width: 220, height: 24 },
    }));
    runtime.ingestSceneCandidates(hugeCandidates, 101);

    const spotlightRes = await runtime.observe({});
    const estimated = estimateTokens(spotlightRes);
    assert.ok(
      estimated <= SPOTLIGHT_DEFAULT_TOKEN_BUDGET,
      `default spotlight observe must stay <= ${SPOTLIGHT_DEFAULT_TOKEN_BUDGET} tokens, got ${estimated}`,
    );
    assert.equal(spotlightRes.envelopeTruncated, true);

    const fullRes = await runtime.observe({ viewMode: 'full' });
    assert.ok(
      estimateTokens(fullRes) > SPOTLIGHT_DEFAULT_TOKEN_BUDGET,
      'viewMode=full without tokenBudget remains unclamped',
    );
  } finally {
    await runtime.stop();
  }
});

test('#373: AttentionSignal union accepts scroll and scroll_hesitation and connector wires foreground scroll', async () => {
  const runtime = new NewtypeRuntime({ bareObserveDesktopProbe: null });
  await runtime.start();
  try {
    runtime.ingestAttentionSignal({ kind: 'scroll', ts: 1000, deltaY: 0.25 });
    runtime.ingestAttentionSignal({ kind: 'scroll_hesitation', ts: 1000, dwellMs: 2800 });
    const blockage = runtime.attention.detectCognitiveBlockage(3800);
    assert.equal(blockage.detected, true);
    assert.equal(blockage.source, 'scroll');

    // Also verify Layer1RuntimeConnector production wiring from foreground scroll ratios.
    const runtime2 = new NewtypeRuntime({ bareObserveDesktopProbe: null });
    await runtime2.start();
    let ratio = 0.1;
    let nowMs = 5000;
    const fakeRpc = {
      observe: async () => ({
        tsMs: nowMs,
        foregroundWindow: {
          hwnd: 777,
          title: 'Paper.pdf',
          processId: 12,
          clientX: 0,
          clientY: 0,
          clientWidth: 1200,
          clientHeight: 800,
          scrollXRatio: 0,
          scrollYRatio: ratio,
        },
        uia: [],
        ocrWords: [],
        hotkeyEvents: [],
        asrWordEvents: [],
      }),
      paint: async () => ({ ok: true }),
      windowInfo: async () => ({ hwnd: 777, title: 'Paper.pdf', processId: 12 }),
    };
    const connector = new Layer1RuntimeConnector(runtime2, fakeRpc as any, { gaze: false, reflexInk: false });
    await connector.syncOnce(false); // baseline
    ratio = 0.35;
    nowMs = 5100;
    await connector.syncOnce(false); // emits scroll
    nowMs = 5850;
    await connector.syncOnce(false); // >= 600ms stationary -> emits scroll_hesitation
    assert.ok(runtime2.attention.scrollHesitationDwellMs(7800) >= 2600);
    await runtime2.stop();
  } finally {
    await runtime.stop();
  }
});

test('#373: layer1-mcp skips EyeTrax Python probe when sidecar script does not exist', async (t) => {
  let probeCalls = 0;
  setEyetraxPythonProbeForTests(async () => {
    probeCalls += 1;
    return true;
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'newtype-audit-373-'));
  const prevScript = process.env.NEWTYPE_GAZE_SIDECAR_SCRIPT;
  process.env.NEWTYPE_GAZE_SIDECAR_SCRIPT = path.join(tmpDir, 'missing_eyetrax_sidecar.py');
  t.after(() => {
    setEyetraxPythonProbeForTests(null);
    if (prevScript === undefined) delete process.env.NEWTYPE_GAZE_SIDECAR_SCRIPT;
    else process.env.NEWTYPE_GAZE_SIDECAR_SCRIPT = prevScript;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const store = new NewtypeSettingsStore({
    filePath: path.join(tmpDir, 'tmp-373-settings.json'),
    env: { NEWTYPE_GAZE_ENABLED: '1', NEWTYPE_GAZE_SIDECAR_ENABLED: '1' },
  });
  const handle = await startLayer1McpRuntime({
    transport: 'http',
    port: 0,
    validateConnection: false,
    pollMs: 60_000,
    gaze: true,
    gazeSidecarEnabled: true,
    settingsStore: store,
    runtime: { bareObserveDesktopProbe: null },
  });
  try {
    assert.equal(probeCalls, 0, 'python probe must not run when sidecar script is missing');
  } finally {
    await handle.close();
  }
});

test('#373: windowThousandths TS validator, normalizer, and resize detector mirror Rust act.rs', () => {
  const snapshot = { left: 100, top: 50, width: 1000, height: 500 };
  const click = {
    id: 'c1',
    kind: 'pointer.click',
    summary: 'click center',
    payload: { x: 500, y: 500, targetHwnd: 42, coordinateSpace: 'windowThousandths' },
  };
  validateWindowThousandthsAction(click);
  const normalized = normalizeWindowThousandthsAction(click, snapshot);
  assert.equal(normalized.payload?.x, 600);
  assert.equal(normalized.payload?.y, 300);
  assert.equal(normalized.payload?.coordinateSpace, undefined);
  assert.equal(normalized.payload?.targetHwnd, 42);
  assert.deepEqual(physicalToWindowThousandths(600, 300, snapshot), { x: 500, y: 500 });

  assert.equal(windowChangedReason(snapshot, { ...snapshot, left: 400, top: 120 }), null);
  assert.match(windowChangedReason(snapshot, { ...snapshot, width: 800 }) ?? '', /WINDOW_CHANGED/);

  for (const bad of [
    { kind: 'pointer.click', payload: { x: 1000, y: 0, targetHwnd: 42, coordinateSpace: 'windowThousandths' } },
    { kind: 'pointer.click', payload: { x: 1.5, y: 0, targetHwnd: 42, coordinateSpace: 'windowThousandths' } },
    { kind: 'pointer.click', payload: { x: 10, y: 10, coordinateSpace: 'windowThousandths' } },
    { kind: 'keyboard.press', payload: { keys: 'enter', targetHwnd: 42, coordinateSpace: 'windowThousandths' } },
    { kind: 'pointer.move', payload: { x: 10, y: 10, targetHwnd: 42, coordinateSpace: 'screenPixels' } },
  ]) {
    assert.throws(
      () => validateWindowThousandthsAction({ id: 'b', summary: 'bad', ...bad }),
      (err: unknown) => err instanceof ActError && err.code === 'COORDINATE_OUT_OF_BOUNDS',
    );
  }
});

test('#373: WorkingStateKernel strictly enforces <300-token structured state budget', () => {
  const kernel = new WorkingStateKernel();
  kernel.setGoal('Translate and verify every dense section of the active multi-column specification without losing layout alignment or pinned equations.');
  kernel.noteSurface({ hwnd: 9001, title: 'Specification v1 Final Architecture Document', documentKey: 'doc-sha256-abcdef1234567890', substrate: 'pdf' });
  for (let i = 0; i < 12; i++) {
    kernel.pinEntity({
      id: `entity-${i}`,
      label: `Equation block ${i} with prolonged mathematical commentary and cross-section references`,
      substrate: 'pdf',
      nodeId: `pdf:page-3:span-${i}`,
    });
  }
  for (let i = 0; i < 10; i++) {
    kernel.recordOutcome({
      ts: 1000 + i,
      kind: 'paint.cleanPlate',
      ok: true,
      summary: `Rendered clean-plate paragraph overlay ${i} with sub-millisecond planar gradient fit`,
    });
  }
  const snap = kernel.snapshot();
  assert.ok(snap.usedTokens < WORKING_STATE_KERNEL_MAX_TOKENS, `expected <300 tokens, got ${snap.usedTokens}`);
  assert.ok(estimateTokens(snap) < WORKING_STATE_KERNEL_MAX_TOKENS);
});
