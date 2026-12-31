import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as vm from 'node:vm';

const HOST_DIR = new URL('../../../native/win-layer1/assets/l1-host/', import.meta.url);
const hostJs = readFileSync(new URL('host.js', HOST_DIR), 'utf8');
const hostCss = readFileSync(new URL('host.css', HOST_DIR), 'utf8');

const katexPureStart = hostJs.indexOf('// <l1-katex-pure>');
const katexPureEnd = hostJs.indexOf('// </l1-katex-pure>', katexPureStart);
assert.ok(katexPureStart >= 0 && katexPureEnd > katexPureStart, 'missing l1-katex-pure block');
const katexPure = hostJs.slice(katexPureStart, katexPureEnd);

const themeStart = hostJs.indexOf('  const COMPONENT_THEME_CSS_KEYS = [');
const themeClose = hostJs.indexOf('\n  ];', themeStart);
assert.ok(themeStart >= 0 && themeClose > themeStart, 'missing component theme key block');
const themeKeys = hostJs.slice(themeStart, themeClose + 5);

function functionSource(name: string): string {
  const marker = '  function ' + name + '(';
  const start = hostJs.indexOf(marker);
  assert.ok(start >= 0, 'missing host function: ' + name);
  const end = hostJs.indexOf('\n  }', start);
  assert.ok(end > start, 'unterminated host function: ' + name);
  return hostJs.slice(start, end + 4);
}

class FakeElement {
  [key: string]: any;
  nodeType = 1;
  tagName: string;
  className = '';
  dataset: Record<string, string | undefined> = {};
  attributes: Record<string, string> = {};
  style: Record<string, any> = {};
  childNodes: FakeElement[] = [];
  parent: FakeElement | null = null;
  isConnected = true;
  private _textContent = '';
  private _innerHTML = '';
  classList = {
    add: (...tokens: string[]): void => {
      const current = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const token of tokens) current.add(token);
      this.className = [...current].join(' ');
    },
    remove: (...tokens: string[]): void => {
      const current = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const token of tokens) current.delete(token);
      this.className = [...current].join(' ');
    },
    contains: (token: string): boolean => this.className.split(/\s+/).includes(token),
  };

  constructor(tagName: string) { this.tagName = tagName; }

  get textContent(): string { return this._textContent; }
  set textContent(value: string) {
    this._textContent = String(value);
    this._innerHTML = '';
    for (const child of this.childNodes) child.parent = null;
    this.childNodes.length = 0;
  }

  get innerHTML(): string { return this._innerHTML; }
  set innerHTML(value: string) {
    this._innerHTML = String(value);
    for (const child of this.childNodes) child.parent = null;
    this.childNodes.length = 0;
    if (this._innerHTML.trim()) {
      const child = new FakeElement(this._innerHTML.includes('<img') ? 'img'
        : (this._innerHTML.includes('katex') ? 'span' : 'div'));
      if (this._innerHTML.includes('katex')) child.className = 'katex';
      if (this._innerHTML.includes('height:')) child.style.height = '1em';
      child.parent = this;
      this.childNodes.push(child);
    }
  }

  get firstChild(): FakeElement | null { return this.childNodes[0] ?? null; }

  appendChild(child: FakeElement): FakeElement {
    child.parent = this;
    this.childNodes.push(child);
    return child;
  }

  setAttribute(name: string, value: unknown): void {
    this.attributes[name] = String(value);
    if (name === 'class') this.className = String(value);
    if (name === 'data-math-status') this.dataset.mathStatus = String(value);
  }

  removeAttribute(name: string): void {
    if (name === 'style') {
      for (const key of Object.keys(this.style)) delete this.style[key];
    } else if (name === 'class') {
      this.className = '';
      this.attributes.class = undefined as any;
    } else if (name === 'data-math-status') {
      delete this.dataset.mathStatus;
    }
    delete this.attributes[name];
  }

  querySelectorAll(selector: string): FakeElement[] {
    assert.equal(selector, '*', 'test fake only implements universal selector');
    const out: FakeElement[] = [];
    const visit = (node: FakeElement): void => {
      for (const child of node.childNodes) {
        out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function byClass(root: FakeElement, token: string): FakeElement[] {
  return [root, ...root.querySelectorAll('*')].filter((node) => node.classList.contains(token));
}
function byTag(root: FakeElement, tag: string): FakeElement[] {
  return root.querySelectorAll('*').filter((node) => node.tagName === tag);
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function flushMicrotasks(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

interface MathHarness {
  windowStub: any;
  documentStub: any;
  state: {
    sanitize: (html: string) => string;
    throwWhen: ((source: string) => boolean) | null;
    katexHtml: ((source: string, displayMode: boolean) => string) | null;
    ensurePending: Deferred<boolean> | null;
  };
  katexCalls: Array<{ source: string; displayMode: boolean }>;
  lastOptions: any;
  queueCalls: { value: number };
  installKatex(): any;
  renderMath(component: Record<string, any>): FakeElement;
  renderMathInto(wrap: FakeElement, tex: string, displayMode: boolean): void;
  appendRichText(target: FakeElement, text: string): void;
  renderKatexSanitized(tex: unknown, displayMode: boolean): { ok: boolean; reason?: string; html?: string };
  katexSourceRejectReason(tex: unknown): string | null;
  katexDelimiterIssue(tex: unknown): string | null;
  katexFallbackText(tex: unknown): string;
  parseMathSegments(text: string): Array<Record<string, any>>;
  disposeComponentObservers(scope: FakeElement): number;
}

function createMathHarness(): MathHarness {
  const windowStub: any = {};
  const documentStub: any = {
    createElement: (tag: string): FakeElement => new FakeElement(tag),
    createTextNode: (text: string): FakeElement => {
      const node = new FakeElement('#text');
      node.textContent = text;
      return node;
    },
  };
  const state: MathHarness['state'] = {
    sanitize: (html: string): string => html,
    throwWhen: null,
    katexHtml: null,
    ensurePending: null,
  };
  const katexCalls: MathHarness['katexCalls'] = [];
  const probe: { lastOptions: any } = { lastOptions: null };
  const queueCalls = { value: 0 };
  const context = vm.createContext({
    window: windowStub,
    document: documentStub,
    queueHitReport: (): void => { queueCalls.value += 1; },
    ensureKatex: (): Promise<boolean> => state.ensurePending
      ? state.ensurePending.promise
      : Promise.resolve(Boolean(windowStub.katex)),
    sanitizeKatexHtml: (html: string): string => state.sanitize(String(html ?? '')),
  });
  vm.runInContext([
    katexPure,
    themeKeys,
    functionSource('isPlainObject'),
    functionSource('el'),
    functionSource('renderKatexSanitized'),
    functionSource('renderMathInto'),
    functionSource('renderMath'),
    functionSource('appendRichText'),
    functionSource('resetComponentNodeState'),
    functionSource('disposeComponentObservers'),
  ].join('\n'), context);

  const harness: MathHarness = {
    windowStub, documentStub, state, katexCalls,
    lastOptions: null,
    queueCalls,
    installKatex(): any {
      windowStub.katex = {
        renderToString(source: string, options: Record<string, any>): string {
          katexCalls.push({ source, displayMode: Boolean(options && options.displayMode) });
          probe.lastOptions = options;
          if (state.throwWhen && state.throwWhen(source)) throw new Error('KaTeX parse error: malformed input');
          if (state.katexHtml) return state.katexHtml(source, Boolean(options && options.displayMode));
          const escaped = source.replace(/</g, '&lt;').replace(/>/g, '&gt;');
          return '<span class="katex" style="height:1em">safe:' + escaped + '</span>';
        },
      };
      return windowStub.katex;
    },
    renderMath: vm.runInContext('renderMath', context) as MathHarness['renderMath'],
    renderMathInto: vm.runInContext('renderMathInto', context) as MathHarness['renderMathInto'],
    appendRichText: vm.runInContext('appendRichText', context) as MathHarness['appendRichText'],
    renderKatexSanitized: vm.runInContext('renderKatexSanitized', context) as MathHarness['renderKatexSanitized'],
    katexSourceRejectReason: vm.runInContext('katexSourceRejectReason', context) as MathHarness['katexSourceRejectReason'],
    katexDelimiterIssue: vm.runInContext('katexDelimiterIssue', context) as MathHarness['katexDelimiterIssue'],
    katexFallbackText: vm.runInContext('katexFallbackText', context) as MathHarness['katexFallbackText'],
    parseMathSegments: vm.runInContext('parseMathSegments', context) as MathHarness['parseMathSegments'],
    disposeComponentObservers: vm.runInContext('disposeComponentObservers', context) as MathHarness['disposeComponentObservers'],
  };
  Object.defineProperty(harness, 'lastOptions', { get: (): any => probe.lastOptions });
  return harness;
}

// ---------------------------------------------------------------------------
// Delimiter and dangerous-command fail-open behavior.
// ---------------------------------------------------------------------------

test('unclosed or nested delimiters reject before KaTeX and render bounded plain text', () => {
  const h = createMathHarness();
  h.installKatex();
  const broken = [
    '$x^2', '$$x^2', '\\(x^2', '\\[x^2', 'x^2$', 'x^2$$', 'x^2\\)', 'x^2\\]',
    '$a $b$ c$', '$$a $b$ c$$', '$$x^2$$$', '$x^2$$', '$$x^2$',
  ];
  for (const source of broken) {
    assert.equal(h.katexSourceRejectReason(source), 'delimiter', 'delimiter must fail closed: ' + source);
    assert.equal(h.katexDelimiterIssue(source), 'delimiter', 'delimiter issue: ' + source);
  }
  for (const source of ['x^2', '$$x^2$$', '$x^2$', '\\(x^2\\)', '\\[x^2\\]', '\\text{cost \\$5}', '\\frac{1}{2}']) {
    assert.equal(h.katexSourceRejectReason(source), null, 'valid math must remain allowed: ' + source);
  }
  assert.deepEqual(plain(h.parseMathSegments('cost $x+')), [{ kind: 'text', text: 'cost $x+' }]);
  assert.deepEqual(plain(h.parseMathSegments('$x+1')), [{ kind: 'text', text: '$x+1' }]);

  const unclosed = h.renderMath({ math: '$x^2' });
  assert.equal(unclosed.dataset.mathStatus, 'delimiter');
  const fallback = byClass(unclosed, 'l1-math-fallback')[0]!;
  assert.equal(fallback.textContent, '$x^2');
  assert.ok(fallback.className.includes('l1-math-block'));
  assert.equal(h.katexCalls.length, 0, 'unclosed delimiters must not reach KaTeX');

  const trailing = h.renderMath({ math: 'x^2$$' });
  assert.equal(trailing.dataset.mathStatus, 'delimiter');
  assert.equal(byClass(trailing, 'l1-math-fallback')[0]!.textContent, 'x^2$$');
  assert.equal(h.katexCalls.length, 0);

  const nested = h.renderMath({ math: '$$a $b$ c$$' });
  assert.equal(nested.dataset.mathStatus, 'delimiter');
  assert.equal(h.katexCalls.length, 0);
  assert.equal(byTag(nested, 'script').length, 0);

  const inline = h.renderMath({ math: '$x^2$' });
  assert.equal(inline.dataset.mathStatus, 'rendered');
  assert.equal(h.katexCalls[h.katexCalls.length - 1]!.displayMode, false);
  assert.equal(h.katexCalls[h.katexCalls.length - 1]!.source, 'x^2');

  const block = h.renderMath({ math: '$$x^2$$' });
  assert.equal(block.dataset.mathStatus, 'rendered');
  assert.equal(h.katexCalls[h.katexCalls.length - 1]!.displayMode, true);
  assert.equal(h.katexCalls[h.katexCalls.length - 1]!.source, 'x^2');
});

test('dangerous macro deny-list also blocks digit-suffixed and internal macro spellings', () => {
  const h = createMathHarness();
  h.installKatex();
  const forbidden = [
    '\\href{javascript:alert(1)}{x}', '\\url{javascript:alert(1)}', '\\htmlClass{evil}{x}',
    '\\htmlStyle{color:red}{x}', '\\htmlData{x}{y}', '\\htmlId{x}{y}', '\\includegraphics{x}',
    '\\def\\x{y}', '\\gdef\\x{y}', '\\edef\\x{y}', '\\newcommand{\\x}{y}', '\\renewcommand{\\x}{y}',
    '\\providecommand{\\x}{y}', '\\let\\x=y', '\\futurelet\\x=y', '\\write18{...}', '\\write \\immediate',
    '\\read16 to \\x', '\\openout\\x', '\\closeout\\x', '\\input{x}', '\\include{x}', '\\special{x}',
    '\\catcode 64=11', '\\expandafter\\href{x}{y}', '\\csname href\\endcsname', '\\html@mathml{a}{b}',
  ];
  for (const source of forbidden) {
    assert.equal(h.katexSourceRejectReason(source), 'forbidden', 'must block dangerous macro: ' + source);
  }
  for (const source of ['\\frac{1}{2}', '\\sqrt{x}', '\\text{hello}', 'a < b', '\\color{red}{x}', 'x^2', '\\operatorname{sin}(x)']) {
    assert.equal(h.katexSourceRejectReason(source), null, 'normal command must stay allowed: ' + source);
  }
  const unsafe = h.renderMath({ math: '\\write18{id}' });
  assert.equal(unsafe.dataset.mathStatus, 'unsafe');
  const fallback = byClass(unsafe, 'l1-math-fallback')[0]!;
  assert.ok(fallback.textContent.includes('\\write18{id}'));
  assert.equal(h.katexCalls.length, 0, 'dangerous macro is rejected before KaTeX');
  assert.equal(byTag(unsafe, 'script').length, 0);
});

test('bidi/C1/zero-width controls are rejected and neutralized as bounded plain text', () => {
  const h = createMathHarness();
  h.installKatex();
  const controls = ['x\u0000y', 'x\u007Fy', 'x\u009By', 'x\u200By', 'x\u202Ey', 'x\u2066y', '\uFEFFx'];
  for (const source of controls) assert.equal(h.katexSourceRejectReason(source), 'control');
  const bad = h.renderMath({ math: 'x^2 \u202E evil' });
  assert.equal(bad.dataset.mathStatus, 'control');
  const fallback = byClass(bad, 'l1-math-fallback')[0]!;
  assert.equal(fallback.textContent.includes('\u202E'), false);
  assert.ok(fallback.textContent.includes('\uFFFD'));
  assert.equal(h.katexCalls.length, 0);
  const text = h.katexFallbackText('a\u200Bb\uFEFFc');
  assert.equal(text.includes('\u200B'), false);
  assert.equal(text.includes('\uFEFF'), false);
});

test('oversized bare and wrapped payloads are bounded and never reach KaTeX; the valid 4096 wrapper still renders', () => {
  const h = createMathHarness();
  h.installKatex();
  const huge = h.renderMath({ math: 'x'.repeat(1024 * 1024) });
  assert.equal(huge.dataset.mathStatus, 'oversized');
  const hugeFallback = byClass(huge, 'l1-math-fallback')[0]!;
  assert.equal(hugeFallback.textContent.length, 513);
  assert.ok(hugeFallback.textContent.endsWith('…'));
  assert.equal(h.katexCalls.length, 0);

  const validWrapped = h.renderMath({ math: '$$' + 'a'.repeat(4096) + '$$' });
  assert.equal(validWrapped.dataset.mathStatus, 'rendered');
  assert.equal(h.katexCalls.length, 1, 'a 4096-char body inside delimiters is still valid');
  assert.equal(h.katexCalls[0]!.source.length, 4096);
  const tooWrapped = h.renderMath({ math: '$$' + 'b'.repeat(4097) + '$$' });
  assert.equal(tooWrapped.dataset.mathStatus, 'oversized');
  assert.equal(h.katexCalls.length, 1, '4097 body inside delimiters is rejected before KaTeX');

  const atLimit = h.renderMath({ math: 'c'.repeat(4096) });
  assert.equal(atLimit.dataset.mathStatus, 'rendered');
  assert.equal(h.katexCalls.length, 2);
  const overLimit = h.renderMath({ math: 'd'.repeat(4097) });
  assert.equal(overLimit.dataset.mathStatus, 'oversized');
  assert.equal(h.katexCalls.length, 2);

  const rawTooLarge = h.renderMath({ math: 'e'.repeat(4096 + 33) });
  assert.equal(rawTooLarge.dataset.mathStatus, 'oversized');
  assert.equal(h.katexCalls.length, 2, 'the oversized fast path skips normalize/render');
});

test('malformed commands and sanitizer-rejected output produce visible inert fallback', () => {
  const h = createMathHarness();
  h.installKatex();
  h.state.throwWhen = (source) => source.includes('\\begin{aligned}');
  const malformed = h.renderMath({ math: '\\begin{aligned} x &= 1' });
  assert.equal(malformed.dataset.mathStatus, 'malformed');
  const malformedFallback = byClass(malformed, 'l1-math-fallback')[0]!;
  assert.ok(malformedFallback.textContent.includes('\\begin{aligned}'));
  assert.equal(h.katexCalls.length, 1);

  h.state.throwWhen = null;
  h.state.sanitize = (html) => html.includes('<img') ? '' : html;
  h.state.katexHtml = () => '<span class="katex"><img src=x onerror=alert(1)></span>';
  const sanitized = h.renderMath({ math: 'x^2' });
  assert.equal(sanitized.dataset.mathStatus, 'sanitized');
  assert.equal(byTag(sanitized, 'img').length, 0, 'rejected HTML never becomes an element');
  assert.ok(byClass(sanitized, 'l1-math-fallback')[0]!.textContent.includes('x^2'));
  assert.equal(h.katexCalls.length, 2);

  h.state.katexHtml = null;
  h.state.sanitize = (html) => html;
});

test('renderMathInto re-render clears the previous fallback class, status, inline styles and error nodes', () => {
  const h = createMathHarness();
  h.installKatex();
  h.state.throwWhen = (source) => source.includes('badcommand');
  const wrap = h.renderMath({ math: '\\badcommand' });
  assert.equal(wrap.dataset.mathStatus, 'malformed');
  const oldFallback = wrap.childNodes[0]!;
  oldFallback.style.height = '1em';
  wrap.style.top = '5px';
  assert.equal(oldFallback.dataset.mathStatus, 'malformed');

  h.state.throwWhen = null;
  h.renderMathInto(wrap, 'x^2', true);
  assert.equal(wrap.dataset.mathStatus, 'rendered');
  assert.ok(wrap.innerHTML.includes('x^2'));
  assert.equal(oldFallback.parent, null);
  assert.equal(oldFallback.dataset.mathStatus, undefined, 'previous fallback status is gone');
  assert.equal(oldFallback.style.height, undefined, 'previous fallback inline style is gone');
  assert.equal(oldFallback.classList.contains('l1-math-fallback'), false, 'previous fallback class is gone');
  assert.deepEqual(Object.keys(wrap.style), [], 'root inline style is cleared on re-render');

  const renderedChild = wrap.childNodes[0]!;
  assert.equal(renderedChild.style.height, '1em');
  h.renderMathInto(wrap, '$x^2', true);
  assert.equal(wrap.dataset.mathStatus, 'delimiter');
  assert.equal(renderedChild.parent, null);
  assert.equal(renderedChild.style.height, undefined);

  wrap.__l1Dispose!();
  assert.equal(wrap.dataset.mathStatus, undefined);
  assert.equal(wrap.textContent, '');
  const countBefore = h.katexCalls.length;
  h.renderMathInto(wrap, 'y^2', true);
  assert.equal(h.katexCalls.length, countBefore, 'disposed math wrap refuses later renders');
});

test('lazy ensure after dispose or a newer math generation never overwrites the wrap', async () => {
  const h = createMathHarness();
  const pending = deferred<boolean>();
  h.state.ensurePending = pending;
  const wrap = h.renderMath({ math: 'x^2' });
  assert.equal(wrap.dataset.mathStatus, 'unavailable');
  h.installKatex();
  h.renderMathInto(wrap, 'y^2', true);
  assert.equal(wrap.dataset.mathStatus, 'rendered');
  pending.resolve(true);
  await flushMicrotasks();
  assert.equal(wrap.dataset.mathStatus, 'rendered');
  assert.ok(wrap.innerHTML.includes('y^2'));
  assert.equal(wrap.innerHTML.includes('x^2'), false, 'stale ensure callback did not rebuild old source');

  const h2 = createMathHarness();
  const pending2 = deferred<boolean>();
  h2.state.ensurePending = pending2;
  const disposed = h2.renderMath({ math: 'z^2' });
  assert.equal(disposed.dataset.mathStatus, 'unavailable');
  disposed.__l1Dispose!();
  h2.installKatex();
  pending2.resolve(true);
  await flushMicrotasks();
  assert.equal(h2.katexCalls.length, 0, 'a disposed wrap never reaches KaTeX after late ensure');
  assert.equal(disposed.textContent, '');
  assert.equal(disposed.dataset.mathStatus, undefined);

  const h3 = createMathHarness();
  const pending3 = deferred<boolean>();
  h3.state.ensurePending = pending3;
  const failedEnsure = h3.renderMath({ math: 'q^2' });
  pending3.reject(new Error('offline'));
  await flushMicrotasks();
  assert.equal(failedEnsure.dataset.mathStatus, 'unavailable');
  assert.ok(byClass(failedEnsure, 'l1-math-fallback')[0]!.textContent.includes('q^2'));
});

test('inline appendRichText generation guards prevent a stale lazy callback from replacing newer math', async () => {
  const h = createMathHarness();
  const pending = deferred<boolean>();
  h.state.ensurePending = pending;
  const target = new FakeElement('div');
  h.appendRichText(target, 'before $x^2$ after');
  const staleFallback = target.childNodes.filter((node) => node.tagName === 'span')[0]!;
  assert.equal(staleFallback.dataset.mathStatus, 'unavailable');
  h.installKatex();
  target.textContent = '';
  h.appendRichText(target, 'before $y^2$ after');
  const freshSpan = target.childNodes.filter((node) => node.tagName === 'span')[0]!;
  assert.equal(freshSpan.dataset.mathStatus, 'rendered');
  assert.ok(freshSpan.innerHTML.includes('y^2'));

  pending.resolve(true);
  await flushMicrotasks();
  const after = target.childNodes.filter((node) => node.tagName === 'span');
  assert.equal(after.length, 1);
  assert.equal(after[0]!.dataset.mathStatus, 'rendered');
  assert.ok(after[0]!.innerHTML.includes('y^2'));
  assert.equal(after[0]!.innerHTML.includes('x^2'), false);
});

test('dispose and disposeComponentObservers clear math status/style/fallback artifacts and beat late callbacks', () => {
  const h = createMathHarness();
  h.installKatex();
  const wrap = h.renderMath({ math: 'x^2' });
  wrap.style.top = '7px';
  const child = wrap.childNodes[0]!;
  assert.equal(child.style.height, '1em');
  assert.equal(typeof wrap.__l1Dispose, 'function');
  const beforeGeneration = Number(wrap.__l1MathGeneration);
  wrap.__l1Dispose!();
  assert.equal(wrap.__l1MathDisposed, true);
  assert.equal(wrap.__l1MathGeneration, beforeGeneration + 1);
  assert.equal(wrap.__l1Dispose, null);
  assert.equal(wrap.dataset.mathStatus, undefined);
  assert.equal(wrap.textContent, '');
  assert.deepEqual(Object.keys(wrap.style), []);
  assert.equal(child.style.height, undefined);
  assert.equal(child.dataset.mathStatus, undefined);

  const h2 = createMathHarness();
  h2.installKatex();
  h2.state.throwWhen = (source) => source.includes('boom');
  const fallbackWrap = h2.renderMath({ math: '\\boom' });
  assert.equal(fallbackWrap.dataset.mathStatus, 'malformed');
  const fallbackCode = fallbackWrap.childNodes[0]!;
  fallbackCode.style.height = '1em';
  fallbackWrap.__l1Dispose!();
  assert.equal(fallbackWrap.dataset.mathStatus, undefined);
  assert.equal(fallbackCode.dataset.mathStatus, undefined);
  assert.equal(fallbackCode.style.height, undefined);
  assert.equal(fallbackCode.classList.contains('l1-math-fallback'), false);

  const h3 = createMathHarness();
  h3.installKatex();
  h3.state.throwWhen = (source) => source.includes('boom');
  const root = new FakeElement('div');
  root.className = 'l1-component';
  root.dataset.componentId = 'math-root';
  const mounted = h3.renderMath({ math: '\\boom' });
  const mountedCode = mounted.childNodes[0]!;
  mounted.style.top = '3px';
  mountedCode.style.height = '1em';
  root.appendChild(mounted);
  const disposed = h3.disposeComponentObservers(root);
  assert.ok(disposed >= 1, 'clear_all path invokes the math __l1Dispose hook');
  assert.equal(mounted.dataset.mathStatus, undefined);
  assert.equal(mounted.textContent, '');
  assert.equal(mountedCode.dataset.mathStatus, undefined);
  assert.equal(mountedCode.style.height, undefined);
  assert.equal(mountedCode.classList.contains('l1-math-fallback'), false);
  assert.equal(mounted.style.top, undefined);
  assert.equal(mounted.__l1Dispose, null);

  const inlineTarget = new FakeElement('div');
  h3.appendRichText(inlineTarget, 'a $\\href{x}{y}$ b');
  const inlineFallback = inlineTarget.childNodes.filter((node) => node.tagName === 'span')[0]!;
  assert.ok(inlineFallback.classList.contains('l1-math-fallback'));
  assert.equal(inlineFallback.dataset.mathStatus, 'unsafe');
  assert.ok(h3.disposeComponentObservers(inlineTarget) >= 1);
  assert.equal(inlineFallback.dataset.mathStatus, undefined);
  assert.equal(inlineFallback.classList.contains('l1-math-fallback'), false);

  assert.ok(functionSource('clearComponents').includes('disposeComponentObservers(root)'));
  assert.ok(functionSource('renderAll').includes('disposeComponentObservers(root)'));
  assert.ok(functionSource('removeComponent').includes('disposeComponentObservers(existing)'));
  assert.ok(functionSource('disposeComponentObservers').includes('node.__l1Dispose'));
});

test('math fallback CSS remains frameless, delimiter status is registered, and no focus/chrome code was added', () => {
  for (const token of [
    '.l1-math-fallback[data-math-status="delimiter"] {',
    '.l1-math-fallback.l1-math-block[data-math-status="delimiter"] {',
  ]) assert.ok(hostCss.includes(token.slice(0, -2)), 'missing delimiter math fallback CSS: ' + token);

  const fallbackStart = hostCss.indexOf('\n.l1-math-fallback {');
  assert.ok(fallbackStart >= 0);
  const fallbackBlock = hostCss.slice(fallbackStart, hostCss.indexOf('\n}', fallbackStart) + 2);
  assert.ok(fallbackBlock.includes('background: transparent'));
  assert.equal(/border(?:-(?:top|right|bottom|left))[a-z-]*\s*:|\bborder\s*:/i.test(fallbackBlock), false);
  const statusBlock = hostCss.slice(hostCss.indexOf('.l1-math-fallback[data-math-status="malformed"]'), hostCss.indexOf('\n}', hostCss.indexOf('.l1-math-fallback[data-math-status="malformed"]')) + 2);
  assert.ok(statusBlock.includes('background: transparent'), 'math error state must stay transparent');
  assert.equal(/border(?:-(?:top|right|bottom|left))[a-z-]*\s*:|\bborder\s*:/i.test(statusBlock), false, 'math error state does not add a border');

  const mathSource = functionSource('renderMath') + functionSource('renderMathInto');
  assert.doesNotMatch(mathSource, /\.focus\s*\(/);
  assert.doesNotMatch(mathSource, /window\.open|showModal|alert\s*\(/);
  assert.doesNotMatch(hostJs, /\.focus\s*\(/);
  assert.ok(mathSource.includes('ensureMathDispose(wrap)'));
  assert.ok(functionSource('renderMathInto').includes('clearMathRenderArtifacts(wrap)'));
  assert.doesNotThrow(() => new vm.Script(hostJs, { filename: 'host.js' }));
});

function createMathStreamMergeHarness() {
  const streamStart = hostJs.indexOf('// <l1-stream-status-pure>');
  const streamEnd = hostJs.indexOf('// </l1-stream-status-pure>', streamStart);
  assert.ok(streamStart >= 0 && streamEnd > streamStart, 'missing l1-stream-status-pure block');
  const state = { components: new Map<string, any>() };
  // #350: normalizeComponent now reads the page-global catalog; this VM slice has no catalog loader.
  const ctx: any = { state, defaultCatalog: null, isPlainObject: (value: unknown): boolean => value !== null && typeof value === 'object' && !Array.isArray(value) };
  vm.createContext(ctx);
  vm.runInContext([
    hostJs.slice(streamStart, streamEnd),
    functionSource('paintId'), functionSource('inferType'), functionSource('normalizeComponent'),
    functionSource('mergeDefined'), functionSource('mergeStreamingComponent'),
  ].join('\n'), ctx);
  const merge = ctx.mergeStreamingComponent as (incoming: Record<string, any>) => any;
  return {
    apply(incoming: Record<string, any>): any {
      const merged = merge(incoming);
      state.components.set(String(merged.id), merged);
      return merged;
    },
  };
}

test('streaming KaTeX begin/delta/ready accumulates diagram.contentDelta without repeating format and re-typesets offline', () => {
  const h = createMathStreamMergeHarness();
  const begin = h.apply({ op: 'begin', streamId: 'math-stream', rect: { x: 0, y: 0, width: 300, height: 100 }, kind: 'diagram', content: '', diagram: { format: 'katex', content: '' } });
  assert.equal(begin.type, 'math');
  const delta1 = h.apply({ op: 'delta', streamId: 'math-stream', diagram: { contentDelta: '\\frac{' } });
  assert.equal(delta1.type, 'math');
  assert.equal(delta1.diagram.format, 'katex', 'delta may omit format; merged format survives');
  assert.equal(delta1.diagram.content, '\\frac{');
  const delta2 = h.apply({ op: 'delta', streamId: 'math-stream', diagram: { contentDelta: 'a}{b}' } });
  assert.equal(delta2.diagram.content, '\\frac{a}{b}');
  const ready = h.apply({ op: 'ready', streamId: 'math-stream' });
  assert.equal(ready.diagram.content, '\\frac{a}{b}');
  assert.equal(ready.type, 'math');

  const math = createMathHarness();
  math.installKatex();
  math.state.throwWhen = (source) => source === '\\frac{';
  const partial = math.renderMath({ diagram: delta1.diagram });
  assert.equal(partial.dataset.mathStatus, 'malformed');
  assert.ok(byClass(partial, 'l1-math-fallback')[0]!.textContent.includes('\\frac{'));
  const final = math.renderMath({ diagram: ready.diagram });
  assert.equal(final.dataset.mathStatus, 'rendered');
  assert.ok(byClass(final, 'katex').length > 0, 'final TeX typesets through offline KaTeX path');
  assert.ok(hostCss.includes('.l1-math'));
});
