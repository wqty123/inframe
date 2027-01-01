import type { PaintUpsertOp, Rect } from './types.js';
import { planNodeToChartTransform, type AsyncChartExtractionPlan } from './multimodal-gates.js';
import {
  SUBSTRATES,
  assertValidLivingNodeEpoch,
  type NodeTargetRef,
  type Substrate,
} from './living-node.js';

/**
 * Universal cross-window visual semantic pipe primitive (issue #156 capability 5).
 *
 * A window can publish an immutable semantic payload (a table, a series, a
 * formula, a tree, plain text or an opaque region) through a bounded copy-on-
 * write buffer. Any other window may then bind that payload as its drop target
 * and project it losslessly as structured JSON, plain text or a Paint upsert.
 * Nothing here knows about a particular application or document format: the
 * schema kinds are only rendering hints and `data` stays fully opaque.
 */

export const SEMANTIC_PIPE_SCHEMA_KINDS = ['table', 'series', 'formula', 'tree', 'text', 'region'] as const;
export type SemanticPipeSchemaKind = (typeof SEMANTIC_PIPE_SCHEMA_KINDS)[number];

/** Default bounded capacity for one pipe buffer. */
export const SEMANTIC_PIPE_DEFAULT_CAPACITY = 64;
/** Default time-to-live for a payload or drop binding, in milliseconds. */
export const SEMANTIC_PIPE_DEFAULT_TTL_MS = 30_000;

/** One immutable semantic payload published by a source window. */
export interface SemanticPipePayload {
  readonly pipeId: string;
  readonly sourceHwnd: number;
  readonly sourceBounds: Rect;
  readonly schemaKind: SemanticPipeSchemaKind;
  /** Opaque, JSON-serialisable structured data interpreted only by schemaKind consumers. */
  readonly data: unknown;
  /** Opaque, JSON-serialisable provenance descriptor (method, surface, confidence, ...). */
  readonly provenance: unknown;
  /** Source-window QueryPerformanceCounter tick for causal ordering. */
  readonly qpcTick: number;
  /** Optional stable LivingNode address (`nodeId` = objectId across epochs), P-5. */
  readonly nodeId?: string;
  /** Optional source substrate; non-vector chart data must stay an async extraction skeleton. */
  readonly sourceSubstrate?: Substrate;
}

/** A fresh binding that lets `targetHwnd` read `pipeId` as its drop payload. */
export interface SemanticPipeDropBinding {
  readonly pipeId: string;
  readonly sourceHwnd: number;
  readonly targetHwnd: number;
  /** Optional destination rectangle supplied by the drop gesture. */
  readonly targetBounds?: Rect;
  readonly boundAtMs: number;
  readonly expiresAtMs: number;
}

/** What a target window receives when it reads its active drop binding. */
export interface SemanticPipeDrop extends SemanticPipeDropBinding {
  readonly payload: SemanticPipePayload;
}

/** Immutable snapshot of the current buffer state (CoW view). */
export interface SemanticPipeSnapshot {
  readonly version: number;
  readonly entries: readonly SemanticPipePayload[];
  readonly dropBindings: readonly SemanticPipeDropBinding[];
}

export interface SemanticPipeBufferOptions {
  /** Maximum live payload count; oldest writes are evicted first. */
  readonly capacity?: number;
  /** Payload and drop-binding time-to-live in milliseconds. */
  readonly ttlMs?: number;
  /** Injectable clock; when omitted, explicit nowMs arguments or Date.now are used. */
  readonly now?: () => number;
}

export interface SemanticPipeDropOptions {
  /** Optional destination rectangle recorded with the binding. */
  readonly targetBounds?: Rect;
  readonly nowMs?: number;
}

export interface SemanticPipeOverlayOptions {
  /** Overlay patch id; defaults to `semantic-pipe:<pipeId>`. */
  readonly id?: string;
  /** Overlay rectangle; defaults to the payload's sourceBounds. */
  readonly rect?: Rect;
  readonly ttlMs?: number;
  readonly zIndex?: number;
  readonly opacity?: number;
  readonly createdAt?: number;
  /** Window that received the drop; recorded in semantics.parameters.targetHwnd. */
  readonly targetHwnd?: number;
  /** Clock for buffer-level toOverlayPatch lookups. */
  readonly nowMs?: number;
  /** Optional stable LivingNode address. Takes precedence over `payload.nodeId`. */
  readonly nodeId?: string;
  /** Optional source substrate. Takes precedence over `payload.sourceSubstrate`. */
  readonly sourceSubstrate?: Substrate;
  /** Enables `PaintUpsertOp.target` optimistic-concurrency addressing when supplied with nodeId. */
  readonly expectedEpoch?: number;
  /** Stable job id for an async chart extraction plan; defaults to semantic-pipe:<pipeId>. */
  readonly chartJobId?: string;
}

export interface SemanticPipeOverlayPatch extends PaintUpsertOp {
  readonly rect: Rect;
  readonly semantics: NonNullable<PaintUpsertOp['semantics']>;
}

/** P-5 node-addressed chart flow plan projected from a semantic-pipe series payload. */
export interface SemanticPipeChartTransformPlan extends AsyncChartExtractionPlan {
  readonly pipeId: string;
  readonly schemaKind: SemanticPipeSchemaKind;
}

interface StoredPipeEntry {
  readonly payload: SemanticPipePayload;
  readonly storedAtMs: number;
  readonly expiresAtMs: number;
}

// ---------------------------------------------------------------------------
// Validation and deep copy-on-write cloning
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function validateFiniteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(label + ' must be a finite number');
  }
  return value;
}

function validateHwnd(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new RangeError(label + ' must be a non-negative integer window handle');
  }
  return value;
}

function validateBounds(value: unknown, label: string): Rect {
  if (!isRecord(value)) throw new TypeError(label + ' must be a rectangle');
  const x = validateFiniteNumber(value.x, label + '.x');
  const y = validateFiniteNumber(value.y, label + '.y');
  const width = validateFiniteNumber(value.width, label + '.width');
  const height = validateFiniteNumber(value.height, label + '.height');
  if (width < 0 || height < 0) throw new RangeError(label + ' must have non-negative width and height');
  return { x, y, width, height };
}

const PAYLOAD_KEYS = new Set([
  'pipeId', 'sourceHwnd', 'sourceBounds', 'schemaKind', 'data', 'provenance', 'qpcTick',
  'nodeId', 'sourceSubstrate',
]);

/** Deterministic, cumulative instrumentation for tests and diagnostics. */
export interface SemanticPipeDiagnostics {
  /** canonicalJson results served from the frozen-payload WeakMap cache. */
  readonly canonicalJsonCacheHits: number;
  /** canonicalJson results computed and then cached for a frozen object. */
  readonly canonicalJsonCacheMisses: number;
  /** Calls into lazy expiry cleanup. */
  readonly expiryPruneCalls: number;
  /** Expiry cleanups that actually walked retained entries. */
  readonly expiryPruneScans: number;
  /** Expiry cleanups short-circuited by nextExpiryMs without walking entries. */
  readonly expiryPruneShortCircuits: number;
}

let canonicalJsonCacheHits = 0;
let canonicalJsonCacheMisses = 0;
let expiryPruneCalls = 0;
let expiryPruneScans = 0;
let expiryPruneShortCircuits = 0;

export function getSemanticPipeDiagnostics(): SemanticPipeDiagnostics {
  return {
    canonicalJsonCacheHits,
    canonicalJsonCacheMisses,
    expiryPruneCalls,
    expiryPruneScans,
    expiryPruneShortCircuits,
  };
}

/** Test seam: zeroes the cumulative module-level diagnostics counters. */
export function resetSemanticPipeDiagnostics(): void {
  canonicalJsonCacheHits = 0;
  canonicalJsonCacheMisses = 0;
  expiryPruneCalls = 0;
  expiryPruneScans = 0;
  expiryPruneShortCircuits = 0;
}

/**
 * Objects created by cloneFrozenJson / cloneSemanticPipePayload are deeply
 * frozen and can never change, so canonicalJson is a pure function of their
 * identity. Only those trusted objects enter this WeakMap cache: a shallow-
 * frozen caller object may still hide mutable nested data and is serialised
 * fresh every time. Weak keys let the cache die with the payload.
 */
const trustedImmutableJson = new WeakSet<object>();
const canonicalJsonCache = new WeakMap<object, string>();

function freezeTrustedImmutable<T extends object>(value: T): T {
  const frozen = Object.freeze(value) as T;
  trustedImmutableJson.add(frozen);
  return frozen;
}

function assertSemanticPipePayload(payload: unknown): asserts payload is SemanticPipePayload {
  if (!isPlainRecord(payload)) throw new TypeError('semantic pipe payload must be an object');
  for (const key of Object.keys(payload)) {
    if (!PAYLOAD_KEYS.has(key)) throw new TypeError('unknown semantic pipe payload field: ' + key);
  }
  if (typeof payload.pipeId !== 'string' || payload.pipeId.length === 0) {
    throw new TypeError('semantic pipe payload requires a non-empty pipeId');
  }
  validateHwnd(payload.sourceHwnd, 'semantic pipe sourceHwnd');
  validateBounds(payload.sourceBounds, 'semantic pipe sourceBounds');
  if (typeof payload.schemaKind !== 'string' || !(SEMANTIC_PIPE_SCHEMA_KINDS as readonly string[]).includes(payload.schemaKind)) {
    throw new TypeError('unsupported semantic pipe schemaKind: ' + String(payload.schemaKind));
  }
  if (!('data' in payload) || payload.data === undefined) {
    throw new TypeError('semantic pipe payload requires data');
  }
  if (!('provenance' in payload) || payload.provenance === undefined) {
    throw new TypeError('semantic pipe payload requires provenance');
  }
  const qpcTick = validateFiniteNumber(payload.qpcTick, 'semantic pipe qpcTick');
  if (qpcTick < 0) throw new RangeError('semantic pipe qpcTick must be non-negative');
  if (payload.nodeId !== undefined
      && (typeof payload.nodeId !== 'string' || payload.nodeId.length === 0)) {
    throw new TypeError('semantic pipe nodeId must be a non-empty string');
  }
  if (payload.sourceSubstrate !== undefined
      && (typeof payload.sourceSubstrate !== 'string'
          || !(SUBSTRATES as readonly string[]).includes(payload.sourceSubstrate))) {
    throw new TypeError('unsupported semantic pipe sourceSubstrate: ' + String(payload.sourceSubstrate));
  }
}

/**
 * Recursively validates and clones a JSON-safe value into a deeply frozen copy.
 * Only plain objects, dense arrays and JSON primitives are accepted; functions,
 * symbols, bigints, non-finite numbers and cycles cannot be represented
 * losslessly by toStructuredJson so they are rejected at write time.
 */
function cloneFrozenJson<T>(value: T, label: string, ancestors: Set<object> = new Set()): T {
  if (value === null) return value;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError(label + ' must not contain non-finite numbers');
    return value;
  }
  if (typeof value !== 'object') throw new TypeError(label + ' must be JSON-serialisable');
  const object = value as object;
  if (ancestors.has(object)) throw new TypeError(label + ' must not contain cycles');
  ancestors.add(object);
  try {
    if (Array.isArray(value)) {
      const copy: unknown[] = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!(index in value)) throw new TypeError(label + ' must not contain sparse arrays');
        if (value[index] === undefined) throw new TypeError(label + ' must not contain undefined array entries');
        copy.push(cloneFrozenJson(value[index], label + '[' + index + ']', ancestors));
      }
      return freezeTrustedImmutable(copy) as T;
    }
    if (!isPlainRecord(value)) throw new TypeError(label + ' must contain only plain JSON objects and arrays');
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (value[key] === undefined) throw new TypeError(label + '.' + key + ' must not be undefined');
      copy[key] = cloneFrozenJson(value[key], label + '.' + key, ancestors);
    }
    return freezeTrustedImmutable(copy) as T;
  } finally {
    ancestors.delete(object);
  }
}

/** Validates one payload and returns a deeply frozen, caller-independent copy. */
function cloneSemanticPipePayload(payload: unknown): SemanticPipePayload {
  assertSemanticPipePayload(payload);
  const sourceBounds = cloneFrozenJson(validateBounds(payload.sourceBounds, 'semantic pipe sourceBounds'), 'semantic pipe sourceBounds');
  const data = cloneFrozenJson(payload.data, 'semantic pipe data');
  const provenance = cloneFrozenJson(payload.provenance, 'semantic pipe provenance');
  const nodeId = payload.nodeId;
  const sourceSubstrate = payload.sourceSubstrate;
  return freezeTrustedImmutable({
    pipeId: payload.pipeId,
    sourceHwnd: payload.sourceHwnd,
    sourceBounds,
    schemaKind: payload.schemaKind,
    data,
    provenance,
    qpcTick: payload.qpcTick,
    ...(nodeId === undefined ? {} : { nodeId }),
    ...(sourceSubstrate === undefined ? {} : { sourceSubstrate }),
  });
}

/** Deterministic JSON (object keys sorted recursively) for lossless payload projections. */
function canonicalJson(value: unknown, ancestors: Set<object> = new Set()): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('semantic pipe value is not JSON-serialisable');
    return JSON.stringify(value);
  }
  if (typeof value !== 'object') throw new TypeError('semantic pipe value is not JSON-serialisable');
  const object = value as object;
  const cacheable = trustedImmutableJson.has(object);
  if (cacheable) {
    const cached = canonicalJsonCache.get(object);
    if (cached !== undefined) {
      canonicalJsonCacheHits += 1;
      return cached;
    }
  }
  if (ancestors.has(object)) throw new TypeError('semantic pipe value contains a cycle');
  ancestors.add(object);
  try {
    if (Array.isArray(value)) {
      const parts: string[] = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!(index in value) || value[index] === undefined) {
          throw new TypeError('semantic pipe array is not JSON-serialisable');
        }
        parts.push(canonicalJson(value[index], ancestors));
      }
      const result = '[' + parts.join(',') + ']';
      if (cacheable) {
        canonicalJsonCache.set(object, result);
        canonicalJsonCacheMisses += 1;
      }
      return result;
    }
    if (!isPlainRecord(value)) throw new TypeError('semantic pipe value must contain only plain JSON objects');
    const keys = Object.keys(value).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const item = value[key];
      if (item === undefined) throw new TypeError('semantic pipe value contains undefined');
      parts.push(JSON.stringify(key) + ':' + canonicalJson(item, ancestors));
    }
    const result = '{' + parts.join(',') + '}';
    if (cacheable) {
      canonicalJsonCache.set(object, result);
      canonicalJsonCacheMisses += 1;
    }
    return result;
  } finally {
    ancestors.delete(object);
  }
}

// ---------------------------------------------------------------------------
// Lossless schema-aware text projections
// ---------------------------------------------------------------------------

function cellText(value: unknown): string {
  if (typeof value === 'string') return value.replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\r?\n/g, '\\n');
  if (value === null) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return canonicalJson(value);
}

interface TableProjection {
  readonly columns: readonly string[] | null;
  readonly rows: readonly (readonly unknown[])[];
}

function projectTable(data: unknown): TableProjection | null {
  if (Array.isArray(data)) {
    if (data.length === 0) return null;
    if (data.every((row) => Array.isArray(row))) return { columns: null, rows: data as unknown[][] };
    if (data.every((row) => isRecord(row))) {
      const columns: string[] = [];
      for (const row of data as Record<string, unknown>[]) {
        for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key);
      }
      const rows = (data as Record<string, unknown>[]).map((row) => columns.map((column) => row[column] ?? null));
      return { columns, rows };
    }
    return null;
  }
  if (!isRecord(data) || !Array.isArray(data.rows)) return null;
  let columns: string[] | null = null;
  for (const key of ['columns', 'headers'] as const) {
    if (data[key] === undefined) continue;
    if (!Array.isArray(data[key]) || !(data[key] as unknown[]).every((name) => typeof name === 'string')) return null;
    columns = [...(data[key] as string[])];
    break;
  }
  if (data.columns !== undefined && data.headers !== undefined) return null;
  const rawRows = data.rows;
  if (rawRows.every((row) => Array.isArray(row))) {
    return { columns, rows: rawRows as unknown[][] };
  }
  if (rawRows.every((row) => isRecord(row))) {
    const records = rawRows as Record<string, unknown>[];
    // Keep caller order first, then append any record fields the column list omitted
    // so the plain-text projection never silently drops row data.
    const keys: string[] = columns ? [...columns] : [];
    for (const row of records) for (const key of Object.keys(row)) if (!keys.includes(key)) keys.push(key);
    return { columns: keys, rows: records.map((row) => keys.map((key) => row[key] ?? null)) };
  }
  return null;
}

function renderTable(data: unknown): string {
  const table = projectTable(data);
  if (!table) return canonicalJson(data);
  const lines: string[] = [];
  if (table.columns) lines.push(table.columns.map(cellText).join('\t'));
  for (const row of table.rows) lines.push(row.map(cellText).join('\t'));
  let text = lines.join('\n');
  if (isRecord(data)) {
    const extras: Record<string, unknown> = {};
    for (const key of Object.keys(data)) {
      if (key !== 'columns' && key !== 'headers' && key !== 'rows') extras[key] = data[key];
    }
    if (Object.keys(extras).length > 0) text += (text.length > 0 ? '\n' : '') + canonicalJson(extras);
  }
  return text;
}

interface SeriesGroup {
  readonly label?: string;
  readonly values: readonly unknown[];
  readonly extras?: Record<string, unknown>;
}

interface SeriesProjection {
  readonly groups: readonly SeriesGroup[];
  readonly extras?: Record<string, unknown>;
}

function seriesGroupsFromList(list: readonly unknown[]): SeriesGroup[] | null {
  if (list.length === 0) return null;
  if (list.every((item) => typeof item === 'number' && Number.isFinite(item))) {
    return [{ values: list as number[] }];
  }
  const groups: SeriesGroup[] = [];
  for (const item of list) {
    if (!isRecord(item)) return null;
    let values: unknown[] | null = null;
    let valueKey: 'values' | 'data' | null = null;
    for (const key of ['values', 'data'] as const) {
      if (Array.isArray(item[key])) { values = item[key] as unknown[]; valueKey = key; break; }
    }
    if (!values || !valueKey) return null;
    const label = typeof item.label === 'string' ? item.label : undefined;
    const extras: Record<string, unknown> = {};
    for (const key of Object.keys(item)) {
      if (key !== 'label' && key !== valueKey) extras[key] = item[key];
    }
    groups.push({
      ...(label === undefined ? {} : { label }),
      values,
      ...(Object.keys(extras).length > 0 ? { extras } : {}),
    });
  }
  return groups;
}

function projectSeries(data: unknown): SeriesProjection | null {
  if (Array.isArray(data)) {
    const groups = seriesGroupsFromList(data);
    return groups ? { groups } : null;
  }
  if (!isRecord(data)) return null;
  if (Array.isArray(data.series)) {
    const groups = seriesGroupsFromList(data.series);
    if (!groups) return null;
    const extras: Record<string, unknown> = {};
    for (const key of Object.keys(data)) if (key !== 'series') extras[key] = data[key];
    return { groups, ...(Object.keys(extras).length > 0 ? { extras } : {}) };
  }
  if (Array.isArray(data.values)) {
    const label = typeof data.label === 'string' ? data.label : undefined;
    const extras: Record<string, unknown> = {};
    for (const key of Object.keys(data)) if (key !== 'label' && key !== 'values') extras[key] = data[key];
    return {
      groups: [{ ...(label === undefined ? {} : { label }), values: data.values }],
      ...(Object.keys(extras).length > 0 ? { extras } : {}),
    };
  }
  return null;
}

function seriesValueText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  return canonicalJson(value);
}

function renderSeries(data: unknown): string {
  const projection = projectSeries(data);
  if (!projection) return canonicalJson(data);
  const lines: string[] = [];
  for (const group of projection.groups) {
    const prefix = group.label === undefined ? '' : cellText(group.label) + ': ';
    let line = prefix + group.values.map(seriesValueText).join(', ');
    if (group.extras) line += (line.length > 0 ? ' ' : '') + canonicalJson(group.extras);
    lines.push(line);
  }
  if (projection.extras) lines.push(canonicalJson(projection.extras));
  return lines.join('\n');
}

function renderFormula(data: unknown): string {
  if (typeof data === 'string') return data;
  if (isRecord(data)) {
    for (const key of ['expression', 'formula', 'latex', 'text'] as const) {
      const value = data[key];
      if (typeof value !== 'string') continue;
      const rest: Record<string, unknown> = {};
      for (const name of Object.keys(data)) if (name !== key) rest[name] = data[name];
      return Object.keys(rest).length > 0 ? value + '\n' + canonicalJson(rest) : value;
    }
  }
  return canonicalJson(data);
}

function renderTreeNode(node: unknown, depth: number, lines: string[]): boolean {
  const indent = '  '.repeat(depth);
  if (node === null || typeof node !== 'object') {
    lines.push(indent + seriesValueText(node));
    return true;
  }
  if (!isRecord(node)) {
    lines.push(indent + canonicalJson(node));
    return true;
  }
  let labelKey: string | null = null;
  for (const key of ['label', 'name', 'text', 'title', 'value'] as const) {
    if (typeof node[key] === 'string' || typeof node[key] === 'number' || typeof node[key] === 'boolean') {
      labelKey = key;
      break;
    }
  }
  let childrenKey: string | null = null;
  for (const key of ['children', 'nodes'] as const) {
    if (Array.isArray(node[key])) { childrenKey = key; break; }
  }
  if (labelKey === null && childrenKey === null) return false;
  const label = labelKey === null ? '' : seriesValueText(node[labelKey]);
  const rest: Record<string, unknown> = {};
  for (const key of Object.keys(node)) {
    if (key !== labelKey && key !== childrenKey) rest[key] = node[key];
  }
  if (label.length > 0 || Object.keys(rest).length > 0) {
    const suffix = Object.keys(rest).length > 0 ? (label.length > 0 ? ' ' : '') + canonicalJson(rest) : '';
    lines.push(indent + cellText(label) + suffix);
  }
  if (childrenKey !== null) {
    for (const child of node[childrenKey] as unknown[]) {
      if (!renderTreeNode(child, depth + 1, lines)) return false;
    }
  }
  return true;
}

function renderTree(data: unknown): string {
  const lines: string[] = [];
  if (Array.isArray(data)) {
    for (const node of data) if (!renderTreeNode(node, 0, lines)) return canonicalJson(data);
  } else if (!renderTreeNode(data, 0, lines)) {
    return canonicalJson(data);
  }
  return lines.join('\n');
}

function renderTextData(data: unknown): string {
  if (typeof data === 'string') return data;
  if (Array.isArray(data) && data.every((line) => typeof line === 'string')) return data.join('\n');
  if (isRecord(data)) {
    for (const key of ['text', 'content', 'value'] as const) {
      const value = data[key];
      if (typeof value !== 'string') continue;
      const rest: Record<string, unknown> = {};
      for (const name of Object.keys(data)) if (name !== key) rest[name] = data[name];
      return Object.keys(rest).length > 0 ? value + '\n' + canonicalJson(rest) : value;
    }
  }
  return canonicalJson(data);
}

// ---------------------------------------------------------------------------
// Standalone projections (usable without a buffer)
// ---------------------------------------------------------------------------

/**
 * Deterministic, lossless JSON projection of the complete payload
 * (pipeId, sourceHwnd, sourceBounds, schemaKind, data, provenance, qpcTick).
 * `JSON.parse(toStructuredJson(payload))` is deep-equal to the payload.
 */
export function toStructuredJson(payload: SemanticPipePayload): string {
  assertSemanticPipePayload(payload);
  return canonicalJson(payload);
}

/** Deterministic plain-text projection of `payload.data` for the schemaKind. */
export function toPlainText(payload: SemanticPipePayload): string {
  assertSemanticPipePayload(payload);
  switch (payload.schemaKind) {
    case 'table': return renderTable(payload.data);
    case 'series': return renderSeries(payload.data);
    case 'formula': return renderFormula(payload.data);
    case 'tree': return renderTree(payload.data);
    case 'text': return renderTextData(payload.data);
    case 'region': return canonicalJson(payload.data);
  }
}

function overlayTable(data: unknown): NonNullable<PaintUpsertOp['table']> | undefined {
  if (!isRecord(data) || !Array.isArray(data.columns) || !Array.isArray(data.rows)) return undefined;
  if (!data.columns.every((column) => typeof column === 'string')) return undefined;
  if (!data.rows.every((row) => Array.isArray(row))) return undefined;
  return {
    columns: [...(data.columns as string[])],
    rows: (data.rows as unknown[][]).map((row) => row.map((cell) => cellText(cell))),
  };
}

function overlayChart(data: unknown): NonNullable<PaintUpsertOp['chart']> | undefined {
  if (!isRecord(data) || !Array.isArray(data.series) || data.series.length === 0) return undefined;
  const series: { label: string; values: number[] }[] = [];
  for (const [index, item] of data.series.entries()) {
    if (!isRecord(item) || !Array.isArray(item.values)) return undefined;
    if (!item.values.every((value) => typeof value === 'number' && Number.isFinite(value))) return undefined;
    series.push({
      label: typeof item.label === 'string' ? item.label : 'series ' + (index + 1),
      values: [...(item.values as number[])],
    });
  }
  const chart: NonNullable<PaintUpsertOp['chart']> = {
    chartType: data.chartType === 'line' ? 'line' : 'bar',
    series,
  };
  const extraKeys: (keyof NonNullable<PaintUpsertOp['chart']>)[] = [];
  for (const key of ['xLabel', 'yLabel', 'sourceLabel'] as const) {
    if (typeof data[key] === 'string') extraKeys.push(key);
  }
  if (Array.isArray(data.xCategories) && data.xCategories.every((name) => typeof name === 'string')) extraKeys.push('xCategories');
  const record = chart as Record<string, unknown>;
  for (const key of extraKeys) {
    if (key === 'xCategories') record[key] = [...(data.xCategories as string[])];
    else record[key] = data[key];
  }
  return chart;
}

/**
 * Projects a payload onto an ordinary Paint upsert without losing semantics:
 * `content` is the schema-aware plain text, optional generic table/chart
 * fields are filled only when the data already matches their declared shape,
 * and `semantics.parameters.structuredJson` embeds the complete lossless
 * payload JSON. Fails closed on a malformed override rectangle.
 */
export function toOverlayPatch(payload: SemanticPipePayload, options: SemanticPipeOverlayOptions = {}): SemanticPipeOverlayPatch {
  assertSemanticPipePayload(payload);
  if (options.rect !== undefined) validateBounds(options.rect, 'semantic pipe overlay rect');
  if (options.targetHwnd !== undefined) validateHwnd(options.targetHwnd, 'semantic pipe overlay targetHwnd');
  if (options.nodeId !== undefined && (typeof options.nodeId !== 'string' || options.nodeId.length === 0)) {
    throw new TypeError('semantic pipe overlay nodeId must be a non-empty string');
  }
  if (options.sourceSubstrate !== undefined
      && !(SUBSTRATES as readonly string[]).includes(options.sourceSubstrate)) {
    throw new TypeError('unsupported semantic pipe overlay sourceSubstrate: ' + String(options.sourceSubstrate));
  }
  if (options.chartJobId !== undefined
      && (typeof options.chartJobId !== 'string' || options.chartJobId.length === 0)) {
    throw new TypeError('semantic pipe chartJobId must be a non-empty string');
  }
  if (options.expectedEpoch !== undefined) {
    assertValidLivingNodeEpoch(options.expectedEpoch, 'semantic pipe expectedEpoch');
  }
  const nodeId = options.nodeId ?? payload.nodeId;
  const sourceSubstrate = options.sourceSubstrate ?? payload.sourceSubstrate;
  if (sourceSubstrate !== undefined && nodeId === undefined) {
    throw new TypeError('semantic pipe sourceSubstrate requires nodeId for node-addressed chart projection');
  }
  const rect = options.rect === undefined ? { ...payload.sourceBounds } : { ...options.rect };
  const table = payload.schemaKind === 'table' ? overlayTable(payload.data) : undefined;
  let chart = payload.schemaKind === 'series' ? overlayChart(payload.data) : undefined;
  const chartPlan: AsyncChartExtractionPlan | undefined = payload.schemaKind === 'series' && sourceSubstrate !== undefined && nodeId !== undefined
    ? planNodeToChartTransform(
        nodeId,
        sourceSubstrate,
        options.chartJobId ?? 'semantic-pipe:' + payload.pipeId,
      )
    : undefined;
  // P-5: a pixel/OCR/UIA/DWrite series may not become an interactive chart
  // immediately. Keep the projection as the placeholder text skeleton and mark
  // the async plan in semantics.parameters until an extraction job is ready.
  if (chartPlan !== undefined && !chartPlan.instantConversionAllowed) chart = undefined;
  const parameters: Record<string, number | string | boolean> = {
    pipeId: payload.pipeId,
    schemaKind: payload.schemaKind,
    sourceHwnd: payload.sourceHwnd,
    qpcTick: payload.qpcTick,
    sourceX: payload.sourceBounds.x,
    sourceY: payload.sourceBounds.y,
    sourceWidth: payload.sourceBounds.width,
    sourceHeight: payload.sourceBounds.height,
    structuredJson: toStructuredJson(payload),
  };
  if (nodeId !== undefined) parameters.nodeId = nodeId;
  if (sourceSubstrate !== undefined) parameters.sourceSubstrate = sourceSubstrate;
  if (chartPlan !== undefined) {
    parameters.chartTransformJobId = chartPlan.jobId;
    parameters.chartTransformMode = chartPlan.mode;
    parameters.chartTransformPhase = chartPlan.phase;
    parameters.instantChartConversionAllowed = chartPlan.instantConversionAllowed;
  }
  if (options.targetHwnd !== undefined) parameters.targetHwnd = options.targetHwnd;
  if (options.createdAt !== undefined) parameters.createdAt = options.createdAt;
  const target: NodeTargetRef | undefined = nodeId !== undefined && options.expectedEpoch !== undefined
    ? { nodeId, expectedEpoch: options.expectedEpoch }
    : undefined;
  const patch: SemanticPipeOverlayPatch = {
    op: 'upsert',
    id: options.id ?? 'semantic-pipe:' + payload.pipeId,
    rect,
    kind: 'text',
    content: toPlainText(payload),
    ...(table === undefined ? {} : { table }),
    ...(chart === undefined ? {} : { chart }),
    ...(options.zIndex === undefined ? {} : { zIndex: options.zIndex }),
    ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
    ...(options.opacity === undefined ? {} : { opacity: options.opacity }),
    ...(options.createdAt === undefined ? {} : { createdAt: options.createdAt }),
    ...(target === undefined ? {} : { target }),
    semantics: { role: 'annotation', parameters },
  };
  return patch;
}

/**
 * P-5 node-addressed chart extraction plan for a semantic-pipe series payload.
 * `nodeId` and `sourceSubstrate` come from the payload (or an explicit override);
 * only vector `dom`/`pdf` sources permit instant conversion, everything else
 * returns `placeholder_skeleton` with `instantConversionAllowed: false`.
 */
export function planSemanticPipeChartTransform(
  payload: SemanticPipePayload,
  jobId: string,
  options: { readonly nodeId?: string; readonly sourceSubstrate?: Substrate } = {},
): SemanticPipeChartTransformPlan {
  assertSemanticPipePayload(payload);
  if (payload.schemaKind !== 'series') {
    throw new TypeError('semantic pipe chart transform requires a series payload, got ' + payload.schemaKind);
  }
  if (typeof jobId !== 'string' || jobId.length === 0) {
    throw new TypeError('semantic pipe chart transform jobId must be a non-empty string');
  }
  const nodeId = options.nodeId ?? payload.nodeId;
  const sourceSubstrate = options.sourceSubstrate ?? payload.sourceSubstrate;
  if (nodeId === undefined) {
    throw new TypeError('semantic pipe chart transform requires nodeId');
  }
  if (sourceSubstrate === undefined) {
    throw new TypeError('semantic pipe chart transform requires sourceSubstrate');
  }
  const plan = planNodeToChartTransform(nodeId, sourceSubstrate, jobId);
  return { ...plan, pipeId: payload.pipeId, schemaKind: payload.schemaKind };
}

// ---------------------------------------------------------------------------
// Host table_edit interaction contract (Round73 / protocol §6)
// ---------------------------------------------------------------------------

/** Hard cap for one edited table cell value (characters after control normalization). */
export const TABLE_EDIT_MAX_VALUE_CHARS = 4096;
/** Hard cap for overlay/edit identifiers in a table_edit event. */
export const TABLE_EDIT_MAX_ID_CHARS = 128;
/** Bounded per-overlay editId dedupe window for idempotent retries. */
export const TABLE_EDIT_DEDUPE_MAX = 256;
/** Hard cap for the optional source identifier in a table_edit event. */
export const TABLE_EDIT_MAX_SOURCE_CHARS = 32;

export interface TableEditCell {
  readonly row: number;
  readonly col: number;
  /** Plain text; consumers must use textContent or escapeTableEditTextForHtml. */
  readonly value: string;
}

export interface ParsedTableEditEvent {
  readonly overlayId: string;
  readonly rev: number;
  readonly editId: string;
  readonly cell: TableEditCell;
  readonly previousValue?: string;
  readonly source: string;
  readonly tsMs?: number;
}

export type TableEditParseFailureCode =
  | 'invalid_event'
  | 'invalid_overlay_id'
  | 'overlay_id_mismatch'
  | 'invalid_rev'
  | 'missing_edit_id'
  | 'invalid_edit_id'
  | 'invalid_cell'
  | 'invalid_row'
  | 'invalid_col'
  | 'invalid_value'
  | 'value_too_long';

export interface TableEditParseFailure {
  readonly ok: false;
  readonly code: TableEditParseFailureCode;
  readonly message: string;
}

export interface TableEditParseSuccess {
  readonly ok: true;
  readonly event: ParsedTableEditEvent;
}

export type TableEditParseResult = TableEditParseSuccess | TableEditParseFailure;

/**
 * JS strings can carry unpaired UTF-16 surrogates (e.g. malformed JSON `\uD800`).
 * Such values are not valid Unicode text and must fail closed before cache/paint
 * or HTML projection paths see them.
 */
function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xD800 && unit <= 0xDBFF) {
      if (index + 1 >= value.length) return true;
      const next = value.charCodeAt(index + 1);
      if (next < 0xDC00 || next > 0xDFFF) return true;
      index += 1;
    } else if (unit >= 0xDC00 && unit <= 0xDFFF) {
      return true;
    }
  }
  return false;
}

/** Count Unicode scalar values, not UTF-16 code units (astral chars count once). */
function unicodeScalarLength(value: string): number {
  let count = 0;
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xD800 && unit <= 0xDBFF) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) index += 1;
    }
    count += 1;
  }
  return count;
}

function truncateUnicodeScalars(value: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (value.length <= maxChars) return value;
  let count = 0;
  let out = '';
  for (const scalar of value) {
    if (count >= maxChars) break;
    out += scalar;
    count += 1;
  }
  return out;
}

/** C0, DEL and C1 controls are forbidden in identifiers/source; value strips C0/C1. */
function hasTableEditControlChar(value: string): boolean {
  return /[\u0000-\u001F\u007F-\u009F]/.test(value);
}

function validTableEditString(value: unknown, maxChars: number): value is string {
  if (typeof value !== 'string') return false;
  // O(1) guard before scanning a hostile megabyte string; even all surrogate pairs
  // cannot fit in maxChars scalars beyond 2 code units each.
  if (value.length > maxChars * 2) return false;
  if (hasUnpairedSurrogate(value)) return false;
  if (unicodeScalarLength(value) > maxChars) return false;
  return !hasTableEditControlChar(value);
}

/** Normalizes CRLF and strips C0/C1 controls except tab/newline; value stays plain text. */
export function normalizeTableEditValue(value: string): string {
  return String(value)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '');
}

/** Explicit HTML projection for consumers that cannot use textContent/DOM text nodes. */
export function escapeTableEditTextForHtml(value: string): string {
  const escapes: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  };
  return String(value).replace(/[&<>"']/g, (char) => escapes[char] ?? char);
}

function tableEditFailure(code: TableEditParseFailureCode, message: string): TableEditParseFailure {
  return { ok: false, code, message };
}

/**
 * Strict syntactic validation for the canonical §6 table_edit payload. Runtime
 * checks overlay existence, bounds, revision and idempotency separately. This
 * entry point never throws: hostile getters/proxies or malformed Unicode fail closed.
 */
export function parseTableEditEvent(input: unknown): TableEditParseResult {
  try {
    return parseTableEditEventUnchecked(input);
  } catch {
    return tableEditFailure('invalid_event', 'table_edit payload is not safely readable');
  }
}

function parseTableEditEventUnchecked(input: unknown): TableEditParseResult {
  if (!isPlainRecord(input)) return tableEditFailure('invalid_event', 'table_edit payload must be an object');
  const overlayId = input.overlayId;
  if (!validTableEditString(overlayId, TABLE_EDIT_MAX_ID_CHARS) || overlayId.length === 0) {
    return tableEditFailure('invalid_overlay_id', 'overlayId must be a non-empty bounded string without invalid Unicode/control characters');
  }
  if (
    (input.cardId !== undefined && input.cardId !== overlayId)
    || (input.card_id !== undefined && input.card_id !== overlayId)
  ) {
    return tableEditFailure('overlay_id_mismatch', 'cardId/card_id must equal overlayId');
  }
  const rev = input.rev;
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 0) {
    return tableEditFailure('invalid_rev', 'rev must be a non-negative safe integer');
  }
  const editId = input.editId;
  if (editId === undefined || editId === null || editId === '') {
    return tableEditFailure('missing_edit_id', 'editId is required for idempotency');
  }
  if (!validTableEditString(editId, TABLE_EDIT_MAX_ID_CHARS)) {
    return tableEditFailure('invalid_edit_id', 'editId must be a bounded string without invalid Unicode/control characters');
  }
  const cell = input.cell;
  if (!isPlainRecord(cell)) return tableEditFailure('invalid_cell', 'cell must be an object with row, col and value');
  const row = cell.row;
  if (typeof row !== 'number' || !Number.isSafeInteger(row) || row < 0) {
    return tableEditFailure('invalid_row', 'cell.row must be a non-negative safe integer');
  }
  const col = cell.col;
  if (typeof col !== 'number' || !Number.isSafeInteger(col) || col < 0) {
    return tableEditFailure('invalid_col', 'cell.col must be a non-negative safe integer');
  }
  if (typeof cell.value !== 'string') {
    return tableEditFailure('invalid_value', 'cell.value must be a plain-text string');
  }
  if (hasUnpairedSurrogate(cell.value)) {
    return tableEditFailure('invalid_value', 'cell.value contains invalid Unicode');
  }
  // Bound raw decode work before normalization; legitimate 4096-scalar values
  // need at most 8192 UTF-16 code units.
  if (cell.value.length > TABLE_EDIT_MAX_VALUE_CHARS * 2) {
    return tableEditFailure('value_too_long', 'cell.value exceeds ' + TABLE_EDIT_MAX_VALUE_CHARS + ' characters');
  }
  const value = normalizeTableEditValue(cell.value);
  if (unicodeScalarLength(value) > TABLE_EDIT_MAX_VALUE_CHARS) {
    return tableEditFailure('value_too_long', 'cell.value exceeds ' + TABLE_EDIT_MAX_VALUE_CHARS + ' characters');
  }
  let previousValue: string | undefined;
  if (input.previousValue !== undefined) {
    if (typeof input.previousValue !== 'string' || hasUnpairedSurrogate(input.previousValue)) {
      return tableEditFailure('invalid_event', 'previousValue must be a valid Unicode string when present');
    }
    if (input.previousValue.length > TABLE_EDIT_MAX_VALUE_CHARS * 4) {
      return tableEditFailure('invalid_event', 'previousValue exceeds a safe diagnostic bound');
    }
    previousValue = truncateUnicodeScalars(
      normalizeTableEditValue(input.previousValue),
      TABLE_EDIT_MAX_VALUE_CHARS,
    );
  }
  let source = 'contenteditable';
  if (input.source !== undefined) {
    if (!validTableEditString(input.source, TABLE_EDIT_MAX_SOURCE_CHARS) || input.source.length === 0) {
      return tableEditFailure('invalid_event', 'source must be a bounded string without invalid Unicode/control characters');
    }
    source = input.source;
  }
  let tsMs: number | undefined;
  if (input.tsMs !== undefined) {
    if (typeof input.tsMs !== 'number' || !Number.isSafeInteger(input.tsMs) || input.tsMs < 0) {
      return tableEditFailure('invalid_event', 'tsMs must be a non-negative safe integer when present');
    }
    tsMs = input.tsMs;
  }
  return {
    ok: true,
    event: Object.freeze({
      overlayId,
      rev,
      editId,
      cell: Object.freeze({ row, col, value }),
      ...(previousValue === undefined ? {} : { previousValue }),
      source,
      ...(tsMs === undefined ? {} : { tsMs }),
    }),
  };
}

// ---------------------------------------------------------------------------
// Bounded CoW SemanticPipeBuffer
// ---------------------------------------------------------------------------

function positiveInteger(value: unknown, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new RangeError(label + ' must be a positive integer');
  }
  return value;
}

function positiveMilliseconds(value: unknown, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(label + ' must be a positive finite number');
  }
  return value;
}

/**
 * Bounded, copy-on-write semantic payload buffer with TTL expiry and generic
 * cross-window drop target bindings.
 *
 * CoW: every mutation publishes a new `SemanticPipeSnapshot` version. Older
 * snapshots stay valid and immutable; untouched payload objects keep their
 * exact reference identity across writes and evictions. Writes deep-freeze a
 * caller-independent copy, so mutating the input or trying to mutate a stored
 * payload can never alter previous snapshots.
 *
 * Eviction order is oldest write first (a rewrite refreshes recency), and a
 * payload's TTL is refreshed by a rewrite. Reads do not refresh TTL.
 */
export class SemanticPipeBuffer {
  readonly capacity: number;
  readonly ttlMs: number;

  /**
   * pipeId -> entry. Map insertion order is the oldest-write-first eviction
   * order (a rewrite deletes then re-inserts to refresh recency).
   */
  private entries = new Map<string, StoredPipeEntry>();
  /** sourceHwnd -> retained pipeIds, for O(1) closed-window eviction. */
  private entryIdsByHwnd = new Map<number, Set<string>>();
  /** targetHwnd -> active drop binding (one target per payload at most). */
  private bindings = new Map<number, SemanticPipeDropBinding>();
  private versionSeq = 0;
  private snapshotCache: SemanticPipeSnapshot | null = null;
  /** Earliest expiresAtMs of any retained entry/binding; Infinity when none can expire. */
  private nextExpiryMs = Number.POSITIVE_INFINITY;
  private lastNowMs: number | undefined;
  private readonly clock: (() => number) | undefined;

  constructor(options: SemanticPipeBufferOptions | number = {}) {
    const resolved: SemanticPipeBufferOptions = typeof options === 'number' ? { capacity: options } : options;
    this.capacity = positiveInteger(resolved.capacity, SEMANTIC_PIPE_DEFAULT_CAPACITY, 'semantic pipe capacity');
    this.ttlMs = positiveMilliseconds(resolved.ttlMs, SEMANTIC_PIPE_DEFAULT_TTL_MS, 'semantic pipe ttlMs');
    this.clock = resolved.now;
  }

  /** Monotonic relative to the last explicit nowMs; an injected clock always wins. */
  private resolveNow(nowMs?: number): number {
    let effective: number;
    if (nowMs !== undefined) {
      effective = validateFiniteNumber(nowMs, 'semantic pipe nowMs');
    } else if (this.clock !== undefined) {
      effective = validateFiniteNumber(this.clock(), 'semantic pipe clock');
    } else if (this.lastNowMs !== undefined) {
      effective = this.lastNowMs;
    } else {
      effective = Date.now();
    }
    if (this.lastNowMs === undefined || effective > this.lastNowMs) this.lastNowMs = effective;
    return effective;
  }

  private commit(): void {
    this.versionSeq += 1;
    this.snapshotCache = null;
  }

  /** Deterministic counters plus the live lazy-expiry deadline, for tests. */
  get diagnostics(): SemanticPipeDiagnostics & { readonly nextExpiryMs: number } {
    return { ...getSemanticPipeDiagnostics(), nextExpiryMs: this.nextExpiryMs };
  }

  private recomputeNextExpiry(): void {
    let next = Number.POSITIVE_INFINITY;
    for (const entry of this.entries.values()) if (entry.expiresAtMs < next) next = entry.expiresAtMs;
    for (const binding of this.bindings.values()) if (binding.expiresAtMs < next) next = binding.expiresAtMs;
    this.nextExpiryMs = next;
  }

  private indexEntry(entry: StoredPipeEntry): void {
    let ids = this.entryIdsByHwnd.get(entry.payload.sourceHwnd);
    if (ids === undefined) {
      ids = new Set<string>();
      this.entryIdsByHwnd.set(entry.payload.sourceHwnd, ids);
    }
    ids.add(entry.payload.pipeId);
  }

  private deleteEntry(pipeId: string): StoredPipeEntry | undefined {
    const entry = this.entries.get(pipeId);
    if (entry === undefined) return undefined;
    this.entries.delete(pipeId);
    const ids = this.entryIdsByHwnd.get(entry.payload.sourceHwnd);
    if (ids !== undefined) {
      ids.delete(pipeId);
      if (ids.size === 0) this.entryIdsByHwnd.delete(entry.payload.sourceHwnd);
    }
    return entry;
  }

  private deleteBindingsForPipe(pipeId: string): boolean {
    let removed = false;
    for (const [targetHwnd, binding] of this.bindings) {
      if (binding.pipeId === pipeId) {
        this.bindings.delete(targetHwnd);
        removed = true;
      }
    }
    return removed;
  }

  /** Number of retained payload entries (expired entries are pruned first). */
  get size(): number {
    this.pruneExpired(this.resolveNow());
    return this.entries.size;
  }

  get version(): number {
    return this.versionSeq;
  }

  /** Immutable current snapshot; the same object is returned until the next mutation. */
  snapshot(): SemanticPipeSnapshot {
    if (this.snapshotCache === null) {
      this.snapshotCache = Object.freeze({
        version: this.versionSeq,
        entries: Object.freeze([...this.entries.values()].map((entry) => entry.payload)),
        dropBindings: Object.freeze([...this.bindings.values()]),
      });
    }
    return this.snapshotCache;
  }

  private pruneExpired(now: number): number {
    const result = this.pruneExpiredState(now);
    if (result.changed) this.commit();
    return result.removed;
  }

  /**
   * Lazy expiry cleanup. While `now < nextExpiryMs` no retained entry or
   * binding can have expired yet, so the common hot-path call is O(1) and
   * walks no entries or bindings at all.
   */
  private pruneExpiredState(now: number): { removed: number; changed: boolean } {
    expiryPruneCalls += 1;
    if (now < this.nextExpiryMs) {
      expiryPruneShortCircuits += 1;
      return { removed: 0, changed: false };
    }
    expiryPruneScans += 1;
    let removed = 0;
    for (const [pipeId, entry] of this.entries) {
      if (now >= entry.expiresAtMs) {
        this.deleteEntry(pipeId);
        removed += 1;
      }
    }
    let bindingsChanged = false;
    for (const [targetHwnd, binding] of this.bindings) {
      if (now >= binding.expiresAtMs || !this.entries.has(binding.pipeId)) {
        this.bindings.delete(targetHwnd);
        bindingsChanged = true;
      }
    }
    this.recomputeNextExpiry();
    return { removed, changed: removed > 0 || bindingsChanged };
  }

  /** Writes an immutable copy of a payload and refreshes its TTL/recency. */
  write(payload: SemanticPipePayload, nowMs?: number): SemanticPipePayload {
    const storedPayload = cloneSemanticPipePayload(payload);
    const now = this.resolveNow(nowMs);
    // Drop any expired state (O(1) short-circuit when nothing is due yet).
    this.pruneExpiredState(now);
    // A rewrite replaces its old entry and bindings; deleting then inserting
    // at the end of the Map refreshes recency like the previous filter+append.
    if (this.entries.has(storedPayload.pipeId)) {
      this.deleteEntry(storedPayload.pipeId);
      this.deleteBindingsForPipe(storedPayload.pipeId);
    }
    const entry: StoredPipeEntry = { payload: storedPayload, storedAtMs: now, expiresAtMs: now + this.ttlMs };
    this.entries.set(storedPayload.pipeId, entry);
    this.indexEntry(entry);
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.deleteEntry(oldest.value);
      this.deleteBindingsForPipe(oldest.value);
    }
    this.recomputeNextExpiry();
    this.commit();
    return storedPayload;
  }

  /** Reads a live payload; evicts it lazily when its TTL has elapsed. */
  read(pipeId: string, nowMs?: number): SemanticPipePayload | undefined {
    if (typeof pipeId !== 'string' || pipeId.length === 0) return undefined;
    const now = this.resolveNow(nowMs);
    const entry = this.entries.get(pipeId);
    if (!entry) return undefined;
    if (now >= entry.expiresAtMs) {
      this.pruneExpired(now);
      return undefined;
    }
    return entry.payload;
  }

  /** Alias for read. */
  get(pipeId: string, nowMs?: number): SemanticPipePayload | undefined {
    return this.read(pipeId, nowMs);
  }

  has(pipeId: string, nowMs?: number): boolean {
    return this.read(pipeId, nowMs) !== undefined;
  }

  /** Frozen payload list in oldest-write-first order (expired entries pruned first). */
  list(nowMs?: number): readonly SemanticPipePayload[] {
    this.pruneExpired(this.resolveNow(nowMs));
    return [...this.entries.values()].map((entry) => entry.payload);
  }

  pipeIds(nowMs?: number): string[] {
    return this.list(nowMs).map((payload) => payload.pipeId);
  }

  /** Removes every TTL-expired payload and binding; returns the payload count removed. */
  evictExpired(nowMs?: number): number {
    return this.pruneExpired(this.resolveNow(nowMs));
  }

  /** Removes one payload by id plus its drop bindings; returns whether anything changed. */
  evict(pipeId: string): boolean {
    if (this.deleteEntry(pipeId) === undefined) return false;
    this.deleteBindingsForPipe(pipeId);
    this.recomputeNextExpiry();
    this.commit();
    return true;
  }

  /** Removes every payload and binding; returns the payload count removed. */
  clear(): number {
    const removed = this.entries.size;
    if (removed === 0 && this.bindings.size === 0) return 0;
    this.entries.clear();
    this.entryIdsByHwnd.clear();
    this.bindings.clear();
    this.recomputeNextExpiry();
    this.commit();
    return removed;
  }

  /**
   * Evicts all payloads sourced from a closed window handle and every drop
   * binding owned by it (as source or target) without touching any other
   * window's payloads or their reference identity. Returns the payload count removed.
   */
  evictHwnd(hwnd: number): number {
    const handle = validateHwnd(hwnd, 'semantic pipe evictHwnd');
    let removed = 0;
    const ids = this.entryIdsByHwnd.get(handle);
    if (ids !== undefined) {
      for (const pipeId of [...ids]) if (this.deleteEntry(pipeId) !== undefined) removed += 1;
      this.entryIdsByHwnd.delete(handle);
    }
    let bindingsChanged = false;
    for (const [targetHwnd, binding] of this.bindings) {
      if (binding.targetHwnd === handle || binding.sourceHwnd === handle || !this.entries.has(binding.pipeId)) {
        this.bindings.delete(targetHwnd);
        bindingsChanged = true;
      }
    }
    if (removed === 0 && !bindingsChanged) return 0;
    this.recomputeNextExpiry();
    this.commit();
    return removed;
  }

  /** Binds the latest live payload as the drop payload for targetHwnd. */
  bindDropTarget(pipeId: string, targetHwnd: number, options: SemanticPipeDropOptions = {}): SemanticPipeDropBinding {
    const handle = validateHwnd(targetHwnd, 'semantic pipe drop targetHwnd');
    const now = this.resolveNow(options.nowMs);
    const targetBounds = options.targetBounds === undefined
      ? undefined
      : cloneFrozenJson(validateBounds(options.targetBounds, 'semantic pipe drop targetBounds'), 'semantic pipe drop targetBounds');
    this.pruneExpired(now);
    const entry = this.entries.get(pipeId);
    if (!entry) throw new Error('unknown or expired semantic pipe payload: ' + String(pipeId));
    const binding: SemanticPipeDropBinding = Object.freeze({
      pipeId: entry.payload.pipeId,
      sourceHwnd: entry.payload.sourceHwnd,
      targetHwnd: handle,
      ...(targetBounds === undefined ? {} : { targetBounds }),
      boundAtMs: now,
      expiresAtMs: Math.min(now + this.ttlMs, entry.expiresAtMs),
    });
    // One active drop binding per target window and one target per payload.
    for (const [candidateTarget, candidate] of this.bindings) {
      if (candidateTarget === handle || candidate.pipeId === pipeId) this.bindings.delete(candidateTarget);
    }
    this.bindings.set(handle, binding);
    this.recomputeNextExpiry();
    this.commit();
    return binding;
  }

  /** Alias for bindDropTarget. */
  bindDrop(pipeId: string, targetHwnd: number, options: SemanticPipeDropOptions = {}): SemanticPipeDropBinding {
    return this.bindDropTarget(pipeId, targetHwnd, options);
  }

  /** Reads the active drop for a target window, including its immutable payload. */
  readDropTarget(targetHwnd: number, nowMs?: number): SemanticPipeDrop | undefined {
    const handle = validateHwnd(targetHwnd, 'semantic pipe drop targetHwnd');
    const now = this.resolveNow(nowMs);
    this.pruneExpired(now);
    const binding = this.bindings.get(handle);
    if (!binding) return undefined;
    const entry = this.entries.get(binding.pipeId);
    if (!entry) {
      this.bindings.delete(handle);
      this.recomputeNextExpiry();
      this.commit();
      return undefined;
    }
    return Object.freeze({ ...binding, payload: entry.payload });
  }

  /** Alias for readDropTarget. */
  readDrop(targetHwnd: number, nowMs?: number): SemanticPipeDrop | undefined {
    return this.readDropTarget(targetHwnd, nowMs);
  }

  /** Removes the drop binding for a target window; returns whether one existed. */
  unbindDropTarget(targetHwnd: number): boolean {
    const handle = validateHwnd(targetHwnd, 'semantic pipe drop targetHwnd');
    if (!this.bindings.delete(handle)) return false;
    this.recomputeNextExpiry();
    this.commit();
    return true;
  }

  /** Alias for unbindDropTarget. */
  unbindDrop(targetHwnd: number): boolean {
    return this.unbindDropTarget(targetHwnd);
  }

  /** Current immutable drop bindings (expired bindings/payloads are pruned first). */
  dropBindings(nowMs?: number): readonly SemanticPipeDropBinding[] {
    this.pruneExpired(this.resolveNow(nowMs));
    return this.snapshot().dropBindings;
  }

  /** Lossless structured JSON projection of one live payload. */
  toStructuredJson(pipeId: string, nowMs?: number): string | undefined {
    const payload = this.read(pipeId, nowMs);
    return payload === undefined ? undefined : toStructuredJson(payload);
  }

  /** Schema-aware plain text projection of one live payload. */
  toPlainText(pipeId: string, nowMs?: number): string | undefined {
    const payload = this.read(pipeId, nowMs);
    return payload === undefined ? undefined : toPlainText(payload);
  }

  /** Paint upsert projection of one live payload. */
  toOverlayPatch(pipeId: string, options: SemanticPipeOverlayOptions = {}): SemanticPipeOverlayPatch | undefined {
    const payload = this.read(pipeId, options.nowMs);
    return payload === undefined ? undefined : toOverlayPatch(payload, options);
  }

  /**
   * Convenience: project the payload bound to targetHwnd's drop, using the
   * binding's targetBounds as the overlay rect when no explicit rect is given.
   */
  toDropOverlayPatch(targetHwnd: number, options: SemanticPipeOverlayOptions = {}): SemanticPipeOverlayPatch | undefined {
    const drop = this.readDropTarget(targetHwnd, options.nowMs);
    if (drop === undefined) return undefined;
    const rect = options.rect ?? drop.targetBounds;
    return toOverlayPatch(drop.payload, {
      ...options,
      targetHwnd: options.targetHwnd ?? targetHwnd,
      ...(rect === undefined ? {} : { rect }),
    });
  }
}
