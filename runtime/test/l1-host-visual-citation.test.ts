import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as vm from 'node:vm';
import { normalizeVisualCitationPayload } from '../src/visual-citation-bridge.js';

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface HostSource {
  label: string | null;
  domain: string;
  url: string | null;
}

interface HostMeta {
  imageSrc: string;
  imageMimeType: string;
  imageBytes: number;
  title: string;
  caption: string;
  alt: string;
  source: HostSource | null;
  sourceLabel: string;
  sourceDomain: string;
  sourceUrl: string;
  opticalBlend: boolean;
}

interface HostCitationApi {
  visualCitationMeta(payload: unknown): HostMeta | null;
  visualCitationText(value: unknown, maxLength: number): string;
  visualCitationImage(value: unknown): { mimeType: string; dataUrl: string; byteLength: number } | null;
  visualCitationSource(value: unknown): HostSource | null | undefined;
}

const HOST_DIR = new URL('../../../native/win-layer1/assets/l1-host/', import.meta.url);
const hostJs = readFileSync(new URL('host.js', HOST_DIR), 'utf8');
const hostCss = readFileSync(new URL('host.css', HOST_DIR), 'utf8');
const hostHtml = readFileSync(new URL('index.html', HOST_DIR), 'utf8');
const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function functionSource(name: string): string {
  const marker = '  function ' + name + '(';
  const start = hostJs.indexOf(marker);
  assert.ok(start >= 0, 'missing host function: ' + name);
  const end = hostJs.indexOf('\n  }', start);
  assert.ok(end > start, 'unterminated host function: ' + name);
  return hostJs.slice(start, end + 4);
}

function cssBlock(selector: string): string {
  const start = hostCss.indexOf(selector + ' {');
  assert.ok(start >= 0, 'missing CSS block: ' + selector);
  const open = hostCss.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < hostCss.length; index += 1) {
    if (hostCss[index] === '{') depth += 1;
    else if (hostCss[index] === '}') {
      depth -= 1;
      if (depth === 0) return hostCss.slice(open + 1, index);
    }
  }
  throw new Error('unterminated CSS block: ' + selector);
}

const pureStart = hostJs.indexOf('// <l1-visual-citation-pure>');
const pureEnd = hostJs.indexOf('// </l1-visual-citation-pure>', pureStart);
assert.ok(pureStart >= 0 && pureEnd > pureStart, 'host.js must expose the l1-visual-citation-pure block');
const citationsPure = hostJs.slice(pureStart, pureEnd);
const pureContext = vm.createContext({ URL });
const hostApi = vm.runInContext(
  citationsPure + '\n;({ visualCitationMeta, visualCitationText, visualCitationImage, visualCitationSource })',
  pureContext,
) as HostCitationApi;

function citationPayload(): ReturnType<typeof normalizeVisualCitationPayload> {
  return normalizeVisualCitationPayload({
    image: { dataUrl: PNG_DATA_URL, alt: 'Growth chart' },
    title: 'Quarterly growth',
    caption: 'Revenue rose 12%',
    source: {
      label: 'Example Report',
      url: 'https://example.com/report',
      domain: 'example.com',
    },
  });
}

class FakeNode {
  tagName: string;
  className = '';
  textContent = '';
  dataset: Record<string, string | undefined> = {};
  childNodes: FakeNode[] = [];
  listeners: Map<string, Array<(event: Record<string, unknown>) => void>> = new Map();
  src = '';
  alt = '';
  decoding = '';
  href = '';
  target = '';
  rel = '';
  referrerPolicy = '';
  classList = {
    add: (token: string): void => {
      const current = this.className.split(/\s+/).filter((part) => part.length > 0);
      if (!current.includes(token)) current.push(token);
      this.className = current.join(' ');
    },
  };

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  appendChild(child: FakeNode): FakeNode {
    this.childNodes.push(child);
    return child;
  }

  addEventListener(type: string, listener: (event: Record<string, unknown>) => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }
}

function renderVisualCitation(componentPolarity: 'dark' | 'light', meta: HostMeta): FakeNode {
  const context = vm.createContext({
    el: (tag: string, className = '', text?: string) => {
      const node = new FakeNode(tag);
      node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    },
    document: { createElement: (tag: string) => new FakeNode(tag) },
    componentPolarity: () => componentPolarity,
    queueHitReport: () => {},
  });
  vm.runInContext(functionSource('renderVisualCitationFigure'), context);
  const render = vm.runInContext('renderVisualCitationFigure', context) as (
    component: { polarity: string },
    citation: HostMeta,
  ) => FakeNode;
  return render({ polarity: componentPolarity }, meta);
}

test('host visualCitationMeta revalidates a normalized payload and builds pure attribution metadata', () => {
  const meta = hostApi.visualCitationMeta(citationPayload());
  assert.ok(meta);
  assert.deepEqual(plain(meta), {
    imageSrc: PNG_DATA_URL,
    imageMimeType: 'image/png',
    imageBytes: 68,
    title: 'Quarterly growth',
    caption: 'Revenue rose 12%',
    alt: 'Growth chart',
    source: {
      label: 'Example Report',
      domain: 'example.com',
      url: 'https://example.com/report',
    },
    sourceLabel: 'Example Report',
    sourceDomain: 'example.com',
    sourceUrl: 'https://example.com/report',
    opticalBlend: true,
  });

  const bare = hostApi.visualCitationMeta(normalizeVisualCitationPayload({ image: { dataUrl: PNG_DATA_URL } }));
  assert.ok(bare);
  assert.equal(bare.source, null);
  assert.equal(bare.sourceLabel, '');
  assert.equal(bare.alt, 'Visual citation image');
  assert.equal(bare.opticalBlend, true);

  const noBlend = hostApi.visualCitationMeta(normalizeVisualCitationPayload({
    image: { dataUrl: PNG_DATA_URL },
    opticalBlend: false,
  }));
  assert.ok(noBlend);
  assert.equal(noBlend.opticalBlend, false);
});

test('host visualCitationMeta fails closed for unsafe image sources, URLs and shape errors', () => {
  const payload = JSON.parse(JSON.stringify(citationPayload())) as {
    kind: string;
    version: number;
    image: { dataUrl: string; mimeType: string; alt: string; byteLength: number };
    caption: { title: string | null; text: string };
    source: { label: string | null; domain: string; url: string | null } | null;
    opticalBlend: boolean;
  };
  assert.equal(hostApi.visualCitationMeta(null), null);
  assert.equal(hostApi.visualCitationMeta({ ...payload, version: 2 }), null);
  assert.equal(hostApi.visualCitationMeta({ ...payload, kind: 'wrong' }), null);

  const rawNetwork = JSON.parse(JSON.stringify(payload));
  rawNetwork.image.dataUrl = 'https://example.com/image.png';
  assert.equal(hostApi.visualCitationMeta(rawNetwork), null);
  const svg = JSON.parse(JSON.stringify(payload));
  svg.image.dataUrl = 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=';
  assert.equal(hostApi.visualCitationMeta(svg), null);
  const wrongMime = JSON.parse(JSON.stringify(payload));
  wrongMime.image.mimeType = 'image/gif';
  assert.equal(hostApi.visualCitationMeta(wrongMime), null);
  const noCaption = JSON.parse(JSON.stringify(payload));
  noCaption.caption = null;
  assert.equal(hostApi.visualCitationMeta(noCaption), null);

  const reversed = JSON.parse(JSON.stringify(payload));
  reversed.source.url = 'javascript:alert(1)';
  assert.equal(hostApi.visualCitationMeta(reversed), null);
  const badDomain = JSON.parse(JSON.stringify(payload));
  badDomain.source.domain = 'evil.example';
  assert.equal(hostApi.visualCitationMeta(badDomain), null);

  const hostile = JSON.parse(JSON.stringify(payload));
  hostile.caption.title = '<b>Safe</b>\u202E   Title';
  hostile.caption.text = '<script>x()</script> real <img src=x onerror=alert(1)> text';
  hostile.image.alt = '<i>Alt</i>';
  hostile.source.label = '<b>Report</b>\u200B';
  const cleaned = hostApi.visualCitationMeta(hostile);
  assert.ok(cleaned);
  assert.equal(cleaned.title, 'Safe Title');
  assert.equal(cleaned.caption, 'real text');
  assert.equal(cleaned.alt, 'Alt');
  assert.equal(cleaned.source?.label, 'Report');
});

test('renderVisualCitationFigure is transparent, uses textContent and a safe optional source link', () => {
  const meta = hostApi.visualCitationMeta(citationPayload());
  assert.ok(meta);
  const dark = renderVisualCitation('dark', meta);
  assert.equal(dark.dataset.visualCitation, '1');
  assert.ok(dark.className.includes('l1-figure l1-surface l1-visual-citation'));
  const image = dark.childNodes[0]!;
  assert.equal(image.tagName, 'img');
  assert.equal(image.src, PNG_DATA_URL);
  assert.equal(image.alt, 'Growth chart');
  assert.ok(image.className.includes('blend-invert'));

  const caption = dark.childNodes[1]!;
  assert.ok(caption.className.includes('l1-figure-caption'));
  const copy = caption.childNodes[0]!;
  assert.equal(copy.className, 'l1-visual-caption-copy');
  assert.equal(copy.childNodes[0]!.tagName, 'strong');
  assert.equal(copy.childNodes[0]!.textContent, 'Quarterly growth');
  assert.equal(copy.childNodes[1]!.textContent, 'Revenue rose 12%');
  const attribution = caption.childNodes[1]!;
  assert.equal(attribution.textContent, '来源: ');
  const link = attribution.childNodes[0]!;
  assert.equal(link.tagName, 'a');
  assert.equal(link.className, 'l1-visual-source-link');
  assert.equal(link.href, 'https://example.com/report');
  assert.equal(link.textContent, 'Example Report');
  assert.equal(link.target, '_blank');
  assert.equal(link.rel, 'noopener noreferrer nofollow');
  assert.equal(link.referrerPolicy, 'no-referrer');
  assert.equal(attribution.childNodes[1]!.textContent, ' · example.com');
  assert.ok(link.listeners.has('click'));

  const light = renderVisualCitation('light', meta);
  assert.ok(light.childNodes[0]!.className.includes('blend-multiply'));

  const noBlendMeta = hostApi.visualCitationMeta({ ...citationPayload(), opticalBlend: false });
  assert.ok(noBlendMeta);
  const noBlend = renderVisualCitation('dark', noBlendMeta);
  assert.ok(!noBlend.childNodes[0]!.className.includes('blend-'));

  const hostRender = functionSource('renderVisualCitationFigure');
  assert.ok(!hostRender.includes('innerHTML'));
  assert.ok(!hostRender.includes('fetch('));
  assert.ok(!hostRender.includes('.focus('));
  assert.doesNotMatch(hostRender, /requestAnimationFrame|setInterval|setTimeout/);
  assert.ok(!citationsPure.includes('fetch('));
});

test('citation route keeps the six chrome gates and never introduces type-specific or focus behavior', () => {
  const figure = functionSource('renderFigure');
  assert.ok(figure.includes('visualCitationMeta(component.visualCitation)'));
  assert.ok(figure.includes('renderVisualCitationFigure(component, citation)'));
  assert.ok(figure.includes("invalid.dataset.visualCitation = 'invalid'"));
  assert.ok(functionSource('inferType').includes("if (component.visualCitation) return 'figure';"));
  assert.doesNotThrow(() => new vm.Script(hostJs, { filename: 'host.js' }));
  assert.doesNotMatch(hostJs, /\.focus\s*\(/);

  const citationCss = cssBlock('.l1-visual-citation');
  assert.ok(citationCss.includes('background: transparent'));
  assert.ok(citationCss.includes('border: 0'));
  assert.ok(citationCss.includes('box-shadow: none'));
  assert.ok(citationCss.includes('backdrop-filter: none'));
  assert.ok(citationCss.includes('color: rgba(var(--l1-ink-rgb), .72)'));
  assert.ok(hostCss.includes('.l1-visual-citation .l1-visual-title'));
  assert.ok(hostCss.includes('.l1-visual-citation .l1-visual-source-link'));
  assert.ok(hostCss.includes('rgba(var(--l1-ink-rgb), .92)'));
  assert.ok(hostCss.includes('rgba(var(--l1-ink-rgb), .45)'));
  const withoutComments = citationCss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(withoutComments, /#[0-9a-fA-F]{3,6}\b/);
  assert.doesNotMatch(withoutComments, /rgb\(\s*255/);

  assert.ok(hostHtml.includes("connect-src 'none'"));
  assert.ok(hostHtml.includes("img-src 'self' data: blob:"));
});
