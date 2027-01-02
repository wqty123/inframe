import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as vm from 'node:vm';

const HOST_DIR = new URL('../../../native/win-layer1/assets/l1-host/', import.meta.url);
const hostJs = readFileSync(new URL('host.js', HOST_DIR), 'utf8');
const hostCss = readFileSync(new URL('host.css', HOST_DIR), 'utf8');

function functionSource(name: string): string {
  const marker = '  function ' + name + '(';
  const start = hostJs.indexOf(marker);
  assert.ok(start >= 0, 'missing host function: ' + name);
  const end = hostJs.indexOf('\n  }', start);
  assert.ok(end > start, 'unterminated host function: ' + name);
  return hostJs.slice(start, end + 4);
}

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function captureOf(options: any): boolean {
  return typeof options === 'boolean' ? options : Boolean(options && options.capture);
}

interface ListenerRecord {
  type: string;
  listener: (event?: any) => void;
  capture: boolean;
}

class GuardWindow {
  innerWidth = 1024;
  innerHeight = 768;
  devicePixelRatio = 1;
  listeners: ListenerRecord[] = [];

  addEventListener(type: string, listener: (event?: any) => void, options?: any): void {
    this.listeners.push({ type, listener, capture: captureOf(options) });
  }

  removeEventListener(type: string, listener: (event?: any) => void, options?: any): void {
    const capture = captureOf(options);
    const index = this.listeners.findIndex((entry) =>
      entry.type === type && entry.listener === listener && entry.capture === capture);
    if (index >= 0) this.listeners.splice(index, 1);
  }

  emit(type: string, event: any = {}): void {
    for (const entry of [...this.listeners]) {
      if (entry.type === type) entry.listener.call(this, event);
    }
  }

  count(type?: string): number {
    return this.listeners.filter((entry) => type === undefined || entry.type === type).length;
  }
}

class GuardNode {
  [key: string]: any;
  tagName: string;
  className = '';
  textContent = '';
  innerHTML: string | undefined;
  dataset: Record<string, any> = {};
  attributes: Record<string, string> = {};
  style: Record<string, any> = {};
  childNodes: GuardNode[] = [];
  parent: GuardNode | null = null;
  listeners: ListenerRecord[] = [];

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
    toggle: (token: string, force?: boolean): boolean => {
      const has = this.classList.contains(token);
      const next = force === undefined ? !has : force;
      if (next) this.classList.add(token);
      else this.classList.remove(token);
      return next;
    },
  };

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  get firstChild(): GuardNode | null {
    return this.childNodes[0] ?? null;
  }

  appendChild(child: GuardNode): GuardNode {
    this.childNodes.push(child);
    child.parent = this;
    return child;
  }

  remove(): void {
    const parent = this.parent;
    if (!parent) return;
    const index = parent.childNodes.indexOf(this);
    if (index >= 0) parent.childNodes.splice(index, 1);
    this.parent = null;
  }

  setAttribute(name: string, value: unknown): void {
    this.attributes[name] = String(value);
    if (name === 'class') this.className = String(value);
  }

  addEventListener(type: string, listener: (event?: any) => void, options?: any): void {
    this.listeners.push({ type, listener, capture: captureOf(options) });
  }

  removeEventListener(type: string, listener: (event?: any) => void, options?: any): void {
    const capture = captureOf(options);
    const index = this.listeners.findIndex((entry) =>
      entry.type === type && entry.listener === listener && entry.capture === capture);
    if (index >= 0) this.listeners.splice(index, 1);
  }

  emit(type: string, event: any = {}): void {
    for (const entry of [...this.listeners]) {
      if (entry.type === type) entry.listener.call(this, event);
    }
  }
}

function guardEl(tag: string, className = '', text?: string): GuardNode {
  const node = new GuardNode(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function findByClass(root: GuardNode, token: string): GuardNode[] {
  const found: GuardNode[] = [];
  const visit = (node: GuardNode): void => {
    if (node.className.split(/\s+/).includes(token)) found.push(node);
    for (const child of node.childNodes) visit(child);
  };
  visit(root);
  return found;
}

function findByTag(root: GuardNode, tagName: string): GuardNode[] {
  const found: GuardNode[] = [];
  const visit = (node: GuardNode): void => {
    if (node.tagName === tagName) found.push(node);
    for (const child of node.childNodes) visit(child);
  };
  visit(root);
  return found;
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

function atRuleBlocks(header: string): string[] {
  const blocks: string[] = [];
  let from = 0;
  while (from < hostCss.length) {
    const start = hostCss.indexOf(header, from);
    if (start < 0) break;
    const open = hostCss.indexOf('{', start);
    let depth = 0;
    for (let index = open; index < hostCss.length; index += 1) {
      if (hostCss[index] === '{') depth += 1;
      else if (hostCss[index] === '}') {
        depth -= 1;
        if (depth === 0) { blocks.push(hostCss.slice(open + 1, index)); break; }
      }
    }
    from = start + header.length;
  }
  return blocks;
}

// ---------------------------------------------------------------------------
// #96 Spatial Ink: temporary window listener hygiene and abort cleanup
// ---------------------------------------------------------------------------

interface InkHarness {
  window: GuardWindow;
  root: GuardNode;
  state: { components: Map<string, any>; quiz: Map<string, any>; table: Map<string, any>; chart: Map<string, any>; theme: { hostBgRgb: number[] } };
  posts: any[];
  events: any[];
  api: any;
}

function createInkHarness(): InkHarness {
  const windowStub = new GuardWindow();
  const root = new GuardNode('div');
  const state = {
    components: new Map<string, any>(),
    quiz: new Map<string, any>(),
    table: new Map<string, any>(),
    chart: new Map<string, any>(),
    theme: { hostBgRgb: [18, 22, 30] },
  };
  const posts: any[] = [];
  const events: any[] = [];
  const spatial = {
    selected: new Set<string>(),
    baseline: new Map<string, any>(),
    pins: [] as any[],
    annotating: false,
    pinTargetId: null as any,
    marquee: null as any,
    resize: null as any,
    adjust: null as any,
  };
  let clock = 1000;
  const context = vm.createContext({
    window: windowStub,
    root,
    state,
    spatial,
    spatialLayerNode: null,
    document: {
      createElement: (tag: string): GuardNode => new GuardNode(tag),
      createTextNode: (text: string): GuardNode => {
        const node = new GuardNode('#text');
        node.textContent = text;
        return node;
      },
    },
    el: guardEl,
    finiteNumber: (value: unknown): number | null => {
      const number = Number(value);
      return Number.isFinite(number) ? number : null;
    },
    layoutScale: (): number => 1,
    tsMs: (): number => { clock += 1; return clock; },
    sendUiEvent: (cardId: string, action: string, details: Record<string, any> = {}): void => {
      events.push({ cardId, action, details });
    },
    post: (message: Record<string, any>): void => { posts.push(plain(message)); },
    componentDrag: null,
    cancelComponentDrag: (): void => {},
    spatialCloseFeedback: (): void => {},
    disposeComponentObservers: (): number => 0,
    queueHitReport: (): void => {},
    syncSpatialChrome: (): void => {},
  });

  const inkStart = hostJs.indexOf('  const INK_MAX_TEXT_CHARS = 500;');
  const inkEnd = hostJs.indexOf('  function handleLayoutSync(', inkStart);
  assert.ok(inkStart >= 0 && inkEnd > inkStart, 'host.js must expose the Spatial Ink section');
  const inkSource = hostJs.slice(inkStart, inkEnd);
  vm.runInContext([
    inkSource,
    functionSource('clearComponents'),
    functionSource('renderAll'),
  ].join('\n'), context);
  const api = vm.runInContext(
    '({ inkActivate, inkKey, inkText, inkUndoLast, inkSubmit, inkDeactivate, inkState, clearComponents, renderAll })',
    context,
  ) as any;
  return { window: windowStub, root, state, posts, events, api };
}

function inkEscapeEvent(): Record<string, any> {
  return {
    key: 'Escape',
    cancelable: true,
    prevented: false,
    stopped: false,
    preventDefault(): void { this.prevented = true; },
    stopPropagation(): void { this.stopped = true; },
  };
}

test('spatial ink attaches temporary window listeners only while blocks are active; Escape undoes to zero residue', () => {
  const h = createInkHarness();
  assert.equal(h.window.count(), 0, 'no ink listeners before activation');
  assert.equal(h.root.dataset.inkActive, undefined);

  h.api.inkActivate({ x: 300, y: 420, submitKey: 'enter', hostHwnd: 131082 });
  assert.equal(h.api.inkState.blocks.length, 1);
  assert.equal(h.window.count(), 5);
  assert.equal(h.window.count('keydown'), 1);
  assert.equal(h.window.count('blur'), 1);
  assert.equal(h.window.count('compositionstart'), 1);
  assert.equal(h.window.count('compositionend'), 1);
  assert.equal(h.window.count('compositioncancel'), 1);
  assert.equal(h.root.dataset.inkActive, '1');
  assert.equal(h.root.childNodes.length, 1);
  assert.ok(h.root.childNodes[0]!.classList.contains('l1-ink-block'));
  assert.equal(h.root.childNodes[0]!.childNodes.length, 1, 'zero-chrome ink block has only its text node; no caret column');
  assert.equal(
    h.posts.filter((message) => message.kind === 'ink_state' && message.active === true).length,
    1,
    '0->1 block activation posts symmetric ink_state active:true once',
  );

  h.api.inkActivate({ x: 500, y: 420, submitKey: 'enter', hostHwnd: 131082 });
  assert.equal(h.api.inkState.blocks.length, 2);
  assert.equal(
    h.posts.filter((message) => message.kind === 'ink_state' && message.active === true).length,
    1,
    '1->2 multi-anchor activation does not duplicate ink_state active:true',
  );
  assert.equal(h.window.count(), 5, 'second block reuses the attached listener set');
  assert.equal(h.api.inkState.blocks[0].node.classList.contains('is-pending'), true);
  const firstNode = h.api.inkState.blocks[0].node;
  const secondNode = h.api.inkState.blocks[1].node;

  const escapeOne = inkEscapeEvent();
  h.window.emit('keydown', escapeOne);
  assert.equal(escapeOne.prevented, true);
  assert.equal(escapeOne.stopped, true);
  assert.equal(h.api.inkState.blocks.length, 1, 'Escape follows protocol: newest block only');
  assert.equal(secondNode.parent, null);
  assert.equal(firstNode.classList.contains('is-pending'), false, 'the newly active block loses pending dimness');
  assert.equal(h.window.count(), 5, 'listeners stay while one block remains');
  assert.equal(h.root.dataset.inkActive, '1');

  const escapeTwo = inkEscapeEvent();
  h.window.emit('keydown', escapeTwo);
  assert.equal(h.api.inkState.blocks.length, 0);
  assert.equal(h.window.count(), 0, 'last undo detaches every temporary window listener');
  assert.equal(h.root.dataset.inkActive, undefined);
  assert.equal(h.api.inkState.listenersAttached, false);
  assert.equal(firstNode.parent, null);
  assert.equal(h.root.childNodes.length, 0, 'no detached/caret residue under root');
  assert.equal(h.posts.filter((message) => message.kind === 'ink_state' && message.active === false).length, 1);
});

test('spatial ink window blur clears blocks, modifiers, cursor state and listeners without submitting', () => {
  const h = createInkHarness();
  h.api.inkActivate({ x: 300, y: 420, submitKey: 'ctrl_enter', hostHwnd: 55 });
  h.api.inkActivate({ x: 320, y: 420, submitKey: 'ctrl_enter', hostHwnd: 55 });
  h.api.inkText({ text: 'draft' });
  h.api.inkKey({ vk: 16, down: true, shift: true });
  h.api.inkKey({ vk: 17, down: true });
  h.window.emit('compositionstart', {});
  assert.equal(h.api.inkState.shift, true);
  assert.equal(h.api.inkState.ctrl, true);
  assert.equal(h.api.inkState.composing, true);

  const before = h.posts.filter((message) => message.kind === 'spatialInkPrompt').length;
  h.window.emit('blur', {});
  assert.equal(h.api.inkState.blocks.length, 0);
  assert.equal(h.api.inkState.shift, false);
  assert.equal(h.api.inkState.ctrl, false);
  assert.equal(h.api.inkState.composing, false);
  assert.equal(h.api.inkState.hostHwnd, null);
  assert.equal(h.api.inkState.listenersAttached, false);
  assert.equal(h.window.count(), 0);
  assert.equal(h.root.dataset.inkActive, undefined);
  assert.equal(h.root.childNodes.length, 0);
  assert.equal(h.posts.filter((message) => message.kind === 'spatialInkPrompt').length, before, 'blur aborts, never submits');
  assert.equal(h.posts.filter((message) => message.kind === 'ink_state' && message.active === false).length, 1);
});

test('spatial ink IME composition interruption, native deactivate and submit all reach zero listeners', () => {
  const h = createInkHarness();
  h.api.inkActivate({ x: 300, y: 420, submitKey: 'enter' });
  h.window.emit('compositionstart', {});
  assert.equal(h.api.inkState.composing, true);
  h.window.emit('compositionend', { data: 'partial-ime-text' });
  assert.equal(h.api.inkState.blocks.length, 0);
  assert.equal(h.api.inkState.composing, false);
  assert.equal(h.window.count(), 0);
  assert.equal(h.root.dataset.inkActive, undefined);
  assert.equal(h.root.childNodes.length, 0);

  const native = createInkHarness();
  native.api.inkActivate({ x: 100, y: 200, submitKey: 'enter' });
  native.api.inkActivate({ x: 120, y: 200, submitKey: 'enter' });
  native.api.inkDeactivate(true);
  assert.equal(native.api.inkState.blocks.length, 0);
  assert.equal(native.window.count(), 0);
  assert.equal(native.root.dataset.inkActive, undefined);
  assert.equal(native.posts.at(-1).kind, 'ink_state');

  const submitted = createInkHarness();
  submitted.api.inkActivate({ x: 300, y: 420, submitKey: 'enter' });
  submitted.api.inkText({ text: 'move this chart' });
  submitted.api.inkKey({ vk: 13, down: true });
  assert.equal(submitted.api.inkState.blocks.length, 0);
  assert.equal(submitted.window.count(), 0);
  assert.equal(submitted.root.dataset.inkActive, undefined);
  assert.equal(submitted.root.childNodes.length, 0);
  const prompt = submitted.posts.find((message) => message.kind === 'spatialInkPrompt');
  assert.ok(prompt, 'submit still emits the structured anchor prompt');
  assert.equal(prompt.anchors[0].text, 'move this chart');
  assert.equal(submitted.posts.some((message) => message.kind === 'ink_state' && message.active === false), true);
});

test('spatial ink component teardown (clearComponents/renderAll) clears listeners and gaps stale blocks', () => {
  const h = createInkHarness();
  h.api.inkActivate({ x: 300, y: 420, submitKey: 'enter' });
  h.api.inkActivate({ x: 500, y: 420, submitKey: 'enter' });
  assert.equal(h.window.count(), 5);
  h.api.clearComponents();
  assert.equal(h.api.inkState.blocks.length, 0);
  assert.equal(h.window.count(), 0);
  assert.equal(h.root.dataset.inkActive, undefined);
  assert.equal(h.root.childNodes.length, 0);
  assert.equal(h.posts.filter((message) => message.kind === 'ink_state' && message.active === false).length, 1);

  h.api.inkActivate({ x: 300, y: 420, submitKey: 'enter' });
  assert.equal(h.window.count(), 5, 'reactivation after teardown reattaches exactly one set');
  h.api.renderAll();
  assert.equal(h.api.inkState.blocks.length, 0);
  assert.equal(h.window.count(), 0);
  assert.equal(h.root.dataset.inkActive, undefined);
  assert.equal(h.root.childNodes.length, 0);
  assert.equal(h.posts.filter((message) => message.kind === 'ink_state' && message.active === false).length, 2);

  assert.ok(functionSource('clearComponents').includes('inkState.blocks.length) inkDeactivate(true)'));
  assert.ok(functionSource('renderAll').includes('inkState.blocks.length) inkDeactivate(true)'));
  const inkSource = hostJs.slice(
    hostJs.indexOf('  const INK_MAX_TEXT_CHARS = 500;'),
    hostJs.indexOf('  function handleLayoutSync('),
  );
  assert.doesNotMatch(inkSource, /\.focus\s*\(/, 'Spatial Ink must never move DOM focus');
  assert.doesNotMatch(inkSource, /setPointerCapture|setSelectionRange|\.select\s*\(/, 'Spatial Ink must not capture pointer or select text');
});

test('spatial ink text stays bounded and both native ink_key Escape and window Escape clean up', () => {
  const h = createInkHarness();
  h.api.inkActivate({ x: 300, y: 420, submitKey: 'enter' });
  h.api.inkText({ text: 'x'.repeat(1000) });
  assert.equal(h.api.inkState.blocks[0].text.length, 500);
  assert.equal(h.api.inkState.blocks[0].node.childNodes[0].textContent.length, 500);
  h.api.inkText({ text: 'more' });
  assert.equal(h.api.inkState.blocks[0].text.length, 500, 'text remains bounded after repeat commits');
  assert.equal(h.api.inkState.blocks[0].node.childNodes[0].textContent.length, 500);

  // Native IPC key path (ink_key vk 27) must share the same cleanup path.
  h.api.inkKey({ vk: 27, down: true });
  assert.equal(h.api.inkState.blocks.length, 0);
  assert.equal(h.window.count(), 0);
  assert.equal(h.root.dataset.inkActive, undefined);
  assert.equal(h.root.childNodes.length, 0);
  assert.equal(h.api.inkState.shift, false);

  // Re-activate and prove window keydown Escape is immediate cleanup.
  h.api.inkActivate({ x: 100, y: 100, submitKey: 'enter' });
  const event = inkEscapeEvent();
  h.window.emit('keydown', event);
  assert.equal(event.prevented, true);
  assert.equal(h.api.inkState.blocks.length, 0);
  assert.equal(h.window.count(), 0);
  assert.equal(h.api.inkState.listenersAttached, false);
  assert.ok(functionSource('inkDeactivate').includes('inkDetachWindowListeners()'));
  assert.ok(functionSource('inkUndoLast').includes('inkDetachWindowListeners()'));
  assert.ok(functionSource('inkAttachWindowListeners').includes("window.addEventListener('keydown', inkOnWindowKeyDown, true)"));
  assert.ok(functionSource('inkAttachWindowListeners').includes("window.addEventListener('blur', inkOnWindowBlur)"));
  assert.ok(functionSource('inkAttachWindowListeners').includes("window.addEventListener('compositionend', inkOnCompositionEnd, true)"));
});

// ---------------------------------------------------------------------------
// #73 quiz boundary: malformed / oversized options fail closed without NaN
// ---------------------------------------------------------------------------

const quizPureStart = hostJs.indexOf('// <l1-quiz-guard-pure>');
const quizPureEnd = hostJs.indexOf('// </l1-quiz-guard-pure>', quizPureStart);
assert.ok(quizPureStart >= 0 && quizPureEnd > quizPureStart, 'host.js must expose the l1-quiz-guard-pure block');
const quizPure = hostJs.slice(quizPureStart, quizPureEnd);
const quizApi = vm.runInContext(
  quizPure + '\n;({ normalizeQuizQuestions, quizProgressPercent })',
  vm.createContext({}),
) as {
  normalizeQuizQuestions(component: unknown): { ok: boolean; reason: string; questions: any[]; currentIndex: number };
  quizProgressPercent(index: unknown, total: unknown): number;
};

const TWO_OPTIONS = [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }];

function quizQuestion(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    id: 'q1',
    question: 'What is 2 + 2?',
    options: TWO_OPTIONS.map((option) => ({ ...option })),
    ...overrides,
  };
}

test('normalizeQuizQuestions accepts valid single/deck shapes, filters unknown correctIds and proves finite progress', () => {
  const single = quizApi.normalizeQuizQuestions({
    id: 'quiz-1',
    quiz: {
      id: 'q-main',
      question: '  2 + 2?  ',
      options: [
        { id: 'a', label: ' 4 ', text: 'ignored alias when label exists' },
        { id: 'b', text: ' 5 ' },
      ],
      correctIds: ['a', 'ghost'],
      hint: 'Use addition.',
      explanation: 'Two plus two is four.',
      multiSelect: false,
      instantFeedback: true,
    },
    currentIndex: 0,
  });
  assert.equal(single.ok, true);
  assert.equal(single.reason, '');
  assert.equal(single.questions.length, 1);
  const question = plain(single.questions[0]);
  assert.equal(question.id, 'q-main');
  assert.equal(question.question, '2 + 2?');
  assert.deepEqual(question.options, [{ id: 'a', label: '4' }, { id: 'b', label: '5' }]);
  assert.deepEqual(question.correctIds, ['a']);
  assert.equal(question.hint, 'Use addition.');
  assert.equal(question.explanation, 'Two plus two is four.');
  assert.equal(question.multiSelect, false);
  assert.equal(question.instantFeedback, true);

  const deck = quizApi.normalizeQuizQuestions({
    id: 'quiz-2',
    quizDeck: {
      questions: [
        { question: 'Q1', options: TWO_OPTIONS },
        { id: 'q2', question: 'Q2', options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }] },
      ],
      currentIndex: 1,
    },
  });
  assert.equal(deck.ok, true);
  assert.equal(deck.questions.length, 2);
  assert.equal(deck.questions[0].id, 'q1');
  assert.equal(deck.questions[0].options[0].id, 'a');
  assert.equal(deck.currentIndex, 1);
  const autoIds = quizApi.normalizeQuizQuestions({ quiz: { question: 'Auto', options: [{ label: 'X' }, { label: 'Y' }] } });
  assert.equal(autoIds.ok, true);
  assert.deepEqual(plain(autoIds.questions[0].options.map((option: any) => option.id)), ['o1', 'o2']);

  assert.equal(quizApi.quizProgressPercent(0, 3), (1 / 3) * 100);
  assert.equal(quizApi.quizProgressPercent(2, 3), 100);
  assert.equal(quizApi.quizProgressPercent(99, 3), 100);
  assert.equal(quizApi.quizProgressPercent(-1, 3), (1 / 3) * 100);
  for (const [index, total] of [[Number.NaN, 3], [1, 0], [1, -2], ['x', 3], [1, Number.NaN]] as Array<[any, any]>) {
    const value = quizApi.quizProgressPercent(index, total);
    assert.equal(Number.isFinite(value), true);
    assert.ok(value >= 0 && value <= 100);
  }
  assert.equal(quizApi.quizProgressPercent(Number.NaN, 3), 0);
});

test('normalizeQuizQuestions fails closed on malformed/oversized questions, options, correctIds and metadata', () => {
  const longOptions = Array.from({ length: 13 }, (_, i) => ({ id: 'o' + i, label: 'L' + i }));
  const longDeck = Array.from({ length: 65 }, (_, i) => quizQuestion({ id: 'q' + i }));
  const badCases: Array<[unknown, string]> = [
    [null, 'payload'],
    ['text', 'payload'],
    [{ quizDeck: 'bad' }, 'payload'],
    [{ quiz: 'bad' }, 'payload'],
    [{ quizDeck: { questions: 'not-array' } }, 'questions'],
    [{ quizDeck: { questions: [] } }, 'empty'],
    [{ quizDeck: { questions: longDeck } }, 'questions'],
    [{ quizDeck: { questions: [null] } }, 'question'],
    [{ quiz: {} }, 'question'],
    [{ quiz: { question: 7, options: TWO_OPTIONS } }, 'question'],
    [{ quiz: { question: '', options: TWO_OPTIONS } }, 'question-empty'],
    [{ quiz: { question: 'q'.repeat(2001), options: TWO_OPTIONS } }, 'question-length'],
    [{ quiz: { question: 'Q', options: 'bad' } }, 'options'],
    [{ quiz: { question: 'Q', options: [{ id: 'a', label: 'A' }] } }, 'options'],
    [{ quiz: { question: 'Q', options: longOptions } }, 'options'],
    [{ quiz: { question: 'Q', options: [null, ...TWO_OPTIONS] } }, 'option'],
    [{ quiz: { question: 'Q', options: [{ label: 'A' }, null] } }, 'option'],
    [{ quiz: { question: 'Q', options: [{ id: 'a', label: 42 }, { id: 'b', label: 'B' }] } }, 'option-label'],
    [{ quiz: { question: 'Q', options: [{ id: 'a', label: '   ' }, { id: 'b', label: 'B' }] } }, 'option-label-empty'],
    [{ quiz: { question: 'Q', options: [{ id: 'a', label: 'x'.repeat(501) }, { id: 'b', label: 'B' }] } }, 'option-label-length'],
    [{ quiz: { question: 'Q', options: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] } }, 'option-id'],
    [{ quiz: { question: 'Q', options: [{ id: 'o2', label: 'A' }, { label: 'B' }] } }, 'option-id'],
    [{ quiz: { question: 'Q', options: TWO_OPTIONS, correctIds: 'a' } }, 'correct-ids'],
    [{ quiz: { question: 'Q', options: TWO_OPTIONS, correctIds: [7] } }, 'correct-ids'],
    [{ quiz: { question: 'Q', options: TWO_OPTIONS, hint: 7 } }, 'hint'],
    [{ quiz: { question: 'Q', options: TWO_OPTIONS, hint: 'h'.repeat(1001) } }, 'hint-length'],
    [{ quiz: { question: 'Q', options: TWO_OPTIONS, explanation: 7 } }, 'explanation'],
    [{ quiz: { question: 'Q', options: TWO_OPTIONS, explanation: 'e'.repeat(2001) } }, 'explanation-length'],
    [{ quiz: { question: 'Q', options: TWO_OPTIONS, multiSelect: 'yes' } }, 'flags'],
    [{ quiz: { question: 'Q', options: TWO_OPTIONS, instantFeedback: 1 } }, 'flags'],
    [{ quizDeck: { questions: [quizQuestion(), quizQuestion()] } }, 'question-id'],
    [{ quizDeck: { questions: [quizQuestion()], currentIndex: Number.NaN } }, 'index'],
    [{ quizDeck: { questions: [quizQuestion()], currentIndex: Infinity } }, 'index'],
    [{ quizDeck: { questions: [quizQuestion()], currentIndex: '1' } }, 'index'],
  ];
  for (const [raw, reason] of badCases) {
    let normalized: any;
    assert.doesNotThrow(() => { normalized = quizApi.normalizeQuizQuestions(raw); });
    assert.equal(normalized.ok, false, 'expected rejection for ' + JSON.stringify(raw)?.slice(0, 120));
    assert.equal(normalized.reason, reason);
    assert.deepEqual(plain(normalized.questions), []);
  }
});

function createRejectRenderHarness(pure: string, renderName: string): (component: Record<string, any>) => GuardNode {
  const context = vm.createContext({
    document: { createElement: (tag: string): GuardNode => new GuardNode(tag) },
    el: guardEl,
  });
  vm.runInContext(pure + '\n' + functionSource(renderName), context);
  return vm.runInContext(renderName, context) as (component: Record<string, any>) => GuardNode;
}

test('renderQuiz rejects malformed/oversized options with one frameless text notice and no HTML injection', () => {
  const renderQuiz = createRejectRenderHarness(quizPure, 'renderQuiz');
  const malformed = renderQuiz({ id: 'quiz-bad', quiz: { question: 'Q', options: [{ id: 'a', label: 'A' }, null] } });
  assert.equal(malformed.className, 'l1-quiz l1-surface l1-interactive');
  assert.equal(malformed.dataset.quizStatus, 'invalid');
  assert.equal(malformed.childNodes.length, 1);
  const note = malformed.childNodes[0]!;
  assert.equal(note.className, 'l1-error l1-payload-rejected');
  assert.equal(note.dataset.quizReason, 'option');
  assert.ok(note.textContent.includes('quiz payload was rejected: option'));
  assert.equal(note.childNodes.length, 0, 'rejection notice is textContent only');
  assert.equal(findByTag(malformed, 'button').length, 0, 'invalid quiz has no interactive options');
  assert.equal(malformed.innerHTML, undefined);

  const huge = renderQuiz({
    id: 'quiz-huge',
    quiz: { question: 'Q', options: [{ id: 'a', label: 'x'.repeat(501) }, { id: 'b', label: 'B' }] },
  });
  assert.equal(huge.dataset.quizStatus, 'invalid');
  assert.equal(huge.childNodes[0]!.dataset.quizReason, 'option-label-length');
  assert.ok(huge.childNodes[0]!.textContent.length < 200, 'rejection notice never echoes oversized option text');
  assert.ok(!huge.childNodes[0]!.textContent.includes('x'.repeat(20)));
  assert.equal(findByTag(huge, 'button').length, 0);

  const hostile = quizApi.normalizeQuizQuestions({
    quiz: {
      question: '<img src=x onerror=alert(1)>',
      options: [{ id: 'a', label: '<script>alert(1)</script>' }, { id: 'b', label: 'B' }],
    },
  });
  assert.equal(hostile.ok, true);
  assert.equal(hostile.questions[0].question, '<img src=x onerror=alert(1)>');
  assert.equal(hostile.questions[0].options[0].label, '<script>alert(1)</script>');
  const quizRenderSource = functionSource('renderQuiz');
  assert.ok(quizRenderSource.includes('appendRichText(label, option.label)'));
  assert.ok(quizRenderSource.includes('appendRichText(questionNode, question.question)'));
  assert.ok(!quizRenderSource.includes('innerHTML'));
  assert.ok(quizRenderSource.includes('quizProgressPercent(qs.index, questions.length)'));
  assert.ok(quizRenderSource.includes('if (!normalized.ok)'));
});

function createQuizStateHarness(): (id: string, count: number, initialIndex: number) => any {
  const state = {
    quiz: new Map<string, any>([[
      'q-corrupt',
      {
        index: Number.NaN,
        selections: new Map(),
        submitted: new Map(),
        hints: new Set(),
        score: { good: Number.NaN, bad: Infinity },
      },
    ]]),
  };
  const context = vm.createContext({
    state,
    isPlainObject: (value: unknown): boolean => value !== null && typeof value === 'object' && !Array.isArray(value),
    clamp: (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value)),
  });
  vm.runInContext(functionSource('quizState'), context);
  return vm.runInContext('quizState', context) as (id: string, count: number, initialIndex: number) => any;
}

test('quizState resets corrupt/NaN index and score so progress and score can never be NaN', () => {
  const quizState = createQuizStateHarness();
  const qs = quizState('q-corrupt', 3, 1);
  assert.equal(qs.index, 1);
  assert.equal(Number.isFinite(qs.score.good), true);
  assert.equal(Number.isFinite(qs.score.bad), true);
  assert.equal(qs.score.good, 0);
  assert.equal(qs.score.bad, 0);
  const fresh = quizState('q-fresh', 4, 2);
  assert.equal(fresh.index, 2);
  assert.equal(fresh.score.good, 0);
  const fallback = quizState('q-nan-index', 4, Number.NaN as any);
  assert.equal(Number.isFinite(fallback.index), true);
});

// ---------------------------------------------------------------------------
// #73 table boundary: malformed rows/cells fail closed, no HTML injection
// ---------------------------------------------------------------------------

const tablePureStart = hostJs.indexOf('// <l1-table-guard-pure>');
const tablePureEnd = hostJs.indexOf('// </l1-table-guard-pure>', tablePureStart);
assert.ok(tablePureStart >= 0 && tablePureEnd > tablePureStart, 'host.js must expose the l1-table-guard-pure block');
const tablePure = hostJs.slice(tablePureStart, tablePureEnd);
const tableApi = vm.runInContext(
  tablePure + '\n;({ normalizeTable })',
  vm.createContext({}),
) as { normalizeTable(component: unknown): { ok: boolean; reason: string; columns: string[]; rows: string[][]; sortable: boolean; editable: boolean; title: string } };

test('normalizeTable accepts aligned rows, pads short rows and rejects malformed/oversized columns or cells', () => {
  const valid = tableApi.normalizeTable({
    id: 'table-1',
    content: 'Fallback title',
    table: { columns: ['Name', 'Value'], rows: [['alpha', '1'], ['beta']], sortable: false, editable: false, title: 'Metrics' },
  });
  assert.equal(valid.ok, true);
  assert.deepEqual(plain(valid.columns), ['Name', 'Value']);
  assert.deepEqual(plain(valid.rows), [['alpha', '1'], ['beta', '']]);
  assert.equal(valid.sortable, false);
  assert.equal(valid.editable, false);
  assert.equal(valid.title, 'Metrics');
  const defaults = tableApi.normalizeTable({ table: { columns: ['A'], rows: [] }, content: 'T' });
  assert.equal(defaults.ok, true);
  assert.equal(defaults.sortable, true);
  assert.equal(defaults.editable, true);
  assert.equal(defaults.title, 'T');

  const wideColumns = Array.from({ length: 33 }, (_, i) => 'c' + i);
  const maxColumns = Array.from({ length: 32 }, (_, i) => 'c' + i);
  const manyRows = new Array(501).fill([]);
  const maxRows = Array.from({ length: 500 }, () => [] as string[]);
  const badCases: Array<[unknown, string]> = [
    [null, 'payload'],
    [{}, 'payload'],
    [{ table: null }, 'payload'],
    [{ table: [] }, 'payload'],
    [{ table: { columns: 'bad', rows: [] } }, 'columns'],
    [{ table: { columns: [], rows: [] } }, 'columns'],
    [{ table: { columns: wideColumns, rows: [] } }, 'columns'],
    [{ table: { columns: [7], rows: [] } }, 'column'],
    [{ table: { columns: ['c'.repeat(513)], rows: [] } }, 'column-length'],
    [{ table: { columns: ['A'], rows: 'bad' } }, 'rows'],
    [{ table: { columns: ['A'], rows: null } }, 'rows'],
    [{ table: { columns: ['A'], rows: manyRows } }, 'rows'],
    [{ table: { columns: maxColumns, rows: maxRows } }, 'rows'],
    [{ table: { columns: ['A'], rows: [null] } }, 'row'],
    [{ table: { columns: ['A'], rows: [['a', 'b']] } }, 'row-width'],
    [{ table: { columns: ['A', 'B'], rows: [['a', 7]] } }, 'cell'],
    [{ table: { columns: ['A'], rows: [['x'.repeat(4097)]] } }, 'cell-length'],
    [{ table: { columns: ['A'], rows: [], sortable: 'yes' } }, 'flags'],
    [{ table: { columns: ['A'], rows: [], editable: 1 } }, 'flags'],
    [{ table: { columns: ['A'], rows: [], title: 7 } }, 'title'],
    [{ table: { columns: ['A'], rows: [], title: 't'.repeat(161) } }, 'title-length'],
  ];
  for (const [raw, reason] of badCases) {
    const normalized = tableApi.normalizeTable(raw);
    assert.equal(normalized.ok, false, 'expected rejection for ' + JSON.stringify(raw)?.slice(0, 120));
    assert.equal(normalized.reason, reason);
    assert.deepEqual(plain(normalized.columns), []);
    assert.deepEqual(plain(normalized.rows), []);
  }
});

test('renderTable rejects malformed/oversized cells with one frameless text notice and never creates HTML from them', () => {
  const renderTable = createRejectRenderHarness(tablePure, 'renderTable');
  const malformed = renderTable({ id: 'tbl-bad', table: { columns: ['A'], rows: [['x'], null] } });
  assert.equal(malformed.className, 'l1-table-wrap l1-interactive l1-surface');
  assert.equal(malformed.dataset.tableStatus, 'invalid');
  assert.equal(malformed.childNodes.length, 1);
  const note = malformed.childNodes[0]!;
  assert.equal(note.className, 'l1-error l1-payload-rejected');
  assert.equal(note.dataset.tableReason, 'row');
  assert.ok(note.textContent.includes('table payload was rejected: row'));
  assert.equal(note.childNodes.length, 0);
  assert.equal(findByTag(malformed, 'table').length, 0, 'invalid table creates no table element');
  assert.equal(findByTag(malformed, 'input').length, 0);
  assert.equal(findByTag(malformed, 'button').length, 0);
  assert.equal(malformed.innerHTML, undefined);

  const huge = renderTable({ id: 'tbl-huge', table: { columns: ['A'], rows: [['x'.repeat(4097)]] } });
  assert.equal(huge.dataset.tableStatus, 'invalid');
  assert.equal(huge.childNodes[0]!.dataset.tableReason, 'cell-length');
  assert.ok(huge.childNodes[0]!.textContent.length < 200);
  assert.ok(!huge.childNodes[0]!.textContent.includes('x'.repeat(20)));

  const hostile = tableApi.normalizeTable({
    table: { columns: ['<img src=x onerror=alert(1)>'], rows: [['<script>alert(1)</script>']] },
  });
  assert.equal(hostile.ok, true);
  assert.equal(hostile.columns[0], '<img src=x onerror=alert(1)>');
  assert.equal(hostile.rows[0]?.[0], '<script>alert(1)</script>');
  const tableRenderSource = functionSource('renderTable');
  assert.ok(tableRenderSource.includes('td.textContent = initialValue'));
  assert.ok(tableRenderSource.includes('appendTableCellMath(td, initialValue)'));
  assert.ok(!tableRenderSource.includes('innerHTML'));
  assert.ok(tableRenderSource.includes('if (!spec.ok)'));
});

// ---------------------------------------------------------------------------
// Frameless / APCA / forced-colors / reduced-motion CSS gates
// ---------------------------------------------------------------------------

test('rejected quiz/table notices are frameless, APCA-ink driven and covered by both accessibility modes', () => {
  const rejected = cssBlock('.l1-error.l1-payload-rejected');
  for (const token of [
    'background: transparent;', 'border: 0;', 'border-radius: 0;', 'box-shadow: none;',
    'backdrop-filter: none;', 'color: rgba(var(--l1-apca-ink-rgb, var(--l1-ink-rgb)), .78);',
    'white-space: pre-wrap;', 'overflow-wrap: anywhere;', 'user-select: text;',
  ]) {
    assert.ok(rejected.includes(token), 'missing frameless rejected-payload CSS: ' + token);
  }
  assert.doesNotMatch(rejected, /animation\s*:|transition\s*:/, 'rejection notice is static');
  assert.ok(hostCss.includes('--l1-apca-scrim: transparent;'));

  for (const selector of ['.l1-quiz', '.l1-table-wrap']) {
    const body = cssBlock(selector);
    assert.equal(body.includes('background:'), false, selector + ' must not paint a panel');
    assert.equal(body.includes('border:'), false, selector + ' must not add a box border');
  }
  const surface = cssBlock('.l1-surface');
  for (const token of ['background: transparent', 'border: 0', 'box-shadow: none', 'backdrop-filter: none']) {
    assert.ok(surface.includes(token), 'shared frameless surface rule missing: ' + token);
  }
  assert.ok(hostCss.includes('.l1-ink-block,'));
  assert.ok(hostCss.includes('color: rgb(var(--l1-apca-ink-rgb, var(--l1-ink-rgb)));'));

  assert.equal(hostCss.includes('.l1-ink-caret'), false, 'the caret column is removed by the single-underline UX rule');
  assert.ok(hostCss.includes('.l1-ink-block { border-bottom-color: CanvasText !important; }'));

  const forcedBlocks = atRuleBlocks('@media (forced-colors: active)');
  const forced = forcedBlocks.find((body) => body.includes('.l1-error.l1-payload-rejected'));
  assert.ok(forced, 'rejected payload notice must have a forced-colors rule');
  assert.ok(forced!.includes('.l1-ink-block { color: CanvasText !important; }'));
  assert.ok(forced!.includes('.l1-error.l1-payload-rejected { color: CanvasText !important; text-shadow: none !important; }'));
  assert.ok(hostCss.includes('@media (forced-colors: active) {'));
  assert.ok(functionSource('renderQuiz').includes('quiz payload was rejected: '));
  assert.ok(functionSource('renderTable').includes('table payload was rejected: '));
  assert.doesNotThrow(() => new vm.Script(hostJs, { filename: 'host.js' }));
});

test('hard UX rule: typing/composing renders only one thin bottom hairline with zero box chrome', () => {
  const ink = cssBlock('.l1-ink-block');
  for (const token of [
    'background: transparent;',
    'border: 0;',
    'border-bottom: 1px solid rgb(var(--l1-spatial-ink-rgb, var(--l1-apca-ink-rgb, var(--l1-ink-rgb))));',
    'border-radius: 0;',
    'text-shadow: none;',
    'box-shadow: none;',
    'outline: none;',
    'outline-width: 0;',
  ]) {
    assert.ok(ink.includes(token), 'missing underline-only ink CSS: ' + token);
  }
  assert.equal(hostCss.includes('.l1-ink-caret'), false, 'typing must not render the old 2px vertical caret column');
  assert.equal(hostJs.includes('l1-ink-caret'), false, 'no caret span may be created by Spatial Ink');
  assert.ok(cssBlock('.l1-ink-block.is-pending').includes('border-bottom-color: transparent;'),
    'only the active block carries the single underline');
  assert.equal(hostJs.includes('.focus('), false, 'typing/composing must not call focus');
  assert.equal(hostJs.includes('window.focus'), false, 'typing/composing must not call window.focus');

  const feedback = cssBlock('.l1-spatial-feedback input');
  for (const token of ['background: transparent;', 'border: 0;', 'border-bottom: 1px solid', 'outline: none;', 'outline-width: 0;', 'box-shadow: none;']) {
    assert.ok(feedback.includes(token), 'l1-host feedback input must be a transparent bottom hairline: ' + token);
  }
  assert.equal(hostCss.includes('box-shadow: inset 0 -1px 0 rgba(var(--l1-accent-rgb), .42);'), false);
});

test('typing mode suppresses persistent overlay chrome and table editing is a single hairline', () => {
  const suppression = hostCss.match(/#l1-root\[data-ink-active\][\s\S]*?display: none !important;\n\}/);
  assert.ok(suppression, 'missing data-ink-active chrome suppression');
  for (const token of [
    '#l1-root[data-ink-active]::after',
    '#l1-root[data-ink-active] .l1-drag-handle',
    '#l1-root[data-ink-active] .l1-spatial-layer',
    '#l1-root[data-ink-active] .l1-background-status',
    '#l1-root[data-ink-active] .l1-live-toggle',
    'display: none !important;',
  ]) {
    assert.ok(suppression![0].includes(token), 'missing typing-mode chrome suppression: ' + token);
  }

  const cell = cssBlock('.l1-table [contenteditable="true"]');
  for (const token of [
    'border: 0;', 'border-bottom: 1px solid transparent;', 'border-radius: 0;',
    'background: transparent;', 'box-shadow: none;', 'outline: none;', 'outline-width: 0;',
    'transition: border-color .12s ease;',
  ]) {
    assert.ok(cell.includes(token), 'table editing must be a single hairline only: ' + token);
  }
  assert.equal(hostCss.includes('box-shadow: inset 0 0 0 1px rgba(var(--l1-accent-rgb), .48)'), false);
  assert.equal(hostCss.includes('box-shadow: inset 0 -2px 0 rgba(var(--l1-accent-rgb), .88)'), false);
  assert.ok(hostCss.includes('border-bottom-color: rgba(var(--l1-accent-rgb), .88);'));
  assert.ok(hostCss.includes('border-bottom-color: rgba(var(--l1-bad-rgb), .92);'));
  assert.ok(hostCss.includes('.l1-table-wrap .l1-table-search:focus-visible { outline: none; outline-width: 0; }'));
  assert.ok(hostCss.includes('.l1-spatial-style .l1-spatial-style-input:focus-visible { outline: none; outline-width: 0; }'));
});
