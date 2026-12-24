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

function fakeAction(id: string, log: ActionLog, opts: { failRollback?: boolean; sessionId?: string } = {}): IReversibleAction {
  return {
    metadata: {
      actionId: id,
      kind: 'dom_text_replace',
      description: `action ${id}`,
      sessionId: opts.sessionId ?? 'sess_1',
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
  assert.equal(frame?.id, 'frame_7000_1');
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
  assert.deepEqual(event.payload, { frameId: 'frame_7000_1', intent: 'translate', side: 'right' });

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
  assert.equal(plugin.frames.get('frame_9100_1'), undefined);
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

test('stop() tears down synchronously into STOPPING, rolls back committed actions LIFO and is idempotent', async () => {
  const ledger = spyLedger();
  const plugin = new InframePlugin({ ledger, now: () => 2_000, sessionId: 'sess_stop', hostToken: 'tok' });
  plugin.start();
  const log: ActionLog = [];
  await plugin.executeReversible(fakeAction('first', log));
  await plugin.executeReversible(fakeAction('second', log));
  const frame = await plugin.dispatchInput({ appName: 'chrome', keyChord: 'Alt+Space' }, CTX, { ...DISPATCH_OPTS, nowTs: 2_100 });
  assert.ok(frame);
  assert.equal(frame?.id, 'frame_2100_1');
  assert.equal(plugin.frames.get('frame_2100_1')?.status, 'ready');

  const stopping = plugin.stop();
  // synchronous half of teardown is already visible; state is STOPPING until rollback settles
  assert.equal(plugin.getState(), 'STOPPING');
  assert.equal(plugin.getLease(), null);
  assert.equal(plugin.triggerRouter.isPaused(), true);
  assert.equal(plugin.frames.get('frame_2100_1'), undefined);
  assert.equal(plugin.isLeaseValid(), false);
  assert.equal(plugin.getSessionId(), '');

  // awaiting rollback is still in flight until the returned promise resolves
  await stopping;
  assert.equal(plugin.getState(), 'STOPPED');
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
  await plugin.stop();
  assert.equal(plugin.getState(), 'STOPPED');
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

test('stop() closes a durable SqliteLedgerStore and releases its data-dir lease when closeLedgerOnStop is true', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inframe-plugin-'));
  try {
    const ledger = new SqliteLedgerStore({ dataDir: dir });
    const plugin = new InframePlugin({
      ledger,
      closeLedgerOnStop: true,
      now: () => 4_000,
      sessionId: 'sess_sql',
      hostToken: 'tok_sql',
    });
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

test('stop() stays STOPPING until gated rollback settles, rejects start() with PLUGIN_STOPPING and protects the next session', async () => {
  const ledger = spyLedger();
  const plugin = new InframePlugin({ ledger, now: () => 8_000, sessionId: 'sess_old', hostToken: 'tok_fixed' });
  plugin.start();
  const log: ActionLog = [];
  let releaseRollback!: () => void;
  const rollbackGate = new Promise<void>((resolve) => {
    releaseRollback = resolve;
  });
  const slow: IReversibleAction = {
    metadata: {
      actionId: 'slow',
      kind: 'dom_text_replace',
      description: 'gated rollback',
      sessionId: 'sess_old',
      anchorFingerprint: 'fp_slow',
    },
    async prepare() {
      log.push('prepare:slow');
    },
    async commit() {
      log.push('commit:slow');
      return { applied: 'slow' };
    },
    async rollback() {
      await rollbackGate;
      log.push('rollback:slow');
    },
  };
  await plugin.executeReversible(slow);
  const frameBefore = await plugin.dispatchInput({ appName: 'chrome', keyChord: 'Alt+Space' }, CTX, { ...DISPATCH_OPTS, nowTs: 8_100 });
  assert.ok(frameBefore);

  const stopping = plugin.stop();
  // sync teardown: STOPPING (not STOPPED), lease + frame + session ids already gone
  assert.equal(plugin.getState(), 'STOPPING');
  assert.equal(plugin.getLease(), null);
  assert.equal(plugin.isLeaseValid(), false);
  assert.equal(plugin.getSessionId(), '');
  assert.equal(plugin.frames.get('frame_8100_1'), undefined);
  assert.equal(plugin.triggerRouter.isPaused(), true);
  // stop() while STOPPING returns the same in-flight promise
  assert.equal(plugin.stop(), stopping);
  assert.ok(!log.includes('rollback:slow'), 'rollback is still gated by the deferred');

  // start() is rejected synchronously with the dedicated typed error
  assert.throws(
    () => plugin.start('sess_new'),
    (err: unknown) => err instanceof InframePluginError && err.code === 'PLUGIN_STOPPING',
  );
  assert.equal(plugin.getState(), 'STOPPING');
  assert.equal(plugin.getLease(), null);

  // no ACTIVE operations are possible while STOPPING
  assert.equal(await plugin.dispatchInput({ appName: 'chrome', keyChord: 'Alt+Space' }, CTX, DISPATCH_OPTS), null);
  await assert.rejects(
    () => plugin.executeReversible(fakeAction('blocked', log)),
    (err: unknown) => err instanceof InframePluginError && err.code === 'CAPABILITY_DENIED',
  );
  plugin.pause();
  plugin.resume();
  assert.equal(plugin.getState(), 'STOPPING');
  assert.equal(plugin.getLease(), null);

  // rollbackAllActions while STOPPING waits for the in-flight teardown instead of racing it
  const duringStop = plugin.rollbackAllActions();
  await Promise.resolve();
  assert.equal(plugin.getState(), 'STOPPING');
  assert.ok(!log.includes('rollback:slow'));

  releaseRollback();
  await stopping;
  assert.equal(plugin.getState(), 'STOPPED');
  assert.deepEqual(log.filter((l) => l.startsWith('rollback:')), ['rollback:slow']);
  assert.deepEqual(await duringStop, { ok: true, value: { rolledBack: 0 } });
  assert.equal(plugin.transactions.getActiveCount(), 0);
  assert.equal(plugin.getSessionId(), '');
  assert.equal(plugin.getLease(), null);

  // restart after teardown resolved
  const lease = plugin.start('sess_new');
  assert.equal(plugin.getState(), 'ACTIVE');
  assert.equal(plugin.getSessionId(), 'sess_new');
  assert.equal(lease.hostToken, 'tok_fixed');
  assert.equal(plugin.getLease(), lease);
  assert.equal(plugin.triggerRouter.isPaused(), false);

  const frameAfter = await plugin.dispatchInput({ appName: 'chrome', keyChord: 'Alt+Space' }, CTX, { ...DISPATCH_OPTS, nowTs: 8_200 });
  assert.ok(frameAfter);
  assert.equal(frameAfter?.id, 'frame_8200_2');
  assert.equal(frameAfter?.hostToken, 'tok_fixed');

  // let any stray continuation of the old teardown run: it must not clobber the new session
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(plugin.getState(), 'ACTIVE');
  assert.equal(plugin.getSessionId(), 'sess_new');
  assert.equal(plugin.getLease(), lease);
  assert.ok(plugin.isLeaseValid());
  assert.ok(plugin.frames.get('frame_8200_2'), 'old teardown must not close frames of the new session');
  assert.ok(ledger.events.some((e) => e.kind === 'frame_open' && e.sessionId === 'sess_new' && e.payload.frameId === 'frame_8200_2'));
  assert.equal(ledger.events.filter((e) => e.kind === 'frame_close').length, 0);
});

test('an injected SqliteLedgerStore stays open across stop()/start() and persists events from both sessions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inframe-plugin-restart-'));
  const ledger = new SqliteLedgerStore({ dataDir: dir });
  try {
    const plugin = new InframePlugin({ ledger, now: () => 11_000, sessionId: 'sess_a', hostToken: 'tok_a' });
    const log: ActionLog = [];
    plugin.start();
    await plugin.executeReversible(fakeAction('a1', log, { sessionId: 'sess_a' }));
    assert.equal(ledger.isClosed, false);

    await plugin.stop();
    assert.equal(plugin.getState(), 'STOPPED');
    assert.equal(ledger.isClosed, false, 'host-owned ledger must not be closed by stop() by default');
    assert.deepEqual(log.filter((l) => l.startsWith('rollback:')), ['rollback:a1']);
    // the same handle is still usable: no closed-handle error and no DATA_DIR_LEASE_CONFLICT
    const probe = ledger.appendEvent({ ts: 11_100, sessionId: 'host_probe', kind: 'attention_snap', payload: {} });
    assert.ok(probe.id > 0);
    assert.equal(ledger.getEventCount(), 3);

    plugin.start('sess_b');
    assert.equal(plugin.getState(), 'ACTIVE');
    assert.equal(plugin.getSessionId(), 'sess_b');
    await plugin.executeReversible(fakeAction('a2', log, { sessionId: 'sess_b' }));
    assert.deepEqual(log.filter((l) => l.startsWith('rollback:')), ['rollback:a1']);

    await plugin.stop();
    assert.equal(plugin.getState(), 'STOPPED');
    assert.equal(ledger.isClosed, false);
    assert.deepEqual(log.filter((l) => l.startsWith('rollback:')), ['rollback:a1', 'rollback:a2']);
    assert.equal(ledger.getEventCount(), 5);

    const actionEvents = ledger.listEvents({ kind: 'action_exec', order: 'asc' });
    assert.deepEqual(
      actionEvents.map((e) => [e.sessionId, e.payload.actionId, e.payload.state]),
      [
        ['sess_a', 'a1', 'committed'],
        ['sess_a', 'a1', 'rolled_back'],
        ['sess_b', 'a2', 'committed'],
        ['sess_b', 'a2', 'rolled_back'],
      ],
    );
  } finally {
    // The host owns the ledger and closes it explicitly once done.
    if (!ledger.isClosed) ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('default host tokens and session ids are crypto-random, distinct per start and prefixed host_/sess_', async () => {
  const first = new InframePlugin({ now: () => 12_000 });
  const second = new InframePlugin({ now: () => 12_000 });
  const leaseA = first.start();
  const leaseB = second.start();
  assert.match(leaseA.hostToken, /^host_[0-9a-f]{32}$/);
  assert.match(leaseB.hostToken, /^host_[0-9a-f]{32}$/);
  assert.match(leaseA.sessionId, /^sess_[0-9a-f]{32}$/);
  assert.match(leaseB.sessionId, /^sess_[0-9a-f]{32}$/);
  assert.notEqual(leaseA.hostToken, leaseB.hostToken);
  assert.notEqual(leaseA.sessionId, leaseB.sessionId);
  assert.equal(first.getSessionId(), leaseA.sessionId);

  await first.stop();
  const leaseA2 = first.start();
  assert.notEqual(leaseA2.hostToken, leaseA.hostToken);
  assert.notEqual(leaseA2.sessionId, leaseA.sessionId);
  assert.equal(first.getSessionId(), leaseA2.sessionId);

  // explicit values passed via options still win over generated ones
  const fixed = new InframePlugin({ now: () => 12_000, hostToken: 'host_explicit' });
  const fixedLease = fixed.start('sess_explicit');
  assert.equal(fixedLease.hostToken, 'host_explicit');
  assert.equal(fixedLease.sessionId, 'sess_explicit');
  assert.equal(fixed.getSessionId(), 'sess_explicit');
});

test('dispatchInput assigns distinct frameIds to frames opened within the same millisecond', async () => {
  const ledger = spyLedger();
  const plugin = new InframePlugin({ ledger, now: () => 13_000, sessionId: 'sess_frames', hostToken: 'tok_frames' });
  plugin.start();
  const input = { appName: 'chrome', keyChord: 'Alt+Space' };
  const opts = { ...DISPATCH_OPTS, nowTs: 13_500 };
  const [a, b, c] = await Promise.all([
    plugin.dispatchInput(input, CTX, opts),
    plugin.dispatchInput(input, CTX, opts),
    plugin.dispatchInput(input, CTX, opts),
  ]);
  assert.deepEqual([a?.id, b?.id, c?.id], ['frame_13500_1', 'frame_13500_2', 'frame_13500_3']);
  assert.equal(new Set([a?.id, b?.id, c?.id]).size, 3);
  for (const id of ['frame_13500_1', 'frame_13500_2', 'frame_13500_3']) {
    assert.ok(plugin.frames.get(id), `frame ${id} is open under its own id`);
  }
  assert.deepEqual(
    ledger.events.filter((e) => e.kind === 'frame_open').map((e) => e.payload.frameId),
    ['frame_13500_1', 'frame_13500_2', 'frame_13500_3'],
  );

  // the sequence keeps increasing across sessions of the same plugin
  await plugin.stop();
  plugin.start('sess_frames_2');
  const next = await plugin.dispatchInput(input, CTX, opts);
  assert.equal(next?.id, 'frame_13500_4');
});
