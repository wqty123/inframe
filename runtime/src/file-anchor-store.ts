/**
 * Universal OS-layer file/document anchored persistence store (issue #237).
 *
 * v2 layout: a lightweight summary/index manifest at filePath plus sharded
 * per-file state sidecars under filePath.sidecars, hydrated on demand. Legacy
 * v1 flat manifests are read and migrated on open.
 *
 * Anchors persistent overlay/spatial/CoW state to an underlying document
 * identity instead of an ephemeral session. Supports normalized Windows and
 * POSIX paths, file:// URIs, optional content-hash identity fallback and
 * optional page/locator metadata. No scenario-specific logic and no MCP
 * primitive: startLayer1McpRuntime wires a durable store beside the unified
 * settings file; NewtypeRuntime exposes fileAnchor.* local act operations and
 * opt-in observe.fileAnchor lookups through the existing tools.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, posix as posixPath, win32 as winPath } from 'node:path';
import { normRectToPhysicalRect, validatePinnedSpan, type NormRect, type PinnedSpan } from './living-node.js';
import type { PaintUpsertOp, Rect } from './types.js';

export const FILE_ANCHOR_STORE_SCHEMA_VERSION = 2 as const;
/** Legacy flat-file schema; read and migrated once on open. */
export const FILE_ANCHOR_STORE_LEGACY_SCHEMA_VERSION = 1 as const;
/** Per-file sidecars remove the legacy 256-record default cap; explicit maxRecords still works. */
export const FILE_ANCHOR_STORE_DEFAULT_MAX_RECORDS = Number.POSITIVE_INFINITY;
/** @deprecated Legacy flat-store caps kept for API compatibility; sidecar storage does not enforce them. */
export const FILE_ANCHOR_STORE_MAX_STATE_BYTES = 512 * 1024;
export const FILE_ANCHOR_STORE_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const FILE_ANCHOR_LOCATOR_MAX_CHARS = 256;
export const FILE_ANCHOR_CONTENT_HASH_MAX_CHARS = 128;

const DRIVE_ABSOLUTE_RE = /^[A-Za-z]:[\\/]/;
const URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/** Thrown for malformed anchor/state/store inputs and for invalid on-demand sidecar payloads; manifest corruption is reported through loadStatus. */
export class FileAnchorValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FileAnchorValidationError';
  }
}

function invalid(message: string): never {
  throw new FileAnchorValidationError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export type FileAnchorPlatform = 'win32' | 'posix';

export interface FileAnchorInputObject {
  /** Optional file:// URI (only the file: scheme is accepted). */
  readonly uri?: string;
  /** Optional absolute Windows (drive or UNC) or POSIX path. */
  readonly path?: string;
  /** Optional content hash used only as a move/rename fallback identity. */
  readonly contentHash?: string;
  /** Optional 1-based page number. */
  readonly page?: number;
  /** Optional non-empty locator metadata (e.g. a heading, block or text anchor). */
  readonly locator?: string;
}

export type FileAnchorInput = string | FileAnchorInputObject;

export interface ResolvedFileAnchor {
  /** Stable canonical lookup key: platform + case-folded path + page/locator. Content hash is not in the key. */
  readonly key: string;
  readonly pathKey: string;
  /** Display-oriented canonical path: '/' separators, resolved dot segments, uppercase Windows drive. */
  readonly canonicalPath: string;
  readonly platform: FileAnchorPlatform;
  /** Attempted original path/uri when joined into a parseable canonical file:// URI. */
  readonly fileUri: string;
  readonly page?: number;
  readonly locator?: string;
  readonly contentHash?: string;
}

export type FileAnchorReference = FileAnchorInput | ResolvedFileAnchor;

interface CanonicalPathParts {
  readonly platform: FileAnchorPlatform;
  readonly canonicalPath: string;
  readonly pathKey: string;
}

interface ParsedFileUri {
  readonly pathText: string;
  readonly page?: number;
  readonly locator?: string;
}

function decodePercent(value: string, label: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return invalid(`${label} contains invalid percent encoding`);
  }
}

function normalizeFileAnchorPage(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    invalid('file anchor page must be a positive safe integer');
  }
  return value;
}

function normalizeFileAnchorLocator(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') invalid('file anchor locator must be a string');
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > FILE_ANCHOR_LOCATOR_MAX_CHARS) {
    invalid(`file anchor locator must be non-empty and at most ${FILE_ANCHOR_LOCATOR_MAX_CHARS} characters`);
  }
  if (CONTROL_CHAR_RE.test(trimmed)) invalid('file anchor locator must not contain control characters');
  return trimmed;
}

function normalizeFileAnchorContentHash(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') invalid('file anchor contentHash must be a string');
  const canonical = value.trim().toLowerCase();
  if (canonical.length === 0 || canonical.length > FILE_ANCHOR_CONTENT_HASH_MAX_CHARS
    || !/^[a-z0-9][a-z0-9._:-]*$/.test(canonical)) {
    invalid('file anchor contentHash must be 1-128 safe ASCII characters and start with a letter/digit');
  }
  return canonical;
}

function canonicalizeFileAnchorPath(raw: string, fromFileUri: boolean): CanonicalPathParts {
  let text = raw.trim();
  if (text.length === 0) invalid('file anchor path must not be empty');
  if (CONTROL_CHAR_RE.test(text)) invalid('file anchor path must not contain control characters');
  // Optional extended-length Windows prefix (\\?\C:\... or \\?\UNC\...).
  if (text.startsWith('\\\\?\\')) {
    const rest = text.slice(4);
    text = /^UNC\\/i.test(rest) ? '\\\\' + rest.slice(4) : rest;
  } else if (text.startsWith('//?/')) {
    const rest = text.slice(4);
    text = /^UNC\//i.test(rest) ? '//' + rest.slice(4) : rest;
  }
  // file:///C:/... paths arrive as /C:/...; only URI-sourced paths lose this slash.
  if (fromFileUri && /^\/[A-Za-z]:[\\/]/.test(text)) text = text.slice(1);

  if (DRIVE_ABSOLUTE_RE.test(text)) {
    let canonical = winPath.normalize(text).replace(/\\/g, '/');
    canonical = canonical.charAt(0).toUpperCase() + canonical.slice(1);
    canonical = canonical.replace(/\/+$/, '');
    if (/^[A-Za-z]:$/.test(canonical) || canonical.length < 4) {
      invalid('file anchor path must name a file/document, not a Windows drive root');
    }
    return { platform: 'win32', canonicalPath: canonical, pathKey: canonical.toLowerCase() };
  }
  if (text.startsWith('\\\\') || text.startsWith('//')) {
    let canonical = winPath.normalize(text).replace(/\\/g, '/');
    canonical = canonical.replace(/\/+$/, '');
    const parts = canonical.slice(2).split('/');
    if (parts.length < 2 || !parts[0] || !parts[1]) {
      invalid('file anchor UNC path must include a server and share');
    }
    return { platform: 'win32', canonicalPath: canonical, pathKey: canonical.toLowerCase() };
  }
  if (text.startsWith('/')) {
    let canonical = posixPath.normalize(text).replace(/\/+$/, '');
    if (canonical === '') canonical = '/';
    if (canonical === '/') invalid('file anchor path must name a file/document, not the POSIX root');
    return { platform: 'posix', canonicalPath: canonical, pathKey: canonical };
  }
  return invalid('file anchor path must be an absolute POSIX path, Windows drive path, or UNC path');
}

function fileUriForCanonicalPath(canonicalPath: string, platform: FileAnchorPlatform): string {
  if (platform === 'posix') {
    return 'file://' + canonicalPath.split('/').map((segment) => encodeURIComponent(segment)).join('/');
  }
  if (canonicalPath.startsWith('//')) {
    const parts = canonicalPath.slice(2).split('/');
    const host = parts.shift() ?? '';
    return 'file://' + encodeURIComponent(host) + '/' + parts.map((segment) => encodeURIComponent(segment)).join('/');
  }
  const parts = canonicalPath.split('/');
  const drive = parts.shift() ?? '';
  return 'file:///' + drive + '/' + parts.map((segment) => encodeURIComponent(segment)).join('/');
}

function parseFileUri(uri: string): ParsedFileUri {
  if (!/^file:/i.test(uri)) invalid('only file: URIs are accepted as file anchors');
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return invalid('file anchor URI is malformed');
  }
  if (url.protocol !== 'file:') invalid('only file: URIs are accepted as file anchors');
  if (url.username || url.password) invalid('file anchor URI must not contain credentials');
  if (url.search) invalid('file anchor URI must not contain query parameters (pass page/locator metadata separately)');
  let pathname = decodePercent(url.pathname, 'file anchor URI pathname');
  let host = url.hostname;
  if (host.length > 0) {
    host = decodePercent(host, 'file anchor URI host');
  }
  if (host.length > 0 && host.toLowerCase() !== 'localhost') {
    pathname = '//' + host + pathname;
  }
  let page: number | undefined;
  let locator: string | undefined;
  if (url.hash.length > 1) {
    const rawHash = decodePercent(url.hash.slice(1), 'file anchor URI fragment').trim();
    if (rawHash.length === 0) invalid('file anchor URI fragment must not be empty');
    const pageMatch = /^page\s*=\s*(\d+)$/i.exec(rawHash);
    if (pageMatch) {
      const parsedPage = Number(pageMatch[1]);
      if (!Number.isSafeInteger(parsedPage) || parsedPage < 1) invalid('file anchor page must be a positive safe integer');
      page = parsedPage;
    } else {
      locator = normalizeFileAnchorLocator(rawHash);
    }
  }
  return {
    pathText: pathname,
    ...(page !== undefined ? { page } : {}),
    ...(locator !== undefined ? { locator } : {}),
  };
}

/**
 * Resolve a canonical file/document anchor key. Accepts a path, a file:// URI,
 * an input object, or an already-resolved anchor. Strict validation: malformed
 * values throw FileAnchorValidationError (fail closed) rather than producing a
 * partial key.
 *
 * The lookup key excludes contentHash so a hash is only consulted as a
 * move/rename fallback; page and locator do participate in the exact key.
 */
export function resolveFileAnchorKey(input: FileAnchorReference): ResolvedFileAnchor {
  const record = isRecord(input) ? input : null;
  if (record && 'canonicalPath' in record && !('path' in record) && !('uri' in record)) {
    if (typeof record.canonicalPath !== 'string') invalid('resolved file anchor canonicalPath must be a string');
    const rebuilt = resolveFileAnchorKey({
      path: record.canonicalPath,
      page: record.page as number | undefined,
      locator: record.locator as string | undefined,
      contentHash: record.contentHash as string | undefined,
    });
    if (typeof record.key === 'string' && record.key !== rebuilt.key) {
      invalid('resolved file anchor key does not match its canonical path/metadata');
    }
    if (typeof record.fileUri === 'string' && record.fileUri !== rebuilt.fileUri) {
      invalid('resolved file anchor fileUri does not match its canonical path');
    }
    if (typeof record.platform === 'string' && record.platform !== rebuilt.platform) {
      invalid('resolved file anchor platform does not match its canonical path');
    }
    return rebuilt;
  }

  let canonical: CanonicalPathParts;
  let uriPage: number | undefined;
  let uriLocator: string | undefined;
  let explicitPage: number | undefined;
  let explicitLocator: string | undefined;
  let contentHash: string | undefined;

  if (typeof input === 'string') {
    const text = input.trim();
    if (text.length === 0) invalid('file anchor input must not be empty');
    if (/^file:/i.test(text)) {
      const parsed = parseFileUri(text);
      canonical = canonicalizeFileAnchorPath(parsed.pathText, true);
      uriPage = parsed.page;
      uriLocator = parsed.locator;
    } else if (DRIVE_ABSOLUTE_RE.test(text) || text.startsWith('/') || text.startsWith('\\\\')) {
      canonical = canonicalizeFileAnchorPath(text, false);
    } else if (URI_SCHEME_RE.test(text)) {
      invalid('unsupported file anchor URI scheme (only file: is accepted)');
    } else {
      invalid('file anchor path must be absolute (POSIX, Windows drive, UNC, or file:// URI)');
    }
  } else if (record) {
    const pathValue = record.path;
    const uriValue = record.uri;
    if (pathValue !== undefined && typeof pathValue !== 'string') invalid('file anchor path must be a string');
    if (uriValue !== undefined && typeof uriValue !== 'string') invalid('file anchor uri must be a string');
    let fromPath: CanonicalPathParts | undefined;
    let fromUri: CanonicalPathParts | undefined;
    if (typeof pathValue === 'string') {
      if (pathValue.trim().length === 0) invalid('file anchor path must not be empty');
      fromPath = canonicalizeFileAnchorPath(pathValue, false);
    }
    if (typeof uriValue === 'string') {
      if (uriValue.trim().length === 0) invalid('file anchor uri must not be empty');
      const parsed = parseFileUri(uriValue.trim());
      fromUri = canonicalizeFileAnchorPath(parsed.pathText, true);
      uriPage = parsed.page;
      uriLocator = parsed.locator;
    }
    if (fromPath && fromUri && (fromPath.platform !== fromUri.platform || fromPath.pathKey !== fromUri.pathKey)) {
      invalid('file anchor path and uri refer to different documents');
    }
    canonical = fromPath ?? fromUri ?? invalid('file anchor requires either path or uri');
    explicitPage = normalizeFileAnchorPage(record.page);
    explicitLocator = normalizeFileAnchorLocator(record.locator);
    contentHash = normalizeFileAnchorContentHash(record.contentHash);
  } else {
    return invalid('file anchor input must be a path string, file:// URI, or input object');
  }

  if (explicitPage !== undefined && uriPage !== undefined && explicitPage !== uriPage) {
    invalid('file anchor page conflicts with the file URI page fragment');
  }
  if (explicitLocator !== undefined && uriLocator !== undefined && explicitLocator !== uriLocator) {
    invalid('file anchor locator conflicts with the file URI fragment');
  }
  const page = explicitPage ?? uriPage;
  const locator = explicitLocator ?? uriLocator;
  const metadata: string[] = [];
  if (page !== undefined) metadata.push('page=' + page);
  if (locator !== undefined) metadata.push('locator=' + encodeURIComponent(locator));
  const key = canonical.platform + ':' + canonical.pathKey + (metadata.length > 0 ? '#' + metadata.join('&') : '');
  const fileUri = fileUriForCanonicalPath(canonical.canonicalPath, canonical.platform);
  const resolved: ResolvedFileAnchor = {
    key,
    pathKey: canonical.pathKey,
    canonicalPath: canonical.canonicalPath,
    platform: canonical.platform,
    fileUri,
    ...(page !== undefined ? { page } : {}),
    ...(locator !== undefined ? { locator } : {}),
    ...(contentHash !== undefined ? { contentHash } : {}),
  };
  return Object.freeze(resolved);
}

/** The canonical lookup key for any accepted file anchor reference. */
export function canonicalFileAnchorKey(input: FileAnchorReference): string {
  return resolveFileAnchorKey(input).key;
}

export type FileAnchorJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly FileAnchorJsonValue[]
  | { readonly [key: string]: FileAnchorJsonValue };

/** The persisted state per anchored file/document. All fields are optional on input. */
export interface FileAnchorStateInput {
  readonly overlayPatchRecords?: readonly FileAnchorJsonValue[];
  readonly spatialNotes?: readonly FileAnchorJsonValue[];
  readonly activeCowBranchRef?: string | null;
  /** #374 P-1c / P-6: W3C annotation selectors for durable re-anchoring on reopen. */
  readonly pinnedSpans?: readonly PinnedSpan[];
}

export interface FileAnchorState {
  readonly overlayPatchRecords: readonly FileAnchorJsonValue[];
  readonly spatialNotes: readonly FileAnchorJsonValue[];
  readonly activeCowBranchRef: string | null;
  readonly pinnedSpans?: readonly PinnedSpan[];
}

export type ReanchorStatus = 'exact' | 'position' | 'approximate' | 'unresolved';

export interface PinnedSpanReanchorResult {
  readonly span: PinnedSpan;
  readonly reanchorStatus: ReanchorStatus;
  readonly startOffset?: number;
  readonly endOffset?: number;
  readonly normRect?: NormRect;
  readonly editDistance?: number;
}

export interface ReopenGlintHintSummary {
  readonly count: number;
  readonly exactCount: number;
  readonly positionCount: number;
  readonly approximateCount: number;
  readonly unresolvedCount: number;
  readonly needsConfirmation: boolean;
}

/** Bounded Levenshtein distance for W3C TextPositionSelector drift checking. */
function levenshteinDistance(a: string, b: string, maxLimit: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > maxLimit) return maxLimit + 1;
  const m = a.length;
  const n = b.length;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = curr[0]!;
    for (let j = 1; j <= n; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(
        prev[j]! + 1,
        curr[j - 1]! + 1,
        prev[j - 1]! + cost,
      );
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxLimit) return maxLimit + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n]!;
}

/**
 * #374 P-1c / P-6: Re-anchor a W3C `PinnedSpan` against reopened document text:
 * 1) `TextQuoteSelector` (`prefix + quoteExact + suffix`, then exact `quoteExact`).
 * 2) `TextPositionSelector` + Levenshtein edit-distance verification.
 * 3) `normFallback` marked `reanchorStatus: 'approximate'` for user confirmation.
 * 4) `unresolved` when none match.
 */
export function reanchorPinnedSpan(
  rawSpan: PinnedSpan,
  documentText: string,
  maxEditDistanceRatio = 0.25,
): PinnedSpanReanchorResult {
  const span = validatePinnedSpan(rawSpan);
  const text = typeof documentText === 'string' ? documentText : '';
  const prefix = span.prefix ?? '';
  const suffix = span.suffix ?? '';

  // 1a. Full context match: prefix + quoteExact + suffix (disambiguates duplicates).
  if (prefix.length > 0 || suffix.length > 0) {
    const composite = prefix + span.quoteExact + suffix;
    const idx = text.indexOf(composite);
    if (idx !== -1) {
      const startOffset = idx + prefix.length;
      return {
        span,
        reanchorStatus: 'exact',
        startOffset,
        endOffset: startOffset + span.quoteExact.length,
        editDistance: 0,
      };
    }
  }

  // 1b. Exact quote match (choose closest to previous startOffset when duplicated).
  let exactIdx = text.indexOf(span.quoteExact);
  if (exactIdx !== -1) {
    if (span.startOffset !== undefined) {
      let bestIdx = exactIdx;
      let bestDist = Math.abs(exactIdx - span.startOffset);
      let next = text.indexOf(span.quoteExact, exactIdx + 1);
      while (next !== -1) {
        const dist = Math.abs(next - span.startOffset);
        if (dist < bestDist) {
          bestIdx = next;
          bestDist = dist;
        }
        next = text.indexOf(span.quoteExact, next + 1);
      }
      exactIdx = bestIdx;
    }
    return {
      span,
      reanchorStatus: 'exact',
      startOffset: exactIdx,
      endOffset: exactIdx + span.quoteExact.length,
      editDistance: 0,
    };
  }

  // 2. TextPositionSelector + bounded edit distance.
  if (
    span.startOffset !== undefined &&
    span.endOffset !== undefined &&
    span.startOffset <= text.length &&
    span.endOffset <= text.length &&
    span.endOffset >= span.startOffset
  ) {
    const candidate = text.slice(span.startOffset, span.endOffset);
    const maxAllowed = Math.max(1, Math.ceil(span.quoteExact.length * Math.max(0, maxEditDistanceRatio)));
    const dist = levenshteinDistance(span.quoteExact, candidate, maxAllowed);
    if (dist <= maxAllowed) {
      return {
        span,
        reanchorStatus: 'position',
        startOffset: span.startOffset,
        endOffset: span.endOffset,
        editDistance: dist,
      };
    }
  }

  // 3. Fallback to normalized rect, marked approximate for user confirmation.
  if (span.normFallback !== undefined) {
    return {
      span,
      reanchorStatus: 'approximate',
      normRect: span.normFallback,
    };
  }

  return { span, reanchorStatus: 'unresolved' };
}

export function reanchorPinnedSpans(
  spans: readonly PinnedSpan[],
  documentText: string,
  maxEditDistanceRatio = 0.25,
): PinnedSpanReanchorResult[] {
  return spans.map((span) => reanchorPinnedSpan(span, documentText, maxEditDistanceRatio));
}

/** #374 P-6: Compact summary for reopen-file glint hint (zero clutter when empty). */
export function buildReopenGlintHintSummary(
  results: readonly PinnedSpanReanchorResult[],
): ReopenGlintHintSummary {
  let exactCount = 0;
  let positionCount = 0;
  let approximateCount = 0;
  let unresolvedCount = 0;
  for (const r of results) {
    if (r.reanchorStatus === 'exact') exactCount += 1;
    else if (r.reanchorStatus === 'position') positionCount += 1;
    else if (r.reanchorStatus === 'approximate') approximateCount += 1;
    else unresolvedCount += 1;
  }
  return {
    count: results.length,
    exactCount,
    positionCount,
    approximateCount,
    unresolvedCount,
    needsConfirmation: approximateCount > 0 || unresolvedCount > 0,
  };
}

/**
 * #374 P-6: Build a lightweight reopen-file glint hint overlay (`kind: 'glint'`)
 * from re-anchor results. Returns `null` when there are no pinned spans so idle
 * reopens remain zero-noise. Uses `normRectToPhysicalRect` for crisp 125% DPI
 * physical pixel rounding when anchoring to an approximate `normFallback`.
 */
export function buildReopenGlintPaintOp(
  anchorKey: string,
  results: readonly PinnedSpanReanchorResult[],
  clientWidth: number,
  clientHeight: number,
  fallbackRect: Rect = { x: 24, y: 24, width: 220, height: 28 },
): PaintUpsertOp | null {
  const summary = buildReopenGlintHintSummary(results);
  if (summary.count === 0) return null;
  const approx = results.find((r) => r.reanchorStatus === 'approximate' && r.normRect !== undefined);
  const rect = approx?.normRect
    ? normRectToPhysicalRect(approx.normRect, clientWidth, clientHeight)
    : fallbackRect;
  const content = summary.needsConfirmation
    ? `Re-anchored ${summary.exactCount + summary.positionCount}/${summary.count} (${summary.approximateCount} approx, ${summary.unresolvedCount} missing)`
    : `Restored ${summary.count} pinned span(s)`;
  return {
    op: 'upsert',
    id: `reopen-glint:${anchorKey}`,
    kind: 'glint',
    rect,
    content,
    ttlMs: summary.needsConfirmation ? 8000 : 3000,
    surfaceMode: 'margin',
  };
}

export interface FileAnchorRecord {
  readonly key: string;
  readonly anchor: ResolvedFileAnchor;
  readonly state: FileAnchorState;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** Lightweight manifest entry: lookup metadata only, with state loaded on demand. */
export interface FileAnchorSummary {
  readonly key: string;
  readonly anchor: ResolvedFileAnchor;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly stateBytes: number;
  readonly stateSha256: string;
  /** POSIX-separated shard path relative to fileAnchorSidecarDirectory(filePath). */
  readonly sidecar: string;
}

export type FileAnchorStatePatch = FileAnchorStateInput
  | ((state: FileAnchorState, record: FileAnchorRecord) => FileAnchorStateInput);

export type FileAnchorStoreLoadStatus = 'missing' | 'loaded' | 'corrupt';

export interface FileAnchorStoreOptions {
  /** Path of the lightweight summary/index manifest; sidecars live under <filePath>.sidecars. */
  readonly filePath: string;
  /** Optional bounded capacity; the default is unbounded (legacy 256-record cap removed). */
  readonly maxRecords?: number;
  /** Injectable monotonic/wall clock (ms) for deterministic timestamps and eviction. */
  readonly now?: () => number;
}

function cloneJsonValue(value: unknown, label: string, depth = 0, seen = new Set<object>()): FileAnchorJsonValue {
  if (depth > 32) return invalid(`${label} exceeds the maximum JSON nesting depth`);
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalid(`${label} must not contain non-finite numbers`);
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) invalid(`${label} must not contain cycles`);
    seen.add(value);
    const out: FileAnchorJsonValue[] = [];
    for (const item of value) out.push(cloneJsonValue(item, label, depth + 1, seen));
    seen.delete(value);
    return out;
  }
  if (!isRecord(value)) invalid(`${label} must contain only JSON-safe values`);
  if (seen.has(value)) invalid(`${label} must not contain cycles`);
  seen.add(value);
  const out: Record<string, FileAnchorJsonValue> = {};
  for (const key of Object.keys(value).sort()) {
    out[key] = cloneJsonValue(value[key], label, depth + 1, seen);
  }
  seen.delete(value);
  return out;
}

/** Validate + clone a state input; missing fields default safely. Rejects non-JSON values. Sidecars allow states past the legacy flat byte cap. */
export function normalizeFileAnchorState(input: FileAnchorStateInput | undefined): FileAnchorState {
  if (input === undefined) {
    return { overlayPatchRecords: [], spatialNotes: [], activeCowBranchRef: null };
  }
  if (!isRecord(input)) invalid('file anchor state must be an object');
  for (const key of Object.keys(input)) {
    if (key !== 'overlayPatchRecords' && key !== 'spatialNotes' && key !== 'activeCowBranchRef' && key !== 'pinnedSpans') {
      invalid(`unknown file anchor state field: ${key}`);
    }
  }
  const rawPatches = (input as Record<string, unknown>).overlayPatchRecords;
  const rawNotes = (input as Record<string, unknown>).spatialNotes;
  const rawBranch = (input as Record<string, unknown>).activeCowBranchRef;
  const rawPinned = (input as Record<string, unknown>).pinnedSpans;
  if (rawPatches !== undefined && !Array.isArray(rawPatches)) invalid('overlayPatchRecords must be an array');
  if (rawNotes !== undefined && !Array.isArray(rawNotes)) invalid('spatialNotes must be an array');
  if (rawPinned !== undefined && !Array.isArray(rawPinned)) invalid('pinnedSpans must be an array');
  let pinnedSpans: readonly PinnedSpan[] | undefined;
  if (Array.isArray(rawPinned) && rawPinned.length > 0) {
    try {
      pinnedSpans = Object.freeze(rawPinned.map((item) => Object.freeze(validatePinnedSpan(item))));
    } catch (error) {
      invalid(`pinnedSpans invalid: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  let activeCowBranchRef: string | null = null;
  if (rawBranch !== undefined && rawBranch !== null) {
    if (typeof rawBranch !== 'string') invalid('activeCowBranchRef must be a string or null');
    const trimmed = rawBranch.trim();
    if (trimmed.length === 0 || trimmed.length > 256 || CONTROL_CHAR_RE.test(trimmed)) {
      invalid('activeCowBranchRef must be a non-empty control-free string up to 256 characters');
    }
    activeCowBranchRef = trimmed;
  }
  const overlayPatchRecords = rawPatches === undefined ? [] : cloneJsonValue(rawPatches, 'overlayPatchRecords');
  const spatialNotes = rawNotes === undefined ? [] : cloneJsonValue(rawNotes, 'spatialNotes');
  if (!Array.isArray(overlayPatchRecords) || !Array.isArray(spatialNotes)) invalid('file anchor arrays must be arrays');
  const state: FileAnchorState = Object.freeze({
    overlayPatchRecords: Object.freeze([...overlayPatchRecords]),
    spatialNotes: Object.freeze([...spatialNotes]),
    activeCowBranchRef,
    ...(pinnedSpans !== undefined ? { pinnedSpans } : {}),
  });
  return state;
}

function cloneAnchor(anchor: ResolvedFileAnchor): ResolvedFileAnchor {
  return Object.freeze({ ...anchor });
}

export function cloneFileAnchorRecord(record: FileAnchorRecord): FileAnchorRecord {
  return Object.freeze({
    key: record.key,
    anchor: cloneAnchor(record.anchor),
    state: Object.freeze({
      overlayPatchRecords: record.state.overlayPatchRecords.map((value) => cloneJsonValue(value, 'state')),
      spatialNotes: record.state.spatialNotes.map((value) => cloneJsonValue(value, 'state')),
      activeCowBranchRef: record.state.activeCowBranchRef,
      ...(record.state.pinnedSpans !== undefined ? { pinnedSpans: Object.freeze(record.state.pinnedSpans.map((s) => Object.freeze({ ...s }))) } : {}),
    }),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  });
}

function requireTimestamp(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) invalid(`${label} must be a finite non-negative timestamp`);
  return value;
}

function parseStoredAnchor(value: unknown): ResolvedFileAnchor {
  if (!isRecord(value)) invalid('stored file anchor must be an object');
  if (typeof value.canonicalPath !== 'string') invalid('stored anchor canonicalPath must be a string');
  const resolved = resolveFileAnchorKey({
    path: value.canonicalPath,
    page: value.page as number | undefined,
    locator: value.locator as string | undefined,
    contentHash: value.contentHash as string | undefined,
  });
  if (value.key !== resolved.key) invalid('stored anchor key does not match its canonical path/metadata');
  if (value.pathKey !== resolved.pathKey) invalid('stored anchor pathKey does not match its canonical path');
  if (value.platform !== resolved.platform) invalid('stored anchor platform does not match its canonical path');
  if (value.fileUri !== resolved.fileUri) invalid('stored anchor fileUri does not match its canonical path');
  return resolved;
}

function parseStoredRecord(value: unknown): FileAnchorRecord {
  if (!isRecord(value)) invalid('stored record must be an object');
  const anchor = parseStoredAnchor(value.anchor);
  const state = normalizeFileAnchorState(value.state as FileAnchorStateInput);
  const createdAt = requireTimestamp(value.createdAt, 'createdAt');
  const updatedAt = requireTimestamp(value.updatedAt, 'updatedAt');
  if (updatedAt < createdAt) invalid('stored record updatedAt must not precede createdAt');
  return Object.freeze({ key: anchor.key, anchor, state, createdAt, updatedAt });
}

function parseStoredSummary(value: unknown): FileAnchorSummary {
  if (!isRecord(value)) invalid('stored file anchor summary must be an object');
  const anchor = parseStoredAnchor(value.anchor);
  if (value.key !== anchor.key) invalid('stored file anchor summary key does not match its anchor');
  const createdAt = requireTimestamp(value.createdAt, 'createdAt');
  const updatedAt = requireTimestamp(value.updatedAt, 'updatedAt');
  if (updatedAt < createdAt) invalid('stored summary updatedAt must not precede createdAt');
  if (typeof value.stateBytes !== 'number' || !Number.isSafeInteger(value.stateBytes) || value.stateBytes < 0) {
    invalid('stored file anchor summary stateBytes must be a non-negative safe integer');
  }
  if (typeof value.stateSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.stateSha256)) {
    invalid('stored file anchor summary stateSha256 must be 64 lowercase hex characters');
  }
  const expectedSidecar = fileAnchorSidecarRelativePath(anchor.key, value.stateSha256);
  if (value.sidecar !== expectedSidecar) invalid('stored file anchor summary sidecar path is invalid');
  return Object.freeze({
    key: anchor.key,
    anchor,
    createdAt,
    updatedAt,
    stateBytes: value.stateBytes,
    stateSha256: value.stateSha256,
    sidecar: expectedSidecar,
  });
}

function cloneFileAnchorSummary(summary: FileAnchorSummary): FileAnchorSummary {
  return Object.freeze({ ...summary, anchor: cloneAnchor(summary.anchor) });
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Root directory holding the sharded per-file state sidecars for a manifest filePath. */
export function fileAnchorSidecarDirectory(filePath: string): string {
  return join(dirname(filePath), basename(filePath) + '.sidecars');
}

function fileAnchorSidecarRelativePath(key: string, stateSha256: string): string {
  const keyHash = sha256Hex(key);
  return posixPath.join(keyHash.slice(0, 2), keyHash + '.' + stateSha256.slice(0, 20) + '.json');
}

function digestFileAnchorState(state: FileAnchorState): { stateBytes: number; stateSha256: string } {
  const json = JSON.stringify(state);
  return { stateBytes: Buffer.byteLength(json, 'utf8'), stateSha256: sha256Hex(json) };
}

function writeFileAtomically(filePath: string, contents: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = join(dirname(filePath), `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  let handle: number | null = null;
  try {
    handle = openSync(tempPath, 'wx', 0o600);
    writeFileSync(handle, contents, 'utf8');
    fsyncSync(handle);
    closeSync(handle);
    handle = null;
    renameSync(tempPath, filePath);
  } catch (error) {
    if (handle !== null) {
      try { closeSync(handle); } catch { /* best-effort close */ }
    }
    try { rmSync(tempPath, { force: true }); } catch { /* best-effort temp cleanup */ }
    throw error;
  }
}

export class FileAnchorStore {
  readonly filePath: string;
  readonly sidecarDirectory: string;
  readonly maxRecords: number;
  private readonly now: () => number;
  private summariesValue = new Map<string, FileAnchorSummary>();
  private loadStatusValue: FileAnchorStoreLoadStatus = 'missing';
  private loadErrorValue: string | null = null;

  constructor(options: FileAnchorStoreOptions) {
    if (!isRecord(options)) invalid('file anchor store options are required');
    if (typeof options.filePath !== 'string' || options.filePath.trim().length === 0) {
      invalid('file anchor store filePath must be a non-empty string');
    }
    if (options.maxRecords !== undefined
      && (typeof options.maxRecords !== 'number' || !Number.isSafeInteger(options.maxRecords) || options.maxRecords < 1)) {
      invalid('file anchor store maxRecords must be a positive integer');
    }
    this.filePath = options.filePath;
    this.sidecarDirectory = fileAnchorSidecarDirectory(options.filePath);
    this.maxRecords = options.maxRecords ?? FILE_ANCHOR_STORE_DEFAULT_MAX_RECORDS;
    this.now = options.now ?? Date.now;
    this.loadFromDisk();
  }

  /** Initial constructor load result; 'corrupt' means the manifest was ignored fail-open. */
  get loadStatus(): FileAnchorStoreLoadStatus {
    return this.loadStatusValue;
  }

  get loadError(): string | null {
    return this.loadErrorValue;
  }

  get size(): number {
    return this.summariesValue.size;
  }

  /** Lightweight summaries only; does not read any per-file state sidecar. */
  listSummaries(): readonly FileAnchorSummary[] {
    return [...this.summariesValue.values()].map((summary) => cloneFileAnchorSummary(summary));
  }

  /** Look up the lightweight manifest summary without loading full state. */
  loadSummary(input: FileAnchorReference): FileAnchorSummary | undefined {
    const anchor = resolveFileAnchorKey(input);
    const summary = this.summariesValue.get(anchor.key);
    return summary === undefined ? undefined : cloneFileAnchorSummary(summary);
  }

  /** All records, loading every state sidecar on demand (callers wanting summaries should use listSummaries). */
  list(): readonly FileAnchorRecord[] {
    return [...this.summariesValue.values()].map((summary) => cloneFileAnchorRecord(this.readRecord(summary)));
  }

  private timestamp(): number {
    const value = this.now();
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      invalid('file anchor store clock must return a finite non-negative timestamp');
    }
    return value;
  }

  private evictToCapacity<T extends { updatedAt: number }>(summaries: Map<string, T>): void {
    while (summaries.size > this.maxRecords) {
      let victimKey: string | undefined;
      let victimUpdatedAt = Infinity;
      for (const [key, summary] of summaries) {
        if (summary.updatedAt < victimUpdatedAt) {
          victimUpdatedAt = summary.updatedAt;
          victimKey = key;
        }
      }
      if (victimKey === undefined) break;
      summaries.delete(victimKey);
    }
  }

  private loadFromDisk(): void {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        this.loadStatusValue = 'missing';
        this.loadErrorValue = null;
      } else {
        this.loadStatusValue = 'corrupt';
        this.loadErrorValue = error instanceof Error ? error.message : String(error);
      }
      return;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) invalid('store root must be an object');
      if (parsed.schemaVersion === FILE_ANCHOR_STORE_LEGACY_SCHEMA_VERSION) {
        if (!Array.isArray(parsed.records)) invalid('legacy store records must be an array');
        const legacyRecords = new Map<string, FileAnchorRecord>();
        for (const item of parsed.records) {
          const record = parseStoredRecord(item);
          if (legacyRecords.has(record.key)) invalid('duplicate file anchor record key: ' + record.key);
          legacyRecords.set(record.key, record);
        }
        this.evictToCapacity(legacyRecords);
        this.migrateLegacyFlatRecords(legacyRecords);
        return;
      }
      if (parsed.schemaVersion !== FILE_ANCHOR_STORE_SCHEMA_VERSION) {
        invalid('unsupported file anchor store schemaVersion: ' + String(parsed.schemaVersion));
      }
      if (!Array.isArray(parsed.records)) invalid('store summary records must be an array');
      const summaries = new Map<string, FileAnchorSummary>();
      for (const item of parsed.records) {
        const summary = parseStoredSummary(item);
        if (summaries.has(summary.key)) invalid('duplicate file anchor summary key: ' + summary.key);
        summaries.set(summary.key, summary);
      }
      this.evictToCapacity(summaries);
      this.summariesValue = summaries;
      this.loadStatusValue = 'loaded';
      this.loadErrorValue = null;
    } catch (error) {
      this.summariesValue = new Map();
      this.loadStatusValue = 'corrupt';
      this.loadErrorValue = error instanceof Error ? error.message : String(error);
    }
  }

  private migrateLegacyFlatRecords(records: Map<string, FileAnchorRecord>): void {
    const summaries = new Map<string, FileAnchorSummary>();
    const pending: Array<{ summary: FileAnchorSummary; state: FileAnchorState }> = [];
    for (const record of records.values()) {
      const digest = digestFileAnchorState(record.state);
      const summary: FileAnchorSummary = Object.freeze({
        key: record.key,
        anchor: record.anchor,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        stateBytes: digest.stateBytes,
        stateSha256: digest.stateSha256,
        sidecar: fileAnchorSidecarRelativePath(record.key, digest.stateSha256),
      });
      summaries.set(record.key, summary);
      pending.push({ summary, state: record.state });
    }
    // Write every per-file state sidecar before atomically replacing the flat
    // manifest. A failed migration leaves the legacy file intact and retryable.
    for (const item of pending) this.writeSidecar(item.summary, item.state);
    this.persistManifest(summaries, this.timestamp());
    this.summariesValue = summaries;
    this.loadStatusValue = 'loaded';
    this.loadErrorValue = null;
  }

  private persistManifest(summaries: Map<string, FileAnchorSummary>, savedAt: number): void {
    const payload = {
      schemaVersion: FILE_ANCHOR_STORE_SCHEMA_VERSION,
      savedAt,
      records: [...summaries.values()].map((summary) => ({ ...summary })),
    };
    writeFileAtomically(this.filePath, JSON.stringify(payload, null, 2) + '\n');
  }

  private sidecarAbsolutePath(sidecar: string): string {
    const segments = sidecar.split('/');
    if (segments.length !== 2 || segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..' || segment.includes('\\'))) {
      invalid('stored file anchor sidecar path is invalid');
    }
    return join(this.sidecarDirectory, ...segments);
  }

  private writeSidecar(summary: FileAnchorSummary, state: FileAnchorState): void {
    const payload = {
      schemaVersion: FILE_ANCHOR_STORE_SCHEMA_VERSION,
      key: summary.key,
      stateSha256: summary.stateSha256,
      state,
    };
    writeFileAtomically(this.sidecarAbsolutePath(summary.sidecar), JSON.stringify(payload, null, 2) + '\n');
  }

  private readRecord(summary: FileAnchorSummary): FileAnchorRecord {
    let raw: string;
    try {
      raw = readFileSync(this.sidecarAbsolutePath(summary.sidecar), 'utf8');
    } catch (error) {
      invalid('file anchor state sidecar is unreadable for ' + summary.key + ': ' + (error instanceof Error ? error.message : String(error)));
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      invalid('file anchor state sidecar is invalid JSON for ' + summary.key + ': ' + (error instanceof Error ? error.message : String(error)));
    }
    if (!isRecord(parsed)) invalid('file anchor state sidecar root must be an object');
    if (parsed.schemaVersion !== FILE_ANCHOR_STORE_SCHEMA_VERSION) invalid('unsupported file anchor state sidecar schemaVersion');
    if (parsed.key !== summary.key) invalid('file anchor state sidecar key does not match manifest');
    if (parsed.stateSha256 !== summary.stateSha256) invalid('file anchor state sidecar digest does not match manifest');
    const state = normalizeFileAnchorState(parsed.state as FileAnchorStateInput);
    const digest = digestFileAnchorState(state);
    if (digest.stateSha256 !== summary.stateSha256 || digest.stateBytes !== summary.stateBytes) {
      invalid('file anchor state sidecar content does not match manifest digest');
    }
    return Object.freeze({
      key: summary.key,
      anchor: cloneAnchor(summary.anchor),
      state,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
    });
  }

  private cleanupStaleSidecars(before: Map<string, FileAnchorSummary>, after: Map<string, FileAnchorSummary>): void {
    const activeSidecars = new Set([...after.values()].map((summary) => summary.sidecar));
    for (const old of before.values()) {
      if (activeSidecars.has(old.sidecar)) continue;
      try { rmSync(this.sidecarAbsolutePath(old.sidecar), { force: true }); } catch { /* best-effort stale sidecar cleanup */ }
    }
  }

  private commit(next: Map<string, FileAnchorSummary>, savedAt: number): void {
    this.persistManifest(next, savedAt);
    const previous = this.summariesValue;
    this.summariesValue = next;
    // A successful write makes the on-disk manifest authoritative again, including
    // after recovering from a missing/corrupt file at construction.
    this.loadStatusValue = 'loaded';
    this.loadErrorValue = null;
    this.cleanupStaleSidecars(previous, next);
  }

  /** Load a full anchored record on demand, reading just that file's state sidecar. */
  load(input: FileAnchorReference): FileAnchorRecord | undefined {
    const anchor = resolveFileAnchorKey(input);
    const summary = this.summariesValue.get(anchor.key);
    return summary === undefined ? undefined : cloneFileAnchorRecord(this.readRecord(summary));
  }

  /** Create or replace the state for one anchored file/document. */
  save(input: FileAnchorReference, state: FileAnchorStateInput = {}): FileAnchorRecord {
    const anchor = resolveFileAnchorKey(input);
    const normalizedState = normalizeFileAnchorState(state);
    const at = this.timestamp();
    const existing = this.summariesValue.get(anchor.key);
    const digest = digestFileAnchorState(normalizedState);
    const summary: FileAnchorSummary = Object.freeze({
      key: anchor.key,
      anchor,
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
      stateBytes: digest.stateBytes,
      stateSha256: digest.stateSha256,
      sidecar: fileAnchorSidecarRelativePath(anchor.key, digest.stateSha256),
    });
    const next = new Map(this.summariesValue);
    next.delete(anchor.key);
    next.set(anchor.key, summary);
    this.evictToCapacity(next);
    this.writeSidecar(summary, normalizedState);
    this.commit(next, at);
    return cloneFileAnchorRecord({
      key: summary.key,
      anchor: summary.anchor,
      state: normalizedState,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
    });
  }

  /** Partially update an existing record; returns undefined when the anchor is unknown. */
  update(input: FileAnchorReference, patch: FileAnchorStatePatch): FileAnchorRecord | undefined {
    const anchor = resolveFileAnchorKey(input);
    const existing = this.summariesValue.get(anchor.key);
    if (existing === undefined) return undefined;
    const existingRecord = this.readRecord(existing);
    const patchValue = typeof patch === 'function' ? patch(cloneFileAnchorRecord(existingRecord).state, cloneFileAnchorRecord(existingRecord)) : patch;
    if (!isRecord(patchValue)) invalid('file anchor update patch must be an object or state callback');
    for (const key of Object.keys(patchValue)) {
      if (key !== 'overlayPatchRecords' && key !== 'spatialNotes' && key !== 'activeCowBranchRef') {
        invalid('unknown file anchor update field: ' + key);
      }
    }
    const merged: Record<string, unknown> = { ...existingRecord.state };
    for (const key of ['overlayPatchRecords', 'spatialNotes', 'activeCowBranchRef'] as const) {
      const value = (patchValue as Record<string, unknown>)[key];
      if (value !== undefined) merged[key] = value;
    }
    const normalizedState = normalizeFileAnchorState(merged as FileAnchorStateInput);
    const at = this.timestamp();
    const digest = digestFileAnchorState(normalizedState);
    const summary: FileAnchorSummary = Object.freeze({
      key: existing.key,
      anchor: existing.anchor,
      createdAt: existing.createdAt,
      updatedAt: at,
      stateBytes: digest.stateBytes,
      stateSha256: digest.stateSha256,
      sidecar: fileAnchorSidecarRelativePath(existing.key, digest.stateSha256),
    });
    const next = new Map(this.summariesValue);
    next.delete(anchor.key);
    next.set(anchor.key, summary);
    this.writeSidecar(summary, normalizedState);
    this.commit(next, at);
    return cloneFileAnchorRecord({
      key: summary.key,
      anchor: summary.anchor,
      state: normalizedState,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
    });
  }

  /** Delete one anchored record by exact canonical key. */
  delete(input: FileAnchorReference): boolean {
    const anchor = resolveFileAnchorKey(input);
    if (!this.summariesValue.has(anchor.key)) return false;
    const next = new Map(this.summariesValue);
    next.delete(anchor.key);
    this.commit(next, this.timestamp());
    return true;
  }

  /** All summaries carrying a matching content hash, without loading their state sidecars. */
  findSummariesByContentHash(contentHash: string): readonly FileAnchorSummary[] {
    const hash = normalizeFileAnchorContentHash(contentHash) ?? invalid('contentHash is required');
    return [...this.summariesValue.values()]
      .filter((summary) => summary.anchor.contentHash === hash)
      .map((summary) => cloneFileAnchorSummary(summary));
  }

  /** All full records carrying a matching content hash, loading matching sidecars on demand. */
  findByContentHash(contentHash: string): readonly FileAnchorRecord[] {
    const hash = normalizeFileAnchorContentHash(contentHash) ?? invalid('contentHash is required');
    return [...this.summariesValue.values()]
      .filter((summary) => summary.anchor.contentHash === hash)
      .map((summary) => cloneFileAnchorRecord(this.readRecord(summary)));
  }

  private uniqueHashCandidate(
    contentHash: string | undefined,
    locatorAnchor: ResolvedFileAnchor,
  ): FileAnchorSummary | undefined {
    if (contentHash === undefined) return undefined;
    const candidates = [...this.summariesValue.values()].filter((summary) =>
      summary.anchor.contentHash === contentHash
      && summary.anchor.page === locatorAnchor.page
      && summary.anchor.locator === locatorAnchor.locator);
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  /**
   * Rebind a record to a new path/URI after a move or rename. Path match is
   * tried first; when it misses, a unique content-hash candidate with the same
   * page/locator is used as fallback. With one argument, from itself is the
   * new anchor and the old record is found by its content hash. Returns
   * undefined when no unambiguous source exists. A conflicting occupied target
   * throws validation error (fail closed).
   */
  rebind(from: FileAnchorReference, to?: FileAnchorReference): FileAnchorRecord | undefined {
    const target = resolveFileAnchorKey(to ?? from);
    const sourceAnchor = resolveFileAnchorKey(from);
    let source = to === undefined ? undefined : this.summariesValue.get(sourceAnchor.key);
    if (source === undefined) {
      source = this.uniqueHashCandidate(
        target.contentHash ?? sourceAnchor.contentHash,
        target,
      );
    }
    if (source === undefined) return undefined;
    const base = source.anchor;
    const nextAnchor = resolveFileAnchorKey({
      path: target.canonicalPath,
      page: target.page ?? base.page,
      locator: target.locator ?? base.locator,
      contentHash: target.contentHash ?? base.contentHash,
    });
    if (nextAnchor.key === source.key) return cloneFileAnchorRecord(this.readRecord(source));
    const occupying = this.summariesValue.get(nextAnchor.key);
    if (occupying !== undefined) invalid('file anchor rebind target already exists: ' + nextAnchor.key);
    const sourceRecord = this.readRecord(source);
    const at = this.timestamp();
    const digest = digestFileAnchorState(sourceRecord.state);
    const movedSummary: FileAnchorSummary = Object.freeze({
      key: nextAnchor.key,
      anchor: nextAnchor,
      createdAt: sourceRecord.createdAt,
      updatedAt: at,
      stateBytes: digest.stateBytes,
      stateSha256: digest.stateSha256,
      sidecar: fileAnchorSidecarRelativePath(nextAnchor.key, digest.stateSha256),
    });
    const next = new Map(this.summariesValue);
    next.delete(source.key);
    next.set(nextAnchor.key, movedSummary);
    this.evictToCapacity(next);
    this.writeSidecar(movedSummary, sourceRecord.state);
    this.commit(next, at);
    return cloneFileAnchorRecord({
      key: movedSummary.key,
      anchor: movedSummary.anchor,
      state: sourceRecord.state,
      createdAt: movedSummary.createdAt,
      updatedAt: movedSummary.updatedAt,
    });
  }
}
