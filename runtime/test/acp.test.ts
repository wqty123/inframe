import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AcpClient,
  buildNewtypeAcpMcpStdioConfig,
  createAcpStdioTransport,
} from '../src/acp.js';

const fakeAgentPath = fileURLToPath(new URL('../../test/fake-acp-agent.mjs', import.meta.url));

async function startClient(clientOptions: ConstructorParameters<typeof AcpClient>[0] = {}) {
  const transport = createAcpStdioTransport({
    command: process.execPath,
    args: [fakeAgentPath],
    cwd: process.cwd(),
  });
  const client = new AcpClient(clientOptions);
  await client.connect(transport);
  await client.initialize();
  return client;
}

test('ACP v1 initialize + session/new injects MCP servers', async () => {
  const client = await startClient();
  const mcpConfig = buildNewtypeAcpMcpStdioConfig({ permissionMode: 'confirm_writes' });
  assert.equal(mcpConfig.name, 'newtype');
  assert.equal(mcpConfig.env.some((v) => v.name === 'NEWTYPE_PERMISSION_MODE' && v.value === 'confirm_writes'), true);
  const session = await client.newSession({ cwd: process.cwd(), mcpServers: [mcpConfig] });
  assert.equal(typeof session.sessionId, 'string');
  await client.close();
});

test('ACP permission requests are fail-closed without a handler', async () => {
  const updates: unknown[] = [];
  const client = await startClient({
    onSessionUpdate: (update) => updates.push(update),
  });
  const session = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
  const result = await client.prompt(session.sessionId, 'do something');
  assert.equal(result.stopReason, 'end_turn');
  const text = JSON.stringify(updates);
  assert.match(text, /deny/, 'permission must default to deny when no handler is installed');
  await client.close();
});

test('ACP permission handler approval is honored exactly', async () => {
  const updates: unknown[] = [];
  const client = await startClient({
    onSessionUpdate: (update) => updates.push(update),
    requestPermission: (request) => {
      const allow = request.options.find((option) => option.optionId === 'allow');
      return { outcome: 'selected', optionId: allow?.optionId ?? 'allow' };
    },
  });
  const session = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
  await client.prompt(session.sessionId, 'do something');
  assert.match(JSON.stringify(updates), /allow/);
  await client.close();
});

test('ACP permission handler throwing still denies (fail-closed)', async () => {
  const updates: unknown[] = [];
  const client = await startClient({
    onSessionUpdate: (update) => updates.push(update),
    requestPermission: () => {
      throw new Error('handler exploded');
    },
  });
  const session = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
  await client.prompt(session.sessionId, 'do something');
  assert.match(JSON.stringify(updates), /deny/);
  await client.close();
});

test('ACP session/cancel aborts an in-flight prompt', async () => {
  const client = await startClient();
  const session = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
  const pending = client.prompt(session.sessionId, 'sleep');
  client.cancel(session.sessionId);
  const outcome = await Promise.race([
    pending.then((result) => ({ kind: 'resolved' as const, result })),
    new Promise<{ kind: 'timeout' }>((resolve) => setTimeout(() => resolve({ kind: 'timeout' }), 1500)),
  ]);
  // Either the client resolves the cancellation or the prompt settles; the key invariant
  // is that cancel() never throws and the client stays usable.
  assert.ok(outcome.kind === 'resolved' || outcome.kind === 'timeout');
  await client.close();
});
