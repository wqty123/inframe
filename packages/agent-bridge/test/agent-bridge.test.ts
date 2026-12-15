import test from 'node:test';
import assert from 'node:assert/strict';
import { MockProviderAdapter, UniversalProviderRouter } from '../src/index.js';
import type { ContextBundle } from '@inframe/core-types';

const sampleCtx: ContextBundle = {
  anchor: {
    handle: { kind: 'dom-node', surfaceId: 's1', selector: '#eq1', generation: 1 },
    rect: { x: 10, y: 20, width: 200, height: 40 },
    fingerprint: 'pdf:eq1',
  },
  text: 'E = mc^2',
  weightedBlocks: [{ ref: '#eq1', text: 'E = mc^2', weight: 1.5 }],
  app: { name: 'chrome.exe', windowId: 'w1' },
  attention: { now: { x: 10, y: 20, width: 200, height: 40 }, confidence: 0.9 },
};

test('UniversalProviderRouter supports mid-Frame handoff across heterogeneous agents', async () => {
  const router = new UniversalProviderRouter();
  router.registerProvider(new MockProviderAdapter('local-fast', 'local', 'Local Fast'));
  router.registerProvider(new MockProviderAdapter('codex-cli', 'codex', 'Codex CLI'));

  const s1 = await router.startSession('local-fast', 'pdf:eq1');
  const { newSession, handoff } = await router.handoffSession(s1.sessionId, 'codex-cli', {
    anchorFingerprint: 'pdf:eq1',
    summary: 'User wants formal derivation diagram',
    recentTurns: [{ role: 'user', content: 'Explain this equation' }],
  });

  let output = '';
  await router.sendTurn(
    newSession.sessionId,
    sampleCtx,
    'draw_diagram',
    (ev) => {
      if (ev.type === 'text') output += ev.delta;
    },
    handoff,
  );

  assert.ok(output.includes('handoff:local-fast->codex-cli'));
  assert.ok(output.includes('Codex CLI'));
});
