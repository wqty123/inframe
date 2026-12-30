import type { OverlayStyle, PaintUpsertOp, Rect, SpatialPaintSemantics } from './types.js';
import {
  TRANSFORM_TRANSLATION_MAX_CHARS,
  normalizeTransformLocaleTag,
  normalizeTransformSemanticUnit,
  normalizeTransformTranslationText,
  sanitizeTransformText,
} from './transform-interlayer.js';

/**
 * Universal screen-level consistency lens (issue #156 capability 3).
 *
 * Callers publish immutable ClaimRecord assertions observed on screen. The
 * lens keeps two secondary indexes (subjectKey and hwnd), then performs a
 * purely local, deterministic, zero-LLM consistency check:
 *   - numeric-deviation: same subjectKey and unit, values farther apart than
 *     the configured absolute OR relative tolerance;
 *   - unit-conflict: same subjectKey, different explicit units;
 *   - value-conflict: same subjectKey, non-numeric claims whose normalized
 *     explicit text differs.
 *
 * No application, document format, or document content is hard-coded. Window
 * close cleanup is an O(hwnd bucket) evictHwnd operation that never scans
 * other windows. Validation is O(n log n) in the number of claims.
 *
 * A discrepancy can be projected to frameless ink PaintOps: a thin underline
 * strip touching the bottom edge of each conflicting claim (no card fill and
 * no surfaceMode backdrop), plus an optional text evidence op marked
 * hoverOnly in semantics.parameters. Both deliberately omit backgroundRgb,
 * popups, and focus-changing actions.
 */

export const CONSISTENCY_LENS_PROTOCOL_VERSION = 1 as const;
/** Defaults intentionally accept only equal numeric values (no invented slack). */
export const CONSISTENCY_DEFAULT_ABSOLUTE_TOLERANCE = 0;
export const CONSISTENCY_DEFAULT_RELATIVE_TOLERANCE = 0;
export const CONSISTENCY_UNDERLINE_THICKNESS_PX = 2;
export const CONSISTENCY_DEFAULT_INK_RGB: readonly [number, number, number] = [214, 58, 58];
export const CONSISTENCY_DEFAULT_PAINT_TTL_MS = 15_000;
export const CONSISTENCY_DEFAULT_PAINT_Z_INDEX = 9_000;
/** Hard cap for one claim's user-controlled text; oversized claims fail closed. */
export const CONSISTENCY_MAX_TEXT_CHARS = TRANSFORM_TRANSLATION_MAX_CHARS;

/** Tolerance knobs. Both the short and long spellings are accepted. */
export interface ConsistencyTolerance {
  readonly absolute?: number;
  readonly relative?: number;
  /** Alias for absolute. */
  readonly absoluteTolerance?: number;
  /** Alias for relative (0.01 means one percent). */
  readonly relativeTolerance?: number;
}

/** Resolved tolerance window attached to every discrepancy. */
export interface ConsistencyToleranceWindow {
  readonly absolute: number;
  readonly relative: number;
}

/**
 * One immutable on-screen assertion. normalizedText is the caller-normalized
 * value text; the lens performs an additional NFKC/whitespace/case fold for
 * comparison. bounds are absolute screen pixels. qpcTick keeps causal
 * ordering available as provenance evidence.
 */
export interface ClaimRecord {
  readonly claimId: string;
  readonly hwnd: number;
  readonly bounds: Rect;
  readonly subjectKey: string;
  readonly numericValue?: number;
  readonly unit?: string;
  /** Optional BCP 47 language metadata carried through comparison/evidence unchanged in meaning. */
  readonly language?: string;
  /** Optional BCP 47 locale metadata (canonicalized when valid; invalid tags are ignored fail-open). */
  readonly locale?: string;
  readonly normalizedText: string;
  readonly sourceRef: string;
  readonly qpcTick: number;
}

export type ConsistencyDiscrepancyKind = 'numeric-deviation' | 'unit-conflict' | 'value-conflict';

/** Compact per-claim provenance for the hover evidence payload. */
export interface ConsistencyEvidence {
  readonly claimId: string;
  readonly hwnd: number;
  readonly sourceRef: string;
  readonly normalizedText: string;
  readonly numericValue?: number;
  readonly unit?: string;
  readonly language?: string;
  readonly locale?: string;
  readonly qpcTick: number;
  readonly bounds: Rect;
}

/** Structured hover evidence: pure data consumed by hosts without a popup. */
export interface ConsistencyHoverEvidence {
  readonly discrepancyId: string;
  readonly kind: ConsistencyDiscrepancyKind;
  readonly subjectKey: string;
  readonly headline: string;
  /** Canonical language/locale tags present on the involved claims, if any. */
  readonly languages?: readonly string[];
  readonly claims: readonly ConsistencyEvidence[];
}

/** A deterministic discrepancy emitted by ConsistencyLens.validate(). */
export interface ConsistencyDiscrepancy {
  readonly id: string;
  /** Alias for id; both are the stable discrepancy identifier. */
  readonly discrepancyId: string;
  readonly kind: ConsistencyDiscrepancyKind;
  readonly subjectKey: string;
  readonly claimIds: readonly string[];
  readonly claims: readonly ClaimRecord[];
  readonly normalizedTexts: readonly string[];
  readonly numericValues: readonly number[];
  readonly units: readonly string[];
  readonly baselineClaimId?: string;
  readonly baselineValue?: number;
  readonly maxAbsoluteDeviation?: number;
  readonly maxRelativeDeviation?: number;
  /** Canonical language/locale tags present on the involved claims, if any. */
  readonly languages?: readonly string[];
  readonly tolerance: ConsistencyToleranceWindow;
  readonly absoluteTolerance: number;
  readonly relativeTolerance: number;
  readonly message: string;
  readonly hoverEvidence: ConsistencyHoverEvidence;
}

export interface ConsistencyLensOptions extends ConsistencyTolerance {
  /** Nested form: tolerance: { absolute, relative }. */
  readonly tolerance?: ConsistencyTolerance;
  /** Optional initial claims, inserted in array order before validation. */
  readonly claims?: readonly ClaimRecord[];
}

/** Options for frameless underline and hover-evidence PaintOps. */
export interface ConsistencyPaintOptions {
  /** Underline strip thickness in pixels; default 2. Clamped to claim height. */
  readonly underlineThicknessPx?: number;
  /** Ink colour used for underline accent and evidence text. */
  readonly inkRgb?: readonly [number, number, number];
  readonly ttlMs?: number;
  readonly zIndex?: number;
  readonly opacity?: number;
  /** Maximum evidence text characters when building content. */
  readonly maxEvidenceChars?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError('consistency ' + label + ' must be a finite number');
  }
  return value;
}

function assertHwnd(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new RangeError('consistency ' + label + ' must be a non-negative integer window handle');
  }
  return value;
}

function readToleranceNumber(value: unknown, label: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError('consistency ' + label + ' must be a non-negative finite number');
  }
  return value;
}

function readToleranceWindow(
  input: ConsistencyTolerance | undefined,
  fallback: ConsistencyToleranceWindow,
): ConsistencyToleranceWindow {
  if (input === undefined) return fallback;
  return {
    absolute: readToleranceNumber(input.absoluteTolerance ?? input.absolute, 'absolute tolerance', fallback.absolute),
    relative: readToleranceNumber(input.relativeTolerance ?? input.relative, 'relative tolerance', fallback.relative),
  };
}

function withinToleranceWindow(a: number, b: number, tolerance: ConsistencyToleranceWindow): boolean {
  const difference = Math.abs(a - b);
  if (difference <= tolerance.absolute) return true;
  const scale = Math.max(Math.abs(a), Math.abs(b));
  return difference <= tolerance.relative * scale;
}

/**
 * A pair is within tolerance when the absolute difference is at most the
 * absolute tolerance OR at most relativeTolerance times the larger magnitude.
 */
export function isWithinConsistencyTolerance(
  a: number,
  b: number,
  tolerance: ConsistencyTolerance = {},
): boolean {
  return withinToleranceWindow(a, b, readToleranceWindow(tolerance, {
    absolute: CONSISTENCY_DEFAULT_ABSOLUTE_TOLERANCE,
    relative: CONSISTENCY_DEFAULT_RELATIVE_TOLERANCE,
  }));
}

/** Canonical BCP 47 metadata tag; malformed/unknown tags are ignored fail-open. */
export function normalizeConsistencyLocaleTag(tag: string | undefined): string | undefined {
  if (typeof tag !== 'string' || tag.length > 64) return undefined;
  return normalizeTransformLocaleTag(tag);
}

/**
 * NFKC + EN/JA punctuation folding + whitespace/punctuation-spacing collapse +
 * case fold; trailing sentence punctuation is ignored for stable comparison.
 */
export function normalizeConsistencyText(text: string): string {
  if (typeof text !== 'string') throw new TypeError('consistency normalizedText must be a string');
  const safe = sanitizeTransformText(text, CONSISTENCY_MAX_TEXT_CHARS).text;
  return safe
    .normalize('NFKC')
    // Japanese/typographic punctuation that NFKC deliberately leaves untouched.
    .replace(/、/gu, ',')
    .replace(/。/gu, '.')
    .replace(/[・･]/gu, '·')
    .replace(/[「」『』]/gu, '"')
    .replace(/【/gu, '[')
    .replace(/】/gu, ']')
    .replace(/〜/gu, '~')
    .replace(/[−‐‑‒–—―]/gu, '-')
    .replace(/[“”„]/gu, '"')
    .replace(/[‘’]/gu, "'")
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    // Mixed CJK-ASCII/CJK-CJK boundary whitespace is comparison-only noise.
    .replace(/([\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])[ \t]+/gu, '$1')
    .replace(/[ \t]+([\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])/gu, '$1')
    .replace(/\s*([,.;:!?()\[\]{}"'~·-])\s*/gu, '$1')
    .replace(/[\s.,!?;:、。]+$/u, '')
    .trim();
}

/** Canonical unit key; an empty/whitespace unit is treated as unspecified. */
export function normalizeConsistencyUnit(unit: string | undefined): string | undefined {
  if (unit === undefined) return undefined;
  if (typeof unit !== 'string') throw new TypeError('consistency unit must be a string');
  return normalizeTransformSemanticUnit(unit);
}

function snapshotClaim(input: ClaimRecord): ClaimRecord {
  if (!isRecord(input)) throw new TypeError('consistency claim must be an object');
  const claimId = input.claimId;
  if (typeof claimId !== 'string' || claimId.trim().length === 0) {
    throw new TypeError('consistency claimId must be a non-empty string');
  }
  const hwnd = assertHwnd(input.hwnd, 'claim hwnd');
  const subjectKey = input.subjectKey;
  if (typeof subjectKey !== 'string' || subjectKey.trim().length === 0) {
    throw new TypeError('consistency subjectKey must be a non-empty string');
  }
  const rawBounds = input.bounds as unknown;
  if (!isRecord(rawBounds)) throw new TypeError('consistency bounds must be a rectangle');
  const x = finiteNumber(rawBounds.x, 'bounds.x');
  const y = finiteNumber(rawBounds.y, 'bounds.y');
  const rawWidth = finiteNumber(rawBounds.width, 'bounds.width');
  const rawHeight = finiteNumber(rawBounds.height, 'bounds.height');
  if (rawWidth < 0 || rawHeight < 0) {
    throw new RangeError('consistency bounds width/height must be non-negative');
  }
  const bounds: Rect = Object.freeze({ x, y, width: rawWidth, height: rawHeight });
  const normalizedText = input.normalizedText;
  if (typeof normalizedText !== 'string') {
    throw new TypeError('consistency normalizedText must be a string');
  }
  if (normalizedText.length > CONSISTENCY_MAX_TEXT_CHARS) {
    throw new RangeError('consistency normalizedText exceeds ' + CONSISTENCY_MAX_TEXT_CHARS + ' characters');
  }
  const sourceRef = input.sourceRef;
  if (typeof sourceRef !== 'string') throw new TypeError('consistency sourceRef must be a string');
  const qpcTick = finiteNumber(input.qpcTick, 'qpcTick');
  const numericValue = input.numericValue;
  if (numericValue !== undefined) finiteNumber(numericValue, 'numericValue');
  const unit = input.unit;
  if (unit !== undefined && typeof unit !== 'string') {
    throw new TypeError('consistency unit must be a string when present');
  }
  const language = normalizeConsistencyLocaleTag(input.language);
  const locale = normalizeConsistencyLocaleTag(input.locale);
  const copy: ClaimRecord = {
    claimId,
    hwnd,
    bounds,
    subjectKey,
    ...(numericValue === undefined ? {} : { numericValue }),
    ...(unit === undefined ? {} : { unit }),
    ...(language === undefined ? {} : { language }),
    ...(locale === undefined ? {} : { locale }),
    normalizedText,
    sourceRef,
    qpcTick,
  };
  return Object.freeze(copy);
}

function claimIdCompare(a: ClaimRecord, b: ClaimRecord): number {
  return a.claimId < b.claimId ? -1 : a.claimId > b.claimId ? 1 : 0;
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function languagesForClaims(claims: readonly ClaimRecord[]): string[] {
  const values: string[] = [];
  for (const claim of claims) {
    if (claim.language !== undefined) values.push(claim.language);
    if (claim.locale !== undefined) values.push(claim.locale);
  }
  return uniqueSorted(values);
}

function formatNumber(value: number): string {
  return Object.is(value, -0) ? '0' : String(value);
}

function truncateText(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, Math.max(0, max - 1)) + '…';
}

function summarizeLabels(values: readonly string[], max: number): string {
  if (values.length <= max) return values.join(', ');
  return values.slice(0, max).join(', ') + ', +' + (values.length - max) + ' more';
}

function evidenceFor(claim: ClaimRecord): ConsistencyEvidence {
  return {
    claimId: claim.claimId,
    hwnd: claim.hwnd,
    sourceRef: claim.sourceRef,
    normalizedText: claim.normalizedText,
    ...(claim.numericValue === undefined ? {} : { numericValue: claim.numericValue }),
    ...(claim.unit === undefined ? {} : { unit: claim.unit }),
    ...(claim.language === undefined ? {} : { language: claim.language }),
    ...(claim.locale === undefined ? {} : { locale: claim.locale }),
    qpcTick: claim.qpcTick,
    bounds: claim.bounds,
  };
}

interface DiscrepancySeed {
  readonly id: string;
  readonly kind: ConsistencyDiscrepancyKind;
  readonly subjectKey: string;
  readonly claims: readonly ClaimRecord[];
  readonly normalizedTexts: readonly string[];
  readonly numericValues: readonly number[];
  readonly units: readonly string[];
  readonly languages?: readonly string[];
  readonly baselineClaimId?: string;
  readonly baselineValue?: number;
  readonly maxAbsoluteDeviation?: number;
  readonly maxRelativeDeviation?: number;
  readonly message: string;
}

function buildDiscrepancy(seed: DiscrepancySeed, tolerance: ConsistencyToleranceWindow): ConsistencyDiscrepancy {
  const claims = [...seed.claims].sort(claimIdCompare);
  const core = {
    id: seed.id,
    discrepancyId: seed.id,
    kind: seed.kind,
    subjectKey: seed.subjectKey,
    claimIds: claims.map((claim) => claim.claimId),
    claims,
    normalizedTexts: seed.normalizedTexts,
    numericValues: seed.numericValues,
    units: seed.units,
    ...(seed.languages === undefined || seed.languages.length === 0 ? {} : { languages: seed.languages }),
    ...(seed.baselineClaimId === undefined ? {} : { baselineClaimId: seed.baselineClaimId }),
    ...(seed.baselineValue === undefined ? {} : { baselineValue: seed.baselineValue }),
    ...(seed.maxAbsoluteDeviation === undefined ? {} : { maxAbsoluteDeviation: seed.maxAbsoluteDeviation }),
    ...(seed.maxRelativeDeviation === undefined ? {} : { maxRelativeDeviation: seed.maxRelativeDeviation }),
    tolerance: { absolute: tolerance.absolute, relative: tolerance.relative },
    absoluteTolerance: tolerance.absolute,
    relativeTolerance: tolerance.relative,
    message: seed.message,
  };
  // The hover evidence is pure derived data. Build it on first access so a
  // 2,000-claim validation pays only for the discrepancies actually observed;
  // the enumerable getter keeps JSON serialization and structural checks intact.
  let hoverEvidence: ConsistencyHoverEvidence | undefined;
  Object.defineProperty(core, 'hoverEvidence', {
    enumerable: true,
    configurable: false,
    get(): ConsistencyHoverEvidence {
      if (hoverEvidence === undefined) {
        hoverEvidence = {
          discrepancyId: seed.id,
          kind: seed.kind,
          subjectKey: seed.subjectKey,
          headline: seed.message,
          ...(seed.languages === undefined || seed.languages.length === 0 ? {} : { languages: seed.languages }),
          claims: claims.map(evidenceFor),
        };
      }
      return hoverEvidence;
    },
  });
  return core as unknown as ConsistencyDiscrepancy;
}

/**
 * Local, deterministic consistency engine over ClaimRecord values.
 * All reads/validation are synchronous and allocation-light; no I/O or LLM.
 */
interface CanonicalClaim {
  readonly canonicalText: string;
  readonly canonicalUnit: string | undefined;
  /** Semantic key for textual claims (numbers/currency/units/percent/CJK-boundary fold); lazy for numeric claims. */
  readonly semanticText: string | undefined;
}

export class ConsistencyLens {
  private readonly claimsById = new Map<string, ClaimRecord>();
  private readonly idsBySubject = new Map<string, Set<string>>();
  private readonly idsByHwnd = new Map<number, Set<string>>();
  private readonly toleranceValue: ConsistencyToleranceWindow;
  /** NFKC/whitespace/case-folded projection computed once per stored claim. */
  private readonly canonicalById = new Map<string, CanonicalClaim>();
  /** Subject buckets mutated since the last default validate() pass. */
  private readonly dirtySubjects = new Set<string>();
  /** Cached default-tolerance discrepancy buckets, keyed by subjectKey. */
  private readonly discrepanciesBySubject = new Map<string, ConsistencyDiscrepancy[]>();

  constructor(options: ConsistencyLensOptions = {}) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('consistency lens options must be an object');
    }
    const flat: ConsistencyTolerance = {
      absolute: options.absolute,
      relative: options.relative,
      absoluteTolerance: options.absoluteTolerance,
      relativeTolerance: options.relativeTolerance,
    };
    const flatWindow = readToleranceWindow(flat, {
      absolute: CONSISTENCY_DEFAULT_ABSOLUTE_TOLERANCE,
      relative: CONSISTENCY_DEFAULT_RELATIVE_TOLERANCE,
    });
    this.toleranceValue = readToleranceWindow(options.tolerance, flatWindow);
    if (options.claims !== undefined) {
      if (!Array.isArray(options.claims)) throw new TypeError('consistency lens options.claims must be an array');
      for (const claim of options.claims) this.addClaim(claim);
    }
  }

  get size(): number { return this.claimsById.size; }
  get claimCount(): number { return this.claimsById.size; }
  get subjectCount(): number { return this.idsBySubject.size; }
  get hwndCount(): number { return this.idsByHwnd.size; }
  get tolerance(): ConsistencyToleranceWindow {
    return { absolute: this.toleranceValue.absolute, relative: this.toleranceValue.relative };
  }
  get absoluteTolerance(): number { return this.toleranceValue.absolute; }
  get relativeTolerance(): number { return this.toleranceValue.relative; }

  /** Inserts or replaces a claim and keeps both secondary indexes coherent. */
  addClaim(claim: ClaimRecord): ClaimRecord {
    const stored = snapshotClaim(claim);
    const canonical: CanonicalClaim = {
      canonicalText: normalizeConsistencyText(stored.normalizedText),
      canonicalUnit: normalizeConsistencyUnit(stored.unit),
      semanticText: stored.numericValue === undefined
        ? normalizeTransformTranslationText(stored.normalizedText)
        : undefined,
    };
    const previous = this.claimsById.get(stored.claimId);
    if (previous !== undefined) this.unindex(previous);
    this.claimsById.set(stored.claimId, stored);
    this.canonicalById.set(stored.claimId, canonical);
    this.index(stored);
    // A claim moving to another subject dirties both old and new buckets.
    this.dirtySubjects.add(stored.subjectKey);
    if (previous !== undefined) this.dirtySubjects.add(previous.subjectKey);
    return stored;
  }

  /** Aliases for addClaim; replacement by claimId is idempotent. */
  add(claim: ClaimRecord): ClaimRecord { return this.addClaim(claim); }
  record(claim: ClaimRecord): ClaimRecord { return this.addClaim(claim); }
  ingest(claim: ClaimRecord): ClaimRecord { return this.addClaim(claim); }
  upsertClaim(claim: ClaimRecord): ClaimRecord { return this.addClaim(claim); }

  getClaim(claimId: string): ClaimRecord | undefined {
    return this.claimsById.get(claimId);
  }

  hasClaim(claimId: string): boolean {
    return this.claimsById.has(claimId);
  }

  /** All live claims in insertion order, or only one hwnd bucket. */
  listClaims(hwnd?: number): readonly ClaimRecord[] {
    const ids = hwnd === undefined ? undefined : this.idsByHwnd.get(hwnd);
    if (hwnd !== undefined && ids === undefined) return [];
    const result: ClaimRecord[] = [];
    if (ids !== undefined) {
      for (const id of ids) {
        const claim = this.claimsById.get(id);
        if (claim !== undefined) result.push(claim);
      }
    } else {
      for (const claim of this.claimsById.values()) result.push(claim);
    }
    return result;
  }

  claims(): readonly ClaimRecord[] { return this.listClaims(); }

  claimsForSubject(subjectKey: string): readonly ClaimRecord[] {
    const ids = this.idsBySubject.get(subjectKey);
    if (ids === undefined) return [];
    const result: ClaimRecord[] = [];
    for (const id of ids) {
      const claim = this.claimsById.get(id);
      if (claim !== undefined) result.push(claim);
    }
    return result;
  }

  claimsForHwnd(hwnd: number): readonly ClaimRecord[] {
    return this.listClaims(hwnd);
  }

  subjectKeys(): readonly string[] {
    return [...this.idsBySubject.keys()].sort();
  }

  hwnds(): readonly number[] {
    return [...this.idsByHwnd.keys()].sort((a, b) => a - b);
  }

  /** Removes one claim from both secondary indexes; returns whether it existed. */
  removeClaim(claimId: string): boolean {
    const claim = this.claimsById.get(claimId);
    if (claim === undefined) return false;
    this.unindex(claim);
    this.claimsById.delete(claimId);
    this.canonicalById.delete(claimId);
    this.dirtySubjects.add(claim.subjectKey);
    return true;
  }

  /** Alias for removeClaim. */
  remove(claimId: string): boolean { return this.removeClaim(claimId); }

  /** Removes all claims and both indexes; returns the removed claim count. */
  clear(): number {
    const removed = this.claimsById.size;
    this.claimsById.clear();
    this.idsBySubject.clear();
    this.idsByHwnd.clear();
    this.canonicalById.clear();
    this.dirtySubjects.clear();
    this.discrepanciesBySubject.clear();
    return removed;
  }

  /**
   * Window-close cleanup: touches only the closed hwnd bucket and each removed
   * claim's own subject set. Other windows' claims stay reference-identical.
   */
  evictHwnd(hwnd: number): number {
    const handle = assertHwnd(hwnd, 'evictHwnd hwnd');
    const ids = this.idsByHwnd.get(handle);
    if (ids === undefined) return 0;
    let removed = 0;
    for (const id of [...ids]) {
      const claim = this.claimsById.get(id);
      if (claim === undefined || claim.hwnd !== handle) continue;
      this.claimsById.delete(id);
      this.canonicalById.delete(id);
      const subjectIds = this.idsBySubject.get(claim.subjectKey);
      if (subjectIds !== undefined) {
        subjectIds.delete(id);
        if (subjectIds.size === 0) this.idsBySubject.delete(claim.subjectKey);
      }
      this.dirtySubjects.add(claim.subjectKey);
      removed += 1;
    }
    this.idsByHwnd.delete(handle);
    return removed;
  }

  /**
   * Runs the deterministic consistency scan. Optional overrides replace the
   * lens tolerances for this call only. Results are ordered by subjectKey,
   * then numeric-deviation, unit-conflict, value-conflict.
   */
  validate(overrides?: ConsistencyTolerance): readonly ConsistencyDiscrepancy[] {
    if (overrides !== undefined) {
      // Temporary tolerances bypass the cache entirely: recompute everything
      // without mutating the default-tolerance cache or dirty bookkeeping.
      return this.computeAllDiscrepancies(readToleranceWindow(overrides, this.toleranceValue));
    }
    if (this.dirtySubjects.size > 0) {
      const dirty = [...this.dirtySubjects];
      this.dirtySubjects.clear();
      for (const subjectKey of dirty) {
        const claims = this.sortedClaimsForSubject(subjectKey);
        if (claims.length < 2) {
          this.discrepanciesBySubject.delete(subjectKey);
          continue;
        }
        const bucket: ConsistencyDiscrepancy[] = [];
        this.collectSubjectDiscrepancies(subjectKey, claims, this.toleranceValue, bucket);
        if (bucket.length === 0) this.discrepanciesBySubject.delete(subjectKey);
        else this.discrepanciesBySubject.set(subjectKey, bucket);
      }
    }
    const discrepancies: ConsistencyDiscrepancy[] = [];
    const subjectKeys = [...this.discrepanciesBySubject.keys()].sort();
    for (const subjectKey of subjectKeys) {
      const bucket = this.discrepanciesBySubject.get(subjectKey);
      if (bucket !== undefined) {
        for (const discrepancy of bucket) discrepancies.push(discrepancy);
      }
    }
    return discrepancies;
  }

  private computeAllDiscrepancies(tolerance: ConsistencyToleranceWindow): ConsistencyDiscrepancy[] {
    const discrepancies: ConsistencyDiscrepancy[] = [];
    const subjectKeys = [...this.idsBySubject.keys()].sort();
    for (const subjectKey of subjectKeys) {
      const claims = this.sortedClaimsForSubject(subjectKey);
      if (claims.length < 2) continue;
      this.collectSubjectDiscrepancies(subjectKey, claims, tolerance, discrepancies);
    }
    return discrepancies;
  }

  private sortedClaimsForSubject(subjectKey: string): ClaimRecord[] {
    const ids = this.idsBySubject.get(subjectKey);
    if (ids === undefined || ids.size < 2) return [];
    const claims: ClaimRecord[] = [];
    for (const id of ids) {
      const claim = this.claimsById.get(id);
      if (claim !== undefined) claims.push(claim);
    }
    if (claims.length < 2) return [];
    claims.sort(claimIdCompare);
    return claims;
  }

  private canonicalFor(claim: ClaimRecord): CanonicalClaim {
    const canonical = this.canonicalById.get(claim.claimId);
    if (canonical === undefined) {
      throw new Error('consistency canonical cache is missing claim ' + claim.claimId);
    }
    return canonical;
  }

  detect(overrides?: ConsistencyTolerance): readonly ConsistencyDiscrepancy[] {
    return this.validate(overrides);
  }

  findDiscrepancies(overrides?: ConsistencyTolerance): readonly ConsistencyDiscrepancy[] {
    return this.validate(overrides);
  }

  discrepancies(overrides?: ConsistencyTolerance): readonly ConsistencyDiscrepancy[] {
    return this.validate(overrides);
  }

  /** Frameless underline PaintOps for one discrepancy. */
  underlinePaintOps(discrepancy: ConsistencyDiscrepancy, options: ConsistencyPaintOptions = {}): readonly PaintUpsertOp[] {
    return consistencyUnderlinePaintOps(discrepancy, options);
  }

  /** Frameless hover-evidence text PaintOp for one discrepancy. */
  hoverEvidencePaintOps(discrepancy: ConsistencyDiscrepancy, options: ConsistencyPaintOptions = {}): readonly PaintUpsertOp[] {
    return consistencyHoverEvidencePaintOps(discrepancy, options);
  }

  /** Underlines plus hover evidence, in that order. */
  paintOps(discrepancy: ConsistencyDiscrepancy, options: ConsistencyPaintOptions = {}): readonly PaintUpsertOp[] {
    return consistencyPaintOps(discrepancy, options);
  }

  static fromClaims(claims: readonly ClaimRecord[], options: ConsistencyLensOptions = {}): ConsistencyLens {
    const lens = new ConsistencyLens(options);
    for (const claim of claims) lens.addClaim(claim);
    return lens;
  }

  private index(claim: ClaimRecord): void {
    let subjectIds = this.idsBySubject.get(claim.subjectKey);
    if (subjectIds === undefined) {
      subjectIds = new Set<string>();
      this.idsBySubject.set(claim.subjectKey, subjectIds);
    }
    subjectIds.add(claim.claimId);
    let hwndIds = this.idsByHwnd.get(claim.hwnd);
    if (hwndIds === undefined) {
      hwndIds = new Set<string>();
      this.idsByHwnd.set(claim.hwnd, hwndIds);
    }
    hwndIds.add(claim.claimId);
  }

  private unindex(claim: ClaimRecord): void {
    const subjectIds = this.idsBySubject.get(claim.subjectKey);
    if (subjectIds !== undefined) {
      subjectIds.delete(claim.claimId);
      if (subjectIds.size === 0) this.idsBySubject.delete(claim.subjectKey);
    }
    const hwndIds = this.idsByHwnd.get(claim.hwnd);
    if (hwndIds !== undefined) {
      hwndIds.delete(claim.claimId);
      if (hwndIds.size === 0) this.idsByHwnd.delete(claim.hwnd);
    }
  }

  private collectSubjectDiscrepancies(
    subjectKey: string,
    claims: readonly ClaimRecord[],
    tolerance: ConsistencyToleranceWindow,
    output: ConsistencyDiscrepancy[],
  ): void {
    const numericClaims = claims.filter((claim) => claim.numericValue !== undefined);

    if (numericClaims.length >= 2) {
      const groups = new Map<string | undefined, ClaimRecord[]>();
      for (const claim of numericClaims) {
        const unitKey = this.canonicalFor(claim).canonicalUnit;
        const group = groups.get(unitKey);
        if (group === undefined) groups.set(unitKey, [claim]);
        else group.push(claim);
      }
      const groupKeys = [...groups.keys()].sort((a, b) => {
        const left = a ?? '';
        const right = b ?? '';
        return left < right ? -1 : left > right ? 1 : 0;
      });
      for (const unitKey of groupKeys) {
        const group = groups.get(unitKey);
        if (group === undefined || group.length < 2) continue;
        group.sort((a, b) => {
          const av = a.numericValue as number;
          const bv = b.numericValue as number;
          if (av !== bv) return av - bv;
          if (a.qpcTick !== b.qpcTick) return a.qpcTick - b.qpcTick;
          return claimIdCompare(a, b);
        });
        const baseline = group[0] as ClaimRecord;
        const last = group[group.length - 1] as ClaimRecord;
        const baselineValue = baseline.numericValue as number;
        const lastValue = last.numericValue as number;
        if (withinToleranceWindow(baselineValue, lastValue, tolerance)) continue;
        const outliers = group.filter((claim) => !withinToleranceWindow(baselineValue, claim.numericValue as number, tolerance));
        const participants = [baseline, ...outliers];
        const absoluteDeviation = Math.abs(lastValue - baselineValue);
        const scale = Math.max(Math.abs(baselineValue), Math.abs(lastValue));
        const relativeDeviation = scale === 0 ? 0 : absoluteDeviation / scale;
        const numericValues = participants.map((claim) => claim.numericValue as number).sort((a, b) => a - b);
        const unitSuffix = unitKey === undefined ? '<unitless>' : unitKey;
        output.push(buildDiscrepancy({
          id: 'numeric-deviation:' + subjectKey + ':' + unitSuffix,
          kind: 'numeric-deviation',
          subjectKey,
          claims: participants,
          normalizedTexts: uniqueSorted(participants.map((claim) => this.canonicalFor(claim).canonicalText)),
          numericValues,
          units: unitKey === undefined ? [] : [unitKey],
          languages: languagesForClaims(participants),
          baselineClaimId: baseline.claimId,
          baselineValue,
          maxAbsoluteDeviation: absoluteDeviation,
          maxRelativeDeviation: relativeDeviation,
          message: 'Numeric deviation for "' + subjectKey + '": ' + formatNumber(baselineValue) + ' vs ' + formatNumber(lastValue)
            + ' (difference ' + formatNumber(absoluteDeviation) + ', relative ' + formatNumber(relativeDeviation)
            + '; tolerance absolute ' + formatNumber(tolerance.absolute) + ', relative ' + formatNumber(tolerance.relative) + ')',
        }, tolerance));
      }
    }

    const unitGroups = new Map<string, ClaimRecord[]>();
    for (const claim of claims) {
      const unitKey = this.canonicalFor(claim).canonicalUnit;
      if (unitKey === undefined) continue;
      const group = unitGroups.get(unitKey);
      if (group === undefined) unitGroups.set(unitKey, [claim]);
      else group.push(claim);
    }
    if (unitGroups.size > 1) {
      const units = [...unitGroups.keys()].sort();
      const unitClaims = claims.filter((claim) => this.canonicalFor(claim).canonicalUnit !== undefined);
      output.push(buildDiscrepancy({
        id: 'unit-conflict:' + subjectKey,
        kind: 'unit-conflict',
        subjectKey,
        claims: unitClaims,
        normalizedTexts: uniqueSorted(unitClaims.map((claim) => this.canonicalFor(claim).canonicalText)),
        numericValues: unitClaims
          .filter((claim) => claim.numericValue !== undefined)
          .map((claim) => claim.numericValue as number)
          .sort((a, b) => a - b),
        units,
        languages: languagesForClaims(unitClaims),
        message: 'Unit conflict for "' + subjectKey + '": ' + summarizeLabels(units, 6),
      }, tolerance));
    }

    const textualClaims = claims.filter((claim) => claim.numericValue === undefined
      && this.canonicalFor(claim).canonicalText.length > 0);
    if (textualClaims.length >= 2) {
      const textGroups = new Map<string, ClaimRecord[]>();
      for (const claim of textualClaims) {
        const canonical = this.canonicalFor(claim);
        const textKey = canonical.semanticText && canonical.semanticText.length > 0
          ? canonical.semanticText
          : canonical.canonicalText;
        const group = textGroups.get(textKey);
        if (group === undefined) textGroups.set(textKey, [claim]);
        else group.push(claim);
      }
      if (textGroups.size > 1) {
        const normalizedTexts = uniqueSorted(textualClaims.map((claim) => this.canonicalFor(claim).canonicalText));
        const labels = normalizedTexts.map((text) => '"' + truncateText(text, 80) + '"');
        output.push(buildDiscrepancy({
          id: 'value-conflict:' + subjectKey,
          kind: 'value-conflict',
          subjectKey,
          claims: textualClaims,
          normalizedTexts,
          numericValues: [],
          units: uniqueSorted(textualClaims
            .map((claim) => this.canonicalFor(claim).canonicalUnit)
            .filter((unit): unit is string => unit !== undefined)),
          languages: languagesForClaims(textualClaims),
          message: 'Explicit value conflict for "' + subjectKey + '": ' + summarizeLabels(labels, 4),
        }, tolerance));
      }
    }
  }
}

/** Convenience factory. */
export function createConsistencyLens(options: ConsistencyLensOptions = {}): ConsistencyLens {
  return new ConsistencyLens(options);
}

/** One-shot validation over an array of claims (claims are not retained). */
export function validateConsistency(
  claims: readonly ClaimRecord[],
  options: ConsistencyLensOptions = {},
): readonly ConsistencyDiscrepancy[] {
  return ConsistencyLens.fromClaims(claims, options).validate();
}

function validateRgb(value: readonly [number, number, number], label: string): [number, number, number] {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new RangeError('consistency ' + label + ' must be an [r, g, b] tuple');
  }
  for (const channel of value) {
    if (typeof channel !== 'number' || !Number.isFinite(channel) || channel < 0 || channel > 255) {
      throw new RangeError('consistency ' + label + ' channels must be finite numbers in 0..255');
    }
  }
  return [value[0] as number, value[1] as number, value[2] as number];
}

interface ResolvedPaintOptions {
  readonly thickness: number;
  readonly inkRgb: [number, number, number];
  readonly ttlMs: number;
  readonly zIndex: number;
  readonly opacity: number;
  readonly maxEvidenceChars: number;
}

function resolvePaintOptions(options: ConsistencyPaintOptions): ResolvedPaintOptions {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('consistency paint options must be an object');
  }
  const thickness = options.underlineThicknessPx ?? CONSISTENCY_UNDERLINE_THICKNESS_PX;
  if (typeof thickness !== 'number' || !Number.isFinite(thickness) || thickness <= 0) {
    throw new RangeError('consistency underlineThicknessPx must be a positive finite number');
  }
  const ink = validateRgb(options.inkRgb ?? CONSISTENCY_DEFAULT_INK_RGB, 'inkRgb');
  const ttlMs = options.ttlMs ?? CONSISTENCY_DEFAULT_PAINT_TTL_MS;
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError('consistency ttlMs must be a positive finite number');
  }
  const zIndex = options.zIndex ?? CONSISTENCY_DEFAULT_PAINT_Z_INDEX;
  if (typeof zIndex !== 'number' || !Number.isFinite(zIndex)) {
    throw new RangeError('consistency zIndex must be finite');
  }
  const opacity = options.opacity ?? 1;
  if (typeof opacity !== 'number' || !Number.isFinite(opacity) || opacity < 0 || opacity > 1) {
    throw new RangeError('consistency opacity must be in 0..1');
  }
  const maxEvidenceChars = options.maxEvidenceChars ?? 320;
  if (typeof maxEvidenceChars !== 'number' || !Number.isFinite(maxEvidenceChars) || maxEvidenceChars < 1) {
    throw new RangeError('consistency maxEvidenceChars must be a positive number');
  }
  return { thickness, inkRgb: ink, ttlMs, zIndex, opacity, maxEvidenceChars: Math.floor(maxEvidenceChars) };
}

function consistencySemantics(
  role: SpatialPaintSemantics['role'],
  claim: ClaimRecord,
  parameters: Record<string, number | string | boolean>,
  sourceRect: Rect,
): SpatialPaintSemantics {
  return {
    role,
    sourceHostKey: 'hwnd:' + claim.hwnd,
    targetHostKey: 'hwnd:' + claim.hwnd,
    sourceObjectId: claim.claimId,
    sourceRect,
    parameters,
  };
}

/**
 * Shared hover-evidence semantics. An optional pre-serialized hoverEvidenceJson
 * is reused when present (Proposal 67) so composite callers serialize once;
 * callers that omit it keep the original JSON.stringify fallback.
 */
function hoverEvidenceParameters(
  discrepancy: ConsistencyDiscrepancy,
  hoverEvidenceJson?: string,
): Record<string, number | string | boolean> {
  return {
    consistency: 'hover-evidence',
    discrepancyId: discrepancy.discrepancyId,
    discrepancyKind: discrepancy.kind,
    subjectKey: discrepancy.subjectKey,
    hoverOnly: true,
    hoverEvidence: hoverEvidenceJson ?? JSON.stringify(discrepancy.hoverEvidence),
  };
}

/**
 * Thin ink underline strips, one per participating claim. The strip sits on
 * the claim's bottom edge; style intentionally has no backgroundRgb, rect
 * uses kind outline on a 2px-high strip (not a card), and no surfaceMode is
 * set, so the underlying pixels stay visible. Hover evidence is carried in
 * semantics.parameters.hoverEvidence / hoverOnly.
 */
export function consistencyUnderlinePaintOps(
  discrepancy: ConsistencyDiscrepancy,
  options: ConsistencyPaintOptions = {},
  hoverEvidenceJson?: string,
): readonly PaintUpsertOp[] {
  const resolved = resolvePaintOptions(options);
  const serializedHoverEvidence = hoverEvidenceJson ?? JSON.stringify(discrepancy.hoverEvidence);
  const ops: PaintUpsertOp[] = [];
  for (const claim of discrepancy.claims) {
    const height = Math.min(resolved.thickness, Math.max(1, claim.bounds.height));
    const y = claim.bounds.y + Math.max(0, claim.bounds.height) - height;
    const rect: Rect = {
      x: claim.bounds.x,
      y,
      width: Math.max(1, claim.bounds.width),
      height,
    };
    const style: OverlayStyle = { accentRgb: resolved.inkRgb, opacity: resolved.opacity };
    ops.push({
      op: 'upsert',
      id: 'consistency:underline:' + discrepancy.discrepancyId + ':' + claim.claimId,
      rect,
      kind: 'outline',
      content: '',
      zIndex: resolved.zIndex,
      ttlMs: resolved.ttlMs,
      opacity: resolved.opacity,
      style,
      semantics: consistencySemantics('annotation', claim, {
        consistency: 'underline',
        discrepancyId: discrepancy.discrepancyId,
        discrepancyKind: discrepancy.kind,
        subjectKey: discrepancy.subjectKey,
        hoverOnly: true,
        hoverEvidence: serializedHoverEvidence,
      }, claim.bounds),
    });
  }
  return ops;
}

/**
 * A frameless text op carrying the discrepancy evidence. It defaults to
 * kind text with NO style.backgroundRgb, so the native overlay paints ink
 * only (no card). semantics.parameters.hoverOnly marks it for host-side
 * hover gating; there is no popup window or focus-changing field.
 */
export function consistencyHoverEvidencePaintOps(
  discrepancy: ConsistencyDiscrepancy,
  options: ConsistencyPaintOptions = {},
  hoverEvidenceJson?: string,
): readonly PaintUpsertOp[] {
  if (discrepancy.claims.length === 0) return [];
  const resolved = resolvePaintOptions(options);
  const primary = discrepancy.claims[0] as ClaimRecord;
  const sourceSummary = summarizeLabels(discrepancy.claims.slice(0, 4).map((claim) =>
    claim.claimId + ' <- ' + claim.sourceRef + ' @qpc=' + claim.qpcTick), 4);
  const content = truncateText(discrepancy.message + ' Evidence: ' + sourceSummary, resolved.maxEvidenceChars);
  const evidenceHeight = 18;
  const aboveY = primary.bounds.y - evidenceHeight - 4;
  const rect: Rect = {
    x: primary.bounds.x,
    y: aboveY >= 0 ? aboveY : primary.bounds.y + primary.bounds.height + 4,
    width: Math.max(160, Math.min(480, Math.max(1, primary.bounds.width))),
    height: evidenceHeight,
  };
  const style: OverlayStyle = { textRgb: resolved.inkRgb, accentRgb: resolved.inkRgb };
  const hover = hoverEvidenceParameters(discrepancy, hoverEvidenceJson);
  return [{
    op: 'upsert',
    id: 'consistency:hover-evidence:' + discrepancy.discrepancyId,
    rect,
    kind: 'text',
    content,
    zIndex: resolved.zIndex + 1,
    ttlMs: resolved.ttlMs,
    opacity: resolved.opacity,
    fontSize: 12,
    style,
    semantics: consistencySemantics('hint', primary, hover, primary.bounds),
  }];
}

/** Underlines plus hover-evidence text (underlines first). */
export function consistencyPaintOps(
  discrepancy: ConsistencyDiscrepancy,
  options: ConsistencyPaintOptions = {},
): readonly PaintUpsertOp[] {
  // Proposal 67: serialize the hover evidence exactly once per discrepancy and
  // share it with both lanes instead of re-stringifying in each helper.
  const hoverEvidenceJson = JSON.stringify(discrepancy.hoverEvidence);
  return [
    ...consistencyUnderlinePaintOps(discrepancy, options, hoverEvidenceJson),
    ...consistencyHoverEvidencePaintOps(discrepancy, options, hoverEvidenceJson),
  ];
}

/** Alias kept for readable call sites that already name the discrepancy. */
export const discrepancyPaintOps = consistencyPaintOps;
export const consistencyDiscrepancyPaintOps = consistencyPaintOps;
