import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildAttentionSpotlight,
  estimateTokens,
  splitSpotlightBudget,
} from '../src/index.js';
import type {
  AttentionSpotlight,
  AttentionSpotlightInput,
  FocusFrame,
  SceneCandidate,
  SpatialObject,
  SpotlightControl,
  SpotlightFreeMargin,
  SpotlightFovea,
  SpotlightLandmark,
  SpotlightParafovea,
  SpotlightPeriphery,
  SpotlightText,
  SpotlightWindowHandle,
  SpotlightWindowSkeleton,
  VisualSample,
} from '../src/index.js';

/** Independent character-walk oracle for the pre-existing token estimator. */
function legacyEstimateTokens(value: unknown): number {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  let weighted = 0;
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit <= 0x7f) {
      weighted += 1;
    } else if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        weighted += 4;
        index += 1;
      } else {
        weighted += 4;
      }
    } else {
      weighted += 4;
    }
  }
  return Math.ceil(weighted / 4);
}

// Round64's slow-path oracle: exactly the old whole-ring estimateTokens loops.
function legacyFitFovea(
  texts: readonly SpotlightText[],
  controls: readonly SpotlightControl[],
  cap: number,
): { fovea: SpotlightFovea; dropped: boolean } {
  const fovea = { texts: [] as SpotlightText[], controls: [] as SpotlightControl[] };
  let dropped = false;
  for (const control of controls) {
    fovea.controls.push(control);
    if (estimateTokens(fovea) > cap) {
      fovea.controls.pop();
      dropped = true;
    }
  }
  for (const text of texts) {
    fovea.texts.push(text);
    if (estimateTokens(fovea) > cap) {
      fovea.texts.pop();
      dropped = true;
    }
  }
  return { fovea, dropped };
}

function legacyFitParafovea(
  template: SpotlightWindowSkeleton,
  margins: readonly SpotlightFreeMargin[],
  landmarks: readonly SpotlightLandmark[],
  cap: number,
): { parafovea: SpotlightParafovea; dropped: boolean } {
  let skeleton: SpotlightWindowSkeleton = { ...template, freeMargins: [] };
  let dropped = false;
  const dropOrder: ReadonlyArray<'documentUri' | 'page' | 'box' | 'app' | 'title' | 'hwnd'> = [
    'documentUri', 'page', 'box', 'app', 'title', 'hwnd',
  ];
  let dropIndex = 0;
  while (estimateTokens({ window: skeleton, landmarks: [] }) > cap && dropIndex < dropOrder.length) {
    const field = dropOrder[dropIndex];
    dropIndex += 1;
    if (field && skeleton[field] !== undefined) {
      const next: Record<string, unknown> = { ...skeleton };
      delete next[field];
      skeleton = next as unknown as SpotlightWindowSkeleton;
      dropped = true;
    }
  }
  const keptMargins: SpotlightFreeMargin[] = [];
  const keptLandmarks: SpotlightLandmark[] = [];
  for (const margin of margins) {
    keptMargins.push(margin);
    if (estimateTokens({ window: { ...skeleton, freeMargins: keptMargins }, landmarks: keptLandmarks }) > cap) {
      keptMargins.pop();
      dropped = true;
    }
  }
  for (const landmark of landmarks) {
    keptLandmarks.push(landmark);
    if (estimateTokens({ window: { ...skeleton, freeMargins: keptMargins }, landmarks: keptLandmarks }) > cap) {
      keptLandmarks.pop();
      dropped = true;
    }
  }
  return { parafovea: { window: { ...skeleton, freeMargins: keptMargins }, landmarks: keptLandmarks }, dropped };
}

function legacyFitPeriphery(
  windows: readonly SpotlightWindowHandle[],
  cap: number,
): { periphery: SpotlightPeriphery; dropped: boolean } {
  const kept: SpotlightWindowHandle[] = [];
  let dropped = false;
  for (const window of windows) {
    kept.push(window);
    if (estimateTokens({ windows: kept }) > cap) {
      kept.pop();
      dropped = true;
    }
  }
  return { periphery: { windows: kept }, dropped };
}

const legacyFitters = {
  fitFovea: legacyFitFovea,
  fitParafovea: legacyFitParafovea,
  fitPeriphery: legacyFitPeriphery,
};

function focusAt(x: number | undefined, y: number | undefined): FocusFrame {
  return {
    ts: 1,
    pointer: x === undefined || y === undefined ? null : { x, y },
    selection: null,
    gaze: null,
    resolvedCandidate: null,
    deicticRefs: [],
  };
}

function baseInput(
  candidates: readonly SceneCandidate[],
  overrides: Partial<AttentionSpotlightInput> = {},
): AttentionSpotlightInput {
  return {
    focus: focusAt(300, 200),
    candidates,
    spatialObjects: [],
    visualSamples: [],
    uiEvents: [],
    tokenBudget: 400,
    ...overrides,
  };
}

function assertSameAsOracle(input: AttentionSpotlightInput): AttentionSpotlight {
  const incremental = buildAttentionSpotlight(input);
  const oracle = buildAttentionSpotlight(input, legacyFitters);
  assert.deepEqual(incremental, oracle);
  assert.equal(JSON.stringify(incremental), JSON.stringify(oracle));
  return incremental;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededCandidates(count: number, seed: number): SceneCandidate[] {
  const random = mulberry32(seed);
  const kinds = ['uia.button', 'uia.edit', 'uia.checkbox', 'uia.text', 'uia.text', 'uia.hyperlink'];
  const candidates: SceneCandidate[] = [];
  for (let index = 0; index < count; index += 1) {
    const kind = kinds[index % kinds.length] as string;
    const pair = index % 5 === 0;
    const label = pair ? `控件 ${index} 😀` : `Control ${index}`;
    const text = kind === 'uia.text'
      ? (index % 3 === 0 ? `文字 ${index} 𠮷 👩‍👩‍👧‍👦` : `payload ${index} ` + 'x'.repeat(12 + (index % 23)))
      : undefined;
    candidates.push({
      id: `round64-${String(index).padStart(3, '0')}`,
      kind,
      label,
      box: {
        x: (index % 16) * 73 + Math.floor(random() * 11),
        y: Math.floor(index / 16) * 41 + Math.floor(random() * 7),
        width: 30 + Math.floor(random() * 45),
        height: 18 + Math.floor(random() * 24),
      },
      ...(text !== undefined ? { text } : {}),
      prior: random(),
    });
  }
  return candidates;
}

test('round64 weighted units match legacy token estimator exactly around 4*cap boundaries', () => {
  const samples = [
    '', 'a', 'abcd', 'abcde', '\x7f', '中文', '𠮷', '👩‍👩‍👧‍👦', 'a中b😀c', '\ud83d', '\ude00',
    '中'.repeat(7), 'a'.repeat(101), '中文𠮷 x',
  ];
  for (const sample of samples) assert.equal(estimateTokens(sample), legacyEstimateTokens(sample), JSON.stringify(sample));
  for (const cap of [48, 100, 240]) {
    assert.equal(estimateTokens('a'.repeat(cap * 4)), cap);
    assert.equal(estimateTokens('a'.repeat(cap * 4 + 1)), cap + 1);
    assert.equal(estimateTokens('中'.repeat(cap)), cap);
    assert.equal(estimateTokens('中'.repeat(cap) + 'a'), cap + 1);
  }
  assert.equal(estimateTokens({ texts: [], controls: [] }), 7);
  assert.equal(estimateTokens({ window: { hwnd: 7, freeMargins: [] }, landmarks: [] }), legacyEstimateTokens({ window: { hwnd: 7, freeMargins: [] }, landmarks: [] }));
});

test('round64 incremental spotlight deep-equals the whole-ring legacy oracle for empty/single/512 seeded corpora', () => {
  const single = seededCandidates(1, 0x64a1)[0] as SceneCandidate;
  const large = seededCandidates(512, 0x64512000);
  for (const tokenBudget of [80, 400, 10000]) {
    const empty = assertSameAsOracle(baseInput([], { tokenBudget }));
    assert.deepEqual(empty.fovea, { texts: [], controls: [] });
    assertSameAsOracle(baseInput([single], { tokenBudget }));
    assertSameAsOracle(baseInput(large, { tokenBudget, untrustedScreenText: tokenBudget !== 400 }));
  }
  // Infinity distances: without a focus point the stable sort must preserve input order.
  const infinity = assertSameAsOracle(baseInput(large, {
    focus: focusAt(undefined, undefined), tokenBudget: 400, untrustedScreenText: true,
  }));
  assert.equal(infinity.focus.priority, 'none');
  assert.ok(infinity.parafovea.landmarks.length > 0);

  const withUntrusted = assertSameAsOracle(baseInput(large, { tokenBudget: 10000, untrustedScreenText: true }));
  assert.ok(withUntrusted.fovea.controls.some((control) => control.untrusted === true));
  assert.ok(withUntrusted.fovea.texts.some((text) => text.untrusted === true));
  assert.equal(JSON.stringify(withUntrusted), JSON.stringify(buildAttentionSpotlight(baseInput(large, { tokenBudget: 10000, untrustedScreenText: true }))));
});

test('round64 greedy controls-first, later-smaller skip, exact 4*cap, and distance ties match legacy', () => {
  // A control is considered before a text even when the text candidate came first.
  const heavyText = 'a'.repeat(800);
  const controlsFirst = assertSameAsOracle(baseInput([
    { id: 'text-heavy', kind: 'uia.text', label: 'T', text: heavyText, box: { x: 0, y: 0, width: 20, height: 20 } },
    { id: 'c', kind: 'uia.button', label: 'OK', box: { x: 0, y: 0, width: 20, height: 20 } },
  ], { focus: focusAt(10, 10) }));
  assert.deepEqual(controlsFirst.fovea.controls.map((control) => control.id), ['c']);
  assert.equal(controlsFirst.fovea.texts.length, 0);
  assert.equal(controlsFirst.truncated, true);
  const textOnly = assertSameAsOracle(baseInput([
    { id: 'text-heavy', kind: 'uia.text', label: 'T', text: heavyText, box: { x: 0, y: 0, width: 20, height: 20 } },
  ], { focus: focusAt(10, 10) }));
  assert.equal(textOnly.fovea.texts.length, 1, 'the same text fits if considered without the prior control');

  // Reject an oversized control and continue scanning the later smaller one.
  const skipThenContinue = assertSameAsOracle(baseInput([
    { id: 'a-huge', kind: 'uia.button', label: 'H'.repeat(1000), box: { x: 0, y: 0, width: 20, height: 20 } },
    { id: 'z-small', kind: 'uia.button', label: 'OK', box: { x: 0, y: 0, width: 20, height: 20 } },
  ], { focus: focusAt(10, 10) }));
  assert.deepEqual(skipThenContinue.fovea.controls.map((control) => control.id), ['z-small']);
  assert.equal(skipThenContinue.truncated, true);

  // Exact 4*cap ASCII weight: accepted at equality, rejected at equality + 1 unit.
  const cap = splitSpotlightBudget(400).fovea;
  const emptyWeight = JSON.stringify({ texts: [], controls: [] }).length;
  const boundaryId = 'round64-boundary';
  const box = { x: 0, y: 0, width: 10, height: 10 };
  const prefix = '{"id":' + JSON.stringify(boundaryId) + ',"text":"';
  const suffix = '","box":{"x":0,"y":0,"width":10,"height":10}}';
  const textLength = cap * 4 - emptyWeight - prefix.length - suffix.length;
  const boundaryCandidate = (extra: number): SceneCandidate => ({
    id: boundaryId, kind: 'uia.text', label: 'Boundary', text: 'a'.repeat(textLength + extra), box,
  });
  const exactly = assertSameAsOracle(baseInput([boundaryCandidate(0)], { focus: focusAt(5, 5) }));
  assert.equal(exactly.fovea.texts.length, 1);
  assert.equal(JSON.stringify(exactly.fovea).length, cap * 4);
  assert.equal(estimateTokens(exactly.fovea), cap);
  assert.equal(exactly.truncated, undefined);
  const overByOne = assertSameAsOracle(baseInput([boundaryCandidate(1)], { focus: focusAt(5, 5) }));
  assert.equal(overByOne.fovea.texts.length, 0);
  assert.equal(overByOne.truncated, true);

  // Equal distances use the id comparator; the input order is deliberately reversed.
  const tied = assertSameAsOracle(baseInput([
    { id: 'tie-b', kind: 'uia.button', label: 'B', box: { x: 20, y: 0, width: 20, height: 20 } },
    { id: 'tie-a', kind: 'uia.button', label: 'A', box: { x: 0, y: 0, width: 20, height: 20 } },
  ], { focus: focusAt(20, 10) }));
  assert.deepEqual(tied.fovea.controls.map((control) => control.id), ['tie-a', 'tie-b']);
});

const SKELETON_BOX = { x: 0, y: 0, width: 1000, height: 800 };

function skeletonFixture(tokenBudget: number): AttentionSpotlightInput {
  const spatialObjects: SpatialObject[] = [{
    objectId: 'uia:4242:1', source: 'uia', kind: 'uia.window', label: 'Main', box: SKELETON_BOX,
    hwnd: 7, firstSeenTs: 1, lastSeenTs: 2, relations: {},
  }];
  const visualSamples: VisualSample[] = [{
    rect: SKELETON_BOX, marginPx: 60, backgroundRgb: [0, 0, 0], marginRgb: [255, 255, 255],
    contrast: 4, marginWhitespaceRatio: 0.8,
  }];
  const candidates: SceneCandidate[] = [
    { id: 'win-a', kind: 'uia.window', label: 'Main', box: SKELETON_BOX },
    { id: 'btn-far', kind: 'uia.button', label: 'Far', box: { x: 900, y: 700, width: 80, height: 40 } },
    { id: 'btn-near', kind: 'uia.button', label: 'Near', box: { x: 100, y: 100, width: 80, height: 40 } },
  ];
  return {
    focus: focusAt(150, 120), candidates, spatialObjects, visualSamples, uiEvents: [], hwnd: 7,
    tokenBudget,
    windowTitle: 'Main ' + '很长标题'.repeat(20),
    documentUri: 'https://example.test/' + 'x'.repeat(100),
    page: 12, untrustedScreenText: true,
  };
}

test('round64 parafovea skeleton fields drop one-by-one in legacy order at tight budgets', () => {
  const tight = assertSameAsOracle(skeletonFixture(80));
  assert.deepEqual(Object.keys(tight.parafovea.window), ['hwnd', 'freeMargins']);
  assert.deepEqual(tight.parafovea.window.freeMargins, []);
  assert.deepEqual(tight.parafovea.landmarks, []);

  const medium = assertSameAsOracle(skeletonFixture(400));
  assert.deepEqual(Object.keys(medium.parafovea.window), ['hwnd', 'title', 'freeMargins']);
  assert.equal(medium.parafovea.window.documentUri, undefined);
  assert.equal(medium.parafovea.window.page, undefined);
  assert.equal(medium.parafovea.window.box, undefined);
  assert.equal(medium.parafovea.window.app, undefined);

  const roomy = assertSameAsOracle(skeletonFixture(10000));
  assert.deepEqual(Object.keys(roomy.parafovea.window), [
    'hwnd', 'app', 'title', 'documentUri', 'page', 'box', 'freeMargins',
  ]);
  assert.equal(roomy.parafovea.window.freeMargins.length, 2);
  assert.equal(roomy.parafovea.landmarks.length, 1);
  assert.equal(roomy.truncated, undefined);
});

interface JsonTrace { calls: number; totalBytes: number; directRingCalls: number; largeDirectRingCalls: number }

function traceJsonStringify<T>(fn: () => T): { value: T; trace: JsonTrace } {
  const original = JSON.stringify;
  const trace: JsonTrace = { calls: 0, totalBytes: 0, directRingCalls: 0, largeDirectRingCalls: 0 };
  let value: T;
  try {
    JSON.stringify = ((input: unknown, ...rest: unknown[]) => {
      const text = (original as (...args: unknown[]) => string | undefined)(input, ...rest);
      trace.calls += 1;
      if (typeof text === 'string') trace.totalBytes += text.length;
      if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
        const record = input as Record<string, unknown>;
        let ringItems = -1;
        if (Array.isArray(record.texts) && Array.isArray(record.controls)) {
          ringItems = record.texts.length + record.controls.length;
        } else if (Array.isArray(record.landmarks) && record.window !== null && typeof record.window === 'object') {
          const margins = (record.window as { freeMargins?: unknown }).freeMargins;
          if (Array.isArray(margins)) ringItems = record.landmarks.length + margins.length;
        } else if (Array.isArray(record.windows)) {
          ringItems = record.windows.length;
        }
        if (ringItems >= 0) {
          trace.directRingCalls += 1;
          if (ringItems > 1) trace.largeDirectRingCalls += 1;
        }
      }
      return text;
    }) as unknown as typeof JSON.stringify;
    value = fn();
  } finally {
    JSON.stringify = original;
  }
  return { value: value!, trace };
}

test('round64 steady 260-candidate build avoids repeated whole-ring JSON.stringify of growing arrays', () => {
  const input = baseInput(seededCandidates(260, 0x64260), {
    tokenBudget: 10000, untrustedScreenText: true,
  });
  buildAttentionSpotlight(input); // warm caches
  const incremental = traceJsonStringify(() => buildAttentionSpotlight(input));
  const oracle = traceJsonStringify(() => buildAttentionSpotlight(input, legacyFitters));
  assert.deepEqual(incremental.value, oracle.value);
  assert.equal(incremental.trace.largeDirectRingCalls, 0,
    'incremental path must not stringify a growing full fovea/parafovea/periphery ring');
  assert.ok(oracle.trace.largeDirectRingCalls > 50,
    'legacy oracle must exercise repeated whole-ring serialization; ' +
    'incremental=' + JSON.stringify(incremental.trace) + ' oracle=' + JSON.stringify(oracle.trace));
  assert.ok(incremental.trace.totalBytes * 5 < oracle.trace.totalBytes,
    'incremental JSON bytes should be far below oracle; ' +
    'incremental=' + JSON.stringify(incremental.trace) + ' oracle=' + JSON.stringify(oracle.trace));
  assert.ok(incremental.trace.calls > 0);
  assert.ok(incremental.trace.calls <= oracle.trace.calls,
    'incremental calls=' + incremental.trace.calls + ' oracle calls=' + oracle.trace.calls);
});
