import type { RecallEntry, RecallQuery, Rect, TimestampMs } from './types.js';

export interface RecallLedger {
  append(input: {
    readonly ts: TimestampMs;
    readonly kind: string;
    readonly text: string;
    readonly region?: Rect;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }): RecallEntry;
  query(q: RecallQuery): readonly RecallEntry[];
  /** Additive pure ViewSpec view over raw records; existing query() semantics are unchanged. */
  queryView?(view: ViewSpec): readonly RecallEntry[];
  clear(): void;
  close(): void;
}

const HAN_CHAR = /^\p{Script=Han}$/u;
const HAN_SHORT_QUERY = /^\p{Script=Han}{1,2}$/u;
const HAN_ONLY_QUERY = /^\p{Script=Han}+$/u;

/** Han unigram/bigram keys for the 1-2 char Chinese inverted index. */
const recallQueryGrams = (text: string): string[] => {
  const chars = Array.from(text);
  const grams = new Set<string>();
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    if (!HAN_CHAR.test(ch)) continue;
    grams.add(ch);
    const next = chars[i + 1];
    if (next !== undefined && HAN_CHAR.test(next)) grams.add(ch + next);
  }
  return Array.from(grams);
};

export const RECALL_QUERY_DEFAULT_LIMIT = 50;
export const RECALL_QUERY_MAX_LIMIT = 1000;
export const RECALL_QUERY_MAX_TEXT_CHARS = 256;
const RECALL_QUERY_MAX_OFFSET = 1_000_000;
/** Shared fail-closed result: zero matches never allocates a fresh array. */
const EMPTY_RECALL_QUERY_RESULT: readonly RecallEntry[] = Object.freeze([]);

export interface NormalizedRecallQuery {
  readonly text?: string;
  readonly kind?: string;
  readonly sinceTs?: number;
  readonly untilTs?: number;
  readonly limit: number;
  readonly offset: number;
}

/**
 * #114 fail-closed normalization for a RecallQuery. Returns null when the query is
 * malformed (non-finite/reversed time window, non-numeric/negative limit, blank or
 * over-long text, non-string/over-long kind, invalid offset) so callers can return
 * the shared empty result without touching SQLite/indexes. Valid limits are clamped
 * to the 1..1000 range; negative offsets clamp to 0. Blank kind is treated as a
 * missing (unfiltered) kind, preserving the old `!q.kind` behavior.
 */
export function normalizeRecallQuery(q: RecallQuery): NormalizedRecallQuery | null {
  if (q === null || typeof q !== 'object' || Array.isArray(q)) return null;
  const raw = q as unknown as Record<string, unknown>;
  const since = raw.sinceTs;
  const until = raw.untilTs;
  if (since !== undefined && (typeof since !== 'number' || !Number.isFinite(since))) return null;
  if (until !== undefined && (typeof until !== 'number' || !Number.isFinite(until))) return null;
  if (since !== undefined && until !== undefined && (since as number) > (until as number)) return null;

  let text: string | undefined;
  if (raw.text !== undefined) {
    if (typeof raw.text !== 'string') return null;
    text = raw.text.trim();
    if (text.length === 0 || text.length > RECALL_QUERY_MAX_TEXT_CHARS) return null;
  }

  let kind: string | undefined;
  if (raw.kind !== undefined) {
    if (typeof raw.kind !== 'string') return null;
    const trimmedKind = raw.kind.trim();
    if (trimmedKind.length > 128) return null;
    if (trimmedKind.length > 0) kind = trimmedKind;
  }

  let limit = RECALL_QUERY_DEFAULT_LIMIT;
  if (raw.limit !== undefined) {
    if (typeof raw.limit !== 'number' || Number.isNaN(raw.limit)) return null;
    if (raw.limit === 0) return null;
    if (raw.limit < 0) return null;
    limit = Number.isFinite(raw.limit)
      ? Math.min(RECALL_QUERY_MAX_LIMIT, Math.max(1, Math.floor(raw.limit)))
      : RECALL_QUERY_MAX_LIMIT;
  }

  let offset = 0;
  if (raw.offset !== undefined) {
    if (typeof raw.offset !== 'number' || !Number.isFinite(raw.offset)) return null;
    offset = Math.max(0, Math.floor(raw.offset));
    if (offset > RECALL_QUERY_MAX_OFFSET) return null;
  }
  return {
    ...(text !== undefined ? { text } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(since !== undefined ? { sinceTs: since as number } : {}),
    ...(until !== undefined ? { untilTs: until as number } : {}),
    limit,
    offset,
  };
}



/* ------------------------------------------------------------------------- *
 * Mnemon Gap #1: pure ViewSpec (Core / Source / Strategy) + effective
 * importance half-life ranking over raw recall records.
 *
 * Core: existing RecallQuery matching/pagination plus a candidate budget.
 * Source: kind allow-list and optional raw field projection.
 * Strategy: deterministic recency or effective-importance ordering.
 *
 * Mnemon's effective-importance formula is used verbatim by default:
 *   EI = baseWeight(importance 1..5)
 *        * max(1, log(1 + accessCount))
 *        * 0.5 ^ (ageSinceLastAccess / halfLife)
 *        * (1 + 0.1 * min(edgeCount, 5))
 * Metadata may supply importance/salience/accessCount/lastAccessedAt/edgeCount;
 * no wall clock is read. Without a strategy nowTs, ranking uses the newest
 * candidate timestamp as the deterministic reference time.
 * ------------------------------------------------------------------------- */

export const RECALL_VIEW_SPEC_VERSION = 1 as const;
export const RECALL_VIEW_DEFAULT_CANDIDATE_LIMIT = RECALL_QUERY_MAX_LIMIT;
export const RECALL_VIEW_MAX_CANDIDATES = RECALL_QUERY_MAX_LIMIT;
export const RECALL_VIEW_DEFAULT_HALF_LIFE_MS = 30 * 24 * 60 * 60 * 1000;
export const RECALL_VIEW_DEFAULT_IMPORTANCE = 3;
export const RECALL_VIEW_EDGE_BONUS_CAP = 5;
export const RECALL_VIEW_DEFAULT_EDGE_WEIGHT = 0.1;
export const RECALL_VIEW_MAX_SOURCE_KINDS = 64;
export const RECALL_VIEW_BASE_IMPORTANCE_WEIGHTS: Readonly<Record<number, number>> = Object.freeze({
  1: 0.15,
  2: 0.3,
  3: 0.5,
  4: 0.8,
  5: 1,
});

export type RecallViewRanking = 'recency' | 'effective-importance';

export interface ViewSpecCore {
  /** Existing raw recall filters and requested page (normalized via normalizeRecallQuery). */
  readonly query?: RecallQuery;
  /** Maximum recency-ordered candidates to rank/evaluate (default 1000, capped 1000). */
  readonly candidateLimit?: number;
}

export interface ViewSpecSource {
  /** Restrict to these raw recall_entries.kind values; empty/omitted = all kinds. */
  readonly kinds?: readonly string[];
  /** Keep raw metadata in projected entries (default true; false omits the field). */
  readonly includeMetadata?: boolean;
  /** Keep raw region geometry in projected entries (default true; false omits it). */
  readonly includeRegion?: boolean;
}

export interface ViewSpecStrategy {
  /** 'recency' is the existing query order; 'effective-importance' enables decay ranking. */
  readonly ranking?: RecallViewRanking;
  /** Half-life for 0.5 ^ (age/halfLife); default 30 days. Must be finite and > 0. */
  readonly halfLifeMs?: number;
  /** Deterministic reference timestamp for decay. Omitted -> newest candidate ts. */
  readonly nowTs?: number;
  /** Importance level used when an entry does not carry valid metadata.importance (1..5). */
  readonly defaultImportance?: number;
  /** Multiplier applied to the base salience (default 1). */
  readonly salienceWeight?: number;
  /** Multiplier inside max(1, log1p(accessCount) * accessWeight) (default 1). */
  readonly accessWeight?: number;
  /** Access reinforcement on/off (default true). */
  readonly accessReinforcement?: boolean;
  /** Apply half-life time decay on/off (default true). */
  readonly decay?: boolean;
  /** Per-edge bonus inside 1 + min(edgeCount, 5) * edgeWeight (default 0.1). */
  readonly edgeWeight?: number;
  /** Graph edge bonus on/off (default true). */
  readonly edgeReinforcement?: boolean;
}

/** Pure, serializable view specification: Core / Source / Strategy. */
export interface ViewSpec {
  readonly version?: typeof RECALL_VIEW_SPEC_VERSION;
  readonly core?: ViewSpecCore;
  readonly source?: ViewSpecSource;
  readonly strategy?: ViewSpecStrategy;
}

export interface NormalizedViewSpecCore {
  readonly query: NormalizedRecallQuery;
  readonly candidateLimit: number;
}

export interface NormalizedViewSpecSource {
  readonly kinds: readonly string[];
  readonly includeMetadata: boolean;
  readonly includeRegion: boolean;
}

export interface NormalizedViewSpecStrategy {
  readonly ranking: RecallViewRanking;
  readonly halfLifeMs: number;
  readonly nowTs?: number;
  readonly defaultImportance: number;
  readonly salienceWeight: number;
  readonly accessWeight: number;
  readonly accessReinforcement: boolean;
  readonly decay: boolean;
  readonly edgeWeight: number;
  readonly edgeReinforcement: boolean;
}

export interface NormalizedViewSpec {
  readonly version: typeof RECALL_VIEW_SPEC_VERSION;
  readonly core: NormalizedViewSpecCore;
  readonly source: NormalizedViewSpecSource;
  readonly strategy: NormalizedViewSpecStrategy;
}

/** Fail-closed pure normalization for a ViewSpec; null means invalid input. */
export function normalizeViewSpec(input: ViewSpec | null | undefined = {}): NormalizedViewSpec | null {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
  const raw = input as unknown as Record<string, unknown>;
  if (raw.version !== undefined && raw.version !== RECALL_VIEW_SPEC_VERSION) return null;

  const rawCore = raw.core === undefined ? {} : raw.core;
  if (rawCore === null || typeof rawCore !== 'object' || Array.isArray(rawCore)) return null;
  const coreRecord = rawCore as Record<string, unknown>;
  const rawQuery = coreRecord.query;
  if (rawQuery !== undefined && (rawQuery === null || typeof rawQuery !== 'object' || Array.isArray(rawQuery))) return null;
  const normalizedQuery = normalizeRecallQuery((rawQuery ?? {}) as RecallQuery);
  if (normalizedQuery === null) return null;
  let candidateLimit = RECALL_VIEW_DEFAULT_CANDIDATE_LIMIT;
  const rawCandidateLimit = coreRecord.candidateLimit;
  if (rawCandidateLimit !== undefined) {
    if (typeof rawCandidateLimit !== 'number' || Number.isNaN(rawCandidateLimit) || rawCandidateLimit <= 0) return null;
    candidateLimit = Number.isFinite(rawCandidateLimit)
      ? Math.min(RECALL_VIEW_MAX_CANDIDATES, Math.max(1, Math.floor(rawCandidateLimit)))
      : RECALL_VIEW_MAX_CANDIDATES;
  }

  const rawSource = raw.source === undefined ? {} : raw.source;
  if (rawSource === null || typeof rawSource !== 'object' || Array.isArray(rawSource)) return null;
  const sourceRecord = rawSource as Record<string, unknown>;
  const kinds: string[] = [];
  if (sourceRecord.kinds !== undefined) {
    if (!Array.isArray(sourceRecord.kinds)) return null;
    const seen = new Set<string>();
    for (const rawKind of sourceRecord.kinds) {
      if (typeof rawKind !== 'string') return null;
      const kind = rawKind.trim();
      if (kind.length === 0) continue;
      if (kind.length > 128) return null;
      if (seen.has(kind)) continue;
      seen.add(kind);
      kinds.push(kind);
      if (kinds.length > RECALL_VIEW_MAX_SOURCE_KINDS) return null;
    }
  }
  if (sourceRecord.includeMetadata !== undefined && typeof sourceRecord.includeMetadata !== 'boolean') return null;
  if (sourceRecord.includeRegion !== undefined && typeof sourceRecord.includeRegion !== 'boolean') return null;
  const includeMetadata = sourceRecord.includeMetadata !== false;
  const includeRegion = sourceRecord.includeRegion !== false;

  const rawStrategy = raw.strategy === undefined ? {} : raw.strategy;
  if (rawStrategy === null || typeof rawStrategy !== 'object' || Array.isArray(rawStrategy)) return null;
  const strategyRecord = rawStrategy as Record<string, unknown>;
  const ranking = strategyRecord.ranking === undefined ? 'recency' : strategyRecord.ranking;
  if (ranking !== 'recency' && ranking !== 'effective-importance') return null;

  let halfLifeMs = RECALL_VIEW_DEFAULT_HALF_LIFE_MS;
  if (strategyRecord.halfLifeMs !== undefined) {
    if (typeof strategyRecord.halfLifeMs !== 'number' || !Number.isFinite(strategyRecord.halfLifeMs) || strategyRecord.halfLifeMs <= 0) return null;
    halfLifeMs = strategyRecord.halfLifeMs;
  }
  let nowTs: number | undefined;
  if (strategyRecord.nowTs !== undefined) {
    if (typeof strategyRecord.nowTs !== 'number' || !Number.isFinite(strategyRecord.nowTs)) return null;
    nowTs = strategyRecord.nowTs;
  }
  let defaultImportance = RECALL_VIEW_DEFAULT_IMPORTANCE;
  if (strategyRecord.defaultImportance !== undefined) {
    if (typeof strategyRecord.defaultImportance !== 'number'
      || !Number.isInteger(strategyRecord.defaultImportance)
      || strategyRecord.defaultImportance < 1
      || strategyRecord.defaultImportance > 5) return null;
    defaultImportance = strategyRecord.defaultImportance;
  }
  const readNonNegative = (value: unknown, fallback: number): number | null => {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
    return value;
  };
  const salienceWeight = readNonNegative(strategyRecord.salienceWeight, 1);
  if (salienceWeight === null) return null;
  const accessWeight = readNonNegative(strategyRecord.accessWeight, 1);
  if (accessWeight === null) return null;
  const edgeWeight = readNonNegative(strategyRecord.edgeWeight, RECALL_VIEW_DEFAULT_EDGE_WEIGHT);
  if (edgeWeight === null) return null;
  if (strategyRecord.accessReinforcement !== undefined && typeof strategyRecord.accessReinforcement !== 'boolean') return null;
  if (strategyRecord.edgeReinforcement !== undefined && typeof strategyRecord.edgeReinforcement !== 'boolean') return null;
  if (strategyRecord.decay !== undefined && typeof strategyRecord.decay !== 'boolean') return null;

  return {
    version: RECALL_VIEW_SPEC_VERSION,
    core: { query: normalizedQuery, candidateLimit },
    source: { kinds, includeMetadata, includeRegion },
    strategy: {
      ranking,
      halfLifeMs,
      ...(nowTs !== undefined ? { nowTs } : {}),
      defaultImportance,
      salienceWeight,
      accessWeight,
      accessReinforcement: strategyRecord.accessReinforcement !== false,
      decay: strategyRecord.decay !== false,
      edgeWeight,
      edgeReinforcement: strategyRecord.edgeReinforcement !== false,
    },
  };
}

/** Pure composition helper: validates defaults and returns the normalized ViewSpec. */
export function createViewSpec(input: ViewSpec = {}): NormalizedViewSpec {
  const normalized = normalizeViewSpec(input);
  if (normalized === null) throw new RangeError('invalid recall ViewSpec');
  return normalized;
}

export const DEFAULT_RECALL_VIEW_SPEC: NormalizedViewSpec = createViewSpec();

function normalizeRecallStrategy(strategy: ViewSpecStrategy | undefined): NormalizedViewSpecStrategy | null {
  const normalized = normalizeViewSpec(strategy === undefined ? {} : { strategy });
  return normalized === null ? null : normalized.strategy;
}

function compareRecallRecency(a: RecallEntry, b: RecallEntry): number {
  if (a.ts !== b.ts) return b.ts - a.ts;
  return b.id - a.id;
}

function recallMetadataRecord(entry: RecallEntry): Record<string, unknown> {
  const metadata = entry.metadata;
  return metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata)
    ? metadata as Record<string, unknown>
    : {};
}

function readRecallMetadataNumber(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim().length > 0 && Number.isFinite(Number(value.trim()))) return Number(value.trim());
  }
  return undefined;
}

function readRecallMetadataTimestamp(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim().length > 0) {
      const trimmed = value.trim();
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric)) return numeric;
      const parsed = Date.parse(trimmed);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function readRecallMetadataImportance(record: Record<string, unknown>): number | undefined {
  const numeric = readRecallMetadataNumber(record, ['importance']);
  if (numeric !== undefined) {
    const rounded = Math.round(numeric);
    if (rounded >= 1 && rounded <= 5) return rounded;
    return undefined;
  }
  const raw = record.importance;
  if (typeof raw !== 'string') return undefined;
  switch (raw.trim().toLowerCase()) {
    case 'critical': return 5;
    case 'high': return 4;
    case 'normal':
    case 'medium': return 3;
    case 'low': return 2;
    case 'minimal': return 1;
    default: return undefined;
  }
}

export interface RecallImportanceSignals {
  readonly importance: number;
  readonly accessCount: number;
  readonly lastAccessedAt: number;
  readonly edgeCount: number;
  /** Optional explicit 0..1 base salience override (metadata.salience). */
  readonly salience?: number;
}

/** Extract pure importance inputs from raw metadata without reading a clock. */
export function extractRecallImportanceSignals(
  entry: RecallEntry,
  strategy: ViewSpecStrategy = {},
): RecallImportanceSignals {
  const normalized = normalizeRecallStrategy(strategy);
  if (normalized === null) throw new RangeError('invalid recall ViewSpec strategy');
  const record = recallMetadataRecord(entry);
  const importance = readRecallMetadataImportance(record) ?? normalized.defaultImportance;
  const accessRaw = readRecallMetadataNumber(record, ['accessCount', 'access_count', 'accesses']);
  const accessCount = accessRaw === undefined ? 0 : Math.min(1_000_000, Math.max(0, Math.floor(accessRaw)));
  const lastAccessedAt = readRecallMetadataTimestamp(record, ['lastAccessedAt', 'last_accessed_at', 'lastAccessTs']) ?? entry.ts;
  let edgeCount = readRecallMetadataNumber(record, ['edgeCount', 'edge_count', 'degree']);
  const rawEdges = record.edges;
  if (edgeCount === undefined && Array.isArray(rawEdges)) edgeCount = rawEdges.length;
  if (edgeCount === undefined && typeof rawEdges === 'number' && Number.isFinite(rawEdges)) edgeCount = rawEdges;
  const edge = edgeCount === undefined ? 0 : Math.max(0, Math.floor(edgeCount));
  const rawSalience = record.salience;
  let salience: number | undefined;
  if (typeof rawSalience === 'number' && Number.isFinite(rawSalience) && rawSalience >= 0) {
    salience = Math.min(1, rawSalience);
  }
  return {
    importance,
    accessCount,
    lastAccessedAt,
    edgeCount: Math.min(RECALL_VIEW_EDGE_BONUS_CAP, edge),
    ...(salience !== undefined ? { salience } : {}),
  };
}

export interface RecallEffectiveImportance {
  readonly effectiveImportance: number;
  readonly baseImportanceWeight: number;
  readonly baseSalience: number;
  readonly salience: number;
  readonly accessFactor: number;
  readonly decayFactor: number;
  readonly edgeFactor: number;
  readonly ageMs: number;
  readonly referenceTs: number;
  readonly importance: number;
  readonly accessCount: number;
  readonly lastAccessedAt: number;
  readonly edgeCount: number;
}

function computeEffectiveImportanceResolved(
  entry: RecallEntry,
  strategy: NormalizedViewSpecStrategy,
  referenceTsOverride?: number,
): RecallEffectiveImportance {
  const signals = extractRecallImportanceSignals(entry, strategy);
  const referenceTs = referenceTsOverride ?? strategy.nowTs ?? entry.ts;
  const baseImportanceWeight = RECALL_VIEW_BASE_IMPORTANCE_WEIGHTS[signals.importance] ?? RECALL_VIEW_BASE_IMPORTANCE_WEIGHTS[3]!;
  const baseSalience = signals.salience !== undefined ? signals.salience : baseImportanceWeight;
  const salience = baseSalience * strategy.salienceWeight;
  const accessFactor = strategy.accessReinforcement
    ? Math.max(1, Math.log1p(signals.accessCount) * strategy.accessWeight)
    : 1;
  const ageMs = Math.max(0, referenceTs - signals.lastAccessedAt);
  const decayFactor = strategy.decay ? Math.pow(0.5, ageMs / strategy.halfLifeMs) : 1;
  const edgeFactor = strategy.edgeReinforcement
    ? 1 + Math.min(RECALL_VIEW_EDGE_BONUS_CAP, signals.edgeCount) * strategy.edgeWeight
    : 1;
  return {
    effectiveImportance: salience * accessFactor * decayFactor * edgeFactor,
    baseImportanceWeight,
    baseSalience,
    salience,
    accessFactor,
    decayFactor,
    edgeFactor,
    ageMs,
    referenceTs,
    importance: signals.importance,
    accessCount: signals.accessCount,
    lastAccessedAt: signals.lastAccessedAt,
    edgeCount: signals.edgeCount,
  };
}

/** Deterministic EI detail (pure; explicit nowTs avoids any wall-clock read). */
export function computeEffectiveImportance(
  entry: RecallEntry,
  strategy: ViewSpecStrategy = {},
): RecallEffectiveImportance {
  const normalized = normalizeRecallStrategy(strategy);
  if (normalized === null) throw new RangeError('invalid recall ViewSpec strategy');
  return computeEffectiveImportanceResolved(entry, normalized);
}

/**
 * Rank raw records by effective importance descending, then recency/id for ties.
 * When strategy.nowTs is omitted the newest candidate ts is the reference time.
 */
export function rankRecallEntriesByEffectiveImportance(
  entries: readonly RecallEntry[],
  strategy: ViewSpecStrategy = {},
): readonly RecallEntry[] {
  const normalized = normalizeRecallStrategy(strategy);
  if (normalized === null) throw new RangeError('invalid recall ViewSpec strategy');
  if (entries.length === 0) return EMPTY_RECALL_QUERY_RESULT;
  let newestTs = entries[0]!.ts;
  for (const entry of entries) if (entry.ts > newestTs) newestTs = entry.ts;
  const referenceTs = normalized.nowTs ?? newestTs;
  const scored = entries.map((entry) => ({
    entry,
    score: computeEffectiveImportanceResolved(entry, normalized, referenceTs).effectiveImportance,
  }));
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score > a.score ? 1 : -1;
    return compareRecallRecency(a.entry, b.entry);
  });
  return scored.map(({ entry }) => entry);
}

function recallEntryMatchesNormalizedQuery(entry: RecallEntry, query: NormalizedRecallQuery): boolean {
  if (query.kind !== undefined && entry.kind !== query.kind) return false;
  if (query.sinceTs !== undefined && entry.ts < query.sinceTs) return false;
  if (query.untilTs !== undefined && entry.ts > query.untilTs) return false;
  const needle = query.text?.toLowerCase();
  if (needle !== undefined && !entry.text.toLowerCase().includes(needle)) return false;
  return true;
}

function projectRecallViewEntry(entry: RecallEntry, source: NormalizedViewSpecSource): RecallEntry {
  if (source.includeMetadata && source.includeRegion && source.kinds.length === 0) return entry;
  return {
    id: entry.id,
    ts: entry.ts,
    kind: entry.kind,
    text: entry.text,
    ...(source.includeRegion && entry.region !== undefined ? { region: entry.region } : {}),
    ...(source.includeMetadata && entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
  };
}

function finishRecallViewCandidates(
  candidates: readonly RecallEntry[],
  resolved: NormalizedViewSpec,
): readonly RecallEntry[] {
  if (candidates.length === 0) return EMPTY_RECALL_QUERY_RESULT;
  let ordered: readonly RecallEntry[];
  if (resolved.strategy.ranking === 'effective-importance') {
    let newestTs = candidates[0]!.ts;
    for (const candidate of candidates) if (candidate.ts > newestTs) newestTs = candidate.ts;
    const referenceTs = resolved.strategy.nowTs ?? newestTs;
    const scored = candidates.map((entry) => ({
      entry,
      score: computeEffectiveImportanceResolved(entry, resolved.strategy, referenceTs).effectiveImportance,
    }));
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score > a.score ? 1 : -1;
      return compareRecallRecency(a.entry, b.entry);
    });
    ordered = scored.map(({ entry }) => entry);
  } else {
    ordered = [...candidates].sort(compareRecallRecency);
  }
  const page = ordered.slice(resolved.core.query.offset, resolved.core.query.offset + resolved.core.query.limit);
  if (page.length === 0) return EMPTY_RECALL_QUERY_RESULT;
  return page.map((entry) => projectRecallViewEntry(entry, resolved.source));
}

/**
 * Pure ViewSpec evaluator over an arbitrary raw record snapshot. Applies Core
 * query filters, Source kind allow-list and projection, then Strategy ordering
 * and paging over a recency-bounded candidate set. No wall clock is read.
 */
export function evaluateRecallView(
  entries: readonly RecallEntry[],
  spec: ViewSpec = {},
): readonly RecallEntry[] {
  const resolved = normalizeViewSpec(spec);
  if (resolved === null) return EMPTY_RECALL_QUERY_RESULT;
  if (entries.length === 0) return EMPTY_RECALL_QUERY_RESULT;
  const kindSet = resolved.source.kinds.length === 0 ? null : new Set(resolved.source.kinds);
  const candidates = entries
    .filter((entry) => recallEntryMatchesNormalizedQuery(entry, resolved.core.query))
    .filter((entry) => kindSet === null || kindSet.has(entry.kind))
    .slice()
    .sort(compareRecallRecency)
    .slice(0, resolved.core.candidateLimit);
  return finishRecallViewCandidates(candidates, resolved);
}

/**
 * Query a ledger through a pure ViewSpec candidate (existing query() is left
 * byte-for-byte unchanged). Candidate retrieval is bounded by candidateLimit;
 * source kind filters are pushed down per-kind when needed for completeness.
 */
export function queryRecallView(
  ledger: RecallLedger,
  spec: ViewSpec = {},
): readonly RecallEntry[] {
  const resolved = normalizeViewSpec(spec);
  if (resolved === null) return EMPTY_RECALL_QUERY_RESULT;
  const query = resolved.core.query;
  const sourceKinds = resolved.source.kinds;
  if (sourceKinds.length > 0 && query.kind !== undefined && !sourceKinds.includes(query.kind)) {
    return EMPTY_RECALL_QUERY_RESULT;
  }
  const fetchKinds = sourceKinds.length > 0 ? [...sourceKinds] : query.kind !== undefined ? [query.kind] : [];
  const candidateQuery: RecallQuery = {
    ...query,
    limit: resolved.core.candidateLimit,
    offset: 0,
  };
  let candidates: RecallEntry[];
  if (fetchKinds.length === 0) {
    candidates = [...ledger.query(candidateQuery)];
  } else {
    const byId = new Map<number, RecallEntry>();
    for (const kind of fetchKinds) {
      for (const entry of ledger.query({ ...candidateQuery, kind })) byId.set(entry.id, entry);
    }
    candidates = [...byId.values()].sort(compareRecallRecency).slice(0, resolved.core.candidateLimit);
  }
  if (candidates.length === 0) return EMPTY_RECALL_QUERY_RESULT;
  if (sourceKinds.length > 0) {
    const kindSet = new Set(sourceKinds);
    candidates = candidates.filter((entry) => kindSet.has(entry.kind));
  }
  return finishRecallViewCandidates(candidates, resolved);
}

/** Fast in-memory RecallLedger for tests and ephemeral sessions. */
export class InMemoryRecallLedger implements RecallLedger {
  private readonly entries: RecallEntry[] = [];
  private nextId = 1;
  private closed = false;

  constructor(private readonly maxEntries = 10_000) {
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new Error(`maxEntries must be a positive integer, got ${maxEntries}`);
    }
  }

  append(input: {
    readonly ts: TimestampMs;
    readonly kind: string;
    readonly text: string;
    readonly region?: Rect;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }): RecallEntry {
    if (this.closed) throw new Error('RecallLedger is closed');
    const entry: RecallEntry = {
      id: this.nextId++,
      ts: input.ts,
      kind: input.kind,
      text: input.text,
      ...(input.region ? { region: input.region } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };
    this.entries.push(entry);
    // Bounded ring (issue #92/#111): ephemeral sessions previously grew the ledger
    // without limit for the whole process lifetime.
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
    return entry;
  }

  query(q: RecallQuery): readonly RecallEntry[] {
    const normalized = normalizeRecallQuery(q);
    if (normalized === null) return EMPTY_RECALL_QUERY_RESULT;
    const needle = normalized.text?.toLowerCase();
    const limit = normalized.limit;
    const offset = normalized.offset;
    const out: RecallEntry[] = [];
    let skipped = 0;
    for (let i = this.entries.length - 1; i >= 0 && out.length < limit; i -= 1) {
      const e = this.entries[i]!;
      if (normalized.kind !== undefined && e.kind !== normalized.kind) continue;
      if (normalized.sinceTs !== undefined && e.ts < normalized.sinceTs) continue;
      if (normalized.untilTs !== undefined && e.ts > normalized.untilTs) continue;
      if (needle && !e.text.toLowerCase().includes(needle)) continue;
      if (skipped < offset) {
        skipped += 1;
        continue;
      }
      out.push(e);
    }
    return out.length === 0 ? EMPTY_RECALL_QUERY_RESULT : out;
  }

  queryView(view: ViewSpec): readonly RecallEntry[] {
    if (this.closed) throw new Error('RecallLedger is closed');
    return queryRecallView(this, view);
  }

  clear(): void {
    this.entries.length = 0;
  }

  close(): void {
    this.closed = true;
  }
}

/**
 * Durable SQLite RecallLedger backed by Node 22+ `node:sqlite`.
 * Uses standard WAL + busy_timeout (no EXCLUSIVE lock) and an FTS5 trigram index,
 * so there are zero hand-rolled PID lockfiles or TOCTOU cross-process lock races
 * and concurrent MCP clients wait briefly instead of failing with SQLITE_BUSY.
 */
export async function openSqliteRecallLedger(dbPath: string): Promise<RecallLedger> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  let shortIndexReady = true;
  try {
    // Tokenizer migration (issue #89): a pre-existing unicode61 FTS table makes
    // CREATE IF NOT EXISTS a silent no-op, leaving CJK recall blind. Detect the
    // legacy table by its SQL text and rebuild it empty — recall entries are
    // re-indexed below via the trigger path on next append; the rebuild is a
    // one-time cost.
    let migratedFromLegacy = false;
    try {
      const existing = db.prepare(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='recall_entries_fts'",
      ).get() as { sql?: string } | undefined;
      if (existing?.sql && !existing.sql.includes('trigram')) {
        db.exec('DROP TABLE IF EXISTS recall_entries_fts;');
        migratedFromLegacy = true;
        try {
          db.exec("DELETE FROM sqlite_sequence WHERE name = 'recall_entries_fts';");
        } catch {
          // sqlite_sequence may not exist on a fresh/empty database.
        }
      }
    } catch {
      // Probe failure must never block startup.
    }
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      -- Standard WAL concurrency (issue #89 P0): locking_mode=EXCLUSIVE made
      -- concurrent MCP clients crash with SQLITE_BUSY; WAL + busy_timeout gives
      -- cross-process readers/writers snapshot isolation with bounded waiting.
      PRAGMA busy_timeout = 5000;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS recall_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        region_json TEXT,
        metadata_json TEXT
      );
      -- Recall ordering index (issue #92/#111): kind-filtered queries sorted by
      -- (ts DESC, id DESC) previously scanned the whole table.
      CREATE INDEX IF NOT EXISTS recall_entries_kind_ts_id ON recall_entries(kind, ts DESC, id DESC);
      CREATE INDEX IF NOT EXISTS recall_entries_ts_id ON recall_entries(ts DESC, id DESC);
      -- trigram tokenizer (issue #89 P1): unicode61 never segments Chinese, so
      -- recall was blind to CJK keywords; trigram matches CJK substrings.
      CREATE VIRTUAL TABLE IF NOT EXISTS recall_entries_fts USING fts5(
        text,
        content='recall_entries',
        content_rowid='id',
        tokenize='trigram'
      );
      CREATE TRIGGER IF NOT EXISTS recall_entries_ai AFTER INSERT ON recall_entries BEGIN
        INSERT INTO recall_entries_fts(rowid, text) VALUES (new.id, new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS recall_entries_ad AFTER DELETE ON recall_entries BEGIN
        INSERT INTO recall_entries_fts(recall_entries_fts, rowid, text) VALUES ('delete', old.id, old.text);
      END;
      -- Short-query inverted index (issue #147 proposal 23): an FTS5 trigram
      -- cannot match 1-2 character CJK keywords such as 公式/微信, which had to
      -- fall back to a full-table LIKE scan. Index unique Han unigrams and
      -- bigrams per entry so short queries are a targeted index lookup.
      CREATE TABLE IF NOT EXISTS recall_entries_grams (
        gram TEXT NOT NULL,
        entry_id INTEGER NOT NULL,
        PRIMARY KEY (gram, entry_id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS recall_entries_grams_entry ON recall_entries_grams(entry_id);
      CREATE TRIGGER IF NOT EXISTS recall_entries_grams_ad AFTER DELETE ON recall_entries BEGIN
        DELETE FROM recall_entries_grams WHERE entry_id = old.id;
      END;
      -- P1: one-time gram backfill marker. After the legacy backfill succeeds we
      -- persist this flag so every restart is O(1) instead of rescanning all
      -- non-Chinese rows through NOT EXISTS.
      CREATE TABLE IF NOT EXISTS recall_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      COMMIT;
    `);
    // FTS rebuild (issue #92): a migration drops the index but leaves entries in
    // the content table — without 'rebuild', pre-migration memory is permanently
    // invisible to recall. Also rebuild when the index count diverges from the
    // content table (partial corruption/aborted migrations).
    try {
      const entriesCount = (db.prepare('SELECT COUNT(*) AS n FROM recall_entries').get() as { n: number }).n;
      const ftsCount = (db.prepare('SELECT COUNT(*) AS n FROM recall_entries_fts').get() as { n: number }).n;
      if (migratedFromLegacy || entriesCount !== ftsCount) {
        db.exec("INSERT INTO recall_entries_fts(recall_entries_fts) VALUES('rebuild');");
      }
    } catch {
      // Rebuild failure must never block startup; recall degrades to LIKE below.
    }
    // Auto-migrate old databases (issue #147 proposal 23): entries written
    // before the gram table existed get a one-time index backfill. The persisted
    // recall_meta marker makes later startups O(1): non-Chinese rows are no
    // longer re-scanned through NOT EXISTS every restart. Startup stays
    // non-fatal; short queries fall back to LIKE if this fails.
    try {
      const backfillDone = db
        .prepare("SELECT value FROM recall_meta WHERE key = 'grams_backfill_v1'")
        .get() as { value?: string } | undefined;
      if (backfillDone?.value !== 'done') {
        const missing = db.prepare(
          'SELECT e.id, e.text FROM recall_entries e WHERE length(e.text) > 0 AND NOT EXISTS (SELECT 1 FROM recall_entries_grams g WHERE g.entry_id = e.id)',
        ).all() as Array<{ id: number; text: string }>;
        const toFill = missing
          .map((row) => ({ id: row.id, grams: recallQueryGrams(row.text) }))
          .filter((row) => row.grams.length > 0);
        if (toFill.length > 0) {
          db.exec('BEGIN IMMEDIATE;');
          try {
            const fill = db.prepare(
              'INSERT OR IGNORE INTO recall_entries_grams(gram, entry_id) SELECT value, ? FROM json_each(?)',
            );
            for (const row of toFill) fill.run(row.id, JSON.stringify(row.grams));
            db.exec('COMMIT;');
          } catch (err) {
            try { db.exec('ROLLBACK;'); } catch { /* ignore rollback failure */ }
            throw err;
          }
        }
        db.prepare(
          "INSERT OR REPLACE INTO recall_meta(key, value) VALUES('grams_backfill_v1', 'done')",
        ).run();
      }
    } catch {
      shortIndexReady = false;
    }
  } catch (err) {
    db.close();
    throw err;
  }

  // Statement cache (issue #92/#111): query() previously recompiled SQL on every call.
  const stmtCache = new Map<string, ReturnType<typeof db.prepare>>();
  const prepared = (sql: string) => {
    let stmt = stmtCache.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      stmtCache.set(sql, stmt);
    }
    return stmt;
  };
  const insertStmt = prepared(
    'INSERT INTO recall_entries (ts, kind, text, region_json, metadata_json) VALUES (?, ?, ?, ?, ?)',
  );

  const insertGramStmt = prepared(
    'INSERT OR IGNORE INTO recall_entries_grams(gram, entry_id) SELECT value, ? FROM json_each(?)',
  );

  type LedgerRow = {
    id: number;
    ts: number;
    kind: string;
    text: string;
    region_json: string | null;
    metadata_json: string | null;
  };
  const rowToEntry = (r: LedgerRow): RecallEntry => ({
    id: r.id,
    ts: r.ts,
    kind: r.kind,
    text: r.text,
    ...(r.region_json ? { region: JSON.parse(r.region_json) as Rect } : {}),
    ...(r.metadata_json ? { metadata: JSON.parse(r.metadata_json) as Record<string, unknown> } : {}),
  });

  // Sliding hot ring (issue #147 proposal 23): keep the newest 384 entries in
  // the same (ts DESC, id DESC) order SQLite uses. Memory answers any query
  // whose sinceTs is at/after hotOldestTs (complete window), or any page whose
  // offset+limit matches all fit in the ring. This replaces the old ring that
  // stopped serving memory after the very first eviction.
  const HOT_CAPACITY = 384;
  const hotRing: RecallEntry[] = [];
  // Smallest sinceTs for which the ring is complete: max evicted ts + 1, so
  // timestamp ties at the boundary fall outside; -Infinity while no eviction.
  let hotOldestTs = Number.NEGATIVE_INFINITY;
  let hotComplete = false;

  const insertHot = (entry: RecallEntry): void => {
    let lo = 0;
    let hi = hotRing.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const other = hotRing[mid]!;
      if (other.ts > entry.ts || (other.ts === entry.ts && other.id > entry.id)) lo = mid + 1;
      else hi = mid;
    }
    hotRing.splice(lo, 0, entry);
  };

  try {
    const existingRows = (prepared('SELECT COUNT(*) AS n FROM recall_entries').get() as { n: number }).n;
    if (existingRows === 0) {
      hotComplete = true;
    } else {
      const rows = prepared('SELECT * FROM recall_entries ORDER BY ts DESC, id DESC LIMIT ?').all(HOT_CAPACITY) as LedgerRow[];
      for (const row of rows) hotRing.push(rowToEntry(row));
      if (existingRows <= HOT_CAPACITY) {
        hotComplete = true;
      } else {
        const boundary = prepared('SELECT ts FROM recall_entries ORDER BY ts DESC, id DESC LIMIT 1 OFFSET ?').get(HOT_CAPACITY) as { ts: number } | undefined;
        if (boundary) hotOldestTs = boundary.ts + 1;
      }
    }
  } catch {
    hotComplete = false;
  }

  const queryHot = (q: NormalizedRecallQuery, needle: string | undefined): readonly RecallEntry[] | undefined => {
    const limit = q.limit ?? 50;
    const offset = q.offset ?? 0;
    if (limit < 0) return undefined; // preserve SQLite's LIMIT -1 (unbounded) semantics
    if (limit === 0) return EMPTY_RECALL_QUERY_RESULT;
    const lowerNeedle = needle?.toLowerCase();
    const rawNeedle = needle !== undefined && HAN_ONLY_QUERY.test(needle);
    const out: RecallEntry[] = [];
    let skipped = 0;
    for (let i = 0; i < hotRing.length; i += 1) {
      const entry = hotRing[i]!;
      if (q.kind && entry.kind !== q.kind) continue;
      if (q.sinceTs !== undefined && entry.ts < q.sinceTs) continue;
      if (q.untilTs !== undefined && entry.ts > q.untilTs) continue;
      if (needle) {
        // Han has no case: avoid allocating a lowercased copy per entry.
        if (rawNeedle ? !entry.text.includes(needle) : !entry.text.toLowerCase().includes(lowerNeedle!)) continue;
      }
      if (skipped < offset) {
        skipped += 1;
        continue;
      }
      out.push(entry);
      if (out.length >= limit) break;
    }
    if (hotComplete) return out.length === 0 ? EMPTY_RECALL_QUERY_RESULT : out;
    if (q.sinceTs !== undefined && hotOldestTs !== Number.NEGATIVE_INFINITY && q.sinceTs >= hotOldestTs) {
      return out.length === 0 ? EMPTY_RECALL_QUERY_RESULT : out;
    }
    // The ring is a prefix of the global (ts DESC, id DESC) order. If it filled
    // the whole page, no out-of-ring row can sort ahead of these matches.
    if (out.length === limit) return out;
    return undefined;
  };

  let closed = false;
  const ledger: RecallLedger = {
    append(input) {
      if (closed) throw new Error('SqliteRecallLedger is closed');
      const regionJson = input.region ? JSON.stringify(input.region) : null;
      const metaJson = input.metadata ? JSON.stringify(input.metadata) : null;
      const grams = recallQueryGrams(input.text);
      let entryId = 0;
      db.exec('BEGIN IMMEDIATE;');
      try {
        const res = insertStmt.run(input.ts, input.kind, input.text, regionJson, metaJson);
        entryId = Number(res.lastInsertRowid);
        // Empty gram sets (non-Chinese text) must not pay for json_each('[]'), and
        // when the short index is unavailable we must not write grams the query
        // path will ignore: both lanes consistently fall back to LIKE.
        if (shortIndexReady && grams.length > 0) {
          insertGramStmt.run(entryId, JSON.stringify(grams));
        }
        db.exec('COMMIT;');
      } catch (err) {
        try { db.exec('ROLLBACK;'); } catch { /* ignore rollback failure */ }
        throw err;
      }
      const entry: RecallEntry = {
        id: entryId,
        ts: input.ts,
        kind: input.kind,
        text: input.text,
        ...(input.region ? { region: input.region } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      };
      if (hotRing.length < HOT_CAPACITY) {
        insertHot(entry);
      } else {
        const oldest = hotRing[hotRing.length - 1]!;
        if (entry.ts > oldest.ts || (entry.ts === oldest.ts && entry.id > oldest.id)) {
          insertHot(entry);
          const evicted = hotRing.pop()!;
          hotOldestTs = Math.max(hotOldestTs, evicted.ts + 1);
          hotComplete = false;
        } else {
          hotOldestTs = Math.max(hotOldestTs, entry.ts + 1);
          hotComplete = false;
        }
      }
      return entry;
    },
    query(q) {
      if (closed) throw new Error('SqliteRecallLedger is closed');
      const normalized = normalizeRecallQuery(q);
      if (normalized === null) return EMPTY_RECALL_QUERY_RESULT;
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (normalized.kind !== undefined) {
        clauses.push('e.kind = ?');
        params.push(normalized.kind);
      }
      if (normalized.sinceTs !== undefined) {
        clauses.push('e.ts >= ?');
        params.push(normalized.sinceTs);
      }
      if (normalized.untilTs !== undefined) {
        clauses.push('e.ts <= ?');
        params.push(normalized.untilTs);
      }
      const needle = normalized.text;
      const hotResult = queryHot(normalized, needle);
      if (hotResult) return hotResult;
      let sql: string;
      // trigram requires >= 3 characters (issue #92). Short 1-2 char queries
      // (every short CJK keyword such as 微信/公式) use the gram index instead
      // of a full-table LIKE scan (issue #147 proposal 23).
      const needleLength = needle ? Array.from(needle).length : 0;
      if (needle && HAN_SHORT_QUERY.test(needle)) {
        if (shortIndexReady) {
          clauses.push('g.gram = ?');
          params.push(needle);
          // CROSS JOIN pins the gram lookup as the driving table even when a
          // kind/time filter could tempt the planner into scanning by kind.
          sql = `SELECT e.* FROM recall_entries_grams g CROSS JOIN recall_entries e ON e.id = g.entry_id`;
        } else {
          const escaped = needle.replace(/[\\%_]/g, (ch) => `\\${ch}`);
          clauses.push("e.text LIKE ? ESCAPE '\\'");
          params.push(`%${escaped}%`);
          sql = `SELECT e.* FROM recall_entries e`;
        }
      } else if (needle && needleLength >= 3) {
        const quoted = `"${needle.replaceAll('"', '""')}"`;
        clauses.push('recall_entries_fts MATCH ?');
        params.push(quoted);
        sql = `SELECT e.* FROM recall_entries e JOIN recall_entries_fts ON e.id = recall_entries_fts.rowid`;
      } else {
        if (needle) {
          const escaped = needle.replace(/[\\%_]/g, (ch) => `\\${ch}`);
          clauses.push("e.text LIKE ? ESCAPE '\\'");
          params.push(`%${escaped}%`);
        }
        sql = `SELECT e.* FROM recall_entries e`;
      }
      if (clauses.length > 0) sql += ` WHERE ${clauses.join(' AND ')}`;
      sql += ' ORDER BY e.ts DESC, e.id DESC LIMIT ? OFFSET ?';
      params.push(normalized.limit, normalized.offset);

      const rows = prepared(sql).all(...params) as LedgerRow[];
      return rows.length === 0 ? EMPTY_RECALL_QUERY_RESULT : rows.map(rowToEntry);
    },
    queryView(view) {
      if (closed) throw new Error('SqliteRecallLedger is closed');
      return queryRecallView(ledger, view);
    },
    clear() {
      if (closed) throw new Error('SqliteRecallLedger is closed');
      db.exec('BEGIN IMMEDIATE; DELETE FROM recall_entries; DELETE FROM recall_entries_grams; COMMIT;');
      hotRing.length = 0;
      hotOldestTs = Number.NEGATIVE_INFINITY;
      hotComplete = true;
    },
    close() {
      if (closed) return;
      closed = true;
      stmtCache.clear();
      db.close();
    },
  };
  return ledger;
}
