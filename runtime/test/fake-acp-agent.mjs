// Minimal fake ACP agent (JSON-RPC 2.0 NDJSON over stdio) for subprocess tests.
let buffer = '';
const sessions = new Map();
const pendingPerms = new Map();

function send(frame) { process.stdout.write(JSON.stringify(frame) + '\n'); }

function handle(msg) {
  // Result frames answering our permission requests carry no method.
  if (msg.method === undefined) {
    if (msg.id !== undefined && pendingPerms.has(msg.id)) {
      const respond = pendingPerms.get(msg.id);
      pendingPerms.delete(msg.id);
      const outcome = msg.result?.outcome?.outcome ?? msg.result?.outcome?.optionId ?? 'unknown';
      respond(outcome + ':' + (msg.result?.outcome?.optionId ?? ''));
    }
    return;
  }
  const { id, method, params } = msg;
  if (id === undefined) return; // client notification, e.g. session/cancel
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: {
      protocolVersion: 1,
      agentCapabilities: { loadSession: false, promptCapabilities: { image: false, audio: false, embeddedContext: false } },
      agentInfo: { name: 'fake-acp-agent', version: '0.0.1' },
    }});
    return;
  }
  if (method === 'session/new') {
    const sessionId = 'sess-' + sessions.size;
    sessions.set(sessionId, { mcpServers: params?.mcpServers ?? [] });
    send({ jsonrpc: '2.0', id, result: { sessionId } });
    return;
  }
  if (method === 'session/prompt') {
    const sessionId = params?.sessionId;
    if (!sessions.has(sessionId)) {
      send({ jsonrpc: '2.0', id, error: { code: -32002, message: 'session not found' } });
      return;
    }
    if (params?.prompt?.[0]?.text === 'sleep') {
      // Never resolves on its own — used to verify cancellation semantics.
      pendingPerms.set('prompt-hang:' + sessionId, () => {});
      return;
    }
    const permId = 'perm-1';
    send({ jsonrpc: '2.0', id: permId, method: 'session/request_permission', params: {
      sessionId,
      toolCall: { toolCallId: 'tc-1', title: 'run dangerous thing', kind: 'execute' },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    }});
    pendingPerms.set(permId, (outcome) => {
      send({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'perm outcome: ' + outcome } },
      }});
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    });
    return;
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'unknown method ' + method } });
}

process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  for (;;) {
    const nl = buffer.indexOf('\n');
    if (nl < 0) return;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    handle(msg);
  }
});
