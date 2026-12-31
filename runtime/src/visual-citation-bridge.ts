/**
 * Inline visual explanation / web image citation daemon-bridge contract (#73/#237).
 *
 * The L1 host page is offline by CSP (connect-src 'none'), so a daemon/agent must
 * resolve a web image itself and hand the host a local, self-contained payload.
 * This module is the daemon-side gate:
 *
 *   - only safe raster MIME types (PNG/JPEG/WebP/GIF) and only base64 data URLs;
 *   - scriptable image/svg+xml, raw http(s)/javascript/data non-image sources and
 *     relative/blob/file image URLs are rejected (no host network fetch exists);
 *   - decoded image bytes are capped explicitly before decode; invalid or
 *     mismatched image signatures fail closed;
 *   - caption/title/alt/source-label text is normalized plain text (HTML tags,
 *     comments, controls and bidi controls removed; whitespace collapsed);
 *   - source URL is optional display/link metadata only, always absolute
 *     http(s), never embedded credentials and its domain must match the URL.
 *
 * The normalized payload is deliberately small and deterministic. Attach it as
 * the visualCitation field of a figure/render component; host.js re-checks it
 * in visualCitationMeta() and renders caption + source attribution without any
 * fetch or focus stealing.
 *
 * The daemon-side live pipeline is also here: searchWebImages -> bounded HTTP
 * fetchVisualCitationImage -> safe VisualCitationCache -> resolveVisualCitation
 * -> resolveVisualCitationPaintOp/withVisualCitationPayload. Search, redirects,
 * timeouts, byte caps, Content-Type, magic bytes and private-network targets are
 * validated explicitly; every failure throws VisualCitationError with a stable
 * code. There are no placeholder images or silent success fallbacks.
 */

import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { existsSync, promises as fs } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { PaintOp, PaintUpsertOp } from './types.js';

export const VISUAL_CITATION_KIND = 'inline_visual_citation' as const;
export const VISUAL_CITATION_VERSION = 1 as const;

/** Raster-only allowlist. SVG is intentionally absent (scriptable image type). */
export const VISUAL_CITATION_ALLOWED_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const;
export type VisualCitationMimeType = (typeof VISUAL_CITATION_ALLOWED_MIME_TYPES)[number];

/** Hard image-bytes cap: 4 MiB decoded (about 5.6 MiB as a base64 data URL). */
export const VISUAL_CITATION_MAX_IMAGE_BYTES = 4 * 1024 * 1024;
/** Character cap checked before parsing any base64 data URL. */
export const VISUAL_CITATION_MAX_DATA_URL_CHARS =
  Math.ceil(VISUAL_CITATION_MAX_IMAGE_BYTES / 3) * 4 + 96;

export const VISUAL_CITATION_MAX_TITLE_CHARS = 160;
export const VISUAL_CITATION_MAX_CAPTION_CHARS = 1000;
export const VISUAL_CITATION_MAX_ALT_CHARS = 300;
export const VISUAL_CITATION_MAX_SOURCE_LABEL_CHARS = 160;
export const VISUAL_CITATION_MAX_SOURCE_URL_CHARS = 2048;
export const VISUAL_CITATION_MAX_SOURCE_DOMAIN_CHARS = 253;
export const VISUAL_CITATION_FALLBACK_ALT = 'Visual citation image';

export const VISUAL_CITATION_DEFAULT_SEARCH_ENDPOINT = 'https://commons.wikimedia.org/w/api.php';
export const VISUAL_CITATION_DEFAULT_SEARCH_LIMIT = 8;
export const VISUAL_CITATION_MAX_SEARCH_QUERY_CHARS = 400;
export const VISUAL_CITATION_MAX_SEARCH_RESPONSE_BYTES = 1024 * 1024;
export const VISUAL_CITATION_DEFAULT_TIMEOUT_MS = 15_000;
export const VISUAL_CITATION_DEFAULT_MAX_REDIRECTS = 5;
export const VISUAL_CITATION_DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const VISUAL_CITATION_DEFAULT_CACHE_MAX_ENTRIES = 64;
export const VISUAL_CITATION_CACHE_DIR_ENV = 'INFRAME_VISUAL_CITATION_CACHE_DIR';
const VISUAL_CITATION_USER_AGENT = 'InframeVisualCitation/1.0 (+https://github.com/wqty123/inframe)';
const VISUAL_CITATION_BASE64_ENCODING = 'base64' as const;

export interface VisualCitationImageDraft {
  readonly dataUrl: string;
  /** Optional explicit MIME claim; must match the data URL when present. */
  readonly mimeType?: string;
  readonly alt?: string;
}

export interface VisualCitationSourceDraft {
  readonly label?: string;
  /** Alias for label (source/publication title). */
  readonly title?: string;
  readonly url?: string;
  readonly domain?: string;
}

export interface VisualCitationBridgeDraft {
  readonly image: VisualCitationImageDraft;
  readonly title?: string;
  readonly caption?: string;
  readonly source?: VisualCitationSourceDraft | null;
  readonly opticalBlend?: boolean;
}

export interface VisualCitationImage {
  readonly mimeType: VisualCitationMimeType;
  readonly dataUrl: string;
  readonly byteLength: number;
  readonly alt: string;
}

export interface VisualCitationCaption {
  readonly title: string | null;
  readonly text: string;
}

export interface VisualCitationSource {
  readonly label: string | null;
  readonly domain: string;
  readonly url: string | null;
}

/** Normalized, validated payload ready for the L1 host visualCitation field. */
export interface VisualCitationPayload {
  readonly kind: typeof VISUAL_CITATION_KIND;
  readonly version: typeof VISUAL_CITATION_VERSION;
  readonly image: VisualCitationImage;
  readonly caption: VisualCitationCaption;
  readonly source: VisualCitationSource | null;
  readonly opticalBlend: boolean;
}

export interface VisualCitationNormalizeOptions {
  /**
   * Optional smaller test/preview cap, in decoded bytes. It is always clamped to
   * VISUAL_CITATION_MAX_IMAGE_BYTES and can never raise the global guard.
   */
  readonly maxImageBytes?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(field + ' must be an object');
  return value;
}

function normalizeDisplayText(
  value: unknown,
  field: string,
  maxLength: number,
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new TypeError(field + ' must be a string');
  if (value.length > maxLength * 8 + 1024) {
    throw new RangeError(field + ' must be at most ' + maxLength + ' characters after normalization');
  }
  let text = value.normalize('NFC');
  text = text
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?[a-zA-Z][^>]*>/g, ' ')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u061C\uFEFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length === 0) return null;
  if (text.length > maxLength) {
    throw new RangeError(field + ' must be at most ' + maxLength + ' characters after normalization');
  }
  return text;
}

function normalizeMimeType(value: string): VisualCitationMimeType | null {
  const lower = value.trim().toLowerCase();
  const normalized = lower === 'image/jpg' ? 'image/jpeg' : lower;
  return (VISUAL_CITATION_ALLOWED_MIME_TYPES as readonly string[]).includes(normalized)
    ? normalized as VisualCitationMimeType
    : null;
}

function isValidHostname(value: string): boolean {
  if (value.length === 0 || value.length > VISUAL_CITATION_MAX_SOURCE_DOMAIN_CHARS) return false;
  return value.split('.').every((label) =>
    label.length > 0
    && label.length <= 63
    && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label));
}

function assertImageSignature(mimeType: VisualCitationMimeType, bytes: Uint8Array): void {
  let match = false;
  if (mimeType === 'image/png') {
    const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    match = bytes.length >= png.length && png.every((byte, index) => bytes[index] === byte);
  } else if (mimeType === 'image/jpeg') {
    match = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  } else if (mimeType === 'image/gif') {
    const head = Buffer.from(bytes.subarray(0, 6)).toString('ascii');
    match = head === 'GIF87a' || head === 'GIF89a';
  } else if (mimeType === 'image/webp') {
    match = bytes.length >= 12
      && Buffer.from(bytes.subarray(0, 4)).toString('ascii') === 'RIFF'
      && Buffer.from(bytes.subarray(8, 12)).toString('ascii') === 'WEBP';
  }
  if (!match) {
    throw new RangeError('visualCitation.image bytes do not match declared MIME ' + mimeType);
  }
}

/**
 * O(1) tail-only base64 character value used for canonical padding-bit checks.
 * Returns -1 for characters outside the standard base64 alphabet.
 */
function base64CharValue(code: number): number {
  if (code >= 65 && code <= 90) return code - 65; // A-Z
  if (code >= 97 && code <= 122) return code - 97 + 26; // a-z
  if (code >= 48 && code <= 57) return code - 48 + 52; // 0-9
  if (code === 43) return 62; // +
  if (code === 47) return 63; // /
  return -1;
}

function normalizeVisualCitationImage(
  value: unknown,
  options: VisualCitationNormalizeOptions,
): Omit<VisualCitationImage, 'alt'> {
  const record = requireRecord(value, 'visualCitation.image');
  const rawDataUrl = record.dataUrl;
  if (typeof rawDataUrl !== 'string') {
    throw new TypeError('visualCitation.image.dataUrl must be a string');
  }
  if (rawDataUrl.length > VISUAL_CITATION_MAX_DATA_URL_CHARS) {
    throw new RangeError(
      'visualCitation.image.dataUrl exceeds the '
      + VISUAL_CITATION_MAX_DATA_URL_CHARS
      + '-character cap',
    );
  }
  const dataUrl = rawDataUrl.trim();
  // #237 explorer P1: split the payload at the first comma instead of running a
  // capturing regex over the whole (up to ~5.6 MB) data URL. Only the small
  // header is matched; the payload is never captured as a regex group.
  const comma = dataUrl.indexOf(',');
  const header = comma >= 0 ? dataUrl.slice(0, comma) : '';
  const match = /^data:([^;,]+)((?:;[^,]*)?)$/.exec(header);
  if (!match) {
    throw new TypeError(
      'visualCitation.image.dataUrl must be a base64 data URL; raw http/https/javascript/data non-image references are not fetched by the offline host',
    );
  }
  const mimeType = normalizeMimeType(match[1] ?? '');
  if (mimeType === null) {
    throw new RangeError(
      'visualCitation.image MIME type is not allowed (raster allowlist: '
      + VISUAL_CITATION_ALLOWED_MIME_TYPES.join(', ')
      + '); scriptable image/svg+xml is rejected',
    );
  }
  const params = (match[2] ?? '')
    .split(';')
    .slice(1)
    .filter((part) => part.length > 0)
    .map((part) => part.toLowerCase());
  if (params.length !== 1 || params[0] !== 'base64') {
    throw new RangeError('visualCitation.image.dataUrl must use exactly one ;base64 parameter');
  }
  const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : '';
  if (base64.length === 0) {
    throw new RangeError('visualCitation.image.dataUrl base64 payload must not be empty');
  }
  if (base64.length > Math.ceil(options.maxImageBytes! / 3) * 4 + 4) {
    throw new RangeError(
      'visualCitation.image exceeds the ' + options.maxImageBytes + '-byte cap',
    );
  }
  const isCanonicalBase64Error = () =>
    new TypeError('visualCitation.image.dataUrl payload must be canonical base64');
  if (base64.length % 4 !== 0) throw isCanonicalBase64Error();
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  // '=' is legal only as the trailing padding; indexOf finds any earlier '='.
  if (base64.indexOf('=') !== (padding === 0 ? -1 : base64.length - padding)) {
    throw isCanonicalBase64Error();
  }
  // O(1) tail check replacing the previous unconditional base64 re-encode:
  // unused low bits in the final data character must be zero. With
  // padding=1 the last char has 2 unused bits; with padding=2 it has 4.
  if (padding > 0) {
    const lastValue = base64CharValue(base64.charCodeAt(base64.length - padding - 1));
    const unusedBitsMask = padding === 2 ? 0x0f : 0x03;
    if (lastValue < 0 || (lastValue & unusedBitsMask) !== 0) {
      throw isCanonicalBase64Error();
    }
  }
  // Node's lenient decoder discards non-alphabet characters while also mapping
  // URL-safe '-'/'_' to standard '+'/'/'. Dropped characters make the decoded
  // length disagree with byteLength below; URL-safe aliases otherwise preserve
  // it, so reject them explicitly to keep the accepted alphabet canonical.
  if (base64.indexOf('-') !== -1 || base64.indexOf('_') !== -1) {
    throw isCanonicalBase64Error();
  }
  const byteLength = (base64.length / 4) * 3 - padding;
  if (byteLength <= 0) {
    throw new RangeError('visualCitation.image.dataUrl base64 payload must not be empty');
  }
  if (byteLength > options.maxImageBytes!) {
    throw new RangeError(
      'visualCitation.image exceeds the ' + options.maxImageBytes + '-byte cap',
    );
  }
  const decoded = Buffer.from(base64, 'base64');
  if (decoded.length !== byteLength) {
    throw isCanonicalBase64Error();
  }
  assertImageSignature(mimeType, decoded);
  if (record.mimeType !== undefined) {
    if (typeof record.mimeType !== 'string') {
      throw new TypeError('visualCitation.image.mimeType must be a string');
    }
    const claimed = normalizeMimeType(record.mimeType);
    if (claimed === null) {
      throw new RangeError('visualCitation.image.mimeType is not an allowed raster MIME type');
    }
    if (claimed !== mimeType) {
      throw new RangeError('visualCitation.image.mimeType does not match its data URL');
    }
  }
  return {
    mimeType,
    // base64 is already validated canonical standard base64: reuse it
    // directly instead of allocating a second re-encoded copy.
    dataUrl: 'data:' + mimeType + ';base64,' + base64,
    byteLength,
  };
}

function normalizeVisualCitationSource(value: unknown): VisualCitationSource | null {
  if (value === undefined || value === null) return null;
  const record = requireRecord(value, 'visualCitation.source');
  const hasUrl = record.url !== undefined && record.url !== null;
  const hasDomain = record.domain !== undefined && record.domain !== null;
  if (!hasUrl && !hasDomain) {
    throw new TypeError('visualCitation.source must include a url or domain');
  }

  let parsedUrl: URL | null = null;
  if (hasUrl) {
    if (typeof record.url !== 'string') {
      throw new TypeError('visualCitation.source.url must be a string');
    }
    const rawUrl = record.url.trim();
    if (rawUrl.length === 0) throw new RangeError('visualCitation.source.url must be non-empty');
    if (rawUrl.length > VISUAL_CITATION_MAX_SOURCE_URL_CHARS) {
      throw new RangeError('visualCitation.source.url exceeds the character cap');
    }
    if (/[\u0000-\u001F\u007F]/.test(rawUrl)) {
      throw new RangeError('visualCitation.source.url must not contain control characters');
    }
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      throw new TypeError('visualCitation.source.url must be an absolute http(s) URL');
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      throw new RangeError('visualCitation.source.url must use only http:// or https://');
    }
    if (parsedUrl.username || parsedUrl.password) {
      throw new RangeError('visualCitation.source.url must not include credentials');
    }
  }

  let domain = '';
  if (hasDomain) {
    if (typeof record.domain !== 'string') {
      throw new TypeError('visualCitation.source.domain must be a string');
    }
    const candidate = record.domain.trim().toLowerCase().replace(/\.$/, '');
    if (candidate.length === 0 || candidate.length > VISUAL_CITATION_MAX_SOURCE_DOMAIN_CHARS) {
      throw new RangeError('visualCitation.source.domain has an invalid length');
    }
    if (/[\s/?#@:\\]/.test(candidate) || !isValidHostname(candidate)) {
      throw new RangeError('visualCitation.source.domain must be a valid bare hostname');
    }
    let probe: URL;
    try {
      probe = new URL('https://' + candidate);
    } catch {
      throw new TypeError('visualCitation.source.domain is not a valid hostname');
    }
    if (probe.hostname.toLowerCase().replace(/\.$/, '') !== candidate) {
      throw new TypeError('visualCitation.source.domain is not a valid bare hostname');
    }
    domain = candidate;
  }

  if (parsedUrl) {
    const host = parsedUrl.hostname.toLowerCase().replace(/\.$/, '');
    if (!isValidHostname(host)) {
      throw new RangeError('visualCitation.source.url has an invalid hostname');
    }
    if (domain && domain.replace(/^www\./, '') !== host.replace(/^www\./, '')) {
      throw new RangeError('visualCitation.source.domain does not match the source URL hostname');
    }
    domain = host;
  }

  let rawLabel: unknown = record.label;
  if (rawLabel === undefined) rawLabel = record.title;
  const label = normalizeDisplayText(rawLabel, 'visualCitation.source.label', VISUAL_CITATION_MAX_SOURCE_LABEL_CHARS);
  return {
    label,
    domain,
    url: parsedUrl ? parsedUrl.href : null,
  };
}

/**
 * Validates and normalizes a daemon-bridge visual citation draft.
 *
 * The function never fetches anything: the image must already be a safe base64
 * data URL whose decoded bytes are within the explicit cap. It throws TypeError
 * or RangeError for malformed/unsafe payloads, or returns one canonical payload
 * with sorted, repeated-safe shapes.
 */
export function normalizeVisualCitationPayload(
  input: unknown,
  options: VisualCitationNormalizeOptions = {},
): VisualCitationPayload {
  const record = requireRecord(input, 'visualCitation');
  const optionsRecord = requireRecord(options, 'visualCitation options');
  let maxImageBytes = VISUAL_CITATION_MAX_IMAGE_BYTES;
  if (optionsRecord.maxImageBytes !== undefined) {
    const requested = optionsRecord.maxImageBytes;
    if (
      typeof requested !== 'number'
      || !Number.isInteger(requested)
      || requested <= 0
    ) {
      throw new RangeError('options.maxImageBytes must be a positive integer');
    }
    maxImageBytes = Math.min(VISUAL_CITATION_MAX_IMAGE_BYTES, requested);
  }
  const image = normalizeVisualCitationImage(record.image, { maxImageBytes });

  const title = normalizeDisplayText(record.title, 'visualCitation.title', VISUAL_CITATION_MAX_TITLE_CHARS);
  const caption = normalizeDisplayText(record.caption, 'visualCitation.caption', VISUAL_CITATION_MAX_CAPTION_CHARS);
  const source = normalizeVisualCitationSource(record.source);

  let alt = normalizeDisplayText(record.image && (record.image as Record<string, unknown>).alt, 'visualCitation.image.alt', VISUAL_CITATION_MAX_ALT_CHARS);
  if (alt === null) {
    alt = title ?? (caption ? caption.slice(0, VISUAL_CITATION_MAX_ALT_CHARS).trim() : null) ?? VISUAL_CITATION_FALLBACK_ALT;
  }
  if (record.opticalBlend === undefined) {
    // Default is optical blending on, matching the existing figure renderer.
  } else if (typeof record.opticalBlend !== 'boolean') {
    throw new TypeError('visualCitation.opticalBlend must be a boolean when present');
  }
  return {
    kind: VISUAL_CITATION_KIND,
    version: VISUAL_CITATION_VERSION,
    image: {
      mimeType: image.mimeType,
      dataUrl: image.dataUrl,
      byteLength: image.byteLength,
      alt,
    },
    caption: { title, text: caption ?? '' },
    source,
    opticalBlend: record.opticalBlend === undefined ? true : record.opticalBlend,
  };
}


export type VisualCitationErrorCode =
  | 'INVALID_REQUEST'
  | 'UNSAFE_URL'
  | 'DNS_FAILED'
  | 'FETCH_UNAVAILABLE'
  | 'FETCH_FAILED'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'TOO_MANY_REDIRECTS'
  | 'HTTP_STATUS'
  | 'CONTENT_TYPE'
  | 'IMAGE_TOO_LARGE'
  | 'RESPONSE_TOO_LARGE'
  | 'INVALID_IMAGE'
  | 'INVALID_PAYLOAD'
  | 'SEARCH_FAILED'
  | 'SEARCH_EMPTY'
  | 'CACHE_READ_FAILED'
  | 'CACHE_WRITE_FAILED';

/** Stable failure code for the daemon-side visual citation pipeline. */
export class VisualCitationError extends Error {
  readonly code: VisualCitationErrorCode;

  constructor(code: VisualCitationErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'VisualCitationError';
    this.code = code;
  }
}

function visualCitationCauseMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface VisualCitationHttpOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
  /** Tests/local daemon endpoints may explicitly opt into loopback/private hosts. */
  readonly allowPrivateNetwork?: boolean;
  readonly signal?: AbortSignal;
}

export interface VisualCitationSearchResult {
  readonly imageUrl: string;
  readonly pageUrl?: string;
  readonly title?: string;
  readonly caption?: string;
  readonly sourceLabel?: string;
  readonly mimeType?: string;
  readonly width?: number;
  readonly height?: number;
}

export interface VisualCitationSearchOptions extends VisualCitationHttpOptions {
  readonly endpoint?: string;
  readonly limit?: number;
}

export type VisualCitationSearchFn = (
  query: string,
  options: VisualCitationSearchOptions,
) => Promise<readonly VisualCitationSearchResult[]>;

export interface VisualCitationFetchOptions extends VisualCitationHttpOptions {
  readonly maxImageBytes?: number;
}

export interface VisualCitationRequest {
  readonly query?: string;
  readonly imageUrl?: string;
  readonly pageUrl?: string;
  readonly title?: string;
  readonly caption?: string;
  readonly alt?: string;
  readonly source?: VisualCitationSourceDraft | null;
  readonly opticalBlend?: boolean;
}

export interface VisualCitationCacheOptions {
  readonly directory?: string;
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
}

export interface VisualCitationResolveOptions extends VisualCitationFetchOptions {
  readonly search?: VisualCitationSearchFn;
  readonly searchEndpoint?: string;
  readonly searchLimit?: number;
  readonly cache?: VisualCitationCache | null;
  readonly cacheDirectory?: string;
  readonly cacheTtlMs?: number;
  readonly cacheMaxEntries?: number;
  readonly now?: () => number;
}

/** The cache stores only validated image bytes, never request-specific metadata. */
export interface VisualCitationCachedImage {
  readonly mimeType: VisualCitationMimeType;
  readonly dataUrl: string;
  readonly byteLength: number;
}

export interface FetchedVisualCitationImage {
  readonly bytes: Buffer;
  readonly mimeType: VisualCitationMimeType;
  readonly finalUrl: string;
}

function visualCitationIsBlockedIpv4(address: string): boolean {
  const octets = address.split('.').map((part) => Number(part));
  if (octets.length !== 4) return true;
  const a = octets[0];
  const b = octets[1];
  const c = octets[2];
  if (a === undefined || b === undefined || c === undefined) return true;
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function visualCitationIsBlockedAddress(address: string): boolean {
  const normalized = address.toLowerCase().split('%')[0] ?? '';
  const family = isIP(normalized);
  if (family === 4) return visualCitationIsBlockedIpv4(normalized);
  if (family !== 6) return true;
  if (normalized === '::' || normalized === '::1') return true;
  if (normalized.startsWith('::ffff:')) {
    const mapped = normalized.slice('::ffff:'.length);
    if (isIP(mapped) === 4) return visualCitationIsBlockedIpv4(mapped);
  }
  if (normalized.startsWith('2001:db8:')) return true;
  const firstGroup = normalized.split(':')[0];
  if (firstGroup === undefined) return true;
  const firstValue = Number.parseInt(firstGroup, 16);
  if (!Number.isFinite(firstValue)) return true;
  if ((firstValue & 0xfe00) === 0xfc00) return true;
  if ((firstValue & 0xffc0) === 0xfe80) return true;
  if ((firstValue & 0xff00) === 0xff00) return true;
  return false;
}

/**
 * Validate an http(s) image/search URL and, unless explicitly allowed, reject
 * loopback/private/link-local targets (including DNS answers that resolve there).
 */
export async function validateVisualCitationUrl(
  rawUrl: string,
  options: { readonly allowPrivateNetwork?: boolean } = {},
): Promise<URL> {
  if (typeof rawUrl !== 'string') {
    throw new VisualCitationError('INVALID_REQUEST', 'visualCitation URL must be a string');
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw new VisualCitationError('INVALID_REQUEST', 'visualCitation URL must be non-empty');
  }
  if (trimmed.length > VISUAL_CITATION_MAX_SOURCE_URL_CHARS) {
    throw new VisualCitationError('INVALID_REQUEST', 'visualCitation URL exceeds the character cap');
  }
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) {
    throw new VisualCitationError('UNSAFE_URL', 'visualCitation URL must not contain control characters');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new VisualCitationError('UNSAFE_URL', 'visualCitation URL must be an absolute http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new VisualCitationError('UNSAFE_URL', 'visualCitation URL must use only http:// or https://');
  }
  if (parsed.username || parsed.password) {
    throw new VisualCitationError('UNSAFE_URL', 'visualCitation URL must not include credentials');
  }
  if (options.allowPrivateNetwork === true) return parsed;

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (host.length === 0) throw new VisualCitationError('UNSAFE_URL', 'visualCitation URL has no hostname');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === 'localhost.localdomain') {
    throw new VisualCitationError('UNSAFE_URL', 'visualCitation URL points to a private host: ' + host);
  }
  const literalFamily = isIP(host);
  if (literalFamily !== 0) {
    if (visualCitationIsBlockedAddress(host)) {
      throw new VisualCitationError('UNSAFE_URL', 'visualCitation URL points to a private/reserved address: ' + host);
    }
    return parsed;
  }
  let addresses: readonly { readonly address: string }[];
  try {
    addresses = await dnsLookup(host, { all: true, verbatim: true });
  } catch (error) {
    throw new VisualCitationError('DNS_FAILED', 'visualCitation DNS lookup failed for ' + host + ': ' + visualCitationCauseMessage(error), error);
  }
  if (addresses.length === 0) {
    throw new VisualCitationError('DNS_FAILED', 'visualCitation DNS lookup returned no addresses for ' + host);
  }
  for (const entry of addresses) {
    if (visualCitationIsBlockedAddress(entry.address)) {
      throw new VisualCitationError('UNSAFE_URL', 'visualCitation host ' + host + ' resolves to a private address (' + entry.address + ')');
    }
  }
  return parsed;
}

function visualCitationClipSearchText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.normalize('NFC').trim();
  if (trimmed.length === 0) return undefined;
  return Array.from(trimmed).slice(0, max).join('');
}

function visualCitationHttpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > VISUAL_CITATION_MAX_SOURCE_URL_CHARS) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

function visualCitationNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseVisualCitationSearchPayload(
  payload: unknown,
  limit: number,
): VisualCitationSearchResult[] {
  if (!isRecord(payload)) {
    throw new VisualCitationError('SEARCH_FAILED', 'web image search response must be a JSON object');
  }
  if (payload.error !== undefined) {
    const detail = isRecord(payload.error)
      ? [payload.error.code, payload.error.info].filter((part): part is string => typeof part === 'string').join(': ')
      : String(payload.error);
    throw new VisualCitationError('SEARCH_FAILED', 'web image search API returned an error' + (detail ? ': ' + detail : ''));
  }
  const results: VisualCitationSearchResult[] = [];
  if (Array.isArray(payload.results)) {
    for (const item of payload.results) {
      if (!isRecord(item)) continue;
      const imageUrl = visualCitationHttpUrl(item.imageUrl);
      if (!imageUrl) continue;
      const mimeType = typeof item.mimeType === 'string' ? item.mimeType.trim().toLowerCase() : undefined;
      if (mimeType !== undefined && normalizeMimeType(mimeType) === null) continue;
      const pageUrl = visualCitationHttpUrl(item.pageUrl);
      const title = visualCitationClipSearchText(item.title, VISUAL_CITATION_MAX_TITLE_CHARS);
      const caption = visualCitationClipSearchText(item.caption, VISUAL_CITATION_MAX_CAPTION_CHARS);
      const sourceLabel = visualCitationClipSearchText(item.sourceLabel, VISUAL_CITATION_MAX_SOURCE_LABEL_CHARS);
      const width = visualCitationNumber(item.width);
      const height = visualCitationNumber(item.height);
      results.push({
        imageUrl,
        ...(pageUrl ? { pageUrl } : {}),
        ...(title ? { title } : {}),
        ...(caption ? { caption } : {}),
        ...(sourceLabel ? { sourceLabel } : {}),
        ...(mimeType !== undefined ? { mimeType } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
      });
      if (results.length >= limit) return results;
    }
    return results;
  }
  if (isRecord(payload.query) && payload.query.pages !== undefined) {
    const pages = payload.query.pages;
    const rawPages: unknown[] = Array.isArray(pages) ? pages : isRecord(pages) ? Object.values(pages) : [];
    const ranked: { readonly index: number; readonly result: VisualCitationSearchResult }[] = [];
    for (let order = 0; order < rawPages.length; order += 1) {
      const page = rawPages[order];
      if (!isRecord(page) || !Array.isArray(page.imageinfo)) continue;
      const info = page.imageinfo.find(isRecord);
      if (!info) continue;
      const imageUrl = visualCitationHttpUrl(info.thumburl) ?? visualCitationHttpUrl(info.url);
      if (!imageUrl) continue;
      const mimeType = typeof info.mime === 'string' ? info.mime.trim().toLowerCase() : undefined;
      if (mimeType !== undefined && normalizeMimeType(mimeType) === null) continue;
      const rawTitle = typeof page.title === 'string' ? page.title.replace(/^File:/i, '').replace(/_/g, ' ') : undefined;
      const title = visualCitationClipSearchText(rawTitle, VISUAL_CITATION_MAX_TITLE_CHARS);
      const pageUrl = visualCitationHttpUrl(info.descriptionurl) ?? visualCitationHttpUrl(info.descriptionshorturl);
      const width = visualCitationNumber(info.thumbwidth ?? info.width);
      const height = visualCitationNumber(info.thumbheight ?? info.height);
      ranked.push({
        index: typeof page.index === 'number' && Number.isFinite(page.index) ? page.index : order,
        result: {
          imageUrl,
          ...(pageUrl ? { pageUrl } : {}),
          ...(title ? { title } : {}),
          ...(mimeType !== undefined ? { mimeType } : {}),
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
        },
      });
    }
    ranked.sort((a, b) => a.index - b.index);
    return ranked.slice(0, limit).map((entry) => entry.result);
  }
  throw new VisualCitationError('SEARCH_FAILED', 'web image search response has no supported results/pages shape');
}

/**
 * Real web-image search. Defaults to the public Wikimedia Commons image search API
 * (bitmap files only), and supports any endpoint that returns Wikimedia's
 * query.pages shape or a small { results: [{ imageUrl, pageUrl, title, ... }] } JSON.
 */
export async function searchWebImages(
  query: string,
  options: VisualCitationSearchOptions = {},
): Promise<readonly VisualCitationSearchResult[]> {
  if (typeof query !== 'string') {
    throw new VisualCitationError('INVALID_REQUEST', 'visualCitation search query must be a string');
  }
  const trimmed = query.normalize('NFC').trim();
  if (trimmed.length === 0) {
    throw new VisualCitationError('INVALID_REQUEST', 'visualCitation search query must be non-empty');
  }
  if (trimmed.length > VISUAL_CITATION_MAX_SEARCH_QUERY_CHARS) {
    throw new VisualCitationError('INVALID_REQUEST', 'visualCitation search query exceeds the character cap');
  }
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) {
    throw new VisualCitationError('INVALID_REQUEST', 'visualCitation search query must not contain control characters');
  }
  const limit = options.limit ?? VISUAL_CITATION_DEFAULT_SEARCH_LIMIT;
  if (!Number.isInteger(limit) || limit <= 0 || limit > 30) {
    throw new VisualCitationError('INVALID_REQUEST', 'visualCitation search limit must be an integer from 1 to 30');
  }
  let url: URL;
  try {
    url = new URL(options.endpoint ?? VISUAL_CITATION_DEFAULT_SEARCH_ENDPOINT);
  } catch {
    throw new VisualCitationError('INVALID_REQUEST', 'visualCitation search endpoint must be an absolute URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new VisualCitationError('INVALID_REQUEST', 'visualCitation search endpoint must use http(s)');
  }
  url.searchParams.set('action', 'query');
  url.searchParams.set('format', 'json');
  url.searchParams.set('generator', 'search');
  url.searchParams.set('gsrsearch', 'filetype:bitmap ' + trimmed);
  url.searchParams.set('gsrnamespace', '6');
  url.searchParams.set('gsrlimit', String(limit));
  url.searchParams.set('prop', 'imageinfo');
  url.searchParams.set('iiprop', 'url|mime|size');
  url.searchParams.set('iiurlwidth', '1280');
  const resource = await fetchVisualCitationResource(url.href, {
    ...options,
    maxBytes: VISUAL_CITATION_MAX_SEARCH_RESPONSE_BYTES,
    accept: 'application/json',
  });
  const contentType = (resource.contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (contentType !== 'application/json' && !contentType.endsWith('+json')) {
    throw new VisualCitationError('SEARCH_FAILED', 'web image search returned non-JSON Content-Type: ' + (resource.contentType ?? '<missing>'));
  }
  let payload: unknown;
  try {
    payload = JSON.parse(resource.bytes.toString('utf8'));
  } catch (error) {
    throw new VisualCitationError('SEARCH_FAILED', 'web image search response is not valid JSON', error);
  }
  return parseVisualCitationSearchPayload(payload, limit).slice(0, limit);
}


interface VisualCitationResource {
  readonly finalUrl: URL;
  readonly contentType: string | null;
  readonly bytes: Buffer;
}

interface VisualCitationDeadline {
  readonly signal: AbortSignal;
  isTimeout(): boolean;
  dispose(): void;
}

function createVisualCitationDeadline(timeoutMs: number, outer?: AbortSignal): VisualCitationDeadline {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new VisualCitationError('INVALID_REQUEST', 'visualCitation timeoutMs must be a positive number');
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer: unknown = setTimeout(() => {
    timedOut = true;
    controller.abort(new VisualCitationError('TIMEOUT', 'visual citation request timed out after ' + timeoutMs + 'ms'));
  }, timeoutMs);
  (timer as { readonly unref?: () => void }).unref?.();
  const onAbort = () => controller.abort(outer?.reason);
  if (outer) {
    if (outer.aborted) onAbort();
    else outer.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    isTimeout: () => timedOut,
    dispose: () => {
      clearTimeout(timer as ReturnType<typeof setTimeout>);
      if (outer) outer.removeEventListener('abort', onAbort);
    },
  };
}

function visualCitationFetchFailure(
  error: unknown,
  url: URL,
  deadline: VisualCitationDeadline,
  outer?: AbortSignal,
): VisualCitationError {
  if (error instanceof VisualCitationError) return error;
  if (deadline.isTimeout()) {
    return new VisualCitationError('TIMEOUT', 'visual citation request timed out for ' + url.href, error);
  }
  if (outer?.aborted) {
    return new VisualCitationError('ABORTED', 'visual citation request was aborted for ' + url.href, error);
  }
  return new VisualCitationError('FETCH_FAILED', 'visual citation fetch failed for ' + url.href + ': ' + visualCitationCauseMessage(error), error);
}

async function readVisualCitationResponseBody(
  response: Response,
  maxBytes: number,
  url: string,
): Promise<Buffer> {
  const body = response.body;
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      const value = next.value;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new VisualCitationError('RESPONSE_TOO_LARGE', 'visual citation response exceeds ' + maxBytes + '-byte cap while reading ' + url);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total);
}

async function fetchVisualCitationResource(
  rawUrl: string,
  options: VisualCitationHttpOptions & { readonly maxBytes: number; readonly accept: string },
): Promise<VisualCitationResource> {
  if (!Number.isInteger(options.maxBytes) || options.maxBytes <= 0) {
    throw new VisualCitationError('INVALID_REQUEST', 'visualCitation maxBytes must be a positive integer');
  }
  const timeoutMs = options.timeoutMs ?? VISUAL_CITATION_DEFAULT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? VISUAL_CITATION_DEFAULT_MAX_REDIRECTS;
  if (!Number.isInteger(maxRedirects) || maxRedirects < 0) {
    throw new VisualCitationError('INVALID_REQUEST', 'visualCitation maxRedirects must be a nonnegative integer');
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new VisualCitationError('FETCH_UNAVAILABLE', 'visualCitation requires a fetch implementation');
  }
  const deadline = createVisualCitationDeadline(timeoutMs, options.signal);
  let currentRaw = rawUrl;
  try {
    for (let redirects = 0; ; redirects += 1) {
      const current = await validateVisualCitationUrl(currentRaw, options);
      let response: Response;
      try {
        response = await fetchImpl(current.href, {
          method: 'GET',
          redirect: 'manual',
          signal: deadline.signal,
          headers: {
            accept: options.accept,
            'user-agent': VISUAL_CITATION_USER_AGENT,
          },
        });
      } catch (error) {
        throw visualCitationFetchFailure(error, current, deadline, options.signal);
      }
      if (response.status === 301 || response.status === 302 || response.status === 303
        || response.status === 307 || response.status === 308) {
        const redirectBody = response.body;
        if (redirectBody) { try { await redirectBody.cancel(); } catch {} }
        if (redirects >= maxRedirects) {
          throw new VisualCitationError('TOO_MANY_REDIRECTS', 'visual citation fetch exceeded ' + maxRedirects + ' redirects: ' + current.href);
        }
        const location = response.headers.get('location');
        if (!location) {
          throw new VisualCitationError('FETCH_FAILED', 'visual citation redirect from ' + current.href + ' has no Location header');
        }
        let next: URL;
        try { next = new URL(location, current); } catch (error) {
          throw new VisualCitationError('FETCH_FAILED', 'visual citation redirect has an invalid Location from ' + current.href, error);
        }
        currentRaw = next.href;
        continue;
      }
      if (response.status !== 200) {
        const errorBody = response.body;
        if (errorBody) { try { await errorBody.cancel(); } catch {} }
        throw new VisualCitationError('HTTP_STATUS', 'visual citation fetch returned HTTP ' + response.status + ' for ' + current.href);
      }
      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader !== null) {
        const trimmedLength = contentLengthHeader.trim();
        if (/^\d+$/.test(trimmedLength) && Number(trimmedLength) > options.maxBytes) {
          const oversizedBody = response.body;
          if (oversizedBody) { try { await oversizedBody.cancel(); } catch {} }
          throw new VisualCitationError('RESPONSE_TOO_LARGE', 'visual citation response Content-Length ' + trimmedLength + ' exceeds ' + options.maxBytes + '-byte cap for ' + current.href);
        }
      }
      let bytes: Buffer;
      try {
        bytes = await readVisualCitationResponseBody(response, options.maxBytes, current.href);
      } catch (error) {
        throw visualCitationFetchFailure(error, current, deadline, options.signal);
      }
      return { finalUrl: current, contentType: response.headers.get('content-type'), bytes };
    }
  } finally {
    deadline.dispose();
  }
}

function visualCitationMaxImageBytes(value: number | undefined): number {
  if (value === undefined) return VISUAL_CITATION_MAX_IMAGE_BYTES;
  if (!Number.isInteger(value) || value <= 0) {
    throw new VisualCitationError('INVALID_REQUEST', 'visualCitation maxImageBytes must be a positive integer');
  }
  return Math.min(VISUAL_CITATION_MAX_IMAGE_BYTES, value);
}

/**
 * Fetch a real raster image over HTTP(S) with redirect following, a bounded
 * timeout/byte budget, private-network blocking, Content-Type allow-listing and
 * magic-byte verification. Never returns a placeholder image.
 */
export async function fetchVisualCitationImage(
  imageUrl: string,
  options: VisualCitationFetchOptions = {},
): Promise<FetchedVisualCitationImage> {
  const maxImageBytes = visualCitationMaxImageBytes(options.maxImageBytes);
  const resource = await fetchVisualCitationResource(imageUrl, {
    ...options,
    maxBytes: maxImageBytes,
    accept: VISUAL_CITATION_ALLOWED_MIME_TYPES.join(', '),
  });
  if (resource.bytes.length === 0) {
    throw new VisualCitationError('INVALID_IMAGE', 'visual citation image is empty: ' + resource.finalUrl.href);
  }
  if (resource.bytes.length > maxImageBytes) {
    throw new VisualCitationError('IMAGE_TOO_LARGE', 'visual citation image exceeds ' + maxImageBytes + '-byte cap: ' + resource.finalUrl.href);
  }
  const contentType = resource.contentType;
  if (contentType === null || contentType.trim().length === 0) {
    throw new VisualCitationError('CONTENT_TYPE', 'visual citation image response has no Content-Type: ' + resource.finalUrl.href);
  }
  const essence = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  const mimeType = normalizeMimeType(essence);
  if (mimeType === null) {
    throw new VisualCitationError('CONTENT_TYPE', 'visual citation image has unsupported Content-Type ' + contentType + ': ' + resource.finalUrl.href);
  }
  try {
    assertImageSignature(mimeType, resource.bytes);
  } catch (error) {
    throw new VisualCitationError('INVALID_IMAGE', 'visual citation image bytes do not match Content-Type ' + mimeType + ': ' + resource.finalUrl.href, error);
  }
  return { bytes: resource.bytes, mimeType, finalUrl: resource.finalUrl.href };
}

/** Resolve the citation cache root for a given home directory. New installs
 * always use ~/.newtype; an existing legacy ~/.inframe cache is still read until
 * the user migrates it and a new directory exists. */
export function visualCitationCacheDirectoryForHome(
  home: string,
  pathExists: (path: string) => boolean = existsSync,
): string {
  const next = join(home, '.newtype', 'visual-citation-cache');
  const legacy = join(home, '.inframe', 'visual-citation-cache');
  return !pathExists(next) && pathExists(legacy) ? legacy : next;
}

export function defaultVisualCitationCacheDirectory(): string {
  const configured = process.env[VISUAL_CITATION_CACHE_DIR_ENV]?.trim();
  if (configured) return configured;
  return visualCitationCacheDirectoryForHome(homedir());
}

export function visualCitationCachePath(directory: string, url: string): string {
  const hash = createHash('sha256').update(url, 'utf8').digest('hex');
  return join(directory, hash + '.json');
}

function normalizeVisualCitationCachedImage(value: unknown): VisualCitationCachedImage | null {
  try {
    const normalized = normalizeVisualCitationPayload({ image: value });
    return {
      mimeType: normalized.image.mimeType,
      dataUrl: normalized.image.dataUrl,
      byteLength: normalized.image.byteLength,
    };
  } catch {
    return null;
  }
}

/** Safe local disk cache keyed by SHA-256(URL); writes are atomic and bounded. */
export class VisualCitationCache {
  readonly directory: string;
  readonly ttlMs: number;
  readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: VisualCitationCacheOptions = {}) {
    this.directory = options.directory ?? defaultVisualCitationCacheDirectory();
    this.ttlMs = options.ttlMs ?? VISUAL_CITATION_DEFAULT_CACHE_TTL_MS;
    this.maxEntries = options.maxEntries ?? VISUAL_CITATION_DEFAULT_CACHE_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
    if (typeof this.directory !== 'string' || this.directory.trim().length === 0) {
      throw new VisualCitationError('INVALID_REQUEST', 'visual citation cache directory must be non-empty');
    }
    if (!Number.isFinite(this.ttlMs) || this.ttlMs <= 0) {
      throw new VisualCitationError('INVALID_REQUEST', 'visual citation cache ttlMs must be positive');
    }
    if (!Number.isInteger(this.maxEntries) || this.maxEntries <= 0) {
      throw new VisualCitationError('INVALID_REQUEST', 'visual citation cache maxEntries must be a positive integer');
    }
  }

  private filePath(url: string): string {
    return visualCitationCachePath(this.directory, url);
  }

  async get(url: string): Promise<VisualCitationCachedImage | null> {
    if (typeof url !== 'string' || url.length === 0) {
      throw new VisualCitationError('INVALID_REQUEST', 'visual citation cache URL must be non-empty');
    }
    const path = this.filePath(url);
    let stat;
    try {
      stat = await fs.stat(path);
    } catch (error) {
      if ((error as { readonly code?: string }).code === 'ENOENT') return null;
      throw new VisualCitationError('CACHE_READ_FAILED', 'visual citation cache stat failed for ' + path + ': ' + visualCitationCauseMessage(error), error);
    }
    if (!stat.isFile()) return null;
    if (stat.size > VISUAL_CITATION_MAX_DATA_URL_CHARS + 64 * 1024) {
      await this.delete(url).catch(() => {});
      return null;
    }
    let raw: string;
    try {
      raw = await fs.readFile(path, 'utf8');
    } catch (error) {
      throw new VisualCitationError('CACHE_READ_FAILED', 'visual citation cache read failed for ' + path + ': ' + visualCitationCauseMessage(error), error);
    }
    let record: unknown;
    try { record = JSON.parse(raw); } catch {
      await this.delete(url).catch(() => {});
      return null;
    }
    if (!isRecord(record) || record.url !== url || typeof record.fetchedAt !== 'number'
      || !Number.isFinite(record.fetchedAt) || record.fetchedAt <= 0) {
      await this.delete(url).catch(() => {});
      return null;
    }
    if (this.now() - record.fetchedAt > this.ttlMs) {
      await this.delete(url).catch(() => {});
      return null;
    }
    const image = normalizeVisualCitationCachedImage(record.image);
    if (!image) {
      await this.delete(url).catch(() => {});
      return null;
    }
    return image;
  }

  async set(url: string, image: VisualCitationCachedImage): Promise<void> {
    if (typeof url !== 'string' || url.length === 0) {
      throw new VisualCitationError('INVALID_REQUEST', 'visual citation cache URL must be non-empty');
    }
    let normalized: VisualCitationCachedImage;
    try {
      const checked = normalizeVisualCitationPayload({ image });
      normalized = {
        mimeType: checked.image.mimeType,
        dataUrl: checked.image.dataUrl,
        byteLength: checked.image.byteLength,
      };
    } catch (error) {
      throw new VisualCitationError('INVALID_PAYLOAD', 'visual citation cache refused invalid image data: ' + visualCitationCauseMessage(error), error);
    }
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const destination = this.filePath(url);
    const temp = destination + '.tmp-' + process.pid + '-' + randomBytes(6).toString('hex');
    const record = { url, fetchedAt: this.now(), image: normalized };
    try {
      await fs.writeFile(temp, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
      await fs.rename(temp, destination);
    } catch (error) {
      await fs.unlink(temp).catch(() => {});
      throw new VisualCitationError('CACHE_WRITE_FAILED', 'visual citation cache write failed for ' + destination + ': ' + visualCitationCauseMessage(error), error);
    }
    try { await this.prune(); } catch { /* pruning must not discard a freshly written entry */ }
  }

  async delete(url: string): Promise<void> {
    if (typeof url !== 'string' || url.length === 0) return;
    await fs.unlink(this.filePath(url)).catch(() => {});
  }

  async prune(): Promise<void> {
    const entries = await fs.readdir(this.directory, { withFileTypes: true });
    const files: { readonly path: string; readonly mtimeMs: number }[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const path = join(this.directory, entry.name);
      try {
        const stat = await fs.stat(path);
        files.push({ path, mtimeMs: stat.mtimeMs });
      } catch { /* a concurrently removed entry is fine */ }
    }
    if (files.length <= this.maxEntries) return;
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of files.slice(0, files.length - this.maxEntries)) {
      await fs.unlink(entry.path).catch(() => {});
    }
  }
}

function resolveVisualCitationCache(options: VisualCitationResolveOptions): VisualCitationCache | null {
  if (options.cache !== undefined) return options.cache;
  return new VisualCitationCache({
    directory: options.cacheDirectory ?? defaultVisualCitationCacheDirectory(),
    ttlMs: options.cacheTtlMs ?? VISUAL_CITATION_DEFAULT_CACHE_TTL_MS,
    maxEntries: options.cacheMaxEntries ?? VISUAL_CITATION_DEFAULT_CACHE_MAX_ENTRIES,
    now: options.now,
  });
}

/**
 * End-to-end daemon-side resolution: search (unless an image URL is supplied),
 * safely fetch + validate a raster image, use the bounded disk cache, and return
 * a canonical VisualCitationPayload ready for the L1 overlay bridge. Any search,
 * network, content-type, size or signature failure throws VisualCitationError.
 */
export async function resolveVisualCitation(
  request: VisualCitationRequest | string,
  options: VisualCitationResolveOptions = {},
): Promise<VisualCitationPayload> {
  const record: Record<string, unknown> = typeof request === 'string'
    ? { query: request }
    : isRecord(request) ? request : (() => { throw new VisualCitationError('INVALID_REQUEST', 'visualCitation request must be an object or query string'); })();
  const query = record.query;
  const rawImageUrl = record.imageUrl;
  if (query !== undefined && typeof query !== 'string') {
    throw new VisualCitationError('INVALID_REQUEST', 'visualCitation.query must be a string');
  }
  if (rawImageUrl !== undefined && typeof rawImageUrl !== 'string') {
    throw new VisualCitationError('INVALID_REQUEST', 'visualCitation.imageUrl must be a string');
  }
  if ((query === undefined || query.trim().length === 0) && (rawImageUrl === undefined || rawImageUrl.trim().length === 0)) {
    throw new VisualCitationError('INVALID_REQUEST', 'visualCitation requires a non-empty query or imageUrl');
  }
  if (typeof query === 'string') {
    if (query.length > VISUAL_CITATION_MAX_SEARCH_QUERY_CHARS) {
      throw new VisualCitationError('INVALID_REQUEST', 'visualCitation.query exceeds the character cap');
    }
    if (/[\u0000-\u001F\u007F]/.test(query)) {
      throw new VisualCitationError('INVALID_REQUEST', 'visualCitation.query must not contain control characters');
    }
  }

  let selected: VisualCitationSearchResult | undefined;
  if (typeof rawImageUrl === 'string' && rawImageUrl.trim().length > 0) {
    selected = {
      imageUrl: rawImageUrl.trim(),
      ...(typeof record.pageUrl === 'string' && record.pageUrl.trim().length > 0 ? { pageUrl: record.pageUrl.trim() } : {}),
    };
  } else {
    const searchFn = options.search ?? searchWebImages;
    const searchOptions: VisualCitationSearchOptions = {
      endpoint: options.searchEndpoint,
      limit: options.searchLimit,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      maxRedirects: options.maxRedirects,
      allowPrivateNetwork: options.allowPrivateNetwork,
      signal: options.signal,
    };
    let results: readonly VisualCitationSearchResult[];
    try {
      results = await searchFn(query as string, searchOptions);
    } catch (error) {
      if (error instanceof VisualCitationError) throw error;
      throw new VisualCitationError('SEARCH_FAILED', 'web image search failed for query ' + JSON.stringify(query) + ': ' + visualCitationCauseMessage(error), error);
    }
    if (!Array.isArray(results)) {
      throw new VisualCitationError('SEARCH_FAILED', 'web image search did not return an array');
    }
    for (const candidate of results) {
      const candidateImage = (candidate as unknown as Record<string, unknown> | null)?.imageUrl;
      if (typeof candidateImage !== 'string' || candidateImage.trim().length === 0) continue;
      selected = { ...candidate, imageUrl: candidateImage.trim() };
      break;
    }
    if (!selected) {
      throw new VisualCitationError('SEARCH_EMPTY', 'web image search returned no usable image for query ' + JSON.stringify(query));
    }
  }

  const imageUrl = await validateVisualCitationUrl(selected.imageUrl, options);
  const maxImageBytes = visualCitationMaxImageBytes(options.maxImageBytes);
  const cache = resolveVisualCitationCache(options);
  const cached = cache ? await cache.get(imageUrl.href) : null;
  let image: VisualCitationCachedImage;
  if (cached && cached.byteLength <= maxImageBytes) {
    image = cached;
  } else {
    const fetched = await fetchVisualCitationImage(imageUrl.href, { ...options, maxImageBytes });
    image = {
      mimeType: fetched.mimeType,
      dataUrl: 'data:' + fetched.mimeType + ';base64,' + fetched.bytes.toString(VISUAL_CITATION_BASE64_ENCODING),
      byteLength: fetched.bytes.length,
    };
    if (cache) await cache.set(imageUrl.href, image);
  }

  const sourceLabel = visualCitationClipSearchText(selected.sourceLabel ?? selected.title, VISUAL_CITATION_MAX_SOURCE_LABEL_CHARS);
  const defaultSource: VisualCitationSourceDraft | undefined = selected.pageUrl || selected.imageUrl
    ? { ...(sourceLabel ? { label: sourceLabel } : {}), url: selected.pageUrl ?? selected.imageUrl }
    : undefined;
  const title = record.title !== undefined ? record.title : visualCitationClipSearchText(selected.title, VISUAL_CITATION_MAX_TITLE_CHARS);
  const caption = record.caption !== undefined ? record.caption : visualCitationClipSearchText(selected.caption, VISUAL_CITATION_MAX_CAPTION_CHARS);
  const alt = record.alt !== undefined ? record.alt : visualCitationClipSearchText(selected.title, VISUAL_CITATION_MAX_ALT_CHARS);
  const source = record.source !== undefined ? record.source : defaultSource;
  const draft: Record<string, unknown> = {
    image: {
      dataUrl: image.dataUrl,
      mimeType: image.mimeType,
      ...(alt !== undefined ? { alt } : {}),
    },
    ...(title !== undefined ? { title } : {}),
    ...(caption !== undefined ? { caption } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(record.opticalBlend !== undefined ? { opticalBlend: record.opticalBlend } : {}),
  };
  try {
    return normalizeVisualCitationPayload(draft, { maxImageBytes });
  } catch (error) {
    throw new VisualCitationError('INVALID_PAYLOAD', 'resolved visualCitation payload was rejected: ' + visualCitationCauseMessage(error), error);
  }
}

/**
 * Attach a normalized visual citation to an upsert paint op. A minimal figure
 * carrier is required because the native L1 bridge already forwards figure
 * payloads to the host page (which detects visualCitation first). The host then
 * renders the caption/source image without any network access.
 */
export function withVisualCitationPayload(op: PaintUpsertOp, payload: VisualCitationPayload): PaintUpsertOp {
  if (op.op !== 'upsert') {
    throw new VisualCitationError('INVALID_REQUEST', 'visualCitation can only be attached to an upsert paint op');
  }
  if (op.figure !== undefined) {
    throw new VisualCitationError('INVALID_REQUEST', 'visualCitation cannot be attached to an upsert that already has a figure payload');
  }
  let normalized: VisualCitationPayload;
  try {
    if (!isRecord(payload) || !isRecord(payload.caption)) {
      throw new TypeError('visualCitation payload has no valid caption/image shape');
    }
    normalized = normalizeVisualCitationPayload({
      image: payload.image,
      title: payload.caption.title,
      caption: payload.caption.text,
      source: payload.source,
      opticalBlend: payload.opticalBlend,
    });
  } catch (error) {
    throw new VisualCitationError('INVALID_PAYLOAD', 'visualCitation payload was rejected: ' + visualCitationCauseMessage(error), error);
  }
  const caption = normalized.caption.text || normalized.caption.title || '';
  return {
    ...op,
    figure: {
      format: 'visual_citation',
      content: '',
      ...(caption ? { caption } : {}),
      opticalBlend: normalized.opticalBlend,
    },
    visualCitation: normalized,
  };
}

/** Resolve a request and produce the daemon overlay paint op in one production step. */
export async function resolveVisualCitationPaintOp(
  op: PaintOp,
  request: VisualCitationRequest | string,
  options: VisualCitationResolveOptions = {},
): Promise<PaintUpsertOp> {
  if (op.op !== 'upsert') {
    throw new VisualCitationError('INVALID_REQUEST', 'visualCitation can only be attached to an upsert paint op');
  }
  const payload = await resolveVisualCitation(request, options);
  return withVisualCitationPayload(op, payload);
}

// Round91: pure L1 citation_focus interaction validation/normalization contract.
export * from './citation-focus-contract.js';
