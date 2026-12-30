import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  ConsistencyLens,
  InframeRuntime,
  LANGUAGE_POLICY_DEFAULT_EXCLUDES,
  TransformSessionRegistry,
  evaluateGlobalLanguagePolicy,
  normalizeGlobalLanguagePolicy,
  type ClaimRecord,
  type GlobalLanguagePolicy,
  type GlobalLanguagePolicyInput,
  type Rect,
} from '../src/index.js';

const BOUNDS: Rect = { x: 10, y: 20, width: 120, height: 24 };
const TARGET = { elementId: 'promote-el-1', bounds: { x: 0, y: 0, width: 200, height: 40 }, sourceHwnd: 77 };

function claim(overrides: Partial<ClaimRecord> & Pick<ClaimRecord, 'claimId' | 'hwnd'>): ClaimRecord {
  return {
    bounds: BOUNDS,
    subjectKey: 'invoice.total',
    normalizedText: '100',
    sourceRef: 'promote:' + overrides.claimId,
    qpcTick: 1,
    ...overrides,
  };
}

function enabledPolicy(targetLanguage: string, extra: Partial<GlobalLanguagePolicyInput> = {}): GlobalLanguagePolicy {
  const policy = normalizeGlobalLanguagePolicy({ targetLanguage, enabled: true, ...extra });
  assert.ok(policy, `expected ${targetLanguage} to normalize`);
  return policy;
}

test('promoted production exports are wired into InframeRuntime', () => {
  const runtime = new InframeRuntime();
  assert.ok(runtime.transformSessions instanceof TransformSessionRegistry);
  assert.ok(runtime.consistencyLens instanceof ConsistencyLens, 'consistency lens is default-on production wiring');
  assert.equal(new InframeRuntime({ consistencyLens: false }).consistencyLens, null, 'explicit false still opts out');
  assert.equal(runtime.getLanguagePolicy(), null, 'global language policy is opt-in');
  assert.equal(typeof ConsistencyLens, 'function');
  assert.equal(typeof evaluateGlobalLanguagePolicy, 'function');
  assert.equal(typeof normalizeGlobalLanguagePolicy, 'function');

  const indexSource = readFileSync(new URL('../../src/index.ts', import.meta.url), 'utf8');
  assert.equal(indexSource.includes('@experimental'), false, 'index.ts must no longer mark these modules experimental');
  assert.match(indexSource, /export \* from '\.\/language-policy\.js';/);
});

test('default-safe gating: no policy or lens state is active without explicit opt-in', () => {
  const runtime = new InframeRuntime();
  const disabled = runtime.evaluateLanguagePolicySurface('text');
  assert.equal(disabled.apply, false);
  assert.equal(disabled.reason, 'disabled');
  assert.equal(disabled.targetLocale, null);
  assert.equal(runtime.openLanguagePolicyTransformSession(TARGET), null);
  assert.equal(runtime.transformSessions.size, 0);

  // Supplying a rule without enabled:true is still inert (strict opt-in).
  const unenabled = new InframeRuntime({ languagePolicy: { targetLanguage: 'zh' } });
  assert.equal(unenabled.getLanguagePolicy()?.enabled, false);
  assert.equal(unenabled.evaluateLanguagePolicySurface('text').apply, false);
  assert.equal(unenabled.openLanguagePolicyTransformSession(TARGET), null);

  const optedIn = new InframeRuntime({ consistencyLens: true });
  assert.ok(optedIn.consistencyLens instanceof ConsistencyLens);
});

test('EN / JA / ZH global language policy normalizes each target and its locale', () => {
  const expected: ReadonlyArray<readonly [string, string]> = [
    ['en', 'en'],
    ['ja', 'ja'],
    ['zh', 'zh-CN'],
  ];
  for (const [target, locale] of expected) {
    const policy = enabledPolicy(target);
    assert.equal(policy.targetLanguage, target);
    assert.equal(policy.targetLocale, locale);
    const decision = evaluateGlobalLanguagePolicy(policy, 'text');
    assert.equal(decision.apply, true, target);
    assert.equal(decision.targetLanguage, target);
    assert.equal(decision.targetLocale, locale);
    assert.equal(decision.reason, 'apply');
  }
  assert.equal(normalizeGlobalLanguagePolicy({ targetLanguage: 'fr', enabled: true }), null);
  assert.equal(normalizeGlobalLanguagePolicy(undefined), null);
  const traditional = enabledPolicy('zh-TW');
  assert.equal(traditional.targetLanguage, 'zh');
  assert.equal(traditional.targetLocale, 'zh-TW');
});

test('global language policy excludes code, terminal and password surfaces by default', () => {
  const policy = enabledPolicy('zh');
  for (const kind of ['code_block', 'terminal', 'password_field', 'ide_editor', 'editable_input', 'math_formula']) {
    assert.equal(policy.exclude.includes(kind as never), true, kind);
    const decision = evaluateGlobalLanguagePolicy(policy, kind);
    assert.equal(decision.apply, false, kind);
    assert.equal(decision.reason, 'excluded', kind);
    assert.equal(decision.targetLocale, null, kind);
  }
  // Common aliases normalize to the same protected classes.
  assert.equal(evaluateGlobalLanguagePolicy(policy, 'code').reason, 'excluded');
  assert.equal(evaluateGlobalLanguagePolicy(policy, 'terminals').reason, 'excluded');
  assert.equal(evaluateGlobalLanguagePolicy(policy, 'password').reason, 'excluded');
  assert.equal(evaluateGlobalLanguagePolicy(policy, 'password_input').reason, 'excluded');
  assert.equal(evaluateGlobalLanguagePolicy(policy, 'mystery_surface').apply, false);
  assert.equal(evaluateGlobalLanguagePolicy(policy, 'mystery_surface').reason, 'unknown_surface');

  // Explicit exclude input can add classes but never removes the default safety set.
  const explicit = enabledPolicy('ja', { exclude: ['math_formula'] });
  for (const kind of ['code_block', 'terminal', 'password_field']) {
    assert.equal(explicit.exclude.includes(kind as never), true, kind);
  }
  assert.deepEqual([...LANGUAGE_POLICY_DEFAULT_EXCLUDES].sort(), [...policy.exclude].sort());
  const emptyExclude = enabledPolicy('en', { exclude: [] });
  assert.equal(evaluateGlobalLanguagePolicy(emptyExclude, 'password_field').apply, false);
  assert.equal(evaluateGlobalLanguagePolicy(emptyExclude, 'code_block').apply, false);
  assert.equal(evaluateGlobalLanguagePolicy(emptyExclude, 'terminal').apply, false);
});

test('runtime language policy gates session creation and can be replaced or cleared', () => {
  const runtime = new InframeRuntime({ languagePolicy: { targetLanguage: 'zh', enabled: true } });
  const allowed = runtime.evaluateLanguagePolicySurface('text');
  assert.equal(allowed.apply, true);
  assert.equal(allowed.targetLocale, 'zh-CN');
  const session = runtime.openLanguagePolicyTransformSession(TARGET);
  assert.ok(session);
  assert.equal(session.localeProfile.locale, 'zh-CN');
  assert.equal(runtime.transformSessions.size, 1);

  assert.equal(runtime.openLanguagePolicyTransformSession(TARGET, { surfaceKind: 'code_block' }), null);
  assert.equal(runtime.openLanguagePolicyTransformSession(TARGET, { surfaceKind: 'terminal' }), null);
  assert.equal(runtime.openLanguagePolicyTransformSession(TARGET, { surfaceKind: 'password_field' }), null);
  assert.equal(runtime.transformSessions.size, 1, 'excluded surfaces never create sessions');

  runtime.setLanguagePolicy({ targetLanguage: 'ja', enabled: true });
  assert.equal(runtime.evaluateLanguagePolicySurface('text').targetLocale, 'ja');
  runtime.setLanguagePolicy(null);
  assert.equal(runtime.getLanguagePolicy(), null);
  assert.equal(runtime.evaluateLanguagePolicySurface('text').apply, false);
});

test('runtime lifecycle evicts transform sessions and consistency claims by hwnd and on reset', () => {
  const runtime = new InframeRuntime({
    languagePolicy: { targetLanguage: 'zh', enabled: true },
    consistencyLens: true,
  });
  const lens = runtime.consistencyLens;
  assert.ok(lens);
  assert.ok(runtime.openLanguagePolicyTransformSession(TARGET));
  lens.addClaim(claim({ claimId: 'claim:a', hwnd: 77, numericValue: 10, normalizedText: '10' }));
  lens.addClaim(claim({ claimId: 'claim:b', hwnd: 77, numericValue: 20, normalizedText: '20' }));
  assert.equal(lens.validate().length, 1);

  runtime.ingestExternalWindowActivity([{ hwnd: 77, reason: 'window_closed', tsMs: 1000 }]);
  assert.equal(runtime.transformSessions.size, 0, 'closed hwnd transform sessions are disposed');
  assert.equal(lens.claimsForHwnd(77).length, 0, 'closed hwnd consistency claims are evicted');

  assert.ok(runtime.openLanguagePolicyTransformSession(TARGET));
  lens.addClaim(claim({ claimId: 'claim:c', hwnd: 88, numericValue: 10, normalizedText: '10' }));
  runtime.resetTransientState();
  assert.equal(runtime.transformSessions.size, 0, 'reset disposes transform sessions');
  assert.equal(lens.listClaims().length, 0, 'reset clears the opt-in consistency lens');
});
