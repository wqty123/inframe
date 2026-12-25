/** Pure Live Surface state application helpers (issue #91 closure).
 * The L1 host page reports final slider params / node positions and the dissolve
 * toggle through UiEvent; these helpers turn a page event into an immutable updated
 * PaintUpsertOp so the runtime overlay manager and Spatial LayerFS persist exactly the
 * same state that must survive remount/rewind.
 *
 * Issue #144 proposal 22 adds three optional, backwards-compatible capabilities:
 *  - a bounded safe math dependency DAG (parsed, never dynamically executed),
 *  - bidirectional slider <-> node-axis links,
 *  - an incremental state delta (nextOp + a minimal changed-slices patch).
 * None of them are enabled unless a liveSurface spec carries dependencies / links or
 * the caller opts into allowDynamicNodes. */

import type { PaintUpsertOp, UiEvent } from './types.js';

/** A dependency DAG over Live Surface parameters. Each key is a derived parameter
 * name and each value a safe arithmetic expression. Only numeric literals, parameter
 * references, parentheses, unary +/-, binary + - * /, and min/max/clamp calls are
 * accepted. Expressions are parsed by a recursive-descent parser: no dynamic code
 * execution is ever used. */
export type LiveSurfaceDependencyMap = Readonly<Record<string, string>>;

/** A bidirectional link between one slider value and one normalized (0..1) node
 * axis. The declared slider range maps linearly onto the axis: min -> 0, max -> 1
 * (or the reverse when invert is true). Slider value changes move the linked node
 * axis; a node drag writes the coordinate back into the linked slider. */
export interface LiveSurfaceNodeLink {
  readonly sliderId: string;
  readonly nodeId: string;
  /** Node axis controlled by the slider; defaults to 'x'. */
  readonly axis?: 'x' | 'y';
  /** Reverse the min..max -> 0..1 mapping (e.g. for a y axis growing downwards). */
  readonly invert?: boolean;
}

export type LiveSurfaceSpec = NonNullable<PaintUpsertOp['liveSurface']> & {
  readonly dissolved?: boolean;
  /** Optional derived-parameter DAG (issue #144 proposal 22). */
  readonly dependencies?: LiveSurfaceDependencyMap;
  /** Optional bidirectional slider <-> node-axis links. */
  readonly links?: readonly LiveSurfaceNodeLink[];
  /** Optional per-spec opt-in for accepting node ids absent from nodes. */
  readonly allowDynamicNodes?: boolean;
};
export interface LiveSurfaceNodeState { readonly id: string; readonly x: number; readonly y: number }

export type LiveSurfaceEventUpdate =
  | { readonly id: string; readonly type: 'state'; readonly params?: Readonly<Record<string, number>>; readonly nodes?: readonly LiveSurfaceNodeState[] }
  | { readonly id: string; readonly type: 'dissolved'; readonly dissolved: boolean };

/** Optional switches for applyLiveSurfaceState. Defaults preserve the issue #91
 * behaviour exactly (unknown node ids are ignored, no dependency graph is run). */
export interface LiveSurfaceApplyOptions {
  /** Append node ids absent from liveSurface.nodes instead of ignoring them. */
  readonly allowDynamicNodes?: boolean;
  /** Per-apply dependency AST evaluation cap (default 1024, hard cap 8192). */
  readonly maxDependencySteps?: number;
}

/** Returned by resolveLiveSurfaceDependencies: either the resolved derived values
 * (with every dependency target present) or a human-readable rejection reason. */
export interface LiveSurfaceDependencyResolution {
  readonly ok: boolean;
  readonly values: Readonly<Record<string, number>>;
  readonly error?: string;
  readonly steps: number;
}

export interface LiveSurfaceDependencyOptions {
  /** Maximum dependency AST nodes evaluated for this call. */
  readonly maxSteps?: number;
  /** Optional normaliser (for example slider range clamping) applied to a resolved
   * dependency before dependents read it. */
  readonly normalize?: (name: string, value: number) => number;
}

/** Changed slider values only, keyed by the effective slider key (id ?? label ?? p). */
export interface LiveSurfaceSliderValue { readonly id: string; readonly value: number }

/** Minimal incremental state patch (issue #144 proposal 22). It contains only the
 * changed slider values, changed/added nodes and changed semantics.parameters, so a
 * Spatial LayerFS history delta never needs a copy of the full PaintUpsertOp. */
export interface LiveSurfaceStatePatch {
  readonly id: string;
  readonly sliders?: readonly LiveSurfaceSliderValue[];
  readonly nodes?: readonly LiveSurfaceNodeState[];
  readonly parameters?: Readonly<Record<string, number | string | boolean>>;
  /** Synthesized semantics role when the previous op had no semantics object. */
  readonly role?: NonNullable<PaintUpsertOp['semantics']>['role'];
}

export interface LiveSurfaceStateDelta {
  readonly nextOp: PaintUpsertOp;
  /** Undefined when nextOp === op (nothing changed). */
  readonly patch?: LiveSurfaceStatePatch;
}

type AnyRecord = Record<string, unknown>;
type LiveSurfaceSlider = NonNullable<NonNullable<PaintUpsertOp['liveSurface']>['sliders']>[number];
type LiveSurfaceNode = NonNullable<NonNullable<PaintUpsertOp['liveSurface']>['nodes']>[number];

const DEFAULT_DEPENDENCY_STEPS = 1024;
const MAX_DEPENDENCY_STEPS = 8192;
const MAX_DEPENDENCY_EXPRESSION_LENGTH = 512;
const MAX_DEPENDENCY_AST_NODES = 256;
const MAX_DEPENDENCIES = 128;
const MAX_DEPENDENCY_NESTING = 64;

function record(value: unknown): AnyRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as AnyRecord : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function liveSliderKey(slider: { readonly id?: string; readonly label?: string }): string {
  return String(slider.id ?? slider.label ?? 'p');
}

function liveSurfaceSpec(op: PaintUpsertOp): LiveSurfaceSpec | undefined {
  return record(op.liveSurface) ? op.liveSurface as LiveSurfaceSpec : undefined;
}

type DependencyAst =
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'ref'; readonly name: string }
  | { readonly kind: 'unary'; readonly op: '+' | '-'; readonly arg: DependencyAst }
  | { readonly kind: 'binary'; readonly op: '+' | '-' | '*' | '/'; readonly left: DependencyAst; readonly right: DependencyAst }
  | { readonly kind: 'call'; readonly name: 'min' | 'max' | 'clamp'; readonly args: readonly DependencyAst[] };

interface DependencyToken { readonly kind: 'number' | 'ident' | 'op' | 'end'; readonly text: string; readonly value?: number }

function tokenizeDependency(expression: string): DependencyToken[] {
  const tokens: DependencyToken[] = [];
  let i = 0;
  while (i < expression.length) {
    const ch = expression[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') { i += 1; continue; }
    const isDigit = ch >= '0' && ch <= '9';
    const next = expression[i + 1];
    if (isDigit || (ch === '.' && next !== undefined && next >= '0' && next <= '9')) {
      const match = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(expression.slice(i));
      if (!match) throw new Error('invalid number at offset ' + i);
      const value = Number(match[0]);
      if (!Number.isFinite(value)) throw new Error('non-finite numeric literal');
      tokens.push({ kind: 'number', text: match[0], value });
      i += match[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(expression.slice(i));
      if (!match) throw new Error('invalid identifier at offset ' + i);
      tokens.push({ kind: 'ident', text: match[0] });
      i += match[0].length;
      continue;
    }
    if ('+-*/(),.'.includes(ch)) { tokens.push({ kind: 'op', text: ch }); i += 1; continue; }
    throw new Error('unsupported character ' + JSON.stringify(ch) + ' at offset ' + i);
  }
  tokens.push({ kind: 'end', text: '' });
  return tokens;
}

function parseDependency(expression: string): DependencyAst {
  if (typeof expression !== 'string' || expression.length === 0 || expression.length > MAX_DEPENDENCY_EXPRESSION_LENGTH) {
    throw new Error('dependency expression must be a string of 1..' + MAX_DEPENDENCY_EXPRESSION_LENGTH + ' characters');
  }
  const tokens = tokenizeDependency(expression);
  let position = 0;
  let astNodes = 0;
  let nesting = 0;
  const peek = (): DependencyToken => tokens[position]!;
  const take = (): DependencyToken => tokens[position++]!;
  const isOp = (text: string): boolean => peek().kind === 'op' && peek().text === text;
  const enter = (): void => {
    nesting += 1;
    if (nesting > MAX_DEPENDENCY_NESTING) throw new Error('dependency expression nesting is too deep');
  };
  const leave = (): void => { nesting -= 1; };
  const count = (): void => {
    astNodes += 1;
    if (astNodes > MAX_DEPENDENCY_AST_NODES) throw new Error('dependency expression is too complex');
  };
  const expectOp = (text: string): void => {
    const token = take();
    if (token.kind !== 'op' || token.text !== text) throw new Error('expected "' + text + '"');
  };
  function parseExpr(): DependencyAst {
    let left = parseTerm();
    while (isOp('+') || isOp('-')) {
      const op = take().text as '+' | '-';
      const right = parseTerm();
      count();
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }
  function parseTerm(): DependencyAst {
    let left = parseUnary();
    while (isOp('*') || isOp('/')) {
      const op = take().text as '*' | '/';
      const right = parseUnary();
      count();
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }
  function parseUnary(): DependencyAst {
    if (isOp('+') || isOp('-')) {
      const op = take().text as '+' | '-';
      const arg = parseUnary();
      count();
      return { kind: 'unary', op, arg };
    }
    return parsePrimary();
  }
  function parsePrimary(): DependencyAst {
    const token = take();
    if (token.kind === 'number') {
      count();
      return { kind: 'number', value: token.value! };
    }
    if (token.kind === 'op' && token.text === '(') {
      enter();
      const inner = parseExpr();
      expectOp(')');
      leave();
      return inner;
    }
    if (token.kind === 'ident') {
      if (isOp('.')) {
        take();
        const name = take();
        if (name.kind !== 'ident') throw new Error('expected a parameter name after "."');
        count();
        return { kind: 'ref', name: name.text };
      }
      if (isOp('(')) {
        if (token.text !== 'min' && token.text !== 'max' && token.text !== 'clamp') {
          throw new Error('unsupported function "' + token.text + '" (allowed: min, max, clamp)');
        }
        take();
        const args: DependencyAst[] = [];
        enter();
        if (!isOp(')')) {
          args.push(parseExpr());
          while (isOp(',')) {
            take();
            args.push(parseExpr());
          }
        }
        expectOp(')');
        leave();
        if (token.text === 'clamp') {
          if (args.length !== 3) throw new Error('clamp expects exactly 3 arguments');
        } else if (args.length < 1) {
          throw new Error(token.text + ' expects at least 1 argument');
        }
        count();
        return { kind: 'call', name: token.text as 'min' | 'max' | 'clamp', args };
      }
      count();
      return { kind: 'ref', name: token.text };
    }
    throw new Error('unexpected token ' + JSON.stringify(token.text));
  }
  const ast = parseExpr();
  if (peek().kind !== 'end') throw new Error('unexpected trailing input in dependency expression');
  return ast;
}

/** Resolve a safe arithmetic dependency DAG. Pure and total: invalid syntax,
 * unsupported functions, unknown parameters, division by zero, non-finite
 * intermediates, cycles and the step cap are all reported as ok:false instead of
 * throwing. Evaluation is memoised, and every dependency target is resolved so a
 * cycle among otherwise-unused declarations is still rejected. */
export function resolveLiveSurfaceDependencies(
  inputs: Readonly<Record<string, number>>,
  dependencies: LiveSurfaceDependencyMap,
  options: number | LiveSurfaceDependencyOptions = {},
): LiveSurfaceDependencyResolution {
  const settings: LiveSurfaceDependencyOptions = typeof options === 'number' ? { maxSteps: options } : options;
  const requested = settings.maxSteps;
  const limit = requested !== undefined && Number.isInteger(requested) && requested > 0
    ? Math.min(requested, MAX_DEPENDENCY_STEPS)
    : DEFAULT_DEPENDENCY_STEPS;
  let steps = 0;
  try {
    const entries = Object.entries(dependencies);
    if (entries.length > MAX_DEPENDENCIES) throw new Error('at most ' + MAX_DEPENDENCIES + ' dependencies are allowed');
    const asts = new Map<string, DependencyAst>();
    for (const [name, expression] of entries) asts.set(name, parseDependency(expression as string));
    const memo = new Map<string, number>();
    const visiting = new Set<string>();
    const checked = (value: number): number => {
      if (!Number.isFinite(value)) throw new Error('non-finite arithmetic result');
      return value;
    };
    function resolve(name: string): number {
      const cached = memo.get(name);
      if (cached !== undefined) return cached;
      const ast = asts.get(name);
      if (ast === undefined) {
        const input = inputs[name];
        if (typeof input === 'number' && Number.isFinite(input)) return input;
        throw new Error('unknown parameter ' + JSON.stringify(name));
      }
      if (visiting.has(name)) throw new Error('dependency cycle at ' + JSON.stringify(name));
      visiting.add(name);
      try {
        const value = evaluate(ast);
        const normalized = settings.normalize ? checked(settings.normalize(name, value)) : value;
        memo.set(name, normalized);
        return normalized;
      } finally {
        visiting.delete(name);
      }
    }
    function evaluate(ast: DependencyAst): number {
      steps += 1;
      if (steps > limit) throw new Error('dependency step limit ' + limit + ' exceeded');
      switch (ast.kind) {
        case 'number': return ast.value;
        case 'ref': return resolve(ast.name);
        case 'unary': return ast.op === '-' ? -evaluate(ast.arg) : evaluate(ast.arg);
        case 'binary': {
          const left = evaluate(ast.left);
          const right = evaluate(ast.right);
          if (ast.op === '+') return checked(left + right);
          if (ast.op === '-') return checked(left - right);
          if (ast.op === '*') return checked(left * right);
          if (right === 0) throw new Error('division by zero');
          return checked(left / right);
        }
        case 'call': {
          const args = ast.args.map((arg) => evaluate(arg));
          if (ast.name === 'min') return checked(Math.min(...args));
          if (ast.name === 'max') return checked(Math.max(...args));
          const value = args[0]!;
          const low = args[1]!;
          const high = args[2]!;
          return checked(Math.min(Math.max(value, low), high));
        }
        default: throw new Error('unsupported dependency expression');
      }
    }
    for (const [name] of entries) resolve(name);
    return { ok: true, values: Object.fromEntries(memo), steps };
  } catch (error) {
    return { ok: false, values: {}, error: error instanceof Error ? error.message : String(error), steps };
  }
}

function readLiveSurfaceDependencies(value: unknown): { readonly dependencies?: LiveSurfaceDependencyMap; readonly error?: string } {
  if (value === undefined) return {};
  const raw = record(value);
  if (!raw) return { error: 'dependencies must be an object' };
  const dependencies: Record<string, string> = {};
  for (const [name, expression] of Object.entries(raw)) {
    if (typeof expression !== 'string') return { error: 'dependency ' + JSON.stringify(name) + ' must be a string expression' };
    dependencies[name] = expression;
  }
  return { dependencies };
}

function readLiveSurfaceLinks(value: unknown): readonly LiveSurfaceNodeLink[] {
  if (!Array.isArray(value)) return [];
  const links: LiveSurfaceNodeLink[] = [];
  for (const raw of value) {
    const item = record(raw);
    if (!item) continue;
    const sliderId = typeof item.sliderId === 'string' ? item.sliderId : undefined;
    const nodeId = typeof item.nodeId === 'string' ? item.nodeId : undefined;
    if (!sliderId || !nodeId) continue;
    links.push({
      sliderId,
      nodeId,
      axis: item.axis === 'y' ? 'y' : 'x',
      ...(item.invert === true ? { invert: true } : {}),
    });
  }
  return links;
}

function sliderRange(slider: { readonly min?: number; readonly max?: number }): readonly [number, number] {
  return [finite(slider.min) ?? 0, finite(slider.max) ?? 1];
}

function sliderToNodeCoordinate(slider: { readonly min?: number; readonly max?: number }, value: number, invert: boolean): number {
  const [min, max] = sliderRange(slider);
  const coordinate = max === min ? 0 : clamp01((value - min) / (max - min));
  return invert ? 1 - coordinate : coordinate;
}

function nodeCoordinateToSlider(slider: { readonly min?: number; readonly max?: number }, coordinate: number, invert: boolean): number {
  const [min, max] = sliderRange(slider);
  const normalized = invert ? 1 - clamp01(coordinate) : clamp01(coordinate);
  let value = min + normalized * (max - min);
  if (slider.min !== undefined) value = Math.max(slider.min, value);
  if (slider.max !== undefined) value = Math.min(slider.max, value);
  return value;
}

function clampDependencyToSliders(name: string, value: number, sliders: readonly LiveSurfaceSlider[] | undefined): number {
  let result = value;
  for (const slider of sliders ?? []) {
    if (liveSliderKey(slider) !== name) continue;
    if (slider.min !== undefined) result = Math.max(slider.min, result);
    if (slider.max !== undefined) result = Math.min(slider.max, result);
  }
  return result;
}

/** Parse a host liveSurface.state / liveSurface.dissolved UiEvent. Native wire
 * events carry the host payload under data (action mirrors the event name); direct
 * callers/tests may also use top-level event/id/params/nodes/dissolved. */
export function parseLiveSurfaceEvent(event: UiEvent): LiveSurfaceEventUpdate | undefined {
  if (!event || typeof event !== 'object') return undefined;
  const envelope = event as unknown as AnyRecord;
  const data = record(event.data);
  const name = String(event.action || event.event || data?.event || '').trim();
  if (name !== 'liveSurface.state' && name !== 'liveSurface.dissolved') return undefined;
  const id = String(event.cardId || data?.id || event.id || '').trim();
  if (!id) return undefined;
  if (name === 'liveSurface.dissolved') {
    const value = data?.dissolved ?? envelope.dissolved;
    if (typeof value !== 'boolean') return undefined;
    return { id, type: 'dissolved', dissolved: value };
  }
  const rawParams = record(data?.params) ?? record(envelope.params);
  const params: Record<string, number> = {};
  for (const [key, value] of Object.entries(rawParams ?? {})) {
    const num = finite(value);
    if (num !== undefined) params[key] = num;
  }
  const rawNodes = Array.isArray(data?.nodes) ? data.nodes : Array.isArray(envelope.nodes) ? envelope.nodes : undefined;
  const nodes: LiveSurfaceNodeState[] = [];
  for (const raw of rawNodes ?? []) {
    const item = record(raw);
    if (!item || typeof item.id !== 'string' || !item.id) continue;
    const x = finite(item.x);
    const y = finite(item.y);
    if (x === undefined || y === undefined) continue;
    nodes.push({ id: item.id, x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) });
  }
  if (Object.keys(params).length === 0 && nodes.length === 0) return undefined;
  return {
    id,
    type: 'state',
    ...(Object.keys(params).length > 0 ? { params } : {}),
    ...(nodes.length > 0 ? { nodes } : {}),
  };
}

/** Apply a final slider/node state to a Live Surface op. Unknown param keys still
 * land in semantics.parameters for later inspection; slider values are clamped to
 * their declared range. Pure: returns a new op, original is untouched.
 *
 * With issue #144 proposal 22 enabled through the spec (dependencies / links) or
 * options (allowDynamicNodes, maxDependencySteps) it additionally:
 *  - resolves the safe dependency DAG (invalid graphs reject the whole update),
 *  - maps changed node axes back to linked sliders and changed slider values to
 *    linked node axes (a changed node wins over stale simultaneous slider params),
 *  - appends unknown node ids only when allowDynamicNodes is true. */
export function applyLiveSurfaceState(
  op: PaintUpsertOp,
  update: Extract<LiveSurfaceEventUpdate, { type: 'state' }>,
  options: LiveSurfaceApplyOptions = {},
): PaintUpsertOp {
  const spec = liveSurfaceSpec(op);
  if (!spec) return op;
  const dependencies = readLiveSurfaceDependencies((spec as AnyRecord).dependencies);
  if (dependencies.error) return op;
  const links = readLiveSurfaceLinks((spec as AnyRecord).links);
  const allowDynamicNodes = options.allowDynamicNodes ?? (spec.allowDynamicNodes === true);

  const params = update.params ?? {};
  const originalSliders = spec.sliders;
  const originalNodes = spec.nodes;
  const sliders = originalSliders?.map((slider) => ({ ...slider }));
  let nodes = originalNodes?.map((node) => ({ ...node }));
  const changedSliderKeys = new Set<string>();

  // 1. Explicit slider values (missing param values are not treated as changes).
  if (sliders) {
    for (let i = 0; i < sliders.length; i += 1) {
      const slider = sliders[i]!;
      const key = liveSliderKey(slider);
      if (!(key in params)) continue;
      let value = params[key]!;
      if (slider.min !== undefined) value = Math.max(slider.min, value);
      if (slider.max !== undefined) value = Math.min(slider.max, value);
      if (value === slider.value) continue;
      sliders[i] = { ...slider, value };
      changedSliderKeys.add(key);
    }
  }

  // 2. Explicit node positions. Unknown ids are ignored unless allowDynamicNodes.
  const nodeIndexById = new Map<string, number>();
  if (nodes) {
    for (let i = 0; i < nodes.length; i += 1) {
      const id = nodes[i]!.id;
      if (!nodeIndexById.has(id)) nodeIndexById.set(id, i);
    }
  }
  const changedNodeAxes = new Map<string, { x: boolean; y: boolean }>();
  for (const incoming of update.nodes ?? []) {
    if (!Number.isFinite(incoming.x) || !Number.isFinite(incoming.y)) continue;
    const existingIndex = nodeIndexById.get(incoming.id);
    if (existingIndex === undefined) {
      if (!allowDynamicNodes) continue;
      nodes = nodes ?? [];
      nodeIndexById.set(incoming.id, nodes.length);
      nodes.push({ id: incoming.id, x: clamp01(incoming.x), y: clamp01(incoming.y) });
      changedNodeAxes.set(incoming.id, { x: true, y: true });
      continue;
    }
    const current = nodes![existingIndex]!;
    if (current.x === incoming.x && current.y === incoming.y) continue;
    nodes![existingIndex] = { ...current, x: incoming.x, y: incoming.y };
    const flags = changedNodeAxes.get(incoming.id) ?? { x: false, y: false };
    flags.x = flags.x || current.x !== incoming.x;
    flags.y = flags.y || current.y !== incoming.y;
    changedNodeAxes.set(incoming.id, flags);
  }

  // 3. Node -> slider. A changed node axis wins over a simultaneous (stale) slider
  // param because the L1 host reports both params and nodes on every release.
  if (sliders) {
    for (const link of links) {
      const flags = changedNodeAxes.get(link.nodeId);
      const index = nodeIndexById.get(link.nodeId);
      if (!flags || index === undefined) continue;
      const axis = link.axis === 'y' ? 'y' : 'x';
      if (!flags[axis]) continue;
      const coordinate = clamp01(nodes![index]![axis]);
      for (let i = 0; i < sliders.length; i += 1) {
        const slider = sliders[i]!;
        if (liveSliderKey(slider) !== link.sliderId) continue;
        const value = nodeCoordinateToSlider(slider, coordinate, link.invert === true);
        if (value === slider.value) continue;
        sliders[i] = { ...slider, value };
        changedSliderKeys.add(link.sliderId);
      }
    }
  }

  // 4. Safe parameter dependency DAG. An invalid graph (cycle, unsupported syntax,
  // unknown identifier, division by zero, step cap) rejects the whole update.
  const dependencyMap = dependencies.dependencies;
  let dependencyValues: Readonly<Record<string, number>> | undefined;
  if (dependencyMap && Object.keys(dependencyMap).length > 0) {
    const inputs: Record<string, number> = {};
    for (const [key, value] of Object.entries(op.semantics?.parameters ?? {})) {
      if (typeof value === 'number' && Number.isFinite(value)) inputs[key] = value;
    }
    for (const [key, value] of Object.entries(params)) inputs[key] = value;
    for (const slider of sliders ?? []) inputs[liveSliderKey(slider)] = finite(slider.value) ?? finite(slider.min) ?? 0;
    const resolved = resolveLiveSurfaceDependencies(inputs, dependencyMap, {
      ...(options.maxDependencySteps !== undefined ? { maxSteps: options.maxDependencySteps } : {}),
      normalize: (name, value) => clampDependencyToSliders(name, value, sliders),
    });
    if (!resolved.ok) return op;
    dependencyValues = resolved.values;
  }
  if (dependencyValues) {
    for (const [key, value] of Object.entries(dependencyValues)) {
      if (!sliders) continue;
      for (let i = 0; i < sliders.length; i += 1) {
        const slider = sliders[i]!;
        if (liveSliderKey(slider) !== key || slider.value === value) continue;
        sliders[i] = { ...slider, value };
        changedSliderKeys.add(key);
      }
    }
  }

  // 5. Slider -> node. An explicitly changed node axis is never overwritten;
  // every other linked axis follows its (possibly dependency-derived) slider.
  if (links.length > 0 && nodes) {
    for (const link of links) {
      if (!changedSliderKeys.has(link.sliderId)) continue;
      const index = nodeIndexById.get(link.nodeId);
      if (index === undefined) continue;
      const axis = link.axis === 'y' ? 'y' : 'x';
      if (changedNodeAxes.get(link.nodeId)?.[axis]) continue;
      const slider = sliders?.find((candidate) => liveSliderKey(candidate) === link.sliderId);
      if (!slider) continue;
      const value = finite(slider.value);
      if (value === undefined) continue;
      const coordinate = sliderToNodeCoordinate(slider, value, link.invert === true);
      const current = nodes[index]!;
      if (current[axis] === coordinate) continue;
      nodes[index] = { ...current, [axis]: coordinate };
    }
  }

  // Persist the effective (clamped / linked / derived) params, never the raw input
  // number: semantics.parameters is the compact mirror consumers read on remount.
  const effectiveParams: Record<string, number> = { ...params };
  for (const slider of sliders ?? []) {
    const key = liveSliderKey(slider);
    if ((key in effectiveParams || changedSliderKeys.has(key)) && slider.value !== undefined) {
      effectiveParams[key] = slider.value;
    }
  }
  if (dependencyValues) {
    for (const [key, value] of Object.entries(dependencyValues)) effectiveParams[key] = value;
  }
  const paramKeys = Object.keys(effectiveParams);
  const nextParams: Record<string, number | string | boolean> = { ...(op.semantics?.parameters ?? {}) };
  let paramsChanged = false;
  for (const key of paramKeys) {
    if (nextParams[key] !== effectiveParams[key]) {
      nextParams[key] = effectiveParams[key]!;
      paramsChanged = true;
    }
  }

  const slidersChanged = originalSliders !== undefined && sliders !== undefined
    && sliders.some((slider, index) => slider.value !== originalSliders[index]?.value);
  let nodesChanged = false;
  if (nodes !== undefined) {
    if (originalNodes === undefined) {
      nodesChanged = nodes.length > 0;
    } else if (nodes.length !== originalNodes.length) {
      nodesChanged = true;
    } else {
      nodesChanged = nodes.some((node, index) => {
        const before = originalNodes[index]!;
        return node.id !== before.id || node.x !== before.x || node.y !== before.y;
      });
    }
  }
  if (!slidersChanged && !nodesChanged && !paramsChanged) return op;
  const nextSpec: LiveSurfaceSpec = {
    ...spec,
    ...(slidersChanged && sliders !== undefined ? { sliders } : {}),
    ...(nodesChanged && nodes !== undefined ? { nodes } : {}),
  };
  return {
    ...op,
    liveSurface: nextSpec as NonNullable<PaintUpsertOp['liveSurface']>,
    ...(paramsChanged ? { semantics: { ...(op.semantics ?? { role: 'live_surface' }), parameters: nextParams } } : {}),
  };
}

function createLiveSurfaceStatePatch(before: PaintUpsertOp, after: PaintUpsertOp): LiveSurfaceStatePatch | undefined {
  if (before === after) return undefined;
  const beforeSpec = liveSurfaceSpec(before);
  const afterSpec = liveSurfaceSpec(after);
  if (!beforeSpec || !afterSpec) return undefined;
  const sliders: LiveSurfaceSliderValue[] = [];
  const beforeSliders = beforeSpec.sliders ?? [];
  for (const slider of afterSpec.sliders ?? []) {
    const key = liveSliderKey(slider);
    const previous = beforeSliders.find((candidate) => liveSliderKey(candidate) === key);
    if (previous && previous.value === slider.value) continue;
    if (slider.value !== undefined) sliders.push({ id: key, value: slider.value });
  }
  const nodes: LiveSurfaceNodeState[] = [];
  const beforeNodeById = new Map((beforeSpec.nodes ?? []).map((node) => [node.id, node]));
  for (const node of afterSpec.nodes ?? []) {
    const previous = beforeNodeById.get(node.id);
    if (!previous || previous.x !== node.x || previous.y !== node.y) nodes.push({ id: node.id, x: node.x, y: node.y });
  }
  const parameters: Record<string, number | string | boolean> = {};
  const beforeParams = before.semantics?.parameters ?? {};
  for (const [key, value] of Object.entries(after.semantics?.parameters ?? {})) {
    if (beforeParams[key] !== value) parameters[key] = value;
  }
  const role = before.semantics === undefined && after.semantics !== undefined ? after.semantics.role : undefined;
  return {
    id: after.id,
    ...(sliders.length > 0 ? { sliders } : {}),
    ...(nodes.length > 0 ? { nodes } : {}),
    ...(Object.keys(parameters).length > 0 ? { parameters } : {}),
    ...(role !== undefined ? { role } : {}),
  };
}

/** Incremental state API for Spatial LayerFS history (issue #144 proposal 22):
 * returns the same nextOp as applyLiveSurfaceState plus a minimal patch containing
 * only changed slider values, changed/added nodes and changed semantics.parameters.
 * On a no-op the nextOp is the same object and patch is undefined. */
export function applyLiveSurfaceStateDelta(
  op: PaintUpsertOp,
  update: Extract<LiveSurfaceEventUpdate, { type: 'state' }>,
  options: LiveSurfaceApplyOptions = {},
): LiveSurfaceStateDelta {
  const nextOp = applyLiveSurfaceState(op, update, options);
  if (nextOp === op) return { nextOp };
  const patch = createLiveSurfaceStatePatch(op, nextOp);
  return patch ? { nextOp, patch } : { nextOp };
}

/** Re-apply a LiveSurfaceStatePatch to a previous op. Inverse of the patch emitted
 * by applyLiveSurfaceStateDelta for state updates (the result deep-equals nextOp). */
export function applyLiveSurfaceStatePatch(op: PaintUpsertOp, patch: LiveSurfaceStatePatch): PaintUpsertOp {
  if (!patch || patch.id !== op.id) return op;
  const spec = liveSurfaceSpec(op);
  if (!spec) return op;
  let changed = false;
  let sliders = spec.sliders;
  if (patch.sliders !== undefined && patch.sliders.length > 0) {
    const byKey = new Map<string, number>();
    for (const item of patch.sliders) byKey.set(item.id, item.value);
    sliders = spec.sliders?.map((slider) => {
      const key = liveSliderKey(slider);
      if (!byKey.has(key)) return slider;
      const value = byKey.get(key)!;
      if (slider.value === value) return slider;
      changed = true;
      return { ...slider, value };
    });
  }
  let nodes = spec.nodes;
  if (patch.nodes !== undefined && patch.nodes.length > 0) {
    const nextNodes = spec.nodes ? spec.nodes.map((node) => ({ ...node })) : [];
    for (const item of patch.nodes) {
      const index = nextNodes.findIndex((node) => node.id === item.id);
      if (index >= 0) {
        const current = nextNodes[index]!;
        if (current.x === item.x && current.y === item.y) continue;
        nextNodes[index] = { ...current, x: item.x, y: item.y };
        changed = true;
      } else {
        nextNodes.push({ id: item.id, x: item.x, y: item.y });
        changed = true;
      }
    }
    nodes = nextNodes;
  }
  let semantics = op.semantics;
  if (patch.parameters !== undefined && Object.keys(patch.parameters).length > 0) {
    const base = op.semantics?.parameters ?? {};
    let differs = false;
    for (const key of Object.keys(patch.parameters)) {
      if (base[key] !== patch.parameters[key]) { differs = true; break; }
    }
    if (differs) {
      semantics = { ...(op.semantics ?? { role: patch.role ?? 'live_surface' }), parameters: { ...base, ...patch.parameters } };
      changed = true;
    }
  }
  if (!changed) return op;
  const nextSpec: LiveSurfaceSpec = {
    ...spec,
    ...(sliders !== undefined && sliders !== spec.sliders ? { sliders } : {}),
    ...(nodes !== undefined && nodes !== spec.nodes ? { nodes } : {}),
  };
  return {
    ...op,
    liveSurface: nextSpec as NonNullable<PaintUpsertOp['liveSurface']>,
    ...(semantics !== op.semantics ? { semantics } : {}),
  };
}

/** Apply live/original (dissolved) toggle state to a Live Surface op. The host page
 * honors liveSurface.dissolved on its next render/remount. */
export function applyLiveSurfaceDissolved(op: PaintUpsertOp, dissolved: boolean): PaintUpsertOp {
  const spec = liveSurfaceSpec(op);
  if (!spec) return op;
  if ((spec.dissolved === true) === dissolved) return op;
  const nextSpec: LiveSurfaceSpec = { ...spec, dissolved };
  return { ...op, liveSurface: nextSpec as NonNullable<PaintUpsertOp['liveSurface']> };
}

/** Shallow immutable copy safe to retain as a reset baseline. */
export function copyLiveSurfaceSpec(spec: LiveSurfaceSpec): LiveSurfaceSpec {
  return {
    ...spec,
    ...(spec.sliders ? { sliders: spec.sliders.map((slider) => ({ ...slider })) } : {}),
    ...(spec.nodes ? { nodes: spec.nodes.map((node) => ({ ...node })) } : {}),
    ...(spec.xRange ? { xRange: [spec.xRange[0], spec.xRange[1]] as const } : {}),
    ...(spec.dependencies ? { dependencies: { ...spec.dependencies } } : {}),
    ...(spec.links ? { links: spec.links.map((link) => ({ ...link })) } : {}),
  };
}

export function liveSurfaceOf(op: PaintUpsertOp): LiveSurfaceSpec | undefined {
  return liveSurfaceSpec(op);
}
