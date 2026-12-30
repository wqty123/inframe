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

const quizPureStart = hostJs.indexOf('// <l1-quiz-guard-pure>');
const quizPureEnd = hostJs.indexOf('// </l1-quiz-guard-pure>', quizPureStart);
assert.ok(quizPureStart >= 0 && quizPureEnd > quizPureStart, 'missing l1-quiz-guard-pure block');
const quizPure = hostJs.slice(quizPureStart, quizPureEnd);

const themeStart = hostJs.indexOf('  const COMPONENT_THEME_CSS_KEYS = [');
const themeClose = hostJs.indexOf('\n  ];', themeStart);
assert.ok(themeStart >= 0 && themeClose > themeStart, 'missing component theme keys');
const themeKeys = hostJs.slice(themeStart, themeClose + 5);

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

class FakeNode {
  [key: string]: any;
  nodeType = 1;
  tagName: string;
  className = '';
  dataset: Record<string, string | undefined> = {};
  attributes: Record<string, string> = {};
  style: Record<string, any> = {};
  childNodes: FakeNode[] = [];
  parent: FakeNode | null = null;
  listeners = new Map<string, Set<(...args: any[]) => void>>();
  disabled = false;
  type = '';
  private _textContent = '';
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
      const next = force === undefined ? !this.classList.contains(token) : force;
      if (next) this.classList.add(token); else this.classList.remove(token);
      return next;
    },
  };

  constructor(tagName: string) {
    this.tagName = tagName;
    if (tagName === '#text') this.nodeType = 3;
  }

  get textContent(): string { return this._textContent; }
  set textContent(value: string) {
    this._textContent = String(value);
    for (const child of this.childNodes) child.parent = null;
    this.childNodes.length = 0;
  }

  appendChild(child: FakeNode): FakeNode {
    child.parent = this;
    this.childNodes.push(child);
    return child;
  }
  append(...children: FakeNode[]): void {
    for (const child of children) this.appendChild(child);
  }
  remove(): void {
    const parent = this.parent;
    if (!parent) return;
    const index = parent.childNodes.indexOf(this);
    if (index >= 0) parent.childNodes.splice(index, 1);
    this.parent = null;
  }
  replaceWith(other: FakeNode): void {
    const parent = this.parent;
    if (!parent) return;
    const index = parent.childNodes.indexOf(this);
    if (index >= 0) parent.childNodes[index] = other;
    other.parent = parent;
    this.parent = null;
  }

  setAttribute(name: string, value: unknown): void {
    this.attributes[name] = String(value);
    if (name === 'class') this.className = String(value);
  }
  getAttribute(name: string): string | null {
    if (name === 'class') return this.className || null;
    return this.attributes[name] ?? null;
  }
  removeAttribute(name: string): void { delete this.attributes[name]; if (name === 'class') this.className = ''; }

  addEventListener(type: string, listener: (...args: any[]) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: (...args: any[]) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  emit(type: string, event: any = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
  click(): void { this.emit('click', { type: 'click' }); }
  listenerCount(type?: string): number {
    if (type !== undefined) return (this.listeners.get(type) ?? new Set()).size;
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }

  querySelectorAll(selector: string): FakeNode[] {
    assert.equal(selector, '*', 'fake only uses universal selector for cleanup traversal');
    const out: FakeNode[] = [];
    const visit = (node: FakeNode): void => {
      for (const child of node.childNodes) {
        out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): FakeNode | null {
    const attr = /^\[data-component-id="(.*)"\]$/.exec(selector);
    const cls = selector.startsWith('.') && !selector.includes('[') ? selector.slice(1) : null;
    const visit = (node: FakeNode): FakeNode | null => {
      for (const child of node.childNodes) {
        if (attr && child.dataset.componentId === attr[1]) return child;
        if (cls && child.classList.contains(cls)) return child;
        const nested = visit(child);
        if (nested) return nested;
      }
      return null;
    };
    return visit(this);
  }
}

function allNodes(root: FakeNode): FakeNode[] {
  return [root, ...root.querySelectorAll('*')];
}
function byClass(root: FakeNode, token: string): FakeNode[] {
  return allNodes(root).filter((node) => node.classList.contains(token));
}
function byAction(root: FakeNode, action: string): FakeNode[] {
  return allNodes(root).filter((node) => node.dataset.hitAction === action);
}
function optionButton(root: FakeNode, optionId: string): FakeNode {
  const found = byClass(root, 'l1-quiz-option').find((node) => node.dataset.optionId === optionId);
  assert.ok(found, 'missing option button: ' + optionId);
  return found;
}
function countText(surface: FakeNode): string {
  return byClass(surface, 'l1-quiz-count')[0]!.textContent;
}
function makeKey(key: string): Record<string, any> {
  return {
    key, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, repeat: false,
    defaultPrevented: false, prevented: false,
    preventDefault(this: any): void { this.prevented = true; this.defaultPrevented = true; },
  };
}

interface QuizHarness {
  context: any;
  root: FakeNode;
  state: any;
  events: Array<{ cardId: string; action: string; details: Record<string, any> }>;
  surface: FakeNode;
  component: Record<string, any>;
  refreshCount: number;
  api: Record<string, any>;
  mount(component: Record<string, any>): FakeNode;
  refreshComponent(id: string): void;
}

function createQuizHarness(): QuizHarness {
  const root = new FakeNode('div');
  root.nodeType = 1;
  const state: any = {
    components: new Map<string, any>(),
    quiz: new Map<string, any>(),
    table: new Map<string, any>(),
    chart: new Map<string, any>(),
  };
  const events: Array<{ cardId: string; action: string; details: Record<string, any> }> = [];
  const spatial: any = {
    selected: new Set<string>(), baseline: new Map<string, any>(), pins: [],
    annotating: false, pinTargetId: null, marquee: null, resize: null, adjust: null,
  };
  const context: any = vm.createContext({
    state, root, spatial, componentDrag: null, inkState: { blocks: [] },
    spatialLayerNode: null,
    CSS: { escape: (value: unknown): string => String(value) },
    document: {
      createElement: (tag: string): FakeNode => new FakeNode(tag),
      createTextNode: (text: string): FakeNode => { const node = new FakeNode('#text'); node.textContent = text; return node; },
    },
    el: (tag: string, className = '', text?: string): FakeNode => {
      const node = new FakeNode(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    },
    clamp: (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value)),
    isPlainObject: (value: unknown): boolean => value !== null && typeof value === 'object' && !Array.isArray(value),
    appendRichText: (target: FakeNode, text: unknown): void => {
      const node = new FakeNode('#text');
      node.textContent = String(text ?? '');
      target.appendChild(node);
    },
    sendUiEvent: (cardId: string, action: string, details: Record<string, any> = {}): void => {
      events.push({ cardId, action, details: plain(details ?? {}) });
    },
    queueHitReport: (): void => {},
    inkDeactivate: (): void => {},
    spatialCloseFeedback: (): void => {},
    spatialSelectionChanged: (): void => {},
    refreshComponent: (id: string): void => { harness.refreshComponent(id); },
  });

  vm.runInContext([
    quizPure,
    themeKeys,
    functionSource('isPlainObject'),
    functionSource('hit'),
    functionSource('sameSelection'),
    functionSource('quizState'),
    functionSource('submitQuiz'),
    functionSource('renderQuiz'),
    functionSource('resetComponentNodeState'),
    functionSource('disposeComponentObservers'),
    functionSource('clearComponents'),
    functionSource('removeComponent'),
  ].join('\n'), context);

  const harness: QuizHarness = {
    context, root, state, events,
    surface: null as any, component: null as any, refreshCount: 0,
    api: {
      renderQuiz: vm.runInContext('renderQuiz', context),
      quizState: vm.runInContext('quizState', context),
      submitQuiz: vm.runInContext('submitQuiz', context),
      quizKeyboardOptionIndex: vm.runInContext('quizKeyboardOptionIndex', context),
      pruneQuizSelectionState: vm.runInContext('pruneQuizSelectionState', context),
      clearComponents: vm.runInContext('clearComponents', context),
      removeComponent: vm.runInContext('removeComponent', context),
    },
    mount(component: Record<string, any>): FakeNode {
      harness.component = component;
      state.components.set(String(component.id), component);
      const surface = harness.api.renderQuiz(component);
      surface.dataset.componentId = String(component.id);
      root.appendChild(surface);
      harness.surface = surface;
      return surface;
    },
    refreshComponent(id: string): void {
      assert.equal(String(harness.component.id), id);
      const old = harness.surface;
      if (old && typeof old.__l1Dispose === 'function') old.__l1Dispose();
      const next = harness.api.renderQuiz(harness.component);
      next.dataset.componentId = String(harness.component.id);
      if (old && old.parent) old.replaceWith(next); else root.appendChild(next);
      harness.surface = next;
      harness.refreshCount += 1;
    },
  };
  return harness;
}

function question(id: string, extra: Record<string, any> = {}): Record<string, any> {
  return {
    id,
    question: 'Question ' + id,
    options: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }, { id: 'c', label: 'Gamma' }],
    ...extra,
  };
}

function deck(id = 'quiz-deck'): Record<string, any> {
  return {
    id,
    quizDeck: {
      currentIndex: 0,
      questions: [
        question('q1', { correctIds: ['b'] }),
        question('q2', { correctIds: ['a'] }),
        question('q3', { correctIds: ['c'] }),
      ],
    },
  };
}

function single(id = 'quiz-single'): Record<string, any> {
  return {
    id,
    quiz: {
      id: 'q1',
      question: 'Single question',
      options: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }],
      correctIds: ['b'],
    },
  };
}

// ---------------------------------------------------------------------------
// Deck navigation and submission must preserve the clamped current index.
// ---------------------------------------------------------------------------

test('quiz deck navigation preserves the current index across refresh and submit', () => {
  const h = createQuizHarness();
  const initial = h.mount(deck());
  assert.equal(countText(initial), '1 / 3');
  const firstNext = byAction(initial, 'quiz_next')[0]!;
  assert.equal(firstNext.type, 'button');
  assert.equal(byAction(initial, 'quiz_previous')[0]!.disabled, true);
  firstNext.click();

  assert.equal(countText(h.surface), '2 / 3', 'next click must not snap back to component.quizDeck.currentIndex=0');
  assert.equal(h.state.quiz.get('quiz-deck').index, 1);
  assert.equal(h.events.at(-1)!.action, 'quiz_next');
  assert.equal(h.events.at(-1)!.details.questionIndex, 1);
  assert.equal(firstNext.listenerCount('click'), 0, 'replaced surface listeners are removed');
  assert.equal(initial.__l1Dispose, null);
  const afterNextEvents = h.events.length;
  firstNext.click();
  assert.equal(h.events.length, afterNextEvents, 'old detached next button is inert after dispose');

  optionButton(h.surface, 'a').click();
  assert.deepEqual(plain(h.state.quiz.get('quiz-deck').selections.get('q2')), ['a']);
  const submit = byAction(h.surface, 'quiz_submit')[0]!;
  submit.click();
  assert.equal(countText(h.surface), '2 / 3', 'submitting question 2 must not reset the deck to question 1');
  assert.equal(h.state.quiz.get('quiz-deck').index, 1);
  assert.equal(h.events.at(-1)!.action, 'quiz_submit');
  assert.equal(h.events.at(-1)!.details.questionIndex, 1);
  assert.deepEqual(plain(h.events.at(-1)!.details.selectedIds), ['a']);
  assert.equal(h.events.at(-1)!.details.correct, true);
  assert.equal(h.state.quiz.get('quiz-deck').score.good, 1);

  const eventsBeforeRepeat = h.events.length;
  const submittedButton = byAction(h.surface, 'quiz_submit')[0]!;
  assert.equal(submittedButton.disabled, true);
  submittedButton.click();
  assert.equal(h.events.length, eventsBeforeRepeat, 'duplicate submit is a no-op');
  assert.equal(h.state.quiz.get('quiz-deck').score.good, 1, 'duplicate submit does not double count');
  const selectedAfterSubmit = plain(h.state.quiz.get('quiz-deck').selections.get('q2'));
  const eventsBeforeLockedOption = h.events.length;
  optionButton(h.surface, 'b').click();
  assert.equal(h.events.length, eventsBeforeLockedOption, 'submitted options are disabled');
  assert.deepEqual(plain(h.state.quiz.get('quiz-deck').selections.get('q2')), selectedAfterSubmit);
  assert.equal(optionButton(h.surface, 'a').getAttribute('aria-pressed'), 'true');

  byAction(h.surface, 'quiz_next')[0]!.click();
  assert.equal(countText(h.surface), '3 / 3');
  const lastNext = byAction(h.surface, 'quiz_next')[0]!;
  assert.equal(lastNext.disabled, true);
  const eventsAtLast = h.events.length;
  lastNext.click();
  assert.equal(h.events.length, eventsAtLast, 'disabled last-next click is bounded and emits nothing');
  assert.equal(h.state.quiz.get('quiz-deck').index, 2);

  byAction(h.surface, 'quiz_previous')[0]!.click();
  assert.equal(countText(h.surface), '2 / 3');
  assert.equal(h.state.quiz.get('quiz-deck').index, 1);
  byAction(h.surface, 'quiz_previous')[0]!.click();
  assert.equal(countText(h.surface), '1 / 3');
  const firstPrev = byAction(h.surface, 'quiz_previous')[0]!;
  assert.equal(firstPrev.disabled, true);
  const eventsAtFirst = h.events.length;
  firstPrev.click();
  assert.equal(h.events.length, eventsAtFirst, 'disabled first-prev click is bounded and emits nothing');

  const h2 = createQuizHarness();
  h2.mount({ ...deck('quiz-deck-over'), quizDeck: { ...deck().quizDeck, currentIndex: 99 } });
  assert.equal(countText(h2.surface), '3 / 3', 'oversized initial index clamps to the last question');
  assert.equal(h2.state.quiz.get('quiz-deck-over').index, 2);
  const h3 = createQuizHarness();
  h3.mount({ ...deck('quiz-deck-under'), quizDeck: { ...deck().quizDeck, currentIndex: -7 } });
  assert.equal(countText(h3.surface), '1 / 3', 'negative initial index clamps to the first question');
  assert.equal(h3.state.quiz.get('quiz-deck-under').index, 0);

  h.component = { ...deck(), quizDeck: { ...deck().quizDeck, currentIndex: 2 } };
  h.refreshComponent('quiz-deck');
  assert.equal(countText(h.surface), '3 / 3', 'a genuinely changed external deck index is still applied');
  assert.equal(h.state.quiz.get('quiz-deck').index, 2);
});

// ---------------------------------------------------------------------------
// Single choice / multi-select state, stale option-id pruning and out-of-range indices.
// ---------------------------------------------------------------------------

test('single and multi-select options update bounded selections and expose aria-pressed', () => {
  const h = createQuizHarness();
  h.mount(single());
  assert.equal(optionButton(h.surface, 'a').getAttribute('aria-pressed'), 'false');
  assert.equal(byAction(h.surface, 'quiz_submit')[0]!.disabled, true);

  optionButton(h.surface, 'a').click();
  assert.deepEqual(plain(h.state.quiz.get('quiz-single').selections.get('q1')), ['a']);
  assert.equal(h.events.at(-1)!.action, 'quiz_select_option');
  assert.deepEqual(plain(h.events.at(-1)!.details.selectedIds), ['a']);
  assert.equal(optionButton(h.surface, 'a').getAttribute('aria-pressed'), 'true');
  assert.equal(optionButton(h.surface, 'b').getAttribute('aria-pressed'), 'false');
  assert.equal(byAction(h.surface, 'quiz_submit')[0]!.disabled, false);

  optionButton(h.surface, 'b').click();
  assert.deepEqual(plain(h.state.quiz.get('quiz-single').selections.get('q1')), ['b'], 'single-select replaces the old choice');
  assert.deepEqual(plain(h.events.at(-1)!.details.selectedIds), ['b']);
  assert.equal(optionButton(h.surface, 'b').getAttribute('aria-pressed'), 'true');
  assert.equal(optionButton(h.surface, 'a').getAttribute('aria-pressed'), 'false');

  const h2 = createQuizHarness();
  h2.mount({
    id: 'quiz-multi', quiz: {
      id: 'qm', question: 'Pick many', multiSelect: true,
      options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }, { id: 'c', label: 'C' }],
      correctIds: ['b', 'c'],
    },
  });
  optionButton(h2.surface, 'a').click();
  assert.deepEqual(plain(h2.state.quiz.get('quiz-multi').selections.get('qm')), ['a']);
  assert.equal(h2.events.at(-1)!.action, 'quiz_toggle_option');
  optionButton(h2.surface, 'b').click();
  assert.deepEqual(plain(h2.state.quiz.get('quiz-multi').selections.get('qm')), ['a', 'b']);
  optionButton(h2.surface, 'a').click();
  assert.deepEqual(plain(h2.state.quiz.get('quiz-multi').selections.get('qm')), ['b']);
  assert.equal(optionButton(h2.surface, 'a').getAttribute('aria-pressed'), 'false');
  assert.equal(optionButton(h2.surface, 'b').getAttribute('aria-pressed'), 'true');

  const qs = h2.state.quiz.get('quiz-multi');
  qs.selections.set('qm', ['b', 'ghost', 'b', 'c', 99]);
  h2.refreshComponent('quiz-multi');
  assert.deepEqual(plain(qs.selections.get('qm')), ['b', 'c'], 'stale/out-of-range/duplicate option ids are pruned');
  assert.equal(optionButton(h2.surface, 'b').getAttribute('aria-pressed'), 'true');
  assert.equal(optionButton(h2.surface, 'c').getAttribute('aria-pressed'), 'true');
  qs.selections.set('qm', 'not-an-array');
  h2.refreshComponent('quiz-multi');
  assert.deepEqual(plain(qs.selections.get('qm')), [], 'non-array selection state fails closed');
  assert.equal(byAction(h2.surface, 'quiz_submit')[0]!.disabled, true, 'invalid selection ids cannot enable submit');

  const h3 = createQuizHarness();
  h3.mount({
    id: 'quiz-replaced', quiz: {
      id: 'qr', question: 'Q', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
    },
  });
  optionButton(h3.surface, 'a').click();
  h3.state.quiz.get('quiz-replaced').selections.set('qr', ['a', 'stale']);
  h3.refreshComponent('quiz-replaced');
  assert.deepEqual(plain(h3.state.quiz.get('quiz-replaced').selections.get('qr')), ['a']);
  h3.component = {
    ...h3.component,
    quiz: { id: 'qr', question: 'Q', options: [{ id: 'b', label: 'B' }, { id: 'c', label: 'C' }] },
  };
  h3.refreshComponent('quiz-replaced');
  assert.deepEqual(plain(h3.state.quiz.get('quiz-replaced').selections.get('qr')), [], 'selection ids no longer in options are pruned');
  assert.equal(optionButton(h3.surface, 'b').getAttribute('aria-pressed'), 'false');
});

// ---------------------------------------------------------------------------
// Keyboard shortcuts (scoped surface listener) and out-of-range option index guards.
// ---------------------------------------------------------------------------

test('quiz keyboard shortcuts are surface-scoped, bounded by option count, and stop after submit', () => {
  const h = createQuizHarness();
  h.mount(deck());
  assert.equal(h.surface.listenerCount('keydown'), 1);
  assert.equal(h.context.window, undefined);
  let event = makeKey('b');
  h.surface.emit('keydown', event);
  assert.equal(event.prevented, true);
  assert.equal(h.events.at(-1)!.action, 'quiz_select_option');
  assert.equal(h.events.at(-1)!.details.optionId, 'b');
  assert.deepEqual(plain(h.state.quiz.get('quiz-deck').selections.get('q1')), ['b']);

  const beforeInvalid = h.events.length;
  const invalidDigit = makeKey('9');
  h.surface.emit('keydown', invalidDigit);
  assert.equal(invalidDigit.prevented, false, 'out-of-range digit index must not preventDefault');
  assert.equal(h.events.length, beforeInvalid);
  const invalidLetter = makeKey('z');
  h.surface.emit('keydown', invalidLetter);
  assert.equal(invalidLetter.prevented, false);
  assert.equal(h.events.length, beforeInvalid);
  const zeroKey = makeKey('0');
  h.surface.emit('keydown', zeroKey);
  assert.equal(zeroKey.prevented, false, 'zero index 9 is out of range for two/three options');
  assert.equal(h.events.length, beforeInvalid);

  const right = makeKey('ArrowRight');
  h.surface.emit('keydown', right);
  assert.equal(right.prevented, true);
  assert.equal(countText(h.surface), '2 / 3');
  assert.equal(h.events.at(-1)!.action, 'quiz_next');
  assert.equal(h.events.at(-1)!.details.questionIndex, 1);
  assert.equal(h.state.quiz.get('quiz-deck').index, 1);

  const left = makeKey('ArrowLeft');
  h.surface.emit('keydown', left);
  assert.equal(left.prevented, true);
  assert.equal(countText(h.surface), '1 / 3');
  assert.equal(h.events.at(-1)!.action, 'quiz_previous');
  const atFirst = h.events.length;
  const edgeLeft = makeKey('ArrowLeft');
  h.surface.emit('keydown', edgeLeft);
  assert.equal(edgeLeft.prevented, false, 'left arrow at first index is bounded');
  assert.equal(h.events.length, atFirst);

  // q1 selection is still b, so submit immediately gives the correct result.
  byAction(h.surface, 'quiz_submit')[0]!.click();
  assert.equal(h.events.at(-1)!.action, 'quiz_submit');
  assert.equal(h.events.at(-1)!.details.questionIndex, 0);
  assert.equal(h.events.at(-1)!.details.correct, true);
  assert.equal(optionButton(h.surface, 'b').disabled, true);
  const afterSubmit = h.events.length;
  const afterSubmitKey = makeKey('a');
  h.surface.emit('keydown', afterSubmitKey);
  assert.equal(afterSubmitKey.prevented, false, 'submitted shortcuts are ignored');
  assert.equal(h.events.length, afterSubmit);
  assert.deepEqual(plain(h.state.quiz.get('quiz-deck').selections.get('q1')), ['b']);

  assert.equal(h.api.quizKeyboardOptionIndex('a', 3), 0);
  assert.equal(h.api.quizKeyboardOptionIndex('b', 3), 1);
  assert.equal(h.api.quizKeyboardOptionIndex('C', 3), 2);
  assert.equal(h.api.quizKeyboardOptionIndex('2', 3), 1);
  assert.equal(h.api.quizKeyboardOptionIndex('9', 3), -1);
  assert.equal(h.api.quizKeyboardOptionIndex('z', 3), -1);
  assert.equal(h.api.quizKeyboardOptionIndex('ArrowRight', 3), -1);
  assert.equal(h.api.quizKeyboardOptionIndex('a', 0), -1);

  // At the last index the right arrow is bounded and does not emit.
  h.surface.emit('keydown', makeKey('ArrowRight'));
  h.surface.emit('keydown', makeKey('ArrowRight'));
  assert.equal(countText(h.surface), '3 / 3');
  const atLast = h.events.length;
  const edgeRight = makeKey('ArrowRight');
  h.surface.emit('keydown', edgeRight);
  assert.equal(edgeRight.prevented, false);
  assert.equal(h.events.length, atLast);
});

// ---------------------------------------------------------------------------
// Empty options / corrupt state / fail-closed invalid render.
// ---------------------------------------------------------------------------

test('empty option lists reject framelessly and clear stale quiz state without interactive listeners', () => {
  const h = createQuizHarness();
  h.mount(single('quiz-empty'));
  assert.equal(h.state.quiz.has('quiz-empty'), true);
  const bad = h.api.renderQuiz({ id: 'quiz-empty', quiz: { question: 'Q', options: [] } });
  assert.equal(bad.dataset.quizStatus, 'invalid');
  assert.equal(bad.childNodes[0]!.dataset.quizReason, 'options');
  assert.ok(bad.childNodes[0]!.textContent.includes('quiz payload was rejected: options'));
  assert.equal(byClass(bad, 'l1-quiz-option').length, 0);
  assert.equal(bad.__l1Dispose, undefined);
  assert.equal(h.state.quiz.has('quiz-empty'), false, 'empty option list clears stale interaction state');

  const h2 = createQuizHarness();
  h2.mount(single('quiz-corrupt'));
  const qs = h2.state.quiz.get('quiz-corrupt');
  qs.selections = 'corrupt';
  qs.submitted = 'corrupt';
  qs.hints = 'corrupt';
  qs.index = 999;
  qs.score = { good: Number.NaN, bad: Infinity };
  h2.refreshComponent('quiz-corrupt');
  assert.equal(typeof qs.selections.get, 'function');
  assert.equal(typeof qs.submitted.get, 'function');
  assert.equal(typeof qs.hints.has, 'function');
  assert.equal(Number.isFinite(qs.index), true);
  assert.equal(qs.score.good, 0);
  assert.equal(qs.score.bad, 0);
  assert.equal(countText(h2.surface), '1 / 1');
  assert.equal(byClass(h2.surface, 'l1-quiz-option').length, 2, 'corrupt state still renders a usable quiz');
});

// ---------------------------------------------------------------------------
// Repeated submit idempotency, immediate feedback, and teardown/listener cleanup.
// ---------------------------------------------------------------------------

test('duplicate submit and immediate-feedback selection are idempotent and survive only until teardown', () => {
  const h = createQuizHarness();
  h.mount({
    id: 'quiz-instant', quiz: {
      id: 'qi', question: 'Q', instantFeedback: true,
      options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], correctIds: ['a'],
    },
  });
  optionButton(h.surface, 'a').click();
  assert.equal(h.events.filter((event) => event.action === 'quiz_submit').length, 1, 'instant feedback submits once');
  const scoreAfterFirst = h.state.quiz.get('quiz-instant').score.good;
  assert.equal(scoreAfterFirst, 1);
  const submitCount = h.events.filter((event) => event.action === 'quiz_submit').length;
  optionButton(h.surface, 'a').click();
  optionButton(h.surface, 'b').click();
  assert.equal(h.events.filter((event) => event.action === 'quiz_submit').length, submitCount, 'submitted options never double submit');
  assert.equal(h.state.quiz.get('quiz-instant').score.good, scoreAfterFirst);
  assert.equal(h.events.filter((event) => event.action === 'quiz_select_option' || event.action === 'quiz_toggle_option').length, 1, 'submitted option clicks are inert');

  const h2 = createQuizHarness();
  h2.mount(single('quiz-dupe'));
  optionButton(h2.surface, 'b').click();
  const submit = byAction(h2.surface, 'quiz_submit')[0]!;
  submit.click();
  const countAfter = h2.events.length;
  const score = h2.state.quiz.get('quiz-dupe').score.good;
  byAction(h2.surface, 'quiz_submit')[0]!.click();
  byAction(h2.surface, 'quiz_submit')[0]!.click();
  assert.equal(h2.events.length, countAfter, 'repeated click on the already-submitted button is idempotent');
  assert.equal(h2.state.quiz.get('quiz-dupe').score.good, score);

  // Re-render already proves old listeners are removed; clear_all additionally clears state.
  const surfaceBeforeClear = h2.surface;
  assert.equal(h2.state.quiz.size, 1);
  h2.api.clearComponents();
  assert.equal(h2.state.quiz.size, 0, 'clear_all clears quiz state');
  assert.equal(h2.state.components.size, 0);
  assert.equal(h2.root.childNodes.length, 0);
  assert.equal(surfaceBeforeClear.textContent, '');
  assert.equal(surfaceBeforeClear.__l1Dispose, null);
  assert.equal(surfaceBeforeClear.listenerCount('keydown'), 0);
  assert.equal(optionButton(surfaceBeforeClear, 'b').listenerCount('click'), 0);
  const eventsAfterClear = h2.events.length;
  optionButton(surfaceBeforeClear, 'b').click();
  byAction(surfaceBeforeClear, 'quiz_submit')[0]!.click();
  assert.equal(h2.events.length, eventsAfterClear, 'cleared quiz buttons are inert');

  const h3 = createQuizHarness();
  h3.mount(single('quiz-remove'));
  const removeSurface = h3.surface;
  h3.api.removeComponent('quiz-remove');
  assert.equal(h3.state.quiz.has('quiz-remove'), false, 'removeComponent clears quiz state');
  assert.equal(h3.state.components.has('quiz-remove'), false);
  assert.equal(h3.root.childNodes.length, 0);
  assert.equal(removeSurface.textContent, '');
  assert.equal(removeSurface.listenerCount('keydown'), 0);
  assert.equal(removeSurface.__l1Dispose, null);
  const eventsAfterRemove = h3.events.length;
  optionButton(removeSurface, 'a').click();
  assert.equal(h3.events.length, eventsAfterRemove, 'removed quiz option is inert');
});

test('quiz CSS stays frameless and the surface uses native buttons without any focus call', () => {
  assert.ok(hostCss.includes('.l1-quiz-option {'));
  const optionStart = hostCss.indexOf('.l1-quiz-option {');
  const optionEnd = hostCss.indexOf('}', optionStart) + 1;
  const optionBlock = hostCss.slice(optionStart, optionEnd);
  assert.ok(optionBlock.includes('background: transparent'));
  assert.ok(optionBlock.includes('box-shadow: none'));
  assert.ok(hostCss.includes('.l1-quiz-option.is-selected'));
  assert.ok(hostCss.includes('.l1-quiz-option[aria-pressed="true"]'));
  assert.doesNotMatch(hostJs, /\.focus\s*\(/);
  assert.ok(functionSource('renderQuiz').includes('surface.__l1Dispose = disposeQuizListeners'));
  const surfaceSourceStart = functionSource('renderQuiz').indexOf("optionButton.setAttribute('aria-pressed'");
  assert.ok(surfaceSourceStart >= 0);
  assert.ok(functionSource('renderQuiz').includes("listen(surface, 'keydown'"));
  assert.ok(functionSource('renderQuiz').includes("quizKeyboardOptionIndex(event.key, question.options.length)"));
  assert.ok(functionSource('clearComponents').includes('state.quiz.clear()'));
  assert.ok(functionSource('removeComponent').includes('state.quiz.delete(String(id))'));
  assert.doesNotThrow(() => new vm.Script(hostJs, { filename: 'host.js' }));
});
