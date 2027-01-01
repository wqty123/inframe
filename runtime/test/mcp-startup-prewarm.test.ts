import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NewtypeRuntime,
  prewarmNewtypeMcpPaths,
  startNewtypeMcpHttpServer,
} from '../src/index.js';

test('#374 MCP startup prewarm is idempotent and leaves the caller runtime untouched', async () => {
  const runtime = new NewtypeRuntime();
  await prewarmNewtypeMcpPaths(runtime);
  await prewarmNewtypeMcpPaths(runtime);
  assert.equal(runtime.getState(), 'STOPPED', 'prewarm uses its own throwaway runtime');
  const { createNewtypeMcpServer } = await import('../src/index.js');
  const server = createNewtypeMcpServer(runtime, {});
  const tools = (server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools;
  assert.deepEqual(Object.keys(tools), ['newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall']);
});

test('#374 startNewtypeMcpHttpServer prewarms initialize/tools-list over loopback and can opt out', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    fetchCalls += 1;
    return await originalFetch(input, init);
  }) as typeof fetch;
  try {
    const runtime = new NewtypeRuntime();
    const observations: unknown[] = [];
    const handle = await startNewtypeMcpHttpServer(runtime, {
      port: 0,
      onLocalSlaObservation: (observation) => observations.push(observation),
    });
    try {
      assert.ok(fetchCalls >= 2, 'startup must self-warm initialize and tools/list');
      assert.equal(observations.length, 0, 'prewarm must not invoke any tools/call');
    } finally {
      await handle.close();
    }

    fetchCalls = 0;
    const runtime2 = new NewtypeRuntime();
    const handle2 = await startNewtypeMcpHttpServer(runtime2, { port: 0, prewarm: false });
    try {
      assert.equal(fetchCalls, 0, 'prewarm:false must avoid loopback warm requests');
    } finally {
      await handle2.close();
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
