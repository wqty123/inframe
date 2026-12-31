import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import defaultCatalog from '../assets/l1-host/components/index.mjs';

const hostJs = readFileSync(new URL('../assets/l1-host/host.js', import.meta.url), 'utf8');
const hostCss = readFileSync(new URL('../assets/l1-host/host.css', import.meta.url), 'utf8');
const componentsCss = readFileSync(new URL('../assets/l1-host/components/components.css', import.meta.url), 'utf8');
const indexHtml = readFileSync(new URL('../assets/l1-host/index.html', import.meta.url), 'utf8');
const protocol = readFileSync(new URL('../assets/l1-host/protocol.md', import.meta.url), 'utf8');

function functionBody(name) {
  const start = hostJs.indexOf('function ' + name + '(');
  assert.ok(start >= 0, 'missing function ' + name);
  let depth = 0;
  let open = -1;
  for (let i = hostJs.indexOf('(', start); i < hostJs.length; i += 1) {
    if (hostJs[i] === '(') depth += 1;
    else if (hostJs[i] === ')') {
      depth -= 1;
      if (depth === 0) { open = hostJs.indexOf('{', i); break; }
    }
  }
  assert.ok(open >= 0, 'missing body for ' + name);
  depth = 0;
  for (let i = open; i < hostJs.length; i += 1) {
    if (hostJs[i] === '{') depth += 1;
    else if (hostJs[i] === '}') {
      depth -= 1;
      if (depth === 0) return hostJs.slice(start, i + 1);
    }
  }
  throw new Error('unterminated function ' + name);
}

function loadWiringPure() {
  const start = hostJs.indexOf('// <l1-catalog-wiring-pure>');
  const end = hostJs.indexOf('// </l1-catalog-wiring-pure>');
  assert.ok(start >= 0 && end > start, 'missing catalog wiring pure block');
  const sent = [];
  const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const context = vm.createContext({
    isPlainObject,
    sendUiEvent: (cardId, action, details) => sent.push({ cardId, action, details }),
  });
  vm.runInContext(
    hostJs.slice(start, end) + '\n' + functionBody('forwardCatalogUiAction')
      + '\n;globalThis.__api = { catalogSpecFromComponent, catalogActionForwardPayload, forwardCatalogUiAction };',
    context,
    { filename: 'host.js#l1-catalog-wiring' },
  );
  return { api: context.__api, sent };
}

const plain = (value) => JSON.parse(JSON.stringify(value));
const hasCatalogType = (type) => defaultCatalog.has(type);
const SAMPLES = {
  inline_mask_text: { text: 'Replacement sentence' },
  metric_strip: { metrics: [{ label: 'Latency', value: '18 ms' }] },
  step_walkthrough: { steps: [{ title: 'Choose' }, { title: 'Ship' }], activeStep: 0 },
  comparison_pair: { left: { title: 'A' }, right: { title: 'B' } },
  key_value_grid: { rows: [{ key: 'Path', value: '/docs/a.pdf' }] },
  anchored_note: { body: 'Review this clause', anchorLabel: 'a.pdf · page 1' },
};

test('catalog wiring: host loads catalog CSS locally and advertises all six catalog types', () => {
  assert.ok(indexHtml.includes('<link rel="stylesheet" href="./components/components.css">'));
  assert.ok(indexHtml.indexOf('./host.css') < indexHtml.indexOf('./components/components.css'));
  assert.equal(indexHtml.includes('style="'), false);
  const readyStart = hostJs.indexOf("kind: 'host_ready'");
  const readySnippet = hostJs.slice(readyStart, readyStart + 1200);
  for (const type of Object.keys(SAMPLES)) assert.ok(readySnippet.includes("'" + type + "'"), 'missing host_ready capability ' + type);
  for (const token of ['.l1-ui-imt', '.l1-ui-widget', 'prefers-reduced-motion: reduce', 'forced-colors: active', '--l1-ink-rgb']) {
    assert.ok(componentsCss.includes(token), 'components.css missing ' + token);
  }
  assert.equal(/@import|https?:\/\//.test(componentsCss), false, 'catalog CSS must stay offline/self');
});

test('catalog wiring: parser accepts all six catalog specs via ui_catalog JSON and widget schemas validate them', () => {
  const { api } = loadWiringPure();
  for (const [type, props] of Object.entries(SAMPLES)) {
    const transport = { kind: 'diagram', diagram: { format: 'ui_catalog', content: JSON.stringify({ type, props }) } };
    const spec = api.catalogSpecFromComponent(transport, hasCatalogType);
    assert.ok(spec, 'spec missing for ' + type);
    assert.equal(spec.type, type);
    assert.deepEqual(plain(spec.props), props);
    assert.equal(defaultCatalog.validate(type, plain(spec.props)).ok, true, type + ' sample should validate against catalog schema');
  }
});

test('catalog wiring: parser accepts direct specs and diagram.format shortcut, rejects non-catalog formats', () => {
  const { api } = loadWiringPure();
  assert.deepEqual(plain(api.catalogSpecFromComponent({ type: 'inline_mask_text', props: { text: 'hello' } }, hasCatalogType)), {
    type: 'inline_mask_text', props: { text: 'hello' },
  });
  const shortcut = api.catalogSpecFromComponent({
    kind: 'diagram', diagram: { format: 'inline_mask_text', content: JSON.stringify({ text: 'shortcut', fontSize: 22 }) },
  }, hasCatalogType);
  assert.equal(shortcut.type, 'inline_mask_text');
  assert.deepEqual(plain(shortcut.props), { text: 'shortcut', fontSize: 22 });
  const surfaceEnvelope = api.catalogSpecFromComponent({
    kind: 'diagram', diagram: { format: 'ui_catalog', content: JSON.stringify({ type: 'metric_strip', surfaceId: 'surface-9', props: { metrics: [{ label: 'A', value: '1' }] } }) },
  }, hasCatalogType);
  assert.equal(surfaceEnvelope.surfaceId, 'surface-9');
  assert.equal(api.catalogSpecFromComponent({ kind: 'diagram', diagram: { format: 'calibration_target', content: '' } }, hasCatalogType), null);
  assert.equal(api.catalogSpecFromComponent({ kind: 'diagram', diagram: { format: 'mermaid', content: 'flowchart LR' } }, hasCatalogType), null);
  assert.equal(api.catalogSpecFromComponent({ type: 'chart', chart: {} }, hasCatalogType), null);
  assert.throws(() => api.catalogSpecFromComponent({ kind: 'diagram', diagram: { format: 'ui_catalog', content: '{bad json' } }, hasCatalogType), /invalid catalog spec JSON/);
  assert.throws(() => api.catalogSpecFromComponent({ kind: 'diagram', diagram: { format: 'inline_mask_text', content: 'not-json' } }, hasCatalogType), /invalid catalog props for inline_mask_text JSON/);
});

test('catalog wiring: newtype:ui-action detail forwards via the existing sendUiEvent interaction path', () => {
  const { api, sent } = loadWiringPure();
  const detail = {
    type: 'newtype.ui-action', version: 1, surfaceId: 'surface-9', componentId: 'metric-1',
    componentType: 'metric_strip', action: 'metric.select', payload: { index: 0, label: 'Latency' },
  };
  const forward = api.catalogActionForwardPayload(detail);
  assert.deepEqual(plain(forward), { cardId: 'metric-1', action: 'metric.select', data: detail });
  assert.equal(api.forwardCatalogUiAction(detail), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].cardId, 'metric-1');
  assert.equal(sent[0].action, 'metric.select');
  assert.equal(sent[0].details.data.componentType, 'metric_strip');
  assert.equal(sent[0].details.event, 'metric.select');
  assert.equal(api.forwardCatalogUiAction({ type: 'other', componentId: 'c', action: 'x' }), false);
  assert.equal(api.forwardCatalogUiAction({ type: 'newtype.ui-action', componentId: '', action: 'x' }), false);
});

function loadNormalizer() {
  const context = vm.createContext({ defaultCatalog });
  const source = [
    hostJs.slice(hostJs.indexOf('// <l1-catalog-wiring-pure>'), hostJs.indexOf('// </l1-catalog-wiring-pure>')),
    functionBody('isPlainObject'), functionBody('inferType'), functionBody('paintId'), functionBody('normalizeComponent'),
    ';globalThis.__normalizeComponent = normalizeComponent;',
  ].join('\n');
  vm.runInContext(source, context, { filename: 'host.js#normalize-catalog' });
  return context.__normalizeComponent;
}

test('catalog wiring: normalizeComponent resolves ui_catalog JSON and is idempotent on the second pass', () => {
  const normalize = loadNormalizer();
  const raw = {
    kind: 'diagram', id: 'mask-1',
    diagram: { format: 'ui_catalog', content: JSON.stringify({ type: 'inline_mask_text', props: { text: 'Hello', fontSize: 24 } }) },
  };
  const once = normalize(raw);
  assert.equal(once.type, 'inline_mask_text');
  assert.equal(once.__l1CatalogSpec.type, 'inline_mask_text');
  assert.equal(once.__l1CatalogSpec.props.text, 'Hello');
  assert.equal(once.props.text, 'Hello');
  const twice = normalize(once);
  assert.equal(twice.type, 'inline_mask_text');
  assert.equal(twice.__l1CatalogSpec.props.text, 'Hello');
  assert.equal(twice.props.fontSize, 24);
  const next = normalize({ ...twice, diagram: { format: 'ui_catalog', content: JSON.stringify({ type: 'inline_mask_text', props: { text: 'Hello streamed' } }) } });
  assert.equal(next.__l1CatalogSpec.props.text, 'Hello streamed');
  const literal = normalize({ kind: 'diagram', id: 'shotcut-1', diagram: { format: 'metric_strip', content: JSON.stringify({ metrics: [{ label: 'A', value: '1' }] }) } });
  assert.equal(literal.type, 'metric_strip');
  assert.equal(literal.__l1CatalogSpec.props.metrics.length, 1);
  const bad = normalize({ kind: 'diagram', id: 'bad-1', diagram: { format: 'ui_catalog', content: '{bad' } });
  assert.equal(bad.type, 'ui-catalog-error');
  assert.match(bad.__l1CatalogError, /invalid catalog spec JSON/);
  const calibration = normalize({ kind: 'diagram', id: 'cal-1', diagram: { format: 'calibration_target', content: '' } });
  assert.equal(calibration.type, 'calibration-target');
  assert.equal(calibration.__l1CatalogSpec, undefined);
});

test('catalog wiring: host render path uses defaultCatalog.render and patchElement with in-place afterMount', () => {
  for (const token of [
    "import('./components/index.mjs')",
    'defaultCatalog.render(',
    'patchElement(existing, node)',
    "root.addEventListener('newtype:ui-action'",
    'function forwardCatalogUiAction(',
    'defaultCatalog.afterMount(',
    'if (component.__l1CatalogSpec) return buildCatalogContent(component);',
    'loadCatalogModule().then(start)',
  ]) assert.ok(hostJs.includes(token), 'host missing wiring token: ' + token);
  const renderBody = functionBody('renderCatalogContent');
  assert.ok(renderBody.includes('defaultCatalog.render('));
  assert.equal(renderBody.includes('innerHTML'), false, 'catalog render path must not inject HTML strings');
  const mountBody = functionBody('mountComponent');
  assert.ok(mountBody.includes('patchElement(existing, node)'));
  assert.ok(mountBody.includes('afterMountCatalogContent(existing, component)'));
  const contentBody = functionBody('buildContent');
  assert.ok(contentBody.includes('if (component.__l1CatalogSpec) return buildCatalogContent(component);'));
  assert.ok(functionBody('buildComponent').includes('buildContent(component)'));
});

test('catalog wiring: legacy calibration target, Mermaid and window-DPR scripts remain intact', () => {
  for (const token of [
    "format === 'calibration_target'", "return 'calibration-target'", 'function updateCalibrationTarget(',
    'window.devicePixelRatio || 1', 'SVG_CSS_FORBIDDEN_TOKEN_RE', 'SVG_SAFE_CSS_PROPERTIES',
    "case 'calibration-target':", 'renderMermaid(component)',
  ]) assert.ok(hostJs.includes(token), 'legacy host contract token missing: ' + token);
  assert.ok(protocol.includes('ui_catalog') && protocol.includes('calibration_target'));
});
