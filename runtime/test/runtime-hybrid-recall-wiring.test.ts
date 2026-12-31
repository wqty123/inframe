import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HYBRID_RECALL_DEFAULT_VECTOR_K,
  InMemoryRecallLedger,
  NewtypeRuntime,
  searchHybridRecall,
  startNewtypeMcpHttpServer,
  type HybridRecallVectorIndex,
  type RecallEntry,
  type RecallQuery,
} from '../src/index.js';

class CountingLedger extends InMemoryRecallLedger {
  queryCalls = 0;
  override query(q: RecallQuery): readonly RecallEntry[] {
    this.queryCalls += 1;
    return super.query(q);
  }
}

function seededLedger(): {
  ledger: CountingLedger;
  first: RecallEntry;
  second: RecallEntry;
  semantic: RecallEntry;
} {
  const ledger = new CountingLedger();
  const first = ledger.append({
    ts: 100, kind: 'note', text: 'alpha project',
    metadata: { importance: 5, lastAccessedAt: 300 },
  });
  const second = ledger.append({
    ts: 200, kind: 'note', text: 'alpha roadmap',
    // Artificially stale access makes default half-life decay reorder the RRF result.
    metadata: { importance: 1, lastAccessedAt: -1_000_000_000_000 },
  });
  const semantic = ledger.append({
    ts: 300, kind: 'note', text: 'gamma notes',
    metadata: { importance: 4, lastAccessedAt: 300 },
  });
  return { ledger, first, second, semantic };
}

function makeIndex(
  hits: Array<{ entryId: number; distance: number }>,
  counters: { searches: number }, extra: Partial<HybridRecallVectorIndex> = {},
): HybridRecallVectorIndex {
  return {
    dimension: 3,
    available: true,
    search(embedding, k) {
      counters.searches += 1;
      assert.deepEqual([...embedding], [0.1, 0.2, 0.3]);
      assert.equal(k, HYBRID_RECALL_DEFAULT_VECTOR_K);
      return hits;
    },
    ...extra,
  };
}

function parseSseJson(text: string): any {
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  assert.ok(dataLine, 'missing SSE data line in ' + text);
  return JSON.parse(dataLine.slice('data: '.length));
}

async function postMcp(url: string, body: unknown) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return parseSseJson(text);
}

async function callTool(url: string, id: number, name: string, args: unknown): Promise<any> {
  const response = await postMcp(url, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  assert.ok(response.result, JSON.stringify(response));
  return response.result;
}

test('Gate 2: no index, no query vector, or unavailable index returns exact ledger.query page once with no vector work', async () => {
  const { ledger } = seededLedger();
  const expected = ledger.query({ text: 'alpha', limit: 10 });

  // No index configured: both a plain query and a queryVector stay on the pure FTS path.
  const runtime = new NewtypeRuntime({ ledger });
  await runtime.start();
  try {
    assert.equal(runtime.hybridRecallIndex, null);
    ledger.queryCalls = 0;
    assert.deepEqual(runtime.recall({ text: 'alpha', limit: 10 }), expected);
    assert.equal(ledger.queryCalls, 1);
    ledger.queryCalls = 0;
    assert.deepEqual(runtime.recall({ text: 'alpha', limit: 10, queryVector: [0.1, 0.2, 0.3] }), expected);
    assert.equal(ledger.queryCalls, 1, 'no index means no hybrid helper calls');
  } finally {
    await runtime.stop();
  }

  // Index is available but no vector was supplied: pure ledger query, zero index.search calls.
  const noVectorCounter = { searches: 0 };
  const noVectorIndex = makeIndex([], noVectorCounter);
  const withIndex = new NewtypeRuntime({ ledger, hybridRecallIndex: noVectorIndex });
  await withIndex.start();
  try {
    ledger.queryCalls = 0;
    assert.deepEqual(withIndex.recall({ text: 'alpha', limit: 10 }), expected);
    assert.equal(ledger.queryCalls, 1);
    assert.equal(noVectorCounter.searches, 0);
  } finally {
    await withIndex.stop();
  }

  // sqlite-vec unavailable: queryVector is ignored with the same zero-extra-work pure page.
  const unavailableCounter = { searches: 0 };
  const unavailableIndex = makeIndex([], unavailableCounter, { available: false, reason: 'sqlite-vec unavailable' });
  const unavailableRuntime = new NewtypeRuntime({ ledger, hybridRecallIndex: unavailableIndex });
  await unavailableRuntime.start();
  try {
    ledger.queryCalls = 0;
    assert.deepEqual(unavailableRuntime.recall({ text: 'alpha', limit: 10, queryVector: [0.1, 0.2, 0.3] }), expected);
    assert.equal(ledger.queryCalls, 1);
    assert.equal(unavailableCounter.searches, 0);
  } finally {
    await unavailableRuntime.stop();
  }
});

test('available index + queryVector routes through searchHybridRecall with RRF and default effective-importance decay', async () => {
  const { ledger, first, second, semantic } = seededLedger();
  const embedding = [0.1, 0.2, 0.3];
  const counters = { searches: 0 };
  const index = makeIndex([{ entryId: semantic.id, distance: 0.1 }, { entryId: second.id, distance: 0.2 }], counters);
  const expected = searchHybridRecall({ ledger, index, query: { text: 'alpha', limit: 10 }, embedding }).entries;
  const noDecay = searchHybridRecall({ ledger, index, query: { text: 'alpha', limit: 10 }, embedding, decay: false }).entries;
  assert.notDeepEqual(expected.map((entry) => entry.id), noDecay.map((entry) => entry.id));
  assert.deepEqual(expected.map((entry) => entry.id), [semantic.id, first.id, second.id]);
  assert.ok(expected.some((entry) => entry.id === semantic.id), 'vector-only entry is admitted');
  counters.searches = 0;

  const runtime = new NewtypeRuntime({ ledger, hybridRecallIndex: index });
  await runtime.start();
  try {
    assert.equal(runtime.hybridRecallIndex, index);
    const result = runtime.recall({ text: 'alpha', limit: 10, queryVector: embedding });
    assert.deepEqual(result, expected, 'runtime result must match searchHybridRecall default-decay result');
    assert.equal(counters.searches, 1);
    assert.notDeepEqual(result.map((entry) => entry.id), noDecay.map((entry) => entry.id));
  } finally {
    await runtime.stop();
  }
});

test('vector search errors degrade to the exact lexical page instead of throwing', async () => {
  const { ledger } = seededLedger();
  const expected = ledger.query({ text: 'alpha', limit: 10 });
  let searches = 0;
  const broken: HybridRecallVectorIndex = {
    dimension: 3,
    available: true,
    search() { searches += 1; throw new Error('dimension mismatch'); },
  };
  const runtime = new NewtypeRuntime({ ledger, hybridRecallIndex: broken });
  await runtime.start();
  try {
    assert.doesNotThrow(() => runtime.recall({ text: 'alpha', limit: 10, queryVector: [1, 2, 3] }));
    assert.deepEqual(runtime.recall({ text: 'alpha', limit: 10, queryVector: [1, 2, 3] }), expected);
    assert.equal(searches, 2, 'each vector query attempts search and then falls back');
  } finally {
    await runtime.stop();
  }
});

test('runtime-owned hybrid index closes exactly once on stop/dispose; external and factory ownership behave safely', async () => {
  const { ledger } = seededLedger();

  // Explicitly owned injected index: closed once across repeated stop()/dispose().
  let closeCalls = 0;
  const ownedIndex: HybridRecallVectorIndex = {
    dimension: 3, available: true, search: () => [], close() { closeCalls += 1; },
  };
  const ownedRuntime = new NewtypeRuntime({ ledger, hybridRecallIndex: ownedIndex, ownsHybridRecallIndex: true });
  await ownedRuntime.start();
  assert.equal(ownedRuntime.hybridRecallIndex, ownedIndex);
  await ownedRuntime.stop();
  assert.equal(closeCalls, 1);
  assert.equal(ownedRuntime.hybridRecallIndex, null);
  await ownedRuntime.stop();
  await ownedRuntime.dispose();
  assert.equal(closeCalls, 1);

  // External index (default ownership): runtime never closes it and it remains reusable after restart.
  let externalCloseCalls = 0;
  const externalIndex: HybridRecallVectorIndex = {
    dimension: 3, available: true, search: () => [], close() { externalCloseCalls += 1; },
  };
  const externalRuntime = new NewtypeRuntime({ ledger, hybridRecallIndex: externalIndex });
  await externalRuntime.start();
  await externalRuntime.stop();
  assert.equal(externalCloseCalls, 0);
  assert.equal(externalRuntime.hybridRecallIndex, externalIndex);
  await externalRuntime.start();
  await externalRuntime.stop();
  assert.equal(externalCloseCalls, 0);

  // Lazy factory: awaited in start(), owned by default, reopened on a fresh start().
  let factoryCalls = 0;
  const factoryIndexes: Array<HybridRecallVectorIndex> = [];
  let factoryCloseCalls = 0;
  const factoryRuntime = new NewtypeRuntime({
    ledger,
    hybridRecallIndexFactory: async () => {
      factoryCalls += 1;
      const index: HybridRecallVectorIndex = {
        dimension: 3, available: true, search: () => [], close() { factoryCloseCalls += 1; },
      };
      factoryIndexes.push(index);
      return index;
    },
  });
  assert.equal(factoryRuntime.hybridRecallIndex, null);
  await factoryRuntime.start();
  assert.equal(factoryCalls, 1);
  assert.equal(factoryRuntime.hybridRecallIndex, factoryIndexes[0]);
  await factoryRuntime.stop();
  assert.equal(factoryCloseCalls, 1);
  assert.equal(factoryRuntime.hybridRecallIndex, null);
  await factoryRuntime.start();
  assert.equal(factoryCalls, 2);
  assert.equal(factoryRuntime.hybridRecallIndex, factoryIndexes[1]);
  await factoryRuntime.dispose();
  assert.equal(factoryCloseCalls, 2);

  // A failing factory never blocks startup and leaves the pure-FTS5 path active.
  const failedFactoryRuntime = new NewtypeRuntime({
    ledger,
    hybridRecallIndexFactory: async () => { throw new Error('sqlite-vec missing'); },
  });
  await failedFactoryRuntime.start();
  assert.equal(failedFactoryRuntime.hybridRecallIndex, null);
  assert.deepEqual(failedFactoryRuntime.recall({ text: 'alpha', limit: 10, queryVector: [0.1, 0.2, 0.3] }), sortedAlpha(ledger));
  await failedFactoryRuntime.stop();
});

function sortedAlpha(ledger: InMemoryRecallLedger): readonly RecallEntry[] {
  return ledger.query({ text: 'alpha', limit: 10 });
}

test('MCP newtype.recall accepts strict queryVector and keeps exactly four universal tools', async () => {
  const { ledger, second, semantic } = seededLedger();
  const embedding = [0.1, 0.2, 0.3];
  const counters = { searches: 0 };
  const index = makeIndex([{ entryId: semantic.id, distance: 0.1 }, { entryId: second.id, distance: 0.2 }], counters);
  const expected = searchHybridRecall({ ledger, index, query: { text: 'alpha', limit: 10 }, embedding }).entries.map((entry) => ({
    id: entry.id, ts: entry.ts, kind: entry.kind, text: entry.text,
    ...(entry.region !== undefined ? { region: entry.region } : {}),
    ...(entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
  }));
  counters.searches = 0;

  const runtime = new NewtypeRuntime({ ledger, hybridRecallIndex: index });
  await runtime.start();
  const handle = await startNewtypeMcpHttpServer(runtime);
  try {
    const listed = await postMcp(handle.url, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const tools = listed.result.tools as Array<{ name: string; inputSchema: Record<string, unknown> }>;
    assert.deepEqual(tools.map((tool) => tool.name), ['newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall']);
    assert.equal(tools.length, 4, 'no new top-level MCP primitive');
    assert.ok(JSON.stringify(tools.find((tool) => tool.name === 'newtype.recall')?.inputSchema).includes('queryVector'));

    const hybrid = await callTool(handle.url, 2, 'newtype.recall', { text: 'alpha', limit: 10, queryVector: embedding });
    assert.equal(hybrid.isError, undefined, JSON.stringify(hybrid));
    assert.deepEqual(hybrid.structuredContent.entries, expected);
    assert.equal(counters.searches, 1);

    const badVector = await callTool(handle.url, 3, 'newtype.recall', { text: 'alpha', queryVector: ['bad'] });
    assert.equal(badVector.isError, true);
    const emptyVector = await callTool(handle.url, 4, 'newtype.recall', { text: 'alpha', queryVector: [] });
    assert.equal(emptyVector.isError, true);
    const tooWide = await callTool(handle.url, 5, 'newtype.recall', { text: 'alpha', queryVector: new Array(4097).fill(0) });
    assert.equal(tooWide.isError, true);
    const extraField = await callTool(handle.url, 6, 'newtype.recall', { text: 'alpha', unexpected: true });
    assert.equal(extraField.isError, true, 'recall schema remains .strict()');
  } finally {
    await handle.close();
    await runtime.stop();
  }
});
