import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NewtypeRuntime,
  buildAttentionSpotlight,
  estimateTokens,
  latestSpatialInkAnchor,
  selectSpotlightFocus,
  splitSpotlightBudget,
  startNewtypeMcpHttpServer,
} from '../src/index.js';
import type {
  FocusFrame,
  ObserveResult,
  OverlayHandle,
  PaintOp,
  SceneCandidate,
  SpatialObject,
  UiEvent,
} from '../src/index.js';

const HWND = 101;

const WINDOW: SceneCandidate = {
  id: 'win', kind: 'uia.Window', label: 'Paper.pdf', box: { x: 0, y: 0, width: 1000, height: 800 },
};
const CANDIDATES: SceneCandidate[] = [
  WINDOW,
  { id: 'word-alpha', kind: 'ocr.word', label: 'alpha', text: 'alpha', box: { x: 100, y: 300, width: 80, height: 20 } },
  { id: 'word-beta', kind: 'ocr.word', label: 'beta', text: 'beta', box: { x: 400, y: 300, width: 60, height: 20 } },
  { id: 'word-gamma', kind: 'ocr.word', label: 'gamma', text: 'gamma', box: { x: 820, y: 700, width: 80, height: 20 } },
  { id: 'btn-save', kind: 'uia.Button', label: 'Save', box: { x: 450, y: 320, width: 60, height: 24 } },
  { id: 'btn-far', kind: 'uia.Button', label: 'Far', box: { x: 900, y: 760, width: 80, height: 24 } },
];

function focusFrame(overrides: Partial<FocusFrame> = {}): FocusFrame {
  return {
    ts: 1000,
    pointer: { x: 480, y: 320 },
    selection: null,
    gaze: { x: 480, y: 320, confidence: 0.9, sigmaPx: 20, dwellMs: 120 },
    resolvedCandidate: null,
    deicticRefs: [],
    ...overrides,
  };
}

async function seededRuntime(): Promise<NewtypeRuntime> {
  const rt = new NewtypeRuntime();
  await rt.start();
  rt.ingestSceneCandidates(CANDIDATES, HWND);
  rt.attention.ingest({ kind: 'gaze', x: 480, y: 320, confidence: 0.9, sigmaPx: 20, dwellMs: 120, ts: 980 });
  rt.attention.ingest({ kind: 'pointer', x: 480, y: 320, ts: 990 });
  return rt;
}

function parseSseJson(text: string): any {
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  assert.ok(dataLine, 'missing SSE data line in ' + text);
  return JSON.parse(dataLine.slice('data: '.length));
}

async function postMcp(url: string, body: unknown) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { res, json: res.status === 200 ? parseSseJson(text) : null };
}

function mcpRequest(id: number, method: string, params: unknown = {}) {
  return { jsonrpc: '2.0', id, method, params };
}

test('newtype.paint ack is slim: {ok,id,rev,activeCount}, monotonic rev, no overlay echo (issue #114)', async () => {
  const rt = new NewtypeRuntime();
  await rt.start();
  try {
    const big = 'very long overlay content '.repeat(500);
    const ack = rt.paintFast({
      op: 'upsert', id: 'card-1', rect: { x: 10, y: 20, width: 300, height: 120 },
      kind: 'callout', content: big,
    }, 100);
    assert.deepEqual(Object.keys(ack).sort(), ['activeCount', 'id', 'ok', 'rev']);
    assert.equal(ack.ok, true);
    assert.equal(ack.id, 'card-1');
    assert.equal(ack.activeCount, 1);
    assert.equal(typeof ack.rev, 'number');
    assert.equal('op' in ack, false);
    assert.equal('paintId' in ack, false);
    assert.equal('activeOverlays' in ack, false);
    assert.equal(JSON.stringify(ack).includes('very long overlay'), false);
    assert.ok(estimateTokens(ack) < 60, 'slim ack must stay under 60 estimated tokens');
    assert.ok(JSON.stringify(ack).length < 240);

    const ack2 = rt.paintFast({
      op: 'upsert', id: 'card-2', rect: { x: 10, y: 200, width: 200, height: 80 },
      kind: 'text', content: 'second',
    }, 101);
    assert.ok(ack2.rev > ack.rev);
    assert.equal(ack2.activeCount, 2);

    const removed = rt.paintFast({ op: 'remove', id: 'card-1' }, 102);
    assert.equal(removed.id, 'card-1');
    assert.equal(removed.activeCount, 1);
    assert.ok(removed.rev > ack2.rev);

    const cleared = rt.paintFast({ op: 'clear_all' }, 103);
    assert.equal('id' in cleared, false);
    assert.equal(cleared.activeCount, 0);
    assert.ok(cleared.rev > removed.rev);
    assert.ok(estimateTokens(cleared) < 60);
  } finally {
    await rt.stop();
  }
});

test('default observe is a token-budgeted three-ring spotlight with lightweight overlay handles', async () => {
  const rt = await seededRuntime();
  try {
    const obs = rt.observe({}, 1000);
    assert.equal(obs.viewMode, 'spotlight');
    assert.equal(typeof obs.rev, 'number');
    assert.equal('focus' in obs, false, 'spotlight omits the raw focus frame');
    assert.ok(obs.spotlight);
    const spot = obs.spotlight!;
    assert.equal(spot.focus.priority, 'gaze');
    assert.equal(spot.focus.x, 480);
    assert.equal(spot.focus.y, 320);
    assert.deepEqual(spot.budget, { total: 400, fovea: 240, parafovea: 100, periphery: 60 });
    assert.equal(spot.usedTokens <= 400, true);

    // Fovea: exact text + actionable UIA controls within 240px (or the semantic container).
    const textIds = spot.fovea.texts.map((entry) => entry.id);
    assert.deepEqual(textIds, ['word-beta']);
    assert.equal(spot.fovea.texts[0]?.text, 'beta');
    const control = spot.fovea.controls.find((entry) => entry.id === 'btn-save');
    assert.ok(control);
    assert.equal(control!.role, 'button');
    assert.equal(control!.name, 'Save');
    assert.deepEqual(control!.supportedPatterns, ['Invoke']);
    assert.deepEqual(control!.box, { x: 450, y: 320, width: 60, height: 24 });
    assert.equal(spot.fovea.controls.some((entry) => entry.id === 'btn-far'), false);

    // Parafovea: window skeleton + usable blank page margins + top-5 landmarks.
    assert.equal(spot.parafovea.window.hwnd, HWND);
    assert.equal(spot.parafovea.window.title, 'Paper.pdf');
    assert.deepEqual(
      spot.parafovea.window.freeMargins.map((margin) => ({ side: margin.side, width: margin.width, px: margin.px })),
      [{ side: 'left', width: 100, px: 100 }, { side: 'right', width: 20, px: 20 }],
    );
    assert.equal(spot.parafovea.window.freeMargins[0]?.x, 0);
    assert.equal(spot.parafovea.window.freeMargins[1]?.x, 980);
    assert.deepEqual(spot.parafovea.landmarks.map((landmark) => landmark.id), ['btn-far']);
    assert.equal(spot.parafovea.landmarks[0]?.role, 'button');
    assert.equal(spot.periphery.windows.length, 0);

    // Default steady-state response stays below the 400-token budget (JSON length heuristic).
    assert.ok(estimateTokens(obs) < 400, 'estimated tokens: ' + estimateTokens(obs));
    assert.ok(JSON.stringify(obs).length < 1600, 'JSON length: ' + JSON.stringify(obs).length);

    // Overlay handles are lightweight: { id, kind, rect, rev, stateHash }, no content echo.
    rt.paintFast({
      op: 'upsert', id: 'card-1', rect: { x: 10, y: 20, width: 300, height: 120 },
      kind: 'callout', content: 'huge payload '.repeat(200), quiz: { question: 'q', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] },
    }, 1100);
    const withOverlay = rt.observe({}, 1101);
    assert.ok(withOverlay.activeOverlays && withOverlay.activeOverlays.length === 1);
    const handle = withOverlay.activeOverlays![0] as OverlayHandle;
    assert.deepEqual(Object.keys(handle).sort(), ['id', 'kind', 'rect', 'rev', 'stateHash']);
    assert.equal(handle.id, 'card-1');
    assert.equal(handle.kind, 'callout');
    assert.deepEqual(handle.rect, { x: 10, y: 20, width: 300, height: 120 });
    assert.equal(typeof handle.rev, 'number');
    assert.match(handle.stateHash, /^[0-9a-f]{16}$/);
    assert.equal('op' in handle, false);
    assert.equal('content' in handle, false);
    assert.equal(JSON.stringify(withOverlay).includes('huge payload'), false);
  } finally {
    await rt.stop();
  }
});

test('sinceRev omits unchanged fields; UI events and painted overlay changes reappear', async () => {
  const rt = await seededRuntime();
  try {
    const first = rt.observe({}, 1000);
    const rev = first.rev;
    const unchanged = rt.observe({ sinceRev: rev }, 1001);
    assert.deepEqual(Object.keys(unchanged).sort(), ['rev', 'ts', 'viewMode']);
    assert.equal(unchanged.rev, rev);

    // A changed non-overlay field appears without echoing unchanged heavy fields.
    rt.ingestUiEvents([{ cardId: 'quiz-1', action: 'quiz_submit', selectedIds: ['a'], tsMs: 1002 }]);
    const afterUi = rt.observe({ sinceRev: rev }, 1003);
    assert.equal(afterUi.uiEvents?.length, 1);
    assert.equal(afterUi.uiEvents?.[0]?.action, 'quiz_submit');
    assert.equal('activeOverlays' in afterUi, false);
    assert.equal('spotlight' in afterUi, false);
    assert.ok(afterUi.rev > rev);

    // paint -> next observe includes lightweight activeOverlays handles (not PaintOps).
    const ack = rt.paintFast({
      op: 'upsert', id: 'card-1', rect: { x: 10, y: 20, width: 300, height: 120 },
      kind: 'callout', content: 'painted content',
    }, 1004);
    assert.ok(ack.rev > afterUi.rev);
    const afterPaint = rt.observe({ sinceRev: afterUi.rev }, 1005);
    assert.ok(Array.isArray(afterPaint.activeOverlays));
    assert.equal(afterPaint.activeOverlays?.length, 1);
    const handle = afterPaint.activeOverlays![0] as OverlayHandle;
    assert.equal(handle.id, 'card-1');
    assert.equal('op' in handle, false);
    assert.equal(afterPaint.uiEvents, undefined, 'unchanged uiEvents stay omitted');
    assert.equal('spotlight' in afterPaint, false, 'unchanged spotlight stays omitted');
    assert.ok(afterPaint.rev > afterUi.rev);

    // Nothing changed: the watermark advances with an otherwise empty response.
    const quiet = rt.observe({ sinceRev: afterPaint.rev }, 1006);
    assert.deepEqual(Object.keys(quiet).sort(), ['rev', 'ts', 'viewMode']);
    assert.equal(quiet.rev, afterPaint.rev);

    // Re-painting identical content keeps the overlay stateHash (and overlay rev).
    const beforeRepaint = rt.observe({ sinceRev: 0 }, 1007).activeOverlays?.[0] as OverlayHandle;
    rt.paintFast({
      op: 'upsert', id: 'card-1', rect: { x: 10, y: 20, width: 300, height: 120 },
      kind: 'callout', content: 'painted content',
    }, 1008);
    const afterRepaint = rt.observe({}, 1009).activeOverlays?.[0] as OverlayHandle;
    assert.equal(afterRepaint.stateHash, beforeRepaint.stateHash);
    assert.equal(afterRepaint.rev, beforeRepaint.rev);

    // Changing the content changes stateHash and the handle revision.
    rt.paintFast({
      op: 'upsert', id: 'card-1', rect: { x: 10, y: 20, width: 300, height: 120 },
      kind: 'callout', content: 'changed content',
    }, 1010);
    const mutated = rt.observe({}, 1011).activeOverlays?.[0] as OverlayHandle;
    assert.notEqual(mutated.stateHash, afterRepaint.stateHash);
    assert.ok(mutated.rev > afterRepaint.rev);
  } finally {
    await rt.stop();
  }
});

test('viewMode full keeps legacy full PaintOps/focus; delta returns legacy fields with handles', async () => {
  const rt = await seededRuntime();
  try {
    rt.paintFast({
      op: 'upsert', id: 'card-1', rect: { x: 10, y: 20, width: 300, height: 120 },
      kind: 'callout', content: 'full payload',
      quiz: { question: 'q', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] },
    }, 1000);

    const full = rt.observe({ viewMode: 'full' }, 1001);
    assert.equal(full.viewMode, 'full');
    assert.equal(full.spotlight, undefined);
    assert.ok(full.focus);
    assert.equal(full.focus!.gaze?.x, 480);
    const fullOp = full.activeOverlays![0] as PaintOp;
    assert.equal(fullOp.op, 'upsert');
    assert.equal(fullOp.op === 'upsert' && fullOp.content, 'full payload');
    for (const key of [
      'focus', 'activeOverlays', 'recentSignalsCount', 'inputNacks', 'voiceEvents', 'uiEvents',
      'latencyTraces', 'spatialObjects', 'visualSamples', 'spatialWorkspaces', 'gazePronouns',
      'cognitiveBlockage', 'ts', 'rev', 'viewMode',
    ]) {
      assert.ok(key in full, 'full view must keep legacy key ' + key);
    }
    assert.equal('spotlight' in full, false);

    // sinceRev works in full mode as well.
    const quietFull = rt.observe({ viewMode: 'full', sinceRev: full.rev }, 1002);
    assert.deepEqual(Object.keys(quietFull).sort(), ['rev', 'ts', 'viewMode']);

    const delta = rt.observe({ viewMode: 'delta' }, 1003);
    assert.equal(delta.viewMode, 'delta');
    assert.ok(delta.focus);
    assert.equal('op' in (delta.activeOverlays![0] as OverlayHandle), false);
    assert.equal((delta.activeOverlays![0] as OverlayHandle).id, 'card-1');
    assert.equal(delta.spotlight, undefined);
  } finally {
    await rt.stop();
  }
});

test('spotlight focus priority is Spatial Ink > UIA selection > gaze > pointer', () => {
  const base = focusFrame({ selection: { x: 10, y: 20 } });
  const inkEvent: UiEvent = {
    cardId: 'spatial-ink', action: 'spatialInkPrompt', tsMs: 1100,
    data: {
      anchors: [{ id: 'ink-1', text: 'move this', x: 40, y: 50, tsMs: 1050 }],
      submitTrigger: 'enter', submittedAtMs: 1100,
    },
  };
  assert.deepEqual(selectSpotlightFocus(base, [inkEvent]), {
    priority: 'spatial_ink', x: 40, y: 50, text: 'move this',
  });
  assert.equal(selectSpotlightFocus(base).priority, 'uia_selection');
  assert.equal(selectSpotlightFocus(base, []).priority, 'uia_selection');
  assert.equal(selectSpotlightFocus(focusFrame({ selection: null })).priority, 'gaze');
  assert.equal(selectSpotlightFocus(focusFrame({ selection: null, gaze: null })).priority, 'pointer');
  assert.deepEqual(selectSpotlightFocus(focusFrame({ selection: null, gaze: null, pointer: null })), { priority: 'none' });

  const activated: UiEvent = {
    cardId: 'spatial-ink', action: 'spatialInk.activated', event: 'spatialInk.activated', tsMs: 1200,
    data: { event: 'spatialInk.activated', id: 'ink-2', x: 70, y: 80, tsMs: 1200 },
  };
  assert.deepEqual(latestSpatialInkAnchor([inkEvent, activated]), { x: 70, y: 80, id: 'ink-2', tsMs: 1200 });
  const topLevel = {
    cardId: 'spatial-ink', action: 'spatialInk.activated', event: 'spatialInk.activated',
    x: 5, y: 6, id: 'ink-top', tsMs: 1300,
  } as unknown as UiEvent;
  assert.deepEqual(latestSpatialInkAnchor([topLevel]), { x: 5, y: 6, id: 'ink-top', tsMs: 1300 });
  // Malformed anchors are ignored; equal timestamps keep the first anchor (prompt primary).
  const malformed: UiEvent = {
    cardId: 'spatial-ink', action: 'spatialInkPrompt', tsMs: 1400,
    data: { anchors: [{ id: 'bad', x: 'nope', y: 1 }, { id: 'bad2', x: 1, y: Number.NaN }], submittedAtMs: 1400 },
  };
  assert.equal(latestSpatialInkAnchor([malformed]), undefined);
  assert.equal(latestSpatialInkAnchor([inkEvent, inkEvent])?.id, 'ink-1');
});

test('parafovea lists other windows as one-line handles from spatial objects', () => {
  const objects: SpatialObject[] = [
    { objectId: 'uia:7:1', source: 'uia', kind: 'uia.Window', label: 'Other App', box: { x: 1200, y: 0, width: 700, height: 600 }, hwnd: 202, firstSeenTs: 0, lastSeenTs: 0, relations: {} },
    { objectId: 'uia:7:2', source: 'uia', kind: 'uia.Button', label: 'ok', box: { x: 1300, y: 100, width: 50, height: 20 }, hwnd: 202, firstSeenTs: 0, lastSeenTs: 0, relations: {} },
    { objectId: 'uia:9:1', source: 'uia', kind: 'uia.Window', label: 'Third', box: { x: 2000, y: 0, width: 600, height: 500 }, hwnd: 303, firstSeenTs: 0, lastSeenTs: 0, relations: {} },
    { objectId: 'uia:5:1', source: 'uia', kind: 'uia.Window', label: 'Current', box: { x: 0, y: 0, width: 1000, height: 800 }, hwnd: HWND, firstSeenTs: 0, lastSeenTs: 0, relations: {} },
  ];
  const spot = buildAttentionSpotlight({ focus: focusFrame(), candidates: CANDIDATES, spatialObjects: objects, hwnd: HWND, tokenBudget: 400 });
  assert.deepEqual(spot.periphery.windows.map((entry) => entry.hwnd), [202, 303]);
  const first = spot.periphery.windows[0]!;
  assert.deepEqual(Object.keys(first).sort(), ['app', 'handle', 'hwnd', 'title']);
  assert.equal(first.app, 'pid:7');
  assert.equal(first.title, 'Other App');
  assert.equal(first.handle, 'win:202');
  assert.equal(spot.periphery.windows.some((entry) => entry.hwnd === HWND), false);
});

test('freeMargins falls back to the best visual sample when content geometry is unavailable', () => {
  const spot = buildAttentionSpotlight({
    focus: focusFrame(),
    candidates: [],
    visualSamples: [{
      rect: { x: 10, y: 20, width: 600, height: 400 }, marginPx: 32,
      backgroundRgb: [255, 255, 255], marginRgb: [250, 250, 250], contrast: 3, marginWhitespaceRatio: 0.8,
    }],
    tokenBudget: 400,
  });
  assert.equal(spot.parafovea.window.freeMargins.length, 2);
  assert.deepEqual(spot.parafovea.window.freeMargins.map((margin) => ({ side: margin.side, width: margin.width })), [
    { side: 'left', width: 32 }, { side: 'right', width: 32 },
  ]);
  assert.equal(spot.parafovea.window.freeMargins[1]?.x, 10 + 600 - 32);
});

test('tokenBudget splits 60/25/15 and trims ring content deterministically', () => {
  assert.deepEqual(splitSpotlightBudget(400), { total: 400, fovea: 240, parafovea: 100, periphery: 60 });
  assert.deepEqual(splitSpotlightBudget(200), { total: 200, fovea: 120, parafovea: 50, periphery: 30 });
  assert.equal(splitSpotlightBudget(400).fovea + splitSpotlightBudget(400).parafovea + splitSpotlightBudget(400).periphery, 400);

  const focus = focusFrame();
  const candidates: SceneCandidate[] = [WINDOW];
  for (let i = 0; i < 40; i += 1) {
    candidates.push({
      id: 'text-' + i, kind: 'ocr.word', label: 'word ' + i, text: 'word ' + i,
      box: { x: 400 + (i % 5) * 30, y: 360 + Math.floor(i / 5) * 20, width: 25, height: 14 },
    });
    candidates.push({
      id: 'button-' + i, kind: 'uia.Button', label: 'B' + i,
      box: { x: 540 + (i % 5) * 40, y: 360 + Math.floor(i / 5) * 24, width: 34, height: 20 },
    });
  }
  const roomy = buildAttentionSpotlight({ focus, candidates, hwnd: HWND, tokenBudget: 4000 });
  const tight = buildAttentionSpotlight({ focus, candidates, hwnd: HWND, tokenBudget: 400 });
  const tightAgain = buildAttentionSpotlight({ focus, candidates, hwnd: HWND, tokenBudget: 400 });
  assert.deepEqual(tight, tightAgain, 'trimming is deterministic');
  assert.equal(roomy.truncated, undefined);
  assert.equal(tight.truncated, true);
  assert.ok(estimateTokens(tight) <= tight.budget.total, 'whole spotlight fits its budget');
  assert.ok(estimateTokens(tight.fovea) <= tight.budget.fovea);
  assert.ok(estimateTokens(tight.parafovea) <= tight.budget.parafovea);
  assert.ok(estimateTokens(tight.periphery) <= tight.budget.periphery);
  const roomyCount = roomy.fovea.texts.length + roomy.fovea.controls.length;
  const tightCount = tight.fovea.texts.length + tight.fovea.controls.length;
  assert.ok(tightCount < roomyCount, 'tight budget drops fovea items');
  assert.ok(tightCount > 0, 'tight budget still keeps the closest items');

  const tiny = buildAttentionSpotlight({ focus, candidates, hwnd: HWND, tokenBudget: 120 });
  assert.ok(estimateTokens(tiny) <= 120, 'very tight budget still clamps to total');
  assert.ok(tiny.fovea.texts.length + tiny.fovea.controls.length < tightCount);
  assert.equal(estimateTokens(tiny), tiny.usedTokens);
});

test('estimateTokens is deterministic and CJK chars count as tokens', () => {
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);
  assert.equal(estimateTokens('中文'), 2);
  assert.equal(estimateTokens({ a: 1 }), estimateTokens(JSON.stringify({ a: 1 })));
  assert.equal(estimateTokens({ a: 1 }), 2);
});

test('MCP observe/paint schemas accept the Phase 1 fields and reject invalid values', async () => {
  const rt = new NewtypeRuntime();
  const handle = await startNewtypeMcpHttpServer(rt);
  try {
    const painted = await postMcp(handle.url, mcpRequest(1, 'tools/call', {
      name: 'newtype.paint',
      arguments: { op: { op: 'upsert', id: 'mcp-1', rect: { x: 1, y: 2, width: 30, height: 20 }, kind: 'outline', content: 'mcp' } },
    }));
    assert.equal(painted.json.result.isError, undefined, JSON.stringify(painted.json.result));
    const ack = painted.json.result.structuredContent;
    assert.deepEqual(Object.keys(ack).sort(), ['activeCount', 'id', 'ok', 'rev']);
    assert.equal(ack.id, 'mcp-1');
    assert.equal(ack.activeCount, 1);
    assert.equal(typeof ack.rev, 'number');
    assert.equal(JSON.stringify(ack).includes('activeOverlays'), false);

    const observed = await postMcp(handle.url, mcpRequest(2, 'tools/call', {
      name: 'newtype.observe',
      arguments: { viewMode: 'spotlight', sinceRev: 0, tokenBudget: 400 },
    }));
    assert.equal(observed.json.result.isError, undefined, JSON.stringify(observed.json.result));
    const body = observed.json.result.structuredContent as ObserveResult;
    assert.equal(body.viewMode, 'spotlight');
    assert.equal(typeof body.rev, 'number');
    assert.ok(body.spotlight);
    assert.equal(body.activeOverlays?.length, 1);
    assert.equal('op' in (body.activeOverlays![0] as OverlayHandle), false);
    assert.match((body.activeOverlays![0] as OverlayHandle).stateHash, /^[0-9a-f]{16}$/);

    const delta = await postMcp(handle.url, mcpRequest(3, 'tools/call', {
      name: 'newtype.observe', arguments: { viewMode: 'delta', sinceRev: body.rev },
    }));
    assert.equal(delta.json.result.isError, undefined, JSON.stringify(delta.json.result));

    const invalidMode = await postMcp(handle.url, mcpRequest(4, 'tools/call', {
      name: 'newtype.observe', arguments: { viewMode: 'giant' },
    }));
    assert.equal(invalidMode.json.result.isError, true);
    const negativeRev = await postMcp(handle.url, mcpRequest(5, 'tools/call', {
      name: 'newtype.observe', arguments: { sinceRev: -1 },
    }));
    assert.equal(negativeRev.json.result.isError, true);
    const zeroBudget = await postMcp(handle.url, mcpRequest(6, 'tools/call', {
      name: 'newtype.observe', arguments: { tokenBudget: 0 },
    }));
    assert.equal(zeroBudget.json.result.isError, true);

    const full = await postMcp(handle.url, mcpRequest(7, 'tools/call', {
      name: 'newtype.observe', arguments: { viewMode: 'full' },
    }));
    assert.equal(full.json.result.isError, undefined, JSON.stringify(full.json.result));
    const fullBody = full.json.result.structuredContent as ObserveResult;
    assert.equal(fullBody.viewMode, 'full');
    assert.ok(fullBody.focus);
    const fullOp = fullBody.activeOverlays![0] as PaintOp;
    assert.equal(fullOp.op, 'upsert');
    assert.equal(fullOp.op === 'upsert' && fullOp.content, 'mcp');
  } finally {
    await handle.close();
  }
});
