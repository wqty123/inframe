import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LANGUAGE_POLICY_DEFAULT_EXCLUDES,
  LANGUAGE_POLICY_HARD_EXCLUDES,
  LANGUAGE_POLICY_MAX_EXCLUDE_ENTRIES,
  LANGUAGE_POLICY_MAX_ID_CHARS,
  LANGUAGE_POLICY_MAX_SURFACE_KIND_CHARS,
  evaluateGlobalLanguagePolicy,
  isLanguagePolicySurfaceExcluded,
  normalizeGlobalLanguagePolicy,
  normalizeGlobalLanguageTarget,
  normalizeLanguagePolicySurfaceKind,
} from '../src/index.js';
import type { GlobalLanguagePolicy } from '../src/index.js';

const BASE_DEFAULT_EXCLUDES = [...LANGUAGE_POLICY_DEFAULT_EXCLUDES].sort();

test('surface-kind alias lookup ignores prototype keys and bounds over-long hostile strings', () => {
  for (const poison of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
    const kind = normalizeLanguagePolicySurfaceKind(poison);
    assert.equal(typeof kind, 'string', poison + ' must normalize to a string, not an inherited object');
    assert.equal(kind, poison.toLowerCase());
  }
  assert.equal(normalizeLanguagePolicySurfaceKind('  Code-Block  '), 'code_block');
  assert.equal(normalizeLanguagePolicySurfaceKind('Terminals'), 'terminal');
  assert.equal(normalizeLanguagePolicySurfaceKind('editable-input'), 'editable_input');
  assert.equal(normalizeLanguagePolicySurfaceKind('Math'), 'math_formula');
  assert.equal(normalizeLanguagePolicySurfaceKind('prose'), 'text');
  assert.equal(normalizeLanguagePolicySurfaceKind(null), '');
  assert.equal(normalizeLanguagePolicySurfaceKind({}), '');
  assert.equal(normalizeLanguagePolicySurfaceKind('x'.repeat(LANGUAGE_POLICY_MAX_SURFACE_KIND_CHARS + 1)), '');
  assert.equal(normalizeLanguagePolicySurfaceKind(' text '), 'text');

  const policy = normalizeGlobalLanguagePolicy({ targetLanguage: 'en', enabled: true });
  assert.ok(policy);
  for (const poison of ['__proto__', 'constructor', 'toString']) {
    const decision = evaluateGlobalLanguagePolicy(policy, poison);
    assert.equal(decision.apply, false, poison);
    assert.equal(decision.reason, 'unknown_surface', poison);
    assert.equal(typeof decision.surfaceKind, 'string', poison);
  }
  const hugeDecision = evaluateGlobalLanguagePolicy(policy, 'x'.repeat(LANGUAGE_POLICY_MAX_SURFACE_KIND_CHARS + 50));
  assert.equal(hugeDecision.apply, false);
  assert.equal(hugeDecision.surfaceKind, '');
  assert.equal(hugeDecision.reason, 'unknown_surface');

  // Prototype-looking exclusions can never add an object or change the safety set.
  const poisonedExcludes = normalizeGlobalLanguagePolicy({
    targetLanguage: 'ja', enabled: true, exclude: ['__proto__', 'constructor', 'toString'],
  });
  assert.ok(poisonedExcludes);
  assert.equal(poisonedExcludes.exclude.every((kind) => typeof kind === 'string'), true);
  assert.deepEqual([...poisonedExcludes.exclude].sort(), BASE_DEFAULT_EXCLUDES);
});

test('malformed locales, mixed-script tags and over-long locale inputs fail closed to undefined', () => {
  for (const bad of [undefined, null, 42, {}, [], '', '   ', 'fr', 'de-DE',
    'en-'.repeat(40), 'en-Latn-'.repeat(20), 'ja-Latn', 'ja-Latn-JP', 'en-Jpan', 'en-Cyrl', 'zh-Cyrl']) {
    assert.equal(normalizeGlobalLanguageTarget(bad), undefined, JSON.stringify(bad));
  }
  assert.equal(normalizeGlobalLanguageTarget('en'), 'en');
  assert.equal(normalizeGlobalLanguageTarget('en-US'), 'en');
  assert.equal(normalizeGlobalLanguageTarget('ja-JP'), 'ja');
  assert.equal(normalizeGlobalLanguageTarget('zh'), 'zh');
  assert.equal(normalizeGlobalLanguageTarget('zh-Hans'), 'zh');
  assert.equal(normalizeGlobalLanguageTarget('zh-Hant-TW'), 'zh');
  assert.equal(normalizeGlobalLanguageTarget('zh_CN'), 'zh');
});

test('malformed policy inputs are rejected or normalized fail-closed', () => {
  assert.equal(normalizeGlobalLanguagePolicy(undefined), null);
  assert.equal(normalizeGlobalLanguagePolicy(null), null);
  assert.equal(normalizeGlobalLanguagePolicy([] as never), null);
  assert.equal(normalizeGlobalLanguagePolicy('en' as never), null);
  assert.equal(normalizeGlobalLanguagePolicy({ targetLanguage: 'ja-Latn', enabled: true }), null);
  assert.equal(normalizeGlobalLanguagePolicy({ targetLanguage: 'en', enabled: true, id: 'x'.repeat(LANGUAGE_POLICY_MAX_ID_CHARS + 1) }), null);
  assert.equal(normalizeGlobalLanguagePolicy({ targetLanguage: 'en', enabled: true, exclude: 'code' as never }), null);
  assert.equal(normalizeGlobalLanguagePolicy({ targetLanguage: 'en', enabled: true, exclude: null as never }), null);
  assert.equal(normalizeGlobalLanguagePolicy({
    targetLanguage: 'en', enabled: true, exclude: Array.from({ length: LANGUAGE_POLICY_MAX_EXCLUDE_ENTRIES + 1 }, () => 'code'),
  }), null);
  const maxId = normalizeGlobalLanguagePolicy({ targetLanguage: 'en', enabled: true, id: 'x'.repeat(LANGUAGE_POLICY_MAX_ID_CHARS) });
  assert.equal(maxId?.id.length, LANGUAGE_POLICY_MAX_ID_CHARS);
  const trimmed = normalizeGlobalLanguagePolicy({ targetLanguage: 'ja', enabled: true, id: '  my-policy  ' });
  assert.equal(trimmed?.id, 'my-policy');
  assert.equal(trimmed?.enabled, true);
  assert.equal(trimmed?.targetLocale, 'ja');
  assert.deepEqual([...trimmed!.exclude].sort(), BASE_DEFAULT_EXCLUDES);
  for (const kind of LANGUAGE_POLICY_HARD_EXCLUDES) assert.equal(trimmed!.exclude.includes(kind as never), true);

  // An empty/missing exclude leaves defaults intact; unknown enum entries never broaden the gate.
  const withUnknown = normalizeGlobalLanguagePolicy({ targetLanguage: 'zh', enabled: true, exclude: ['mystery_surface', 'code'] });
  assert.ok(withUnknown);
  assert.equal(withUnknown.exclude.includes('code_block' as never), true);
  assert.equal(withUnknown.exclude.includes('mystery_surface' as never), false);
  assert.equal(evaluateGlobalLanguagePolicy(withUnknown, 'code').reason, 'excluded');
});

test('evaluate/isExcluded treat malformed policy objects fail-closed without throwing', () => {
  const valid = normalizeGlobalLanguagePolicy({ targetLanguage: 'en', enabled: true })!;
  assert.equal(evaluateGlobalLanguagePolicy(valid, 'text').apply, true);
  assert.equal(isLanguagePolicySurfaceExcluded(valid, 'text'), false);
  assert.equal(isLanguagePolicySurfaceExcluded(valid, 'password_field'), true);

  const malformed: unknown[] = [
    { enabled: true },
    { enabled: true, exclude: null, targetLanguage: 'en', targetLocale: 'en' },
    { enabled: true, exclude: [], targetLanguage: 'en' },
    { enabled: true, exclude: [], targetLocale: 'en' },
    { enabled: true, exclude: [], targetLanguage: 'xx', targetLocale: 'en' },
    { enabled: true, exclude: [], targetLanguage: 'en', targetLocale: 'ja' },
    { enabled: true, exclude: 'code', targetLanguage: 'en', targetLocale: 'en' },
  ];
  for (const policy of malformed) {
    const decision = evaluateGlobalLanguagePolicy(policy as GlobalLanguagePolicy, 'text');
    assert.equal(decision.apply, false, JSON.stringify(policy));
    assert.equal(decision.reason, 'disabled');
    assert.equal(decision.targetLanguage, null);
    assert.equal(decision.targetLocale, null);
    assert.equal(typeof isLanguagePolicySurfaceExcluded(policy as GlobalLanguagePolicy, 'text'), 'boolean');
  }
  assert.equal(isLanguagePolicySurfaceExcluded({ enabled: true } as GlobalLanguagePolicy, 'text'), true);
  assert.equal(isLanguagePolicySurfaceExcluded({ enabled: true, exclude: null } as unknown as GlobalLanguagePolicy, 'text'), true);
  assert.equal(evaluateGlobalLanguagePolicy(null, 'text').reason, 'disabled');
  assert.equal(isLanguagePolicySurfaceExcluded(null, 'text'), true);
  assert.equal(isLanguagePolicySurfaceExcluded(undefined, 'password_field'), true);
});
