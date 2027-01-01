import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NewtypeRuntime,
  StaleNodeError,
  validateLivingNodeWire,
  validateWebTextInjectionCommand,
  type SceneCandidate,
  type WebPageSnapshot,
} from '../src/index.js';
import {
  WebMv3Bridge,
  WebMv3BridgeError,
  WebMv3ProtocolError,
  WebMv3HostIngestor,
  createWebMv3RuntimeBridge,
  type WebMv3BridgeUpdate,
} from '../src/web-mv3/index.js';
import { TEST_LAYOUT, TEST_LAYOUT_OFFSET, makeBlock, makeSnapshot } from './web-mv3-fixture.js';

const DOC = 'web:7:doc-1';
const nodeId = (ref: string, documentKey = DOC) => 'dom:' + documentKey + ':' + ref;

test('web-mv3 bridge: snapshot/delta lifecycle, monotonic epochs and document replacement', () => {
  const updates: WebMv3BridgeUpdate[] = [];
  const bridge = new WebMv3Bridge({ layout: TEST_LAYOUT_OFFSET, onUpdate: (u) => updates.push(u) });
  const first = bridge.ingest(makeSnapshot({
    blocks: [
      makeBlock({ ref: 'w1', text: 'one' }),
      makeBlock({ ref: 'w2', selector: '#two', text: 'two' }),
    ],
  }));
  assert.equal(first.source, 'snapshot');
  assert.equal(first.documentChanged, true);
  assert.equal(first.revision, 1);
  assert.equal(first.nodes.length, 2);
  assert.equal(first.candidates.length, 2);
  assert.equal(first.nodes[0]?.nodeId, nodeId('w1'));
  assert.equal(bridge.snapshot?.epoch, 1);

  const second = bridge.ingest({
    kind: 'delta', protocol: 'newtype.web-mv3', version: 1, tabId: 7, documentKey: DOC, epoch: 2,
    removed: ['w2'],
    updated: [{ ref: 'w1', patch: { text: 'one changed' } }],
    added: [makeBlock({ ref: 'w3', selector: '#three', text: 'three' })],
    scrollY: 80,
  });
  assert.equal(second.source, 'delta');
  assert.equal(second.documentChanged, false);
  assert.equal(second.revision, 2);
  assert.deepEqual(second.nodes.map((n) => n.nodeId), [nodeId('w1'), nodeId('w3')]);
  assert.equal(second.nodes[0]?.epoch, 2);
  assert.equal(second.nodes[0]?.pinnedSpans?.[0]?.quoteExact, 'one changed');
  assert.equal(second.snapshot.scrollY, 80);
  assert.equal(updates.length, 2);

  const stale = bridge.ingest.bind(bridge);
  assert.throws(
    () => stale({ kind: 'delta', protocol: 'newtype.web-mv3', version: 1, tabId: 7, documentKey: DOC, epoch: 2 }),
    (err: unknown) => err instanceof WebMv3ProtocolError && err.code === 'WEB_MV3_STALE_EPOCH',
  );
  assert.equal(bridge.snapshot?.epoch, 2);
  assert.equal(updates.length, 2);

  // New documentKey starts a fresh document generation (epoch may restart at 1).
  const replaced = bridge.ingest(makeSnapshot({ documentKey: 'web:7:doc-2', epoch: 1, blocks: [makeBlock({ ref: 'x1' })] }));
  assert.equal(replaced.documentChanged, true);
  assert.equal(replaced.revision, 3);
  assert.deepEqual(replaced.nodes.map((n) => n.nodeId), [nodeId('x1', 'web:7:doc-2')]);
  assert.equal(bridge.documentKey, 'web:7:doc-2');

  // After reset a delta without a base snapshot is rejected.
  bridge.reset();
  assert.equal(bridge.snapshot, null);
  assert.throws(
    () => bridge.ingest({ kind: 'delta', protocol: 'newtype.web-mv3', version: 1, tabId: 7, documentKey: DOC, epoch: 3 }),
    (err: unknown) => err instanceof WebMv3ProtocolError && err.code === 'WEB_MV3_INVALID_DELTA',
  );
});

test('web-mv3 bridge: planTextInjection is epoch-guarded and only targets native editable blocks', () => {
  const bridge = new WebMv3Bridge({ layout: TEST_LAYOUT });
  bridge.ingest(makeSnapshot({
    blocks: [
      makeBlock({ ref: 'plain', text: 'just text' }),
      makeBlock({ ref: 'field', selector: '#field', text: 'Old value', editable: true, tagName: 'input' }),
      makeBlock({ ref: 'pw', selector: '#pw', text: '', password: true, editable: true, tagName: 'input' }),
    ],
  }));
  const command = bridge.planTextInjection({ nodeId: nodeId('field'), expectedEpoch: 1 }, 'New value');
  assert.equal(command.kind, 'applyText');
  assert.equal(command.requestId, 'web-mv3-cmd-1');
  assert.equal(command.ref, 'field');
  assert.equal(command.selector, '#field');
  assert.equal(command.expectedText, 'Old value');
  assert.equal(command.text, 'New value');
  assert.equal(command.epoch, 1);
  assert.doesNotThrow(() => validateWebTextInjectionCommand(command));

  assert.throws(
    () => bridge.planTextInjection({ nodeId: nodeId('field'), expectedEpoch: 0 }, 'x'),
    (err: unknown) => err instanceof StaleNodeError && err.expectedEpoch === 0 && err.currentEpoch === 1 && err.latestRev === 1,
  );
  assert.throws(
    () => bridge.planTextInjection({ nodeId: nodeId('field'), expectedEpoch: 2 }, 'x'),
    (err: unknown) => err instanceof StaleNodeError,
  );
  assert.throws(
    () => bridge.planTextInjection({ nodeId: nodeId('plain'), expectedEpoch: 1 }, 'x'),
    (err: unknown) => err instanceof WebMv3BridgeError && err.code === 'WEB_MV3_NOT_WRITABLE',
  );
  assert.throws(
    () => bridge.planTextInjection({ nodeId: nodeId('pw'), expectedEpoch: 1 }, 'x'),
    (err: unknown) => err instanceof WebMv3BridgeError && err.code === 'WEB_MV3_NOT_WRITABLE',
  );
  assert.throws(
    () => bridge.planTextInjection({ nodeId: nodeId('missing'), expectedEpoch: 1 }, 'x'),
    (err: unknown) => err instanceof WebMv3BridgeError && err.code === 'WEB_MV3_TARGET_NOT_FOUND',
  );
  assert.throws(
    () => bridge.planTextInjection({ nodeId: nodeId('field'), expectedEpoch: 1 }, ''),
    (err: unknown) => err instanceof WebMv3BridgeError && err.code === 'WEB_MV3_EMPTY_TEXT',
  );
  assert.throws(() => bridge.planTextInjection({ nodeId: nodeId('field'), expectedEpoch: 1 }, 'x'.repeat(32769)), RangeError);

  // Epoch bump makes earlier targets stale; the next command carries the new epoch.
  bridge.ingest({ kind: 'delta', protocol: 'newtype.web-mv3', version: 1, tabId: 7, documentKey: DOC, epoch: 2, title: 'new title' });
  assert.throws(() => bridge.planTextInjection({ nodeId: nodeId('field'), expectedEpoch: 1 }, 'x'), StaleNodeError);
  const next = bridge.planTextInjection({ nodeId: nodeId('field'), expectedEpoch: 2 }, 'Newest');
  assert.equal(next.epoch, 2);
  assert.equal(next.requestId, 'web-mv3-cmd-2');
  assert.equal(next.expectedText, 'Old value');
});

test('web-mv3 host ingestion: updates runtime scene candidates, epoch registry and removedIds via public API', async () => {
  const runtime = new NewtypeRuntime({ bareObserveDesktopProbe: null });
  await runtime.start();
  try {
    const { bridge, ingestor } = createWebMv3RuntimeBridge({ runtime, layout: TEST_LAYOUT_OFFSET });
    const initial = bridge.ingest(makeSnapshot({
      epoch: 1,
      blocks: [
        makeBlock({ ref: 'w1', text: 'first block' }),
        makeBlock({ ref: 'w2', selector: '#two', text: 'second block', editable: true }),
      ],
    }));
    assert.equal(ingestor.knownNodeCount, 2);
    assert.equal(initial.nodes.length, 2);
    assert.deepEqual(
      (runtime.latestSceneCandidates() as readonly SceneCandidate[]).map((c) => c.id),
      [nodeId('w1'), nodeId('w2')],
    );
    // Epoch registration enables the existing E_STALE_NODE guard for web node ids.
    assert.doesNotThrow(() => runtime.verifyNodeTarget({ nodeId: nodeId('w1'), expectedEpoch: 1 }));
    assert.throws(() => runtime.verifyNodeTarget({ nodeId: nodeId('w1'), expectedEpoch: 0 }), StaleNodeError);

    const observed = runtime.observe({ viewMode: 'full' }, Date.now() + 5);
    const objects = observed.spatialObjects as readonly { objectId?: string }[];
    assert.ok(objects.some((object) => object.objectId === nodeId('w1')), 'web node must appear in observe.spatialObjects');
    assert.ok(objects.some((object) => object.objectId === nodeId('w2')));

    const revBefore = runtime.stateRevision;
    const removed = bridge.ingest({
      kind: 'delta', protocol: 'newtype.web-mv3', version: 1, tabId: 7, documentKey: DOC, epoch: 2,
      removed: ['w2'],
      updated: [{ ref: 'w1', patch: { text: 'first block v2' } }],
    });
    assert.deepEqual(removed.nodes.map((n) => n.nodeId), [nodeId('w1')]);
    assert.equal(ingestor.knownNodeCount, 1);
    const afterRemoval = runtime.observe({ viewMode: 'spotlight', sinceRev: revBefore }, Date.now() + 10);
    assert.ok(afterRemoval.removedIds?.includes(nodeId('w2')), 'vanished web node surfaces in removedIds');
    assert.ok((runtime.latestSceneCandidates() as readonly SceneCandidate[]).every((c) => !c.id.endsWith(':w2')));
  } finally {
    await runtime.stop();
  }
});
