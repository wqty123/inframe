import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const hostJs = readFileSync(new URL('../assets/l1-host/host.js', import.meta.url), 'utf8');
const hostCss = readFileSync(new URL('../assets/l1-host/host.css', import.meta.url), 'utf8');

function pureBlock(tag) {
  const start = hostJs.indexOf('// <' + tag + '>');
  const end = hostJs.indexOf('// </' + tag + '>');
  assert.ok(start >= 0 && end > start, 'missing pure block ' + tag);
  return hostJs.slice(start, end);
}

function loadPure(tag, names) {
  const context = vm.createContext({});
  vm.runInContext(
    pureBlock(tag) + '\n;globalThis.__api = {' + names.join(', ') + '};',
    context,
    { filename: 'host.js#' + tag },
  );
  return context.__api;
}

function functionBody(name) {
  const start = hostJs.indexOf('function ' + name + '(');
  assert.ok(start >= 0, 'missing function ' + name);
  let parenDepth = 0;
  let cursor = hostJs.indexOf('(', start);
  for (; cursor < hostJs.length; cursor += 1) {
    if (hostJs[cursor] === '(') parenDepth += 1;
    else if (hostJs[cursor] === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) break;
    }
  }
  const open = hostJs.indexOf('{', cursor);
  let depth = 0;
  for (let index = open; index < hostJs.length; index += 1) {
    if (hostJs[index] === '{') depth += 1;
    else if (hostJs[index] === '}') {
      depth -= 1;
      if (depth === 0) return hostJs.slice(start, index + 1);
    }
  }
  throw new Error('unterminated function ' + name);
}

test('contrast: polarityForRgb uses linear sRGB relative luminance for mid-grays', () => {
  const { polarityForRgb } = loadPure('l1-contrast-pure', ['polarityForRgb']);
  assert.equal(polarityForRgb([0, 0, 0]), 'dark');
  assert.equal(polarityForRgb([255, 255, 255]), 'light');
  for (const gray of [133, 150, 170, 185]) {
    assert.equal(
      polarityForRgb([gray, gray, gray]),
      'dark',
      'mid-gray rgb(' + gray + ') must not be misclassified as light',
    );
  }
  assert.equal(polarityForRgb([200, 200, 200]), 'light');
  assert.equal(polarityForRgb([250, 250, 250]), 'light');
  assert.equal(polarityForRgb([255, 0, 0]), 'dark');
  assert.equal(polarityForRgb([0, 255, 0]), 'light');
});

test('contrast: resolveHostThemePatch derives light from white and ignores malformed RGB', () => {
  const { resolveHostThemePatch } = loadPure('l1-contrast-pure', ['resolveHostThemePatch']);
  const resolve = (patch) => JSON.parse(JSON.stringify(resolveHostThemePatch(patch)));
  assert.deepEqual(resolve({ hostBgRgb: [255, 255, 255] }), {
    rgb: [255, 255, 255],
    polarity: 'light',
  });
  assert.deepEqual(resolve({ hostBgRgb: [246, 241, 231] }), {
    rgb: [246, 241, 231],
    polarity: 'light',
  });
  assert.deepEqual(resolve({ hostBgRgb: [128, 128, 128] }), {
    rgb: [128, 128, 128],
    polarity: 'dark',
  });
  assert.deepEqual(resolve({ hostBgRgb: '246, 241, 231' }), {
    rgb: [246, 241, 231],
    polarity: 'light',
  });
  for (const invalid of ['not an rgb', '', null, [1, 2], { r: 1, g: 2 }, [1, null, 3]]) {
    assert.deepEqual(
      resolve({ hostBgRgb: invalid }),
      { rgb: null, polarity: null },
      'invalid hostBgRgb must not map to black: ' + JSON.stringify(invalid),
    );
  }
  assert.deepEqual(resolve({ hostBgRgb: [255, 255, 255], hostPolarity: 'dark' }), {
    rgb: [255, 255, 255],
    polarity: 'dark',
  });
  assert.deepEqual(resolve({ hostPolarity: 'light' }), {
    rgb: null,
    polarity: 'light',
  });
  assert.deepEqual(resolve({}), { rgb: null, polarity: null });
});

test('contrast: handleLayoutSync uses the resolved polarity and never substitutes black', () => {
  const body = functionBody('handleLayoutSync');
  assert.ok(body.includes('resolveHostThemePatch(patch)'));
  assert.ok(body.includes('node.dataset.polarity = theme.polarity'));
  assert.ok(body.includes("node.style.setProperty('--host-bg-rgb', theme.rgb.join(', '))"));
  assert.ok(body.includes('node.dataset.hostPolarity = theme.polarity'));
  assert.equal(
    body.includes('normalizeRgb(patch.hostBgRgb'),
    false,
    'the old [0, 0, 0] fallback must be gone',
  );
});

test('hitDirty gate: coalesces invalidations and skips a stale frame after an explicit flush', () => {
  const { createHitReportGate } = loadPure('l1-hit-gate-pure', ['createHitReportGate']);
  const frames = [];
  let sends = 0;
  const gate = createHitReportGate((callback) => frames.push(callback), () => {
    sends += 1;
  });

  assert.equal(gate.isDirty(), true);
  gate.markDirty();
  gate.markDirty();
  assert.equal(frames.length, 1, 'repeated invalidations share one scheduled frame');
  frames.shift()();
  assert.equal(sends, 1);
  assert.equal(gate.isDirty(), false);
  assert.equal(frames.length, 0);

  gate.markDirty();
  assert.equal(frames.length, 1);
  gate.sendNow();
  assert.equal(sends, 2);
  assert.equal(gate.isDirty(), false);
  frames.shift()();
  assert.equal(sends, 2, 'an already-queued frame must not send after sendNow');

  gate.markDirty();
  gate.markDirty();
  frames.shift()();
  assert.equal(sends, 3);
  assert.equal(gate.isDirty(), false);
});

test('hitDirty gate: queueHitReport and request_hit_regions use the gate', () => {
  assert.match(hostJs, /createHitReportGate\(requestAnimationFrame, sendHitRegions\)/);
  assert.ok(functionBody('queueHitReport').includes('hitReportGate.markDirty()'));
  const handler = functionBody('handleMessage');
  assert.ok(handler.includes("case 'request_hit_regions':"));
  assert.match(handler, /case 'request_hit_regions':\s*hitReportGate\.sendNow\(\);/);
});

test('observer cleanup: disposeComponentObservers disconnects each disposer and clears it', () => {
  const { disposeComponentObservers } = loadPure('l1-observer-cleanup-pure', ['disposeComponentObservers']);
  const calls = [];
  const child = { __l1Dispose: () => calls.push('child') };
  const throwing = {
    __l1Dispose: () => {
      calls.push('throwing');
      throw new Error('dispose failed');
    },
  };
  const scope = {
    nodeType: 1,
    __l1Dispose: () => calls.push('scope'),
    querySelectorAll: () => [child, throwing],
  };

  assert.equal(disposeComponentObservers(scope), 3);
  assert.deepEqual(calls, ['scope', 'child', 'throwing']);
  assert.equal(scope.__l1Dispose, null);
  assert.equal(child.__l1Dispose, null);
  assert.equal(throwing.__l1Dispose, null);
  assert.equal(disposeComponentObservers(null), 0);
  assert.equal(disposeComponentObservers(scope), 0, 'cleanup is idempotent');
});

test('observer cleanup: Live Surface ResizeObserver is disconnected on replace/remove/clear', () => {
  assert.ok(hostJs.includes('wrap.__l1Dispose = disposeResizeObserver;'));
  assert.ok(hostJs.includes('observer.disconnect();'));
  assert.ok(hostJs.includes('cancelAnimationFrame(pendingResize);'));
  assert.match(hostJs, /if \(!wrap\.isConnected\) \{ disposeResizeObserver\(\); return; \}/);

  for (const name of ['mountComponent', 'removeComponent', 'clearComponents', 'renderAll']) {
    assert.ok(functionBody(name).includes('disposeComponentObservers('), name + ' must dispose observers');
  }
  assert.ok(functionBody('mountComponent').includes('disposeComponentObservers(existing)'));
  assert.ok(functionBody('removeComponent').includes('disposeComponentObservers(existing)'));
});

test('presence: state normalisation accepts active/listening/processing and falls back to idle', () => {
  const { normalizePresenceState, PRESENCE_STATE_NAMES } = loadPure('l1-presence-pure', [
    'normalizePresenceState',
    'PRESENCE_STATE_NAMES',
  ]);
  assert.deepEqual([...PRESENCE_STATE_NAMES], ['idle', 'active', 'listening', 'processing']);
  assert.equal(normalizePresenceState('active'), 'active');
  assert.equal(normalizePresenceState(' LISTENING '), 'listening');
  assert.equal(normalizePresenceState('processing'), 'processing');
  assert.equal(normalizePresenceState(true), 'active');
  assert.equal(normalizePresenceState('on'), 'active');
  assert.equal(normalizePresenceState(false), 'idle');
  assert.equal(normalizePresenceState('off'), 'idle');
  assert.equal(normalizePresenceState('unknown'), 'idle');
  assert.equal(normalizePresenceState(undefined), 'idle');
  assert.equal(normalizePresenceState(null), 'idle');
});

test('presence: state/config/event hooks gate the root class and data attribute', () => {
  assert.ok(hostJs.includes("window.addEventListener('newtype-presence'"));
  assert.ok(hostJs.includes("root.classList.toggle('l1-presence-' + state, state === activeState);"));
  assert.ok(hostJs.includes('root.dataset.presence = activeState;'));
  assert.ok(hostJs.includes('delete root.dataset.presence;'));
  assert.ok(functionBody('setAmbientPresence').includes('normalizePresenceState(state)'));
  assert.ok(functionBody('configureAmbientPresence').includes('ambientPresenceEnabled = Boolean(options.enabled)'));

  const apiStart = hostJs.indexOf('window.__newtypeL1Host = {');
  assert.ok(apiStart >= 0);
  const api = hostJs.slice(apiStart);
  assert.ok(api.includes('presence: {'));
  assert.ok(api.includes('set: (state, options) => setAmbientPresence(state, options)'));
  assert.ok(api.includes('configure: (options) => configureAmbientPresence(options)'));
});

test('presence: state/config hooks toggle root classes and data attribute', () => {
  const classNames = new Set();
  const fakeRoot = {
    dataset: {},
    classList: {
      toggle(name, force) {
        if (force) classNames.add(name);
        else classNames.delete(name);
      },
    },
  };
  const blockEnd = hostJs.indexOf('// </l1-presence-pure>');
  const runtimeEnd = hostJs.indexOf('  function rgbTupleCss', blockEnd);
  assert.ok(blockEnd >= 0 && runtimeEnd > blockEnd);
  const context = vm.createContext({ root: fakeRoot });
  vm.runInContext(
    pureBlock('l1-presence-pure') + '\n' + hostJs.slice(blockEnd, runtimeEnd) +
      '\n;globalThis.__presence = { setAmbientPresence, configureAmbientPresence };',
    context,
    { filename: 'host.js#l1-presence-runtime' },
  );
  const api = context.__presence;

  let state = api.setAmbientPresence(' listening ');
  assert.equal(state.state, 'listening');
  assert.equal(state.enabled, true);
  assert.equal(fakeRoot.dataset.presence, 'listening');
  assert.deepEqual([...classNames], ['l1-presence-listening']);

  state = api.configureAmbientPresence({ enabled: false });
  assert.equal(state.enabled, false);
  assert.equal(classNames.size, 0);
  assert.equal(Object.hasOwn(fakeRoot.dataset, 'presence'), false);

  state = api.configureAmbientPresence({ enabled: true, state: 'processing' });
  assert.equal(state.state, 'processing');
  assert.deepEqual([...classNames], ['l1-presence-processing']);
  assert.equal(fakeRoot.dataset.presence, 'processing');

  state = api.setAmbientPresence(true);
  assert.equal(state.state, 'active');
  assert.deepEqual([...classNames], ['l1-presence-active']);
  assert.equal(fakeRoot.dataset.presence, 'active');

  state = api.setAmbientPresence('unknown');
  assert.equal(state.state, 'idle');
  assert.equal(classNames.size, 0);
  assert.equal(Object.hasOwn(fakeRoot.dataset, 'presence'), false);
});

test('presence: CSS is a 2px pointer-events-free breathing edge cue with idle opacity 0', () => {
  const ruleStart = hostCss.indexOf('#l1-root::after {');
  assert.ok(ruleStart >= 0, 'missing #l1-root::after presence rule');
  const ruleEnd = hostCss.indexOf('}', ruleStart);
  const rule = hostCss.slice(ruleStart, ruleEnd);
  assert.ok(rule.includes('width: 2px;'));
  assert.ok(rule.includes('height: 2px;'));
  assert.ok(rule.includes('border: 0;'));
  assert.ok(rule.includes('border-radius: 50%;'));
  assert.ok(rule.includes('opacity: 0;'));
  assert.ok(rule.includes('pointer-events: none;'));
  assert.ok(rule.includes('position: fixed;'));

  for (const state of ['active', 'listening', 'processing']) {
    assert.ok(hostCss.includes('#l1-root.l1-presence-' + state + '::after'));
    assert.ok(hostCss.includes('#l1-root[data-presence="' + state + '"]::after'));
  }
  assert.ok(hostCss.includes('@keyframes l1-presence-breathe'));
  assert.ok(hostCss.includes('animation: l1-presence-breathe'));
});

test('syntax: host.js parses as a classic script', () => {
  assert.doesNotThrow(() => new vm.Script(hostJs, { filename: 'host.js' }));
});

test('calibration target: diagram.format maps to the WebView2-owned bullseye renderer', () => {
  const context = vm.createContext({});
  vm.runInContext(functionBody('inferType') + '\n;globalThis.__api = { inferType };', context);
  assert.equal(context.__api.inferType({ kind: 'diagram', diagram: { format: 'calibration_target' } }), 'calibration-target');
  assert.equal(context.__api.inferType({ kind: 'diagram', diagram: { format: 'mermaid' } }), 'mermaid');
  assert.equal(context.__api.inferType({ kind: 'diagram', diagram: { format: 'calibration_target' } }) === 'calibration-target', true);
  assert.ok(functionBody('buildContent').includes('case \'calibration-target\':\n        return renderCalibrationTarget(component);'));
});

test('calibration target: upserts reuse DOM, stay frameless, pointer-transparent and outside hit regions', () => {
  const mount = functionBody('mountComponent');
  assert.ok(mount.includes("component.type === 'calibration-target'"));
  assert.ok(mount.includes('existing.dataset.componentType === \'calibration-target\''));
  assert.ok(mount.includes('updateCalibrationTarget(existing, component);'));
  assert.ok(mount.includes('applyPosition(existing, component);'));
  assert.ok(functionBody('collectHitRegions').includes("classList.contains('l1-type-calibration-target')"));
  assert.ok(hostCss.includes('.l1-component.l1-type-calibration-target'));
  assert.ok(hostCss.includes('min-width: 0;'));
  assert.ok(hostCss.includes('pointer-events: none;'));
  assert.ok(hostCss.includes('radial-gradient(circle closest-side at 50% 50%,'));
  assert.ok(hostCss.includes('--l1-calibration-accent: #ffd633;'));
  assert.ok(hostCss.includes('transition: left 120ms'));
  assert.ok(hostJs.includes("capabilities: ['quiz_card', 'chart', 'table', 'figure', 'math', 'mermaid', 'html_fragment', 'live_surface', 'calibration_target',"));
});
