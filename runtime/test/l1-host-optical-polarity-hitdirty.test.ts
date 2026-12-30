import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as vm from 'node:vm';

const HOST_DIR = new URL('../../../native/win-layer1/assets/l1-host/', import.meta.url);
const hostJs = readFileSync(new URL('host.js', HOST_DIR), 'utf8');

function functionSource(name: string): string {
  const marker = '  function ' + name + '(';
  const start = hostJs.indexOf(marker);
  assert.ok(start >= 0, 'missing host function: ' + name);
  const end = hostJs.indexOf('\n  }', start);
  assert.ok(end > start, 'unterminated host function: ' + name);
  return hostJs.slice(start, end + 4);
}

const contrastStart = hostJs.indexOf('// <l1-contrast-pure>');
const contrastEnd = hostJs.indexOf('// </l1-contrast-pure>', contrastStart);
assert.ok(contrastStart >= 0 && contrastEnd > contrastStart, 'missing l1-contrast-pure block');
const contrastPure = hostJs.slice(contrastStart, contrastEnd);

function close(actual: number, expected: number, tolerance = 0.01): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, 'expected ' + expected + ' +/- ' + tolerance + ', got ' + actual);
}

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function createContrastApi(): any {
  const context = vm.createContext({
    state: { theme: { hostBgRgb: [18, 22, 30], polarity: 'dark' } },
  });
  vm.runInContext([
    functionSource('isPlainObject'),
    contrastPure,
    functionSource('componentPolarity'),
  ].join('\n'), context);
  return vm.runInContext(
    '({ srgbChannelToLinear, polarityForRgb, resolveHostThemePatch, componentPolarity })',
    context,
  );
}

function createStyleSpy(): { values: Map<string, string>; calls: number; setProperty(name: string, value: string): void; removeProperty(name: string): string } {
  const values = new Map<string, string>();
  return {
    values,
    calls: 0,
    setProperty(name: string, value: string): void {
      this.calls += 1;
      values.set(name, String(value));
    },
    removeProperty(name: string): string {
      this.calls += 1;
      const previous = values.get(name) ?? '';
      values.delete(name);
      return previous;
    },
  };
}

function createComponentThemeHarness(): {
  state: any;
  applyComponentTheme(element: Record<string, any>, component: Record<string, any>): void;
  makeElement(): { element: Record<string, any>; style: ReturnType<typeof createStyleSpy> };
} {
  const state: any = {
    theme: {
      hostBgRgb: [18, 22, 30],
      polarity: 'dark',
      accentRgb: [112, 196, 255],
      fontScale: 1,
      lang: 'en',
      apca: { inkRgb: null, scrimRgb: null, scrimAlpha: 0, contrastLc: null, blendMode: null },
    },
  };
  const context = vm.createContext({
    state,
    isPlainObject: (value: unknown): boolean => value !== null && typeof value === 'object' && !Array.isArray(value),
    clamp: (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value)),
    hostLanguageTag: (): undefined => undefined,
  });
  vm.runInContext(contrastPure, context);
  vm.runInContext(functionSource('applyComponentTheme'), context);
  return {
    state,
    applyComponentTheme: vm.runInContext('applyComponentTheme', context),
    makeElement() {
      const style = createStyleSpy();
      return {
        style,
        element: {
          lang: '',
          dataset: {} as Record<string, string>,
          style,
          classList: { toggle: (): boolean => false },
          removeAttribute: (): void => {},
        },
      };
    },
  };
}

function createRefreshGeometryHarness(): any {
  let queues = 0;
  const spatial: any = { selected: new Set(['c1']) };
  const frame: any = { style: { left: '', top: '', width: '', height: '' } };
  const toolbar: any = { style: { left: '', top: '' } };
  const layer = {
    isConnected: true,
    querySelector(selector: string): any {
      if (selector === '.l1-spatial-frame') return frame;
      if (selector === '.l1-spatial-toolbar') return toolbar;
      return null;
    },
  };
  const context = vm.createContext({
    spatial,
    spatialLayerNode: layer,
    spatialUnionCss: (): Record<string, number> => ({ x: 11, y: 22, width: 120, height: 80 }),
    positionSpatialToolbar: (target: any, union: Record<string, number>): void => {
      target.style.left = union.x + 'px';
    },
    positionSpatialPins: (): void => {},
    queueHitReport: (): void => { queues += 1; },
  });
  vm.runInContext(functionSource('refreshSpatialFrameGeometry'), context);
  return {
    spatial,
    frame,
    toolbar,
    call: vm.runInContext('refreshSpatialFrameGeometry', context),
    queues: (): number => queues,
  };
}

function createDragRafHarness(): any {
  let queues = 0;
  let transforms = 0;
  const frames: Array<() => void> = [];
  const spatial = { selected: new Set<string>() };
  const drag: any = {
    pointerId: 7, latestX: 0, latestY: 0, startX: 0, startY: 0,
    originLeft: 10, originTop: 20, boxWidth: 100, boxHeight: 60,
    moved: false, raf: 0, node: { __l1DragDx: 0, __l1DragDy: 0 },
  };
  const context = vm.createContext({
    componentDrag: drag, COMPONENT_DRAG_SLOP: 2, spatial,
    clampDragToViewport: (dx: number, dy: number): Record<string, number> => ({ dx, dy }),
    dragViewportBounds: (): Record<string, number> => ({ width: 1000, height: 800 }),
    requestAnimationFrame: (callback: () => void): number => { frames.push(callback); return 43; },
    applyComponentTransform: (): void => { transforms += 1; },
    refreshSpatialFrameGeometry: (): void => {},
    queueHitReport: (): void => { queues += 1; },
  });
  vm.runInContext(functionSource('onComponentDragPointerMove'), context);
  return {
    drag, spatial, frames,
    move: vm.runInContext('onComponentDragPointerMove', context),
    queues: (): number => queues,
    transforms: (): number => transforms,
  };
}

function createChromeQueueHarness(): any {
  let queues = 0;
  let cleared = '';
  const stale = {
    get textContent(): string { return cleared; },
    set textContent(value: string) { cleared = value; },
  };
  const layer = { isConnected: true, querySelector: (): any => stale };
  const context = vm.createContext({
    spatial: { selected: new Set<string>() },
    spatialLayerNode: layer,
    queueHitReport: (): void => { queues += 1; },
  });
  vm.runInContext(functionSource('syncSpatialChrome'), context);
  return {
    layer,
    stale,
    call: vm.runInContext('syncSpatialChrome', context),
    queues: (): number => queues,
    clearedText: (): string => cleared,
  };
}

// ---------------------------------------------------------------------------
// Polarity / sRGB linear-light selection and component-level theme tokens.
// ---------------------------------------------------------------------------

test('host sRGB relative luminance is linear-light, not raw gamma channel comparison', () => {
  const api = createContrastApi();
  close(api.srgbChannelToLinear(0), 0, 1e-12);
  close(api.srgbChannelToLinear(255), 1, 1e-12);
  close(api.srgbChannelToLinear(128), 0.2158605, 1e-5);
  close(api.srgbChannelToLinear(10), 0.00303527, 1e-6);
  close(api.srgbChannelToLinear(255 * 0.04045), 0.04045 / 12.92, 1e-7);
  assert.equal(api.srgbChannelToLinear(-20), 0);
  assert.equal(api.srgbChannelToLinear(300), 1);

  // 185/255 would look "light" to a raw channel comparison (0.725 > 0.52)
  // but its linear luminance is 0.485, so the host polarity stays dark.
  assert.equal(api.polarityForRgb([185, 185, 185]), 'dark');
  assert.equal(api.polarityForRgb([190, 190, 190]), 'dark');
  assert.equal(api.polarityForRgb([191, 191, 191]), 'light');
  assert.equal(api.polarityForRgb([200, 200, 200]), 'light');
  assert.equal(api.polarityForRgb([255, 255, 255]), 'light');
  assert.equal(api.polarityForRgb([0, 0, 0]), 'dark');
  assert.equal(api.polarityForRgb([255, 0, 0]), 'dark');
  assert.equal(api.polarityForRgb([0, 255, 0]), 'light');
  assert.deepEqual(plain(api.resolveHostThemePatch({ hostBgRgb: [246, 244, 238] })), {
    rgb: [246, 244, 238], polarity: 'light',
  });
  assert.deepEqual(plain(api.resolveHostThemePatch({ hostBgRgb: [128, 128, 128] })), {
    rgb: [128, 128, 128], polarity: 'dark',
  });
});

test('componentPolarity reads normalized top-level host tokens and honors explicit per-component polarity', () => {
  const api = createContrastApi();
  assert.equal(api.componentPolarity({}), 'dark', 'tokenless component follows the global theme');
  assert.equal(api.componentPolarity({ hostBgRgb: [246, 244, 238] }), 'light',
    'normalized top-level #257 hostBgRgb must not fall back to global dark');
  assert.equal(api.componentPolarity({ hostBgRgb: [12, 16, 24] }), 'dark');
  assert.equal(api.componentPolarity({ hostPolarity: 'light' }), 'light',
    'explicit top-level polarity applies even when no background sample is present');
  assert.equal(api.componentPolarity({ host: { hostPolarity: 'light' } }), 'light',
    'persisted per-component host polarity applies without a background sample');
  assert.equal(api.componentPolarity({ host: { hostBgRgb: '246, 244, 238' } }), 'light');
  assert.equal(api.componentPolarity({ style: { backgroundRgb: [12, 16, 24] } }), 'dark');
  assert.equal(api.componentPolarity({ hostBgRgb: [255, 255, 255], hostPolarity: 'dark' }), 'dark',
    'explicit hostPolarity still wins over inference');
  assert.equal(api.componentPolarity({ hostPolarity: 'invalid', hostBgRgb: [246, 244, 238] }), 'light',
    'malformed polarity falls back to the valid background luminance');
  assert.equal(api.componentPolarity({ host: { hostPolarity: 'dark' }, hostPolarity: 'light' }), 'dark',
    'persisted host snapshot keeps precedence like hostThemeSource');
  assert.ok(functionSource('componentPolarity').includes('hostThemeSource(component)'));
  assert.ok(functionSource('runMermaidRender').includes('componentPolarity(component)'));
});

test('applyComponentTheme mirrors explicit per-component polarity without a background and keeps tokenless zero-style-write', () => {
  const h = createComponentThemeHarness();
  const tokenless = h.makeElement();
  h.applyComponentTheme(tokenless.element, { id: 'plain-text', content: 'plain' });
  assert.equal(tokenless.style.calls, 0, 'tokenless component still writes no style vars');
  assert.equal(tokenless.element.dataset.polarity, 'dark');

  const explicit = h.makeElement();
  h.applyComponentTheme(explicit.element, { id: 'explicit-light', hostPolarity: 'light' });
  assert.equal(explicit.element.dataset.polarity, 'light');
  assert.equal(explicit.style.values.get('--host-polarity'), 'light');
  assert.equal(explicit.style.values.has('--host-bg-rgb'), false);

  const topLevelBg = h.makeElement();
  h.applyComponentTheme(topLevelBg.element, { id: 'top-bg', hostBgRgb: [246, 244, 238] });
  assert.equal(topLevelBg.element.dataset.polarity, 'light');
  assert.equal(topLevelBg.style.values.get('--host-bg-rgb'), '246, 244, 238');
  assert.equal(topLevelBg.style.values.get('--host-polarity'), 'light');

  const darkBg = h.makeElement();
  h.applyComponentTheme(darkBg.element, { id: 'dark-bg', hostBgRgb: [12, 16, 24] });
  assert.equal(darkBg.element.dataset.polarity, 'dark');
  assert.equal(darkBg.style.values.get('--host-polarity'), 'dark');

  const nested = h.makeElement();
  h.applyComponentTheme(nested.element, { id: 'nested', host: { hostBgRgb: '255, 255, 255', hostPolarity: 'light' } });
  assert.equal(nested.element.dataset.polarity, 'light');
  assert.equal(nested.style.values.get('--host-bg-rgb'), '255, 255, 255');
});

// ---------------------------------------------------------------------------
// hitDirty: live geometry/style-only changes invalidate immediately, not only on drop.
// ---------------------------------------------------------------------------

test('live component drag rAF queues a hit-region invalidation while the pointer is still down', () => {
  const h = createDragRafHarness();
  const event = { pointerId: 7, clientX: 12, clientY: 9, cancelable: true, preventDefault(): void {} };
  h.move(event);
  assert.equal(h.drag.moved, true);
  assert.equal(h.queues(), 0, 'hit report is coalesced to the animation frame, not every raw pointermove');
  assert.equal(h.frames.length, 1);
  h.frames.shift()!();
  assert.equal(h.transforms(), 1);
  assert.equal(h.queues(), 1, 'the rAF apply of the live transform must mark hitDirty before drop');
  assert.equal(h.drag.raf, 0);

  h.move({ pointerId: 7, clientX: 20, clientY: 14, cancelable: true, preventDefault(): void {} });
  assert.equal(h.frames.length, 1);
  h.frames.shift()!();
  assert.equal(h.queues(), 2, 'each changed animation frame triggers exactly one coalesced invalidation');
});

test('spatial frame/toolbar style moves and chrome rebuilds queue hit-region invalidations', () => {
  const geometry = createRefreshGeometryHarness();
  geometry.call();
  assert.equal(geometry.frame.style.width, '120px');
  assert.equal(geometry.frame.style.height, '80px');
  assert.equal(geometry.toolbar.style.left, '11px');
  assert.equal(geometry.queues(), 1, 'style-only frame/toolbar moves must call queueHitReport');
  geometry.spatial.selected.clear();
  geometry.call();
  assert.equal(geometry.queues(), 1, 'no selected frame means no geometry change to report');

  const chrome = createChromeQueueHarness();
  chrome.call();
  assert.equal(chrome.clearedText(), '');
  assert.equal(chrome.queues(), 1, 'removing a stale spatial selection must invalidate hit regions');

  assert.ok(functionSource('syncSpatialChrome').includes('selection.appendChild(toolbar);\n    queueHitReport();'));
  assert.ok(functionSource('refreshSpatialFrameGeometry').includes('positionSpatialPins();\n    queueHitReport();'));
  assert.ok(functionSource('onComponentDragPointerMove').includes('queueHitReport();'));
  assert.ok(functionSource('clearComponents').includes('queueHitReport()'));
  assert.ok(functionSource('renderAll').includes('queueHitReport()'));
  assert.ok(functionSource('removeComponent').includes('queueHitReport()'));
  assert.ok(hostJs.includes('new MutationObserver(queueHitReport)'));
});

test('the hitDirty gate coalesces live invalidation marks into one frame and an explicit flush clears the queued duplicate', () => {
  const start = hostJs.indexOf('// <l1-hit-gate-pure>');
  const end = hostJs.indexOf('// </l1-hit-gate-pure>', start);
  assert.ok(start >= 0 && end > start, 'missing l1-hit-gate-pure block');
  const gateApi = vm.runInContext(hostJs.slice(start, end) + '\n;({ createHitReportGate })', vm.createContext({}));
  const frames: Array<() => void> = [];
  let sends = 0;
  const gate = gateApi.createHitReportGate((callback: () => void): number => { frames.push(callback); return frames.length; }, (): void => { sends += 1; });
  gate.markDirty(); // pointermove/rAF invalidation
  gate.markDirty(); // second style/geometry path in the same frame
  gate.markDirty(); // chrome rebuild
  assert.equal(frames.length, 1, 'multiple hitDirty marks share one scheduled frame');
  frames.shift()!();
  assert.equal(sends, 1, 'the live drag/move report is sent once');
  assert.equal(gate.isDirty(), false);

  gate.markDirty(); // e.g. geometry changed just before an explicit snapshot request
  assert.equal(frames.length, 1);
  gate.sendNow();
  assert.equal(sends, 2);
  frames.shift()!();
  assert.equal(sends, 2, 'the stale queued frame does not double-send after sendNow');
});
