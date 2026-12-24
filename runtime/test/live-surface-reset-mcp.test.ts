import test from 'node:test';
import assert from 'node:assert/strict';
import { InframeRuntime, startInframeMcpHttpServer } from '../src/index.js';

function parseSseJson(text: string): any {
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  assert.ok(dataLine, `missing SSE data line in ${text}`);
  return JSON.parse(dataLine.slice('data: '.length));
}

async function postMcp(url: string, body: unknown) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { res, text, json: res.status === 200 ? parseSseJson(text) : null };
}

let nextId = 0;
function toolCall(name: string, args: unknown) {
  nextId += 1;
  return { jsonrpc: '2.0', id: nextId, method: 'tools/call', params: { name, arguments: args } };
}

test('MCP accepts liveSurface.dissolved and spatial.live_surface_reset restores/ persists initial state', async () => {
  const rt = new InframeRuntime();
  const handle = await startInframeMcpHttpServer(rt, {});
  try {
    assert.equal(rt.getState(), 'ACTIVE');
    const painted = await postMcp(handle.url, toolCall('inframe.paint', {
      op: {
        op: 'upsert', id: 'live-mcp', rect: { x: 10, y: 20, width: 400, height: 260 }, kind: 'callout', content: 'live',
        liveSurface: {
          expression: 'a*x', xRange: [0, 10],
          sliders: [{ id: 'a', min: 0, max: 1, value: 0.5 }],
          nodes: [{ id: 'n1', x: 0.2, y: 0.3 }],
        },
      },
    }));
    assert.equal(painted.res.status, 200);
    assert.equal(painted.json.result.structuredContent.ok, true);
    assert.equal(rt.overlay.get('live-mcp')?.liveSurface?.sliders?.[0]?.value, 0.5);

    // The zod paint schema accepts the persisted dissolve flag and exposes it to host renders.
    const paintedDissolved = await postMcp(handle.url, toolCall('inframe.paint', {
      op: {
        op: 'upsert', id: 'live-mcp-2', rect: { x: 10, y: 300, width: 400, height: 260 }, kind: 'callout', content: 'dissolved',
        liveSurface: { expression: 'x', dissolved: true },
      },
    }));
    assert.equal(paintedDissolved.res.status, 200);
    assert.equal(rt.overlay.get('live-mcp-2')?.liveSurface?.dissolved, true);

    rt.ingestUiEvents([
      { cardId: 'live-mcp', action: 'liveSurface.state', tsMs: Date.now(), data: { event: 'liveSurface.state', id: 'live-mcp', params: { a: 0.9 }, nodes: [{ id: 'n1', x: 0.8, y: 0.7 }] } },
      { cardId: 'live-mcp', action: 'liveSurface.dissolved', tsMs: Date.now() + 1, data: { event: 'liveSurface.dissolved', id: 'live-mcp', dissolved: true } },
    ]);
    assert.equal(rt.overlay.get('live-mcp')?.liveSurface?.sliders?.[0]?.value, 0.9);
    assert.equal(rt.overlay.get('live-mcp')?.liveSurface?.dissolved, true);

    const reset = await postMcp(handle.url, toolCall('inframe.act', {
      action: { id: 'reset-live', kind: 'spatial.live_surface_reset', summary: 'reset the live surface', payload: { id: 'live-mcp' } },
    }));
    assert.equal(reset.res.status, 200);
    assert.equal(reset.json.result.structuredContent.ok, true);
    assert.equal(reset.json.result.structuredContent.details.reset, true);
    const restored = rt.overlay.get('live-mcp');
    assert.equal(restored?.liveSurface?.sliders?.[0]?.value, 0.5);
    assert.equal(restored?.liveSurface?.nodes?.[0]?.x, 0.2);
    assert.equal(restored?.liveSurface?.dissolved, undefined);
    assert.equal(rt.spatialLayerFS.status('screen', 'main')?.entries.find((e) => e.entryId === 'live-mcp')?.op.op, 'upsert');
  } finally {
    await handle.close();
    await rt.stop();
  }
});