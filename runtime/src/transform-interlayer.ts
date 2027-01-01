import type { PaintOp, PaintUpsertOp, Rect, SpatialPaintSemantics } from './types.js';
import { SpatialSnapshotStore, normalizeRect, rectsEqual } from './spatial-patch.js';
import type { OverlayObjectSnapshot, SpatialSnapshotStoreOptions } from './spatial-patch.js';
import { planNodeToChartTransform, type AsyncChartExtractionPlan } from './multimodal-gates.js';
import type { Substrate } from './living-node.js';

/**
 * #374 P-5 production hook: enforce honest async extraction skeletons for
 * `substrate: 'pixel'` (and other non-vector substrates) before starting a
 * transform interlayer session targeting a chart.
 */
export function planTransformInterlayerChart(
  nodeId: string,
  sourceSubstrate: Substrate,
  jobId: string,
): AsyncChartExtractionPlan {
  return planNodeToChartTransform(nodeId, sourceSubstrate, jobId);
}

/**
 * Per-store reference counts for an original-version pin shared by transform
 * sessions. Weak so the bookkeeping dies with the store itself. `owned` records
 * whether the first session actually acquired the pin, so disposal never
 * removes a pin another owner placed beforehand.
 */
interface TransformPinReference {
  count: number;
  owned: boolean;
}

const transformPinReferences = new WeakMap<SpatialSnapshotStore, Map<number, TransformPinReference>>();

function acquireTransformPin(store: SpatialSnapshotStore, version: number): void {
  let references = transformPinReferences.get(store);
  if (references === undefined) {
    references = new Map<number, TransformPinReference>();
    transformPinReferences.set(store, references);
  }
  const existing = references.get(version);
  if (existing !== undefined) {
    existing.count += 1;
    return;
  }
  const wasPinned = store.isPinned(version);
  const acquired = store.pin(version);
  references.set(version, { count: 1, owned: acquired && !wasPinned });
}

function releaseTransformPin(store: SpatialSnapshotStore, version: number): void {
  const references = transformPinReferences.get(store);
  const reference = references?.get(version);
  if (references === undefined || reference === undefined) return;
  if (reference.count > 1) {
    reference.count -= 1;
    return;
  }
  references.delete(version);
  if (references.size === 0) transformPinReferences.delete(store);
  if (reference.owned) store.unpin(version);
}

/**
 * Universal streaming transform interlayer (issue #156 capabilities 1 and 2).
 *
 * It knows nothing about what an element represents: callers bind any
 * elementId + bounds + sourceHwnd, then drive a reversible CoW branch through
 * a skeleton -> streaming -> ready lifecycle.
 *
 * Semantics:
 * - `complexity` is a continuous damping scalar normalized to [0, 1]. 0.0
 *   projects only the frameless skeleton placeholder, 1.0 projects all of the
 *   buffered semantic content, and every intermediate value projects a
 *   proportional prefix (never tiered).
 * - `remapLocale` is an optional canonical BCP 47 tag carried on every PaintOp
 *   so the host renderer can remap labels locally. It also localises the
 *   skeleton placeholder label.
 * - enter() synchronously returns the first-frame skeleton as a `begin`
 *   PaintOp; pushChunk() returns in-place `delta` ops on the same streamId;
 *   ready() closes the stream with a `ready` op. No network or model round
 *   trip is involved at any point.
 * - Lifecycle and semantic changes commit a copy-on-write snapshot in a
 *   dedicated SpatialSnapshotStore branch; streaming chunks accumulate in
 *   memory (optional `snapshotEveryNChunks` cadence) instead of committing
 *   per token. The original version is pinned against bounded eviction.
 *   rollback() is a local pointer move back to the original snapshot version
 *   plus a `remove` of the transient ink.
 */

/** Wire-format revision for this interlayer contract. */
export const TRANSFORM_INTERLAYER_PROTOCOL_VERSION = 1 as const;
/** enter() must return the first-frame skeleton synchronously within this budget. */
export const TRANSFORM_INTERLAYER_SKELETON_BUDGET_MS = 300;
/** rollback() must restore the original snapshot locally within this budget. */
export const TRANSFORM_INTERLAYER_ROLLBACK_BUDGET_MS = 50;
export const TRANSFORM_INTERLAYER_DEFAULT_KIND = 'text' as const;
/** Hard bound for the per-session streaming text buffer (UTF-16 code units). */
export const TRANSFORM_INTERLAYER_MAX_CONTENT_CHARS = 65_536;

const TRANSFORM_INTERLAYER_KINDS = ['text', 'callout', 'outline', 'image_patch', 'glint', 'diagram', 'quiz'] as const;

export type TransformPhase = 'idle' | 'skeleton' | 'streaming' | 'ready' | 'rolled_back';

/** Continuous semantic controls for the transform interlayer. */
export interface TransformInterlayerSemantics {
  /** Semantic damping/complexity scalar, normalized to 0.0..=1.0. */
  readonly complexity: number;
  /** Optional canonical BCP 47 locale tag for local semantic remapping. */
  readonly remapLocale?: string;
}

/** The element binding: any element in any source host window. */
export interface TransformInterlayerTarget {
  readonly elementId: string;
  readonly bounds: Rect;
  readonly sourceHwnd: number;
}

/** One streaming chunk. Text is appended; the controls may be adjusted inline. */
export interface TransformInterlayerChunk {
  /** Incremental semantic text appended to the buffered content. */
  readonly contentDelta?: string;
  /** Alias for contentDelta. */
  readonly text?: string;
  /** Optional inline complexity adjustment (same normalization as adjustComplexity). */
  readonly complexity?: number;
  /** Optional inline locale remap (same validation as setRemapLocale). */
  readonly remapLocale?: string;
}

export interface TransformInterlayerSessionOptions {
  readonly target: TransformInterlayerTarget;
  /** Initial complexity in [0, 1]; defaults to 1 (full semantic content). */
  readonly complexity?: number;
  readonly remapLocale?: string;
  /** Overlay kind for the emitted PaintOps; defaults to 'text'. */
  readonly kind?: PaintUpsertOp['kind'];
  /** Transient stream id / overlay id; defaults to transform:<elementId>. */
  readonly streamId?: string;
  readonly ttlMs?: number;
  readonly zIndex?: number;
  /** Optional shared CoW store whose current version already holds the element. */
  readonly store?: SpatialSnapshotStore;
  /** Options for the private store created when no shared store is supplied. */
  readonly storeOptions?: SpatialSnapshotStoreOptions;
  /**
   * Optional CoW commit cadence for streaming chunks. When omitted (default),
   * chunks accumulate in memory only and the store receives a snapshot only
   * at lifecycle/semantic boundaries (enter, ready, semantic adjustment).
   * Set to N to also commit every N accepted chunks while streaming.
   */
  readonly snapshotEveryNChunks?: number;
  /** Original object snapshot when the session owns its store. */
  readonly originalObject?: OverlayObjectSnapshot;
  /** Explicit CoW branch id; defaults to transform:<sourceHwnd>:<elementId>. */
  readonly branchId?: string;
  /** Injectable monotonic clock (ms) used only for local latency evidence. */
  readonly now?: () => number;
  /** Optional registry that owns this session for hwnd-scoped disposal. */
  readonly registry?: TransformSessionRegistry;
}

/** The transform state committed into the CoW snapshot payload. */
export interface TransformInterlayerSnapshotPayload {
  readonly kind: 'newtype.transform-interlayer';
  readonly protocolVersion: typeof TRANSFORM_INTERLAYER_PROTOCOL_VERSION;
  readonly elementId: string;
  readonly sourceHwnd: number;
  readonly streamId: string;
  readonly phase: TransformPhase;
  readonly complexity: number;
  readonly remapLocale?: string;
  /** Raw semantic buffer accumulated from chunks. */
  readonly content: string;
  /** What the current complexity projects from that buffer (or the skeleton). */
  readonly projectedContent: string;
  readonly chunkCount: number;
  /** Monotonic clock reading (ms), not a wall-clock timestamp. */
  readonly updatedAtMs: number;
}

export interface TransformInterlayerDiagnostics {
  readonly phase: TransformPhase;
  readonly complexity: number;
  readonly remapLocale?: string;
  readonly chunkCount: number;
  readonly version: number;
  readonly originalVersion: number;
  readonly lastEnterMs: number;
  readonly lastRollbackMs: number;
}

/** Validates the continuous complexity scalar and returns it unchanged. */
export function normalizeTransformComplexity(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError('transform complexity must be a finite number normalized to [0, 1]');
  }
  if (value < 0 || value > 1) {
    throw new RangeError('transform complexity must be normalized to [0, 1]');
  }
  return value;
}

/**
 * Continuous semantic damping projection: [0,1] complexity selects a
 * proportional prefix of the buffered content (0 = nothing, 1 = everything).
 * Code-point aware so a surrogate pair is never split.
 */
export function projectTransformContent(content: string, complexity: number): string {
  const scalar = normalizeTransformComplexity(complexity);
  if (content.length === 0 || scalar <= 0) return '';
  if (scalar >= 1) return content;
  const codePoints = Array.from(content);
  const budget = Math.round(codePoints.length * scalar);
  if (budget <= 0) return '';
  return codePoints.slice(0, budget).join('');
}

/** Hard bound for a single translation-consistency input (never unbounded work). */
export const TRANSFORM_TRANSLATION_MAX_CHARS = 16384;
export const TRANSFORM_TRANSLATION_MAX_PROTECTED_TERMS = 64;
export const TRANSFORM_TRANSLATION_MAX_TERM_CHARS = 128;

export interface TransformSanitizedText {
  readonly text: string;
  readonly truncated: boolean;
  readonly invalidUnicode: boolean;
  readonly controlsRemoved: boolean;
}

export interface TransformSemanticTokens {
  readonly numbers: readonly string[];
  readonly currencies: readonly string[];
  readonly units: readonly string[];
  readonly percentages: readonly string[];
}

export type TransformTranslationConsistencyStatus =
  | 'consistent'
  | 'inconsistent'
  | 'empty'
  | 'oversized'
  | 'unsafe_input'
  | 'invalid_input';

export interface TransformTranslationConsistencyOptions {
  /** Caller-supplied protected terminology/proper nouns; invalid entries are ignored safely. */
  readonly protectedTerms?: readonly string[];
  /** Auto-protect mixed-case/acronym/digit-bearing ASCII proper nouns (default true). */
  readonly autoProperNouns?: boolean;
  /** Bounded input length (default TRANSFORM_TRANSLATION_MAX_CHARS). */
  readonly maxChars?: number;
}

export interface TransformTranslationConsistencyReport {
  readonly ok: boolean;
  readonly status: TransformTranslationConsistencyStatus;
  /** True when malformed input was safely sanitized/truncated instead of throwing. */
  readonly safeFallback: boolean;
  readonly warnings: readonly string[];
  readonly normalizedSource: string;
  readonly normalizedCandidate: string;
  readonly sourceTokens: TransformSemanticTokens;
  readonly candidateTokens: TransformSemanticTokens;
  readonly missingTokens: TransformSemanticTokens;
  readonly extraTokens: TransformSemanticTokens;
  readonly requiredTerms: readonly string[];
  readonly missingTerms: readonly string[];
  readonly extraTerms: readonly string[];
  readonly boundaryNormalized: boolean;
}

const TRANSFORM_UNIT_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  ms: 'ms', msec: 'ms', 'ミリ秒': 'ms', '毫秒': 'ms',
  s: 's', sec: 's', secs: 's', second: 's', seconds: 's', '秒': 's', '秒钟': 's',
  min: 'min', mins: 'min', minute: 'min', minutes: 'min', '分': 'min', '分钟': 'min',
  h: 'h', hr: 'h', hrs: 'h', hour: 'h', hours: 'h', '時間': 'h', '小时': 'h',
  mm: 'mm', millimeter: 'mm', millimeters: 'mm', 'ミリメートル': 'mm', '毫米': 'mm',
  cm: 'cm', centimeter: 'cm', centimeters: 'cm', 'センチメートル': 'cm', '厘米': 'cm',
  m: 'm', meter: 'm', meters: 'm', 'メートル': 'm', '米': 'm',
  km: 'km', kilometer: 'km', kilometers: 'km', 'キロメートル': 'km', '千米': 'km', '公里': 'km',
  g: 'g', gram: 'g', grams: 'g', 'グラム': 'g', '克': 'g',
  kg: 'kg', kilogram: 'kg', kilograms: 'kg', 'キログラム': 'kg', '千克': 'kg', '公斤': 'kg',
  b: 'b', byte: 'b', bytes: 'b', 'バイト': 'b', '字节': 'b',
  kb: 'kb', kilobyte: 'kb', kilobytes: 'kb', 'キロバイト': 'kb', '千字节': 'kb',
  mb: 'mb', megabyte: 'mb', megabytes: 'mb', 'メガバイト': 'mb', '兆字节': 'mb',
  gb: 'gb', gigabyte: 'gb', gigabytes: 'gb', 'ギガバイト': 'gb', '吉字节': 'gb',
  hz: 'hz', hertz: 'hz', 'ヘルツ': 'hz', '赫兹': 'hz',
  '°c': '°c', '℃': '°c', '摂氏': '°c', celsius: '°c', '摄氏度': '°c',
  px: 'px', pixel: 'px', pixels: 'px', 'ピクセル': 'px', '像素': 'px',
  pt: 'pt', dpi: 'dpi', fps: 'fps', bps: 'bps', kbps: 'kbps', mbps: 'mbps',
  usd: 'usd', 'ドル': 'usd', '米ドル': 'usd', dollar: 'usd', dollars: 'usd', '$': 'usd',
  jpy: 'jpy', '円': 'jpy', yen: 'jpy', '¥': 'jpy', '￥': 'jpy',
  eur: 'eur', 'ユーロ': 'eur', euro: 'eur', euros: 'eur', '€': 'eur',
  gbp: 'gbp', 'ポンド': 'gbp', pound: 'gbp', pounds: 'gbp', '£': 'gbp',
  cny: 'cny', rmb: 'cny', '元': 'cny', '人民币': 'cny', '人民元': 'cny', yuan: 'cny',
  '%': '%', 'パーセント': '%', percent: '%', percents: '%',
});

const TRANSFORM_CURRENCY_PREFIX: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ['¥', 'jpy'], ['￥', 'jpy'], ['$', 'usd'], ['€', 'eur'], ['£', 'gbp'], ['₩', 'krw'], ['₹', 'inr'],
  ['人民币', 'cny'], ['人民元', 'cny'], ['米ドル', 'usd'], ['ドル', 'usd'], ['ユーロ', 'eur'], ['ポンド', 'gbp'], ['ルピー', 'inr'],
  ['jpy', 'jpy'], ['usd', 'usd'], ['eur', 'eur'], ['gbp', 'gbp'], ['cny', 'cny'], ['rmb', 'cny'], ['krw', 'krw'], ['inr', 'inr'],
  ['円', 'jpy'], ['元', 'cny'], ['원', 'krw'],
]);
const TRANSFORM_CURRENCY_SUFFIX: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ['人民元', 'cny'], ['人民币', 'cny'], ['ドル', 'usd'], ['米ドル', 'usd'], ['ユーロ', 'eur'], ['ポンド', 'gbp'],
  ['dollars', 'usd'], ['dollar', 'usd'], ['euros', 'eur'], ['euro', 'eur'], ['pounds', 'gbp'], ['pound', 'gbp'],
  ['yen', 'jpy'], ['yuan', 'cny'], ['rmb', 'cny'], ['jpy', 'jpy'], ['usd', 'usd'], ['eur', 'eur'], ['gbp', 'gbp'], ['cny', 'cny'], ['krw', 'krw'], ['inr', 'inr'],
  ['円', 'jpy'], ['元', 'cny'], ['원', 'krw'], ['ルピー', 'inr'], ['₩', 'krw'], ['₹', 'inr'],
]);
const TRANSFORM_PERCENT_WORDS = ['パーセント', 'percents', 'percent'];
const TRANSFORM_NON_PHYSICAL_UNITS = new Set(['jpy', 'usd', 'eur', 'gbp', 'cny', 'krw', 'inr', '%']);
const TRANSFORM_NUMBER_BODY = '(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?';

function escapeTransformRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function canonicalTransformNumber(raw: string): string {
  let value = raw.replace(/,/g, '').trim();
  if (value.startsWith('+')) value = value.slice(1);
  value = value.replace(/^(-?)0+(?=\d)/, '$1');
  if (/^-?0(?:\.0*)?$/.test(value)) value = '0';
  if (value.includes('.')) value = value.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  return value;
}

function removeTransformCjkBoundarySpaces(text: string): string {
  return text
    .replace(/([\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])[ \t]+/gu, '$1')
    .replace(/[ \t]+([\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF])/gu, '$1');
}

/** Safe bounded Unicode/control sanitizer: never throws; malformed halves become U+FFFD. */
export function sanitizeTransformText(text: string, maxChars: number = TRANSFORM_TRANSLATION_MAX_CHARS): TransformSanitizedText {
  if (typeof text !== 'string') return { text: '', truncated: false, invalidUnicode: false, controlsRemoved: false };
  const rawLimit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : TRANSFORM_TRANSLATION_MAX_CHARS;
  const limit = Math.max(1, Math.min(rawLimit, 65536));
  let truncated = false;
  let input = text;
  if (input.length > limit) {
    truncated = true;
    input = input.slice(0, limit);
    const last = input.charCodeAt(input.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) input = input.slice(0, -1);
  }
  let out = '';
  let invalidUnicode = false;
  let controlsRemoved = false;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input.slice(i, i + 2);
        i += 1;
      } else {
        invalidUnicode = true;
        out += '\uFFFD';
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) { invalidUnicode = true; out += '\uFFFD'; continue; }
    if (code === 0x0d) { out += '\n'; if (input.charCodeAt(i + 1) === 0x0a) i += 1; continue; }
    if (code === 0x09 || code === 0x0a) { out += input[i]; continue; }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) { controlsRemoved = true; continue; }
    if ((code >= 0x200b && code <= 0x200f) || (code >= 0x202a && code <= 0x202e)
      || (code >= 0x2060 && code <= 0x206f) || code === 0xfeff || code === 0x2028 || code === 0x2029) {
      controlsRemoved = true;
      continue;
    }
    out += input[i];
  }
  return { text: out, truncated, invalidUnicode, controlsRemoved };
}

/** Canonical unit/currency/percent alias; keeps existing unknown-unit spellings verbatim. */
export function normalizeTransformSemanticUnit(unit: string | undefined): string | undefined {
  if (unit === undefined) return undefined;
  if (typeof unit !== 'string') throw new TypeError('transform semantic unit must be a string');
  const safe = sanitizeTransformText(unit, 128).text;
  const canonical = safe.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
  if (canonical.length === 0) return undefined;
  return TRANSFORM_UNIT_ALIASES[canonical] ?? canonical;
}

function canonicalizeTransformSemanticText(raw: string): string {
  let text = raw.normalize('NFKC');
  text = text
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
    .toLowerCase();
  // Percent wording -> canonical % suffix (NFKC already folded full-width ％).
  for (const word of TRANSFORM_PERCENT_WORDS) {
    const suffix = /^[a-z]+$/.test(word) ? '(?![a-z])' : '';
    text = text.replace(new RegExp('(' + TRANSFORM_NUMBER_BODY + ')\\s*' + escapeTransformRegExp(word) + suffix, 'gu'), '$1%');
  }
  text = text.replace(new RegExp('(' + TRANSFORM_NUMBER_BODY + ')\\s*%', 'gu'), '$1%');
  // Currency symbols/codes/words adjacent to a number -> number + canonical ISO code.
  for (const [token, code] of TRANSFORM_CURRENCY_PREFIX) {
    const prefix = /^[a-z]+$/.test(token) ? '(?<![a-z])' : '';
    text = text.replace(new RegExp(prefix + escapeTransformRegExp(token) + '\\s*(' + TRANSFORM_NUMBER_BODY + ')', 'gu'), (_match, number) => number + code);
  }
  for (const [token, code] of TRANSFORM_CURRENCY_SUFFIX) {
    const suffix = /^[a-z]+$/.test(token) ? '(?![a-z])' : '';
    text = text.replace(new RegExp('(' + TRANSFORM_NUMBER_BODY + ')\\s*' + escapeTransformRegExp(token) + suffix, 'gu'), '$1' + code);
  }
  // Known unit aliases after a number -> compact canonical unit suffix.
  const unitEntries = Object.entries(TRANSFORM_UNIT_ALIASES).sort((left, right) => right[0].length - left[0].length);
  for (const [alias, canonical] of unitEntries) {
    if (alias === '%' || /^[a-z]+$/.test(alias) && alias.length > 20) continue;
    const suffix = /^[a-z]+$/.test(alias) ? '(?![a-z])' : '';
    text = text.replace(new RegExp('(' + TRANSFORM_NUMBER_BODY + ')\\s*' + escapeTransformRegExp(alias) + suffix, 'gu'), '$1' + canonical);
  }
  text = text.replace(/(?<![a-z0-9])([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)/gu, (_match, number) => canonicalTransformNumber(number));
  text = text.replace(/\s+/gu, ' ').trim();
  text = removeTransformCjkBoundarySpaces(text);
  text = text.replace(/\s*([,.;:!?()\[\]{}"'~·-])\s*/gu, '$1');
  return text.replace(/[\s.,!?;:、。]+$/u, '').trim();
}

/** Canonical semantic comparison text (numbers/currency/units/percent + CJK-ASCII boundary fold). */
export function normalizeTransformTranslationText(text: string): string {
  if (typeof text !== 'string') throw new TypeError('transform translation text must be a string');
  if (text.length === 0) return '';
  return canonicalizeTransformSemanticText(sanitizeTransformText(text, TRANSFORM_TRANSLATION_MAX_CHARS).text);
}

function emptyTransformSemanticTokens(): TransformSemanticTokens {
  return Object.freeze({ numbers: Object.freeze([]), currencies: Object.freeze([]), units: Object.freeze([]), percentages: Object.freeze([]) });
}

function canonicalTransformTokensFromText(normalized: string): TransformSemanticTokens {
  if (normalized.length === 0) return emptyTransformSemanticTokens();
  const numberMatches = normalized.match(/(?<![a-z0-9])-?\d+(?:\.\d+)?/gu) ?? [];
  const numbers = numberMatches.map(canonicalTransformNumber).sort();
  const currencyMatches = normalized.match(/(?<![a-z])(?:jpy|usd|eur|gbp|cny|krw|inr)(?![a-z])/gu) ?? [];
  const currencies = currencyMatches.map((code) => code.toUpperCase()).sort();
  const percentageMatches = [...normalized.matchAll(/(\d+(?:\.\d+)?)\s*%/gu)].map((match) => canonicalTransformNumber(match[1] ?? '') + '%').sort();
  const canonicalUnitNames = [...new Set(Object.values(TRANSFORM_UNIT_ALIASES))]
    .filter((unit) => !TRANSFORM_NON_PHYSICAL_UNITS.has(unit));
  const unitPattern = canonicalUnitNames.sort((left, right) => right.length - left.length).map(escapeTransformRegExp).join('|');
  const unitMatches = unitPattern.length > 0
    ? [...normalized.matchAll(new RegExp('(\\d+(?:\\.\\d+)?)\\s*(' + unitPattern + ')(?![a-z])', 'gu'))].map((match) => match[2] as string).sort()
    : [];
  return Object.freeze({
    numbers: Object.freeze(numbers),
    currencies: Object.freeze(currencies),
    units: Object.freeze(unitMatches),
    percentages: Object.freeze(percentageMatches),
  });
}

/** Generic semantic-token inventory (numbers, currencies, units, percentages). */
export function extractTransformSemanticTokens(text: string): TransformSemanticTokens {
  if (typeof text !== 'string') return emptyTransformSemanticTokens();
  const safe = sanitizeTransformText(text, TRANSFORM_TRANSLATION_MAX_CHARS);
  return canonicalTransformTokensFromText(canonicalizeTransformSemanticText(safe.text));
}

/** Auto-detect ASCII acronym/camelCase/digit-bearing proper nouns; currency/unit codes excluded. */
function detectTransformProperNouns(rawText: string): string[] {
  const tokens = rawText.normalize('NFKC').match(/[A-Za-z][A-Za-z0-9]*/gu) ?? [];
  const found = new Set<string>();
  for (const token of tokens) {
    if (token.length < 2) continue;
    if (!/[A-Za-z]/.test(token)) continue;
    if (!/[A-Z0-9]/.test(token.slice(1))) continue;
    const lower = token.toLowerCase();
    if (TRANSFORM_UNIT_ALIASES[lower] !== undefined) continue;
    if (TRANSFORM_NON_PHYSICAL_UNITS.has(lower)) continue;
    if (/(?:jpy|usd|eur|gbp|cny|krw|inr)/.test(lower) && lower.length <= 4) continue;
    const normalized = canonicalizeTransformSemanticText(token);
    if (normalized.length > 0) found.add(normalized);
  }
  return [...found].sort();
}

function transformTermPresent(normalizedText: string, normalizedTerm: string): boolean {
  if (normalizedTerm.length === 0) return false;
  let pattern = escapeTransformRegExp(normalizedTerm);
  if (/^[a-z0-9]/i.test(normalizedTerm)) pattern = '(?<![a-z0-9])' + pattern;
  if (/[a-z0-9]$/i.test(normalizedTerm)) pattern = pattern + '(?![a-z0-9])';
  try {
    return new RegExp(pattern, 'u').test(normalizedText);
  } catch {
    return normalizedText.includes(normalizedTerm);
  }
}

function subtractTransformTokenLists(source: readonly string[], candidate: readonly string[]): readonly string[] {
  const counts = new Map<string, number>();
  for (const token of candidate) counts.set(token, (counts.get(token) ?? 0) + 1);
  const missing: string[] = [];
  for (const token of source) {
    const count = counts.get(token) ?? 0;
    if (count > 0) counts.set(token, count - 1);
    else missing.push(token);
  }
  return Object.freeze(missing.sort());
}

function transformTokenSetDifference(source: TransformSemanticTokens, candidate: TransformSemanticTokens): TransformSemanticTokens {
  return Object.freeze({
    numbers: subtractTransformTokenLists(source.numbers, candidate.numbers),
    currencies: subtractTransformTokenLists(source.currencies, candidate.currencies),
    units: subtractTransformTokenLists(source.units, candidate.units),
    percentages: subtractTransformTokenLists(source.percentages, candidate.percentages),
  });
}

function transformTokensEqual(left: TransformSemanticTokens, right: TransformSemanticTokens): boolean {
  const same = (a: readonly string[], b: readonly string[]): boolean =>
    a.length === b.length && a.every((value, index) => value === b[index]);
  return same(left.numbers, right.numbers)
    && same(left.currencies, right.currencies)
    && same(left.units, right.units)
    && same(left.percentages, right.percentages);
}

/**
 * Generic EN/JA/ZH translation consistency audit: numbers/currencies/units/percentages
 * are preserved as bounded semantic token multisets, protected/auto proper nouns stay
 * present, and mixed CJK-ASCII/fullwidth boundaries normalize for comparison only.
 * Empty, oversized, control-character or malformed-Unicode inputs never throw; they
 * return an explicit fail-closed status with safeFallback where applicable.
 */
export function auditTransformTranslationConsistency(
  source: string,
  candidate: string,
  options: TransformTranslationConsistencyOptions = {},
): TransformTranslationConsistencyReport {
  const warnings: string[] = [];
  if (typeof source !== 'string' || typeof candidate !== 'string') {
    return Object.freeze({
      ok: false,
      status: 'invalid_input' as const,
      safeFallback: false,
      warnings: Object.freeze(['non_string_input']),
      normalizedSource: '',
      normalizedCandidate: '',
      sourceTokens: emptyTransformSemanticTokens(),
      candidateTokens: emptyTransformSemanticTokens(),
      missingTokens: emptyTransformSemanticTokens(),
      extraTokens: emptyTransformSemanticTokens(),
      requiredTerms: Object.freeze([]),
      missingTerms: Object.freeze([]),
      extraTerms: Object.freeze([]),
      boundaryNormalized: false,
    });
  }
  const optionRecord = options !== null && typeof options === 'object' && !Array.isArray(options) ? options : {};
  let maxChars = TRANSFORM_TRANSLATION_MAX_CHARS;
  if (optionRecord.maxChars !== undefined) {
    if (typeof optionRecord.maxChars === 'number' && Number.isFinite(optionRecord.maxChars) && optionRecord.maxChars >= 256) {
      maxChars = Math.min(Math.floor(optionRecord.maxChars), 65536);
    } else {
      warnings.push('invalid_max_chars_defaulted');
    }
  }
  const rawSource = sanitizeTransformText(source, maxChars);
  const rawCandidate = sanitizeTransformText(candidate, maxChars);
  const unsafe = rawSource.invalidUnicode || rawCandidate.invalidUnicode
    || rawSource.controlsRemoved || rawCandidate.controlsRemoved;
  const oversized = rawSource.truncated || rawCandidate.truncated;
  if (oversized) warnings.push('input_truncated');
  if (rawSource.invalidUnicode || rawCandidate.invalidUnicode) warnings.push('unpaired_surrogate_replaced');
  if (rawSource.controlsRemoved || rawCandidate.controlsRemoved) warnings.push('control_chars_removed');

  const boundaryNormalized = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF][ \t]+[A-Za-z0-9]|[A-Za-z0-9][ \t]+[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]|[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF][ \t]+[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u.test(rawSource.text)
    || /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF][ \t]+[A-Za-z0-9]|[A-Za-z0-9][ \t]+[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]|[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF][ \t]+[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u.test(rawCandidate.text);
  const normalizedSource = canonicalizeTransformSemanticText(rawSource.text);
  const normalizedCandidate = canonicalizeTransformSemanticText(rawCandidate.text);
  const sourceTokens = canonicalTransformTokensFromText(normalizedSource);
  const candidateTokens = canonicalTransformTokensFromText(normalizedCandidate);
  const missingTokens = transformTokenSetDifference(sourceTokens, candidateTokens);
  const extraTokens = transformTokenSetDifference(candidateTokens, sourceTokens);

  const protectedTerms = new Set<string>();
  const rawTerms = Array.isArray(optionRecord.protectedTerms) ? optionRecord.protectedTerms : [];
  if (rawTerms.length > TRANSFORM_TRANSLATION_MAX_PROTECTED_TERMS) warnings.push('protected_terms_truncated');
  for (const rawTerm of rawTerms.slice(0, TRANSFORM_TRANSLATION_MAX_PROTECTED_TERMS)) {
    if (typeof rawTerm !== 'string') { warnings.push('protected_term_not_string'); continue; }
    const safeTerm = sanitizeTransformText(rawTerm, TRANSFORM_TRANSLATION_MAX_TERM_CHARS);
    if (safeTerm.truncated || safeTerm.invalidUnicode || safeTerm.controlsRemoved) warnings.push('protected_term_sanitized');
    if (safeTerm.text.trim().length === 0) { warnings.push('protected_term_empty'); continue; }
    const normalizedTerm = canonicalizeTransformSemanticText(safeTerm.text);
    if (normalizedTerm.length > 0) protectedTerms.add(normalizedTerm);
  }
  const autoProperNouns = optionRecord.autoProperNouns !== false;
  const requiredTermSet = new Set<string>(protectedTerms);
  if (autoProperNouns) {
    for (const term of detectTransformProperNouns(rawSource.text)) requiredTermSet.add(term);
  }
  const requiredTerms = [...requiredTermSet].sort();
  const missingTerms = requiredTerms.filter((term) => !transformTermPresent(normalizedCandidate, term));
  const extraTermSet = new Set<string>();
  if (autoProperNouns) {
    for (const term of detectTransformProperNouns(rawCandidate.text)) {
      if (!requiredTermSet.has(term)) extraTermSet.add(term);
    }
  }
  const extraTerms = [...extraTermSet].sort();

  const empty = normalizedSource.trim().length === 0 || normalizedCandidate.trim().length === 0;
  if (empty) warnings.push('empty_input');
  const tokensMatch = transformTokensEqual(sourceTokens, candidateTokens);
  const termsMatch = missingTerms.length === 0 && extraTerms.length === 0;
  let status: TransformTranslationConsistencyStatus = 'consistent';
  if (oversized) status = 'oversized';
  else if (unsafe) status = 'unsafe_input';
  else if (empty) status = 'empty';
  else if (!tokensMatch || !termsMatch) status = 'inconsistent';
  const ok = status === 'consistent';
  const safeFallback = status === 'oversized' || status === 'unsafe_input' || status === 'empty';
  return Object.freeze({
    ok,
    status,
    safeFallback,
    warnings: Object.freeze(warnings),
    normalizedSource,
    normalizedCandidate,
    sourceTokens,
    candidateTokens,
    missingTokens,
    extraTokens,
    requiredTerms: Object.freeze(requiredTerms),
    missingTerms: Object.freeze(missingTerms),
    extraTerms: Object.freeze(extraTerms),
    boundaryNormalized,
  });
}

/** Canonicalizes and validates an optional BCP 47 locale tag. */
export function normalizeTransformRemapLocale(locale: string | undefined): string | undefined {
  if (locale === undefined) return undefined;
  if (typeof locale !== 'string' || locale.trim().length === 0) {
    throw new RangeError('transform remapLocale must be a non-empty BCP 47 locale tag');
  }
  const trimmed = locale.trim();
  // Keep cache keys bounded: canonical locale tags longer than this are rejected.
  if (trimmed.length > 64) {
    throw new RangeError('transform remapLocale must be at most 64 characters: ' + locale);
  }
  let canonical: string | undefined;
  try {
    canonical = Intl.getCanonicalLocales(trimmed)[0];
  } catch {
    canonical = undefined;
  }
  if (canonical === undefined) {
    throw new RangeError('transform remapLocale must be a valid BCP 47 locale tag: ' + locale);
  }
  return canonical;
}


/** Supported target-locale keys for the generic EN/JA/ZH translation stack. */
export type TransformLocaleKey = 'en' | 'ja' | 'zh-CN' | 'zh-TW';

/** Deterministic offline font stacks consumed by a future host.css/overlay slice. */
export interface TransformLocaleFontStacks {
  readonly sansSerif: readonly string[];
  readonly monospace: readonly string[];
  readonly cjkFallback: readonly string[];
  readonly sansSerifCss: string;
  readonly monospaceCss: string;
  readonly cjkFallbackCss: string;
}

export interface TransformLocaleProfile {
  /** Raw caller tag before normalization, when one was supplied. */
  readonly requestedLocale?: string;
  /** Canonical BCP 47 tag for the effective supported locale. */
  readonly canonicalLocale: string;
  /** Effective supported locale key (unknown/invalid tags fail open to 'en'). */
  readonly locale: TransformLocaleKey;
  readonly language: string;
  /** True when the requested tag was invalid or outside EN/JA/ZH. */
  readonly fallback: boolean;
  readonly fontStacks: TransformLocaleFontStacks;
}

const GENERIC_FONT_FAMILIES = new Set(['sans-serif', 'serif', 'monospace', 'system-ui', 'ui-monospace', 'ui-sans-serif']);

function cssFontFamilyStack(names: readonly string[]): string {
  return names.map((name) => GENERIC_FONT_FAMILIES.has(name) ? name : '"' + name.replace(/["\\]/g, '') + '"').join(', ');
}

function createLocaleFontStacks(
  sansSerif: readonly string[],
  monospace: readonly string[],
  cjkFallback: readonly string[],
): TransformLocaleFontStacks {
  const sans = Object.freeze([...sansSerif]);
  const mono = Object.freeze([...monospace]);
  const cjk = Object.freeze([...cjkFallback]);
  return Object.freeze({
    sansSerif: sans,
    monospace: mono,
    cjkFallback: cjk,
    sansSerifCss: cssFontFamilyStack(sans),
    monospaceCss: cssFontFamilyStack(mono),
    cjkFallbackCss: cssFontFamilyStack(cjk),
  });
}

/** Static, dependency-free metadata: no external URLs or CDN fonts are referenced. */
export const TRANSFORM_LOCALE_FONT_STACKS: Readonly<Record<TransformLocaleKey, TransformLocaleFontStacks>> = Object.freeze({
  en: createLocaleFontStacks(
    ['Segoe UI', 'Arial', 'Helvetica Neue', 'Yu Gothic UI', 'Microsoft YaHei UI', 'sans-serif'],
    ['Cascadia Mono', 'Consolas', 'Courier New', 'Yu Gothic UI', 'Microsoft YaHei UI', 'monospace'],
    ['Yu Gothic UI', 'Microsoft YaHei UI', 'Microsoft JhengHei UI'],
  ),
  ja: createLocaleFontStacks(
    ['Yu Gothic UI', 'Meiryo', 'MS PGothic', 'Segoe UI', 'Arial', 'sans-serif'],
    ['Cascadia Mono', 'Consolas', 'Yu Gothic UI', 'Meiryo', 'monospace'],
    ['Yu Gothic UI', 'Meiryo', 'MS PGothic', 'Noto Sans CJK JP'],
  ),
  'zh-CN': createLocaleFontStacks(
    ['Microsoft YaHei UI', 'Microsoft YaHei', 'SimSun', 'Segoe UI', 'Arial', 'sans-serif'],
    ['Cascadia Mono', 'Consolas', 'Microsoft YaHei UI', 'SimSun', 'monospace'],
    ['Microsoft YaHei UI', 'Microsoft YaHei', 'SimSun', 'Noto Sans CJK SC'],
  ),
  'zh-TW': createLocaleFontStacks(
    ['Microsoft JhengHei UI', 'Microsoft JhengHei', 'MingLiU', 'Segoe UI', 'Arial', 'sans-serif'],
    ['Cascadia Mono', 'Consolas', 'Microsoft JhengHei UI', 'MingLiU', 'monospace'],
    ['Microsoft JhengHei UI', 'Microsoft JhengHei', 'MingLiU', 'Noto Sans CJK TC'],
  ),
});

/** Non-throwing BCP 47 canonicalizer used by the translation/font metadata seam. */
export function normalizeTransformLocaleTag(locale: string | undefined): string | undefined {
  if (locale === undefined || typeof locale !== 'string') return undefined;
  const trimmed = locale.trim().replace(/_/g, '-');
  if (trimmed.length === 0 || trimmed.length > 64) return undefined;
  try {
    const canonical = Intl.getCanonicalLocales(trimmed)[0];
    return typeof canonical === 'string' && canonical.length > 0 ? canonical : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve target locale + deterministic offline font stacks. Invalid/unknown
 * tags are fail-open (never throw) and fall back to the neutral EN profile.
 */
export function resolveTransformLocaleProfile(locale?: string): TransformLocaleProfile {
  const requestedLocale = typeof locale === 'string' ? locale : undefined;
  const canonical = normalizeTransformLocaleTag(locale);
  if (canonical === undefined) {
    return Object.freeze({
      ...(requestedLocale === undefined ? {} : { requestedLocale }),
      canonicalLocale: 'en',
      locale: 'en',
      language: 'en',
      fallback: locale !== undefined,
      fontStacks: TRANSFORM_LOCALE_FONT_STACKS.en,
    });
  }
  let language = 'en';
  let key: TransformLocaleKey | undefined;
  try {
    const parsed = new Intl.Locale(canonical);
    language = parsed.language.toLowerCase();
    if (language === 'en') key = 'en';
    else if (language === 'ja') key = 'ja';
    else if (language === 'zh') {
      const script = parsed.script?.toLowerCase();
      const region = parsed.region?.toUpperCase();
      key = script === 'hant' || region === 'TW' || region === 'HK' || region === 'MO' ? 'zh-TW' : 'zh-CN';
    }
  } catch {
    key = undefined;
  }
  const effective = key ?? 'en';
  return Object.freeze({
    ...(requestedLocale === undefined ? {} : { requestedLocale }),
    canonicalLocale: key === undefined ? 'en' : canonical,
    locale: effective,
    language: key === undefined ? 'en' : language,
    fallback: key === undefined,
    fontStacks: TRANSFORM_LOCALE_FONT_STACKS[effective],
  });
}

/** Effective supported target locale key; invalid/unknown tags fall back to 'en'. */
export function normalizeTransformTargetLocale(locale?: string): TransformLocaleKey {
  return resolveTransformLocaleProfile(locale).locale;
}

/** Maximum entries retained by the module-level skeleton label memo. */
export const TRANSFORM_SKELETON_LABEL_CACHE_LIMIT = 32;

/**
 * Memoized locale-specialized skeleton labels (Proposal 66). The map is
 * module-level because skeleton labels are pure functions of the normalized
 * locale; eviction is FIFO by first insertion (the oldest Map key), which keeps
 * the bound deterministic without reading a clock.
 */
const skeletonLabelCache = new Map<string, string>();

let skeletonLabelCacheHits = 0;
let skeletonLabelCacheMisses = 0;
let skeletonLabelCacheEvictions = 0;

export interface TransformSkeletonLabelCacheStats {
  readonly size: number;
  readonly limit: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
}

/** Observability for the skeleton-label memo used by the transform hot path. */
export function getTransformSkeletonLabelCacheStats(): TransformSkeletonLabelCacheStats {
  return {
    size: skeletonLabelCache.size,
    limit: TRANSFORM_SKELETON_LABEL_CACHE_LIMIT,
    hits: skeletonLabelCacheHits,
    misses: skeletonLabelCacheMisses,
    evictions: skeletonLabelCacheEvictions,
  };
}

/** @internal Test seam: clears the skeleton label memo and its counters. */
export function resetTransformSkeletonLabelCacheForTests(): void {
  skeletonLabelCache.clear();
  skeletonLabelCacheHits = 0;
  skeletonLabelCacheMisses = 0;
  skeletonLabelCacheEvictions = 0;
}

/**
 * Frameless skeleton label. With a remapLocale it renders a locale-formatted
 * zero progress marker, which makes the local remap observable without a
 * translation service. Labels are memoized by canonical locale in a bounded
 * module-level cache; the 33rd distinct locale deterministically evicts the
 * oldest inserted key.
 */
export function transformSkeletonLabel(remapLocale?: string): string {
  const locale = normalizeTransformRemapLocale(remapLocale);
  if (locale === undefined) return '⋯';
  const cached = skeletonLabelCache.get(locale);
  if (cached !== undefined) {
    skeletonLabelCacheHits += 1;
    return cached;
  }
  skeletonLabelCacheMisses += 1;
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 }).format(0);
  const label = '⋯ ' + percent;
  if (skeletonLabelCache.size >= TRANSFORM_SKELETON_LABEL_CACHE_LIMIT) {
    const oldest = skeletonLabelCache.keys().next().value;
    if (oldest !== undefined) {
      skeletonLabelCache.delete(oldest);
      skeletonLabelCacheEvictions += 1;
    }
  }
  skeletonLabelCache.set(locale, label);
  return label;
}

function defaultTransformClock(): number {
  return performance.now();
}

export class TransformInterlayerSession {
  readonly elementId: string;
  readonly sourceHwnd: number;
  readonly streamId: string;
  readonly branchId: string;
  readonly store: SpatialSnapshotStore;
  readonly originalObject: OverlayObjectSnapshot;
  readonly originalVersion: number;
  /** Configured intermediate commit cadence (undefined = lifecycle boundaries only). */
  readonly snapshotEveryNChunks: number | undefined;

  private readonly bounds: Rect;
  private readonly kind: PaintUpsertOp['kind'];
  private readonly ttlMs?: number;
  private readonly zIndex?: number;
  private readonly clock: () => number;
  private complexityValue: number;
  private localeValue: string | undefined;
  private localeProfileValue: TransformLocaleProfile;
  private phaseValue: TransformPhase = 'idle';
  private chunkParts: string[] = [];
  private contentCache: string | null = '';
  private codePointEnds: number[] = [];
  private contentUtf16Length = 0;
  private pendingHighSurrogate = false;
  /** Trailing high surrogate withheld from incremental deltas until its low half arrives. */
  private pendingEmitHighSurrogate = '';
  private chunkCountValue = 0;
  private lastEnterMsValue = 0;
  private lastRollbackMsValue = 0;
  private lastClockMsValue = 0;
  private disposedValue = false;
  private readonly attachedRegistries = new Set<TransformSessionRegistry>();

  constructor(options: TransformInterlayerSessionOptions) {
    const target = options.target;
    if (target === null || target === undefined) {
      throw new TypeError('transform interlayer target is required');
    }
    if (typeof target.elementId !== 'string' || target.elementId.trim().length === 0) {
      throw new TypeError('transform interlayer target.elementId must be a non-empty string');
    }
    if (!Number.isInteger(target.sourceHwnd) || target.sourceHwnd <= 0) {
      throw new RangeError('transform interlayer target.sourceHwnd must be a positive integer');
    }
    this.elementId = target.elementId;
    this.sourceHwnd = target.sourceHwnd;
    this.bounds = normalizeRect(target.bounds);
    this.clock = options.now ?? defaultTransformClock;
    this.complexityValue = normalizeTransformComplexity(options.complexity ?? 1);
    this.localeValue = normalizeTransformRemapLocale(options.remapLocale);
    this.localeProfileValue = resolveTransformLocaleProfile(this.localeValue);
    const kind = options.kind ?? TRANSFORM_INTERLAYER_DEFAULT_KIND;
    if (!(TRANSFORM_INTERLAYER_KINDS as readonly string[]).includes(kind)) {
      throw new RangeError('transform interlayer kind is not a paint upsert kind: ' + String(kind));
    }
    this.kind = kind;
    const streamId = options.streamId ?? 'transform:' + target.elementId;
    if (typeof streamId !== 'string' || streamId.trim().length === 0) {
      throw new TypeError('transform interlayer streamId must be a non-empty string');
    }
    this.streamId = streamId;
    if (options.ttlMs !== undefined && (!Number.isFinite(options.ttlMs) || options.ttlMs <= 0)) {
      throw new RangeError('transform interlayer ttlMs must be a positive number');
    }
    this.ttlMs = options.ttlMs;
    if (options.zIndex !== undefined && !Number.isFinite(options.zIndex)) {
      throw new RangeError('transform interlayer zIndex must be finite');
    }
    this.zIndex = options.zIndex;
    if (options.snapshotEveryNChunks !== undefined) {
      const cadence = options.snapshotEveryNChunks;
      if (typeof cadence !== 'number' || !Number.isInteger(cadence) || cadence < 1) {
        throw new RangeError('transform interlayer snapshotEveryNChunks must be a positive integer');
      }
      this.snapshotEveryNChunks = cadence;
    } else {
      this.snapshotEveryNChunks = undefined;
    }

    if (options.store !== undefined) {
      this.store = options.store;
      const existing = options.store.getObject(target.elementId);
      if (existing === undefined) {
        throw new Error('transform interlayer target is not in the supplied snapshot store: ' + target.elementId);
      }
      if (!rectsEqual(existing.bounds, this.bounds)) {
        throw new Error('transform interlayer target.bounds do not match the supplied snapshot store object: ' + target.elementId);
      }
      this.originalObject = existing;
      this.originalVersion = options.store.version;
    } else {
      const original = options.originalObject ?? {
        elementId: target.elementId,
        bounds: this.bounds,
        kind: TRANSFORM_INTERLAYER_DEFAULT_KIND,
      };
      if (original.elementId !== target.elementId) {
        throw new Error('transform interlayer originalObject.elementId does not match target.elementId');
      }
      if (!rectsEqual(original.bounds, this.bounds)) {
        throw new Error('transform interlayer originalObject.bounds do not match target.bounds');
      }
      this.store = new SpatialSnapshotStore([original], options.storeOptions);
      this.originalObject = original;
      this.originalVersion = 0;
    }

    const baseBranchId = options.branchId ?? 'transform:' + target.sourceHwnd + ':' + target.elementId;
    if (options.branchId !== undefined && this.store.branches.some((branch) => branch.id === baseBranchId)) {
      throw new Error('transform interlayer branch already exists: ' + baseBranchId);
    }
    let branchId = baseBranchId;
    let suffix = 2;
    while (this.store.branches.some((branch) => branch.id === branchId)) {
      branchId = baseBranchId + '#' + suffix;
      suffix += 1;
    }
    this.store.createBranch(branchId, this.originalVersion);
    this.branchId = branchId;
    // Protect the rollback target from the bounded snapshot window.
    // Concurrent sessions on the same version share this pin by reference count.
    acquireTransformPin(this.store, this.originalVersion);
    if (options.registry !== undefined) options.registry.register(this);
  }

  /** Current continuous complexity scalar (0.0..=1.0). */
  get complexity(): number {
    return this.complexityValue;
  }

  /** Current canonical remap locale, when one is set. */
  get remapLocale(): string | undefined {
    return this.localeValue;
  }

  /** Deterministic locale + offline font stack metadata for the active remap target. */
  get localeProfile(): TransformLocaleProfile {
    return this.localeProfileValue;
  }

  get phase(): TransformPhase {
    return this.phaseValue;
  }

  /** True once dispose() released this session's shared snapshot pin. */
  get isDisposed(): boolean {
    return this.disposedValue;
  }

  /** Alias for isDisposed. */
  get disposed(): boolean {
    return this.disposedValue;
  }

  /** Raw semantic buffer accumulated from chunks. */
  get content(): string {
    return this.readBufferedContent();
  }

  get chunkCount(): number {
    return this.chunkCountValue;
  }

  /** What the current complexity projects for display. */
  get projectedContent(): string {
    if (this.phaseValue === 'idle' || this.phaseValue === 'rolled_back') return '';
    const count = this.codePointEnds.length;
    if (count === 0) return transformSkeletonLabel(this.localeValue);
    const scalar = this.complexityValue;
    if (scalar >= 1) return this.completeBufferedContent();
    const budget = Math.round(count * scalar);
    if (budget <= 0) return transformSkeletonLabel(this.localeValue);
    // codePointEnds was built incrementally, so slicing is O(1) boundary math.
    return this.readBufferedContent().slice(0, this.codePointEnds[budget - 1]);
  }

  get lastEnterMs(): number {
    return this.lastEnterMsValue;
  }

  get lastRollbackMs(): number {
    return this.lastRollbackMsValue;
  }

  get diagnostics(): TransformInterlayerDiagnostics {
    return {
      phase: this.phaseValue,
      complexity: this.complexityValue,
      ...(this.localeValue === undefined ? {} : { remapLocale: this.localeValue }),
      chunkCount: this.chunkCountValue,
      version: this.store.version,
      originalVersion: this.originalVersion,
      lastEnterMs: this.lastEnterMsValue,
      lastRollbackMs: this.lastRollbackMsValue,
    };
  }

  /** @internal Registry hook: called for every register() of this instance. */
  attachTransformSessionRegistry(registry: TransformSessionRegistry): void {
    this.attachedRegistries.add(registry);
  }

  /** @internal Registry hook: called when a registry drops this instance. */
  detachTransformSessionRegistry(registry: TransformSessionRegistry): void {
    this.attachedRegistries.delete(registry);
  }

  /**
   * Idempotently tears down the session. Releases this session's share of the
   * original-version pin (the store is unpinned only by the last session that
   * shares it), drops the session's CoW branch so bounded GC can reclaim the
   * original version, and detaches the session from every registry. Repeated
   * calls are no-ops returning false; lifecycle calls after dispose throw.
   */
  dispose(): boolean {
    if (this.disposedValue) return false;
    this.disposedValue = true;
    for (const registry of [...this.attachedRegistries]) registry.unregister(this);
    this.attachedRegistries.clear();
    releaseTransformPin(this.store, this.originalVersion);
    this.store.releaseBranch(this.branchId);
    return true;
  }

  private assertUsable(operation: string): void {
    if (this.disposedValue) {
      throw new Error('transform interlayer session is disposed (' + operation + '): ' + this.elementId);
    }
  }

  /** Transform payload committed for the bound object, when the pointer is on our branch. */
  get snapshotPayload(): TransformInterlayerSnapshotPayload | undefined {
    const payload = this.store.getObject(this.elementId)?.payload;
    if (payload === null || typeof payload !== 'object') return undefined;
    if ((payload as { kind?: unknown }).kind !== 'newtype.transform-interlayer') return undefined;
    return payload as TransformInterlayerSnapshotPayload;
  }

  private semanticsFor(phase: TransformPhase): SpatialPaintSemantics {
    const parameters: Record<string, number | string | boolean> = {
      complexity: this.complexityValue,
      phase,
      sourceHwnd: this.sourceHwnd,
    };
    if (this.localeValue !== undefined) {
      parameters.remapLocale = this.localeValue;
      const profile = this.localeProfileValue;
      parameters.targetLocale = profile.locale;
      parameters.localeFallback = profile.fallback;
      parameters.fontSans = profile.fontStacks.sansSerifCss;
      parameters.fontMono = profile.fontStacks.monospaceCss;
      parameters.fontCjk = profile.fontStacks.cjkFallbackCss;
    }
    return {
      role: 'hint',
      sourceHostKey: 'hwnd:' + this.sourceHwnd,
      targetHostKey: 'hwnd:' + this.sourceHwnd,
      sourceObjectId: this.elementId,
      sourceRect: this.bounds,
      parameters,
    };
  }

  private payloadFor(): TransformInterlayerSnapshotPayload {
    return {
      kind: 'newtype.transform-interlayer',
      protocolVersion: TRANSFORM_INTERLAYER_PROTOCOL_VERSION,
      elementId: this.elementId,
      sourceHwnd: this.sourceHwnd,
      streamId: this.streamId,
      phase: this.phaseValue,
      complexity: this.complexityValue,
      ...(this.localeValue === undefined ? {} : { remapLocale: this.localeValue }),
      content: this.completeBufferedContent(),
      projectedContent: this.projectedContent,
      chunkCount: this.chunkCountValue,
      updatedAtMs: this.readFiniteClock() ?? this.lastClockMsValue,
    };
  }

  /** Read the injected monotonic clock, failing closed on non-finite or throwing clocks. */
  private readFiniteClock(): number | null {
    try {
      const value = this.clock();
      if (typeof value !== 'number' || !Number.isFinite(value)) return null;
      this.lastClockMsValue = value;
      return value;
    } catch {
      return null;
    }
  }

  /** Commits one CoW snapshot: only the bound object changes, everything else is shared. */
  private commitState(): void {
    // Always read and commit the branch head of this session; the shared store's
    // active checkout may belong to the mainline or to another transform session.
    const objects = this.store.objectsAtBranch(this.branchId);
    if (objects === undefined) {
      throw new Error('transform interlayer branch is no longer retained: ' + this.branchId);
    }
    const index = objects.findIndex((object) => object.elementId === this.elementId);
    const previous = index < 0 ? undefined : objects[index];
    if (previous === undefined) {
      throw new Error('transform interlayer target is missing from the snapshot store: ' + this.elementId);
    }
    const next: OverlayObjectSnapshot = { ...previous, payload: this.payloadFor() };
    const nextObjects = [...objects];
    nextObjects[index] = next;
    this.store.commit(nextObjects, this.branchId);
  }

  private readBufferedContent(): string {
    if (this.contentCache === null) this.contentCache = this.chunkParts.join('');
    return this.contentCache;
  }

  /** Clears every incremental streaming-text buffer; enter() and rollback() share this reset. */
  private resetBuffer(): void {
    this.chunkParts = [];
    this.contentCache = '';
    this.codePointEnds = [];
    this.contentUtf16Length = 0;
    this.pendingHighSurrogate = false;
    this.pendingEmitHighSurrogate = '';
    this.chunkCountValue = 0;
  }

  /** Complete UTF-16 prefix ending on a full code point (never a lone high surrogate). */
  private completeContentUtf16Length(): number {
    const ends = this.codePointEnds;
    return ends.length === 0 ? 0 : ends[ends.length - 1]!;
  }

  private completeBufferedContent(): string {
    return this.readBufferedContent().slice(0, this.completeContentUtf16Length());
  }

  /** Keep the incremental-emit withholding flag in sync after a full-content emission. */
  private syncPendingEmitFromBuffer(): void {
    this.pendingEmitHighSurrogate = this.pendingHighSurrogate ? this.readBufferedContent().slice(-1) : '';
  }

  /** Withhold an incomplete trailing high surrogate from a delta; emit it with the next low half. */
  private withholdIncompleteHighSurrogate(deltaText: string): string {
    let combined = this.pendingEmitHighSurrogate + deltaText;
    this.pendingEmitHighSurrogate = '';
    if (combined.length === 0) return '';
    const last = combined.charCodeAt(combined.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      this.pendingEmitHighSurrogate = combined.slice(-1);
      combined = combined.slice(0, -1);
    }
    return combined;
  }

  /**
   * Appends a chunk to the in-memory buffer and incrementally records each
   * code point's UTF-16 end offset. A surrogate pair split across chunks is
   * merged when its low half arrives, keeping the index identical to
   * Array.from(content) boundaries.
   */
  private appendBufferedContent(deltaText: string): void {
    this.chunkParts.push(deltaText);
    this.contentCache = null;
    let index = 0;
    if (this.pendingHighSurrogate && deltaText.length > 0) {
      const first = deltaText.charCodeAt(0);
      if (first >= 0xdc00 && first <= 0xdfff) {
        // Complete the pair: the high half was withheld from codePointEnds until now.
        this.contentUtf16Length += 2;
        this.codePointEnds.push(this.contentUtf16Length);
        index = 1;
      } else {
        // Malformed input: the previous high half stands alone as one code unit.
        this.contentUtf16Length += 1;
        this.codePointEnds.push(this.contentUtf16Length);
      }
    }
    this.pendingHighSurrogate = false;
    while (index < deltaText.length) {
      const unit = deltaText.charCodeAt(index);
      if (unit >= 0xd800 && unit <= 0xdbff) {
        if (index + 1 < deltaText.length) {
          const next = deltaText.charCodeAt(index + 1);
          if (next >= 0xdc00 && next <= 0xdfff) {
            this.contentUtf16Length += 2;
            this.codePointEnds.push(this.contentUtf16Length);
            index += 2;
            continue;
          }
        } else {
          // Withhold the trailing high half from projected content until low arrives.
          this.pendingHighSurrogate = true;
          index += 1;
          continue;
        }
      }
      this.contentUtf16Length += 1;
      this.codePointEnds.push(this.contentUtf16Length);
      index += 1;
    }
  }

  /**
   * Enters the transform: synchronously emits the frameless skeleton as a
   * `begin` PaintOp on the transient stream id and commits the skeleton state.
   */
  enter(): readonly PaintOp[] {
    this.assertUsable('enter');
    if (this.phaseValue !== 'idle' && this.phaseValue !== 'rolled_back') {
      throw new Error('transform interlayer already entered: ' + this.elementId + ' is ' + this.phaseValue);
    }
    const startedAt = this.readFiniteClock();
    if (startedAt === null) {
      throw new RangeError('transform interlayer enter clock returned a non-finite timestamp');
    }
    if (this.phaseValue === 'rolled_back' && !this.store.switchBranch(this.branchId)) {
      throw new Error('transform interlayer branch is no longer retained: ' + this.branchId);
    }
    this.phaseValue = 'skeleton';
    this.resetBuffer();
    this.commitState();
    const op: PaintOp = {
      op: 'begin',
      streamId: this.streamId,
      rect: this.bounds,
      kind: this.kind,
      content: transformSkeletonLabel(this.localeValue),
      ...(this.zIndex === undefined ? {} : { zIndex: this.zIndex }),
      ...(this.ttlMs === undefined ? {} : { ttlMs: this.ttlMs }),
      semantics: this.semanticsFor('skeleton'),
    };
    this.lastEnterMsValue = Math.max(0, (this.readFiniteClock() ?? startedAt) - startedAt);
    return [op];
  }

  /**
   * Accepts one streaming chunk and returns an in-place `delta` PaintOp on the
   * same stream id. At full complexity the chunk rides as contentDelta; when
   * damping (complexity < 1) the projected prefix is emitted as full content.
   */
  pushChunk(chunk: string | TransformInterlayerChunk): readonly PaintOp[] {
    this.assertUsable('pushChunk');
    if (this.phaseValue !== 'skeleton' && this.phaseValue !== 'streaming') {
      throw new Error('transform interlayer is not streaming: ' + this.elementId + ' is ' + this.phaseValue);
    }
    if (typeof chunk !== 'string' && (chunk === null || typeof chunk !== 'object' || Array.isArray(chunk))) {
      throw new TypeError('transform chunk must be a string or TransformInterlayerChunk object');
    }
    const normalized: TransformInterlayerChunk = typeof chunk === 'string' ? { contentDelta: chunk } : chunk;
    if (normalized.contentDelta !== undefined && normalized.text !== undefined
      && normalized.contentDelta !== normalized.text) {
      throw new TypeError('transform chunk contentDelta and text disagree');
    }
    const deltaText = normalized.contentDelta ?? normalized.text ?? '';
    if (typeof deltaText !== 'string') {
      throw new TypeError('transform chunk contentDelta/text must be a string');
    }
    const scalarChanged = normalized.complexity !== undefined;
    const localeChanged = normalized.remapLocale !== undefined;
    if (deltaText.length === 0 && !scalarChanged && !localeChanged) {
      throw new Error('transform chunk must carry contentDelta/text, complexity, or remapLocale');
    }
    // Validate every control before mutating state: a malformed chunk must not leave a
    // half-applied complexity/locale or a pending surrogate in the streaming buffer.
    const nextComplexity = scalarChanged
      ? normalizeTransformComplexity(normalized.complexity as number)
      : this.complexityValue;
    const nextLocale = localeChanged ? normalizeTransformRemapLocale(normalized.remapLocale) : this.localeValue;
    if (deltaText.length > 0
      && this.contentUtf16Length + deltaText.length > TRANSFORM_INTERLAYER_MAX_CONTENT_CHARS) {
      throw new RangeError('transform chunk exceeds the bounded content buffer: ' + TRANSFORM_INTERLAYER_MAX_CONTENT_CHARS + ' UTF-16 units');
    }
    if (scalarChanged) this.complexityValue = nextComplexity;
    if (localeChanged) {
      this.localeValue = nextLocale;
      this.localeProfileValue = resolveTransformLocaleProfile(nextLocale);
    }
    if (deltaText.length === 0) return this.emitProjectionUpdate();
    const wasSkeleton = this.phaseValue === 'skeleton';
    this.appendBufferedContent(deltaText);
    this.chunkCountValue += 1;
    this.phaseValue = 'streaming';
    const semanticChange = scalarChanged || localeChanged;
    if (
      semanticChange ||
      (this.snapshotEveryNChunks !== undefined && this.chunkCountValue % this.snapshotEveryNChunks === 0)
    ) {
      this.commitState();
    }
    const semantics = this.semanticsFor('streaming');
    if (this.complexityValue >= 1) {
      // EN/JA multi-byte/emoji streams: never emit a lone trailing high surrogate.
      const emittedDelta = this.withholdIncompleteHighSurrogate(deltaText);
      if (wasSkeleton) {
        return [{ op: 'delta', streamId: this.streamId, content: '', contentDelta: emittedDelta, semantics }];
      }
      return [{ op: 'delta', streamId: this.streamId, contentDelta: emittedDelta, semantics }];
    }
    this.syncPendingEmitFromBuffer();
    return [{ op: 'delta', streamId: this.streamId, content: this.projectedContent, semantics }];
  }

  /** Re-projects / re-renders the current state after a semantic control change. */
  private emitProjectionUpdate(): readonly PaintOp[] {
    if (this.phaseValue === 'idle' || this.phaseValue === 'rolled_back') return [];
    this.commitState();
    if (this.phaseValue === 'skeleton') {
      this.syncPendingEmitFromBuffer();
      return [{
        op: 'delta',
        streamId: this.streamId,
        content: transformSkeletonLabel(this.localeValue),
        semantics: this.semanticsFor('skeleton'),
      }];
    }
    if (this.phaseValue === 'streaming') {
      this.syncPendingEmitFromBuffer();
      return [{
        op: 'delta',
        streamId: this.streamId,
        content: this.projectedContent,
        semantics: this.semanticsFor('streaming'),
      }];
    }
    return [this.buildUpsert()];
  }

  private buildUpsert(): PaintOp {
    const op: PaintOp = {
      op: 'upsert',
      id: this.streamId,
      rect: this.bounds,
      kind: this.kind,
      content: this.projectedContent,
      ...(this.zIndex === undefined ? {} : { zIndex: this.zIndex }),
      ...(this.ttlMs === undefined ? {} : { ttlMs: this.ttlMs }),
      semantics: this.semanticsFor(this.phaseValue),
    };
    return op;
  }

  /** Continuous complexity adjustment (0.0 -> 0.5 -> 1.0, any value in [0, 1]). */
  adjustComplexity(complexity: number): readonly PaintOp[] {
    this.assertUsable('adjustComplexity');
    const next = normalizeTransformComplexity(complexity);
    if (next === this.complexityValue) return [];
    this.complexityValue = next;
    return this.emitProjectionUpdate();
  }

  /** Alias for adjustComplexity. */
  setComplexity(complexity: number): readonly PaintOp[] {
    return this.adjustComplexity(complexity);
  }

  /** Changes the local locale remap tag (undefined clears it). */
  setRemapLocale(locale: string | undefined): readonly PaintOp[] {
    this.assertUsable('setRemapLocale');
    const next = normalizeTransformRemapLocale(locale);
    if (next === this.localeValue) return [];
    this.localeValue = next;
    this.localeProfileValue = resolveTransformLocaleProfile(next);
    return this.emitProjectionUpdate();
  }

  /** Adjusts both semantic controls with a single coalesced projection update. */
  adjustSemantics(semantics: TransformInterlayerSemantics): readonly PaintOp[] {
    this.assertUsable('adjustSemantics');
    const complexity = normalizeTransformComplexity(semantics.complexity);
    const locale = normalizeTransformRemapLocale(semantics.remapLocale);
    if (complexity === this.complexityValue && locale === this.localeValue) return [];
    this.complexityValue = complexity;
    this.localeValue = locale;
    this.localeProfileValue = resolveTransformLocaleProfile(locale);
    return this.emitProjectionUpdate();
  }

  /** Closes the stream with a `ready` PaintOp and commits the final CoW state. */
  ready(): readonly PaintOp[] {
    this.assertUsable('ready');
    if (this.phaseValue !== 'skeleton' && this.phaseValue !== 'streaming') {
      throw new Error('transform interlayer cannot be readied from ' + this.phaseValue);
    }
    this.phaseValue = 'ready';
    this.pendingEmitHighSurrogate = '';
    this.commitState();
    const op: PaintOp = {
      op: 'ready',
      streamId: this.streamId,
      content: this.projectedContent,
      ...(this.ttlMs === undefined ? {} : { ttlMs: this.ttlMs }),
      semantics: this.semanticsFor('ready'),
    };
    return [op];
  }

  /**
   * Local one-click rollback: moves the CoW checkout pointer back to the
   * original snapshot version (the exact original object reference) and emits
   * a `remove` of the transient transform ink. No await, no network.
   */
  rollback(): readonly PaintOp[] {
    this.assertUsable('rollback');
    if (this.phaseValue === 'idle' || this.phaseValue === 'rolled_back') return [];
    const startedAt = this.readFiniteClock();
    if (startedAt === null) {
      throw new RangeError('transform interlayer rollback clock returned a non-finite timestamp');
    }
    if (!this.store.rollbackTo(this.originalVersion)) {
      throw new Error('transform interlayer original snapshot is no longer retained: ' + this.elementId);
    }
    this.phaseValue = 'rolled_back';
    this.resetBuffer();
    this.lastRollbackMsValue = Math.max(0, (this.readFiniteClock() ?? startedAt) - startedAt);
    return [{ op: 'remove', id: this.streamId }];
  }
}

function assertTransformRegistryHwnd(hwnd: number): void {
  if (!Number.isInteger(hwnd) || hwnd <= 0) {
    throw new RangeError('transform session registry hwnd must be a positive integer');
  }
}

/**
 * Lightweight hwnd-grouped owner for active transform sessions. The upper
 * layer registers sessions and calls evictHwnd(hwnd) from its window-close
 * path so every session bound to that source window disposes together.
 */
export class TransformSessionRegistry {
  private readonly sessionsByHwnd = new Map<number, Set<TransformInterlayerSession>>();

  /** Number of active sessions across all windows. */
  get size(): number {
    let size = 0;
    for (const bucket of this.sessionsByHwnd.values()) size += bucket.size;
    return size;
  }

  /** Source hwnds that currently own at least one active session, ascending. */
  get hwnds(): readonly number[] {
    return [...this.sessionsByHwnd.keys()].sort((a, b) => a - b);
  }

  /** Number of active sessions for one hwnd, or all hwnds when omitted. */
  activeCount(hwnd?: number): number {
    if (hwnd === undefined) return this.size;
    return this.sessionsByHwnd.get(hwnd)?.size ?? 0;
  }

  has(session: TransformInterlayerSession): boolean {
    return this.sessionsByHwnd.get(session.sourceHwnd)?.has(session) === true;
  }

  /** Active sessions for one hwnd, in registration order. */
  sessionsFor(hwnd: number): readonly TransformInterlayerSession[] {
    return [...(this.sessionsByHwnd.get(hwnd) ?? [])];
  }

  /** Every active session: hwnd-ascending, then registration order. */
  list(): readonly TransformInterlayerSession[] {
    const all: TransformInterlayerSession[] = [];
    for (const hwnd of this.hwnds) all.push(...(this.sessionsByHwnd.get(hwnd) ?? []));
    return all;
  }

  /**
   * Registers a live session for hwnd-scoped disposal. Registering the same
   * instance again is idempotent; a disposed session cannot be registered.
   */
  register(session: TransformInterlayerSession): TransformInterlayerSession {
    if (!(session instanceof TransformInterlayerSession)) {
      throw new TypeError('transform session registry requires a TransformInterlayerSession');
    }
    if (session.isDisposed) {
      throw new Error('cannot register a disposed transform interlayer session: ' + session.elementId);
    }
    let bucket = this.sessionsByHwnd.get(session.sourceHwnd);
    if (bucket === undefined) {
      bucket = new Set<TransformInterlayerSession>();
      this.sessionsByHwnd.set(session.sourceHwnd, bucket);
    }
    if (!bucket.has(session)) {
      bucket.add(session);
      session.attachTransformSessionRegistry(this);
    }
    return session;
  }

  /** Alias for register. */
  add(session: TransformInterlayerSession): TransformInterlayerSession {
    return this.register(session);
  }

  /** Creates a session and registers it in one step. */
  create(options: TransformInterlayerSessionOptions): TransformInterlayerSession {
    return this.register(new TransformInterlayerSession(options));
  }

  /** Removes a session from this registry without disposing it. */
  unregister(session: TransformInterlayerSession): boolean {
    const bucket = this.sessionsByHwnd.get(session.sourceHwnd);
    let removed = false;
    if (bucket !== undefined && bucket.delete(session)) {
      removed = true;
      if (bucket.size === 0) this.sessionsByHwnd.delete(session.sourceHwnd);
    }
    session.detachTransformSessionRegistry(this);
    return removed;
  }

  /**
   * Disposes every session whose source hwnd is the closed window, leaving all
   * other hwnd buckets untouched. Returns the number of sessions disposed.
   */
  evictHwnd(hwnd: number): number {
    assertTransformRegistryHwnd(hwnd);
    const bucket = this.sessionsByHwnd.get(hwnd);
    if (bucket === undefined) return 0;
    const sessions = [...bucket];
    this.sessionsByHwnd.delete(hwnd);
    let disposed = 0;
    for (const session of sessions) {
      if (session.dispose()) disposed += 1;
    }
    return disposed;
  }

  /** Disposes every session in the registry; returns the disposed count. */
  disposeAll(): number {
    let disposed = 0;
    for (const hwnd of [...this.sessionsByHwnd.keys()]) disposed += this.evictHwnd(hwnd);
    return disposed;
  }

  /** Alias for disposeAll. */
  dispose(): number {
    return this.disposeAll();
  }
}

/** Convenience factory around the TransformInterlayerSession constructor. */
export function createTransformInterlayerSession(options: TransformInterlayerSessionOptions): TransformInterlayerSession {
  return new TransformInterlayerSession(options);
}
