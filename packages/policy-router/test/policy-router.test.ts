import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSafePolicy,
  DefaultSafetyInspector,
  negotiateWriteDepth,
} from '../src/index.js';

test('DefaultSafetyInspector hard-blocks anti-cheat and PPL processes even if whitelisted', () => {
  const inspector = new DefaultSafetyInspector();
  inspector.setWhitelist(['game.exe', 'drm_player.exe', 'galgame.exe']);

  const ac = inspector.inspect({ pid: 1, exeName: 'game.exe', isProtectedPpl: false, detectedAntiCheats: ['EAC'] });
  assert.equal(ac.allowed, false);

  const ppl = inspector.inspect({ pid: 2, exeName: 'drm_player.exe', isProtectedPpl: true, detectedAntiCheats: [] });
  assert.equal(ppl.allowed, false);

  const ok = inspector.inspect({ pid: 3, exeName: 'galgame.exe', isProtectedPpl: false, detectedAntiCheats: [] });
  assert.equal(ok.allowed, true);
});

test('createSafePolicy enforces hard excludes and negotiateWriteDepth follows explicit fallbackChain', () => {
  const pol = createSafePolicy({
    id: 'pol_zh_only',
    from: '接下来我屏幕上只能有中文',
    scope: 'all_text_surfaces',
    transform: 'translate->zh',
    exclude: ['code_block'],
    fallbackChain: [3, 2, 1],
    executionTier: 'local_fast_path',
    since: 0,
    until: 'revoked',
    active: true,
  });

  assert.ok(pol.exclude.includes('password_field'));
  assert.ok(pol.exclude.includes('editable_input'));

  const blocked = negotiateWriteDepth(pol, 3, 'password_field');
  assert.equal(blocked.ok, false);

  const negotiated = negotiateWriteDepth(pol, 2);
  assert.equal(negotiated.ok, true);
  if (negotiated.ok) {
    assert.equal(negotiated.value.selectedDepth, 2);
    assert.equal(negotiated.value.degraded, true);
  }
});
