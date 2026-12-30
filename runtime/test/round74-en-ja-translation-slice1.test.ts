import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ConsistencyLens,
  TRANSFORM_LOCALE_FONT_STACKS,
  TransformInterlayerSession,
  consistencyPaintOps,
  getTransformSkeletonLabelCacheStats,
  normalizeConsistencyLocaleTag,
  normalizeConsistencyText,
  normalizeTransformLocaleTag,
  normalizeTransformRemapLocale,
  normalizeTransformTargetLocale,
  resetTransformSkeletonLabelCacheForTests,
  resolveTransformLocaleProfile,
  transformSkeletonLabel,
  type ClaimRecord,
  type PaintOp,
  type Rect,
} from '../src/index.js';

const BOUNDS: Rect = { x: 10, y: 20, width: 300, height: 120 };
const TARGET = { elementId: 'element:round74-translation', bounds: BOUNDS, sourceHwnd: 74 } as const;

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function outboundStrings(ops: readonly PaintOp[]): string[] {
  const strings: string[] = [];
  for (const op of ops) {
    if (op.op === 'delta') {
      if (op.content !== undefined) strings.push(op.content);
      if (op.contentDelta !== undefined) strings.push(op.contentDelta);
    } else if (op.op === 'ready' || op.op === 'upsert') {
      const content = (op as { content?: string }).content;
      if (typeof content === 'string') strings.push(content);
    }
  }
  return strings;
}

function claim(overrides: Partial<ClaimRecord> & Pick<ClaimRecord, 'claimId' | 'subjectKey' | 'normalizedText'>): ClaimRecord {
  return {
    hwnd: 31,
    bounds: BOUNDS,
    sourceRef: 'panel:' + overrides.claimId,
    qpcTick: 1,
    ...overrides,
  };
}

test('round74 locale normalization is BCP-47 aware and invalid/unknown tags fail open', () => {
  assert.equal(normalizeTransformLocaleTag('zh-cn'), 'zh-CN');
  assert.equal(normalizeTransformLocaleTag('zh_TW'), 'zh-TW');
  assert.equal(normalizeTransformLocaleTag('ja-jp'), 'ja-JP');
  assert.equal(normalizeTransformLocaleTag('EN_us'), 'en-US');
  assert.equal(normalizeTransformLocaleTag('zh-Hans-CN'), 'zh-Hans-CN');
  assert.equal(normalizeTransformLocaleTag('zh-Hant-TW'), 'zh-Hant-TW');
  assert.equal(normalizeTransformLocaleTag('not a locale'), undefined);
  assert.equal(normalizeTransformLocaleTag(''), undefined);
  assert.equal(normalizeTransformLocaleTag('x'.repeat(65)), undefined);
  // The existing strict session setter keeps rejecting malformed tags for backward compatibility.
  assert.throws(() => normalizeTransformRemapLocale('not a locale'), RangeError);

  const en = resolveTransformLocaleProfile('en-US');
  assert.equal(en.locale, 'en');
  assert.equal(en.language, 'en');
  assert.equal(en.fallback, false);
  const ja = resolveTransformLocaleProfile('ja_jp');
  assert.equal(ja.locale, 'ja');
  assert.equal(ja.language, 'ja');
  assert.equal(ja.fallback, false);
  const zhCn = resolveTransformLocaleProfile('zh-Hans-CN');
  assert.equal(zhCn.locale, 'zh-CN');
  assert.equal(zhCn.language, 'zh');
  assert.equal(zhCn.fallback, false);
  const zhTw = resolveTransformLocaleProfile('zh-Hant-TW');
  assert.equal(zhTw.locale, 'zh-TW');
  assert.equal(zhTw.fallback, false);

  const invalid = resolveTransformLocaleProfile('not a locale');
  assert.equal(invalid.locale, 'en');
  assert.equal(invalid.fallback, true);
  assert.equal(invalid.requestedLocale, 'not a locale');
  const unknown = resolveTransformLocaleProfile('fr-FR');
  assert.equal(unknown.locale, 'en');
  assert.equal(unknown.fallback, true);
  assert.equal(normalizeTransformTargetLocale('fr-FR'), 'en');
  assert.equal(normalizeTransformTargetLocale('zh-hant-hk'), 'zh-TW');
  assert.equal(normalizeTransformTargetLocale('zh-hans-sg'), 'zh-CN');
  assert.equal(resolveTransformLocaleProfile(undefined).locale, 'en');
  assert.equal(resolveTransformLocaleProfile(undefined).fallback, false);
});

test('round74 offline locale font stacks distinguish ja and zh-CN with no external URLs', () => {
  const serialized = JSON.stringify(TRANSFORM_LOCALE_FONT_STACKS);
  assert.equal(/https?:|url\s*\(|@import|cdn/i.test(serialized), false);
  const ja = resolveTransformLocaleProfile('ja-JP');
  const zhCn = resolveTransformLocaleProfile('zh-CN');
  const zhTw = resolveTransformLocaleProfile('zh-TW');
  const en = resolveTransformLocaleProfile('en');
  assert.equal(ja.fontStacks.cjkFallback[0], 'Yu Gothic UI');
  assert.equal(ja.fontStacks.sansSerif[0], 'Yu Gothic UI');
  assert.equal(ja.fontStacks.sansSerif.includes('Meiryo'), true);
  assert.equal(zhCn.fontStacks.cjkFallback[0], 'Microsoft YaHei UI');
  assert.equal(zhCn.fontStacks.sansSerif[0], 'Microsoft YaHei UI');
  assert.equal(zhTw.fontStacks.cjkFallback[0], 'Microsoft JhengHei UI');
  assert.equal(en.fontStacks.sansSerif[0], 'Segoe UI');
  assert.notDeepEqual(ja.fontStacks.cjkFallback, zhCn.fontStacks.cjkFallback);
  assert.notEqual(ja.fontStacks.sansSerifCss, zhCn.fontStacks.sansSerifCss);
  assert.match(ja.fontStacks.sansSerifCss, /"Yu Gothic UI"/);
  assert.match(ja.fontStacks.sansSerifCss, /sans-serif$/);
  assert.match(ja.fontStacks.monospaceCss, /monospace$/);
  assert.match(ja.fontStacks.sansSerifCss, /"Meiryo"/);
  assert.equal(en.fontStacks.monospace[0], 'Cascadia Mono');

  const session = new TransformInterlayerSession({ target: TARGET, remapLocale: 'ja-jp' });
  assert.equal(session.remapLocale, 'ja-JP');
  assert.equal(session.localeProfile.locale, 'ja');
  const begin = session.enter()[0]!;
  assert.equal(begin.op, 'begin');
  if (begin.op !== 'begin') throw new Error('expected begin op');
  assert.equal(begin.semantics?.parameters?.remapLocale, 'ja-JP');
  assert.equal(begin.semantics?.parameters?.targetLocale, 'ja');
  assert.equal(begin.semantics?.parameters?.localeFallback, false);
  assert.equal(begin.semantics?.parameters?.fontSans, ja.fontStacks.sansSerifCss);
  assert.equal(begin.semantics?.parameters?.fontMono, ja.fontStacks.monospaceCss);
  assert.equal(begin.semantics?.parameters?.fontCjk, ja.fontStacks.cjkFallbackCss);
  const zhSession = new TransformInterlayerSession({ target: TARGET, remapLocale: 'zh-CN' });
  const zhBegin = zhSession.enter()[0]!;
  assert.equal(zhBegin.op, 'begin');
  if (zhBegin.op !== 'begin') throw new Error('expected begin op');
  assert.equal(zhBegin.semantics?.parameters?.fontSans, zhCn.fontStacks.sansSerifCss);
  assert.notEqual(begin.semantics?.parameters?.fontSans, zhBegin.semantics?.parameters?.fontSans);
  const fallbackSession = new TransformInterlayerSession({ target: TARGET, remapLocale: 'de-de' });
  assert.equal(fallbackSession.remapLocale, 'de-DE');
  assert.equal(fallbackSession.localeProfile.locale, 'en');
  assert.equal(fallbackSession.localeProfile.fallback, true);
  // Existing FIFO cache key remains the canonical target locale; no EN/JA/ZH collisions.
  resetTransformSkeletonLabelCacheForTests();
  const jaLabel = transformSkeletonLabel('ja');
  const zhLabel = transformSkeletonLabel('zh-CN');
  const enLabel = transformSkeletonLabel('en');
  assert.equal(typeof jaLabel, 'string');
  assert.equal(typeof zhLabel, 'string');
  assert.equal(typeof enLabel, 'string');
  let stats = getTransformSkeletonLabelCacheStats();
  assert.equal(stats.size, 3);
  assert.equal(stats.misses, 3);
  assert.equal(stats.hits, 0);
  assert.equal(transformSkeletonLabel('ja'), jaLabel);
  assert.equal(transformSkeletonLabel('zh-CN'), zhLabel);
  assert.equal(transformSkeletonLabel('en'), enLabel);
  stats = getTransformSkeletonLabelCacheStats();
  assert.equal(stats.size, 3);
  assert.equal(stats.hits, 3);
});

test('round74 EN/JA streaming chunks withhold split surrogate pairs and reset cleanly', () => {
  const session = new TransformInterlayerSession({ target: TARGET, remapLocale: 'ja-JP' });
  session.enter();
  const pieces = ['こんにちは', '世界', '\uD842', '\uDFB7', '、', '\uD83D', '\uDE00'];
  const content = pieces.join('');
  assert.equal(content, 'こんにちは世界𠮷、😀');
  assert.equal(hasLoneSurrogate(content), false);
  let emitted = '';
  for (const piece of pieces) {
    const ops = session.pushChunk(piece);
    for (const text of outboundStrings(ops)) assert.equal(hasLoneSurrogate(text), false, 'delta emitted lone surrogate');
    for (const op of ops) if (op.op === 'delta' && op.contentDelta !== undefined) emitted += op.contentDelta;
    assert.equal(hasLoneSurrogate(session.projectedContent), false);
  }
  assert.equal(hasLoneSurrogate(session.content), false);
  assert.equal(emitted, content);
  assert.equal(session.content, content);
  assert.equal(session.projectedContent, content);

  // While a high half is pending, neither projected content nor the buffered snapshot ends on it.
  const pending = new TransformInterlayerSession({ target: TARGET, remapLocale: 'ja', snapshotEveryNChunks: 1 });
  pending.enter();
  pending.pushChunk('日本語');
  const highOnlyOps = pending.pushChunk('\uD842');
  assert.deepEqual(outboundStrings(highOnlyOps), ['']);
  assert.equal(pending.content, '日本語\uD842');
  assert.equal(pending.projectedContent, '日本語');
  assert.equal(hasLoneSurrogate(pending.projectedContent), false);
  assert.equal(pending.snapshotPayload?.content, '日本語');
  pending.adjustComplexity(0.75);
  assert.equal(hasLoneSurrogate(pending.projectedContent), false);
  pending.adjustComplexity(1);
  const lowOps = pending.pushChunk('\uDFB7');
  assert.equal(outboundStrings(lowOps).join(''), '𠮷');
  assert.equal(pending.projectedContent, '日本語𠮷');
  assert.equal(hasLoneSurrogate(pending.projectedContent), false);

  // resetBuffer (rollback/enter) drops withheld surrogate state; the old high half cannot leak.
  const resetSession = new TransformInterlayerSession({ target: TARGET });
  resetSession.enter();
  resetSession.pushChunk('A\uD83D');
  assert.deepEqual(resetSession.rollback().map((op) => op.op), ['remove']);
  resetSession.enter();
  const afterReset = resetSession.pushChunk('\uDE00B');
  assert.equal(outboundStrings(afterReset).join(''), '\uDE00B');
  assert.equal(outboundStrings(afterReset).join('').includes('\uD83D'), false);
  resetSession.pushChunk('C');
  assert.equal(resetSession.projectedContent, '\uDE00BC');

  // Localized full-content mode while a high half is pending also never leaks it, then joins the pair.
  const damped = new TransformInterlayerSession({ target: TARGET, remapLocale: 'ja' });
  damped.enter();
  damped.adjustComplexity(0.5);
  const dampedHigh = damped.pushChunk('日本\uD83D');
  for (const text of outboundStrings(dampedHigh)) assert.equal(hasLoneSurrogate(text), false);
  assert.equal(hasLoneSurrogate(damped.projectedContent), false);
  const dampedLow = damped.pushChunk('\uDE00');
  for (const text of outboundStrings(dampedLow)) assert.equal(hasLoneSurrogate(text), false);
  assert.equal(hasLoneSurrogate(damped.projectedContent), false);
  damped.adjustComplexity(1);
  assert.equal(damped.projectedContent, '日本😀');
});

test('round74 consistency lens folds EN/JA width/punctuation and still detects real differences', () => {
  assert.equal(normalizeConsistencyText('  Ａ、Ｂ。 '), 'a,b');
  assert.equal(normalizeConsistencyText('A, B.'), 'a,b');
  assert.equal(normalizeConsistencyText('「引用」'), '"引用"');
  assert.equal(normalizeConsistencyText('１２３．４５％'), normalizeConsistencyText('123.45%'));
  assert.equal(normalizeConsistencyText('完了。'), normalizeConsistencyText('完了.'));
  assert.equal(normalizeConsistencyLocaleTag('ja-jp'), 'ja-JP');
  assert.equal(normalizeConsistencyLocaleTag('EN_us'), 'en-US');
  assert.equal(normalizeConsistencyLocaleTag('not a locale'), undefined);

  const equivalent = new ConsistencyLens();
  equivalent.addClaim(claim({
    claimId: 'eq:ja', subjectKey: 'price.total', normalizedText: '合計：１，０００円。', language: 'ja-jp', locale: 'ja_JP', hwnd: 31,
  }));
  equivalent.addClaim(claim({
    claimId: 'eq:en', subjectKey: 'price.total', normalizedText: '合計: 1,000円', language: 'en-US', hwnd: 32,
  }));
  equivalent.addClaim(claim({
    claimId: 'eq:punct-ja', subjectKey: 'status.label', normalizedText: 'A、B。', language: 'ja-JP', hwnd: 31,
  }));
  equivalent.addClaim(claim({
    claimId: 'eq:punct-en', subjectKey: 'status.label', normalizedText: 'A, B.', language: 'en-US', hwnd: 32,
  }));
  equivalent.addClaim(claim({
    claimId: 'eq:num-a', subjectKey: 'metric.width', numericValue: 123.45, unit: 'mm', normalizedText: '１２３．４５ｍｍ', language: 'ja-JP', hwnd: 31,
  }));
  equivalent.addClaim(claim({
    claimId: 'eq:num-b', subjectKey: 'metric.width', numericValue: 123.45, unit: 'ｍｍ', normalizedText: '123.45mm', language: 'en-US', hwnd: 32,
  }));
  assert.deepEqual(equivalent.validate(), [], 'full/half-width digits and EN/JA punctuation must not false-positive');
  assert.equal(equivalent.getClaim('eq:ja')?.language, 'ja-JP');
  assert.equal(equivalent.getClaim('eq:ja')?.locale, 'ja-JP');
  assert.equal(equivalent.getClaim('eq:en')?.language, 'en-US');

  const invalidMeta = claim({
    claimId: 'meta:invalid', subjectKey: 'meta.subject', normalizedText: 'same', language: 'not a locale', locale: 'x'.repeat(65),
  });
  const metaOnly = new ConsistencyLens();
  metaOnly.addClaim(invalidMeta);
  assert.equal(metaOnly.getClaim('meta:invalid')?.language, undefined);
  assert.equal(metaOnly.getClaim('meta:invalid')?.locale, undefined);

  const conflict = new ConsistencyLens();
  conflict.addClaim(claim({
    claimId: 'diff:ja', subjectKey: 'total.amount', normalizedText: '合計：１，０００円。', language: 'ja-JP', locale: 'ja_JP', hwnd: 31, qpcTick: 2,
  }));
  conflict.addClaim(claim({
    claimId: 'diff:en', subjectKey: 'total.amount', normalizedText: '合計：２，０００円', language: 'en-US', hwnd: 32, qpcTick: 3,
  }));
  conflict.addClaim(claim({
    claimId: 'num:ja', subjectKey: 'latency', numericValue: 1000, unit: 'ms', normalizedText: '１，０００ｍｓ', language: 'ja-JP', hwnd: 31, qpcTick: 4,
  }));
  conflict.addClaim(claim({
    claimId: 'num:en', subjectKey: 'latency', numericValue: 1500, unit: 'ms', normalizedText: '1,500 ms', language: 'en-US', hwnd: 32, qpcTick: 5,
  }));
  const discrepancies = conflict.validate();
  assert.equal(discrepancies.some((item) => item.kind === 'value-conflict' && item.subjectKey === 'total.amount'), true);
  assert.equal(discrepancies.some((item) => item.kind === 'numeric-deviation' && item.subjectKey === 'latency'), true);
  const valueConflict = discrepancies.find((item) => item.kind === 'value-conflict')!;
  assert.deepEqual(valueConflict.normalizedTexts, ['合計:1,000円', '合計:2,000円']);
  assert.deepEqual(valueConflict.languages, ['en-US', 'ja-JP']);
  assert.deepEqual(valueConflict.hoverEvidence.languages, ['en-US', 'ja-JP']);
  assert.equal(valueConflict.hoverEvidence.claims.find((item) => item.claimId === 'diff:ja')?.language, 'ja-JP');
  assert.equal(valueConflict.hoverEvidence.claims.find((item) => item.claimId === 'diff:ja')?.locale, 'ja-JP');
  const ops = consistencyPaintOps(valueConflict);
  assert.equal(ops.length, 3);
  const evidence = JSON.parse(String(ops[2]?.semantics?.parameters?.hoverEvidence));
  assert.equal(evidence.languages[0], 'en-US');
  assert.equal(evidence.claims.length, 2);
});
