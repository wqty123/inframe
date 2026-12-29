import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AMBIENT_TYPING_FOCUS_KINDS,
  AMBIENT_TYPING_IPC_METHODS,
  METHOD_AMBIENT_TYPING_SET_ENABLED,
  METHOD_AMBIENT_TYPING_SET_FOCUS,
  METHOD_AMBIENT_TYPING_STATUS,
  buildSetAmbientTypingEnabledParams,
  buildSetAmbientTypingFocusParams,
  isAmbientTypingFocusKind,
  normalizeAmbientTypingStatus,
  type AmbientTypingStatus,
} from '../src/ambient-typing-wire.js';
import { UNIVERSAL_MCP_TOOL_NAMES } from '../src/mcp-transport.js';

const DEFAULT_STATUS: AmbientTypingStatus = {
  enabled: false,
  armed: false,
  focusKind: null,
  imeComposing: false,
  capturing: false,
  bufferedChars: 0,
};

test('ambient typing wire contract mirrors Rust PR265 method names and keeps 4 MCP primitives', () => {
  assert.equal(METHOD_AMBIENT_TYPING_STATUS, 'layer1.ambientTyping.status');
  assert.equal(METHOD_AMBIENT_TYPING_SET_ENABLED, 'layer1.ambientTyping.setEnabled');
  assert.equal(METHOD_AMBIENT_TYPING_SET_FOCUS, 'layer1.ambientTyping.setFocus');
  assert.deepEqual(AMBIENT_TYPING_IPC_METHODS, {
    status: 'layer1.ambientTyping.status',
    setEnabled: 'layer1.ambientTyping.setEnabled',
    setFocus: 'layer1.ambientTyping.setFocus',
  });
  assert.deepEqual([...AMBIENT_TYPING_FOCUS_KINDS], [
    'blank_desktop', 'editable', 'secure_input', 'window', 'unknown',
  ]);
  for (const kind of AMBIENT_TYPING_FOCUS_KINDS) assert.equal(isAmbientTypingFocusKind(kind), true);
  for (const value of ['', 'blank', 'blank_desktop ', 'BLANK_DESKTOP', 'unknown\u0000', null, 1]) {
    assert.equal(isAmbientTypingFocusKind(value), false, String(value));
  }
  assert.deepEqual([...UNIVERSAL_MCP_TOOL_NAMES], [
    'inframe.observe', 'inframe.paint', 'inframe.act', 'inframe.recall',
  ]);
  assert.equal(UNIVERSAL_MCP_TOOL_NAMES.length, 4);
});

test('normalizes the default disabled/disarmed snapshot without inventing state', () => {
  const normalized = normalizeAmbientTypingStatus({ ...DEFAULT_STATUS });
  assert.deepEqual(normalized, DEFAULT_STATUS);
  assert.notEqual(normalized, DEFAULT_STATUS);
  assert.equal('focusKey' in (normalized ?? {}), false);
  // Unknown extra fields are ignored (serde parity), known fields are projected fresh.
  const withExtra = normalizeAmbientTypingStatus({ ...DEFAULT_STATUS, futureField: 'ignored' });
  assert.deepEqual(withExtra, DEFAULT_STATUS);
  assert.deepEqual(Object.keys(withExtra ?? {}), [
    'enabled', 'armed', 'focusKind', 'imeComposing', 'capturing', 'bufferedChars',
  ]);
  const withUndefinedKey = normalizeAmbientTypingStatus({ ...DEFAULT_STATUS, focusKey: undefined });
  assert.deepEqual(withUndefinedKey, DEFAULT_STATUS);
  const enabled = normalizeAmbientTypingStatus({
    ...DEFAULT_STATUS, enabled: true, armed: true, focusKind: 'blank_desktop', focusKey: 7,
  });
  assert.deepEqual(enabled, {
    enabled: true, armed: true, focusKind: 'blank_desktop', focusKey: 7,
    imeComposing: false, capturing: false, bufferedChars: 0,
  });
});

test('all five focus kinds roundtrip through the focus builder and status normalizer', () => {
  for (const statusKind of AMBIENT_TYPING_FOCUS_KINDS) {
    const built = buildSetAmbientTypingFocusParams({ kind: statusKind, focusKey: 42, imeComposing: false });
    assert.deepEqual(built, { kind: statusKind, focusKey: 42, imeComposing: false });
    assert.ok(built);
    const status = normalizeAmbientTypingStatus({
      enabled: true,
      armed: statusKind === 'blank_desktop',
      focusKind: built.kind,
      focusKey: built.focusKey,
      imeComposing: built.imeComposing,
      capturing: statusKind === 'blank_desktop',
      bufferedChars: statusKind === 'blank_desktop' ? 3 : 0,
    });
    assert.ok(status, statusKind);
    assert.equal(status.focusKind, statusKind);
    assert.equal(status.focusKey, 42);
    assert.equal(status.imeComposing, false);
  }
  assert.deepEqual(buildSetAmbientTypingFocusParams({ kind: 'editable' }), {
    kind: 'editable', imeComposing: false,
  });
  assert.deepEqual(buildSetAmbientTypingFocusParams({ kind: 'window', imeComposing: true }), {
    kind: 'window', imeComposing: true,
  });
  for (const flag of [true, false]) {
    assert.deepEqual(
      buildSetAmbientTypingFocusParams({ kind: 'blank_desktop', focusKey: 0, imeComposing: flag }),
      { kind: 'blank_desktop', focusKey: 0, imeComposing: flag },
    );
    assert.deepEqual(
      buildSetAmbientTypingFocusParams({ kind: 'blank_desktop', focusKey: Number.MAX_SAFE_INTEGER }),
      { kind: 'blank_desktop', focusKey: Number.MAX_SAFE_INTEGER, imeComposing: false },
    );
  }
  for (const kind of AMBIENT_TYPING_FOCUS_KINDS) {
    assert.ok(normalizeAmbientTypingStatus({
      enabled: false, armed: false, focusKind: kind, imeComposing: false, capturing: false, bufferedChars: 0,
    }));
  }
  assert.ok(normalizeAmbientTypingStatus({ ...DEFAULT_STATUS, focusKind: null }));
});

test('setEnabled param builder accepts strict booleans and fails closed otherwise', () => {
  assert.deepEqual(buildSetAmbientTypingEnabledParams(true), { enabled: true });
  assert.deepEqual(buildSetAmbientTypingEnabledParams(false), { enabled: false });
  assert.deepEqual(buildSetAmbientTypingEnabledParams({ enabled: true }), { enabled: true });
  assert.deepEqual(buildSetAmbientTypingEnabledParams({ enabled: false }), { enabled: false });
  const invalid: unknown[] = [
    undefined, null, 0, 1, '', 'true', 'false', {}, [], { enabled: undefined },
    { enabled: 'true' }, { enabled: 1 }, { enabled: 0 }, { enabled: null },
  ];
  for (const value of invalid) {
    assert.equal(buildSetAmbientTypingEnabledParams(value), null, `expected null for ${String(value)}`);
  }
  const hostile = {};
  Object.defineProperty(hostile, 'enabled', { get(): boolean { throw new Error('hostile getter'); } });
  assert.equal(buildSetAmbientTypingEnabledParams(hostile), null);
});

test('setFocus param builder rejects unknown enum, bad focusKey, control chars and wrong types', () => {
  const badKinds: unknown[] = [
    undefined, null, '', 'blank', 'blank_desktop ', 'BLANK_DESKTOP', 'BLANK', 'blank-desktop',
    'unknown\u0000', '\u0000blank_desktop', 'blank_desktop\n', 1, true, {}, [],
  ];
  for (const kind of badKinds) {
    assert.equal(buildSetAmbientTypingFocusParams({ kind }), null, `kind ${String(kind)}`);
  }
  for (const focusKey of [
    -1, -Number.MAX_SAFE_INTEGER, 1.5, 0.1, Number.NaN, Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '7', '\u00007', null,
    true, {}, [], 1n,
  ]) {
    assert.equal(buildSetAmbientTypingFocusParams({ kind: 'blank_desktop', focusKey }), null, `focusKey ${String(focusKey)}`);
  }
  for (const imeComposing of ['true', 1, 0, null, {}, []]) {
    assert.equal(buildSetAmbientTypingFocusParams({ kind: 'blank_desktop', imeComposing }), null);
  }
  for (const value of [undefined, null, [], 'blank_desktop', true, 0, () => {}]) {
    assert.equal(buildSetAmbientTypingFocusParams(value), null);
  }
  const hostile = {};
  Object.defineProperty(hostile, 'kind', { get(): string { throw new Error('hostile kind'); } });
  assert.equal(buildSetAmbientTypingFocusParams(hostile), null);
  assert.equal(buildSetAmbientTypingFocusParams({}), null);
  assert.equal(buildSetAmbientTypingFocusParams({ kind: 'blank_desktop', extra: 'ignored' })?.kind, 'blank_desktop');
});

test('status normalizer rejects malformed shapes, bad booleans, unknown enums and out-of-range numbers', () => {
  const base = { ...DEFAULT_STATUS } as Record<string, unknown>;
  const badTopLevel: unknown[] = [undefined, null, [], 'status', 1, true, () => {}];
  for (const value of badTopLevel) assert.equal(normalizeAmbientTypingStatus(value), null);
  for (const field of ['enabled', 'armed', 'imeComposing', 'capturing']) {
    for (const bad of [undefined, null, 0, 1, 'true', 'false', {}, []]) {
      assert.equal(normalizeAmbientTypingStatus({ ...base, [field]: bad }), null, `${field} ${String(bad)}`);
    }
    const missing = { ...base }; delete missing[field];
    assert.equal(normalizeAmbientTypingStatus(missing), null, `${field} missing`);
  }
  for (const bad of [undefined, 'blank', 'window ', 'BLANK_DESKTOP', 'unknown\u0000', '\u0000window', '', 1, true, {}, []]) {
    assert.equal(normalizeAmbientTypingStatus({ ...base, focusKind: bad }), null, `focusKind ${String(bad)}`);
  }
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '7', '\u00007', null, true, {}, []]) {
    assert.equal(normalizeAmbientTypingStatus({ ...base, focusKey: bad }), null, `focusKey ${String(bad)}`);
  }
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0x1_0000_0000, '0', null, true, {}, []]) {
    assert.equal(normalizeAmbientTypingStatus({ ...base, bufferedChars: bad }), null, `bufferedChars ${String(bad)}`);
  }
  assert.ok(normalizeAmbientTypingStatus({ ...base, focusKey: 0 }));
  assert.ok(normalizeAmbientTypingStatus({ ...base, focusKey: Number.MAX_SAFE_INTEGER }));
  assert.ok(normalizeAmbientTypingStatus({ ...base, bufferedChars: 0xffff_ffff }));
  const hostile = {};
  Object.defineProperty(hostile, 'enabled', { get(): boolean { throw new Error('hostile status'); } });
  assert.equal(normalizeAmbientTypingStatus(hostile), null);
});

test('wire contract is pure, deterministic, non-mutating and synchronous', () => {
  const raw = Object.freeze({
    ...DEFAULT_STATUS,
    focusKey: 9,
    focusKind: 'blank_desktop',
    armed: true,
  });
  const snapshot = JSON.stringify(raw);
  const first = normalizeAmbientTypingStatus(raw);
  const second = normalizeAmbientTypingStatus(raw);
  assert.deepEqual(first, second);
  assert.notEqual(first, raw);
  assert.equal(JSON.stringify(raw), snapshot);
  assert.equal(typeof (first as unknown as { then?: unknown } | null)?.then, 'undefined');
  const focusInput = Object.freeze({ kind: 'blank_desktop' as const, focusKey: 3 });
  const a = buildSetAmbientTypingFocusParams(focusInput);
  const b = buildSetAmbientTypingFocusParams(focusInput);
  assert.deepEqual(a, b);
  assert.notEqual(a, focusInput);
  const started = performance.now();
  for (let i = 0; i < 2000; i += 1) {
    assert.ok(normalizeAmbientTypingStatus(raw));
    assert.ok(buildSetAmbientTypingFocusParams(focusInput));
    assert.ok(buildSetAmbientTypingEnabledParams(true));
  }
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 500, `wire validation took ${elapsed}ms for 2000 iterations`);
});
