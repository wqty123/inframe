import assert from 'node:assert/strict';
import test from 'node:test';
import { InframeRuntime, startInframeMcpHttpServer } from '../src/index.js';
import type { LocalSlaObservation, ObserveResult } from '../src/index.js';

const PROFILE_KEY = 'INFRAME_OBSERVE_PROFILE';
const FORMAT_KEY = 'INFRAME_MCP_RESULT_FORMAT';

function parseSseData(text: string): any {
  const line = text.split('\n').find((item) => item.startsWith('data: '));
  return JSON.parse(line === undefined ? text : line.slice('data: '.length));
}

async function callObserve(url: string, id: number): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0', id, method: 'tools/call',
      params: { name: 'inframe.observe', arguments: { viewMode: 'spotlight' } },
    }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text.slice(0, 200));
  const json = parseSseData(text);
  assert.equal(json.error, undefined, JSON.stringify(json.error));
  assert.equal(json.result?.isError, undefined, JSON.stringify(json.result).slice(0, 200));
  return json.result;
}

test('round67 observe JSON tail serializes the result once and measures only profile-on jsonToolResult', async () => {
  const previousProfile = process.env[PROFILE_KEY];
  const previousFormat = process.env[FORMAT_KEY];
  const rt = new InframeRuntime();
  await rt.start();
  let captured: ObserveResult | null = null;
  const originalObserve = rt.observe.bind(rt);
  (rt as unknown as { observe: typeof rt.observe }).observe = (request, nowTs) => {
    captured = originalObserve(request, nowTs);
    return captured;
  };
  const observations: LocalSlaObservation[] = [];
  const handle = await startInframeMcpHttpServer(rt, {
    onLocalSlaObservation: (observation) => observations.push(observation),
  });
  const originalStringify = JSON.stringify;
  let directCalls = 0;
  let directMs = 0;
  let delayResultStringifyMs = 0;
  try {
    process.env[FORMAT_KEY] = 'dual';
    delete process.env[PROFILE_KEY];
    JSON.stringify = function (value: unknown, ...rest: unknown[]): string | undefined {
      const isResult = value === captured && value !== null;
      if (!isResult) return (originalStringify as (...args: unknown[]) => string | undefined)(value, ...rest);
      directCalls += 1;
      if (delayResultStringifyMs > 0) {
        const until = performance.now() + delayResultStringifyMs;
        while (performance.now() < until) { /* measureable serialization work */ }
      }
      const started = performance.now();
      const text = (originalStringify as (...args: unknown[]) => string | undefined)(value, ...rest);
      directMs += performance.now() - started;
      return text;
    } as unknown as typeof JSON.stringify;

    // Profile OFF: one legacy dual stringification, no jsonToolResultMs field.
    captured = null; directCalls = 0; directMs = 0; observations.length = 0;
    const offResult = await callObserve(handle.url, 1);
    assert.equal(directCalls, 1, 'default dual observe serializes the result object exactly once');
    assert.equal(observations.length, 1);
    assert.equal(Object.hasOwn(observations[0] as object, 'jsonToolResultMs'), false);
    for (const key of ['spotlightMs', 'revisionsMs', 'assembleMs', 'clampMs'] as const) {
      assert.equal(Object.hasOwn(observations[0] as object, key), false, 'profile-off must omit ' + key);
    }
    assert.deepEqual(JSON.parse(offResult.content[0].text), captured);
    assert.deepEqual(offResult.structuredContent, captured);

    // Profile ON: still one direct stringify, and jsonToolResultMs covers measured work.
    process.env[PROFILE_KEY] = '1';
    captured = null; directCalls = 0; directMs = 0; delayResultStringifyMs = 4; observations.length = 0;
    const onResult = await callObserve(handle.url, 2);
    const onObservation = observations[0] as LocalSlaObservation;
    assert.equal(directCalls, 1, 'profile-on observe still serializes the result object exactly once');
    assert.equal(typeof onObservation.jsonToolResultMs, 'number');
    assert.ok((onObservation.jsonToolResultMs as number) >= 4,
      'jsonToolResultMs must cover the jsonToolResult->JSON.stringify work: ' + onObservation.jsonToolResultMs);
    assert.ok((onObservation.jsonToolResultMs as number) + 0.5 >= directMs,
      'jsonToolResultMs must at least cover the inner JSON.stringify duration');
    assert.deepEqual(JSON.parse(onResult.content[0].text), captured);
    assert.deepEqual(onResult.structuredContent, captured);

    // Structured format intentionally omits the legacy text copy: zero direct JSON.stringify.
    delayResultStringifyMs = 0;
    process.env[FORMAT_KEY] = 'structured';
    captured = null; directCalls = 0; directMs = 0; observations.length = 0;
    const structured = await callObserve(handle.url, 3);
    assert.equal(directCalls, 0, 'structured result avoids the duplicate legacy text serialization');
    assert.deepEqual(structured.content, []);
    assert.deepEqual(structured.structuredContent, captured);
    assert.equal(typeof (observations[0] as LocalSlaObservation).jsonToolResultMs, 'number');
  } finally {
    JSON.stringify = originalStringify;
    if (previousProfile === undefined) delete process.env[PROFILE_KEY];
    else process.env[PROFILE_KEY] = previousProfile;
    if (previousFormat === undefined) delete process.env[FORMAT_KEY];
    else process.env[FORMAT_KEY] = previousFormat;
    await handle.close();
    await rt.stop();
  }
});
