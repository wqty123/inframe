import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BARE_OBSERVE_DESKTOP_WINDOW_LIMIT,
  bareObserveDesktopWindowCandidates,
  buildAttentionSpotlight,
  buildBareObserveDesktopFallback,
} from '../src/attention.js';
import { BARE_OBSERVE_DESKTOP_CACHE_TTL_MS, NewtypeRuntime } from '../src/bridge.js';
import {
  collectBareObserveDesktopFallback,
  type DesktopWindowEnumerator,
} from '../src/desktop-window-probe.js';
import type { FocusFrame, SceneCandidate } from '../src/types.js';

const FOCUS: FocusFrame = {
  ts: 0,
  pointer: null,
  selection: null,
  gaze: null,
  resolvedCandidate: null,
  deicticRefs: [],
};

const WINDOW_ROWS = [
  {
    hwnd: 202, title: 'Background   notes', rect: { x: 40, y: 60, width: 500, height: 300 },
    foreground: false, processId: 8,
  },
  {
    hwnd: 101, title: 'Foreground\tApp', rect: { x: 10, y: 20, width: 640, height: 480 },
    foreground: true, processId: 7,
  },
  {
    hwnd: 303, title: 'Third window', rect: { x: -800, y: 0, width: 800, height: 600 },
    foreground: false, processId: 9,
  },
] as const;


test('default desktop fallback probe is bounded and fail-soft even when the backend is unavailable', () => {
  const fallback = collectBareObserveDesktopFallback();
  assert.ok(Array.isArray(fallback.windows));
  assert.ok(fallback.windows.length <= BARE_OBSERVE_DESKTOP_WINDOW_LIMIT);
  assert.ok(fallback.textSummary === null || typeof fallback.textSummary.text === 'string');
  if (fallback.unavailableReason !== undefined) {
    assert.deepEqual(fallback.windows, []);
    assert.equal(fallback.textSummary, null);
  }
  for (const window of fallback.windows) {
    assert.ok(Number.isSafeInteger(window.hwnd) && window.hwnd > 0);
    assert.ok(window.title.length > 0);
    assert.ok(window.rect.width > 0 && window.rect.height > 0);
    assert.equal(typeof window.foreground, 'boolean');
    assert.ok(window.title.length <= 120);
  }
});
test('bounded desktop fallback sanitizes, deduplicates, foreground-first and never returns invalid rows', () => {
  const fallback = buildBareObserveDesktopFallback([
    ...WINDOW_ROWS,
    { hwnd: 101, title: 'duplicate foreground', rect: { x: 1, y: 1, width: 10, height: 10 }, foreground: false },
    { hwnd: 44, title: '   ', rect: { x: 0, y: 0, width: 100, height: 100 }, foreground: false },
    { hwnd: 45, title: 'zero rect', rect: { x: 0, y: 0, width: 0, height: 100 }, foreground: false },
    { hwnd: 0, title: 'bad hwnd', rect: { x: 0, y: 0, width: 100, height: 100 }, foreground: false },
    { hwnd: 46, title: 'nan rect', rect: { x: Number.NaN, y: 0, width: 100, height: 100 }, foreground: false },
  ]);
  assert.deepEqual(fallback.windows.map((window) => window.hwnd), [101, 202, 303]);
  assert.equal(fallback.windows[0]!.foreground, true);
  assert.equal(fallback.windows[0]!.title, 'Foreground App', 'control chars/whitespace sanitized');
  assert.equal(fallback.windows[1]!.title, 'Background notes');
  assert.equal(fallback.textSummary?.source, 'window-titles');
  assert.equal(fallback.textSummary?.windowCount, 3);
  assert.equal(fallback.textSummary?.foregroundHwnd, 101);
  assert.match(fallback.textSummary?.text ?? '', /^foreground: Foreground App/);

  const limited = buildBareObserveDesktopFallback(WINDOW_ROWS, { maxWindows: 2, maxTitleChars: 8, maxSummaryChars: 16 });
  assert.equal(limited.windows.length, 2);
  assert.equal(limited.windows[0]!.hwnd, 101, 'foreground row is kept even though it is not first in raw input');
  assert.equal(limited.windows[0]!.title.length, 8);
  assert.equal(limited.truncated, true);
  assert.equal(limited.textSummary?.truncated, true);
  assert.ok((limited.textSummary?.text.length ?? 0) <= 16);
  assert.deepEqual(buildBareObserveDesktopFallback([]), { windows: [], textSummary: null });

  const autoCandidates = bareObserveDesktopWindowCandidates(fallback.windows);
  assert.equal(autoCandidates.length, 3);
  assert.equal(autoCandidates[0]!.id, 'desktop-window:101');
  assert.equal(autoCandidates[0]!.kind, 'uia.window');
  assert.deepEqual(autoCandidates[0]!.box, { x: 10, y: 20, width: 640, height: 480 });
});

test('desktop fallback probe is fail-soft for timeout, enumeration errors, unavailable and non-Windows', () => {
  let clock = 0;
  const now = () => clock;
  const fast: DesktopWindowEnumerator = (options) => {
    clock += 2;
    assert.equal(options.deadline, 50);
    assert.equal(options.maxWindows, BARE_OBSERVE_DESKTOP_WINDOW_LIMIT);
    assert.equal(options.maxCalls, 1024);
    return { windows: WINDOW_ROWS };
  };
  const ok = collectBareObserveDesktopFallback({ timeoutMs: 50 }, { platform: 'win32', now, enumerate: fast });
  assert.equal(ok.windows.length, 3);
  assert.equal(ok.unavailableReason, undefined);

  clock = 0;
  const timedOut = collectBareObserveDesktopFallback(
    { timeoutMs: 50 },
    { platform: 'win32', now, enumerate: () => ({ windows: WINDOW_ROWS, timedOut: true }) },
  );
  assert.deepEqual(timedOut.windows, [], 'timed-out enumeration must fail to empty windows');
  assert.equal(timedOut.textSummary, null);
  assert.equal(timedOut.unavailableReason, 'timeout');

  clock = 0;
  const overBudget: DesktopWindowEnumerator = (options) => {
    clock = options.deadline + 1;
    return { windows: WINDOW_ROWS };
  };
  const overtime = collectBareObserveDesktopFallback({ timeoutMs: 50 }, { platform: 'win32', now, enumerate: overBudget });
  assert.deepEqual(overtime.windows, []);
  assert.equal(overtime.unavailableReason, 'timeout');

  const errored = collectBareObserveDesktopFallback({ timeoutMs: 50 }, {
    platform: 'win32', enumerate: () => { throw new Error('provider crashed'); },
  });
  assert.deepEqual(errored.windows, []);
  assert.equal(errored.unavailableReason, 'enumeration-error');

  const unavailable = collectBareObserveDesktopFallback({ timeoutMs: 50 }, {
    platform: 'win32', enumerate: () => ({ windows: [], unavailableReason: 'enumeration-unavailable' }),
  });
  assert.deepEqual(unavailable.windows, []);
  assert.equal(unavailable.unavailableReason, 'enumeration-unavailable');

  let linuxCalled = false;
  const linux = collectBareObserveDesktopFallback({ timeoutMs: 50 }, {
    platform: 'linux', enumerate: () => { linuxCalled = true; return { windows: WINDOW_ROWS }; },
  });
  assert.equal(linuxCalled, false);
  assert.deepEqual(linux.windows, []);
  assert.equal(linux.unavailableReason, 'unsupported-platform');
});

test('bare runtime.observe auto-populates desktop windows, foreground skeleton and lightweight text summary', async () => {
  const fallback = buildBareObserveDesktopFallback(WINDOW_ROWS);
  let probeCalls = 0;
  const runtime = new NewtypeRuntime({
    permissionMode: 'full_access',
    bareObserveDesktopProbe: () => { probeCalls += 1; return fallback; },
  });
  await runtime.start();
  try {
    const observed = runtime.observe({});
    assert.equal(probeCalls, 1);
    const spotlight = observed.spotlight;
    assert.ok(spotlight);
    assert.deepEqual(spotlight.desktopWindows, fallback.windows);
    assert.deepEqual(spotlight.desktopTextSummary, fallback.textSummary);
    assert.equal(spotlight.parafovea.window.title, 'Foreground App');
    assert.equal(spotlight.parafovea.window.hwnd, 101);
    assert.deepEqual(spotlight.parafovea.window.box, { x: 10, y: 20, width: 640, height: 480 });
    assert.match(spotlight.desktopTextSummary?.text ?? '', /Foreground App/);
    assert.ok(spotlight.usedTokens <= spotlight.budget.total, 'fallback fields stay in the spotlight token budget');
    assert.equal(observed.untrustedScreenContent?.items.some((item) => item.text === 'Foreground App'), true);

    // Explicit candidates (even an empty array) and an existing scene snapshot remain authoritative.
    const explicitEmpty = runtime.observe({ candidates: [] });
    assert.equal(probeCalls, 1, 'explicit candidates must not invoke the desktop fallback probe');
    assert.equal('desktopWindows' in (explicitEmpty.spotlight ?? {}), false);
    assert.equal('desktopTextSummary' in (explicitEmpty.spotlight ?? {}), false);

    const explicitCandidate: SceneCandidate = {
      id: 'caller-candidate', kind: 'ocr.word', label: 'caller text',
      box: { x: 0, y: 0, width: 20, height: 20 },
    };
    const explicit = runtime.observe({ candidates: [explicitCandidate] });
    assert.equal(probeCalls, 1);
    assert.equal('desktopWindows' in (explicit.spotlight ?? {}), false);

    runtime.ingestSceneCandidates([explicitCandidate], 99);
    const fromScene = runtime.observe({});
    assert.equal(probeCalls, 1, 'ingested scene candidates must suppress the bare fallback');
    assert.equal('desktopWindows' in (fromScene.spotlight ?? {}), false);
  } finally {
    await runtime.stop();
  }
});

test('bare observe desktop probe failures fail soft and null disables the probe', async () => {
  const failing = new NewtypeRuntime({
    permissionMode: 'full_access',
    bareObserveDesktopProbe: () => { throw new Error('UIA exploded'); },
  });
  await failing.start();
  try {
    const observed = failing.observe({});
    assert.ok(observed.spotlight);
    assert.equal('desktopWindows' in observed.spotlight, false);
    assert.equal('desktopTextSummary' in observed.spotlight, false);
  } finally {
    await failing.stop();
  }

  let called = false;
  const disabled = new NewtypeRuntime({
    permissionMode: 'full_access',
    bareObserveDesktopProbe: null,
  });
  await disabled.start();
  try {
    const observed = disabled.observe({});
    assert.ok(observed.spotlight);
    assert.equal('desktopWindows' in observed.spotlight, false);
    assert.equal(called, false);
  } finally {
    await disabled.stop();
  }
});

test('desktop fallback fields respect small spotlight token budgets and remain optional otherwise', () => {
  const fallback = buildBareObserveDesktopFallback(WINDOW_ROWS);
  const candidates = bareObserveDesktopWindowCandidates(fallback.windows);
  const withoutFields = buildAttentionSpotlight({ focus: FOCUS, candidates, tokenBudget: 80 });
  assert.ok(withoutFields.usedTokens <= withoutFields.budget.total);
  assert.equal('desktopWindows' in withoutFields, false);
  assert.equal('desktopTextSummary' in withoutFields, false);

  const withFields = buildAttentionSpotlight({
    focus: FOCUS,
    candidates,
    tokenBudget: 80,
    desktopWindows: fallback.windows,
    desktopTextSummary: fallback.textSummary ?? undefined,
  });
  assert.ok(withFields.usedTokens <= withFields.budget.total, 'small budget trim must include desktop fields');
  if (withFields.desktopWindows !== undefined) {
    assert.ok(withFields.desktopWindows.length <= fallback.windows.length);
  }

  const withFieldsDefault = buildAttentionSpotlight({
    focus: FOCUS,
    candidates,
    desktopWindows: fallback.windows,
    desktopTextSummary: fallback.textSummary ?? undefined,
  });
  assert.ok(withFieldsDefault.usedTokens <= withFieldsDefault.budget.total);
  assert.equal(withFieldsDefault.parafovea.window.title, 'Foreground App');
  assert.equal(withFieldsDefault.parafovea.window.hwnd, 101);
  assert.ok((withFieldsDefault.desktopWindows?.length ?? 0) > 0);
  assert.ok(withFieldsDefault.desktopTextSummary !== undefined);
});

test('bare observe desktop probe reuses one enumeration for a short TTL then refreshes', async () => {
  const firstFallback = buildBareObserveDesktopFallback(WINDOW_ROWS);
  const secondFallback = buildBareObserveDesktopFallback([WINDOW_ROWS[1]!]);
  let probeCalls = 0;
  const runtime = new NewtypeRuntime({
    permissionMode: 'full_access',
    bareObserveDesktopProbe: () => { probeCalls += 1; return probeCalls === 1 ? firstFallback : secondFallback; },
  });
  await runtime.start();
  try {
    const first = runtime.observe({}, 10_000);
    assert.equal(probeCalls, 1);
    assert.deepEqual(first.spotlight?.desktopWindows, firstFallback.windows);
    const cached = runtime.observe({}, 10_000 + BARE_OBSERVE_DESKTOP_CACHE_TTL_MS - 1);
    assert.equal(probeCalls, 1, 'probe must not run again inside the TTL');
    assert.deepEqual(cached.spotlight?.desktopWindows, firstFallback.windows);
    const refreshed = runtime.observe({}, 10_000 + BARE_OBSERVE_DESKTOP_CACHE_TTL_MS);
    assert.equal(probeCalls, 2, 'probe must refresh once the TTL expired');
    assert.deepEqual(refreshed.spotlight?.desktopWindows, secondFallback.windows);
  } finally {
    await runtime.stop();
  }
});
