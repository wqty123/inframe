import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryLedgerStore } from '../src/index.js';

test('InMemoryLedgerStore supports spatial recall and content-addressed transform cache', () => {
  const store = new InMemoryLedgerStore();
  const ev = store.appendEvent({
    ts: 1_000,
    sessionId: 'sess_1',
    kind: 'frame_open',
    anchorFingerprint: 'pdf:page3:eq2',
    payload: { intent: 'explain' },
  });

  store.upsertSpatialRecall({
    anchorFingerprint: 'pdf:page3:eq2',
    appName: 'chrome.exe',
    pageUrl: 'https://arxiv.org/pdf/2501.00001',
    lastRect: { x: 100, y: 200, width: 320, height: 64 },
    summary: 'Attention weight decay equation diagram',
    lastEventId: ev.id,
    updatedAt: 1_000,
  });

  const recalled = store.lookupSpatialRecall('pdf:page3:eq2');
  assert.equal(recalled?.lastEventId, ev.id);

  store.putCachedTransform({
    textHash: 'h_jp_01',
    targetLang: 'zh',
    policyId: 'pol_zh_only',
    translatedText: '你好，世界',
    depthUsed: 3,
    updatedAt: 1_100,
  });

  assert.equal(store.getCachedTransform('h_jp_01', 'zh', 'pol_zh_only')?.translatedText, '你好，世界');
});
