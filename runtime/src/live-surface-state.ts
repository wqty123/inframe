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

// Round25 proposal 40: sticky tokenizer regexes avoid the per-token substring
// slice (plus anchored exec) that used to allocate on every parse.
const DEPENDENCY_NUMBER_TOKEN = /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const DEPENDENCY_IDENT_TOKEN = /[A-Za-z_][A-Za-z0-9_]*/y;
function isDependencyDigit(code: number): boolean { return code >= 48 && code <= 57; }
function isDependencyIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}
function tokenizeDependency(expression: string): DependencyToken[] {
  const tokens: DependencyToken[] = [];
  let i = 0;
  while (i < expression.length) {
    const ch = expression[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') { i += 1; continue; }
    const code = expression.charCodeAt(i);
    if (isDependencyDigit(code) || (ch === '.' && i + 1 < expression.length && isDependencyDigit(expression.charCodeAt(i + 1)))) {
      DEPENDENCY_NUMBER_TOKEN.lastIndex = i;
      const match = DEPENDENCY_NUMBER_TOKEN.exec(expression);
      if (!match) throw new Error('invalid number at offset ' + i);
      const value = Number(match[0]);
      if (!Number.isFinite(value)) throw new Error('non-finite numeric literal');
      tokens.push({ kind: 'number', text: match[0], value });
      i = DEPENDENCY_NUMBER_TOKEN.lastIndex;
      continue;
    }
    if (isDependencyIdentStart(code)) {
      DEPENDENCY_IDENT_TOKEN.lastIndex = i;
      const match = DEPENDENCY_IDENT_TOKEN.exec(expression);
      if (!match) throw new Error('invalid identifier at offset ' + i);
      tokens.push({ kind: 'ident', text: match[0] });
      i = DEPENDENCY_IDENT_TOKEN.lastIndex;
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

type DependencyInstruction =
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'ref'; readonly name: string; readonly dependency: number }
  | { readonly kind: 'unary'; readonly op: '+' | '-' }
  | { readonly kind: 'binary'; readonly op: '+' | '-' | '*' | '/' }
  | { readonly kind: 'call'; readonly name: 'min' | 'max' | 'clamp'; readonly args: number };

interface CompiledDependencyProgram { readonly code: readonly DependencyInstruction[] }

/** Round25 proposal 40: one compiled, immutable-by-convention dependency graph per
 * dependencies object identity. Compilation keeps the ASTs, a deterministic
 * topological name order and flat postfix programs, so a 60/120Hz state update never
 * tokenises, parses or recurses through the DAG again. The raw name/expression
 * snapshot is validated on every lookup (cheap reference comparisons) because a
 * caller can still mutate an unfrozen dependencies object in place. */
interface CompiledDependencyGraph {
  readonly names: readonly string[];
  readonly expressions: readonly unknown[];
  readonly asts: readonly DependencyAst[];
  readonly order: readonly string[];
  readonly programs: readonly CompiledDependencyProgram[];
  readonly topoPosition: readonly number[];
  readonly maxStack: number;
  readonly error?: string;
}

const dependencyGraphCache = new WeakMap<object, CompiledDependencyGraph>();
let dependencyGraphCompilations = 0;
let dependencyGraphCacheHits = 0;
let dependencyGraphCacheMisses = 0;

export interface LiveSurfaceDependencyDiagnostics {
  readonly compilations: number;
  readonly cacheHits: number;
  readonly cacheMisses: number;
}

/** Compilation counters for the dependency WeakMap cache (tests/diagnostics only). */
export function getLiveSurfaceDependencyDiagnostics(): LiveSurfaceDependencyDiagnostics {
  return {
    compilations: dependencyGraphCompilations,
    cacheHits: dependencyGraphCacheHits,
    cacheMisses: dependencyGraphCacheMisses,
  };
}

export function resetLiveSurfaceDependencyDiagnostics(): void {
  dependencyGraphCompilations = 0;
  dependencyGraphCacheHits = 0;
  dependencyGraphCacheMisses = 0;
}

function collectDependencyRefs(ast: DependencyAst, into: Set<string>): void {
  switch (ast.kind) {
    case 'number': return;
    case 'ref': into.add(ast.name); return;
    case 'unary': collectDependencyRefs(ast.arg, into); return;
    case 'binary':
      collectDependencyRefs(ast.left, into);
      collectDependencyRefs(ast.right, into);
      return;
    case 'call': for (const arg of ast.args) collectDependencyRefs(arg, into); return;
  }
}

function failedDependencyGraph(names: readonly string[], expressions: readonly unknown[], error: string): CompiledDependencyGraph {
  return { names, expressions, asts: [], order: [], programs: [], topoPosition: [], maxStack: 0, error };
}

function compileDependencyGraph(dependencies: LiveSurfaceDependencyMap): CompiledDependencyGraph {
  const raw: unknown = dependencies;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return failedDependencyGraph([], [], 'dependencies must be an object');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  const names = entries.map(([name]) => name);
  const expressions = entries.map(([, expression]) => expression);
  try {
    if (entries.length > MAX_DEPENDENCIES) throw new Error('at most ' + MAX_DEPENDENCIES + ' dependencies are allowed');
    const asts: DependencyAst[] = [];
    for (let i = 0; i < entries.length; i += 1) {
      const expression = entries[i]![1];
      if (typeof expression !== 'string') {
        throw new Error('dependency ' + JSON.stringify(entries[i]![0]) + ' must be a string expression');
      }
      asts.push(parseDependency(expression));
    }
    const declarationIndex = new Map<string, number>();
    for (let i = 0; i < names.length; i += 1) declarationIndex.set(names[i]!, i);
    const dependents: number[][] = names.map(() => []);
    const indegree = new Array<number>(names.length).fill(0);
    for (let i = 0; i < names.length; i += 1) {
      const refs = new Set<string>();
      collectDependencyRefs(asts[i]!, refs);
      for (const ref of refs) {
        const source = declarationIndex.get(ref);
        if (source === undefined) continue;
        dependents[source]!.push(i);
        indegree[i] = indegree[i]! + 1;
      }
    }
    const queue: number[] = [];
    for (let i = 0; i < names.length; i += 1) if (indegree[i] === 0) queue.push(i);
    const orderIndices: number[] = [];
    for (let head = 0; head < queue.length; head += 1) {
      const index = queue[head]!;
      orderIndices.push(index);
      for (const dependent of dependents[index]!) {
        indegree[dependent] = indegree[dependent]! - 1;
        if (indegree[dependent] === 0) queue.push(dependent);
      }
    }
    if (orderIndices.length !== names.length) {
      let cyclic = 0;
      while (cyclic < names.length && indegree[cyclic] === 0) cyclic += 1;
      throw new Error('dependency cycle at ' + JSON.stringify(names[cyclic] ?? names[0] ?? ''));
    }
    const order = orderIndices.map((index) => names[index]!);
    const topoPosition = new Array<number>(names.length).fill(-1);
    for (let position = 0; position < orderIndices.length; position += 1) {
      topoPosition[orderIndices[position]!] = position;
    }
    const programs: CompiledDependencyProgram[] = [];
    let maxStack = 1;
    for (const index of orderIndices) {
      const code: DependencyInstruction[] = [];
      let depth = 0;
      let peak = 0;
      const emit = (ast: DependencyAst): void => {
        switch (ast.kind) {
          case 'number':
            code.push({ kind: 'number', value: ast.value });
            depth += 1;
            if (depth > peak) peak = depth;
            return;
          case 'ref': {
            const declaration = declarationIndex.get(ast.name);
            code.push({
              kind: 'ref',
              name: ast.name,
              dependency: declaration === undefined ? -1 : topoPosition[declaration]!,
            });
            depth += 1;
            if (depth > peak) peak = depth;
            return;
          }
          case 'unary':
            emit(ast.arg);
            code.push({ kind: 'unary', op: ast.op });
            depth -= 1;
            return;
          case 'binary':
            emit(ast.left);
            emit(ast.right);
            code.push({ kind: 'binary', op: ast.op });
            depth -= 1;
            return;
          case 'call':
            for (const arg of ast.args) emit(arg);
            code.push({ kind: 'call', name: ast.name, args: ast.args.length });
            depth -= ast.args.length - 1;
            return;
        }
      };
      emit(asts[index]!);
      programs.push({ code });
      if (peak > maxStack) maxStack = peak;
    }
    return { names, expressions, asts, order, programs, topoPosition, maxStack };
  } catch (error) {
    return failedDependencyGraph(names, expressions, error instanceof Error ? error.message : String(error));
  }
}

/** True when the unfrozen dependencies object still has exactly the own keys and
 * expression values that were compiled. No snapshot copy is allocated here. */
function dependencyGraphSnapshotMatches(graph: CompiledDependencyGraph, dependencies: unknown): boolean {
  if (dependencies === null || typeof dependencies !== 'object' || Array.isArray(dependencies)) return false;
  let index = 0;
  for (const key in dependencies as Record<string, unknown>) {
    if (!Object.prototype.hasOwnProperty.call(dependencies, key)) continue;
    if (index >= graph.names.length || graph.names[index] !== key) return false;
    if (graph.expressions[index] !== (dependencies as Record<string, unknown>)[key]) return false;
    index += 1;
  }
  return index === graph.names.length;
}

function getCompiledDependencyGraph(dependencies: LiveSurfaceDependencyMap): CompiledDependencyGraph {
  const key = dependencies as unknown as object;
  const cached = dependencyGraphCache.get(key);
  if (cached !== undefined && dependencyGraphSnapshotMatches(cached, dependencies)) {
    dependencyGraphCacheHits += 1;
    return cached;
  }
  dependencyGraphCacheMisses += 1;
  dependencyGraphCompilations += 1;
  const compiled = compileDependencyGraph(dependencies);
  dependencyGraphCache.set(key, compiled);
  return compiled;
}

function dependencyStepLimit(requested: number | undefined): number {
  return requested !== undefined && Number.isInteger(requested) && requested > 0
    ? Math.min(requested, MAX_DEPENDENCY_STEPS)
    : DEFAULT_DEPENDENCY_STEPS;
}

/** Evaluate a compiled graph linearly: one pass in topological order over flat
 * postfix instruction lists with a reusable numeric stack (no recursion, no regex,
 * no parsing and no dynamic code execution). */
function evaluateCompiledDependencyGraph(
  graph: CompiledDependencyGraph,
  inputs: Readonly<Record<string, number>>,
  limit: number,
  normalize?: (name: string, value: number) => number,
): LiveSurfaceDependencyResolution {
  let steps = 0;
  try {
    const derived = new Array<number>(graph.order.length);
    const stack = new Array<number>(graph.maxStack);
    for (let position = 0; position < graph.programs.length; position += 1) {
      const program = graph.programs[position]!;
      let top = 0;
      for (let pc = 0; pc < program.code.length; pc += 1) {
        steps += 1;
        if (steps > limit) throw new Error('dependency step limit ' + limit + ' exceeded');
        const instruction = program.code[pc]!;
        switch (instruction.kind) {
          case 'number':
            stack[top++] = instruction.value;
            break;
          case 'ref': {
            if (instruction.dependency >= 0) {
              stack[top++] = derived[instruction.dependency]!;
            } else {
              const input = inputs[instruction.name];
              if (typeof input === 'number' && Number.isFinite(input)) stack[top++] = input;
              else throw new Error('unknown parameter ' + JSON.stringify(instruction.name));
            }
            break;
          }
          case 'unary': {
            const value = stack[top - 1]!;
            stack[top - 1] = instruction.op === '-' ? -value : value;
            break;
          }
          case 'binary': {
            const right = stack[--top]!;
            const left = stack[--top]!;
            let value: number;
            if (instruction.op === '+') value = left + right;
            else if (instruction.op === '-') value = left - right;
            else if (instruction.op === '*') value = left * right;
            else {
              if (right === 0) throw new Error('division by zero');
              value = left / right;
            }
            if (!Number.isFinite(value)) throw new Error('non-finite arithmetic result');
            stack[top++] = value;
            break;
          }
          case 'call': {
            const start = top - instruction.args;
            let value: number;
            if (instruction.name === 'min') {
              value = stack[start]!;
              for (let k = start + 1; k < top; k += 1) value = Math.min(value, stack[k]!);
            } else if (instruction.name === 'max') {
              value = stack[start]!;
              for (let k = start + 1; k < top; k += 1) value = Math.max(value, stack[k]!);
            } else {
              value = Math.min(Math.max(stack[start]!, stack[start + 1]!), stack[start + 2]!);
            }
            if (!Number.isFinite(value)) throw new Error('non-finite arithmetic result');
            top = start;
            stack[top++] = value;
            break;
          }
        }
      }
      let value = stack[0]!;
      if (normalize !== undefined) value = normalize(graph.order[position]!, value);
      if (!Number.isFinite(value)) throw new Error('non-finite arithmetic result');
      derived[position] = value;
    }
    const values: Record<string, number> = {};
    for (let i = 0; i < graph.names.length; i += 1) {
      const name = graph.names[i]!;
      const value = derived[graph.topoPosition[i]!]!;
      if (name === '__proto__') {
        Object.defineProperty(values, name, { value, enumerable: true, writable: true, configurable: true });
      } else {
        values[name] = value;
      }
    }
    return { ok: true, values, steps };
  } catch (error) {
    return { ok: false, values: {}, error: error instanceof Error ? error.message : String(error), steps };
  }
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
  const limit = dependencyStepLimit(settings.maxSteps);
  try {
    if (!record(dependencies)) throw new Error('dependencies must be an object');
    const graph = getCompiledDependencyGraph(dependencies);
    if (graph.error !== undefined) throw new Error(graph.error);
    return evaluateCompiledDependencyGraph(graph, inputs, limit, settings.normalize);
  } catch (error) {
    return { ok: false, values: {}, error: error instanceof Error ? error.message : String(error), steps: 0 };
  }
}

interface LiveSurfaceLinkSnapshot {
  readonly source: unknown;
  readonly sliderId: unknown;
  readonly nodeId: unknown;
  readonly axis: unknown;
  readonly invert: unknown;
}

interface LiveSurfaceLinkTable {
  readonly snapshot: readonly LiveSurfaceLinkSnapshot[];
  readonly links: readonly LiveSurfaceNodeLink[];
}

const liveSurfaceLinkTableCache = new WeakMap<object, LiveSurfaceLinkTable>();

function liveSurfaceLinkTableMatches(table: LiveSurfaceLinkTable, value: readonly unknown[]): boolean {
  if (table.snapshot.length !== value.length) return false;
  for (let i = 0; i < value.length; i += 1) {
    const raw = value[i];
    const prior = table.snapshot[i]!;
    if (raw !== prior.source) return false;
    if (raw === null || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    if (item.sliderId !== prior.sliderId || item.nodeId !== prior.nodeId
      || item.axis !== prior.axis || item.invert !== prior.invert) return false;
  }
  return true;
}

/** Sanitise the declared links once per links-array identity (the same array stays
 * attached to every CoW nextOp). A snapshot check keeps an unfrozen, mutated links
 * array from reusing a stale sanitised projection. */
function readLiveSurfaceLinks(value: unknown): readonly LiveSurfaceNodeLink[] {
  if (!Array.isArray(value)) return [];
  const cached = liveSurfaceLinkTableCache.get(value);
  if (cached !== undefined && liveSurfaceLinkTableMatches(cached, value)) return cached.links;
  const links: LiveSurfaceNodeLink[] = [];
  const snapshot: LiveSurfaceLinkSnapshot[] = [];
  for (const raw of value) {
    const item = record(raw);
    const sliderId = item ? item.sliderId : undefined;
    const nodeId = item ? item.nodeId : undefined;
    snapshot.push({
      source: raw,
      sliderId,
      nodeId,
      axis: item ? item.axis : undefined,
      invert: item ? item.invert : undefined,
    });
    if (!item) continue;
    if (typeof sliderId !== 'string' || !sliderId || typeof nodeId !== 'string' || !nodeId) continue;
    links.push({
      sliderId,
      nodeId,
      axis: item.axis === 'y' ? 'y' : 'x',
      ...(item.invert === true ? { invert: true } : {}),
    });
  }
  const table: LiveSurfaceLinkTable = { snapshot, links };
  liveSurfaceLinkTableCache.set(value, table);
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

function clampDependencyToSliders(
  name: string,
  value: number,
  sliders: readonly LiveSurfaceSlider[] | undefined,
  indexByKey: ReadonlyMap<string, readonly number[]>,
): number {
  let result = value;
  const indices = indexByKey.get(name);
  if (indices === undefined || sliders === undefined) return result;
  for (const index of indices) {
    const slider = sliders[index]!;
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
  const rawDependencies = (spec as AnyRecord).dependencies;
  let dependencyGraph: CompiledDependencyGraph | undefined;
  if (rawDependencies !== undefined) {
    if (!record(rawDependencies)) return op;
    dependencyGraph = getCompiledDependencyGraph(rawDependencies as LiveSurfaceDependencyMap);
    if (dependencyGraph.error !== undefined) return op;
    if (dependencyGraph.names.length === 0) dependencyGraph = undefined;
  }
  const links = readLiveSurfaceLinks((spec as AnyRecord).links);
  const allowDynamicNodes = options.allowDynamicNodes ?? (spec.allowDynamicNodes === true);

  const params = update.params ?? {};
  const originalSliders = spec.sliders;
  const originalNodes = spec.nodes;

  // Round25 proposal 41: copy-on-write. These locals alias the input slices until a
  // real value change forces a shallow copy; a no-op never clones sliders/nodes or
  // semantics.parameters and returns the identical op reference.
  let sliders: readonly LiveSurfaceSlider[] | undefined = originalSliders;
  let nodes: readonly LiveSurfaceNode[] | undefined = originalNodes;
  let sliderCopy: LiveSurfaceSlider[] | undefined;
  let nodeCopy: LiveSurfaceNode[] | undefined;
  const writableSliders = (): LiveSurfaceSlider[] => {
    if (sliderCopy === undefined) {
      sliderCopy = sliders === undefined ? [] : sliders.slice();
      sliders = sliderCopy;
    }
    return sliderCopy;
  };
  const writableNodes = (): LiveSurfaceNode[] => {
    if (nodeCopy === undefined) {
      nodeCopy = nodes === undefined ? [] : nodes.slice();
      nodes = nodeCopy;
    }
    return nodeCopy;
  };

  let changedSliderKeys: Set<string> | undefined;
  const markSliderChanged = (key: string): void => {
    (changedSliderKeys ??= new Set<string>()).add(key);
  };
  let changedNodeAxes: Map<string, { x: boolean; y: boolean }> | undefined;

  // O(1) node lookup, built only when a node / link actually has to be inspected.
  let nodeIndexById: Map<string, number> | undefined;
  const nodeIndex = (): Map<string, number> => {
    if (nodeIndexById === undefined) {
      nodeIndexById = new Map<string, number>();
      if (nodes !== undefined) {
        for (let i = 0; i < nodes.length; i += 1) {
          const id = nodes[i]!.id;
          if (!nodeIndexById.has(id)) nodeIndexById.set(id, i);
        }
      }
    }
    return nodeIndexById;
  };
  // Link-driven lookups usually need one node per update; scan linearly in that
  // case and only build the full map when an incoming update.nodes list (or many
  // links) needs repeated lookups.
  const findNodeIndex = (id: string): number | undefined => {
    if (nodeIndexById !== undefined) return nodeIndexById.get(id);
    if (nodes === undefined) return undefined;
    for (let i = 0; i < nodes.length; i += 1) if (nodes[i]!.id === id) return i;
    return undefined;
  };

  // Round25 proposal 41: one pass over the sliders builds key -> indices. Every
  // bidirectional link lookup is then O(1) instead of scanning all sliders
  // (was O(links x sliders)); duplicate keys still update every matching slider.
  let sliderIndexByKey: Map<string, number[]> | undefined;
  const sliderIndex = (): Map<string, number[]> => {
    if (sliderIndexByKey === undefined) {
      sliderIndexByKey = new Map<string, number[]>();
      if (sliders !== undefined) {
        for (let i = 0; i < sliders.length; i += 1) {
          const key = liveSliderKey(sliders[i]!);
          const bucket = sliderIndexByKey.get(key);
          if (bucket === undefined) sliderIndexByKey.set(key, [i]);
          else bucket.push(i);
        }
      }
    }
    return sliderIndexByKey;
  };

  // 1. Explicit slider values (missing param values are not treated as changes).
  if (sliders !== undefined) {
    for (let i = 0; i < sliders.length; i += 1) {
      const slider = sliders[i]!;
      const key = liveSliderKey(slider);
      if (!(key in params)) continue;
      let value = params[key]!;
      if (slider.min !== undefined) value = Math.max(slider.min, value);
      if (slider.max !== undefined) value = Math.min(slider.max, value);
      if (value === slider.value) continue;
      writableSliders()[i] = { ...slider, value };
      markSliderChanged(key);
    }
  }

  // 2. Explicit node positions. Unknown ids are ignored unless allowDynamicNodes.
  for (const incoming of update.nodes ?? []) {
    if (!Number.isFinite(incoming.x) || !Number.isFinite(incoming.y)) continue;
    const existingIndex = nodeIndex().get(incoming.id);
    if (existingIndex === undefined) {
      if (!allowDynamicNodes) continue;
      const target = writableNodes();
      nodeIndex().set(incoming.id, target.length);
      target.push({ id: incoming.id, x: clamp01(incoming.x), y: clamp01(incoming.y) });
      (changedNodeAxes ??= new Map<string, { x: boolean; y: boolean }>()).set(incoming.id, { x: true, y: true });
      continue;
    }
    const current = nodes![existingIndex]!;
    if (current.x === incoming.x && current.y === incoming.y) continue;
    writableNodes()[existingIndex] = { ...current, x: incoming.x, y: incoming.y };
    const flags = changedNodeAxes?.get(incoming.id) ?? { x: false, y: false };
    flags.x = flags.x || current.x !== incoming.x;
    flags.y = flags.y || current.y !== incoming.y;
    (changedNodeAxes ??= new Map<string, { x: boolean; y: boolean }>()).set(incoming.id, flags);
  }

  // 3. Node -> slider. A changed node axis wins over a simultaneous (stale) slider
  // param because the L1 host reports both params and nodes on every release.
  if (sliders !== undefined && changedNodeAxes !== undefined) {
    for (const link of links) {
      const flags = changedNodeAxes.get(link.nodeId);
      const index = nodeIndexById?.get(link.nodeId);
      if (!flags || index === undefined) continue;
      const axis = link.axis === 'y' ? 'y' : 'x';
      if (!flags[axis]) continue;
      const coordinate = clamp01(nodes![index]![axis]);
      const bucket = sliderIndex().get(link.sliderId);
      if (bucket === undefined) continue;
      for (const position of bucket) {
        const slider = sliders[position]!;
        const value = nodeCoordinateToSlider(slider, coordinate, link.invert === true);
        if (value === slider.value) continue;
        writableSliders()[position] = { ...slider, value };
        markSliderChanged(link.sliderId);
      }
    }
  }

  // 4. Safe parameter dependency DAG. An invalid graph (cycle, unsupported syntax,
  // unknown identifier, division by zero, step cap) rejects the whole update. The
  // precompiled WeakMap graph is evaluated linearly in topological order.
  let dependencyValues: Readonly<Record<string, number>> | undefined;
  if (dependencyGraph !== undefined) {
    const inputs: Record<string, number> = {};
    const existingParameterValues = op.semantics?.parameters;
    if (existingParameterValues !== undefined) {
      for (const key in existingParameterValues) {
        if (!Object.prototype.hasOwnProperty.call(existingParameterValues, key)) continue;
        const value = existingParameterValues[key];
        if (typeof value === 'number' && Number.isFinite(value)) inputs[key] = value;
      }
    }
    for (const key in params) {
      if (Object.prototype.hasOwnProperty.call(params, key)) inputs[key] = params[key]!;
    }
    for (const slider of sliders ?? []) inputs[liveSliderKey(slider)] = finite(slider.value) ?? finite(slider.min) ?? 0;
    const resolved = evaluateCompiledDependencyGraph(
      dependencyGraph,
      inputs,
      dependencyStepLimit(options.maxDependencySteps),
      (name, value) => clampDependencyToSliders(name, value, sliders, sliderIndex()),
    );
    if (!resolved.ok) return op;
    dependencyValues = resolved.values;
  }
  if (dependencyValues !== undefined && sliders !== undefined) {
    const indexByKey = sliderIndex();
    for (const key in dependencyValues) {
      const value = dependencyValues[key]!;
      const bucket = indexByKey.get(key);
      if (bucket === undefined) continue;
      for (const position of bucket) {
        const slider = sliders[position]!;
        if (slider.value === value) continue;
        writableSliders()[position] = { ...slider, value };
        markSliderChanged(key);
      }
    }
  }

  // 5. Slider -> node. An explicitly changed node axis is never overwritten;
  // every other linked axis follows its (possibly dependency-derived) slider.
  if (links.length > 0 && nodes !== undefined && changedSliderKeys !== undefined) {
    for (const link of links) {
      if (!changedSliderKeys.has(link.sliderId)) continue;
      const index = findNodeIndex(link.nodeId);
      if (index === undefined) continue;
      const axis = link.axis === 'y' ? 'y' : 'x';
      if (changedNodeAxes?.get(link.nodeId)?.[axis]) continue;
      const bucket = sliders === undefined ? undefined : sliderIndex().get(link.sliderId);
      if (bucket === undefined || bucket.length === 0) continue;
      const slider = sliders![bucket[0]!]!;
      const value = finite(slider.value);
      if (value === undefined) continue;
      const coordinate = sliderToNodeCoordinate(slider, value, link.invert === true);
      const current = nodes[index]!;
      if (current[axis] === coordinate) continue;
      writableNodes()[index] = { ...current, [axis]: coordinate };
    }
  }

  // Persist the effective (clamped / linked / derived) params, never the raw input
  // number: semantics.parameters is the compact mirror consumers read on remount.
  // The parameter object is copied only after the first effective value differs.
  const existingParameters = op.semantics?.parameters;
  let nextParams: Record<string, number | string | boolean> | undefined;
  let paramsChanged = false;
  const writeParameter = (key: string, value: number | string | boolean): void => {
    if (nextParams === undefined) {
      if (existingParameters !== undefined && existingParameters[key] === value) return;
      nextParams = { ...(existingParameters ?? {}) };
    } else if (nextParams[key] === value) {
      return;
    }
    nextParams[key] = value;
    paramsChanged = true;
  };
  const dependencyValueFor = (key: string): number | undefined => {
    if (dependencyValues === undefined || !Object.prototype.hasOwnProperty.call(dependencyValues, key)) return undefined;
    return dependencyValues[key];
  };
  for (const key in params) {
    if (!Object.prototype.hasOwnProperty.call(params, key)) continue;
    let value: number = params[key]!;
    if (sliders !== undefined) {
      const bucket = sliderIndex().get(key);
      if (bucket !== undefined) {
        for (const position of bucket) {
          const slider = sliders[position]!;
          if (slider.value !== undefined) value = slider.value;
        }
      }
    }
    const derived = dependencyValueFor(key);
    writeParameter(key, derived !== undefined ? derived : value);
  }
  if (changedSliderKeys !== undefined) {
    for (const key of changedSliderKeys) {
      let value: number | undefined;
      if (sliders !== undefined) {
        const bucket = sliderIndex().get(key);
        if (bucket !== undefined) {
          for (const position of bucket) {
            const sliderValue = sliders[position]!.value;
            if (sliderValue !== undefined) value = sliderValue;
          }
        }
      }
      if (value === undefined) continue;
      const derived = dependencyValueFor(key);
      writeParameter(key, derived !== undefined ? derived : value);
    }
  }
  if (dependencyValues !== undefined) {
    for (const key in dependencyValues) writeParameter(key, dependencyValues[key]!);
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
    ...(paramsChanged ? { semantics: { ...(op.semantics ?? { role: 'live_surface' }), parameters: nextParams! } } : {}),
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
