import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WEB_MV3_MAX_BLOCKS,
  WEB_MV3_PROTOCOL,
  WEB_MV3_PROTOCOL_VERSION,
  WebMv3ProtocolError,
  applyWebSnapshotDelta,
  detectWebMv3DataMessage,
  parseWebMv3DataMessage,
  validateWebBlock,
  validateWebPageSnapshot,
  validateWebSnapshotDelta,
  validateWebTextInjectionCommand,
  validateWebTextInjectionResult,
  type WebMv3DataMessage,
  type WebPageSnapshot,
  type WebSnapshotDelta,
} from '../src/web-mv3/index.js';
import { makeBlock, makeSnapshot } from './web-mv3-fixture.js';

function codeOf(err: unknown): string | undefined {
  return err instanceof WebMv3ProtocolError ? err.code : undefined;
}

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected function to throw');
}

test('web-mv3 protocol: valid snapshot is validated, normalized and defensively copied', () => {
  const input = makeSnapshot({
    blocks: [
      makeBlock({ ref: 'w1', tagName: 'P', className: 'ignored' } as never),
      makeBlock({ ref: 'w2', selector: '#second', text: 'Second', tagName: 'h2', heading: 2 }),
    ],
    focusedRef: 'w2',
  });
  const before = JSON.stringify(input);
  const valid = validateWebPageSnapshot(input);
  assert.equal(valid.protocol, WEB_MV3_PROTOCOL);
  assert.equal(valid.version, WEB_MV3_PROTOCOL_VERSION);
  assert.equal(valid.blocks.length, 2);
  assert.equal(valid.blocks[0]?.tagName, 'p');
  assert.equal(valid.focusedRef, 'w2');
  assert.equal(JSON.stringify(input), before);
  // Mutating the validated copy must not touch the input object.
  (valid.blocks[0] as { text: string }).text = 'mutated';
  assert.equal(input.blocks[0]!.text, 'Hello web structure');
});

test('web-mv3 protocol: snapshot rejects wrong protocol, epoch, duplicate refs, bad rects and password text', () => {
  assert.equal(codeOf(thrown(() => validateWebPageSnapshot({ ...makeSnapshot(), protocol: 'other' }))), 'WEB_MV3_UNSUPPORTED_PROTOCOL');
  assert.equal(codeOf(thrown(() => validateWebPageSnapshot({ ...makeSnapshot(), version: 2 }))), 'WEB_MV3_UNSUPPORTED_PROTOCOL');
  assert.equal(codeOf(thrown(() => validateWebPageSnapshot(makeSnapshot({ epoch: -1 })))), 'WEB_MV3_INVALID_SNAPSHOT');
  assert.equal(codeOf(thrown(() => validateWebPageSnapshot(makeSnapshot({ epoch: 1.5 })))), 'WEB_MV3_INVALID_SNAPSHOT');
  assert.equal(codeOf(thrown(() => validateWebPageSnapshot(makeSnapshot({ epoch: 0x1_0000_0000_0000 })))), 'WEB_MV3_INVALID_SNAPSHOT');
  assert.equal(codeOf(thrown(() => validateWebPageSnapshot(makeSnapshot({ blocks: [makeBlock({ ref: 'dup' }), makeBlock({ ref: 'dup' })] })))), 'WEB_MV3_DUPLICATE_REF');
  assert.equal(codeOf(thrown(() => validateWebPageSnapshot(makeSnapshot({ blocks: [makeBlock({ rect: { x: 0, y: 0, width: -1, height: 1 } })] })))), 'WEB_MV3_INVALID_SNAPSHOT');
  assert.equal(codeOf(thrown(() => validateWebPageSnapshot(makeSnapshot({ blocks: [makeBlock({ rect: { x: 0, y: 0, width: Number.NaN, height: 1 } })] })))), 'WEB_MV3_INVALID_SNAPSHOT');
  assert.equal(codeOf(thrown(() => validateWebPageSnapshot(makeSnapshot({ focusedRef: 'missing' })))), 'WEB_MV3_INVALID_SNAPSHOT');
  assert.equal(codeOf(thrown(() => validateWebPageSnapshot(makeSnapshot({ blocks: [makeBlock({ heading: 7 })] })))), 'WEB_MV3_INVALID_SNAPSHOT');
  assert.equal(codeOf(thrown(() => validateWebPageSnapshot(makeSnapshot({ viewport: { width: 0, height: 10 } })))), 'WEB_MV3_INVALID_SNAPSHOT');
  assert.equal(codeOf(thrown(() => validateWebBlock(makeBlock({ password: true, text: 'secret' })))), 'WEB_MV3_INVALID_SNAPSHOT');
  // A password block with a cleared body is structurally valid and read-only.
  assert.equal(validateWebBlock(makeBlock({ password: true, text: '' })).password, true);
  assert.equal(codeOf(thrown(() => validateWebPageSnapshot(makeSnapshot({ blocks: [makeBlock({ text: 'a'.repeat(32769) })] })))), 'WEB_MV3_INVALID_SNAPSHOT');
  assert.equal(codeOf(thrown(() => validateWebPageSnapshot(makeSnapshot({ blocks: new Array(WEB_MV3_MAX_BLOCKS + 1).fill(makeBlock()) })))), 'WEB_MV3_TOO_MANY_BLOCKS');
});

test('web-mv3 protocol: delta merges added/updated/removed without mutating the previous snapshot', () => {
  const prev = makeSnapshot({
    blocks: [makeBlock({ ref: 'w1', text: 'one' }), makeBlock({ ref: 'w2', selector: '#two', text: 'two' })],
    focusedRef: 'w1',
  });
  const before = JSON.stringify(prev);
  const delta: WebSnapshotDelta = {
    kind: 'delta', protocol: WEB_MV3_PROTOCOL, version: 1, tabId: 7, documentKey: 'web:7:doc-1', epoch: 2,
    title: 'Updated title',
    scrollY: 120,
    viewport: { width: 1000, height: 500 },
    focusedRef: null,
    removed: ['w2'],
    updated: [
      { ref: 'w1', patch: { text: 'one updated', rect: { x: 110, y: 60, width: 400, height: 40 } } },
      { ref: 'ghost', patch: { text: 'ignored' } },
    ],
    added: [makeBlock({ ref: 'w3', selector: '#three', text: 'three' })],
  };
  const next = applyWebSnapshotDelta(prev, delta);
  assert.equal(next.epoch, 2);
  assert.equal(next.title, 'Updated title');
  assert.equal(next.scrollY, 120);
  assert.equal(next.focusedRef, undefined);
  assert.deepEqual(next.blocks.map((b) => b.ref), ['w1', 'w3']);
  assert.equal(next.blocks[0]?.text, 'one updated');
  assert.equal(next.blocks[0]?.rect.x, 110);
  assert.equal(JSON.stringify(prev), before);
  // update ordering: removed applied before added; update of w1 kept optional fields.
  assert.equal(next.blocks[0]?.selector, '#intro');
});

test('web-mv3 protocol: replaceAll drops old blocks; URL navigation requires replaceAll', () => {
  const prev = makeSnapshot({ blocks: [makeBlock({ ref: 'old' })] });
  const withoutReplace = {
    kind: 'delta' as const, protocol: WEB_MV3_PROTOCOL, version: 1 as const,
    tabId: 7, documentKey: 'web:7:doc-1', epoch: 2, url: 'https://example.test/next',
  };
  assert.equal(codeOf(thrown(() => applyWebSnapshotDelta(prev, withoutReplace))), 'WEB_MV3_DOCUMENT_CHANGED');

  const replace = applyWebSnapshotDelta(prev, {
    ...withoutReplace,
    replaceAll: true,
    added: [makeBlock({ ref: 'new', selector: '#new' })],
  });
  assert.equal(replace.url, 'https://example.test/next');
  assert.deepEqual(replace.blocks.map((b) => b.ref), ['new']);
});

test('web-mv3 protocol: stale epoch and document mismatch reject before mutating state', () => {
  const prev = makeSnapshot({ epoch: 5, blocks: [makeBlock({ ref: 'w1' })] });
  const stale: WebSnapshotDelta = {
    kind: 'delta', protocol: WEB_MV3_PROTOCOL, version: 1, tabId: 7, documentKey: 'web:7:doc-1', epoch: 5,
    removed: ['w1'],
  };
  assert.equal(codeOf(thrown(() => applyWebSnapshotDelta(prev, stale))), 'WEB_MV3_STALE_EPOCH');
  assert.equal(prev.blocks.length, 1);
  const mismatch = { ...stale, epoch: 6, documentKey: 'web:other:doc' };
  assert.equal(codeOf(thrown(() => applyWebSnapshotDelta(prev, mismatch))), 'WEB_MV3_DOCUMENT_MISMATCH');
  const otherTab = { ...stale, epoch: 6, tabId: 8 };
  assert.equal(codeOf(thrown(() => applyWebSnapshotDelta(prev, otherTab))), 'WEB_MV3_DOCUMENT_MISMATCH');
});

test('web-mv3 protocol: parse + detect validate snapshot and delta frames; malformed JSON is structured', () => {
  const snapshot = makeSnapshot();
  const parsed: WebMv3DataMessage = parseWebMv3DataMessage(JSON.stringify(snapshot));
  assert.equal(parsed.kind, 'snapshot');
  const delta = parseWebMv3DataMessage({
    kind: 'delta', protocol: WEB_MV3_PROTOCOL, version: 1, tabId: 7, documentKey: 'web:7:doc-1', epoch: 2,
  });
  assert.equal(delta.kind, 'delta');
  assert.equal(codeOf(thrown(() => parseWebMv3DataMessage('{nope'))), 'WEB_MV3_INVALID_MESSAGE');
  assert.equal(codeOf(thrown(() => detectWebMv3DataMessage({ kind: 'other' }))), 'WEB_MV3_INVALID_MESSAGE');
  assert.equal(codeOf(thrown(() => validateWebSnapshotDelta({ ...delta, kind: 'snapshot' }))), 'WEB_MV3_INVALID_DELTA');
});

test('web-mv3 protocol: injection command and acknowledgement validators are strict', () => {
  const command = {
    kind: 'applyText', protocol: WEB_MV3_PROTOCOL, version: 1,
    requestId: 'web-mv3-cmd-1', tabId: 7, documentKey: 'web:7:doc-1', epoch: 1,
    nodeId: 'dom:web:7:doc-1:w1', ref: 'w1', selector: '#intro',
    expectedText: 'Hello web structure', text: 'Bonjour',
  };
  assert.deepEqual(validateWebTextInjectionCommand(command).text, 'Bonjour');
  assert.equal(codeOf(thrown(() => validateWebTextInjectionCommand({ ...command, requestId: '' }))), 'WEB_MV3_INVALID_MESSAGE');
  assert.equal(codeOf(thrown(() => validateWebTextInjectionCommand({ ...command, kind: 'other' }))), 'WEB_MV3_INVALID_MESSAGE');
  assert.equal(codeOf(thrown(() => validateWebTextInjectionCommand({ ...command, text: 'x'.repeat(32769) }))), 'WEB_MV3_INVALID_MESSAGE');
  const ok = validateWebTextInjectionResult({
    kind: 'applyTextResult', protocol: WEB_MV3_PROTOCOL, version: 1, requestId: 'web-mv3-cmd-1', ok: true,
  });
  assert.equal(ok.ok, true);
  const failed = validateWebTextInjectionResult({
    kind: 'applyTextResult', protocol: WEB_MV3_PROTOCOL, version: 1, requestId: 'r', ok: false, code: 'E_STALE_NODE', message: 'stale',
  });
  assert.equal(failed.code, 'E_STALE_NODE');
  assert.equal(codeOf(thrown(() => validateWebTextInjectionResult({ kind: 'applyTextResult', protocol: WEB_MV3_PROTOCOL, version: 1, requestId: 'r', ok: 'yes' }))), 'WEB_MV3_INVALID_MESSAGE');
});