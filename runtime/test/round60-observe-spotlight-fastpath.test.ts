import test from 'node:test';
import assert from 'node:assert/strict';
import { InframeRuntime, buildAttentionSpotlight } from '../src/index.js';
import type { FocusFrame, SceneCandidate, SpatialObject, UiEvent, VisualSample } from '../src/index.js';

// Captured from the pre-Round60 attention.ts implementation. JSON.stringify keeps
// both field order and array order, so these snapshots catch any observable shift.
const NO_FOCUS_512_GOLDEN = '{"focus":{"priority":"none"},"budget":{"total":400,"fovea":240,"parafovea":100,"periphery":60},"usedTokens":124,"fovea":{"texts":[],"controls":[]},"parafovea":{"window":{"hwnd":22689,"freeMargins":[]},"landmarks":[{"id":"round58-candidate-0","role":"button","label":"round58 candidate 0","box":{"x":0,"y":0,"width":70,"height":24}},{"id":"round58-candidate-2","role":"button","label":"round58 candidate 2","box":{"x":160,"y":0,"width":70,"height":24}}]},"periphery":{"windows":[]},"truncated":true}';
const FOCUSED_WINDOW_GOLDEN = '{"focus":{"priority":"pointer","x":150,"y":120},"budget":{"total":400,"fovea":240,"parafovea":100,"periphery":60},"usedTokens":327,"fovea":{"texts":[{"id":"unk","text":"ignored","box":{"x":130,"y":110,"width":10,"height":10},"untrusted":true},{"id":"txt-0","text":"Near text","box":{"x":120,"y":190,"width":200,"height":30},"untrusted":true}],"controls":[{"id":"btn-0","role":"button","name":"Save","supportedPatterns":["Invoke"],"box":{"x":100,"y":100,"width":100,"height":40},"untrusted":true},{"id":"edit-0","role":"edit","name":"Name","supportedPatterns":["Value","Text"],"box":{"x":120,"y":150,"width":200,"height":40},"untrusted":true},{"id":"btn-1","role":"button","name":"Open","supportedPatterns":["Invoke"],"box":{"x":205,"y":100,"width":100,"height":40},"untrusted":true},{"id":"cb","role":"checkbox","name":"Agree","supportedPatterns":["Toggle"],"box":{"x":250,"y":120,"width":30,"height":30},"untrusted":true}]},"parafovea":{"window":{"hwnd":7,"app":"pid:4242","title":"Main","box":{"x":0,"y":0,"width":1000,"height":800},"freeMargins":[{"side":"left","x":0,"y":0,"width":100,"height":800,"px":100}]},"landmarks":[{"id":"btn-far","role":"button","label":"Far","box":{"x":900,"y":700,"width":80,"height":40}}]},"periphery":{"windows":[{"hwnd":8,"app":"pid:999","title":"Other","handle":"win:8"}]}}';

function noFocus(ts = 1): FocusFrame {
  return { ts, pointer: null, selection: null, gaze: null, resolvedCandidate: null, deicticRefs: [] };
}

function largeFixture(): { candidates: SceneCandidate[]; spatialObjects: SpatialObject[]; uiEvents: UiEvent[] } {
  const now = Date.now();
  const candidates: SceneCandidate[] = Array.from({ length: 512 }, (_, i) => ({
    id: 'round58-candidate-' + i,
    kind: i % 2 === 0 ? 'uia.button' : 'uia.text',
    label: 'round58 candidate ' + i,
    text: 'synthetic candidate payload ' + i,
    box: { x: (i % 32) * 80, y: Math.floor(i / 32) * 40, width: 70, height: 24 },
    prior: ((i % 9) + 1) / 10,
  }));
  const spatialObjects: SpatialObject[] = candidates.map((candidate) => ({
    objectId: candidate.id,
    source: 'uia',
    kind: candidate.kind,
    label: candidate.label,
    box: candidate.box,
    ...(candidate.text !== undefined ? { text: candidate.text } : {}),
    hwnd: 0x58a1,
    firstSeenTs: now,
    lastSeenTs: now,
    relations: {},
  }));
  const uiEvents: UiEvent[] = Array.from({ length: 60 }, (_, i) => ({
    cardId: 'round58-card-' + (i % 7),
    action: 'chip_expand',
    selectedIds: [],
    tsMs: now + 3_600_000 + i,
  }));
  return { candidates, spatialObjects, uiEvents };
}

test('round60 512-candidate no-focus spotlight JSON snapshot and repeated-call cache purity', () => {
  const { candidates, spatialObjects, uiEvents } = largeFixture();
  const input = {
    focus: noFocus(), candidates, spatialObjects, visualSamples: [], uiEvents,
    hwnd: 0x58a1, untrustedScreenText: true,
  };
  const cold = buildAttentionSpotlight(input);
  assert.equal(JSON.stringify(cold), NO_FOCUS_512_GOLDEN);
  assert.equal(cold.usedTokens, 124);
  assert.equal(cold.truncated, true);
  assert.deepEqual(cold.parafovea.landmarks.map((landmark) => landmark.id),
    ['round58-candidate-0', 'round58-candidate-2']);

  // Role/kind caches are warm now: the same input must produce identical output.
  assert.equal(JSON.stringify(buildAttentionSpotlight(input)), NO_FOCUS_512_GOLDEN);

  // With a roomy cap, all five insertion-order landmark slots survive. There is no
  // focus point, so the old Infinity-Infinity comparator was a stable no-op sort.
  const roomy = buildAttentionSpotlight({ ...input, tokenBudget: 4000 });
  assert.deepEqual(roomy.parafovea.landmarks.map((landmark) => landmark.id),
    ['round58-candidate-0', 'round58-candidate-2', 'round58-candidate-4',
      'round58-candidate-6', 'round58-candidate-8']);
  assert.equal(roomy.usedTokens, 211);
  assert.equal(roomy.truncated, undefined);
});

test('round60 in-place candidate mutations are re-read despite warmed kind caches', () => {
  const { candidates, spatialObjects, uiEvents } = largeFixture();
  const input = {
    focus: noFocus(), candidates, spatialObjects, visualSamples: [], uiEvents,
    hwnd: 0x58a1, untrustedScreenText: true,
  };
  assert.equal(JSON.stringify(buildAttentionSpotlight(input)), NO_FOCUS_512_GOLDEN);
  const mutable = candidates[0] as unknown as { label: string; kind: string };
  mutable.label = 'round60 mutated label';
  const labelChanged = buildAttentionSpotlight(input);
  assert.equal(labelChanged.parafovea.landmarks[0]?.label, 'round60 mutated label');
  mutable.kind = 'uia.text'; // same object reference, new kind string => reclassify
  const kindChanged = buildAttentionSpotlight(input);
  assert.equal(kindChanged.parafovea.landmarks[0]?.id, 'round58-candidate-2');
  assert.equal(kindChanged.parafovea.landmarks.some((landmark) => landmark.id === 'round58-candidate-0'), false);
});

test('round60 focused window spotlight order, thresholds, margins and periphery snapshot unchanged', () => {
  const candidates: SceneCandidate[] = [
    { id: 'win-a', kind: 'uia.window', label: 'Main', box: { x: 0, y: 0, width: 1000, height: 800 }, prior: 0.5 },
    { id: 'btn-0', kind: 'uia.button', label: 'Save', box: { x: 100, y: 100, width: 100, height: 40 }, prior: 0.2 },
    { id: 'btn-1', kind: 'uia.button', label: 'Open', box: { x: 205, y: 100, width: 100, height: 40 }, prior: 0.9 },
    { id: 'btn-far', kind: 'uia.button', label: 'Far', box: { x: 900, y: 700, width: 80, height: 40 }, prior: 1 },
    { id: 'edit-0', kind: 'uia.edit', label: 'Name', text: 'Hello 中文', box: { x: 120, y: 150, width: 200, height: 40 }, prior: 0.7 },
    { id: 'txt-0', kind: 'uia.text', label: 'Label', text: 'Near text', box: { x: 120, y: 190, width: 200, height: 30 }, prior: 0.5 },
    { id: 'txt-far', kind: 'uia.text', label: 'Far text', text: 'Far away', box: { x: 800, y: 600, width: 200, height: 30 }, prior: 0.5 },
    { id: 'cb', kind: 'uia.checkbox', label: 'Agree', box: { x: 250, y: 120, width: 30, height: 30 }, prior: 0.8 },
    { id: 'unk', kind: 'uia.mystery', label: 'Mystery', text: 'ignored', box: { x: 130, y: 110, width: 10, height: 10 }, prior: 0.5 },
  ];
  const spatialObjects: SpatialObject[] = [
    { objectId: 'uia:4242:1', source: 'uia', kind: 'uia.window', label: 'Main', box: { x: 0, y: 0, width: 1000, height: 800 }, hwnd: 7, firstSeenTs: 1, lastSeenTs: 2, relations: {} },
    { objectId: 'uia:4242:2', source: 'uia', kind: 'uia.document', label: 'Main document', box: { x: 0, y: 0, width: 900, height: 700 }, hwnd: 7, firstSeenTs: 1, lastSeenTs: 2, relations: {} },
    { objectId: 'uia:999:1', source: 'uia', kind: 'uia.window', label: 'Other', box: { x: 0, y: 0, width: 500, height: 400 }, hwnd: 8, firstSeenTs: 1, lastSeenTs: 2, relations: {} },
  ];
  const visualSamples: VisualSample[] = [{
    rect: { x: 0, y: 0, width: 1000, height: 800 }, marginPx: 60,
    backgroundRgb: [0, 0, 0], marginRgb: [255, 255, 255], contrast: 4,
    marginWhitespaceRatio: 0.8, takenAt: 1,
  } as VisualSample];
  const input = {
    focus: { ts: 1, pointer: { x: 150, y: 120 }, selection: null, gaze: null, resolvedCandidate: null, deicticRefs: [] } as FocusFrame,
    candidates, spatialObjects, visualSamples, uiEvents: [], hwnd: 7, tokenBudget: 400, untrustedScreenText: true,
  };
  const spot = buildAttentionSpotlight(input);
  assert.equal(JSON.stringify(spot), FOCUSED_WINDOW_GOLDEN);
  assert.deepEqual(spot.fovea.controls.map((control) => control.id), ['btn-0', 'edit-0', 'btn-1', 'cb']);
  assert.deepEqual(spot.fovea.texts.map((text) => text.id), ['unk', 'txt-0']);
  assert.deepEqual(spot.parafovea.window.freeMargins, [{ side: 'left', x: 0, y: 0, width: 100, height: 800, px: 100 }]);
  assert.deepEqual(spot.periphery.windows, [{ hwnd: 8, app: 'pid:999', title: 'Other', handle: 'win:8' }]);
  // Warm repeat is exact and cache-size eviction cannot change any classification.
  assert.equal(JSON.stringify(buildAttentionSpotlight(input)), FOCUSED_WINDOW_GOLDEN);
  for (let index = 0; index < 300; index += 1) {
    buildAttentionSpotlight({
      ...input,
      candidates: [{ id: 'k' + index, kind: 'uia.kind' + index, label: 'K', box: { x: 0, y: 0, width: 1, height: 1 } }],
      spatialObjects: [],
    });
  }
  assert.equal(JSON.stringify(buildAttentionSpotlight(input)), FOCUSED_WINDOW_GOLDEN);
});

test('round60 runtime spotlight and full viewMode projections keep their existing distinct semantics', async () => {
  const { candidates, spatialObjects, uiEvents } = largeFixture();
  const rt = new InframeRuntime();
  await rt.start();
  try {
    rt.ingestSceneCandidates(candidates, 0x58a1);
    rt.ingestUiEvents(uiEvents);
    const now = Date.now() + 500;
    const spotlightView = rt.observe({ viewMode: 'spotlight' }, now);
    const fullView = rt.observe({ viewMode: 'full' }, now);
    assert.ok(spotlightView.spotlight);
    assert.equal(spotlightView.viewMode, 'spotlight');
    assert.equal(Object.hasOwn(fullView, 'spotlight'), false,
      'full view keeps raw fields and deliberately has no derived spotlight envelope');
    assert.equal(fullView.viewMode, 'full');
    assert.equal(fullView.focus?.pointer, null);
    assert.equal(fullView.spatialObjects?.length, 512);
    assert.equal(fullView.uiEvents?.length, 60);
    assert.equal(Object.hasOwn(fullView, 'spotlight'), false);
    assert.deepEqual(spotlightView.spotlight?.fovea.controls, []);
    assert.deepEqual(spotlightView.spotlight?.fovea.texts, []);
    assert.equal(spotlightView.spotlight?.usedTokens, 124);
    assert.equal(spotlightView.spotlight?.truncated, true);
  } finally {
    await rt.stop();
  }
});
