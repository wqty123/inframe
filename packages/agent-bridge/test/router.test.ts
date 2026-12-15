import test from 'node:test';
import assert from 'node:assert/strict';
import type { ContextBundle, StreamEvent } from '@inframe/core-types';
import { MockProviderAdapter, UniversalProviderRouter } from '../src/index.js';

const ctx: ContextBundle = {
  anchor: {
    handle: { kind: 'dom-node', surfaceId: 's1', selector: '#price', generation: 1 },
    rect: { x: 10, y: 20, width: 120, height: 24 },
    fingerprint: 'fp_price_row',
  },
  text: '价格为 19.99 美元',
  weightedBlocks: [],
  app: { name: 'chrome', windowId: 'w1' },
  attention: { now: { x: 10, y: 20, width: 120, height: 24 }, confidence: 0.9 },
};

test('UniversalProviderRouter registers providers and starts a session bound to the anchor fingerprint', async () => {
  const router = new UniversalProviderRouter();
  const claude = new MockProviderAdapter('claude', 'claude_code', 'Claude Code');
  router.registerProvider(claude);

  assert.deepEqual(router.listProviders().map((p) => p.id), ['claude']);

  const session = await router.startSession('claude', 'fp_price_row');
  assert.equal(session.providerId, 'claude');
  assert.equal(session.providerKind, 'claude_code');
  assert.equal(session.anchorFingerprint, 'fp_price_row');
});

test('UniversalProviderRouter rejects unknown providers and sessions', async () => {
  const router = new UniversalProviderRouter();
  await assert.rejects(() => router.startSession('missing', 'fp'), /AGENT_ADAPTER_NOT_FOUND/);
  await assert.rejects(() => router.handoffSession('nope', 'missing', { anchorFingerprint: 'fp', reason: 'x' }), /SESSION_NOT_FOUND/);
});

test('UniversalProviderRouter hands a Frame off to another provider with a self-contained packet', async () => {
  const router = new UniversalProviderRouter();
  router.registerProvider(new MockProviderAdapter('codex', 'codex', 'Codex'));
  router.registerProvider(new MockProviderAdapter('gemini', 'gemini_cli', 'Gemini CLI'));

  const first = await router.startSession('codex', 'fp_price_row');
  const { newSession, handoff } = await router.handoffSession(first.sessionId, 'gemini', {
    anchorFingerprint: 'fp_price_row',
    reason: 'vision_required',
    summary: '用户想把价格改成含税价',
    pendingIntent: '改写为含税价',
  });

  assert.equal(newSession.providerId, 'gemini');
  assert.equal(handoff.fromProviderId, 'codex');
  assert.equal(handoff.toProviderId, 'gemini');
  assert.equal(handoff.reason, 'vision_required');

  const events: StreamEvent[] = [];
  await router.sendTurn(newSession.sessionId, ctx, '改写为含税价', (e) => events.push(e), handoff);
  const text = events
    .filter((e): e is Extract<StreamEvent, { type: 'text' }> => e.type === 'text')
    .map((e) => e.delta)
    .join('');
  assert.match(text, /^\[handoff:codex->gemini\] /);
  assert.match(text, /Gemini CLI/);
  assert.equal(events.at(-1)?.type, 'done');
});
