/**
 * Blank-desktop ambient typing launcher (issue #237).
 *
 * Pure TS state machine and trigger contract: only a plain printable keystroke
 * stream on an explicitly blank desktop (non-editable, non-secure, non-IME) is
 * captured. Every unsafe/unknown context is zero-swallow fail-open: the key is
 * passed through and any in-flight capture is reset immediately.
 *
 * The trigger emits an ordinary UiEvent-compatible generic intent object; it
 * adds no fifth MCP primitive and contains no scenario-specific branching.
 */
import type { UiEvent } from './types.js';

export const AMBIENT_DESKTOP_TYPING_CARD_ID = 'ambient-desktop-typing' as const;
export const AMBIENT_DESKTOP_TYPING_INTENT = 'ambient_typing' as const;
export const AMBIENT_DESKTOP_TYPING_DEFAULT_MAX_CHARS = 256;
export const AMBIENT_DESKTOP_TYPING_DEFAULT_IDLE_MS = 2_000;
export const AMBIENT_DESKTOP_TYPING_MAX_FOCUS_KEY_CHARS = 256;

export type AmbientDesktopFocusKind = 'blank_desktop' | 'editable' | 'secure_input' | 'window' | 'unknown';

export interface AmbientDesktopFocus {
  readonly kind: AmbientDesktopFocusKind;
  /** Optional opaque focus-target identity: used only to detect focus switches. */
  readonly focusKey?: string;
  readonly imeComposing?: boolean;
}

export type AmbientDesktopLauncherState = 'idle' | 'capturing';

export type AmbientTypingResetReason =
  | 'committed'
  | 'escape'
  | 'idle-timeout'
  | 'focus-change'
  | 'editable-focus'
  | 'secure-input'
  | 'ime-composition'
  | 'shortcut'
  | 'unsupported-key'
  | 'invalid-input';

interface AmbientDesktopEventBase {
  readonly tsMs?: number;
}

export interface AmbientTypingKeyEvent extends AmbientDesktopEventBase {
  readonly type: 'key';
  /** DOM-style key name (Enter, Escape, Backspace, a, ...). */
  readonly key: string;
  /** Printable text inserted by the key; a single-character key may omit it. */
  readonly text?: string;
  readonly imeComposing?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
}

export interface AmbientDesktopFocusEvent extends AmbientDesktopEventBase {
  readonly type: 'focus';
  readonly focus: AmbientDesktopFocus;
}

export interface AmbientDesktopCompositionEvent extends AmbientDesktopEventBase {
  readonly type: 'composition';
  readonly active: boolean;
}

export interface AmbientDesktopTickEvent extends AmbientDesktopEventBase {
  readonly type: 'tick';
}

export type AmbientDesktopLauncherEvent =
  | AmbientTypingKeyEvent
  | AmbientDesktopFocusEvent
  | AmbientDesktopCompositionEvent
  | AmbientDesktopTickEvent;

export interface AmbientTypingIntentData {
  readonly intent: typeof AMBIENT_DESKTOP_TYPING_INTENT;
  readonly text: string;
  readonly source: 'blank_desktop_typing';
}

/** Generic intent event carried over the existing UiEvent/observe surface. */
export interface AmbientTypingIntentEvent extends UiEvent {
  readonly kind: 'intent';
  readonly action: 'intent';
  readonly cardId: typeof AMBIENT_DESKTOP_TYPING_CARD_ID;
  readonly tsMs: number;
  readonly data: AmbientTypingIntentData;
}

export interface AmbientDesktopLauncherOutcome {
  readonly state: AmbientDesktopLauncherState;
  /** True only when the key was captured; false is the zero-swallow pass-through contract. */
  readonly swallow: boolean;
  readonly intent: AmbientTypingIntentEvent | null;
  /** Current bounded buffer text after this transition. */
  readonly text: string;
  readonly resetReason: AmbientTypingResetReason | null;
  /** True when this transition was clamped at the buffer bound. */
  readonly truncated: boolean;
}

export interface AmbientDesktopLauncherOptions {
  /** Maximum buffered Unicode code points; default 256. */
  readonly maxBufferChars?: number;
  /** Reset after at least this much inactivity; default 2000 ms. */
  readonly idleTimeoutMs?: number;
  /** Injectable clock for omitted tsMs values/tests. */
  readonly now?: () => number;
}

const FOCUS_KINDS: ReadonlySet<string> = new Set([
  'blank_desktop', 'editable', 'secure_input', 'window', 'unknown',
]);
const CONTROL_TEXT_RE = /[\u0000-\u001f\u007f-\u009f]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Strict fail-closed focus predicate: absent/unknown/editable/secure/IME all reject. */
export function isAmbientDesktopTypingEligible(focus: AmbientDesktopFocus | null | undefined): boolean {
  return focus !== null
    && focus !== undefined
    && focus.kind === 'blank_desktop'
    && focus.imeComposing !== true;
}

function normalizeFocus(value: unknown): AmbientDesktopFocus | null {
  if (!isRecord(value) || typeof value.kind !== 'string' || !FOCUS_KINDS.has(value.kind)) return null;
  let focusKey: string | undefined;
  if (value.focusKey !== undefined) {
    if (typeof value.focusKey !== 'string') return null;
    // An opaque handle must be non-blank, bounded and control-free; an invalid
    // handle fails closed instead of being compared as if it identified a target.
    if (value.focusKey.trim().length === 0
      || value.focusKey.length > AMBIENT_DESKTOP_TYPING_MAX_FOCUS_KEY_CHARS
      || CONTROL_TEXT_RE.test(value.focusKey)) return null;
    focusKey = value.focusKey;
  }
  if (value.imeComposing !== undefined && typeof value.imeComposing !== 'boolean') return null;
  return {
    kind: value.kind as AmbientDesktopFocusKind,
    ...(focusKey !== undefined ? { focusKey } : {}),
    ...(value.imeComposing !== undefined ? { imeComposing: value.imeComposing } : {}),
  };
}

function validateOptionalBoolean(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  return value === undefined || typeof value === 'boolean';
}

/** Bounded blank-desktop ambient typing state machine. */
export class AmbientDesktopTypingLauncher {
  readonly maxBufferChars: number;
  readonly idleTimeoutMs: number;
  private readonly now: () => number;
  private stateValue: AmbientDesktopLauncherState = 'idle';
  private bufferValue = '';
  private lastActivityTs = 0;
  /** Monotonic high-water mark for accepted event timestamps; -1 = no epoch yet. */
  private lastSeenTs = -1;
  private focusValue: AmbientDesktopFocus | null = null;
  private imeComposingValue = false;

  constructor(options: AmbientDesktopLauncherOptions = {}) {
    const maxBufferChars = options.maxBufferChars ?? AMBIENT_DESKTOP_TYPING_DEFAULT_MAX_CHARS;
    if (!Number.isSafeInteger(maxBufferChars) || maxBufferChars < 1) {
      throw new RangeError('ambient launcher maxBufferChars must be a positive integer');
    }
    const idleTimeoutMs = options.idleTimeoutMs ?? AMBIENT_DESKTOP_TYPING_DEFAULT_IDLE_MS;
    if (typeof idleTimeoutMs !== 'number' || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) {
      throw new RangeError('ambient launcher idleTimeoutMs must be a positive finite number');
    }
    const now = options.now ?? Date.now;
    if (typeof now !== 'function') throw new TypeError('ambient launcher now must be a function');
    this.maxBufferChars = maxBufferChars;
    this.idleTimeoutMs = idleTimeoutMs;
    this.now = now;
  }

  get state(): AmbientDesktopLauncherState { return this.stateValue; }
  get text(): string { return this.bufferValue; }
  get length(): number { return Array.from(this.bufferValue).length; }
  get focus(): AmbientDesktopFocus | null { return this.focusValue; }
  get imeComposing(): boolean { return this.imeComposingValue; }

  private resolveTs(tsMs: unknown): number | null {
    const value = tsMs === undefined ? this.now() : tsMs;
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  }

  private outcome(
    swallow: boolean,
    intent: AmbientTypingIntentEvent | null,
    resetReason: AmbientTypingResetReason | null,
    truncated = false,
  ): AmbientDesktopLauncherOutcome {
    return {
      state: this.stateValue,
      swallow,
      intent,
      text: this.bufferValue,
      resetReason,
      truncated,
    };
  }

  private failClosed(reason: AmbientTypingResetReason = 'invalid-input'): AmbientDesktopLauncherOutcome {
    this.stateValue = 'idle';
    this.bufferValue = '';
    this.lastActivityTs = 0;
    this.focusValue = null;
    this.imeComposingValue = false;
    return this.outcome(false, null, reason);
  }

  private resetSession(reason: AmbientTypingResetReason): AmbientTypingResetReason | null {
    const wasActive = this.stateValue === 'capturing' || this.bufferValue.length > 0;
    this.stateValue = 'idle';
    this.bufferValue = '';
    this.lastActivityTs = 0;
    return wasActive ? reason : null;
  }

  private buildIntent(tsMs: number, text: string): AmbientTypingIntentEvent {
    return {
      kind: 'intent',
      action: 'intent',
      cardId: AMBIENT_DESKTOP_TYPING_CARD_ID,
      tsMs,
      data: {
        intent: AMBIENT_DESKTOP_TYPING_INTENT,
        text,
        source: 'blank_desktop_typing',
      },
    };
  }

  /** Feed one keyboard/focus/composition/tick event and receive the deterministic transition. */
  dispatch(event: AmbientDesktopLauncherEvent): AmbientDesktopLauncherOutcome {
    try {
      if (!isRecord(event) || typeof event.type !== 'string') return this.failClosed();
      const type = event.type;
      const hasExplicitTs = event.tsMs !== undefined;
      const focusInput: unknown = type === 'focus' ? event.focus : undefined;
      const ts = this.resolveTs(event.tsMs);
      if (ts === null) return this.failClosed();
      // Out-of-order / rolled-back timestamps fail closed: a stale event must never
      // start a capture, extend the idle window or overwrite lastActivityTs.
      if (this.lastSeenTs >= 0 && ts < this.lastSeenTs) return this.failClosed();
      this.lastSeenTs = ts;
      let reason: AmbientTypingResetReason | null = null;
      if (this.stateValue === 'capturing' && ts - this.lastActivityTs >= this.idleTimeoutMs) {
        reason = this.resetSession('idle-timeout');
      }
      switch (type) {
        case 'tick':
          return this.outcome(false, null, reason);
        case 'focus': {
          const outcome = this.onFocus(focusInput, reason);
          // A timestamp-less unknown-focus dispatch is the runtime lifecycle reset
          // (stop/reset); clear the high-water mark so a new session may use a new
          // clock epoch. Host focus observations always carry tsMs.
          if (!hasExplicitTs && isRecord(focusInput) && focusInput.kind === 'unknown') {
            this.lastSeenTs = -1;
          }
          return outcome;
        }
        case 'composition':
          return this.onComposition(event.active, reason);
        case 'key':
          return this.onKey(event, ts, reason);
        default:
          return this.failClosed();
      }
    } catch {
      // Hostile getters / throwing inputs must not escape the event channel.
      return this.failClosed();
    }
  }

  /** Idle-timeout hook for callers that tick periodically or use a timer. */
  expire(nowTs: number = this.now()): AmbientDesktopLauncherOutcome {
    return this.dispatch({ type: 'tick', tsMs: nowTs });
  }

  private onFocus(focus: unknown, priorReason: AmbientTypingResetReason | null): AmbientDesktopLauncherOutcome {
    const normalized = normalizeFocus(focus);
    if (normalized === null) return this.failClosed();
    const previous = this.focusValue;
    this.focusValue = normalized;
    this.imeComposingValue = normalized.imeComposing === true;
    if (normalized.kind !== 'blank_desktop' || this.imeComposingValue) {
      const why: AmbientTypingResetReason = this.imeComposingValue
        ? 'ime-composition'
        : normalized.kind === 'editable'
          ? 'editable-focus'
          : normalized.kind === 'secure_input'
            ? 'secure-input'
            : 'focus-change';
      const reset = this.resetSession(why);
      return this.outcome(false, null, reset ?? priorReason);
    }
    // Align with the native same_blank rule: a blank-desktop focus without a
    // present focusKey is not a stable identity, so a repeated focus event is a
    // focus change (reset), never a way to keep an orphaned buffer alive.
    const sameBlank = previous !== null
      && previous.kind === 'blank_desktop'
      && previous.focusKey !== undefined
      && normalized.focusKey !== undefined
      && previous.focusKey === normalized.focusKey;
    if (!sameBlank) {
      const reset = this.resetSession('focus-change');
      return this.outcome(false, null, reset ?? priorReason);
    }
    return this.outcome(false, null, priorReason);
  }

  private onComposition(active: unknown, priorReason: AmbientTypingResetReason | null): AmbientDesktopLauncherOutcome {
    if (typeof active !== 'boolean') return this.failClosed();
    this.imeComposingValue = active;
    if (active) {
      const reset = this.resetSession('ime-composition');
      return this.outcome(false, null, reset ?? priorReason);
    }
    return this.outcome(false, null, priorReason);
  }

  private onKey(
    event: AmbientTypingKeyEvent,
    ts: number,
    priorReason: AmbientTypingResetReason | null,
  ): AmbientDesktopLauncherOutcome {
    const raw = event as unknown as Record<string, unknown>;
    if (typeof event.key !== 'string' || event.key.length === 0) return this.failClosed();
    for (const flag of ['imeComposing', 'ctrlKey', 'metaKey', 'altKey']) {
      if (!validateOptionalBoolean(raw, flag)) return this.failClosed();
    }
    if (event.imeComposing === true) this.imeComposingValue = true;
    if (this.imeComposingValue) {
      const reset = this.resetSession('ime-composition');
      return this.outcome(false, null, reset ?? priorReason);
    }
    if (!isAmbientDesktopTypingEligible(this.focusValue)) {
      const reset = this.resetSession('focus-change');
      return this.outcome(false, null, reset ?? priorReason);
    }
    if (event.ctrlKey === true || event.metaKey === true || event.altKey === true) {
      const reset = this.resetSession('shortcut');
      return this.outcome(false, null, reset ?? priorReason);
    }
    if (event.key === 'Escape' || event.key === 'Esc') {
      const reset = this.resetSession('escape');
      return this.outcome(false, null, reset ?? priorReason);
    }
    if (event.key === 'Enter') {
      if (this.stateValue === 'capturing' && this.bufferValue.length > 0) {
        const intent = this.buildIntent(ts, this.bufferValue);
        this.resetSession('committed');
        return this.outcome(true, intent, 'committed');
      }
      return this.outcome(false, null, priorReason);
    }
    if (event.key === 'Backspace') {
      if (this.stateValue !== 'capturing' || this.bufferValue.length === 0) {
        return this.outcome(false, null, priorReason);
      }
      const chars = Array.from(this.bufferValue);
      chars.pop();
      this.bufferValue = chars.join('');
      if (this.bufferValue.length === 0) this.stateValue = 'idle';
      this.lastActivityTs = ts;
      return this.outcome(true, null, priorReason);
    }
    let text = typeof event.text === 'string' ? event.text : '';
    if (text.length === 0 && Array.from(event.key).length === 1) text = event.key;
    if (text.length === 0 || CONTROL_TEXT_RE.test(text)) {
      const reset = this.resetSession('unsupported-key');
      return this.outcome(false, null, reset ?? priorReason);
    }
    if (this.stateValue === 'idle') this.stateValue = 'capturing';
    const current = Array.from(this.bufferValue);
    const incoming = Array.from(text);
    const room = this.maxBufferChars - current.length;
    const truncated = incoming.length > room;
    this.bufferValue = current.concat(incoming.slice(0, Math.max(0, room))).join('');
    this.lastActivityTs = ts;
    return this.outcome(true, null, priorReason, truncated);
  }
}

/** Convenience alias for callers using the shorter launcher name. */
export { AmbientDesktopTypingLauncher as AmbientDesktopLauncher };
export { AmbientDesktopTypingLauncher as AmbientTypingLauncher };
