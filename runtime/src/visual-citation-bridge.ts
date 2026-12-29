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
 */

import { Buffer } from 'node:buffer';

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

// Round91: pure L1 citation_focus interaction validation/normalization contract.
export * from './citation-focus-contract.js';
