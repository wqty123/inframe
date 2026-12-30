/**
 * Pure TS wire contract for native PR #265 ambient typing control-plane RPCs (issue #237).
 *
 * The Rust daemon exposes three control methods over its existing NDJSON pipe:
 *   layer1.ambientTyping.status      -> AmbientTypingStatus
 *   layer1.ambientTyping.setEnabled  -> AmbientTypingStatus (params { enabled })
 *   layer1.ambientTyping.setFocus    -> AmbientTypingStatus (params { kind, focusKey?, imeComposing? })
 *
 * These helpers validate and normalize those wire values in strict fail-closed style:
 * malformed shapes, wrong types, unknown focus kinds, negative/unsafe focus keys,
 * control characters or out-of-range buffered counts return null, never throw, never
 * touch the DOM/focus, never fetch, never schedule timers and never call anything.
 */

export const METHOD_AMBIENT_TYPING_STATUS = 'layer1.ambientTyping.status' as const;
export const METHOD_AMBIENT_TYPING_SET_ENABLED = 'layer1.ambientTyping.setEnabled' as const;
export const METHOD_AMBIENT_TYPING_SET_FOCUS = 'layer1.ambientTyping.setFocus' as const;

/** Rust PR #265 method names, mirroring protocol.rs constants. */
export const AMBIENT_TYPING_IPC_METHODS = Object.freeze({
  status: METHOD_AMBIENT_TYPING_STATUS,
  setEnabled: METHOD_AMBIENT_TYPING_SET_ENABLED,
  setFocus: METHOD_AMBIENT_TYPING_SET_FOCUS,
} as const);

export const AMBIENT_TYPING_FOCUS_KINDS = [
  'blank_desktop',
  'editable',
  'secure_input',
  'window',
  'unknown',
] as const;

export type AmbientTypingFocusKind = (typeof AMBIENT_TYPING_FOCUS_KINDS)[number];

/** Rust `AmbientTypingStatus` wire shape (serde camelCase). `focusKey` is omitted
 * when there is no focus key; `focusKind` is null before any focus summary. */
export interface AmbientTypingStatus {
  readonly enabled: boolean;
  readonly armed: boolean;
  readonly focusKind: AmbientTypingFocusKind | null;
  readonly focusKey?: number;
  readonly imeComposing: boolean;
  readonly capturing: boolean;
  readonly bufferedChars: number;
}

export interface AmbientTypingSetEnabledParams {
  readonly enabled: boolean;
}

export interface AmbientTypingSetFocusParams {
  readonly kind: AmbientTypingFocusKind;
  readonly focusKey?: number;
  readonly imeComposing: boolean;
}

const BUFFERED_CHARS_MAX = 0xffff_ffff;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function own(record: Record<string, unknown>, key: string): unknown {
  return hasOwn(record, key) ? record[key] : undefined;
}

/** Strict enum check (the only string accepted anywhere in this contract). */
export function isAmbientTypingFocusKind(value: unknown): value is AmbientTypingFocusKind {
  return typeof value === 'string'
    && value.length > 0
    && !CONTROL_CHARACTER.test(value)
    && (AMBIENT_TYPING_FOCUS_KINDS as readonly string[]).includes(value);
}

function isValidFocusKey(value: unknown): value is number {
  // Valid range: integer 0..=Number.MAX_SAFE_INTEGER inclusive.
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= 0;
}

function isValidBufferedChars(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= 0
    && value <= BUFFERED_CHARS_MAX;
}

const REQUIRED_BOOLEAN_FIELDS = ['enabled', 'armed', 'imeComposing', 'capturing'] as const;

/**
 * Validate one Rust `layer1.ambientTyping.status` / setter result. Returns a fresh
 * normalized object (known fields only, deterministic field order) or null for any
 * malformed value. `focusKind` accepts exactly the five enum tags or null.
 * `focusKey` is optional; when present it must be an integer in
 * 0..=Number.MAX_SAFE_INTEGER. Values are read via own() exactly once.
 * Unknown extra fields are ignored like serde. Hostile getters fail closed (null).
 */
export function normalizeAmbientTypingStatus(input: unknown): AmbientTypingStatus | null {
  try {
    if (!isRecord(input)) return null;
    const checked: Record<string, unknown> = {};
    for (const field of REQUIRED_BOOLEAN_FIELDS) {
      const value = own(input, field);
      if (typeof value !== 'boolean') return null;
      checked[field] = value;
    }
    const focusKindValue = own(input, 'focusKind');
    if (focusKindValue !== null && !isAmbientTypingFocusKind(focusKindValue)) return null;
    const bufferedChars = own(input, 'bufferedChars');
    if (!isValidBufferedChars(bufferedChars)) return null;

    let focusKey: number | undefined;
    const focusKeyValue = own(input, 'focusKey');
    if (focusKeyValue !== undefined) {
      if (!isValidFocusKey(focusKeyValue)) return null;
      focusKey = focusKeyValue;
    }

    return {
      enabled: checked.enabled as boolean,
      armed: checked.armed as boolean,
      focusKind: focusKindValue as AmbientTypingFocusKind | null,
      ...(focusKey !== undefined ? { focusKey } : {}),
      imeComposing: checked.imeComposing as boolean,
      capturing: checked.capturing as boolean,
      bufferedChars,
    };
  } catch {
    return null;
  }
}

/**
 * Build strict `layer1.ambientTyping.setEnabled` params. Accepts either a boolean
 * or an object with an own boolean `enabled` field. Everything else fails closed.
 */
export function buildSetAmbientTypingEnabledParams(input: unknown): AmbientTypingSetEnabledParams | null {
  try {
    let enabled: unknown;
    if (typeof input === 'boolean') enabled = input;
    else if (isRecord(input)) enabled = own(input, 'enabled');
    else return null;
    if (typeof enabled !== 'boolean') return null;
    return { enabled };
  } catch {
    return null;
  }
}

/**
 * Build strict `layer1.ambientTyping.setFocus` params from a TS-style focus summary.
 * Requires a non-null known `kind`; optional `focusKey` must be an integer in
 * 0..=Number.MAX_SAFE_INTEGER; optional `imeComposing` defaults to false and must be
 * a boolean otherwise. Each optional field is read via own() exactly once (no TOCTOU
 * double read). Arrays, missing/bad types, unknown enum strings (including any with control chars)
 * and negative/fractional/unsafe focus keys all return null and never throw.
 */
export function buildSetAmbientTypingFocusParams(input: unknown): AmbientTypingSetFocusParams | null {
  try {
    if (!isRecord(input)) return null;
    const kindValue = own(input, 'kind');
    if (!isAmbientTypingFocusKind(kindValue)) return null;

    let focusKey: number | undefined;
    const focusKeyValue = own(input, 'focusKey');
    if (focusKeyValue !== undefined) {
      if (!isValidFocusKey(focusKeyValue)) return null;
      focusKey = focusKeyValue;
    }

    let imeComposing = false;
    const imeValue = own(input, 'imeComposing');
    if (imeValue !== undefined) {
      if (typeof imeValue !== 'boolean') return null;
      imeComposing = imeValue;
    }

    return {
      kind: kindValue,
      ...(focusKey !== undefined ? { focusKey } : {}),
      imeComposing,
    };
  } catch {
    return null;
  }
}
