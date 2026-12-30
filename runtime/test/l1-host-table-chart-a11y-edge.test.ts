import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as vm from 'node:vm';

const HOST_DIR = new URL('../../../native/win-layer1/assets/l1-host/', import.meta.url);
const hostJs = readFileSync(new URL('host.js', HOST_DIR), 'utf8');
const hostCss = readFileSync(new URL('host.css', HOST_DIR), 'utf8');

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

class FakeNode {
  nodeType = 1;
  tagName: string;
  className = '';
  textContent = '';
  dataset: Record<string, string | undefined> = {};
  attrs: Record<string, string> = {};
  childNodes: FakeNode[] = [];
  parent: FakeNode | null = null;
  listeners: Map<string, Array<(...args: any[]) => void>> = new Map();
  style: Record<string, any> = {};
  capturedPointers: number[] = [];
  releasedPointers: number[] = [];
  blurCount = 0;
  title = '';
  type = '';
  placeholder = '';
  value = '';
  colSpan = 1;
  contentEditable = '';
  spellcheck = false;
  private fixedRect = { left: 0, top: 0, width: 640, height: 320, right: 640, bottom: 320, x: 0, y: 0 };
  __l1Dispose: (() => void) | null = null;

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

  append(...nodes: FakeNode[]): void { for (const node of nodes) this.appendChild(node); }

  appendChild(child: FakeNode): FakeNode {
    this.childNodes.push(child);
    child.parent = this;
    return child;
  }

  addEventListener(type: string, listener: (...args: any[]) => void): void {
    const list = this.listeners.get(type) ?? [];
    if (!list.includes(listener)) list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: (...args: any[]) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    const next = list.filter((entry) => entry !== listener);
    if (next.length) this.listeners.set(type, next);
    else this.listeners.delete(type);
  }

  listenerCount(type?: string): number {
    if (type !== undefined) return (this.listeners.get(type) ?? []).length;
    let total = 0;
    for (const list of this.listeners.values()) total += list.length;
    return total;
  }

  dispatch(type: string, event: Record<string, any> = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  setAttribute(name: string, value: unknown): void {
    const text = String(value);
    this.attrs[name] = text;
    if (name === 'class') this.className = text;
    if (name === 'title') this.title = text;
  }

  getAttribute(name: string): string | null { return this.attrs[name] ?? null; }
  removeAttribute(name: string): void { delete this.attrs[name]; if (name === 'title') this.title = ''; }

  querySelector(selector: string): FakeNode | null {
    const cls = selector.startsWith('.') ? selector.slice(1) : null;
    const visit = (node: FakeNode): FakeNode | null => {
      for (const child of node.childNodes) {
        if (cls && child.classList.contains(cls)) return child;
        const found = visit(child);
        if (found) return found;
      }
      return null;
    };
    return visit(this);
  }

  blur(): void {
    this.blurCount += 1;
    this.dispatch('blur', {});
  }

  getBoundingClientRect(): typeof this.fixedRect { return { ...this.fixedRect }; }
  setPointerCapture(pointerId: number): void { this.capturedPointers.push(pointerId); }
  releasePointerCapture(pointerId: number): void { this.releasedPointers.push(pointerId); }
}

function fakeEl(tag: string, className = '', text?: string): FakeNode {
  const node = new FakeNode(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function nodesWhere(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const out: FakeNode[] = [];
  const visit = (node: FakeNode): void => {
    for (const child of node.childNodes) {
      if (predicate(child)) out.push(child);
      visit(child);
    }
  };
  visit(root);
  return out;
}

function byTag(root: FakeNode, tag: string): FakeNode[] { return nodesWhere(root, (n) => n.tagName === tag); }
function byClass(root: FakeNode, token: string): FakeNode[] { return nodesWhere(root, (n) => n.classList.contains(token)); }
function byDataset(root: FakeNode, key: string, value?: string): FakeNode[] {
  return nodesWhere(root, (n) => n.dataset[key] !== undefined && (value === undefined || n.dataset[key] === value));
}

class FrameScheduler {
  private nextId = 1;
  private callbacks = new Map<number, () => void>();
  request = (callback: () => void): number => {
    const id = this.nextId;
    this.nextId += 1;
    this.callbacks.set(id, callback);
    return id;
  };
  cancel = (id: number): void => { this.callbacks.delete(id); };
  flush(): void {
    const pending = [...this.callbacks.values()];
    this.callbacks.clear();
    for (const callback of pending) callback();
  }
  count(): number { return this.callbacks.size; }
}

// ---------------------------------------------------------------------------
// Table harness: real normalizeTable / tableState / tableSort helpers /
// renderTable with a listener-capable fake DOM and a refreshComponent loop.
// ---------------------------------------------------------------------------

interface TableHarness {
  render(component: Record<string, any>): FakeNode;
  latest(): FakeNode | null;
  events: Array<{ id: string; action: string; payload: Record<string, any> }>;
  state: { components: Map<string, any>; table: Map<string, any> };
  api: {
    normalizeTable(component: unknown): any;
    tableState(id: string, columnCount?: number): any;
    compareTableCells(left: unknown, right: unknown, ascending?: boolean): number;
  };
}

function createTableHarness(): TableHarness {
  const state: { components: Map<string, any>; table: Map<string, any> } = { components: new Map(), table: new Map() };
  const events: Array<{ id: string; action: string; payload: Record<string, any> }> = [];
  let latest: FakeNode | null = null;
  let renderTable: (component: Record<string, any>) => FakeNode;
  const context = vm.createContext({
    state,
    isPlainObject: (value: unknown): boolean => value !== null && typeof value === 'object' && !Array.isArray(value),
    document: { createElement: (tag: string): FakeNode => new FakeNode(tag) },
    el: fakeEl,
    sendUiEvent: (id: string, action: string, payload: Record<string, any> = {}): void => {
      events.push({ id, action, payload });
    },
    queueHitReport: (): void => {},
    tsMs: (): number => 1234567,
    appendTableCellMath: (): void => {},
    resolveTableEditCancel: (value: string): { value: string } => ({ value: String(value ?? '') }),
    evaluateTableEditCommit: (_input: unknown, lastCommit: unknown): Record<string, any> => ({
      kind: 'noop', payload: null, next: lastCommit, reason: 'unchanged',
    }),
    refreshComponent: (id: string): void => {
      const component = state.components.get(id);
      if (component) {
        latest = renderTable(component);
      }
    },
  });
  const guardStart = hostJs.indexOf('// <l1-table-guard-pure>');
  const guardEnd = hostJs.indexOf('// </l1-table-guard-pure>', guardStart);
  const sortStart = hostJs.indexOf('// <l1-table-sort-pure>');
  const sortEnd = hostJs.indexOf('// </l1-table-sort-pure>', sortStart);
  assert.ok(guardStart >= 0 && guardEnd > guardStart, 'missing l1-table-guard-pure block');
  assert.ok(sortStart >= 0 && sortEnd > sortStart, 'missing l1-table-sort-pure block');
  vm.runInContext([
    hostJs.slice(guardStart, guardEnd),
    hostJs.slice(sortStart, sortEnd),
    functionSource('hit'),
    functionSource('tableState'),
    functionSource('syncTableRevision'),
    functionSource('renderTable'),
  ].join('\n'), context);
  renderTable = vm.runInContext('renderTable', context) as (component: Record<string, any>) => FakeNode;
  const api = vm.runInContext('({ normalizeTable, tableState, compareTableCells })', context) as TableHarness['api'];
  return {
    render(component: Record<string, any>): FakeNode {
      state.components.set(String(component.id), component);
      latest = renderTable(component);
      return latest;
    },
    latest: () => latest,
    events,
    state,
    api,
  };
}

function tableComponent(rows: string[][], columns = ['Score', 'Name'], overrides: Record<string, any> = {}): Record<string, any> {
  return {
    id: 'a11y-table',
    content: '',
    table: { columns, rows, sortable: true, editable: true, title: 'Scores' },
    ...overrides,
  };
}

function dataRows(wrap: FakeNode): FakeNode[] {
  return nodesWhere(wrap, (n) => n.tagName === 'tr' && n.dataset.sourceRowIndex !== undefined);
}

function cellTexts(row: FakeNode): string[] {
  return row.childNodes.filter((child) => child.tagName === 'td').map((td) => td.textContent);
}

function emptyRowOf(wrap: FakeNode): FakeNode {
  const matches = byClass(wrap, 'l1-table-empty-row');
  assert.equal(matches.length, 1, 'expected one empty-state row');
  return matches[0]!;
}

function emptyTextOf(wrap: FakeNode): string {
  return byClass(wrap, 'l1-table-empty')[0]!.textContent;
}

function sortButton(wrap: FakeNode, index: number): FakeNode {
  const buttons = byDataset(wrap, 'hitAction', 'table_sort').filter((node) => node.dataset.columnIndex === String(index));
  assert.equal(buttons.length, 1, 'expected one sort button for column ' + index);
  return buttons[0]!;
}

// ---------------------------------------------------------------------------
// Table sort: NaN/Infinity/blank strings must be a deterministic total order.
// ---------------------------------------------------------------------------

test('compareTableCells handles NaN, Infinity, empty cells and mixed text deterministically', () => {
  const h = createTableHarness();
  const sorted = ['10', '2', 'NaN', 'abc', '3', 'Infinity', '', '-Infinity', '2e1']
    .sort((a, b) => h.api.compareTableCells(a, b, true));
  assert.deepEqual(sorted, ['2', '3', '10', '2e1', '-Infinity', 'abc', 'Infinity', 'NaN', '']);
  assert.equal(h.api.compareTableCells('NaN', '5', true) > 0, true, 'NaN is not equal to every value');
  assert.equal(h.api.compareTableCells('5', 'NaN', true) < 0, true);
  assert.equal(h.api.compareTableCells('10', '2', true) > 0, true, 'numeric strings compare numerically');
  assert.equal(h.api.compareTableCells('10', '2', false) < 0, true);
  assert.equal(h.api.compareTableCells('', '5', true) > 0, true, 'empty stays last ascending');
  assert.equal(h.api.compareTableCells('', '5', false) > 0, true, 'empty stays last descending');
  assert.equal(h.api.compareTableCells('x', 'x'), 0);
  // Transitivity is the property localeCompare failed for NaN.
  const values = ['NaN', '5', '10', '-3', 'abc', 'Infinity', '-Infinity', '', '2e3', 'x10', 'x2', '0'];
  for (const a of values) for (const b of values) for (const c of values) {
    const ab = h.api.compareTableCells(a, b, true);
    const bc = h.api.compareTableCells(b, c, true);
    if (ab <= 0 && bc <= 0) assert.ok(h.api.compareTableCells(a, c, true) <= 0, 'non-transitive comparison: ' + [a, b, c].join(' | '));
  }
});

test('tableState clamps stale/corrupt sortIndex, ascending and filter snapshots', () => {
  const h = createTableHarness();
  const state = { sortIndex: 99, ascending: 'yes', filter: 42, rev: NaN, editSeq: -5 };
  h.state.table.set('a11y-table', state);
  const ts = h.api.tableState('a11y-table', 2);
  assert.equal(ts.sortIndex, -1, 'out-of-range sort column is dropped');
  assert.equal(ts.ascending, true);
  assert.equal(ts.filter, '');
  assert.equal(ts.rev, 0);
  assert.equal(ts.editSeq, 0);
  const partial = { sortIndex: 1, ascending: false, filter: 'needle', rev: 3, editSeq: 2 };
  h.state.table.set('a11y-table', partial);
  assert.equal(h.api.tableState('a11y-table', 2).sortIndex, 1);
  assert.equal(h.api.tableState('a11y-table', 1).sortIndex, -1, 'column count shrink drops stale sort');
});

test('duplicate column labels sort independently by index and repeated clicks toggle ascending/descending', () => {
  const h = createTableHarness();
  const rows = [['10', 'b'], ['2', 'a'], ['NaN', 'c'], ['', 'd']];
  const first = h.render(tableComponent(rows, ['Score', 'Score'], { id: 'dupe-table', table: { columns: ['Score', 'Score'], rows, sortable: true, editable: false } }));
  const firstTable = byTag(first, 'table').length ? first : first;
  assert.ok(firstTable);
  assert.equal(byDataset(first, 'hitAction', 'table_sort').length, 2, 'duplicate labels still have two distinct index controls');

  sortButton(first, 0).dispatch('click', { stopPropagation(): void {} });
  assert.equal(h.events.at(-1)!.action, 'table_sort');
  assert.deepEqual(plain(h.events.at(-1)!.payload), { columnIndex: 0, ascending: true });
  let current = h.latest()!;
  assert.deepEqual(dataRows(current).map((row) => cellTexts(row)[0]), ['2', '10', 'NaN', '']);
  assert.equal(byTag(current, 'th')[0]!.attrs['aria-sort'], 'ascending');
  assert.equal(byTag(current, 'th')[1]!.attrs['aria-sort'], 'none');

  sortButton(current, 0).dispatch('click', { stopPropagation(): void {} });
  assert.equal(h.events.at(-1)!.payload.ascending, false);
  current = h.latest()!;
  assert.deepEqual(dataRows(current).map((row) => cellTexts(row)[0]), ['10', '2', 'NaN', '']);
  assert.equal(byTag(current, 'th')[0]!.attrs['aria-sort'], 'descending');

  sortButton(current, 1).dispatch('click', { stopPropagation(): void {} });
  assert.deepEqual(plain(h.events.at(-1)!.payload), { columnIndex: 1, ascending: true }, 'the duplicate label column is addressed by index');
  current = h.latest()!;
  assert.equal(byTag(current, 'th')[1]!.attrs['aria-sort'], 'ascending');
  assert.equal(byTag(current, 'th')[0]!.attrs['aria-sort'], 'none');

  sortButton(current, 1).dispatch('click', { stopPropagation(): void {} });
  assert.equal(h.events.at(-1)!.payload.ascending, false);
});

test('filter input keeps all rows mounted, updates the empty placeholder, and survives sort re-render', () => {
  const h = createTableHarness();
  const rows = [['alpha', '1'], ['beta', '2'], ['gamma', '3']];
  const first = h.render(tableComponent(rows, ['Name', 'N'], { id: 'filter-table' }));
  const search = byClass(first, 'l1-table-search')[0]!;
  assert.equal(search.attrs['aria-label'], 'Filter table rows');
  assert.equal(dataRows(first).length, 3);
  assert.equal(emptyRowOf(first).style.display, 'none');

  search.value = 'zzz';
  search.dispatch('input', {});
  assert.equal(dataRows(first).every((row) => row.style.display === 'none'), true);
  assert.equal(emptyRowOf(first).style.display, '');
  assert.equal(emptyTextOf(first), 'No matching rows');

  // Re-render (as a column sort click does) with the filter still active:
  // every row must stay mounted so clearing the filter can restore it.
  sortButton(first, 0).dispatch('click', { stopPropagation(): void {} });
  const sorted = h.latest()!;
  assert.equal(dataRows(sorted).length, 3, 'sort re-render keeps all data rows mounted');
  assert.equal(dataRows(sorted).every((row) => row.style.display === 'none'), true);
  assert.equal(emptyTextOf(sorted), 'No matching rows');
  const search2 = byClass(sorted, 'l1-table-search')[0]!;
  assert.equal(search2.value, 'zzz', 'filter value survives sort re-render');
  search2.value = '';
  search2.dispatch('input', {});
  assert.equal(dataRows(sorted).every((row) => row.style.display === ''), true, 'clearing filter restores every row');
  assert.equal(emptyRowOf(sorted).style.display, 'none');

  search2.value = 'beta';
  search2.dispatch('input', {});
  assert.deepEqual(dataRows(sorted).filter((row) => row.style.display !== 'none').map((row) => cellTexts(row)[0]), ['beta']);
  search2.value = '';
  search2.dispatch('input', {});
  assert.equal(dataRows(sorted).filter((row) => row.style.display !== 'none').length, 3);
});

test('#113 regression: table sort preserves the active filter and reorders only visible matches', () => {
  const h = createTableHarness();
  const rows = [['apple', '1'], ['apricot', '2'], ['banana', '3']];
  const first = h.render(tableComponent(rows, ['Name', 'N'], { id: 'filter-sort-regression' }));
  const search = byClass(first, 'l1-table-search')[0]!;
  search.value = 'ap';
  search.dispatch('input', {});
  const visible = (root: FakeNode) => dataRows(root)
    .filter((row) => row.style.display !== 'none')
    .map((row) => cellTexts(row)[0]);
  assert.deepEqual(visible(first), ['apple', 'apricot'], 'filter narrows rows before sorting');

  // First click sorts ascending: the filter must survive the full refresh, not
  // reset ts.filter to empty and re-expose banana.
  sortButton(first, 0).dispatch('click', { stopPropagation(): void {} });
  const asc = h.latest()!;
  assert.equal(byClass(asc, 'l1-table-search')[0]!.value, 'ap', 'filter input value survives sort');
  assert.deepEqual(visible(asc), ['apple', 'apricot']);

  // Same-column click toggles to descending; active filtering still applies.
  sortButton(asc, 0).dispatch('click', { stopPropagation(): void {} });
  const desc = h.latest()!;
  assert.equal(byClass(desc, 'l1-table-search')[0]!.value, 'ap');
  assert.deepEqual(visible(desc), ['apricot', 'apple']);
  assert.equal(dataRows(desc).length, 3, 'hidden rows stay mounted for a later filter clear');
});

test('empty rows and padded empty cells fail open with a dynamic empty placeholder', () => {
  const h = createTableHarness();
  const wrap = h.render(tableComponent([], ['Name', 'Value'], { id: 'empty-table' }));
  assert.equal(dataRows(wrap).length, 0);
  assert.equal(emptyRowOf(wrap).style.display, '');
  assert.equal(emptyTextOf(wrap), 'No rows');
  const search = byClass(wrap, 'l1-table-search')[0]!;
  search.value = 'x';
  search.dispatch('input', {});
  assert.equal(emptyTextOf(wrap), 'No matching rows');
  search.value = '';
  search.dispatch('input', {});
  assert.equal(emptyTextOf(wrap), 'No rows');

  const padded = h.render(tableComponent([[], ['ok']], ['A', 'B', 'C'], { id: 'padded-table' }));
  assert.deepEqual(dataRows(padded).map(cellTexts), [['', '', ''], ['ok', '', '']]);
  assert.equal(padded.dataset.tableStatus, undefined);
  const normalized = h.api.normalizeTable({ table: { columns: ['A', 'B'], rows: [[], ['x']] } });
  assert.equal(normalized.ok, true);
  assert.deepEqual(plain(normalized.rows), [['', ''], ['x', '']]);
});

test('table cell keyboard edges swallow Enter/Escape and leave IME composition untouched', () => {
  const h = createTableHarness();
  const wrap = h.render(tableComponent([['alpha', '1']], ['Name', 'N'], { id: 'keyboard-table' }));
  const td = dataRows(wrap)[0]!.childNodes.filter((node) => node.tagName === 'td')[0]!;
  td.dispatch('focus', {});
  assert.equal(td.dataset.editState, 'editing');

  td.textContent = 'changed';
  const escape = makeKeyEvent('Escape');
  td.dispatch('keydown', escape);
  assert.equal(escape.prevented, true);
  assert.equal(escape.stopped, true, 'Escape must not also hit global spatial shortcuts');
  assert.equal(td.textContent, 'alpha', 'Escape restores the pre-edit value');
  assert.equal(td.dataset.editState, undefined);
  assert.equal(td.blurCount, 1);

  td.dispatch('focus', {});
  td.dispatch('compositionstart', {});
  const composingEnter = makeKeyEvent('Enter');
  td.dispatch('keydown', composingEnter);
  assert.equal(composingEnter.prevented, false, 'Enter mid-composition must not commit/blur');
  assert.equal(composingEnter.stopped, false);
  assert.equal(td.blurCount, 1);
  td.dispatch('compositionend', {});

  const composingFlag = makeKeyEvent('Enter', { isComposing: true });
  td.dispatch('keydown', composingFlag);
  assert.equal(composingFlag.prevented, false);
  assert.equal(td.blurCount, 1);

  const enter = makeKeyEvent('Enter');
  td.dispatch('keydown', enter);
  assert.equal(enter.prevented, true);
  assert.equal(enter.stopped, true);
  assert.equal(td.blurCount, 2, 'plain Enter commits via blur');
});

function makeKeyEvent(key: string, overrides: Record<string, any> = {}): Record<string, any> {
  const event: Record<string, any> = {
    key, shiftKey: false, isComposing: false, cancelable: true, prevented: false, stopped: false,
    ...overrides,
  };
  event.preventDefault = () => { event.prevented = true; };
  event.stopPropagation = () => { event.stopped = true; };
  return event;
}

// ---------------------------------------------------------------------------
// Chart: malformed/NaN/Infinity data and hover tooltip teardown.
// ---------------------------------------------------------------------------

const scrubStart = hostJs.indexOf('// <l1-chart-scrub-pure>');
const scrubEnd = hostJs.indexOf('// </l1-chart-scrub-pure>', scrubStart);
assert.ok(scrubStart >= 0 && scrubEnd > scrubStart, 'missing l1-chart-scrub-pure block');
const chartScrubPure = hostJs.slice(scrubStart, scrubEnd);
const chartStateStart = hostJs.indexOf('  // Exactly one chart scrub gesture');
const chartStateEnd = hostJs.indexOf('  function renderChart(', chartStateStart);
assert.ok(chartStateStart >= 0 && chartStateEnd > chartStateStart, 'missing chart scrub cancel state');
const chartScrubState = hostJs.slice(chartStateStart, chartStateEnd);

class FakeWindow {
  listeners = new Map<string, Set<(...args: any[]) => void>>();
  addEventListener(type: string, listener: (...args: any[]) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: (...args: any[]) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatch(type: string, event: Record<string, any> = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
  count(): number {
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }
}

interface ChartHarness {
  window: FakeWindow;
  frames: FrameScheduler;
  sent: Array<{ id: string; action: string; payload: Record<string, any> }>;
  renderChart(component: Record<string, any>): FakeNode;
  normalizeChart(component: Record<string, any>): any;
  formatChartValue(value: unknown): string;
  activeCancel(): unknown;
}

function createChartHarness(): ChartHarness {
  const window = new FakeWindow();
  const frames = new FrameScheduler();
  const sent: Array<{ id: string; action: string; payload: Record<string, any> }> = [];
  const context = vm.createContext({
    window,
    document: {
      createElement: (tag: string): FakeNode => new FakeNode(tag),
      createElementNS: (_ns: string, tag: string): FakeNode => new FakeNode(tag),
    },
    sendUiEvent: (id: string, action: string, payload: Record<string, any> = {}): void => {
      sent.push({ id, action, payload });
    },
    tsMs: (): number => 1000,
    requestAnimationFrame: frames.request,
    cancelAnimationFrame: frames.cancel,
  });
  vm.runInContext([
    chartScrubPure,
    chartScrubState,
    functionSource('isPlainObject'),
    functionSource('clamp'),
    functionSource('el'),
    functionSource('svgNode'),
    functionSource('normalizeChart'),
    functionSource('formatChartValue'),
    functionSource('renderChart'),
  ].join('\n'), context);
  return {
    window,
    frames,
    sent,
    renderChart: vm.runInContext('renderChart', context) as (component: Record<string, any>) => FakeNode,
    normalizeChart: vm.runInContext('normalizeChart', context) as (component: Record<string, any>) => any,
    formatChartValue: vm.runInContext('formatChartValue', context) as (value: unknown) => string,
    activeCancel: () => vm.runInContext('activeChartScrubCancel', context),
  };
}

const X_AT = [46, 190, 334, 478, 622];

function chartComponent(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    id: 'a11y-chart',
    content: '',
    chart: {
      chartType: 'line',
      series: [{ label: 'Active readers', values: [10, 20, 30, 40, 50] }],
      xLabel: 'month',
      yLabel: 'readers',
      xCategories: ['Jan', 'Feb', 'Mar', 'Apr', 'May'],
    },
    ...overrides,
  };
}

function makePointerEvent(init: Record<string, any> = {}): Record<string, any> {
  const event: Record<string, any> = {
    button: 0, pointerId: 1, clientX: 0, clientY: 100, shiftKey: false, cancelable: true, prevented: false, stopped: false,
    ...init,
  };
  event.preventDefault = () => { event.prevented = true; };
  event.stopPropagation = () => { event.stopped = true; };
  return event;
}

function oneClass(root: FakeNode, token: string): FakeNode {
  const found = byClass(root, token);
  assert.equal(found.length, 1, 'expected exactly one .' + token + ' node, got ' + found.length);
  return found[0]!;
}

test('chart normalization skips malformed/null series and keeps NaN/Infinity out of SVG attributes', () => {
  const h = createChartHarness();
  const normalized = h.normalizeChart({
    chart: {
      chartType: 'line',
      series: [
        null,
        { label: 'Bad values', values: [NaN, Infinity, '5', 'oops', null] },
        { label: 'Long', values: [1, 2, 3, 4, 5, 6, 7] },
      ],
      xCategories: ['A', 'B', 'C', 'D', 'E'],
    },
  });
  assert.equal(normalized.series.length, 2);
  assert.deepEqual(plain(normalized.series[0].values), [0, 0, 5, 0, 0]);
  assert.deepEqual(plain(normalized.series[1].values), [1, 2, 3, 4, 5], 'long series is trimmed to the primary x-axis');
  assert.equal(h.formatChartValue(NaN), '—');
  assert.equal(h.formatChartValue(Infinity), '—');
  assert.equal(h.formatChartValue(42), '42');

  const wrap = h.renderChart({
    id: 'chart-bad', content: '',
    chart: { chartType: 'line', series: [null, { values: [NaN, Infinity, '5', 'oops'] }], xCategories: ['A'] },
  });
  assert.ok(wrap.className.includes('l1-chart l1-surface l1-interactive'));
  assert.equal(byClass(wrap, 'l1-error').length, 0);
  for (const node of nodesWhere(wrap, () => true)) {
    for (const [name, value] of Object.entries(node.attrs)) {
      assert.doesNotMatch(value, /NaN|Infinity/, 'malformed chart value leaked into ' + name);
    }
    assert.doesNotMatch(node.textContent, /NaN|Infinity/);
  }

  const empty = h.renderChart({ id: 'chart-empty', content: '', chart: { chartType: 'bar', series: [null, { values: [] }] } });
  assert.equal(empty.className, 'l1-chart l1-surface l1-interactive');
  assert.equal(byClass(empty, 'l1-error')[0]!.textContent, 'chart payload contains no series values');
  assert.equal(byTag(empty, 'svg').length, 0);
});

test('chart dispose removes plot listeners, clears hover tooltip/crosshair state, pending frame and is idempotent', () => {
  const h = createChartHarness();
  const wrap = h.renderChart(chartComponent());
  const plotHit = oneClass(wrap, 'l1-chart-hit');
  const tooltip = oneClass(wrap, 'l1-chart-tooltip');
  const crosshair = oneClass(wrap, 'l1-chart-crosshair');
  assert.equal(plotHit.listenerCount(), 5, 'plot has pointerdown/move/leave/lostpointercapture/click');

  plotHit.dispatch('pointermove', makePointerEvent({ clientX: X_AT[2] }));
  assert.equal(tooltip.attrs.visibility, 'visible');
  assert.equal(tooltip.textContent, 'Mar: 30');
  assert.equal(crosshair.attrs.visibility, 'visible');
  assert.equal(h.frames.count(), 1, 'hover scrub is frame-coalesced');
  assert.equal(h.sent.some((event) => event.action === 'chart_inspect'), true);

  // Capture a stale listener reference to prove the disposed guards reject it.
  const staleMove = plotHit.listeners.get('pointermove')![0]!;
  h.sent.length = 0;
  const dispose = wrap.__l1Dispose;
  assert.equal(typeof dispose, 'function');
  if (!dispose) throw new Error('chart wrap must expose __l1Dispose');
  dispose();
  dispose();
  assert.equal(wrap.__l1Dispose, null);
  assert.equal(plotHit.listenerCount(), 0, 'all plot listeners are detached on dispose');
  assert.equal(h.window.count(), 0);
  assert.equal(h.frames.count(), 0, 'pending hover coalescer frame is canceled');
  assert.equal(tooltip.attrs.visibility, 'hidden');
  assert.equal(tooltip.textContent, '', 'stale tooltip text is cleared');
  assert.equal(crosshair.attrs.visibility, 'hidden');
  assert.equal(h.activeCancel(), null);

  staleMove(makePointerEvent({ clientX: X_AT[4] }));
  plotHit.dispatch('pointermove', makePointerEvent({ clientX: X_AT[4] }));
  plotHit.dispatch('click', makePointerEvent({ clientX: X_AT[4] }));
  assert.equal(tooltip.attrs.visibility, 'hidden');
  assert.equal(tooltip.textContent, '');
  assert.equal(crosshair.attrs.visibility, 'hidden');
  assert.equal(h.sent.length, 0, 'a disposed chart never sends chart_inspect/chart_scrub/chart_click');
  assert.equal(h.frames.count(), 0);
});

test('chart pointerleave clears stale hover tooltip content and disposes without adding focus or chrome', () => {
  const h = createChartHarness();
  const wrap = h.renderChart(chartComponent());
  const plotHit = oneClass(wrap, 'l1-chart-hit');
  const tooltip = oneClass(wrap, 'l1-chart-tooltip');
  plotHit.dispatch('pointermove', makePointerEvent({ clientX: X_AT[1] }));
  assert.equal(tooltip.textContent, 'Feb: 20');
  plotHit.dispatch('pointerleave', {});
  assert.equal(tooltip.attrs.visibility, 'hidden');
  assert.equal(tooltip.textContent, '', 'pointerleave clears the stale hover text');
  assert.equal(h.frames.count(), 1, 'the already-queued hover scrub frame remains valid until flushed');
  h.frames.flush();
  assert.equal(h.sent.filter((event) => event.action === 'chart_scrub').length, 1);

  const renderSource = functionSource('renderChart');
  assert.doesNotMatch(renderSource, /\.focus\s*\(/);
  assert.doesNotMatch(renderSource, /innerHTML/);
  assert.ok(renderSource.includes('detachPlotListeners()'));
  assert.ok(renderSource.includes('chartDisposed'));
  assert.ok(renderSource.includes('tooltip.textContent = \'\''));
  assert.ok(functionSource('renderTable').includes("th.setAttribute('aria-sort'"));
  assert.ok(hostCss.includes('button:focus-visible,'));
  assert.ok(hostCss.includes('outline: 1.5px solid rgba(var(--l1-accent-rgb), .82);'));

  for (const selector of ['.l1-chart', '.l1-table-wrap', '.l1-table']) {
    const start = hostCss.indexOf('\n' + selector + ' {');
    assert.ok(start >= 0, 'missing CSS block: ' + selector);
    const open = hostCss.indexOf('{', start);
    let depth = 0;
    let block = '';
    for (let i = open; i < hostCss.length; i += 1) {
      if (hostCss[i] === '{') depth += 1;
      else if (hostCss[i] === '}') { depth -= 1; if (depth === 0) { block = hostCss.slice(open + 1, i); break; } }
    }
    assert.doesNotMatch(block, /background(?:-color|-image)?\s*:/i, selector + ' must stay frameless');
    assert.doesNotMatch(block, /(?:^|\n)\s*border(?:-(?:top|right|bottom|left|width|color|style|radius))?\s*:/i, selector + ' must not add a card border');
    assert.doesNotMatch(block, /box-shadow\s*:/i, selector + ' must not add card chrome');
  }
  assert.doesNotThrow(() => new vm.Script(hostJs, { filename: 'host.js' }));
});
