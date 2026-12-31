import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AmbientDesktopTypingLauncher,
  NewtypeRuntime,
  UNIVERSAL_MCP_TOOL_NAMES,
  normalizeCitationFocusEvent,
  type AmbientDesktopLauncherEvent,
  type AmbientTypingIntentEvent,
  type UiEvent,
} from '../src/index.js';

const BBOX = { x: 12, y: 24, width: 300, height: 180 };
const BLANK = { kind: 'blank_desktop' as const, focusKey: 'blank-desk-1' };

interface RuntimeUiInternals {
  uiEvents: UiEvent[];
  uiEventSeq: number;
}
function internals(runtime: NewtypeRuntime): RuntimeUiInternals {
  return runtime as unknown as RuntimeUiInternals;
}

function hostCitationEnvelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'interaction',
    cardId: 'citation-card-1',
    action: 'citation_focus',
    event: 'citation_focus',
    documentId: 'doc-17',
    page: 3,
    bbox: { ...BBOX },
    tsMs: 424242,
    data: { event: 'citation_focus', documentId: 'doc-17', page: 3, bbox: { ...BBOX } },
    ...overrides,
  };
}

test('ambient launch and citation focus gate are inert by default without allocating launcher state', async () => {
  const runtime = new NewtypeRuntime();
  assert.equal(runtime.ambientDesktopLauncher, null);
  assert.equal(runtime.dispatchAmbientDesktopEvent({ type: 'focus', focus: BLANK, tsMs: 1 }), null);
  assert.equal(runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'a', text: 'a', tsMs: 2 }), null);
  const internal = internals(runtime);
  assert.equal(internal.uiEvents.length, 0);
  assert.equal(internal.uiEventSeq, 0);
  await runtime.start();
  runtime.ingestUiEvents([{ cardId: 'ambient-plain', action: 'some_action', tsMs: 10 } as UiEvent]);
  assert.equal(internals(runtime).uiEvents.length, 1, 'ordinary UI events still ingest');
  assert.equal(internals(runtime).uiEventSeq, 1);
  assert.deepEqual([...UNIVERSAL_MCP_TOOL_NAMES], [
    'newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall',
  ]);
  await runtime.stop();
});

test('valid ambient typing intent is forwarded to ingestUiEvents and reaches observe', async () => {
  const runtime = new NewtypeRuntime({ ambientDesktopLauncher: true });
  assert.ok(runtime.ambientDesktopLauncher instanceof AmbientDesktopTypingLauncher);
  await runtime.start();
  runtime.dispatchAmbientDesktopEvent({ type: 'focus', focus: BLANK, tsMs: 100 });
  assert.equal(runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'a', text: 'a', tsMs: 101 })?.swallow, true);
  runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'b', text: 'b', tsMs: 102 });
  assert.equal(internals(runtime).uiEvents.length, 0, 'typing alone emits nothing before the trigger');
  const outcome = runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'Enter', tsMs: 103 });
  assert.ok(outcome);
  assert.equal(outcome.swallow, true);
  assert.equal(outcome.resetReason, 'committed');
  assert.equal(outcome.state, 'idle');
  assert.equal(outcome.intent?.action, 'intent');
  assert.equal(outcome.intent?.kind, 'intent');
  assert.equal(outcome.intent?.cardId, 'ambient-desktop-typing');
  assert.deepEqual(outcome.intent?.data, {
    intent: 'ambient_typing', text: 'ab', source: 'blank_desktop_typing',
  });

  const internal = internals(runtime);
  assert.equal(internal.uiEvents.length, 1, 'the state machine intent is auto-forwarded');
  assert.equal(internal.uiEvents[0], outcome.intent);
  assert.equal(internal.uiEventSeq, 1);

  const observed = runtime.observe({ viewMode: 'full' }, 500);
  const seen = (observed.uiEvents ?? []).filter((event) => event.action === 'intent');
  assert.equal(seen.length, 1);
  const intent = seen[0] as AmbientTypingIntentEvent;
  assert.equal(intent.kind, 'intent');
  assert.deepEqual(intent.data, { intent: 'ambient_typing', text: 'ab', source: 'blank_desktop_typing' });
  await runtime.stop();
  assert.equal(runtime.ambientDesktopLauncher?.state, 'idle', 'runtime stop resets any in-flight typing capture');
  assert.equal(runtime.ambientDesktopLauncher?.text, '');
});

test('ambient launcher accepts options and stays fail-closed (zero-swallow) on editable, secure, IME and malformed input', async () => {
  const runtime = new NewtypeRuntime({ ambientDesktopLauncher: { maxBufferChars: 4, idleTimeoutMs: 500 } });
  await runtime.start();
  let outcome = runtime.dispatchAmbientDesktopEvent({
    type: 'focus', focus: { kind: 'editable', focusKey: 'editor' }, tsMs: 1,
  });
  assert.equal(outcome?.swallow, false);
  outcome = runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'x', text: 'x', tsMs: 2 });
  assert.equal(outcome?.swallow, false, 'editable focus passes the key through');
  assert.equal(outcome?.intent, null);
  outcome = runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'Enter', tsMs: 3 });
  assert.equal(outcome?.intent, null);

  runtime.dispatchAmbientDesktopEvent({
    type: 'focus', focus: { kind: 'secure_input', focusKey: 'password' }, tsMs: 4,
  });
  outcome = runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'p', text: 'p', tsMs: 5 });
  assert.equal(outcome?.swallow, false, 'secure input passes the key through');

  runtime.dispatchAmbientDesktopEvent({ type: 'focus', focus: BLANK, tsMs: 6 });
  runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'a', text: 'a', tsMs: 7 });
  outcome = runtime.dispatchAmbientDesktopEvent({ type: 'composition', active: true, tsMs: 8 });
  assert.equal(outcome?.resetReason, 'ime-composition');
  assert.equal(outcome?.state, 'idle');
  outcome = runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'i', text: 'i', imeComposing: true, tsMs: 9 });
  assert.equal(outcome?.swallow, false, 'IME-composing keys pass through');
  assert.equal(outcome?.intent, null);

  runtime.dispatchAmbientDesktopEvent({ type: 'focus', focus: BLANK, tsMs: 10 });
  const truncated = runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'abcd', text: 'abcd', tsMs: 11 });
  assert.equal(truncated?.truncated, false);
  const overflow = runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'e', text: 'e', tsMs: 12 });
  assert.equal(overflow?.truncated, true);
  assert.equal(runtime.ambientDesktopLauncher?.text, 'abcd');
  outcome = runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'Escape', tsMs: 13 });
  assert.equal(outcome?.resetReason, 'escape');
  assert.equal(outcome?.swallow, false);
  assert.equal(runtime.ambientDesktopLauncher?.text, '');

  const invalid = runtime.dispatchAmbientDesktopEvent({
    type: 'key', key: 'z', tsMs: Number.NaN,
  } as AmbientDesktopLauncherEvent);
  assert.equal(invalid?.swallow, false, 'malformed timestamp fails closed');
  assert.equal(invalid?.intent, null);
  assert.equal(invalid?.state, 'idle');
  const nullEvent = runtime.dispatchAmbientDesktopEvent(null as unknown as AmbientDesktopLauncherEvent);
  assert.equal(nullEvent?.swallow, false);
  assert.equal(nullEvent?.intent, null);

  const internal = internals(runtime);
  assert.equal(internal.uiEvents.length, 0, 'no unsafe or malformed path emits an ambient intent');
  assert.equal(internal.uiEventSeq, 0);
  await runtime.stop();
});

test('valid citation_focus envelope passes the fail-closed gate into observe untouched', async () => {
  const runtime = new NewtypeRuntime();
  await runtime.start();
  const envelope = hostCitationEnvelope();
  runtime.ingestUiEvents([envelope as unknown as UiEvent]);
  const internal = internals(runtime);
  assert.equal(internal.uiEvents.length, 1);
  assert.equal(internal.uiEvents[0], envelope, 'valid citation focus envelope is passed through by identity');
  assert.equal(internal.uiEventSeq, 1);
  assert.deepEqual(normalizeCitationFocusEvent(envelope), {
    event: 'citation_focus', documentId: 'doc-17', page: 3, bbox: BBOX,
  });
  const observed = runtime.observe({ viewMode: 'full' }, envelope.tsMs as number);
  const seen = (observed.uiEvents ?? []).find((event) => event.action === 'citation_focus');
  assert.ok(seen);
  assert.equal((seen as unknown as Record<string, unknown>).documentId, 'doc-17');
  assert.equal((seen as unknown as Record<string, unknown>).page, 3);
  await runtime.stop();
});

test('malformed or conflicting citation_focus payloads are dropped silently without pollution', async () => {
  const runtime = new NewtypeRuntime();
  await runtime.start();
  const internal = internals(runtime);
  const invalid: unknown[] = [
    { cardId: 'c', action: 'citation_focus', tsMs: 100 },
    { cardId: 'c', action: 'citation_focus', documentId: 'doc', page: 0, bbox: BBOX, tsMs: 100 },
    { cardId: 'c', action: 'citation_focus', documentId: 'doc', page: 1, bbox: { x: 0, y: 0, width: Number.NaN, height: 1 }, tsMs: 100 },
    { cardId: 'c', action: 'citation_focus', documentId: 'doc', page: 1, bbox: BBOX, data: { event: 'citation_focus', documentId: 'other', page: 1, bbox: BBOX }, tsMs: 100 },
    { cardId: 'c', action: 'quiz_submit', event: 'citation_focus', documentId: 'doc', page: 1, bbox: BBOX, tsMs: 100 },
    { cardId: 'c', action: 'citation_focus', data: '{not-json', tsMs: 100 },
  ];
  for (const bad of invalid) {
    assert.doesNotThrow(() => runtime.ingestUiEvents([bad as UiEvent]));
  }
  assert.equal(internal.uiEvents.length, 0, 'invalid citation events never enter the observe ring');
  assert.equal(internal.uiEventSeq, 0, 'dropped payloads never bump the UI-event sequence');
  const observedEmpty = runtime.observe({ viewMode: 'full' }, 200);
  assert.equal((observedEmpty.uiEvents ?? []).length, 0);

  // A mixed batch keeps unrelated events and a valid citation envelope in order.
  const valid = hostCitationEnvelope({ tsMs: 300 });
  const ordinary = { cardId: 'c2', action: 'some_action', tsMs: 301 } as UiEvent;
  runtime.ingestUiEvents([invalid[0] as UiEvent, ordinary, valid as unknown as UiEvent]);
  assert.equal(internal.uiEvents.length, 2);
  assert.equal(internal.uiEventSeq, 2);
  assert.equal(internal.uiEvents[0], ordinary);
  assert.equal(internal.uiEvents[1], valid);
  await runtime.stop();
});
