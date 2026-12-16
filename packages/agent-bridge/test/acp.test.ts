import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAcpSessionNewRequest, encodeAcpStdioFrame } from '../src/acp.js';

test('ACP v1 session/new injects @inframe/mcp-server and encodes single-line newline-delimited JSON-RPC', () => {
  const req = buildAcpSessionNewRequest(1, 'C:\\workspace', {
    name: 'inframe',
    command: 'node',
    args: ['packages/mcp-server/dist/src/index.js'],
  });

  const frame = encodeAcpStdioFrame(req);
  assert.ok(frame.endsWith('\n'));
  assert.equal(frame.slice(0, -1).includes('\n'), false);

  const parsed = JSON.parse(frame.trim()) as { method: string; params: { mcpServers: Array<{ name: string }> } };
  assert.equal(parsed.method, 'session/new');
  assert.equal(parsed.params.mcpServers[0].name, 'inframe');
});
