import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const hostJs = readFileSync(new URL('../assets/l1-host/host.js', import.meta.url), 'utf8');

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
  assert.ok(open >= 0, 'missing function body for ' + name);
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

function loadCollector(windowDpr, componentDpr) {
  const componentNode = {
    dataset: { componentId: 'card-1' },
    classList: { contains() { return false; } },
    closest() { return null; },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { x: 10, y: 20, width: 120, height: 60, left: 10, top: 20, right: 130, bottom: 80 }; },
  };
  const component = { devicePixelRatio: componentDpr, dpr: componentDpr, layoutScale: componentDpr };
  const context = vm.createContext({
    window: { devicePixelRatio: windowDpr, innerWidth: 800, innerHeight: 600 },
    state: { components: new Map([['card-1', component]]) },
    root: {
      querySelectorAll(selector) { return selector === '.l1-component' ? [componentNode] : []; },
      querySelector() { return null; },
    },
    spatial: { active: false },
  });
  vm.runInContext(
    functionBody('buildHitRegion') + '\n' + functionBody('collectHitRegions') + '\n;globalThis.__collect = collectHitRegions;',
    context,
    { filename: 'host.js#hit-region-dpi' },
  );
  return context;
}

test('collectHitRegions converts component rects with actual window DPR, never caller component DPR', () => {
  const collectBody = functionBody('collectHitRegions');
  assert.equal(collectBody.includes('layoutScale(component)'), false, 'hit regions must not trust caller-supplied component DPR');
  assert.ok(collectBody.includes('window.devicePixelRatio || 1'));
  const context = loadCollector(1.25, 0.8);
  const regions = context.__collect();
  assert.equal(regions.length, 1);
  assert.equal(regions[0].devicePixelRatio, 1.25);
  assert.equal(regions[0].physicalX, 12.5);
  assert.equal(regions[0].physicalY, 25);
  assert.equal(regions[0].physicalWidth, 150);
  assert.equal(regions[0].physicalHeight, 75);
  assert.equal(regions[0].x, 10);
  assert.equal(regions[0].width, 120);
});

test('collectHitRegions falls back to DPR 1 when window.devicePixelRatio is unavailable', () => {
  const context = loadCollector(0, 2);
  const regions = context.__collect();
  assert.equal(regions.length, 1);
  assert.equal(regions[0].devicePixelRatio, 1);
  assert.equal(regions[0].physicalX, 10);
  assert.equal(regions[0].physicalY, 20);
  assert.equal(regions[0].physicalWidth, 120);
  assert.equal(regions[0].physicalHeight, 60);
});
