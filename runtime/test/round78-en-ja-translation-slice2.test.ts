import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  CONSISTENCY_MAX_TEXT_CHARS,
  ConsistencyLens,
  TRANSFORM_TRANSLATION_MAX_CHARS,
  auditTransformTranslationConsistency,
  extractTransformSemanticTokens,
  normalizeConsistencyText,
  normalizeConsistencyUnit,
  normalizeTransformSemanticUnit,
  normalizeTransformTranslationText,
  sanitizeTransformText,
  type ClaimRecord,
  type Rect,
} from '../src/index.js';
import { UNIVERSAL_MCP_TOOL_NAMES } from '../src/mcp-transport.js';

const BOUNDS: Rect = { x: 10, y: 20, width: 200, height: 40 };

function claim(overrides: Partial<ClaimRecord> & Pick<ClaimRecord, 'claimId' | 'subjectKey' | 'normalizedText'>): ClaimRecord {
  return {
    hwnd: 31,
    bounds: BOUNDS,
    sourceRef: 'panel:' + overrides.claimId,
    qpcTick: 1,
    ...overrides,
  };
}

test('round78 translation audit preserves numbers/currencies/units/percentages and terms across EN/JA/ZH boundaries', () => {
  const ja = auditTransformTranslationConsistency(
    'Price: ¥1,000 (50% off), latency 5 ms, OpenAI API.',
    '価格：￥１，０００（５０パーセント割引）、レイテンシ 5ミリ秒、OpenAI の API。',
  );
  assert.equal(ja.ok, true);
  assert.equal(ja.status, 'consistent');
  assert.equal(ja.safeFallback, false);
  assert.equal(ja.boundaryNormalized, true);
  assert.deepEqual(ja.sourceTokens, { numbers: ['1000', '5', '50'], currencies: ['JPY'], units: ['ms'], percentages: ['50%'] });
  assert.deepEqual(ja.candidateTokens, ja.sourceTokens);
  assert.deepEqual(ja.missingTokens, { numbers: [], currencies: [], units: [], percentages: [] });
  assert.deepEqual(ja.extraTokens, { numbers: [], currencies: [], units: [], percentages: [] });
  assert.deepEqual(ja.requiredTerms, ['api', 'openai']);
  assert.deepEqual(ja.missingTerms, []);
  assert.deepEqual(ja.extraTerms, []);
  assert.equal(ja.normalizedSource.includes('1000jpy'), true);
  assert.equal(ja.normalizedCandidate.includes('1000jpy'), true);
  assert.equal(ja.normalizedCandidate.includes('5ms'), true);

  const zh = auditTransformTranslationConsistency(
    'Total: 1,000 CNY, 50%, 5 ms, OpenAI API',
    '合计：人民币1,000，50%，5毫秒，OpenAI API',
  );
  assert.equal(zh.ok, true);
  assert.equal(zh.status, 'consistent');
  assert.deepEqual(zh.sourceTokens, { numbers: ['1000', '5', '50'], currencies: ['CNY'], units: ['ms'], percentages: ['50%'] });
  assert.deepEqual(zh.candidateTokens, zh.sourceTokens);
  assert.deepEqual(zh.requiredTerms, ['api', 'openai']);

  const width = auditTransformTranslationConsistency('ＡＰＩ：５０％', 'API: 50%');
  assert.equal(width.ok, true);
  assert.deepEqual(width.requiredTerms, ['api']);
  assert.deepEqual(width.sourceTokens.percentages, ['50%']);
  assert.deepEqual(width.candidateTokens.percentages, ['50%']);

  const boundaryPdf = auditTransformTranslationConsistency('PDFを開く', 'PDF を開く');
  assert.equal(boundaryPdf.ok, true);
  assert.equal(boundaryPdf.boundaryNormalized, true);
  assert.equal(boundaryPdf.normalizedSource, 'pdfを開く');
  assert.equal(boundaryPdf.normalizedCandidate, 'pdfを開く');
  const boundaryJa = auditTransformTranslationConsistency('設定 を 開く', '設定を開く');
  assert.equal(boundaryJa.ok, true);
  assert.equal(boundaryJa.boundaryNormalized, true);
  assert.equal(boundaryJa.normalizedSource, '設定を開く');
  assert.equal(boundaryJa.normalizedCandidate, '設定を開く');

  assert.equal(normalizeTransformSemanticUnit('ミリ秒'), 'ms');
  assert.equal(normalizeTransformSemanticUnit('毫秒'), 'ms');
  assert.equal(normalizeTransformSemanticUnit('円'), 'jpy');
  assert.equal(normalizeTransformSemanticUnit('人民币'), 'cny');
  assert.equal(normalizeTransformSemanticUnit('パーセント'), '%');
  assert.equal(normalizeTransformSemanticUnit('m   s'), 'm s');
  assert.deepEqual(extractTransformSemanticTokens('Price: ¥1,000 (50% off), 5 ms'), {
    numbers: ['1000', '5', '50'], currencies: ['JPY'], units: ['ms'], percentages: ['50%'],
  });
  assert.equal(normalizeTransformTranslationText('OpenAI の API'), 'openaiのapi');
});

test('round78 translation audit detects real token/term/unit/percentage/currency differences', () => {
  const number = auditTransformTranslationConsistency('Total: 1,000', '合計: 1,001');
  assert.equal(number.ok, false);
  assert.equal(number.status, 'inconsistent');
  assert.deepEqual(number.missingTokens.numbers, ['1000']);
  assert.deepEqual(number.extraTokens.numbers, ['1001']);

  const currency = auditTransformTranslationConsistency('1,000円', '1,000 USD');
  assert.equal(currency.status, 'inconsistent');
  assert.deepEqual(currency.missingTokens.currencies, ['JPY']);
  assert.deepEqual(currency.extraTokens.currencies, ['USD']);
  assert.deepEqual(currency.missingTokens.units, [], 'currency codes are not physical units');

  const unit = auditTransformTranslationConsistency('5 ms', '5 s');
  assert.equal(unit.status, 'inconsistent');
  assert.deepEqual(unit.missingTokens.units, ['ms']);
  assert.deepEqual(unit.extraTokens.units, ['s']);

  const percent = auditTransformTranslationConsistency('50%', '50');
  assert.equal(percent.status, 'inconsistent');
  assert.deepEqual(percent.missingTokens.percentages, ['50%']);
  assert.deepEqual(percent.extraTokens.percentages, []);

  const missingTerm = auditTransformTranslationConsistency(
    'WebView2 の設定 API',
    'WebView2 の設定',
    { protectedTerms: ['WebView2', '設定'] },
  );
  assert.equal(missingTerm.status, 'inconsistent');
  assert.equal(missingTerm.requiredTerms.includes('webview2'), true);
  assert.equal(missingTerm.requiredTerms.includes('設定'), true);
  assert.deepEqual(missingTerm.missingTerms, ['api']);
  assert.deepEqual(missingTerm.extraTerms, []);

  const extraTerm = auditTransformTranslationConsistency('API ガイド', 'API ガイド OpenAI');
  assert.equal(extraTerm.status, 'inconsistent');
  assert.deepEqual(extraTerm.missingTerms, []);
  assert.deepEqual(extraTerm.extraTerms, ['openai']);

  const protectedMissing = auditTransformTranslationConsistency('API ガイド', 'API ガイド', { protectedTerms: ['WebView2'] });
  assert.equal(protectedMissing.status, 'inconsistent');
  assert.deepEqual(protectedMissing.missingTerms, ['webview2']);

  const invalidTerms = auditTransformTranslationConsistency('API', 'API', {
    autoProperNouns: false,
    protectedTerms: ['', 42 as unknown as string],
  });
  assert.equal(invalidTerms.ok, true);
  assert.deepEqual(invalidTerms.requiredTerms, []);
  assert.equal(invalidTerms.warnings.includes('protected_term_not_string'), true);
  assert.equal(invalidTerms.warnings.includes('protected_term_empty'), true);
});

test('round78 translation audit fails closed/safely falls back for empty, oversized, malformed Unicode and controls', () => {
  const empty = auditTransformTranslationConsistency('', 'x');
  assert.equal(empty.ok, false);
  assert.equal(empty.status, 'empty');
  assert.equal(empty.safeFallback, true);
  assert.equal(empty.normalizedSource, '');
  assert.equal(empty.warnings.includes('empty_input'), true);
  assert.equal(auditTransformTranslationConsistency('', '').status, 'empty');
  assert.equal(auditTransformTranslationConsistency('   ', 'x').status, 'empty');

  const oversize = 'A'.repeat(TRANSFORM_TRANSLATION_MAX_CHARS + 10);
  const oversized = auditTransformTranslationConsistency(oversize, oversize);
  assert.equal(oversized.ok, false);
  assert.equal(oversized.status, 'oversized');
  assert.equal(oversized.safeFallback, true);
  assert.equal(oversized.normalizedSource.length <= TRANSFORM_TRANSLATION_MAX_CHARS, true);
  assert.equal(oversized.warnings.includes('input_truncated'), true);

  const loneHigh = auditTransformTranslationConsistency('A\uD800BC', 'ABC');
  assert.equal(loneHigh.ok, false);
  assert.equal(loneHigh.status, 'unsafe_input');
  assert.equal(loneHigh.safeFallback, true);
  assert.equal(loneHigh.normalizedSource.includes('\uFFFD'), true);
  assert.equal(loneHigh.warnings.includes('unpaired_surrogate_replaced'), true);
  const loneLow = auditTransformTranslationConsistency('A\uDC00B', 'AB');
  assert.equal(loneLow.status, 'unsafe_input');
  assert.equal(loneLow.normalizedSource.includes('\uFFFD'), true);

  const controls = auditTransformTranslationConsistency('A\u0000B', 'AB');
  assert.equal(controls.ok, false);
  assert.equal(controls.status, 'unsafe_input');
  assert.equal(controls.safeFallback, true);
  assert.equal(controls.normalizedSource, 'ab');
  assert.equal(controls.normalizedCandidate, 'ab');
  assert.equal(controls.warnings.includes('control_chars_removed'), true);

  const nonString = auditTransformTranslationConsistency(null as unknown as string, 'x');
  assert.equal(nonString.ok, false);
  assert.equal(nonString.status, 'invalid_input');
  assert.equal(nonString.safeFallback, false);
  assert.deepEqual(nonString.warnings, ['non_string_input']);
  assert.equal(sanitizeTransformText('').text, '');
  assert.equal(sanitizeTransformText('x'.repeat(TRANSFORM_TRANSLATION_MAX_CHARS + 1)).truncated, true);
  assert.equal(normalizeTransformTranslationText(''), '');
  assert.deepEqual(extractTransformSemanticTokens(null as unknown as string), { numbers: [], currencies: [], units: [], percentages: [] });
});

test('round78 consistency lens folds numeric/currency/unit/percent/CJK boundaries and fails closed on hostile text', () => {
  const equivalent = new ConsistencyLens();
  equivalent.addClaim(claim({ claimId: 'price:a', subjectKey: 'price', normalizedText: '価格：￥１，０００', language: 'ja-JP' }));
  equivalent.addClaim(claim({ claimId: 'price:b', subjectKey: 'price', normalizedText: '価格: 1,000 JPY', language: 'en-US' }));
  equivalent.addClaim(claim({ claimId: 'percent:a', subjectKey: 'percent', normalizedText: '50パーセント', language: 'ja-JP' }));
  equivalent.addClaim(claim({ claimId: 'percent:b', subjectKey: 'percent', normalizedText: '50%', language: 'en-US' }));
  equivalent.addClaim(claim({ claimId: 'latency:a', subjectKey: 'latency', normalizedText: '5ミリ秒', language: 'ja-JP' }));
  equivalent.addClaim(claim({ claimId: 'latency:b', subjectKey: 'latency', normalizedText: '5 ms', language: 'en-US' }));
  equivalent.addClaim(claim({ claimId: 'latency2:a', subjectKey: 'latency2', normalizedText: '5毫秒', language: 'zh-CN' }));
  equivalent.addClaim(claim({ claimId: 'latency2:b', subjectKey: 'latency2', normalizedText: '5 ms', language: 'en-US' }));
  equivalent.addClaim(claim({ claimId: 'money:a', subjectKey: 'money', normalizedText: '1,000ドル', language: 'ja-JP' }));
  equivalent.addClaim(claim({ claimId: 'money:b', subjectKey: 'money', normalizedText: '1,000 USD', language: 'en-US' }));
  equivalent.addClaim(claim({ claimId: 'boundary:a', subjectKey: 'boundary', normalizedText: 'OpenAI の API', language: 'ja-JP' }));
  equivalent.addClaim(claim({ claimId: 'boundary:b', subjectKey: 'boundary', normalizedText: 'OpenAIのAPI', language: 'en-US' }));
  equivalent.addClaim(claim({ claimId: 'width:a', subjectKey: 'width', normalizedText: 'ＡＰＩ：５０％', language: 'ja-JP' }));
  equivalent.addClaim(claim({ claimId: 'width:b', subjectKey: 'width', normalizedText: 'API: 50%', language: 'en-US' }));
  assert.deepEqual(equivalent.validate(), [], 'equivalent EN/JA/ZH semantic forms must not false-positive');

  const conflicts = new ConsistencyLens({
    claims: [
      claim({ claimId: 'u:1', subjectKey: 'diff.unit', normalizedText: '5 ms' }),
      claim({ claimId: 'u:2', subjectKey: 'diff.unit', normalizedText: '5 s' }),
      claim({ claimId: 'p:1', subjectKey: 'diff.percent', normalizedText: '50%' }),
      claim({ claimId: 'p:2', subjectKey: 'diff.percent', normalizedText: '60%' }),
      claim({ claimId: 'c:1', subjectKey: 'diff.currency', normalizedText: '1,000 JPY' }),
      claim({ claimId: 'c:2', subjectKey: 'diff.currency', normalizedText: '1,000 USD' }),
      claim({ claimId: 'n:1', subjectKey: 'diff.number', normalizedText: '1,000' }),
      claim({ claimId: 'n:2', subjectKey: 'diff.number', normalizedText: '1001' }),
    ],
  });
  const found = conflicts.validate();
  assert.equal(found.length, 4);
  assert.equal(found.every((item) => item.kind === 'value-conflict'), true);
  assert.deepEqual(found.find((item) => item.subjectKey === 'diff.unit')?.normalizedTexts, ['5 ms', '5 s']);
  assert.deepEqual(found.find((item) => item.subjectKey === 'diff.percent')?.normalizedTexts, ['50%', '60%']);
  assert.deepEqual(found.find((item) => item.subjectKey === 'diff.currency')?.normalizedTexts, ['1,000 jpy', '1,000 usd']);
  assert.deepEqual(found.find((item) => item.subjectKey === 'diff.number')?.normalizedTexts, ['1,000', '1001']);

  const unitLens = new ConsistencyLens();
  unitLens.addClaim(claim({ claimId: 'ms:a', subjectKey: 'unit.alias', numericValue: 5, unit: 'ミリ秒', normalizedText: '5' }));
  unitLens.addClaim(claim({ claimId: 'ms:b', subjectKey: 'unit.alias', numericValue: 5, unit: 'ms', normalizedText: '5' }));
  unitLens.addClaim(claim({ claimId: 'ms:c', subjectKey: 'unit.alias', numericValue: 5, unit: '毫秒', normalizedText: '5' }));
  assert.deepEqual(unitLens.validate(), []);
  const unitConflict = new ConsistencyLens({
    claims: [
      claim({ claimId: 'ms:1', subjectKey: 'unit.diff', numericValue: 5, unit: 'ms', normalizedText: '5' }),
      claim({ claimId: 's:2', subjectKey: 'unit.diff', numericValue: 5, unit: '秒', normalizedText: '5' }),
    ],
  });
  const unitFound = unitConflict.validate();
  assert.equal(unitFound.length, 1);
  assert.equal(unitFound[0]?.kind, 'unit-conflict');
  assert.deepEqual(unitFound[0]?.units, ['ms', 's']);

  assert.equal(normalizeConsistencyUnit('ミリ秒'), 'ms');
  assert.equal(normalizeConsistencyUnit('毫秒'), 'ms');
  assert.equal(normalizeConsistencyUnit('円'), 'jpy');
  assert.equal(normalizeConsistencyUnit('JPY'), 'jpy');
  assert.equal(normalizeConsistencyUnit('パーセント'), '%');
  assert.equal(normalizeConsistencyUnit('m   s'), 'm s');

  assert.equal(normalizeConsistencyText(''), '');
  assert.equal(normalizeConsistencyText('\u0000\uFEFF  '), '');
  assert.equal(normalizeConsistencyText('A\r\nB'), 'a b');
  const malformed = normalizeConsistencyText('A\uD800B');
  assert.equal(malformed, 'a\uFFFDb');
  const safeLens = new ConsistencyLens({
    claims: [
      claim({ claimId: 'safe:a', subjectKey: 'safe.malformed', normalizedText: 'A\uD800B' }),
      claim({ claimId: 'safe:b', subjectKey: 'safe.malformed', normalizedText: 'A\uFFFDB' }),
      claim({ claimId: 'empty:a', subjectKey: 'safe.empty', normalizedText: '' }),
      claim({ claimId: 'empty:b', subjectKey: 'safe.empty', normalizedText: '\u0000' }),
    ],
  });
  assert.deepEqual(safeLens.validate(), [], 'malformed/control-only claims fall back safely');
  const overlong = 'x'.repeat(CONSISTENCY_MAX_TEXT_CHARS + 1);
  assert.throws(() => new ConsistencyLens().addClaim(claim({ claimId: 'over:a', subjectKey: 'over', normalizedText: overlong })), RangeError);

  assert.deepEqual([...UNIVERSAL_MCP_TOOL_NAMES], ['inframe.observe', 'inframe.paint', 'inframe.act', 'inframe.recall']);
  for (const name of ['transform-interlayer.ts', 'consistency-lens.ts']) {
    const source = readFileSync(new URL('../../src/' + name, import.meta.url), 'utf8');
    assert.equal(/SetForegroundWindow|SetCursorPos|SendInput|window\.focus|\.focus\s*\(/.test(source), false, name + ' must stay focus/preemption-free');
  }
});
