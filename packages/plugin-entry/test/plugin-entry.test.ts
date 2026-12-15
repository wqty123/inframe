import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AgentAdapter,
  CapabilityId,
  ContextBundle,
  IReversibleAction,
  PluginManifest,
  StreamEvent,
} from '@inframe/core-types';
import {
  InMemoryLedgerStore,
  SqliteLedgerStore,
  type LedgerEntry,
  type LedgerStore,
  type SpatialRecallRecord,
  type TransformCacheRecord,
} from '@inframe/ledger-store';
import { AgentBridge } from '@inframe/agent-bridge';
import {
  CORE_OPTIONAL_CAPABILITIES,
  CORE_REQUIRED_CAPABILITIES,
  DEFAULT_LEASE_TTL_MS,
  DEFAULT_PLUGIN_MANIFEST,
  InframePlugin,
  InframePluginError,
  validateManifest,
} from '../src/index.js';

function makeManifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    ...DEFAULT_PLUGIN_MANIFEST,
    capabilities: {
      required: [...DEFAULT_PLUGIN_MANIFEST.capabilities.required],
      optional: [...DEFAULT_PLUGIN_MANIFEST.capabilities.optional],
    },
    privacy: { ...DEFAULT_PLUGIN_MANIFEST.privacy },
    runtime: { ...DEFAULT_PLUGIN_MANIFEST.runtime },
    ...overrides,
  };
}

const VALIDATION_CTX = {
  sessionId: 'sess_1',
  hostToken: 'host_tok',
  now: 10_000,
  leaseTtlMs: 5_000,
};

type SpyLedger = LedgerStore & { events: LedgerEntry[]; recalls: Map<string, SpatialRecallRecord> };

function spyLedger(): SpyLedger {
  const inner = new InMemoryLedgerStore();
  const spy: SpyLedger = {
    events: [],
    recalls: new Map(),
    appendEvent(entry) {
      const saved = inner.appendEvent(entry);
      spy.events.push(saved);
      return saved;
    },
    upsertSpatialRecall(record) {
      spy.recalls.set(record.anchorFingerprint, record);
      inner.upsertSpatialRecall(record);
    },
    lookupSpatialRecall(fp) {
      return inner.lookupSpatialRecall(fp);
    },
    getCachedTransform(textHash: string, targetLang: string, policyId: string): TransformCacheRecord | null {
      return inner.getCachedTransform(textHash, targetLang, policyId);
    },
    putCachedTransform(record) {
      inner.putCachedTransform(record);
    },
    clearAll() {
      spy.events = [];
      spy.recalls.clear();
      inner.clearAll();
    },
  };
  return spy;
}

type ActionLog = string[];

function fakeAction(id: string, log: ActionLog, opts: { failRollback?: boolean } = {}): IReversibleAction {
  return {
    metadata: {
      actionId: id,
      kind: 'dom_text_replace',
      description: `action ${id}`,
      sessionId: 'sess_1',
      anchorFingerprint: `fp_${id}`,
    },
    async prepare() {
      log.push(`prepare:${id}`);
    },
    async commit() {
      log.push(`commit:${id}`);
      return { applied: id };
    },
    async rollback() {
      if (opts.failRollback) throw new Error(`rollback failed ${id}`);
      log.push(`rollback:${id}`);
    },
  };
}

const CTX: ContextBundle = {
  anchor: {
    handle: { kind: 'dom-node', surfaceId: 'tab-1', selector: '#price', generation: 3 },
    rect: { x: 100, y: 120, width: 160, height: 32 },
    fingerprint: 'https://shop.example/p#price',
  },
  text: '价格为 19.99 美元',
  weightedBlocks: [],
  app: { name: 'chrome', windowId: 'w1' },
  page: { url: 'https://shop.example/p', title: 'Product' },
  attention: { now: { x: 100, y: 120, width: 160, height: 32 }, confidence: 0.9 },
};

const DISPATCH_OPTS = { intent: 'translate', viewport: { width: 1280, height: 800 }, sampledBg: { r: 250, g: 250, b: 250 } };

// ------------------------------------------------------------------ manifest validation

test('validateManifest issues a lease granting required caps plus host-approved optional caps', () => {
  const result = validateManifest(makeManifest(), {
    ...VALIDATION_CTX,
    hostCapabilities: [...CORE_REQUIRED_CAPABILITIES, 'attention.gaze_stream', 'surface.text.dom_write'],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value.lease, {
    sessionId: 'sess_1',
    hostToken: 'host_tok',
    granted: [...CORE_REQUIRED_CAPABILITIES, 'attention.gaze_stream', 'surface.text.dom_write'],
    issuedAt: 10_000,
    expiresAt: 15_000,
  });
  assert.equal(result.value.manifest.id, 'inframe.screen-layer');
});

test('validateManifest defaults host capabilities to the required set and supports non-expiring leases', () => {
  const result = validateManifest(makeManifest(), { ...VALIDATION_CTX, leaseTtlMs: 0 });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value.lease.granted, [...CORE_REQUIRED_CAPABILITIES]);
  assert.equal(result.value.lease.expiresAt, Number.MAX_SAFE_INTEGER);
  for (const optional of CORE_OPTIONAL_CAPABILITIES) {
    assert.ok(!result.value.lease.granted.includes(optional));
  }
});

test('validateManifest fails closed with CAPABILITY_DENIED when required capabilities are missing', () => {
  const result = validateManifest(makeManifest(), {
    ...VALIDATION_CTX,
    hostCapabilities: ['surface.overlay.transparent', 'storage.local.sqlite', 'attention.gaze_stream'],
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error.code, 'CAPABILITY_DENIED');
  assert.deepEqual(result.error.details?.missing, ['input.hotkey.non_conflicting', 'agent.bridge.stream']);
  assert.equal(result.error.recoverable, false);
});

test('validateManifest rejects malformed manifests and non-private postures', () => {
  const cases: Array<[string, PluginManifest]> = [
    ['empty id', makeManifest({ id: '  ' })],
    ['empty version', makeManifest({ version: '' })],
    ['empty displayName', makeManifest({ displayName: '' })],
    ['wrong lifecycle', makeManifest({ runtime: { lifecycle: 'always_on' as never, entry: 'x.js' } })],
    ['empty entry', makeManifest({ runtime: { lifecycle: 'bound_to_agent', entry: '' } })],
    ['non-array capabilities', makeManifest({ capabilities: { required: 'nope' as never, optional: [] } })],
    [
      'duplicate required capability',
      makeManifest({ capabilities: { required: ['storage.local.sqlite', 'storage.local.sqlite'], optional: [] } }),
    ],
    ['telemetry enabled', makeManifest({ privacy: { ...DEFAULT_PLUGIN_MANIFEST.privacy, telemetry: 'basic' as never } })],
    [
      'attention not local-only',
      makeManifest({ privacy: { ...DEFAULT_PLUGIN_MANIFEST.privacy, attentionLocalOnly: false } }),
    ],
    [
      'indicator not always visible',
      makeManifest({ privacy: { ...DEFAULT_PLUGIN_MANIFEST.privacy, indicatorAlwaysVisibleWhenActive: false } }),
    ],
  ];
  for (const [label, manifest] of cases) {
    const result = validateManifest(manifest, {
      ...VALIDATION_CTX,
      hostCapabilities: [...CORE_REQUIRED_CAPABILITIES, ...CORE_OPTIONAL_CAPABILITIES],
    });
    assert.equal(result.ok, false, label);
    if (!result.ok) assert.equal(result.error.code, 'PLUGIN_MANIFEST_INVALID', label);
  }
});

test('the built-in manifest mirrors plugin.manifest.json', async () => {
  const { readFile } = await import('node:fs/promises');
  const raw = JSON.parse(await readFile(new URL('../../../../plugin.manifest.json', import.meta.url), 'utf8')) as PluginManifest;
  assert.deepEqual(DEFAULT_PLUGIN_MANIFEST.capabilities, raw.capabilities);
  assert.deepEqual(DEFAULT_PLUGIN_MANIFEST.privacy, raw.privacy);
  assert.equal(DEFAULT_PLUGIN_MANIFEST.runtime.lifecycle, raw.runtime.lifecycle);
  assert.equal(DEFAULT_PLUGIN_MANIFEST.id, raw.id);
});

// ------------------------------------------------------------------ lifecycle

test('start() validates, issues a lease and reaches ACTIVE; repeated start returns the same lease', () => {
  const plugin = new InframePlugin({ now: () => 1_000, sessionId: 'sess_fixed', hostToken: 'host_fixed' });
  assert.equal(plugin.getState(), 'STOPPED');
  assert.equal(plugin.getLease(), null);
  assert.equal(plugin.isLeaseValid(), false);

  const lease = plugin.start();
  assert.equal(plugin.getState(), 'ACTIVE');
  assert.deepEqual(lease, {
    sessionId: 'sess_fixed',
    hostToken: 'host_fixed',
    granted: [...CORE_REQUIRED_CAPABILITIES],
    issuedAt: 1_000,
    expiresAt: 1_000 + DEFAULT_LEASE_TTL_MS,
  });
  assert.equal(plugin.getLease(), lease);
  assert.equal(plugin.getSessionId(), 'sess_fixed');
  assert.equal(plugin.isLeaseValid(), true);
  assert.equal(plugin.hasCapability('surface.overlay.transparent'), true);
  assert.equal(plugin.hasCapability('attention.gaze_stream'), false);

  assert.equal(plugin.start('other'), lease, 'start on a running plugin is a no-op');
  assert.equal(plugin.getSessionId(), 'sess_fixed');
});

test('start() throws CAPABILITY_DENIED and stays STOPPED when the host withholds a required capability', () => {
  const plugin = new InframePlugin({
    hostCapabilities: ['surface.overlay.transparent', 'input.hotkey.non_conflicting'],
  });
  assert.throws(
    () => plugin.start('sess_x'),
    (err: unknown) =>
      err instanceof InframePluginError &&
      err.code === 'CAPABILITY_DENIED' &&
      /storage\.local\.sqlite, agent\.bridge\.stream/.test(err.message),
  );
  assert.equal(plugin.getState(), 'STOPPED');
  assert.equal(plugin.getLease(), null);

  // the same plugin can still start once the host grants everything
  const okPlugin = new InframePlugin({
    hostCapabilities: [...CORE_REQUIRED_CAPABILITIES, 'attention.hover_dwell'],
  });
  const lease = okPlugin.start('sess_ok');
  assert.equal(okPlugin.getState(), 'ACTIVE');
  assert.ok(lease.granted.includes('attention.hover_dwell'));
  assert.ok(!lease.granted.includes('attention.gaze_stream'));
});

test('start() rejects a manifest that is not privacy-preserving', () => {
  const plugin = new InframePlugin({
    manifest: makeManifest({ privacy: { ...DEFAULT_PLUGIN_MANIFEST.privacy, telemetry: 'session' as never } }),
  });
  assert.throws(
    () => plugin.start('s'),
    (err: unknown) => err instanceof InframePluginError && err.code === 'PLUGIN_MANIFEST_INVALID',
  );
  assert.equal(plugin.getState(), 'STOPPED');
});

test('pause/resume toggle triggers without losing state; resume refuses an expired lease', () => {
  let clock = 1_000;
  const plugin = new InframePlugin({ now: () => clock, leaseTtlMs: 500, sessionId: 's', hostToken: 'h' });
  plugin.start();
  plugin.pause();
  assert.equal(plugin.getState(), 'PAUSED');
  assert.equal(plugin.triggerRouter.isPaused(), true);
  plugin.pause(); // no-op
  plugin.resume();
  assert.equal(plugin.getState(), 'ACTIVE');
  assert.equal(plugin.triggerRouter.isPaused(), false);

  plugin.pause();
  clock = 1_600;
  assert.equal(plugin.isLeaseValid(), false);
  assert.throws(
    () => plugin.resume(),
    (err: unknown) => err instanceof InframePluginError && err.code === 'LEASE_EXPIRED',
  );
  assert.equal(plugin.getState(), 'PAUSED');
});

test('the legacy constructor form new InframePlugin(ledgerStore) keeps working', () => {
  const ledger = new InMemoryLedgerStore();
  const plugin = new InframePlugin(ledger);
  assert.equal(plugin.ledger, ledger);
  plugin.start('sess_legacy');
  assert.equal(plugin.getState(), 'ACTIVE');
  assert.equal(plugin.agentBridge instanceof AgentBridge, true);
  assert.equal(plugin.frames instanceof Object, true);
});

// ------------------------------------------------------------------ dispatchInput

test('dispatchInput opens a frame, streams the agent reply, records ledger + spatial recall', async () => {
  const ledger = spyLedger();
  const plugin = new InframePlugin({ ledger, now: () => 5_000, sessionId: 'sess_d', hostToken: 'tok_d' });
  plugin.start();

  const frame = await plugin.dispatchInput(
    { appName: 'chrome', keyChord: 'Alt+Space' },
    CTX,
    { ...DISPATCH_OPTS, nowTs: 7_000 },
  );
  assert.ok(frame);
  assert.equal(frame?.id, 'frame_7000');
  assert.equal(frame?.status, 'ready');
  assert.equal(frame?.hostToken, 'tok_d');
  assert.match(frame?.text ?? '', /^\[translate\] Anchored on "价格为 19\.99 美元"/);
  assert.match(frame?.svg ?? '', /<svg/);
  // frame placed in blank space to the right of the anchor
  assert.equal(frame?.placement.side, 'right');
  assert.equal(frame?.placement.overlapRatio, 0);

  assert.equal(ledger.events.length, 1);
  const event = ledger.events[0];
  assert.equal(event.kind, 'frame_open');
  assert.equal(event.sessionId, 'sess_d');
  assert.equal(event.anchorFingerprint, CTX.anchor.fingerprint);
  assert.deepEqual(event.payload, { frameId: 'frame_7000', intent: 'translate', side: 'right' });

  const recall = ledger.recalls.get(CTX.anchor.fingerprint);
  assert.ok(recall);
  assert.equal(recall?.appName, 'chrome');
  assert.equal(recall?.pageUrl, 'https://shop.example/p');
  assert.equal(recall?.lastEventId, event.id);
  assert.equal(recall?.updatedAt, 5_000);
  assert.ok(recall?.summary.startsWith('[translate]'));
});

test('dispatchInput returns null when inactive, paused, untriggered or lease-expired (and pauses itself)', async () => {
  let clock = 1_000;
  const plugin = new InframePlugin({ now: () => clock, leaseTtlMs: 1_000, sessionId: 's', hostToken: 'h' });

  // STOPPED
  assert.equal(await plugin.dispatchInput({ appName: 'chrome', keyChord: 'Alt+Space' }, CTX, DISPATCH_OPTS), null);

  plugin.start();
  // no trigger match (no reserved key chord)
  assert.equal(await plugin.dispatchInput({ appName: 'chrome' }, CTX, DISPATCH_OPTS), null);
  // paused
  plugin.pause();
  assert.equal(await plugin.dispatchInput({ appName: 'chrome', keyChord: 'Alt+Space' }, CTX, DISPATCH_OPTS), null);
  plugin.resume();
  // matching again
  const opened = await plugin.dispatchInput({ appName: 'chrome', keyChord: 'Alt+Space' }, CTX, { ...DISPATCH_OPTS, nowTs: 2_000 });
  assert.ok(opened);

  // lease expires while ACTIVE -> dispatch pauses the plugin and returns null
  clock = 2_500;
  const afterExpiry = await plugin.dispatchInput({ appName: 'chrome', keyChord: 'Alt+Space' }, CTX, { ...DISPATCH_OPTS, nowTs: 3_000 });
  assert.equal(afterExpiry, null);
  assert.equal(plugin.getState(), 'PAUSED');
  assert.equal(plugin.triggerRouter.isPaused(), true);
});

test('a failing agent invocation closes the frame, logs frame_close and rethrows', async () => {
  const ledger = spyLedger();
  const failing: AgentAdapter = {
    id: 'broken',
    name: 'Broken Agent',
    capabilities: { text: true, vision: false, act: false, stream: true },
    async invoke(_ctx, _intent, onEvent: (e: StreamEvent) => void) {
      onEvent({ type: 'text', delta: 'partial ' });
      throw new Error('upstream 503');
    },
  };
  const bridge = new AgentBridge();
  bridge.register(failing);
  const plugin = new InframePlugin({ ledger, agentBridge: bridge, now: () => 9_000, sessionId: 'sess_err', hostToken: 'tok' });
  plugin.start();

  await assert.rejects(
    () => plugin.dispatchInput({ appName: 'chrome', keyChord: 'Alt+Space' }, CTX, { ...DISPATCH_OPTS, nowTs: 9_100 }),
    /upstream 503/,
  );
  // frame was closed and never left dangling
  assert.equal(plugin.frames.get('frame_9100'), undefined);
  assert.equal(ledger.events.length, 2);
  assert.equal(ledger.events[0].kind, 'frame_open');
  assert.equal(ledger.events[1].kind, 'frame_close');
  assert.equal(ledger.events[1].payload.error, 'upstream 503');
  assert.equal(ledger.recalls.size, 0);
});

// ------------------------------------------------------------------ reversible actions + teardown

test('executeReversible commits through TransactionCoordinator and requires an active valid lease', async () => {
  let clock = 1_000;
  const ledger = spyLedger();
  const plugin = new InframePlugin({ ledger, now: () => clock, leaseTtlMs: 500, sessionId: 'sess_tx', hostToken: 'tok' });
  const log: ActionLog = [];
  const action = fakeAction('a1', log);

  await assert.rejects(
    () => plugin.executeReversible(action),
    (err: unknown) => err instanceof InframePluginError && err.code === 'CAPABILITY_DENIED',
  );

  plugin.start();
  const record = await plugin.executeReversible(action);
  assert.equal(record.state, 'committed');
  assert.deepEqual(log, ['prepare:a1', 'commit:a1']);
  assert.equal(plugin.transactions.getActiveCount(), 1);
  const execEvent = ledger.events.find((e) => e.kind === 'action_exec');
  assert.ok(execEvent);
  assert.equal(execEvent?.payload.actionId, 'a1');
  assert.equal(execEvent?.payload.state, 'committed');

  const undone = await plugin.rollbackAllActions();
  assert.deepEqual(undone, { ok: true, value: { rolledBack: 1 } });
  assert.deepEqual(log, ['prepare:a1', 'commit:a1', 'rollback:a1']);
  assert.equal(plugin.transactions.getActiveCount(), 0);

  // expired lease: throws LEASE_EXPIRED and pauses the plugin
  clock = 1_600;
  await assert.rejects(
    () => plugin.executeReversible(fakeAction('a2', log)),
    (err: unknown) => err instanceof InframePluginError && err.code === 'LEASE_EXPIRED',
  );
  assert.equal(plugin.getState(), 'PAUSED');
});

test('stop() tears down synchronously, rolls back committed actions LIFO and is idempotent', async () => {
  const ledger = spyLedger();
  const plugin = new InframePlugin({ ledger, now: () => 2_000, sessionId: 'sess_stop', hostToken: 'tok' });
  plugin.start();
  const log: ActionLog = [];
  await plugin.executeReversible(fakeAction('first', log));
  await plugin.executeReversible(fakeAction('second', log));
  const frame = await plugin.dispatchInput({ appName: 'chrome', keyChord: 'Alt+Space' }, CTX, { ...DISPATCH_OPTS, nowTs: 2_100 });
  assert.ok(frame);
  assert.equal(plugin.frames.get('frame_2100')?.status, 'ready');

  const stopping = plugin.stop();
  // synchronous half of teardown is already visible
  assert.equal(plugin.getState(), 'STOPPED');
  assert.equal(plugin.getLease(), null);
  assert.equal(plugin.triggerRouter.isPaused(), true);
  assert.equal(plugin.frames.get('frame_2100'), undefined);
  assert.equal(plugin.isLeaseValid(), false);

  await stopping;
  assert.deepEqual(log, [
    'prepare:first',
    'commit:first',
    'prepare:second',
    'commit:second',
    'rollback:second',
    'rollback:first',
  ]);
  assert.equal(plugin.transactions.getActiveCount(), 0);
  assert.equal(plugin.getSessionId(), '');
  // second stop returns the same completed teardown and does not roll back again
  await plugin.stop();
  assert.equal(log.filter((l) => l.startsWith('rollback:')).length, 2);
  // stopped plugin refuses actuation
  assert.equal(await plugin.dispatchInput({ appName: 'chrome', keyChord: 'Alt+Space' }, CTX, DISPATCH_OPTS), null);
  await assert.rejects(
    () => plugin.executeReversible(fakeAction('after', log)),
    (err: unknown) => err instanceof InframePluginError && err.code === 'CAPABILITY_DENIED',
  );
});

test('stop() keeps rolling back when one action fails to roll back', async () => {
  const ledger = spyLedger();
  const plugin = new InframePlugin({ ledger, now: () => 3_000, sessionId: 's', hostToken: 't' });
  plugin.start();
  const log: ActionLog = [];
  await plugin.executeReversible(fakeAction('good', log));
  await plugin.executeReversible(fakeAction('bad', log, { failRollback: true }));
  await plugin.stop();
  assert.ok(log.includes('rollback:good'));
  assert.equal(plugin.transactions.getActiveCount(), 0);
  assert.equal(plugin.getState(), 'STOPPED');
});

test('stop() closes a durable SqliteLedgerStore and releases its data-dir lease', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inframe-plugin-'));
  try {
    const ledger = new SqliteLedgerStore({ dataDir: dir });
    const plugin = new InframePlugin({ ledger, now: () => 4_000, sessionId: 'sess_sql', hostToken: 'tok_sql' });
    plugin.start();
    const frame = await plugin.dispatchInput({ appName: 'chrome', keyChord: 'Alt+Space' }, CTX, { ...DISPATCH_OPTS, nowTs: 4_100 });
    assert.ok(frame);
    assert.equal(ledger.getEventCount(), 1);

    await plugin.stop();
    assert.equal(ledger.isClosed, true);
    assert.equal(plugin.getState(), 'STOPPED');

    // lease released: a fresh store can open the same directory and read the event back
    const reopened = new SqliteLedgerStore({ dataDir: dir });
    try {
      assert.equal(reopened.getEventCount(), 1);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a plugin can be restarted after stop with a fresh lease and clean frames', async () => {
  const ledger = spyLedger();
  const plugin = new InframePlugin({ ledger, now: () => 6_000, sessionId: 'sess_1', hostToken: 'tok_1' });
  const firstLease = plugin.start();
  await plugin.stop();

  const secondLease = plugin.start('sess_2');
  assert.equal(plugin.getState(), 'ACTIVE');
  assert.notEqual(secondLease, firstLease);
  assert.equal(secondLease.sessionId, 'sess_2');
  assert.equal(plugin.triggerRouter.isPaused(), false);
  const frame = await plugin.dispatchInput({ appName: 'chrome', keyChord: 'Alt+Space' }, CTX, { ...DISPATCH_OPTS, nowTs: 6_500 });
  assert.ok(frame);
});
