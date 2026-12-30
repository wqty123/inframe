import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AttentionEngine,
  ExecutorError,
  ExternalGazeStreamAdapter,
  NewtypeRuntime,
  InMemoryRecallLedger,
  RingBuffer,
  isAllowedLoopbackOrigin,
  isStrictLoopbackHost,
  type ReversibleAction,
} from '../src/index.js';

function makeAction(overrides: Partial<ReversibleAction> & { id?: string; targetKind?: string } = {}) {
  const calls: string[] = [];
  const action: ReversibleAction = {
    op: {
      id: overrides.id ?? 'act-1',
      kind: 'desktop_op',
      summary: 'Move icon',
      ...(overrides.targetKind ? { targetKind: overrides.targetKind } : {}),
    },
    prepare: overrides.prepare ?? (() => { calls.push('prepare'); }),
    preview: overrides.preview ?? (() => { calls.push('preview'); }),
    commit: overrides.commit ?? (() => { calls.push('commit'); }),
    rollback: overrides.rollback ?? (() => { calls.push('rollback'); }),
  };
  return { action, calls };
}

describe('Newtype v2 — security & loopback invariants', () => {
  it('rejects spoofed 127.* domains like 127.evil.com while allowing real loopback hosts', () => {
    assert.equal(isStrictLoopbackHost('127.0.0.1'), true);
    assert.equal(isStrictLoopbackHost('127.10.20.30'), true);
    assert.equal(isStrictLoopbackHost('localhost'), true);
    assert.equal(isStrictLoopbackHost('::1'), true);
    assert.equal(isStrictLoopbackHost('[::1]'), true);

    assert.equal(isStrictLoopbackHost('127.evil.com'), false);
    assert.equal(isStrictLoopbackHost('127.0.0.999'), false);
    assert.equal(isStrictLoopbackHost('127.0.0.1.evil.com'), false);
    assert.equal(isAllowedLoopbackOrigin('http://127.evil.com'), false);
    assert.equal(isAllowedLoopbackOrigin('http://127.0.0.1:4312'), true);
    assert.equal(isAllowedLoopbackOrigin(undefined), true);
  });
});

describe('Newtype v2 — RingBuffer & ExternalGazeStreamAdapter', () => {
  it('bounds high-frequency 250Hz streams in O(1) without unbounded growth', () => {
    const buf = new RingBuffer<number>(5);
    for (let i = 1; i <= 10; i += 1) buf.push(i);
    assert.equal(buf.size, 5);
    assert.deepEqual(buf.toArray(), [6, 7, 8, 9, 10]);
    const dropped = buf.pruneWhile((n) => n < 8);
    assert.equal(dropped, 2);
    assert.deepEqual(buf.toArray(), [8, 9, 10]);
  });

  it('requires pixel screen dimensions, flushes fixation on blink, and binds EVS utterance', () => {
    const engine = new AttentionEngine({ eyeVoiceLeadMs: 200 });
    assert.throws(() => new ExternalGazeStreamAdapter({ engine, screen: { width: 0, height: 1080 } }));

    const adapter = new ExternalGazeStreamAdapter({ engine, screen: { width: 1920, height: 1080 } });
    // Dwell at (0.5, 0.5) => (960, 540) for 160ms
    for (let i = 0; i < 6; i += 1) {
      assert.equal(adapter.pushSample({ tsMs: 1000 + i * 32, xNorm: 0.5, yNorm: 0.5, confidence: 0.95 }), true);
    }
    // Blink drops frame and flushes the pre-blink fixation
    assert.equal(adapter.pushSample({ tsMs: 1200, xNorm: 0.1, yNorm: 0.1, confidence: 0.1 }), false);

    // Utterance spoken 200ms after fixation binds cleanly to the flushed fixation
    const ref = engine.bindUtterance('把这个移走', 1300);
    assert.ok(ref !== null);
    assert.ok(Math.abs(ref.targetPoint.x - 960) < 30);
    assert.ok(Math.abs(ref.targetPoint.y - 540) < 30);
  });


  it('uses text selection as a high-precision deictic assist before pointer fallback', () => {
    const engine = new AttentionEngine({ eyeVoiceLeadMs: 200 });
    engine.ingest({ kind: 'pointer', x: 20, y: 20, ts: 900 });
    engine.ingest({ kind: 'selection', x: 400, y: 300, ts: 950 });
    const ref = engine.bindUtterance('这里没看懂', 1100);
    assert.deepEqual(ref?.targetPoint, { x: 400, y: 300 });
    const focus = engine.resolveFocus(1000, [{
      id: 'selected', kind: 'ocr.word', label: 'formula', box: { x: 380, y: 280, width: 50, height: 40 },
    }, {
      id: 'pointer', kind: 'ocr.word', label: 'other', box: { x: 10, y: 10, width: 30, height: 20 },
    }]);
    assert.equal(focus.selection?.x, 400);
    assert.equal(focus.resolvedCandidate?.id, 'selected');
  });

});



  it('observe sinceTs keeps multi-round model context incremental and constant-size', async () => {
    const rt = new NewtypeRuntime({ permissionMode: 'confirm_writes', onConfirmWrite: () => true });
    await rt.start();
    rt.ingestVoiceEvents([{ text: 'first', kind: 'transcript', startMs: Date.now() - 100, endMs: Date.now() - 90, isFinal: true }]);
    rt.ingestSceneCandidates([{ id: 'old', kind: 'ocr.word', label: 'old', box: { x: 0, y: 0, width: 10, height: 10 } }]);
    rt.paint({ op: 'upsert', id: 'old-patch', rect: { x: 0, y: 0, width: 10, height: 10 }, kind: 'text', content: 'old' });
    const full = rt.observe({ viewMode: 'full' });
    assert.equal(full.activeOverlays!.length, 1);
    assert.equal(full.voiceEvents?.length, 1);
    const watermark = Date.now() + 20;
    // Incremental round: nothing new since the watermark, so collections drain to constant zero.
    const incremental = rt.observe({ sinceTs: watermark, viewMode: 'full' });
    assert.equal(incremental.activeOverlays!.length, 0);
    assert.equal(incremental.voiceEvents?.length, 0);
    assert.equal(incremental.spatialObjects?.some((object) => (object as { objectId?: string }).objectId === 'old') ?? false, false);
    // New event after the watermark is the only thing the model receives.
    rt.ingestVoiceEvents([{ text: 'second', kind: 'transcript', startMs: watermark + 10, endMs: watermark + 30, isFinal: true }]);
    const next = rt.observe({ sinceTs: watermark, viewMode: 'full' });
    assert.equal(next.voiceEvents?.length, 1);
    assert.equal(next.voiceEvents?.[0]?.text, 'second');
    assert.equal(next.latestUtterance?.text, 'second');
    // Opt-out flags keep heavy collections out of per-round context entirely.
    const lean = rt.observe({ includeOverlays: false, includeSpatialObjects: false, viewMode: 'full' });
    assert.equal(lean.activeOverlays!.length, 0);
    assert.equal(lean.spatialObjects?.length, 0);
    await rt.stop();
  });


describe('Newtype v2 — ReversibleExecutor & 4 universal primitives', () => {
  it('enforces fail-closed confirm_writes, rolls back failed previews, and blocks password_field', async () => {
    const rt = new NewtypeRuntime({ permissionMode: 'confirm_writes' });
    await rt.start();

    // 1) Hard-protected target blocked
    const pwd = makeAction({ id: 'pwd', targetKind: 'password_field' });
    await assert.rejects(
      () => rt.act(pwd.action),
      (err: unknown) => err instanceof ExecutorError && err.code === 'PROTECTED_TARGET_BLOCKED',
    );
    assert.deepEqual(pwd.calls, []);

    // 2) Missing confirmation callback fails closed and rolls back preview!
    const unconfirmed = makeAction({ id: 'no-cb' });
    await assert.rejects(
      () => rt.act(unconfirmed.action, true),
      (err: unknown) => err instanceof ExecutorError && err.code === 'CONFIRMATION_REQUIRED',
    );
    assert.deepEqual(unconfirmed.calls, ['prepare', 'preview', 'rollback']);
    await rt.stop();
  });

  it('executes observe, paint, act (with single prepare & LIFO rollback), recall, and clean restart', async () => {
    const ledger = new InMemoryRecallLedger();
    const rt = new NewtypeRuntime({
      permissionMode: 'confirm_writes',
      onConfirmWrite: async () => true,
      ledger,
      ownsLedger: false,
    });
    await rt.start();
    assert.ok(rt.getSessionToken()?.startsWith('newtype_'));

    // Observe with pointer + candidate
    rt.attention.ingest({ kind: 'pointer', x: 120, y: 120, ts: 2000 });
    const obs = rt.observe(
      {
        intent: '把左边第三个人衣服换紫色',
        candidates: [
          { id: 'person-3', kind: 'visual_object', label: 'Person 3', box: { x: 100, y: 100, width: 80, height: 140 } },
        ],
        viewMode: 'full',
      },
      2010,
    );
    assert.equal(obs.focus!.resolvedCandidate?.id, 'person-3');

    // Paint overlay
    const active = rt.paint(
      { op: 'upsert', id: 'preview-1', rect: { x: 100, y: 100, width: 80, height: 140 }, kind: 'image_patch', content: 'purple_preview' },
      2020,
    );
    assert.equal(active.length, 1);

    // Act commits once (single prepare) and records in recall ledger
    const act1 = makeAction({ id: 'apply-wallpaper' });
    await rt.act(act1.action, true, 2030);
    assert.deepEqual(act1.calls, ['prepare', 'preview', 'commit']);

    // Recall finds both observe and act entries
    const recalled = rt.recall({ text: '紫色' });
    assert.equal(recalled.length, 1);

    // Stop rolls back committed actions once and preserves externally owned ledger for restart
    await rt.stop();
    assert.deepEqual(act1.calls, ['prepare', 'preview', 'commit', 'rollback']);
    assert.equal(rt.getState(), 'STOPPED');

    await rt.start();
    assert.equal(rt.getState(), 'ACTIVE');
    assert.equal(rt.recall({ text: '紫色' }).length, 1);
    await rt.stop();
  });
});

it('regression saccades expose a one-second cognitive blockage state', async () => {
  const runtime = new NewtypeRuntime();
  await runtime.start();
  try {
    const now = Date.now();
    const xs = [100, 180, 110, 175, 105, 170];
    xs.forEach((x, index) => runtime.attention.ingest({
      kind: 'gaze', x, y: 200, confidence: 0.9, sigmaPx: 20, dwellMs: 100, ts: now - 500 + index * 50,
    }));
    const observed = runtime.observe({ viewMode: 'full' }, now);
    assert.equal(observed.cognitiveBlockage?.detected, true);
    assert.equal((observed.cognitiveBlockage?.regressionSaccades ?? 0) >= 2, true);
    assert.equal((observed.cognitiveBlockage?.expiresTs ?? 0) - now, 1000);
  } finally {
    await runtime.stop();
  }
});


  it('pages recall entries deterministically with offset in memory and SQLite', async () => {
    const memory = new InMemoryRecallLedger();
    for (let i = 1; i <= 5; i += 1) {
      memory.append({ ts: i * 100, kind: 'test', text: `entry-${i}` });
    }
    assert.deepEqual(memory.query({ limit: 2, offset: 1 }).map((entry) => entry.text), ['entry-4', 'entry-3']);
    memory.close();

    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const { openSqliteRecallLedger } = await import('../src/ledger.js');
    const dir = mkdtempSync(path.join(tmpdir(), 'newtype-recall-'));
    try {
      const sqlite = await openSqliteRecallLedger(path.join(dir, 'recall.sqlite'));
      for (let i = 1; i <= 5; i += 1) {
        sqlite.append({ ts: i * 100, kind: 'test', text: `entry-${i}` });
      }
      assert.deepEqual(sqlite.query({ limit: 2, offset: 1 }).map((entry) => entry.text), ['entry-4', 'entry-3']);
      sqlite.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
