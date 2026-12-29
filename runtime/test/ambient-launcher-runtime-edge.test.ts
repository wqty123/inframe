import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AMBIENT_DESKTOP_TYPING_MAX_FOCUS_KEY_CHARS,
  AmbientDesktopTypingLauncher,
  InframeRuntime,
  UNIVERSAL_MCP_TOOL_NAMES,
  type AmbientDesktopLauncherEvent,
} from '../src/index.js';

const BLANK = { kind: 'blank_desktop' as const, focusKey: 'desk-1' };

function focusBlank(tsMs: number) {
  return { type: 'focus' as const, focus: BLANK, tsMs };
}

interface RuntimeUiInternals {
  uiEventListeners: Set<unknown>;
  uiEvents: unknown[];
}
function internals(runtime: InframeRuntime): RuntimeUiInternals {
  return runtime as unknown as RuntimeUiInternals;
}

test('out-of-order / rolled-back timestamps fail closed and never extend or start a capture', () => {
  const launcher = new AmbientDesktopTypingLauncher({ idleTimeoutMs: 500 });
  launcher.dispatch(focusBlank(100));
  assert.equal(launcher.dispatch({ type: 'key', key: 'a', text: 'a', tsMs: 101 }).swallow, true);
  assert.equal(launcher.text, 'a');

  // A timestamp older than any accepted event must not append, reset the idle window
  // or keep the capture alive: it fails closed and clears focus/buffer.
  const rollback = launcher.dispatch({ type: 'key', key: 'b', text: 'b', tsMs: 50 });
  assert.equal(rollback.swallow, false);
  assert.equal(rollback.state, 'idle');
  assert.equal(rollback.text, '');
  assert.equal(rollback.intent, null);
  assert.equal(rollback.resetReason, 'invalid-input');
  assert.equal(launcher.focus, null);

  // Replaying an older focus observation cannot revive the session either.
  const staleFocus = launcher.dispatch(focusBlank(60));
  assert.equal(staleFocus.swallow, false);
  assert.equal(staleFocus.state, 'idle');
  assert.equal(staleFocus.resetReason, 'invalid-input');
  assert.equal(launcher.state, 'idle');

  // Forward time may establish a fresh explicit focus session again.
  launcher.dispatch(focusBlank(102));
  assert.equal(launcher.dispatch({ type: 'key', key: 'c', text: 'c', tsMs: 103 }).swallow, true);
  assert.equal(launcher.text, 'c');
  // Equal timestamps are still legal (two keys in the same millisecond).
  assert.equal(launcher.dispatch({ type: 'key', key: 'd', text: 'd', tsMs: 103 }).swallow, true);
  assert.equal(launcher.text, 'cd');
  // Anything below the high-water mark (103) fails closed again.
  const secondRollback = launcher.dispatch({ type: 'key', key: 'e', text: 'e', tsMs: 102 });
  assert.equal(secondRollback.swallow, false);
  assert.equal(secondRollback.state, 'idle');
  assert.equal(launcher.text, '');
  assert.equal(secondRollback.resetReason, 'invalid-input');

  // A rolled-back timestamp must not let an idle window be extended either.
  const windowed = new AmbientDesktopTypingLauncher({ idleTimeoutMs: 100 });
  windowed.dispatch(focusBlank(0));
  windowed.dispatch({ type: 'key', key: 'x', text: 'x', tsMs: 10 });
  const backwards = windowed.dispatch({ type: 'key', key: 'y', text: 'y', tsMs: 5 });
  assert.equal(backwards.swallow, false);
  assert.equal(windowed.state, 'idle');
  assert.equal(windowed.text, '');
  assert.equal(windowed.dispatch({ type: 'tick', tsMs: 20 }).state, 'idle');
});

test('blank-desktop focus needs a present, valid focusKey to count as the same focus', () => {
  // Native same_blank requires focus_key.is_some(): a repeated keyless blank focus is
  // a focus change and must clear an orphaned buffer.
  const keyless = new AmbientDesktopTypingLauncher({ idleTimeoutMs: 5_000 });
  keyless.dispatch({ type: 'focus', focus: { kind: 'blank_desktop' }, tsMs: 0 });
  assert.equal(keyless.dispatch({ type: 'key', key: 'a', text: 'a', tsMs: 1 }).swallow, true);
  assert.equal(keyless.text, 'a');
  const repeated = keyless.dispatch({ type: 'focus', focus: { kind: 'blank_desktop' }, tsMs: 2 });
  assert.equal(repeated.state, 'idle');
  assert.equal(repeated.text, '');
  assert.equal(repeated.resetReason, 'focus-change');
  assert.equal(keyless.dispatch({ type: 'key', key: 'b', text: 'b', tsMs: 3 }).text, 'b');

  // A repeated focus with the same present handle is idempotent and keeps the buffer.
  const handled = new AmbientDesktopTypingLauncher({ idleTimeoutMs: 5_000 });
  handled.dispatch(focusBlank(0));
  handled.dispatch({ type: 'key', key: 'c', text: 'c', tsMs: 1 });
  const same = handled.dispatch(focusBlank(2));
  assert.equal(same.state, 'capturing');
  assert.equal(handled.text, 'c');

  // Reusing the same handle for a non-blank target is a switch and resets.
  const switched = handled.dispatch({ type: 'focus', focus: { kind: 'editable', focusKey: 'desk-1' }, tsMs: 3 });
  assert.equal(switched.state, 'idle');
  assert.equal(switched.text, '');
  assert.equal(switched.resetReason, 'editable-focus');

  // Invalid handles fail closed (clear state) rather than comparing as an identity.
  const invalidHandles: string[] = ['', '   ', '\t', 'a\u0000b', 'x'.repeat(AMBIENT_DESKTOP_TYPING_MAX_FOCUS_KEY_CHARS + 1)];
  for (const focusKey of invalidHandles) {
    const launcher = new AmbientDesktopTypingLauncher();
    launcher.dispatch(focusBlank(0));
    launcher.dispatch({ type: 'key', key: 'a', text: 'a', tsMs: 1 });
    const bad = launcher.dispatch({ type: 'focus', focus: { kind: 'blank_desktop', focusKey }, tsMs: 2 });
    assert.equal(bad.swallow, false, JSON.stringify(focusKey));
    assert.equal(bad.state, 'idle', JSON.stringify(focusKey));
    assert.equal(launcher.text, '', JSON.stringify(focusKey));
    assert.equal(bad.resetReason, 'invalid-input', JSON.stringify(focusKey));
    assert.equal(launcher.focus, null);
  }
  // The maximum allowed handle length is accepted.
  const boundary = new AmbientDesktopTypingLauncher();
  const maxHandle = 'k'.repeat(AMBIENT_DESKTOP_TYPING_MAX_FOCUS_KEY_CHARS);
  boundary.dispatch({ type: 'focus', focus: { kind: 'blank_desktop', focusKey: maxHandle }, tsMs: 0 });
  assert.equal(boundary.dispatch({ type: 'key', key: 'z', text: 'z', tsMs: 1 }).swallow, true);
  assert.equal(boundary.text, 'z');
  // A malformed focus payload (missing focus / wrong type) keeps failing closed.
  const malformed = boundary.dispatch({ type: 'focus' } as unknown as AmbientDesktopLauncherEvent);
  assert.equal(malformed.swallow, false);
  assert.equal(boundary.state, 'idle');
});

test('runtime dispatch is ACTIVE-only: stopping and stopped events are ignored with no residue', async () => {
  const runtime = new InframeRuntime({ ambientDesktopLauncher: true });
  try {
    await runtime.start();
    runtime.dispatchAmbientDesktopEvent(focusBlank(1_000));
    assert.equal(runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'a', text: 'a', tsMs: 1_001 })?.swallow, true);
    assert.equal(runtime.ambientDesktopLauncher?.text, 'a');

    // During STOPPING the gate is already closed, and stop clears the capture.
    const stopping = runtime.stop();
    assert.equal(runtime.getState(), 'STOPPING');
    assert.equal(runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'b', text: 'b', tsMs: 1_002 }), null);
    await stopping;
    assert.equal(runtime.getState(), 'STOPPED');
    assert.equal(runtime.ambientDesktopLauncher?.state, 'idle');
    assert.equal(runtime.ambientDesktopLauncher?.text, '');

    // Events delivered while stopped are ignored: no focus seeding, no capture, no intent.
    assert.equal(runtime.dispatchAmbientDesktopEvent({ type: 'focus', focus: BLANK, tsMs: 2_000 }), null);
    assert.equal(runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'z', text: 'z', tsMs: 2_001 }), null);
    assert.equal(runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'Enter', tsMs: 2_002 }), null);
    assert.equal(runtime.ambientDesktopLauncher?.state, 'idle');
    assert.equal(runtime.ambientDesktopLauncher?.text, '');
    assert.equal(internals(runtime).uiEvents.length, 0);

    // After restart the launcher can begin a fresh session even with a new clock epoch.
    await runtime.start();
    runtime.dispatchAmbientDesktopEvent({ type: 'focus', focus: BLANK, tsMs: 5 });
    assert.equal(runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'c', text: 'c', tsMs: 6 })?.swallow, true);
    assert.equal(runtime.ambientDesktopLauncher?.text, 'c', 'fresh epoch accepts the restarted event stream');
  } finally {
    await runtime.stop();
  }
});

test('rapid start/stop cycles and concurrent stop calls leave no capture or UI-event residue', async () => {
  const runtime = new InframeRuntime({ ambientDesktopLauncher: { idleTimeoutMs: 5_000 } });
  try {
    for (let cycle = 0; cycle < 4; cycle += 1) {
      await runtime.start();
      runtime.dispatchAmbientDesktopEvent(focusBlank(cycle * 100 + 1));
      runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'a', text: 'a', tsMs: cycle * 100 + 2 });
      assert.equal(runtime.ambientDesktopLauncher?.text, 'a');
      await runtime.stop();
      assert.equal(runtime.getState(), 'STOPPED');
      assert.equal(runtime.ambientDesktopLauncher?.state, 'idle');
      assert.equal(runtime.ambientDesktopLauncher?.text, '');
      assert.equal(internals(runtime).uiEvents.length, 0);
    }

    await runtime.start();
    runtime.dispatchAmbientDesktopEvent(focusBlank(10_001));
    runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'x', text: 'x', tsMs: 10_002 });
    assert.equal(runtime.ambientDesktopLauncher?.state, 'capturing');
    // Concurrent stop() calls both resolve; the second is an idempotent early return.
    await Promise.all([runtime.stop(), runtime.stop()]);
    assert.equal(runtime.getState(), 'STOPPED');
    assert.equal(runtime.ambientDesktopLauncher?.state, 'idle');
    assert.equal(runtime.ambientDesktopLauncher?.text, '');
    // start() after the concurrent teardown still works and observe is available again.
    await runtime.start();
    const observed = runtime.observe({ viewMode: 'full' }, 10_003);
    assert.equal((observed.uiEvents ?? []).length, 0);
    runtime.dispatchAmbientDesktopEvent(focusBlank(10_004));
    assert.equal(runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'y', text: 'y', tsMs: 10_005 })?.swallow, true);
    assert.equal(runtime.ambientDesktopLauncher?.text, 'y');
  } finally {
    await runtime.stop();
  }
});

test('runtime waiters clean their timers/listeners and top-level MCP stays the four primitives', async () => {
  const runtime = new InframeRuntime({ ambientDesktopLauncher: true });
  try {
    await runtime.start();
    const seq = runtime.latestUiEventSeq();
    const controller = new AbortController();
    const waiting = runtime.waitForUiEvent(seq, 30_000, controller.signal);
    assert.equal(internals(runtime).uiEventListeners.size, 1);
    controller.abort();
    assert.equal(await waiting, false);
    assert.equal(internals(runtime).uiEventListeners.size, 0, 'aborted waiter removes its listener and timer');
    // A timed-out waiter also removes itself and leaves no listener behind.
    assert.equal(await runtime.waitForUiEvent(seq, 5), false);
    assert.equal(internals(runtime).uiEventListeners.size, 0);
    // Hostile event getters cannot escape the launcher event channel.
    const hostile = {};
    Object.defineProperty(hostile, 'type', { get(): never { throw new Error('hostile type getter'); } });
    const holder: { outcome: ReturnType<InframeRuntime['dispatchAmbientDesktopEvent']> } = { outcome: null };
    assert.doesNotThrow(() => { holder.outcome = runtime.dispatchAmbientDesktopEvent(hostile as AmbientDesktopLauncherEvent); });
    assert.equal(holder.outcome?.swallow, false);
    assert.equal(runtime.ambientDesktopLauncher?.state, 'idle');
    assert.deepEqual([...UNIVERSAL_MCP_TOOL_NAMES], [
      'inframe.observe', 'inframe.paint', 'inframe.act', 'inframe.recall',
    ]);
    assert.equal(UNIVERSAL_MCP_TOOL_NAMES.length, 4);
  } finally {
    await runtime.stop();
  }
});
