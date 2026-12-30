import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AMBIENT_DESKTOP_TYPING_CARD_ID,
  AMBIENT_DESKTOP_TYPING_INTENT,
  AmbientDesktopLauncher,
  AmbientDesktopTypingLauncher,
  NewtypeRuntime,
  UNIVERSAL_MCP_TOOL_NAMES,
  isAmbientDesktopTypingEligible,
  type AmbientDesktopFocus,
  type AmbientDesktopLauncherEvent,
  type AmbientTypingIntentEvent,
} from '../src/index.js';

const BLANK: AmbientDesktopFocus = { kind: 'blank_desktop', focusKey: 'desk-1' };

function launcherWithFocus(options: ConstructorParameters<typeof AmbientDesktopTypingLauncher>[0] = {}) {
  const launcher = new AmbientDesktopTypingLauncher(options);
  launcher.dispatch({ type: 'focus', focus: BLANK, tsMs: 0 });
  return launcher;
}

test('ambient launcher is fail-closed by default and zero-swallow on editable/secure/IME focus', () => {
  assert.equal(AmbientDesktopLauncher, AmbientDesktopTypingLauncher);
  assert.equal(isAmbientDesktopTypingEligible(null), false);
  assert.equal(isAmbientDesktopTypingEligible({ kind: 'unknown' }), false);
  assert.equal(isAmbientDesktopTypingEligible({ kind: 'editable' }), false);
  assert.equal(isAmbientDesktopTypingEligible({ kind: 'secure_input' }), false);
  assert.equal(isAmbientDesktopTypingEligible({ kind: 'blank_desktop' }), true);
  assert.equal(isAmbientDesktopTypingEligible({ kind: 'blank_desktop', imeComposing: true }), false);

  const launcher = new AmbientDesktopTypingLauncher();
  let outcome = launcher.dispatch({ type: 'key', key: 'a', text: 'a', tsMs: 1 });
  assert.equal(outcome.swallow, false, 'no focus context means fail-open pass-through');
  assert.equal(outcome.state, 'idle');
  assert.equal(outcome.text, '');

  launcher.dispatch({ type: 'focus', focus: { kind: 'unknown' }, tsMs: 2 });
  outcome = launcher.dispatch({ type: 'key', key: 'a', text: 'a', tsMs: 3 });
  assert.equal(outcome.swallow, false);
  assert.equal(outcome.state, 'idle');

  launcher.dispatch({ type: 'focus', focus: BLANK, tsMs: 4 });
  outcome = launcher.dispatch({ type: 'key', key: 'h', text: 'h', tsMs: 5 });
  assert.equal(outcome.swallow, true);
  assert.equal(outcome.text, 'h');
  launcher.dispatch({ type: 'focus', focus: { kind: 'secure_input', focusKey: 'pw' }, tsMs: 6 });
  assert.equal(launcher.state, 'idle');
  assert.equal(launcher.text, '');
  outcome = launcher.dispatch({ type: 'key', key: 'x', text: 'x', tsMs: 7 });
  assert.equal(outcome.swallow, false, 'secure input window keys pass through');
  assert.equal(outcome.state, 'idle');

  launcher.dispatch({ type: 'focus', focus: { kind: 'editable', focusKey: 'field' }, tsMs: 8 });
  outcome = launcher.dispatch({ type: 'key', key: 'x', text: 'x', tsMs: 9 });
  assert.equal(outcome.swallow, false, 'editable text focus keys pass through');
  assert.equal(outcome.state, 'idle');

  launcher.dispatch({ type: 'focus', focus: BLANK, tsMs: 10 });
  launcher.dispatch({ type: 'key', key: 'n', text: 'n', tsMs: 11 });
  outcome = launcher.dispatch({ type: 'composition', active: true, tsMs: 12 });
  assert.equal(outcome.state, 'idle');
  assert.equal(outcome.resetReason, 'ime-composition');
  outcome = launcher.dispatch({ type: 'key', key: 'i', text: 'i', imeComposing: true, tsMs: 13 });
  assert.equal(outcome.swallow, false, 'IME-composing keys pass through');
  launcher.dispatch({ type: 'composition', active: false, tsMs: 14 });
  outcome = launcher.dispatch({ type: 'key', key: 'y', text: 'y', tsMs: 15 });
  assert.equal(outcome.swallow, true);
  assert.equal(outcome.text, 'y');
  launcher.dispatch({ type: 'key', key: 'n', text: 'n', tsMs: 16 });
  outcome = launcher.dispatch({ type: 'key', key: 'i', text: 'i', imeComposing: true, tsMs: 17 });
  assert.equal(outcome.swallow, false, 'direct IME flag passes through');
  assert.equal(outcome.resetReason, 'ime-composition');
});

test('ambient launcher keeps a bounded Unicode buffer and supports codepoint backspace', () => {
  const launcher = launcherWithFocus({ maxBufferChars: 4 });
  launcher.dispatch({ type: 'key', key: 'a', text: 'a', tsMs: 1 });
  launcher.dispatch({ type: 'key', key: '😀', text: '😀', tsMs: 2 });
  launcher.dispatch({ type: 'key', key: 'b', text: 'b', tsMs: 3 });
  launcher.dispatch({ type: 'key', key: 'c', text: 'c', tsMs: 4 });
  let outcome = launcher.dispatch({ type: 'key', key: 'd', text: 'd', tsMs: 5 });
  assert.equal(launcher.text, 'a😀bc');
  assert.equal(launcher.length, 4);
  assert.equal(outcome.truncated, true);
  assert.equal(outcome.swallow, true);
  outcome = launcher.dispatch({ type: 'key', key: 'Backspace', tsMs: 6 });
  assert.equal(outcome.swallow, true);
  assert.equal(launcher.text, 'a😀b');
  assert.equal(launcher.length, 3);
  const plainKey = new AmbientDesktopTypingLauncher();
  plainKey.dispatch({ type: 'focus', focus: BLANK, tsMs: 0 });
  outcome = plainKey.dispatch({ type: 'key', key: 'q', tsMs: 1 });
  assert.equal(outcome.text, 'q', 'single-character key text is accepted without an explicit text field');
  assert.throws(() => new AmbientDesktopTypingLauncher({ maxBufferChars: 0 }), /positive integer/);
  assert.throws(() => new AmbientDesktopTypingLauncher({ idleTimeoutMs: 0 }), /positive finite/);
});

test('ambient launcher clears the buffer after the idle timeout and starts a fresh capture', () => {
  let now = 0;
  const launcher = launcherWithFocus({ idleTimeoutMs: 100, now: () => now });
  launcher.dispatch({ type: 'key', key: 'a', text: 'a', tsMs: 10 });
  launcher.dispatch({ type: 'key', key: 'b', text: 'b', tsMs: 20 });
  assert.equal(launcher.text, 'ab');
  let outcome = launcher.expire(119);
  assert.equal(outcome.state, 'capturing');
  assert.equal(outcome.text, 'ab');
  outcome = launcher.expire(120);
  assert.equal(outcome.state, 'idle');
  assert.equal(outcome.text, '');
  assert.equal(outcome.swallow, false);
  assert.equal(outcome.resetReason, 'idle-timeout');
  outcome = launcher.dispatch({ type: 'tick', tsMs: 121 });
  assert.equal(outcome.resetReason, null);
  launcher.dispatch({ type: 'key', key: 'c', text: 'c', tsMs: 130 });
  launcher.dispatch({ type: 'key', key: 'd', text: 'd', tsMs: 200 });
  outcome = launcher.dispatch({ type: 'key', key: 'e', text: 'e', tsMs: 301 });
  assert.equal(outcome.resetReason, 'idle-timeout');
  assert.equal(outcome.text, 'e', 'a key after idle timeout starts a fresh bounded capture');
  assert.equal(outcome.state, 'capturing');
  assert.equal(outcome.swallow, true);
});

test('ambient launcher resets immediately on Escape and focus switches but not same-focus updates', () => {
  const launcher = launcherWithFocus({ idleTimeoutMs: 5_000 });
  launcher.dispatch({ type: 'key', key: 'a', text: 'a', tsMs: 1 });
  launcher.dispatch({ type: 'key', key: 'b', text: 'b', tsMs: 2 });
  let outcome = launcher.dispatch({ type: 'key', key: 'Escape', tsMs: 3 });
  assert.equal(outcome.state, 'idle');
  assert.equal(outcome.text, '');
  assert.equal(outcome.swallow, false);
  assert.equal(outcome.resetReason, 'escape');
  assert.equal(outcome.intent, null);

  launcher.dispatch({ type: 'key', key: 'x', text: 'x', tsMs: 4 });
  assert.equal(launcher.text, 'x');
  outcome = launcher.dispatch({
    type: 'focus', focus: { kind: 'blank_desktop', focusKey: 'desk-2' }, tsMs: 5,
  });
  assert.equal(outcome.state, 'idle');
  assert.equal(outcome.text, '');
  assert.equal(outcome.resetReason, 'focus-change');
  launcher.dispatch({ type: 'key', key: 'y', text: 'y', tsMs: 6 });
  launcher.dispatch({ type: 'focus', focus: { kind: 'blank_desktop', focusKey: 'desk-2' }, tsMs: 7 });
  assert.equal(launcher.text, 'y', 'same blank-desktop focus keeps the in-flight buffer');
  outcome = launcher.dispatch({ type: 'focus', focus: { kind: 'blank_desktop', focusKey: 'desk-1', imeComposing: true }, tsMs: 8 });
  assert.equal(outcome.state, 'idle');
  assert.equal(outcome.resetReason, 'ime-composition');
});

test('Enter emits the generic intent UiEvent, clears state, and leaves the four MCP primitives untouched', async () => {
  const launcher = launcherWithFocus();
  for (const [index, char] of [...'hello'].entries()) {
    launcher.dispatch({ type: 'key', key: char, text: char, tsMs: index + 1 });
  }
  const outcome = launcher.dispatch({ type: 'key', key: 'Enter', tsMs: 10 });
  assert.equal(outcome.swallow, true);
  assert.equal(outcome.state, 'idle');
  assert.equal(outcome.text, '');
  assert.equal(outcome.resetReason, 'committed');
  assert.deepEqual(outcome.intent, {
    kind: 'intent',
    action: 'intent',
    cardId: AMBIENT_DESKTOP_TYPING_CARD_ID,
    tsMs: 10,
    data: { intent: AMBIENT_DESKTOP_TYPING_INTENT, text: 'hello', source: 'blank_desktop_typing' },
  });
  assert.deepEqual([...UNIVERSAL_MCP_TOOL_NAMES], [
    'newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall',
  ]);
  const empty = launcher.dispatch({ type: 'key', key: 'Enter', tsMs: 11 });
  assert.equal(empty.intent, null);
  assert.equal(empty.swallow, false);

  const runtime = new NewtypeRuntime();
  await runtime.start();
  runtime.ingestUiEvents([outcome.intent as AmbientTypingIntentEvent]);
  const observed = runtime.observe({ viewMode: 'full' }, 100);
  assert.equal(observed.uiEvents?.some((event) => event.action === 'intent'), true);
  await runtime.stop();
});

test('invalid event payloads and malformed timestamps fail closed without throwing', () => {
  const launcher = launcherWithFocus();
  launcher.dispatch({ type: 'key', key: 'a', text: 'a', tsMs: 1 });
  const invalid = { type: 'key', key: 'b', tsMs: Number.NaN } as AmbientDesktopLauncherEvent;
  let outcome = launcher.dispatch(invalid);
  assert.equal(outcome.swallow, false);
  assert.equal(outcome.state, 'idle');
  assert.equal(outcome.text, '');
  assert.equal(outcome.intent, null);
  assert.equal(outcome.resetReason, 'invalid-input');
  outcome = launcher.dispatch({ type: 'nope', tsMs: 2 } as unknown as AmbientDesktopLauncherEvent);
  assert.equal(outcome.swallow, false);
  assert.equal(outcome.state, 'idle');
  outcome = launcher.dispatch({ type: 'focus', focus: { kind: 'not-a-kind' }, tsMs: 3 } as unknown as AmbientDesktopLauncherEvent);
  assert.equal(outcome.swallow, false);
  assert.equal(outcome.state, 'idle');

  let now = 55;
  const clocked = new AmbientDesktopTypingLauncher({ idleTimeoutMs: 1_000, now: () => now });
  clocked.dispatch({ type: 'focus', focus: BLANK });
  outcome = clocked.dispatch({ type: 'key', key: 'a', text: 'a' });
  assert.equal(outcome.text, 'a');
  assert.equal(outcome.swallow, true);
  now = 1_100;
  outcome = clocked.expire();
  assert.equal(outcome.resetReason, 'idle-timeout');
  assert.equal(outcome.state, 'idle');
});
