import test from 'node:test';
import assert from 'node:assert/strict';
import { InframeMcpServer } from '../src/index.js';

test('InframeMcpServer enforces host permission modes and blocks unapproved mutations', async () => {
  const server = new InframeMcpServer();
  server.registerHandler('inframe_get_attention_context', async () => ({ blocks: ['eq_1'] }));
  server.registerHandler('inframe_render_frame', async (args) => ({ rendered: args.anchorFingerprint }));

  // Read-only always allowed in observe_only
  server.setPermissionMode('observe_only');
  const readRes = await server.callTool('inframe_get_attention_context', {});
  assert.equal(readRes.ok, true);

  const denied = await server.callTool('inframe_render_frame', { anchorFingerprint: 'pdf:eq1' });
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.code, 'PERMISSION_DENIED');

  // ask_before_acting requires explicit host-side userApproved=true
  server.setPermissionMode('ask_before_acting');
  const needsApproval = await server.callTool('inframe_render_frame', { anchorFingerprint: 'pdf:eq1' });
  assert.equal(needsApproval.ok, false);
  if (!needsApproval.ok) assert.equal(needsApproval.code, 'APPROVAL_REQUIRED');

  const approved = await server.callTool(
    'inframe_render_frame',
    { anchorFingerprint: 'pdf:eq1' },
    { userApproved: true },
  );
  assert.equal(approved.ok, true);
});
