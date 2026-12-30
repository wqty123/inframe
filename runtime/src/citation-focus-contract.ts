/**
 * Pure L1 host `citation_focus` interaction contract (#73/#237/#247).
 *
 * The host page emits one structured interaction when a citation anchor is
 * activated (`action/event: 'citation_focus'` with documentId/page/bbox at the
 * top level and mirrored under `data`). This module is the runtime-side gate:
 * it validates and normalizes that untrusted envelope, or returns null
 * fail-closed. It is pure and synchronous — no fetch, DOM, focus, timers,
 * mutation of inputs, or global state.
 */

export const CITATION_FOCUS_EVENT = 'citation_focus' as const;
/** Mirrors the L1 host visualCitationDocumentId cap (200 trimmed characters). */
export const CITATION_FOCUS_MAX_DOCUMENT_ID_CHARS = 200;

const MAX_NESTED_JSON_CHARS = 64 * 1024;
const CONTROL_CHARACTER = /[\u0000-\u001F\u007F-\u009F]/;

/** Normalized finite bounding box in page coordinates. */
export interface CitationFocusBBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Validated citation locator fields. */
export interface CitationFocusTarget {
  readonly documentId: string;
  readonly page: number;
  readonly bbox: CitationFocusBBox;
}

/** Canonical citation_focus interaction after envelope normalization. */
export interface CitationFocusEvent extends CitationFocusTarget {
  readonly event: typeof CITATION_FOCUS_EVENT;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function normalizeCitationDocumentId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > CITATION_FOCUS_MAX_DOCUMENT_ID_CHARS) return null;
  if (CONTROL_CHARACTER.test(trimmed)) return null;
  return trimmed;
}

function normalizeCitationFocusPage(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function bboxParts(
  x: unknown,
  y: unknown,
  width: unknown,
  height: unknown,
): CitationFocusBBox | null {
  if (
    typeof x !== 'number' || !Number.isFinite(x)
    || typeof y !== 'number' || !Number.isFinite(y)
    || typeof width !== 'number' || !Number.isFinite(width)
    || typeof height !== 'number' || !Number.isFinite(height)
  ) {
    return null;
  }
  if (width <= 0 || height <= 0) return null;
  return {
    x: normalizeZero(x),
    y: normalizeZero(y),
    width: normalizeZero(width),
    height: normalizeZero(height),
  };
}

/**
 * Read one bbox axis with the documentId/document_id ambiguity rule: the primary
 * key wins when only it is present, the alias is accepted when it is the only key,
 * and BOTH being present must agree exactly. A malformed value (including an
 * explicit undefined/null/NaN alias next to a valid primary) fails closed to null.
 */
function readBBoxAxis(record: Record<string, unknown>, primary: string, alias: string): unknown {
  const hasPrimary = hasOwn(record, primary);
  const hasAlias = hasOwn(record, alias);
  if (!hasPrimary && !hasAlias) return undefined;
  if (!hasPrimary) return own(record, alias);
  const primaryValue = own(record, primary);
  if (!hasAlias) return primaryValue;
  const aliasValue = own(record, alias);
  return aliasValue === primaryValue ? primaryValue : null;
}

/**
 * Validates one bbox in any of the accepted L1 host shapes:
 * `{x,y,width,height}`, `{left,top,width,height}`, `{x,y,w,h}` (host alias),
 * or `[x,y,w,h]`. Width/height must be finite and strictly positive; x/y must
 * be finite (negative page offsets are allowed). Malformed/NaN/infinite input
 * returns null and never throws.
 */
export function normalizeCitationFocusBBox(input: unknown): CitationFocusBBox | null {
  try {
    if (Array.isArray(input)) {
      if (input.length !== 4) return null;
      return bboxParts(input[0], input[1], input[2], input[3]);
    }
    if (!isRecord(input)) return null;
    const x = readBBoxAxis(input, 'x', 'left');
    const y = readBBoxAxis(input, 'y', 'top');
    const width = readBBoxAxis(input, 'width', 'w');
    const height = readBBoxAxis(input, 'height', 'h');
    return bboxParts(x, y, width, height);
  } catch {
    return null;
  }
}

function hasLocatorFields(record: Record<string, unknown>): boolean {
  return ['documentId', 'document_id', 'page', 'bbox'].some((key) => hasOwn(record, key));
}

function normalizeCitationFocusTarget(record: Record<string, unknown>): CitationFocusTarget | null {
  const hasCamel = hasOwn(record, 'documentId');
  const hasSnake = hasOwn(record, 'document_id');
  if (!hasCamel && !hasSnake) return null;
  const documentId = normalizeCitationDocumentId(
    hasCamel ? own(record, 'documentId') : own(record, 'document_id'),
  );
  if (documentId === null) return null;
  if (hasCamel && hasSnake) {
    const alternate = normalizeCitationDocumentId(own(record, 'document_id'));
    if (alternate === null || alternate !== documentId) return null;
  }
  const page = normalizeCitationFocusPage(own(record, 'page'));
  if (page === null) return null;
  const bbox = normalizeCitationFocusBBox(own(record, 'bbox'));
  if (bbox === null) return null;
  return { documentId, page, bbox };
}

function sameTarget(a: CitationFocusTarget, b: CitationFocusTarget): boolean {
  return a.documentId === b.documentId
    && a.page === b.page
    && a.bbox.x === b.bbox.x
    && a.bbox.y === b.bbox.y
    && a.bbox.width === b.bbox.width
    && a.bbox.height === b.bbox.height;
}

function pushContainer(
  containers: Record<string, unknown>[],
  value: unknown,
  allowJsonString: boolean,
): boolean {
  if (value === undefined || value === null) return true;
  if (isRecord(value)) {
    containers.push(value);
    return true;
  }
  if (!allowJsonString || typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_NESTED_JSON_CHARS) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isRecord(parsed)) return false;
    containers.push(parsed);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates and normalizes a L1 host `citation_focus` interaction.
 *
 * Accepted carriers: top-level locator fields (`documentId`/`document_id`,
 * `page`, `bbox`), the host's mirrored `data` object (object or bounded JSON
 * string), optional `anchor` / `citationAnchor` nested locator objects. An
 * envelope must carry an `action` and/or `event` marker equal to
 * `citation_focus`. If multiple carriers are present every carrier must be
 * valid and resolve to the same target; any malformed or conflicting carrier
 * fails closed to null. The result is a fresh deterministic event object; the
 * input is never mutated, and no DOM/focus/fetch/timer work is performed.
 */
export function normalizeCitationFocusEvent(input: unknown): CitationFocusEvent | null {
  try {
    if (!isRecord(input)) return null;
    const containers: Record<string, unknown>[] = [];
    if (!pushContainer(containers, own(input, 'data'), true)) return null;
    if (!pushContainer(containers, own(input, 'anchor'), false)) return null;
    if (!pushContainer(containers, own(input, 'citationAnchor'), false)) return null;
    containers.push(input);

    let sawMarker = false;
    for (const container of containers) {
      if (hasOwn(container, 'action')) {
        if (own(container, 'action') !== CITATION_FOCUS_EVENT) return null;
        sawMarker = true;
      }
      if (hasOwn(container, 'event')) {
        if (own(container, 'event') !== CITATION_FOCUS_EVENT) return null;
        sawMarker = true;
      }
    }
    if (!sawMarker) return null;

    let target: CitationFocusTarget | null = null;
    for (const container of containers) {
      if (!hasLocatorFields(container)) continue;
      const parsed = normalizeCitationFocusTarget(container);
      if (parsed === null) return null;
      if (target !== null && !sameTarget(target, parsed)) return null;
      target = parsed;
    }
    if (target === null) return null;
    return {
      event: CITATION_FOCUS_EVENT,
      documentId: target.documentId,
      page: target.page,
      bbox: {
        x: target.bbox.x,
        y: target.bbox.y,
        width: target.bbox.width,
        height: target.bbox.height,
      },
    };
  } catch {
    return null;
  }
}
