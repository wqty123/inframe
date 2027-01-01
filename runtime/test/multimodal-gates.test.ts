import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ALWAYS_ON_VAD,
  GAZE_DROPOUT_CANCEL_PREFETCH_MS,
  GAZE_MIN_CONFIDENCE,
  GazeConsumerGate,
  MicroInputBarController,
  PushToTalkVoiceController,
  UNIVERSAL_MCP_TOOL_NAMES,
  planNodeToChartTransform,
} from '../src/index.js';

test('#374 P-5: PushToTalkVoiceController disables always-on VAD and releases ASR on key release', () => {
  let starts = 0;
  let stops = 0;
  const ctrl = new PushToTalkVoiceController({
    startStreaming: () => { starts += 1; },
    stopAndRelease: () => { stops += 1; },
  });
  assert.equal(ctrl.alwaysOnVad, DEFAULT_ALWAYS_ON_VAD);
  assert.equal(ctrl.alwaysOnVad, false);
  assert.equal(ctrl.isActive, false);

  assert.equal(ctrl.pressHotkey(), true);
  assert.equal(ctrl.pressHotkey(), false); // idempotent
  assert.equal(ctrl.isActive, true);
  assert.equal(starts, 1);

  const local = ctrl.dispatchTranscript('撤销');
  assert.equal(local.handledLocally, true);
  assert.equal(local.localRoute?.kind, 'history.undo');

  const freeform = ctrl.dispatchTranscript('换成中文');
  assert.equal(freeform.handledLocally, false);

  assert.equal(ctrl.releaseHotkey(), true);
  assert.equal(ctrl.isActive, false);
  assert.equal(stops, 1);
  assert.equal(ctrl.releaseHotkey(), false);
});

test('#374 P-5: GazeConsumerGate enforces confidence < 0.65 pointer fallback, OneEuro smoothing, and >200ms dropout cancel', () => {
  const gate = new GazeConsumerGate(GAZE_MIN_CONFIDENCE, GAZE_DROPOUT_CANCEL_PREFETCH_MS);
  gate.updatePointerFallback({ x: 100, y: 200 });

  // Accepted high-confidence sample initializes filter.
  const s1 = gate.ingest({ x: 500, y: 400, confidence: 0.9, tsMs: 1000 });
  assert.equal(s1.source, 'gaze');
  assert.equal(s1.accepted, true);
  assert.equal(s1.cancelDwellPrefetch, false);
  assert.deepEqual(s1.point, { x: 500, y: 400 });

  // Low-confidence sample falls back to pointer without cancelling prefetch yet (dt <= 200ms).
  const low1 = gate.ingest({ x: 999, y: 999, confidence: 0.5, tsMs: 1150 });
  assert.equal(low1.source, 'pointer');
  assert.equal(low1.accepted, false);
  assert.equal(low1.cancelDwellPrefetch, false);
  assert.deepEqual(low1.point, { x: 100, y: 200 });

  // Dropout past 200ms cancels dwell prefetch.
  const low2 = gate.ingest({ x: 999, y: 999, confidence: 0.2, tsMs: 1250 });
  assert.equal(low2.source, 'pointer');
  assert.equal(low2.cancelDwellPrefetch, true);
  assert.equal(low2.reason, 'dropout_timeout');

  // Accepted sample after micro-jump is One-Euro smoothed.
  const s2 = gate.ingest({ x: 520, y: 410, confidence: 0.85, tsMs: 1280 });
  assert.equal(s2.source, 'gaze');
  assert.equal(s2.accepted, true);
  assert.ok(s2.point !== null && s2.point.x > 500 && s2.point.x < 520);
});

test('#374 P-5: MicroInputBarController borrows focus for TSF/IME and immediately returns it', () => {
  const bar = new MicroInputBarController();
  assert.equal(bar.isOpen, false);
  assert.equal(bar.focusBorrowed, false);

  bar.open(4242);
  assert.equal(bar.isOpen, true);
  assert.equal(bar.focusBorrowed, true);
  bar.updateComposition('撤');
  assert.equal(bar.composition, '撤');

  const committed = bar.commit('撤销');
  assert.equal(committed.focusBorrowed, false);
  assert.equal(committed.returnFocusToHwnd, 4242);
  assert.equal(committed.localRoute?.kind, 'history.undo');
  assert.equal(bar.isOpen, false);

  bar.open(777);
  const cancelled = bar.cancel();
  assert.equal(cancelled.focusBorrowed, false);
  assert.equal(cancelled.returnFocusToHwnd, 777);
  assert.throws(() => bar.open(0));
});

test('#374 P-5: pixel -> chart forces async extraction placeholder skeleton (no fake instant conversion)', () => {
  const pixelPlan = planNodeToChartTransform('px:1', 'pixel', 'job-1');
  assert.equal(pixelPlan.mode, 'async_vlm_extraction');
  assert.equal(pixelPlan.phase, 'placeholder_skeleton');
  assert.equal(pixelPlan.instantConversionAllowed, false);

  const domPlan = planNodeToChartTransform('dom:1', 'dom', 'job-2');
  assert.equal(domPlan.mode, 'vector_direct');
  assert.equal(domPlan.phase, 'ready');
  assert.equal(domPlan.instantConversionAllowed, true);

  assert.equal(UNIVERSAL_MCP_TOOL_NAMES.length, 4);
});
