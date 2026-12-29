import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BackgroundJobTracker,
  buildSetAmbientTypingFocusParams,
  normalizeAmbientTypingStatus,
  normalizeCitationFocusBBox,
  normalizeCitationFocusEvent,
  type AmbientTypingStatus,
} from '../src/index.js';

const BBOX = { x: 1, y: 2, width: 3, height: 4 };
const DEFAULT_STATUS: AmbientTypingStatus = {
  enabled: false, armed: false, focusKind: null, imeComposing: false, capturing: false, bufferedChars: 0,
};

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test('BackgroundJobTracker settles cyclic, BigInt and throwing-toJSON rejections instead of waiting for SLA_TIMEOUT', async () => {
  const tracker = new BackgroundJobTracker({ hardSlaMs: 10_000 });
  try {
    const circular: Record<string, unknown> = { code: 'E_CIRCULAR' };
    circular.self = circular;
    const circularId = tracker.adopt(Promise.reject(circular), { timeoutMs: 10_000 });
    await nextTurn();
    const circularJob = tracker.get(circularId);
    assert.equal(circularJob?.status, 'failed', 'cyclic rejection must settle immediately, not time out');
    assert.equal(circularJob?.errorCode, 'E_CIRCULAR');
    assert.equal(typeof circularJob?.error, 'string');
    assert.ok((circularJob?.error ?? '').length > 0);

    const bigintId = tracker.adopt(Promise.reject({ code: 'E_BIGINT', count: BigInt(1) }), { timeoutMs: 10_000 });
    await nextTurn();
    const bigintJob = tracker.get(bigintId);
    assert.equal(bigintJob?.status, 'failed', 'BigInt rejection must settle immediately');
    assert.equal(bigintJob?.errorCode, 'E_BIGINT');
    assert.equal(typeof bigintJob?.error, 'string');

    const throwingToJson = { code: 'E_TOJSON', toJSON(): never { throw new Error('cannot serialize'); } };
    const toJsonId = tracker.adopt(Promise.reject(throwingToJson), { timeoutMs: 10_000 });
    await nextTurn();
    const toJsonJob = tracker.get(toJsonId);
    assert.equal(toJsonJob?.status, 'failed');
    assert.equal(toJsonJob?.errorCode, 'E_TOJSON');

    // Normal rejection detail behavior is preserved.
    const normalId = tracker.adopt(Promise.reject(Object.assign(new Error('driver exploded'), { code: 'ACTION_FAILED' })), { timeoutMs: 10_000 });
    await nextTurn();
    const normalJob = tracker.get(normalId);
    assert.equal(normalJob?.status, 'failed');
    assert.equal(normalJob?.error, 'driver exploded');
    assert.equal(normalJob?.errorCode, 'ACTION_FAILED');
  } finally {
    tracker.dispose();
  }
});

test('normalizeCitationFocusBBox accepts agreeing aliases but fails closed on conflicts or malformed aliases', () => {
  assert.deepEqual(normalizeCitationFocusBBox({ left: 1, top: 2, width: 3, height: 4 }), { x: 1, y: 2, width: 3, height: 4 });
  assert.deepEqual(normalizeCitationFocusBBox({ x: 1, y: 2, w: 3, h: 4 }), { x: 1, y: 2, width: 3, height: 4 });
  assert.deepEqual(normalizeCitationFocusBBox({ left: 1, y: 2, width: 3, h: 4 }), { x: 1, y: 2, width: 3, height: 4 });
  assert.deepEqual(normalizeCitationFocusBBox({ x: 1, left: 1, y: 2, top: 2, width: 3, w: 3, height: 4, h: 4 }), BBOX);

  const conflicts: Array<Record<string, unknown>> = [
    { x: 1, left: 2, y: 2, width: 3, height: 4 },
    { x: 1, y: 2, top: 3, width: 3, height: 4 },
    { x: 1, y: 2, width: 3, w: 4, height: 4 },
    { x: 1, y: 2, width: 3, height: 4, h: 5 },
    { x: 1, left: Number.NaN, y: 2, width: 3, height: 4 },
    { x: 1, y: 2, top: Number.POSITIVE_INFINITY, width: 3, height: 4 },
    { x: 1, y: 2, width: 3, w: 0, height: 4 },
    { x: 1, y: 2, width: 3, height: 4, h: '4' },
    { x: 1, left: undefined, y: 2, width: 3, height: 4 },
    { x: 1, left: null, y: 2, width: 3, height: 4 },
    { x: Number.NaN, left: 1, y: 2, width: 3, height: 4 },
  ];
  for (const bbox of conflicts) {
    assert.equal(normalizeCitationFocusBBox(bbox), null, JSON.stringify(bbox));
  }
  assert.deepEqual(normalizeCitationFocusBBox({ x: 1, y: 2, width: 3, height: 4 }), BBOX);
  assert.deepEqual(normalizeCitationFocusBBox([1, 2, 3, 4]), { x: 1, y: 2, width: 3, height: 4 });

  // Whole-envelope gating also rejects a conflicting bbox alias and accepts an agreeing mirror.
  assert.equal(normalizeCitationFocusEvent({
    action: 'citation_focus', event: 'citation_focus', documentId: 'doc', page: 1,
    bbox: { x: 1, left: 2, y: 2, width: 3, height: 4 },
  }), null);
  assert.deepEqual(normalizeCitationFocusEvent({
    action: 'citation_focus', event: 'citation_focus', documentId: 'doc', page: 1,
    bbox: { x: 1, left: 1, y: 2, top: 2, width: 3, w: 3, height: 4, h: 4 },
  }), { event: 'citation_focus', documentId: 'doc', page: 1, bbox: { x: 1, y: 2, width: 3, height: 4 } });
});

test('ambient wire reads focusKey and imeComposing once (TOCTOU getters cannot flip validation)', () => {
  // normalizeAmbientTypingStatus: a getter returning valid then invalid was rejected by the old double read.
  let statusFocusReads = 0;
  const statusInput: Record<string, unknown> = { ...DEFAULT_STATUS, enabled: true, armed: true, focusKind: 'blank_desktop' };
  Object.defineProperty(statusInput, 'focusKey', {
    enumerable: true,
    get() { statusFocusReads += 1; return statusFocusReads === 1 ? 7 : -1; },
  });
  const normalized = normalizeAmbientTypingStatus(statusInput);
  assert.equal(statusFocusReads, 1, 'status focusKey must be read once');
  assert.deepEqual(normalized, { ...DEFAULT_STATUS, enabled: true, armed: true, focusKind: 'blank_desktop', focusKey: 7 });

  let badFocusReads = 0;
  const badStatusInput: Record<string, unknown> = { ...DEFAULT_STATUS, enabled: true, armed: true, focusKind: 'blank_desktop' };
  Object.defineProperty(badStatusInput, 'focusKey', {
    enumerable: true,
    get() { badFocusReads += 1; return badFocusReads === 1 ? -1 : 7; },
  });
  assert.equal(normalizeAmbientTypingStatus(badStatusInput), null);
  assert.equal(badFocusReads, 1, 'a bad first status focusKey read must not be rescued by a second read');

  let statusImeReads = 0;
  const statusIme: Record<string, unknown> = { ...DEFAULT_STATUS, enabled: true, armed: true, focusKind: 'blank_desktop' };
  delete statusIme.imeComposing;
  Object.defineProperty(statusIme, 'imeComposing', {
    enumerable: true,
    get() { statusImeReads += 1; return true; },
  });
  const imeStatus = normalizeAmbientTypingStatus(statusIme);
  assert.equal(imeStatus?.imeComposing, true);
  assert.equal(statusImeReads, 1, 'status imeComposing must be read once');

  // buildSetAmbientTypingFocusParams: focusKey getter flips from 42 to -1.
  let builderFocusReads = 0;
  const focusInput: Record<string, unknown> = { kind: 'blank_desktop', imeComposing: false };
  Object.defineProperty(focusInput, 'focusKey', {
    enumerable: true,
    get() { builderFocusReads += 1; return builderFocusReads === 1 ? 42 : -1; },
  });
  assert.deepEqual(buildSetAmbientTypingFocusParams(focusInput), { kind: 'blank_desktop', focusKey: 42, imeComposing: false });
  assert.equal(builderFocusReads, 1, 'focus builder focusKey must be read once');

  // imeComposing getter flips from true to the string 'yes'.
  let imeReads = 0;
  const imeInput: Record<string, unknown> = { kind: 'editable' };
  Object.defineProperty(imeInput, 'imeComposing', {
    enumerable: true,
    get() { imeReads += 1; return imeReads === 1 ? true : 'yes'; },
  });
  assert.deepEqual(buildSetAmbientTypingFocusParams(imeInput), { kind: 'editable', imeComposing: true });
  assert.equal(imeReads, 1, 'focus builder imeComposing must be read once');

  // A bad first imeComposing read is rejected, not rescued by the second read.
  let badImeReads = 0;
  const badImeInput: Record<string, unknown> = { kind: 'editable' };
  Object.defineProperty(badImeInput, 'imeComposing', {
    enumerable: true,
    get() { badImeReads += 1; return badImeReads === 1 ? 'yes' : true; },
  });
  assert.equal(buildSetAmbientTypingFocusParams(badImeInput), null);
  assert.equal(badImeReads, 1);

  // Boundary: 0 and Number.MAX_SAFE_INTEGER are accepted; MAX_SAFE_INTEGER + 1 is not.
  assert.equal(buildSetAmbientTypingFocusParams({ kind: 'window', focusKey: 0 })?.focusKey, 0);
  assert.equal(buildSetAmbientTypingFocusParams({ kind: 'window', focusKey: Number.MAX_SAFE_INTEGER })?.focusKey, Number.MAX_SAFE_INTEGER);
  assert.equal(buildSetAmbientTypingFocusParams({ kind: 'window', focusKey: Number.MAX_SAFE_INTEGER + 1 }), null);
  assert.equal(normalizeAmbientTypingStatus({ ...DEFAULT_STATUS, focusKey: 0 })?.focusKey, 0);
  assert.equal(normalizeAmbientTypingStatus({ ...DEFAULT_STATUS, focusKey: Number.MAX_SAFE_INTEGER })?.focusKey, Number.MAX_SAFE_INTEGER);
  assert.equal(normalizeAmbientTypingStatus({ ...DEFAULT_STATUS, focusKey: Number.MAX_SAFE_INTEGER + 1 }), null);
});
