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

const api = loadPure('l1-svg-pure', [
  'svgScopePrefix', 'isSafeSvgId', 'svgScopedId', 'scopeSvgCssValue',
  'sanitizeSvgCssDeclarations', 'scopeSvgFragmentUrls', 'scopeSvgStyleText',
]);

function lineArray(name) {
  const match = hostJs.match(new RegExp('const ' + name + ' = (\\[[^\\n]+\\]);'));
  assert.ok(match, 'missing ' + name);
  return vm.runInNewContext(match[1]);
}

test('SVG policy keeps style/id/marker attributes while forbidding active content', () => {
  const tags = lineArray('SVG_ALLOWED_TAGS');
  const attrs = lineArray('SVG_ALLOWED_ATTR');
  assert.ok(tags.includes('style'), 'Mermaid <style> must be retained for sanitization');
  assert.ok(tags.includes('marker'));
  assert.equal(tags.includes('script'), false);
  assert.equal(tags.includes('foreignObject'), false);
  assert.equal(attrs.includes('id'), true, 'Mermaid marker ids must survive sanitization');
  for (const attr of ['markerWidth', 'markerHeight', 'markerUnits', 'refX', 'refY', 'orient']) {
    assert.ok(attrs.includes(attr), 'missing marker attr ' + attr);
  }
  assert.equal(attrs.some((attr) => attr.toLowerCase().startsWith('on')), false);
  assert.equal(attrs.includes('href'), false);
  assert.equal(attrs.includes('xlink:href'), false);

  assert.ok(hostJs.includes("FORBID_TAGS: ['foreignObject', 'script', 'iframe', 'object', 'embed', 'audio', 'video']"));
  assert.ok(hostJs.includes("FORBID_ATTR: ['srcdoc', 'formaction', 'xlink:href', 'href', 'onerror', 'onload', 'onclick', 'name']"));
  assert.ok(hostJs.includes('cssSanitizer: (value) => sanitizeSvgCssDeclarations(value)'));
  assert.ok(hostJs.includes('applySvgSanitizeScope(template, scopePrefix)'));
  assert.ok(hostJs.includes('sanitizeSvg(svgSource, renderId)'));
  assert.doesNotThrow(() => new vm.Script(hostJs, { filename: 'host.js' }));
});

test('Mermaid node label centering attrs/CSS are allowed while CSS transform stays blocked', () => {
  const attrs = lineArray('SVG_ALLOWED_ATTR');
  for (const attr of ['dx', 'dy', 'alignment-baseline']) {
    assert.ok(attrs.includes(attr), 'missing Mermaid label centering attr ' + attr);
  }
  assert.ok(attrs.includes('transform'), 'SVG transform attribute stays allowed independently');
  const prefix = 'l1svg-7-centering-';
  const sanitized = api.sanitizeSvgCssDeclarations(
    'alignment-baseline: middle; text-align: center; transform: rotate(3deg); font-weight: 600',
    prefix,
  );
  assert.match(sanitized, /alignment-baseline:\s*middle/);
  assert.match(sanitized, /text-align:\s*center/);
  assert.match(sanitized, /font-weight:\s*600/);
  assert.equal(/transform\s*:/i.test(sanitized), false, 'CSS transform must remain blocked for security');
  const fallbackStart = hostCss.indexOf('.l1-mermaid svg .node text:not([text-anchor])');
  const fallbackEnd = hostCss.indexOf('.l1-mermaid svg .flowchart-link,');
  assert.ok(fallbackStart >= 0 && fallbackEnd > fallbackStart, 'missing Mermaid node centering fallback block');
  const fallback = hostCss.slice(fallbackStart, fallbackEnd);
  assert.ok(fallback.includes('.l1-diagram svg .node text:not([text-anchor])'));
  assert.ok(fallback.includes('text-anchor: middle;'));
  assert.ok(fallback.includes('text-align: center;'));
  assert.ok(fallback.includes('dominant-baseline: middle;'));
  assert.ok(fallback.includes('alignment-baseline: middle;'));
  assert.ok(fallback.includes(':not([dominant-baseline]):not([alignment-baseline])'), 'explicit Mermaid baseline attrs must not be overridden');
});

test('Mermaid style rules preserve safe presentation properties and scope selectors', () => {
  const prefix = 'l1svg-7-mermaid-a-';
  const root = prefix + 'root';
  const input = [
    '#root { font-family: "trebuchet ms", verdana, sans-serif; }',
    '#root .edgePath path, #root .flowchart-link { fill: none; stroke: #9aa7b8; stroke-width: 2px; stroke-dasharray: 3 3; stroke-linecap: round; }',
    '#root .node .label-container { fill: #ECECFF; stroke: #9370DB; stroke-width: 1.5px; opacity: .98; }',
    '#root .label text { font-size: 16px; text-anchor: middle; dominant-baseline: middle; fill: #333333; }',
    '#root .bad { position: fixed; inset: 0; z-index: 9999; background-image: url(https://evil.example/x.png); transform: rotate(3deg); }',
    '.node rect { stroke: #445566; }',
  ].join('\n');
  const safe = api.scopeSvgStyleText(input, prefix, root);
  assert.match(safe, new RegExp('#' + root + ' \\.edgePath path, #' + root + ' \\.flowchart-link'));
  assert.match(safe, /fill: none/);
  assert.match(safe, /stroke: #9aa7b8/);
  assert.match(safe, /stroke-width: 2px/);
  assert.match(safe, /stroke-dasharray: 3 3/);
  assert.match(safe, /fill: #ECECFF/);
  assert.match(safe, /text-anchor: middle/);
  assert.match(safe, /fill: #333333/);
  assert.match(safe, new RegExp('#' + root + ' \\.node rect \\{ stroke: #445566 \\}'));
  assert.equal(safe.includes('position:'), false);
  assert.equal(safe.includes('z-index:'), false);
  assert.equal(safe.includes('background-image'), false);
  assert.equal(safe.includes('transform:'), false);
  assert.equal(safe.includes('https://'), false);
  assert.equal(/^\\.node rect/m.test(safe), false, 'bare selector must never escape the SVG root');
});

test('Mermaid text, node shapes and edges receive readable dark-overlay fallbacks', () => {
  for (const token of [
    '.l1-mermaid svg text', '.l1-mermaid svg tspan',
    '.l1-mermaid svg .flowchart-link', '.l1-mermaid svg .edgePath path',
    '.l1-mermaid svg .node .label-container', '.l1-mermaid svg .marker path',
    'fill: rgb(var(--l1-ink-rgb));', 'fill: none;',
    'stroke: rgba(var(--l1-ink-rgb), .82);', 'stroke-width: 1.5px;',
    'paint-order: stroke;',
  ]) {
    assert.ok(hostCss.includes(token), 'host.css missing contrast fallback token ' + token);
  }
  const ink = hostCss.match(/--l1-ink-rgb:\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)/);
  const bg = hostCss.match(/--host-bg-rgb:\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)/);
  assert.ok(ink && bg, 'theme rgb tokens present');
  const luminance = (rgb) => {
    const linear = rgb.map((value) => {
      const channel = Number(value) / 255;
      return channel <= 0.03928 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  };
  const inkLum = luminance(ink.slice(1));
  const bgLum = luminance(bg.slice(1));
  const contrast = (Math.max(inkLum, bgLum) + 0.05) / (Math.min(inkLum, bgLum) + 0.05);
  assert.ok(contrast >= 4.5, 'ink/bg contrast ratio must be readable, got ' + contrast.toFixed(2));
});

test('marker ids and marker-end url references are collision-free across SVG scopes', () => {
  const prefixA = api.svgScopePrefix(21, 'mermaid-a');
  const prefixB = api.svgScopePrefix(22, 'mermaid-a');
  assert.notEqual(prefixA, prefixB, 'each SVG render must get a unique id prefix');
  const idA = api.svgScopedId('flowchart-pointEnd', prefixA);
  const idB = api.svgScopedId('flowchart-pointEnd', prefixB);
  assert.equal(idA, prefixA + 'flowchart-pointEnd');
  assert.notEqual(idA, idB);
  assert.equal(api.scopeSvgFragmentUrls('url(#flowchart-pointEnd)', prefixA), 'url(#' + idA + ')');
  assert.equal(api.scopeSvgFragmentUrls('url("#flowchart-pointEnd")', prefixB), 'url(#' + idB + ')');
  assert.equal(api.scopeSvgFragmentUrls("url('#flowchart-pointEnd')", prefixA), 'url(#' + idA + ')');
  assert.equal(api.scopeSvgFragmentUrls('url(https://evil.example/a.svg#x)', prefixA), null);
  assert.equal(api.scopeSvgFragmentUrls('url(javascript:alert(1))', prefixA), null);
  assert.equal(api.scopeSvgFragmentUrls('url(data:image/svg+xml,<svg/>)', prefixA), null);
  assert.equal(api.scopeSvgFragmentUrls('url( //evil.example/x )', prefixA), null);

  const markerCss = api.scopeSvgStyleText(
    '#root path { marker-end: url(#flowchart-pointEnd); fill: none; stroke: #333; }',
    prefixA,
    prefixA + 'root',
  );
  assert.ok(markerCss.includes('marker-end: url(#' + idA + ')'));
  assert.ok(markerCss.includes('fill: none'));
  assert.ok(markerCss.includes('stroke: #333'));
  assert.equal(markerCss.includes('url(#flowchart-pointEnd)'), false);
});

test('CSS allowlist rejects active, external, obfuscated and unsupported declarations', () => {
  const prefix = 'l1svg-8-xss-';
  const badValues = [
    'expression(alert(1))',
    'EXPRESSION(alert(1))',
    'javascript:alert(1)',
    'url(https://evil.example/a.png)',
    'url("https://evil.example/a.png")',
    'url(data:image/svg+xml;base64,abc)',
    'url(//evil.example/a)',
    'url(javascript:alert(1))',
    'url( https://evil.example/a )',
    'u\\72l(https://evil.example/a)',
    'ex\\70ression(alert(1))',
    'var(--evil)',
    'calc(1px + 2px)',
    'attr(data-x)',
    '@import "evil.css"',
    'url( /* comment */ https://evil.example/a)',
  ];
  for (const value of badValues) {
    assert.equal(api.scopeSvgCssValue(value, prefix), null, 'must reject unsafe CSS value: ' + value);
  }
  assert.equal(api.scopeSvgCssValue('url(#grad)', prefix), 'url(#' + prefix + 'grad)');
  assert.equal(api.scopeSvgCssValue('none', prefix), 'none');
  assert.equal(api.scopeSvgCssValue('#123456', prefix), '#123456');

  const mixed = api.sanitizeSvgCssDeclarations(
    'fill: url(https://evil.example/a); stroke: #fff; stroke-width: 2px; position: fixed; fill: expression(alert(1))',
    prefix,
  );
  assert.ok(mixed.includes('stroke: #fff'));
  assert.ok(mixed.includes('stroke-width: 2px'));
  assert.equal(mixed.includes('https://'), false);
  assert.equal(mixed.includes('expression'), false);
  assert.equal(mixed.includes('position'), false);

  const imported = api.scopeSvgStyleText(
    '@import url(https://evil.example/a.css);\n' +
      '@keyframes dash { from { stroke-dashoffset: 0; } to { stroke-dashoffset: 0; } }\n' +
      '#root path { fill: url(https://evil.example/a.svg#x); stroke: #fff; marker-end: url(#arrow); }\n' +
      '#root .bad { fill: expression(alert(1)); }',
    prefix,
    prefix + 'root',
  );
  assert.ok(imported.includes('stroke: #fff'));
  assert.ok(imported.includes('marker-end: url(#' + prefix + 'arrow)'));
  assert.equal(imported.includes('@import'), false);
  assert.equal(imported.includes('@keyframes'), false);
  assert.equal(imported.includes('https://'), false);
  assert.equal(imported.includes('expression'), false);

  assert.equal(api.isSafeSvgId('<script>'), false);
  assert.equal(api.isSafeSvgId('bad id'), false);
  assert.equal(api.isSafeSvgId('flowchart-pointEnd'), true);
});

test('untrusted markup selectors and CSS tags stay out of generated styles', () => {
  const prefix = 'l1svg-9-html-';
  const safe = api.scopeSvgStyleText(
    'body { fill: red; }\n' +
      '#root path { fill: url(#good); }\n' +
      'script { fill: #000; }\n' +
      'svg text { fill: #fff; }',
    prefix,
    prefix + 'root',
  );
  assert.ok(safe.includes('#' + prefix + 'root body'));
  assert.ok(safe.includes('#' + prefix + 'root script'));
  assert.ok(safe.includes('#' + prefix + 'root svg text'));
  assert.equal(/(^|\\n)body\\s*\\{/.test(safe), false);
  assert.equal(/(^|\\n)script\\s*\\{/.test(safe), false);
  assert.ok(api.isSafeSvgId('x" onload="alert(1)') === false);
});
