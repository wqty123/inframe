/**
 * Scenario E (#342): additive hybrid memory-retrieval helper.
 *
 * Lexical candidates come from the existing SQLite WAL + FTS5 recall ledger
 * (RecallLedger.query / ViewSpec). Optional semantic candidates come from a
 * sqlite-vec "vec0" virtual table through the injectable HybridRecallVectorIndex
 * contract. The two ranked lists are fused with Reciprocal Rank Fusion (RRF,
 * k=60) and, by default, multiplied by the SAME half-life decay factor used by
 * the existing effective-importance ranking (computeEffectiveImportance).
 *
 * sqlite-vec is strictly optional: openSqliteVecRecallIndex degrades to
 * available=false when the npm package or native extension cannot be loaded and
 * every hybrid search then returns the pure-FTS5 lexical page unchanged. The
 * extension is never vendored: sqlite-vec is (c) Alex Garcia, MIT OR Apache-2.0,
 * https://github.com/asg017/sqlite-vec.
 */

import type { DatabaseSync } from 'node:sqlite';
import {
  RECALL_QUERY_MAX_LIMIT,
  RECALL_VIEW_DEFAULT_HALF_LIFE_MS,
  computeEffectiveImportance,
  evaluateRecallView,
  normalizeRecallQuery,
  normalizeViewSpec,
  type NormalizedViewSpecSource,
  type RecallLedger,
  type ViewSpec,
  type ViewSpecStrategy,
} from './ledger.js';
import type { RecallEntry, RecallQuery } from './types.js';

export const HYBRID_RECALL_RRF_K = 60;
export const HYBRID_RECALL_DEFAULT_VECTOR_K = 32;
export const HYBRID_RECALL_MAX_VECTOR_K = 1000;
export const HYBRID_RECALL_DEFAULT_CANDIDATE_LIMIT = 200;
export const HYBRID_RECALL_MAX_VECTOR_DIMENSION = 4096;

const EMPTY_HYBRID_RECALL: readonly RecallEntry[] = Object.freeze([]);

function compareHybridRecency(a: RecallEntry, b: RecallEntry): number {
  if (a.ts !== b.ts) return b.ts - a.ts;
  return b.id - a.id;
}

/* ------------------------------------------------------------------------- *
 * 1. Reciprocal Rank Fusion over two ranked id lists.
 * ------------------------------------------------------------------------- */

export interface HybridRecallFusionOptions {
  /** RRF smoothing constant (default 60). Must be a positive finite number. */
  readonly rrfK?: number;
  /** Multiplier for the lexical channel contribution (default 1, >= 0). */
  readonly lexicalWeight?: number;
  /** Multiplier for the vector channel contribution (default 1, >= 0). */
  readonly vectorWeight?: number;
  /** Optional cap on the fused result length (integer >= 0). */
  readonly limit?: number;
}

export interface HybridRecallFusionHit {
  readonly entryId: number;
  readonly rrfScore: number;
  /** 1-based rank in the lexical list (absent when the id only came from the vector list). */
  readonly lexicalRank?: number;
  /** 1-based rank in the vector list (absent when the id only came from the lexical list). */
  readonly vectorRank?: number;
}

interface NormalizedFusionOptions {
  readonly rrfK: number;
  readonly lexicalWeight: number;
  readonly vectorWeight: number;
  readonly limit: number | undefined;
}

function normalizeFusionOptions(options: HybridRecallFusionOptions): NormalizedFusionOptions {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('hybrid recall fusion options must be an object');
  }
  const rrfK = options.rrfK ?? HYBRID_RECALL_RRF_K;
  if (typeof rrfK !== 'number' || !Number.isFinite(rrfK) || rrfK <= 0) {
    throw new RangeError('hybrid recall rrfK must be a positive finite number');
  }
  const lexicalWeight = options.lexicalWeight ?? 1;
  if (typeof lexicalWeight !== 'number' || !Number.isFinite(lexicalWeight) || lexicalWeight < 0) {
    throw new RangeError('hybrid recall lexicalWeight must be a finite non-negative number');
  }
  const vectorWeight = options.vectorWeight ?? 1;
  if (typeof vectorWeight !== 'number' || !Number.isFinite(vectorWeight) || vectorWeight < 0) {
    throw new RangeError('hybrid recall vectorWeight must be a finite non-negative number');
  }
  let limit: number | undefined;
  if (options.limit !== undefined) {
    if (!Number.isInteger(options.limit) || options.limit < 0) {
      throw new RangeError('hybrid recall fusion limit must be a non-negative integer');
    }
    limit = options.limit;
  }
  return { rrfK, lexicalWeight, vectorWeight, limit };
}

function collectHybridRanks(ids: readonly number[] | undefined): Map<number, number> {
  const ranks = new Map<number, number>();
  if (!Array.isArray(ids)) return ranks;
  let rank = 0;
  for (const id of ids) {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) continue;
    if (ranks.has(id)) continue; // first (best) occurrence wins
    rank += 1;
    ranks.set(id, rank);
  }
  return ranks;
}

/**
 * Pure RRF: score = lexicalWeight/(k + lexicalRank) + vectorWeight/(k + vectorRank).
 * Invalid ids are skipped, duplicates keep their best (first) rank. Ties break by
 * lexical rank, then vector rank, then entry id so the ordering is deterministic.
 */
export function fuseHybridRecallRankings(
  lexicalIds: readonly number[],
  vectorIds: readonly number[],
  options: HybridRecallFusionOptions = {},
): readonly HybridRecallFusionHit[] {
  const resolved = normalizeFusionOptions(options);
  const lexicalRanks = collectHybridRanks(lexicalIds);
  const vectorRanks = collectHybridRanks(vectorIds);
  const ids = new Set<number>([...lexicalRanks.keys(), ...vectorRanks.keys()]);
  const hits: HybridRecallFusionHit[] = [];
  for (const entryId of ids) {
    const lexicalRank = lexicalRanks.get(entryId);
    const vectorRank = vectorRanks.get(entryId);
    let rrfScore = 0;
    if (lexicalRank !== undefined) rrfScore += resolved.lexicalWeight / (resolved.rrfK + lexicalRank);
    if (vectorRank !== undefined) rrfScore += resolved.vectorWeight / (resolved.rrfK + vectorRank);
    hits.push({
      entryId,
      rrfScore,
      ...(lexicalRank !== undefined ? { lexicalRank } : {}),
      ...(vectorRank !== undefined ? { vectorRank } : {}),
    });
  }
  hits.sort((a, b) => b.rrfScore - a.rrfScore
    || (a.lexicalRank ?? Number.POSITIVE_INFINITY) - (b.lexicalRank ?? Number.POSITIVE_INFINITY)
    || (a.vectorRank ?? Number.POSITIVE_INFINITY) - (b.vectorRank ?? Number.POSITIVE_INFINITY)
    || a.entryId - b.entryId);
  return resolved.limit !== undefined ? hits.slice(0, resolved.limit) : hits;
}

/* ------------------------------------------------------------------------- *
 * 2. Decay-aware scoring: RRF x the existing effective-importance decay factor.
 * ------------------------------------------------------------------------- */

export interface HybridRecallViewChannels {
  /** Entry ids ordered best-first by the lexical channel (e.g. the FTS5 result order). */
  readonly lexical?: readonly number[];
  /** Entry ids ordered best-first by the vector channel (nearest first). */
  readonly vector?: readonly number[];
}

export interface HybridRecallScoringOptions extends HybridRecallFusionOptions {
  readonly halfLifeMs?: number;
  readonly nowTs?: number;
  readonly decay?: boolean;
}

export interface HybridRecallScoredCandidate {
  readonly entry: RecallEntry;
  readonly rrfScore: number;
  /** Half-life factor from computeEffectiveImportance (1 when decay is disabled). */
  readonly decayFactor: number;
  readonly finalScore: number;
  readonly lexicalRank?: number;
  readonly vectorRank?: number;
}

/**
 * Score hybrid candidates: RRF over the two ranked id lists, then multiply by the
 * existing half-life decay factor (same computeEffectiveImportance formula and
 * reference timestamp convention as the ViewSpec effective-importance ranking;
 * the reference time defaults to the newest candidate ts).
 */
export function scoreHybridRecallCandidates(
  entries: readonly RecallEntry[],
  channels: HybridRecallViewChannels,
  options: HybridRecallScoringOptions = {},
): readonly HybridRecallScoredCandidate[] {
  if (entries.length === 0) return [];
  if (channels === null || typeof channels !== 'object' || Array.isArray(channels)) {
    throw new TypeError('hybrid recall channels must be an object');
  }
  const halfLifeMs = options.halfLifeMs ?? RECALL_VIEW_DEFAULT_HALF_LIFE_MS;
  if (typeof halfLifeMs !== 'number' || !Number.isFinite(halfLifeMs) || halfLifeMs <= 0) {
    throw new RangeError('hybrid recall halfLifeMs must be a positive finite number');
  }
  if (options.nowTs !== undefined && (typeof options.nowTs !== 'number' || !Number.isFinite(options.nowTs))) {
    throw new RangeError('hybrid recall nowTs must be a finite number');
  }
  let newestTs = entries[0]!.ts;
  for (const entry of entries) if (entry.ts > newestTs) newestTs = entry.ts;
  const referenceTs = options.nowTs ?? newestTs;
  const decay = options.decay !== false;
  const strategy: ViewSpecStrategy = { halfLifeMs, nowTs: referenceTs, decay };

  const fusion = fuseHybridRecallRankings(channels.lexical ?? [], channels.vector ?? [], options);
  const byId = new Map<number, RecallEntry>();
  for (const entry of entries) if (!byId.has(entry.id)) byId.set(entry.id, entry);
  const scored: HybridRecallScoredCandidate[] = [];
  for (const hit of fusion) {
    const entry = byId.get(hit.entryId);
    if (entry === undefined) continue;
    const decayFactor = decay ? computeEffectiveImportance(entry, strategy).decayFactor : 1;
    scored.push({
      entry,
      rrfScore: hit.rrfScore,
      decayFactor,
      finalScore: hit.rrfScore * decayFactor,
      ...(hit.lexicalRank !== undefined ? { lexicalRank: hit.lexicalRank } : {}),
      ...(hit.vectorRank !== undefined ? { vectorRank: hit.vectorRank } : {}),
    });
  }
  scored.sort((a, b) => b.finalScore - a.finalScore
    || b.rrfScore - a.rrfScore
    || compareHybridRecency(a.entry, b.entry));
  return scored;
}

function projectHybridRecallEntry(entry: RecallEntry, source: NormalizedViewSpecSource): RecallEntry {
  if (source.includeMetadata && source.includeRegion) return entry;
  return {
    id: entry.id,
    ts: entry.ts,
    kind: entry.kind,
    text: entry.text,
    ...(source.includeRegion && entry.region !== undefined ? { region: entry.region } : {}),
    ...(source.includeMetadata && entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
  };
}

/**
 * ViewSpec-shaped hybrid evaluator. Core kind/time filters, Source kinds and
 * paging/projection follow evaluateRecallView; query.text is intentionally NOT
 * applied here because the lexical channel list is the caller's FTS5 result.
 * Without a vector channel this returns evaluateRecallView(entries, spec)
 * verbatim (the pure-FTS5 fallback contract).
 */
export function evaluateHybridRecallView(
  entries: readonly RecallEntry[],
  channels: HybridRecallViewChannels,
  spec: ViewSpec = {},
  fusion: HybridRecallFusionOptions = {},
): readonly RecallEntry[] {
  const resolved = normalizeViewSpec(spec);
  if (resolved === null || entries.length === 0) return EMPTY_HYBRID_RECALL;
  const vectorIds = channels?.vector;
  if (vectorIds === undefined || vectorIds.length === 0) return evaluateRecallView(entries, spec);
  const query = resolved.core.query;
  const kindSet = resolved.source.kinds.length === 0 ? null : new Set(resolved.source.kinds);
  const universe = entries
    .filter((entry) => query.kind === undefined || entry.kind === query.kind)
    .filter((entry) => query.sinceTs === undefined || entry.ts >= query.sinceTs)
    .filter((entry) => query.untilTs === undefined || entry.ts <= query.untilTs)
    .filter((entry) => kindSet === null || kindSet.has(entry.kind))
    .slice()
    .sort(compareHybridRecency)
    .slice(0, resolved.core.candidateLimit);
  if (universe.length === 0) return EMPTY_HYBRID_RECALL;
  const scored = scoreHybridRecallCandidates(universe, channels, {
    ...fusion,
    halfLifeMs: resolved.strategy.halfLifeMs,
    ...(resolved.strategy.nowTs !== undefined ? { nowTs: resolved.strategy.nowTs } : {}),
    decay: resolved.strategy.decay,
  });
  const page = scored.slice(query.offset, query.offset + query.limit);
  if (page.length === 0) return EMPTY_HYBRID_RECALL;
  return page.map((candidate) => projectHybridRecallEntry(candidate.entry, resolved.source));
}

/* ------------------------------------------------------------------------- *
 * 3. Optional sqlite-vec "vec0" vector index (injectable + graceful fallback).
 * ------------------------------------------------------------------------- */

export interface HybridRecallVectorHit {
  readonly entryId: number;
  /** Lower is closer (sqlite-vec L2 distance for the default vec0 metric). */
  readonly distance: number;
}

export interface HybridRecallVectorIndex {
  readonly dimension: number;
  readonly available?: boolean;
  readonly reason?: string;
  search(embedding: readonly number[], k: number): readonly HybridRecallVectorHit[];
  upsert?(entryId: number, embedding: readonly number[]): void;
  remove?(entryId: number): void;
  close?(): void;
}

export type HybridRecallVectorErrorCode =
  | 'UNAVAILABLE'
  | 'INVALID_EMBEDDING'
  | 'DIMENSION_MISMATCH'
  | 'INVALID_K'
  | 'INVALID_ENTRY_ID'
  | 'SEARCH_FAILED'
  | 'UPSERT_FAILED';

export class HybridRecallVectorError extends Error {
  readonly code: HybridRecallVectorErrorCode;

  constructor(code: HybridRecallVectorErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'HybridRecallVectorError';
    this.code = code;
  }
}

interface SqliteVecModuleLike {
  load?: (db: unknown) => void;
  getLoadablePath?: () => string;
}

export interface SqliteVecRecallIndexOptions {
  /** SQLite database path; default ':memory:'. */
  readonly dbPath?: string;
  /** Fixed embedding dimension (1..HYBRID_RECALL_MAX_VECTOR_DIMENSION). */
  readonly dimension: number;
  /** vec0 virtual-table name; defaults to recall_vec0. */
  readonly table?: string;
  /** Test seam: resolved sqlite-vec module; null forces the unavailable path. */
  readonly sqliteVec?: SqliteVecModuleLike | null;
  /** Test seam: replaces the extension load step (e.g. to simulate a load failure). */
  readonly loadExtension?: (db: DatabaseSync) => void;
}

function hybridVectorErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readHybridEmbedding(value: unknown, dimension: number): number[] {
  const candidate = value as ArrayLike<number> | null;
  if (candidate === null || typeof candidate !== 'object' || typeof candidate.length !== 'number') {
    throw new HybridRecallVectorError('INVALID_EMBEDDING', 'embedding must be a numeric array');
  }
  if (candidate.length !== dimension) {
    throw new HybridRecallVectorError(
      'DIMENSION_MISMATCH',
      'embedding dimension ' + candidate.length + ' does not match index dimension ' + dimension,
    );
  }
  const out: number[] = new Array(dimension);
  for (let i = 0; i < dimension; i += 1) {
    const component = candidate[i];
    if (typeof component !== 'number' || !Number.isFinite(component)) {
      throw new HybridRecallVectorError('INVALID_EMBEDDING', 'embedding component ' + i + ' must be a finite number');
    }
    out[i] = component;
  }
  return out;
}

export const SQLITE_VEC_TABLE_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * sqlite-vec vec0 adapter. Rows are keyed by the RecallEntry id (rowid), so a
 * vector hit maps directly back to recall_entries. When sqlite-vec is absent the
 * instance is a no-op: available=false, search returns [], upsert/remove do
 * nothing. Dimension mismatches on an available index fail loudly.
 */
export class SqliteVecRecallIndex implements HybridRecallVectorIndex {
  readonly dimension: number;
  readonly table: string;
  readonly sqliteVecVersion: string | undefined;
  private readonly db: DatabaseSync | undefined;
  private readonly availableFlag: boolean;
  private readonly reasonValue: string | undefined;
  private closed = false;

  constructor(db: DatabaseSync | undefined, dimension: number, table: string, reason?: string, version?: string) {
    this.dimension = dimension;
    this.table = table;
    this.db = db;
    this.availableFlag = db !== undefined && reason === undefined;
    this.reasonValue = reason;
    this.sqliteVecVersion = version;
  }

  get available(): boolean {
    return this.availableFlag && !this.closed;
  }

  get reason(): string | undefined {
    return this.reasonValue;
  }

  private usable(): DatabaseSync | undefined {
    return this.availableFlag && !this.closed ? this.db : undefined;
  }

  /** Number of stored embeddings (0 when unavailable). */
  count(): number {
    const db = this.usable();
    if (db === undefined) return 0;
    const row = db.prepare('SELECT COUNT(*) AS n FROM "' + this.table + '"').get() as { n?: number | bigint } | undefined;
    return row?.n === undefined ? 0 : Number(row.n);
  }

  upsert(entryId: number, embedding: readonly number[]): void {
    const db = this.usable();
    if (db === undefined) return;
    if (typeof entryId !== 'number' || !Number.isSafeInteger(entryId) || entryId < 1) {
      throw new HybridRecallVectorError('INVALID_ENTRY_ID', 'entryId must be a positive safe integer');
    }
    const values = readHybridEmbedding(embedding, this.dimension);
    try {
      db.exec('BEGIN IMMEDIATE;');
      db.prepare('DELETE FROM "' + this.table + '" WHERE rowid = ?').run(BigInt(entryId));
      db.prepare('INSERT INTO "' + this.table + '" (rowid, embedding) VALUES (?, ?)')
        .run(BigInt(entryId), JSON.stringify(values));
      db.exec('COMMIT;');
    } catch (error) {
      try { db.exec('ROLLBACK;'); } catch { /* preserve the primary failure */ }
      throw new HybridRecallVectorError('UPSERT_FAILED', 'sqlite-vec upsert failed: ' + hybridVectorErrorText(error), error);
    }
  }

  remove(entryId: number): void {
    const db = this.usable();
    if (db === undefined) return;
    if (typeof entryId !== 'number' || !Number.isSafeInteger(entryId) || entryId < 1) return;
    db.prepare('DELETE FROM "' + this.table + '" WHERE rowid = ?').run(BigInt(entryId));
  }

  search(embedding: readonly number[], k: number = HYBRID_RECALL_DEFAULT_VECTOR_K): readonly HybridRecallVectorHit[] {
    const db = this.usable();
    if (db === undefined) return [];
    if (typeof k !== 'number' || !Number.isInteger(k) || k <= 0 || k > HYBRID_RECALL_MAX_VECTOR_K) {
      throw new HybridRecallVectorError('INVALID_K', 'vector search k must be an integer within 1..' + HYBRID_RECALL_MAX_VECTOR_K);
    }
    const values = readHybridEmbedding(embedding, this.dimension);
    try {
      const rows = db.prepare(
        'SELECT rowid AS id, distance FROM "' + this.table + '" WHERE embedding MATCH ? AND k = ? ORDER BY distance',
      ).all(JSON.stringify(values), k) as Array<{ id?: number | bigint; distance?: number }>;
      return rows
        .filter((row) => row.id !== undefined && typeof row.distance === 'number')
        .map((row) => ({ entryId: Number(row.id), distance: Number(row.distance) }));
    } catch (error) {
      throw new HybridRecallVectorError('SEARCH_FAILED', 'sqlite-vec search failed: ' + hybridVectorErrorText(error), error);
    }
  }

  clear(): void {
    const db = this.usable();
    if (db === undefined) return;
    db.exec('DELETE FROM "' + this.table + '";');
  }

  /** Idempotent teardown; after close() search returns [] and writes are no-ops. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db?.close(); } catch { /* best-effort teardown */ }
  }
}

/**
 * Open a sqlite-vec backed index. Never rejects for an absent package/extension:
 * the returned index reports available=false with a reason and is a no-op, so
 * callers keep using the pure-FTS5 recall path.
 */
export async function openSqliteVecRecallIndex(
  options: SqliteVecRecallIndexOptions,
): Promise<SqliteVecRecallIndex> {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('sqlite-vec index options must be an object');
  }
  const dimension = options.dimension;
  if (!Number.isInteger(dimension) || dimension <= 0 || dimension > HYBRID_RECALL_MAX_VECTOR_DIMENSION) {
    throw new RangeError('sqlite-vec dimension must be an integer within 1..' + HYBRID_RECALL_MAX_VECTOR_DIMENSION);
  }
  const table = options.table ?? 'recall_vec0';
  if (!SQLITE_VEC_TABLE_RE.test(table)) {
    throw new RangeError('sqlite-vec table name must be a plain SQL identifier');
  }
  const dbPath = options.dbPath ?? ':memory:';

  let db: DatabaseSync | undefined;
  try {
    const sqlite = await import('node:sqlite');
    db = new sqlite.DatabaseSync(dbPath, { allowExtension: true });
  } catch (error) {
    return new SqliteVecRecallIndex(undefined, dimension, table, 'node:sqlite unavailable: ' + hybridVectorErrorText(error));
  }

  try {
    if (options.loadExtension !== undefined) {
      options.loadExtension(db);
    } else {
      let module: SqliteVecModuleLike | null;
      if (options.sqliteVec === null) {
        module = null;
      } else if (options.sqliteVec !== undefined) {
        module = options.sqliteVec;
      } else {
        try {
          module = await import('sqlite-vec') as unknown as SqliteVecModuleLike;
        } catch (error) {
          module = null;
          throw new Error('sqlite-vec package is not installed (' + hybridVectorErrorText(error) + ')');
        }
      }
      if (module === null) throw new Error('sqlite-vec package is not installed');
      if (typeof module.load === 'function') module.load(db);
      else if (typeof module.getLoadablePath === 'function') db.loadExtension(module.getLoadablePath());
      else throw new Error('sqlite-vec module exposes neither load() nor getLoadablePath()');
    }
    const versionRow = db.prepare('SELECT vec_version() AS v').get() as { v?: unknown } | undefined;
    const version = typeof versionRow?.v === 'string' ? versionRow.v : undefined;
    db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS "' + table + '" USING vec0(embedding float[' + dimension + '])');
    const index = new SqliteVecRecallIndex(db, dimension, table, undefined, version);
    db = undefined; // ownership moved to the returned index
    return index;
  } catch (error) {
    try { db?.close(); } catch { /* best-effort cleanup */ }
    return new SqliteVecRecallIndex(
      undefined,
      dimension,
      table,
      'sqlite-vec unavailable: ' + hybridVectorErrorText(error),
    );
  }
}

/* ------------------------------------------------------------------------- *
 * 4. Ledger-facing hybrid search: FTS5 lexical + optional vector -> RRF.
 * ------------------------------------------------------------------------- */

export interface HybridRecallSearchOptions extends HybridRecallScoringOptions {
  readonly ledger: RecallLedger;
  readonly index?: HybridRecallVectorIndex | null;
  readonly query?: RecallQuery;
  readonly embedding?: readonly number[];
  /** Output page size/offset (defaults to the normalized query values). */
  readonly limit?: number;
  readonly offset?: number;
  /** Lexical candidate budget (default 200, capped at 1000). */
  readonly candidateLimit?: number;
  /** Vector nearest-neighbour budget (default 32). */
  readonly vectorK?: number;
}

export interface HybridRecallSearchResult {
  readonly entries: readonly RecallEntry[];
  readonly mode: 'hybrid' | 'lexical-fallback';
  /** True when a vector path was requested but degraded (absent/failed). */
  readonly degraded: boolean;
  readonly degradedReason?: string;
  readonly lexicalCount: number;
  readonly vectorCount: number;
}

const EMPTY_HYBRID_SEARCH: HybridRecallSearchResult = Object.freeze({
  entries: EMPTY_HYBRID_RECALL,
  mode: 'lexical-fallback',
  degraded: false,
  lexicalCount: 0,
  vectorCount: 0,
});

/**
 * Run the bounded FTS5 lexical query, optionally the vector query, then RRF-fuse
 * both ranked id lists. Whenever the vector channel is missing, unavailable, or
 * fails (dimension mismatch etc.) the exact existing ledger.query() page is
 * returned (mode lexical-fallback), never an error.
 */
export function searchHybridRecall(options: HybridRecallSearchOptions): HybridRecallSearchResult {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('hybrid recall search options must be an object');
  }
  const ledger = options.ledger;
  if (ledger === null || typeof ledger !== 'object' || typeof ledger.query !== 'function') {
    throw new TypeError('hybrid recall search requires a RecallLedger');
  }
  const normalized = normalizeRecallQuery(options.query ?? {});
  if (normalized === null) return EMPTY_HYBRID_SEARCH;

  let limit = normalized.limit;
  if (options.limit !== undefined) {
    if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > RECALL_QUERY_MAX_LIMIT) {
      throw new RangeError('hybrid recall limit must be an integer within 1..' + RECALL_QUERY_MAX_LIMIT);
    }
    limit = options.limit;
  }
  let offset = normalized.offset;
  if (options.offset !== undefined) {
    if (!Number.isInteger(options.offset) || options.offset < 0 || options.offset > 1_000_000) {
      throw new RangeError('hybrid recall offset must be a bounded non-negative integer');
    }
    offset = options.offset;
  }
  let candidateLimit = HYBRID_RECALL_DEFAULT_CANDIDATE_LIMIT;
  if (options.candidateLimit !== undefined) {
    if (!Number.isInteger(options.candidateLimit) || options.candidateLimit < 1 || options.candidateLimit > RECALL_QUERY_MAX_LIMIT) {
      throw new RangeError('hybrid recall candidateLimit must be an integer within 1..' + RECALL_QUERY_MAX_LIMIT);
    }
    candidateLimit = options.candidateLimit;
  }
  candidateLimit = Math.min(RECALL_QUERY_MAX_LIMIT, Math.max(candidateLimit, limit + offset));
  let vectorK = HYBRID_RECALL_DEFAULT_VECTOR_K;
  if (options.vectorK !== undefined) {
    if (!Number.isInteger(options.vectorK) || options.vectorK < 1 || options.vectorK > HYBRID_RECALL_MAX_VECTOR_K) {
      throw new RangeError('hybrid recall vectorK must be an integer within 1..' + HYBRID_RECALL_MAX_VECTOR_K);
    }
    vectorK = options.vectorK;
  }

  const filters: RecallQuery = {
    ...(normalized.text !== undefined ? { text: normalized.text } : {}),
    ...(normalized.kind !== undefined ? { kind: normalized.kind } : {}),
    ...(normalized.sinceTs !== undefined ? { sinceTs: normalized.sinceTs } : {}),
    ...(normalized.untilTs !== undefined ? { untilTs: normalized.untilTs } : {}),
  };
  const lexical = ledger.query({ ...filters, limit: candidateLimit, offset: 0 });

  const index = options.index ?? null;
  const embedding = options.embedding;
  let degraded = false;
  let degradedReason: string | undefined;
  let vectorHits: readonly HybridRecallVectorHit[] = [];
  if (embedding !== undefined) {
    if (index === null) {
      degraded = true;
      degradedReason = 'no vector index configured';
    } else if (index.available === false) {
      degraded = true;
      degradedReason = index.reason !== undefined && index.reason.length > 0 ? index.reason : 'sqlite-vec unavailable';
    } else {
      try {
        vectorHits = index.search(embedding, vectorK);
      } catch (error) {
        degraded = true;
        degradedReason = 'vector search degraded: ' + hybridVectorErrorText(error);
        vectorHits = [];
      }
    }
  }

  const vectorIds = [...new Set(vectorHits
    .map((hit) => hit.entryId)
    .filter((id) => typeof id === 'number' && Number.isSafeInteger(id) && id >= 0))];

  if (vectorIds.length === 0) {
    const page = ledger.query({ ...filters, limit, offset });
    return {
      entries: page,
      mode: 'lexical-fallback',
      degraded,
      ...(degradedReason !== undefined ? { degradedReason } : {}),
      lexicalCount: lexical.length,
      vectorCount: 0,
    };
  }

  // Vector-only ids need entries too: take a bounded recency snapshot without the
  // lexical text filter (kind/time filters still apply). Text remains the
  // lexical channel's own filter, so semantic neighbours may not contain it.
  const broad = ledger.query({
    ...(normalized.kind !== undefined ? { kind: normalized.kind } : {}),
    ...(normalized.sinceTs !== undefined ? { sinceTs: normalized.sinceTs } : {}),
    ...(normalized.untilTs !== undefined ? { untilTs: normalized.untilTs } : {}),
    limit: candidateLimit,
    offset: 0,
  });
  const universe = new Map<number, RecallEntry>();
  for (const entry of lexical) universe.set(entry.id, entry);
  for (const entry of broad) if (!universe.has(entry.id)) universe.set(entry.id, entry);

  const scored = scoreHybridRecallCandidates(
    [...universe.values()],
    { lexical: lexical.map((entry) => entry.id), vector: vectorIds },
    {
      ...(options.rrfK !== undefined ? { rrfK: options.rrfK } : {}),
      ...(options.lexicalWeight !== undefined ? { lexicalWeight: options.lexicalWeight } : {}),
      ...(options.vectorWeight !== undefined ? { vectorWeight: options.vectorWeight } : {}),
      ...(options.halfLifeMs !== undefined ? { halfLifeMs: options.halfLifeMs } : {}),
      ...(options.nowTs !== undefined ? { nowTs: options.nowTs } : {}),
      ...(options.decay !== undefined ? { decay: options.decay } : {}),
    },
  );
  const page = scored.slice(offset, offset + limit).map((candidate) => candidate.entry);
  return {
    entries: page.length === 0 ? EMPTY_HYBRID_RECALL : page,
    mode: 'hybrid',
    degraded,
    ...(degradedReason !== undefined ? { degradedReason } : {}),
    lexicalCount: lexical.length,
    vectorCount: vectorIds.length,
  };
}
