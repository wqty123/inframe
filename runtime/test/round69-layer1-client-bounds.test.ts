import assert from 'node:assert/strict';
import test from 'node:test';
import {
  InframeRuntime,
  Layer1RuntimeConnector,
  RECENT_DEICTIC_DEDUP_WINDOW_MS,
  RECENT_DEICTIC_PHRASE_MAX,
  RECENT_DEICTIC_TTL_MS,
  STABLE_HOST_KEYS_MAX,
  WINDOW_INFO_HOT_CACHE_MAX,
} from '../src/index.js';
import type {
  Layer1Rpc,
  NativeAsrWordEvent,
  NativeObserveResult,
  NativeWindowInfo,
  PaintOp,
} from '../src/index.js';

const RECT = { x: 10, y: 20, width: 40, height: 20 };

function emptyNative(asrWordEvents: readonly NativeAsrWordEvent[] = []): NativeObserveResult {
  return {
    tsMs: 0, ocrWords: [], uia: [], hotkeyEvents: [], visualSamples: [], gazeSamples: [], asrWordEvents,
  } as unknown as NativeObserveResult;
}

function deictic(text: string, startMs: number): NativeAsrWordEvent {
  return { text, kind: 'deictic', startMs, endMs: startMs + 40, isFinal: true };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for polling condition');
    await delay(2);
  }
}

interface ConnectorInternals {
  recentDeicticEventTsByPhrase: Map<string, number>;
  stableHostKeysByHwnd: Map<number, string>;
  windowInfoHotCache: Map<number, { info: NativeWindowInfo; tsMs: number }>;
  hostClientGeometryByHwnd: Map<number, unknown>;
}

function internals(connector: Layer1RuntimeConnector): ConnectorInternals {
  return connector as unknown as ConnectorInternals;
}

test('round69 recentDeicticEventTsByPhrase is TTL/capacity bounded and keeps in-window duplicate suppression', async () => {
  let nextEvents: NativeAsrWordEvent[] = [];
  const rt = new InframeRuntime();
  await rt.start();
  const client = {
    observe: async () => emptyNative(nextEvents),
    windowInfo: async (hwnd: number) => ({ hwnd, title: 'round69', className: 'Test', processId: 1 }),
    paint: async () => {},
    close: () => {},
  } as unknown as Layer1Rpc;
  const connector = new Layer1RuntimeConnector(rt, client, { eventWaitMs: 0, reflexInk: false, gaze: false });
  const utterances: Array<{ phrase: string; spokenTs: number }> = [];
  const attention = rt.attention as unknown as { ingest: (event: unknown) => void };
  const originalIngest = attention.ingest.bind(rt.attention);
  attention.ingest = (event: unknown) => {
    if ((event as { kind?: string }).kind === 'utterance') {
      const utterance = event as { phrase: string; spokenTs: number };
      utterances.push({ phrase: utterance.phrase, spokenTs: utterance.spokenTs });
    }
    originalIngest(event);
  };
  (connector as unknown as { maybeSegmentDeicticReference: (event: NativeAsrWordEvent) => void })
    .maybeSegmentDeicticReference = () => {};
  try {
    // 400ms boundary: exactly 400ms suppresses; 401ms is a real new binding.
    nextEvents = [deictic('边界 句', 1_000)];
    await connector.syncOnce(false);
    nextEvents = [deictic('边界 句', 1_400)];
    await connector.syncOnce(false);
    nextEvents = [deictic('边界 句', 1_801)];
    await connector.syncOnce(false);
    nextEvents = [deictic('另一句', 1_802)];
    await connector.syncOnce(false);
    nextEvents = [deictic('边界 句', 1_803)];
    await connector.syncOnce(false);
    assert.deepEqual(utterances, [
      { phrase: '边界 句', spokenTs: 1_000 },
      { phrase: '边界 句', spokenTs: 1_801 },
      { phrase: '另一句', spokenTs: 1_802 },
    ]);
    assert.equal(RECENT_DEICTIC_DEDUP_WINDOW_MS, 400);
    assert.equal(internals(connector).recentDeicticEventTsByPhrase.get('边界 句'), 1_803);

    // A long ASR timestamp gap expires the stale entries; one fresh phrase leaves size 1.
    utterances.length = 0;
    const gapTs = 1_803 + RECENT_DEICTIC_TTL_MS + 1;
    nextEvents = [deictic('新词', gapTs)];
    await connector.syncOnce(false);
    assert.equal(utterances.length, 1);
    assert.deepEqual([...internals(connector).recentDeicticEventTsByPhrase.entries()], [['新词', gapTs]]);

    // 200 distinct phrases in one burst: all trigger, but the table never exceeds 32.
    utterances.length = 0;
    const burstBase = gapTs + 100_000;
    nextEvents = Array.from({ length: 200 }, (_, index) => deictic(`burst-${index}`, burstBase + index));
    await connector.syncOnce(false);
    assert.equal(utterances.length, 200);
    const map = internals(connector).recentDeicticEventTsByPhrase;
    assert.equal(map.size, RECENT_DEICTIC_PHRASE_MAX);
    assert.equal(map.has('burst-0'), false);
    assert.equal(map.has('burst-199'), true);
    assert.equal(map.keys().next().value, 'burst-168');

    // Refresh LRU on a suppressed repeat, then insert one new phrase: the repeated
    // phrase survives eviction and still suppresses its next in-window duplicate.
    utterances.length = 0;
    nextEvents = [deictic('burst-168', burstBase + 300)];
    await connector.syncOnce(false);
    assert.equal(utterances.length, 0, 'within-window repeated boundary phrase stays suppressed');
    nextEvents = [deictic('overflow', burstBase + 301)];
    await connector.syncOnce(false);
    assert.equal(utterances.length, 1);
    assert.equal(map.size, RECENT_DEICTIC_PHRASE_MAX);
    assert.equal(map.has('burst-168'), true, 'recently used phrase survives LRU eviction');
    assert.equal(map.has('burst-169'), false, 'actual oldest phrase is evicted');
    nextEvents = [deictic('burst-168', burstBase + 400)];
    await connector.syncOnce(false);
    assert.equal(utterances.length, 1, 'capacity pressure must not lose a still-in-window dedup record');
  } finally {
    connector.stopPolling();
    connector.close();
    await rt.stop();
  }
});

test('round69 paint-path per-hwnd advisory caches stay bounded', async () => {
  const rt = new InframeRuntime({ permissionMode: 'full_access' });
  await rt.start();
  const client = {
    observe: async () => emptyNative(),
    windowInfo: async (hwnd: number) => ({
      hwnd, title: 'round69-window-' + hwnd, className: 'Round69Window', processId: hwnd,
    }),
    paint: async () => {},
    close: () => {},
  } as unknown as Layer1Rpc;
  const connector = new Layer1RuntimeConnector(rt, client, { eventWaitMs: 0, reflexInk: false, gaze: false });
  try {
    const attempts = STABLE_HOST_KEYS_MAX + 20;
    for (let index = 0; index < attempts; index += 1) {
      const op: PaintOp = {
        op: 'upsert', id: 'bounded-' + index, rect: RECT, kind: 'callout', content: 'x',
        anchor: { hwnd: 900_000 + index, rect: RECT, coordinateSpace: 'clientPixels' },
      };
      await connector.preparePaintOp(op);
    }
    const state = internals(connector);
    assert.equal(state.windowInfoHotCache.size, WINDOW_INFO_HOT_CACHE_MAX);
    assert.equal(state.stableHostKeysByHwnd.size, STABLE_HOST_KEYS_MAX);
    assert.ok(state.hostClientGeometryByHwnd.size <= 128);
  } finally {
    connector.stopPolling();
    connector.close();
    await rt.stop();
  }
});

test('round69 slow syncOnce never overlaps and stopPolling during the await never re-arms', async () => {
  const rt = new InframeRuntime();
  await rt.start();
  let observeCalls = 0;
  let active = 0;
  let maxActive = 0;
  const pending: Array<(native: NativeObserveResult) => void> = [];
  const client = {
    observe: () => {
      observeCalls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise<NativeObserveResult>((resolve) => {
        pending.push((native) => { active -= 1; resolve(native); });
      });
    },
    windowInfo: async (hwnd: number) => ({ hwnd, title: 'round69', className: 'Test', processId: 1 }),
    paint: async () => {},
    close: () => {},
  } as unknown as Layer1Rpc;
  const connector = new Layer1RuntimeConnector(rt, client, {
    pollMs: 2, eventWaitMs: 0, scenePollMs: Number.POSITIVE_INFINITY, reflexInk: false, gaze: false,
  });
  const resolveOne = (): void => {
    const next = pending.shift();
    assert.ok(next, 'expected a pending syncOnce observe');
    next(emptyNative());
  };
  try {
    connector.startPolling();
    await waitFor(() => observeCalls === 1);
    await delay(25);
    assert.equal(observeCalls, 1, 'slow syncOnce must not be re-entered while in flight');
    assert.equal(maxActive, 1, 'at most one observe/syncOnce may be active');
    connector.startPolling(); // duplicate start is a no-op while a timer is live
    await delay(5);
    assert.equal(observeCalls, 1);

    // A direct overlapping call joins the same single-flight observation promise.
    const joined = connector.syncOnce(false);
    await delay(5);
    assert.equal(observeCalls, 1, 'manual syncOnce during polling joins instead of overlapping');
    assert.equal(maxActive, 1);

    resolveOne();
    const joinedResult = await joined;
    assert.deepEqual(joinedResult.asrWordEvents, []);
    await waitFor(() => observeCalls === 2);
    await delay(25);
    assert.equal(observeCalls, 2, 'each completion schedules the next poll once');
    assert.equal(maxActive, 1);

    connector.stopPolling();
    resolveOne();
    await delay(25);
    assert.equal(observeCalls, 2, 'stopPolling during slow syncOnce must not re-arm');
    assert.equal(maxActive, 1);

    // Restart after stop is allowed and still has one polling chain.
    connector.startPolling();
    await waitFor(() => observeCalls === 3);
    connector.stopPolling();
    resolveOne();
    await delay(25);
    assert.equal(observeCalls, 3);
    assert.equal(maxActive, 1);
  } finally {
    connector.stopPolling();
    while (pending.length > 0) resolveOne();
    connector.close();
    await rt.stop();
  }
});
