import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { NewtypeRuntime, gateTsfHostMicroInput } from '../src/index.js';
import type { TsfHostStatus } from '../src/types.js';

const ACTIVE: TsfHostStatus = { routingActive: true, candidateVisible: false, candidateSeen: 3, commitSeen: 1 };

test('P-5 tsfHost gate prefers the native TSF host only while routing is healthy', () => {
  assert.deepEqual(gateTsfHostMicroInput(ACTIVE), {
    route: 'tsf_host', reason: 'tsf_host_active', tsfHostAvailable: true, openMicroInputBar: false,
  });
  assert.deepEqual(gateTsfHostMicroInput({ ...ACTIVE, unavailableReason: 'thread_manager: denied' }), {
    route: 'micro_input_bar', reason: 'tsf_host_unavailable', tsfHostAvailable: false, openMicroInputBar: true,
  });
  assert.deepEqual(gateTsfHostMicroInput({ ...ACTIVE, keySinkDegradedReason: 'callbacks: E_INVALIDARG' }), {
    route: 'micro_input_bar', reason: 'tsf_host_degraded', tsfHostAvailable: false, openMicroInputBar: true,
  });
  assert.deepEqual(gateTsfHostMicroInput(undefined), {
    route: 'micro_input_bar', reason: 'tsf_host_unobserved', tsfHostAvailable: false, openMicroInputBar: true,
  });
  assert.deepEqual(gateTsfHostMicroInput({ routingActive: false, candidateVisible: false }), {
    route: 'micro_input_bar', reason: 'tsf_host_inactive', tsfHostAvailable: false, openMicroInputBar: true,
  });
});

test('P-5 routing-active tsfHost without TIP-consumption evidence falls back to the micro-input bar', () => {
  const unverified: TsfHostStatus = { routingActive: true, candidateVisible: false, candidateSeen: 0, commitSeen: 0, keyConsumed: false };
  assert.deepEqual(gateTsfHostMicroInput(unverified), {
    route: 'micro_input_bar', reason: 'tsf_host_unverified', tsfHostAvailable: false, openMicroInputBar: true,
  });
  assert.deepEqual(gateTsfHostMicroInput({ ...unverified, keyConsumed: true }), {
    route: 'tsf_host', reason: 'tsf_host_active', tsfHostAvailable: true, openMicroInputBar: false,
  });
  assert.deepEqual(gateTsfHostMicroInput({ ...unverified, candidateVisible: true }), {
    route: 'tsf_host', reason: 'tsf_host_active', tsfHostAvailable: true, openMicroInputBar: false,
  });
});

test('P-5 tsfHost diagnostics flow through ObserveResult and the gate updates with status', async () => {
  const runtime = new NewtypeRuntime({ bareObserveDesktopProbe: null });
  await runtime.start();
  try {
    runtime.ingestTsfHostStatus(ACTIVE);
    const active = runtime.observe({ viewMode: 'full' }, 1000);
    assert.equal(active.tsfHost?.routingActive, true);
    assert.equal(active.tsfHost?.candidateSeen, 3);
    assert.equal(active.microInputGate?.route, 'tsf_host');
    assert.equal(active.microInputGate?.openMicroInputBar, false);

    const unchanged = runtime.observe({ viewMode: 'full', sinceRev: active.rev }, 1001);
    assert.equal('tsfHost' in unchanged, false, 'unchanged tsfHost is omitted under sinceRev');
    assert.equal('microInputGate' in unchanged, false, 'unchanged gate is omitted under sinceRev');

    runtime.ingestTsfHostStatus({ routingActive: false, candidateVisible: false, unavailableReason: 'thread_manager: denied' });
    const unavailable = runtime.observe({ viewMode: 'full' }, 1002);
    assert.equal(unavailable.tsfHost?.unavailableReason, 'thread_manager: denied');
    assert.deepEqual(unavailable.microInputGate, {
      route: 'micro_input_bar', reason: 'tsf_host_unavailable', tsfHostAvailable: false, openMicroInputBar: true,
    });

    runtime.ingestTsfHostStatus(undefined);
    const cleared = runtime.observe({ viewMode: 'full' }, 1003);
    assert.equal(cleared.tsfHost, undefined);
    assert.equal(cleared.microInputGate, undefined);
  } finally {
    await runtime.stop();
  }
});

test('P-5 tsfHost diagnostics clear across stop/start instead of leaking into the next session', async () => {
  const runtime = new NewtypeRuntime({ bareObserveDesktopProbe: null });
  await runtime.start();
  try {
    runtime.ingestTsfHostStatus(ACTIVE);
    assert.equal(runtime.observe({ viewMode: 'full' }, 2000).tsfHost?.routingActive, true);
    await runtime.stop();
    await runtime.start();
    const restarted = runtime.observe({ viewMode: 'full' }, 2001);
    assert.equal(restarted.tsfHost, undefined);
    assert.equal(restarted.microInputGate, undefined);
  } finally {
    await runtime.stop();
  }
});

test('P-5 layer1-client sync feeds native tsfHost diagnostics into the runtime', () => {
  const source = fs.readFileSync(new URL('../../src/layer1-client.ts', import.meta.url), 'utf8');
  assert.ok(source.includes('this.runtime.ingestTsfHostStatus(native.tsfHost);'));
});
