import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, '..');
const HOST = path.join(ROOT, 'assets', 'l1-host');
const VENDOR = path.join(HOST, 'vendor');
const checks = {};
const details = {};
const metrics = {};

function check(name, condition, detail) {
  checks[name] = Boolean(condition);
  if (!condition && detail !== undefined) details[name] = detail;
}

function expectEqual(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  check(name, ok, ok ? undefined : { actual, expected });
}

try {
  const indexHtml = readFileSync(path.join(HOST, 'index.html'), 'utf8');
  const hostCss = readFileSync(path.join(HOST, 'host.css'), 'utf8');
  const hostJs = readFileSync(path.join(HOST, 'host.js'), 'utf8');
  const katexCss = readFileSync(path.join(VENDOR, 'katex', 'katex.min.css'), 'utf8');
  const katexJsPath = path.join(VENDOR, 'katex', 'katex.min.js');
  const versions = JSON.parse(readFileSync(path.join(VENDOR, 'versions.json'), 'utf8'));

  // ---- offline asset / font / CSP integrity ----
  const requiredAssets = [
    path.join(VENDOR, 'katex', 'katex.min.js'),
    path.join(VENDOR, 'katex', 'katex.min.css'),
    path.join(VENDOR, 'katex', 'LICENSE'),
    path.join(VENDOR, 'dompurify', 'purify.min.js'),
    path.join(VENDOR, 'katex', 'fonts', 'KaTeX_Main-Regular.woff2'),
  ];
  check('katex_required_assets_exist', requiredAssets.every((file) => existsSync(file)));
  check('katex_versions_recorded', versions.katex === '0.16.47' && versions.dompurify?.version === '3.2.4', versions);
  const domPurifyPath = path.join(VENDOR, 'dompurify', 'purify.min.js');
  const domPurifyHash = createHash('sha256').update(readFileSync(domPurifyPath)).digest('hex');
  check('dompurify_hash_matches_versions', domPurifyHash === versions.dompurify?.sha256, { domPurifyHash, expected: versions.dompurify?.sha256 });

  const fontRefs = [...new Set([...katexCss.matchAll(/fonts\/([^)'\"]+?\.woff2)/g)].map((match) => match[1]))].sort();
  const fontDir = path.join(VENDOR, 'katex', 'fonts');
  const fontFiles = readdirSync(fontDir).filter((name) => name.endsWith('.woff2')).sort();
  const fontMagicOk = fontFiles.length >= 20 && fontFiles.every((name) => readFileSync(path.join(fontDir, name)).subarray(0, 4).toString('binary') === 'wOF2');
  check('katex_fonts_complete_local_and_woff2', fontRefs.length >= 20 && fontRefs.length === fontFiles.length && fontRefs.every((name) => fontFiles.includes(name)) && fontMagicOk, { fontRefs: fontRefs.length, fontFiles: fontFiles.length });
  check('katex_css_has_no_remote_url_or_import', !/@import/i.test(katexCss) && !/url\s*\(\s*['\"]?https?:/i.test(katexCss));
  check('katex_index_csp_locks_offline', ['Content-Security-Policy', "script-src 'self'", "font-src 'self'", "connect-src 'none'", "object-src 'none'"].every((token) => indexHtml.includes(token)));
  const remotePattern = /https?:\/\/(?!www\.w3\.org\/2000\/svg)|\/\/unpkg\.com|\/\/cdn\./i;
  check('katex_page_has_no_remote_cdn', ![indexHtml, hostCss, hostJs, katexCss].some((text) => remotePattern.test(text)));
  check('katex_css_loaded_locally', indexHtml.includes('./vendor/katex/katex.min.css') && hostJs.includes('./vendor/katex/katex.min.js'));
  const contractTokens = ['trust: false', 'throwOnError: true', 'KATEX_FORBIDDEN_COMMAND_RE', 'sanitizeKatexHtml', 'katexPurifyConfig', 'renderKatexSanitized', 'parseMathSegments', 'katexSourceRejectReason', 'appendTableCellMath', 'KATEX_CACHE_MAX', 'l1-math-fallback'];
  check('katex_host_js_security_contract_tokens', contractTokens.every((token) => hostJs.includes(token)), contractTokens.filter((token) => !hostJs.includes(token)));
  check('katex_fallback_css_transparent_monospace', hostCss.includes('.l1-math-fallback') && hostCss.includes('font-family: ui-monospace') && hostCss.includes('background: transparent'));
  check('katex_error_state_frameless_css', [
    '.l1-math-fallback[data-math-status="malformed"]',
    '.l1-math-fallback[data-math-status="unsafe"]',
    '.l1-math-fallback[data-math-status="oversized"]',
    'box-shadow: inset 0 -1px 0 rgba(var(--l1-bad-rgb)',
    'background: transparent',
    'color: rgb(var(--l1-ink-rgb))',
  ].every((token) => hostCss.includes(token)));
  check('katex_table_cell_math_raw_edit_contract', [
    'function appendTableCellMath(',
    'appendTableCellMath(td, initialValue)',
    'appendTableCellMath(td, value)',
    "td.querySelector('.l1-math-inline')",
    "target.dataset.editState === 'editing'",
    'td.textContent = initialValue',
    'td.textContent = value',
  ].every((token) => hostJs.includes(token)));

  // ---- extract and evaluate offline pure KaTeX contracts ----
  const pureStart = hostJs.indexOf('// <l1-katex-pure>');
  const pureEndMarker = '// </l1-katex-pure>';
  const pureEnd = hostJs.indexOf(pureEndMarker, pureStart);
  const pure = pureStart >= 0 && pureEnd > pureStart ? hostJs.slice(pureStart, pureEnd + pureEndMarker.length) : '';
  check('katex_pure_block_present', pure.length > 0);
  const apiNames = ['parseMathSegments', 'isUnsafeKatexSource', 'katexSourceRejectReason', 'katexRenderOptions', 'normalizeMathPayload', 'renderKatexSource', 'katexPurifyConfig', 'sanitizeKatexCssValue', 'katexCacheKey', 'katexCacheGet', 'katexCacheSet', 'katexCacheSize'];
  let api = null;
  if (pure) {
    const ctx = { console };
    vm.createContext(ctx);
    vm.runInContext(`${pure}\n;globalThis.__l1Katex = { ${apiNames.join(', ')}, KATEX_MAX_TEX_CHARS, KATEX_CACHE_MAX, KATEX_FALLBACK_CLASS };`, ctx, { filename: 'host.js#l1-katex-pure' });
    api = ctx.__l1Katex;
  }
  check('katex_api_exports', Boolean(api) && apiNames.every((name) => typeof api[name] === 'function'));

  if (api) {
    // Normal inline / block delimiters and payload normalization.
    expectEqual('katex_parse_inline_dollar', api.parseMathSegments('before $x^2$ after'), [
      { kind: 'text', text: 'before ' },
      { kind: 'math', displayMode: false, tex: 'x^2', raw: '$x^2$' },
      { kind: 'text', text: ' after' },
    ]);
    expectEqual('katex_parse_block_dollars', api.parseMathSegments('A $$\\frac{1}{2}$$ B'), [
      { kind: 'text', text: 'A ' },
      { kind: 'math', displayMode: true, tex: '\\frac{1}{2}', raw: '$$\\frac{1}{2}$$' },
      { kind: 'text', text: ' B' },
    ]);
    expectEqual('katex_parse_inline_round_parens', api.parseMathSegments('a \\(x+1\\) b'), [
      { kind: 'text', text: 'a ' },
      { kind: 'math', displayMode: false, tex: 'x+1', raw: '\\(x+1\\)' },
      { kind: 'text', text: ' b' },
    ]);
    expectEqual('katex_parse_block_square_brackets', api.parseMathSegments('\\[x^2\\]'), [
      { kind: 'math', displayMode: true, tex: 'x^2', raw: '\\[x^2\\]' },
    ]);
    expectEqual('katex_unclosed_inline_stays_text', api.parseMathSegments('cost $x+'), [
      { kind: 'text', text: 'cost $x+' },
    ]);
    expectEqual('katex_unclosed_block_stays_text', api.parseMathSegments('$$x+1'), [
      { kind: 'text', text: '$$x+1' },
    ]);
    expectEqual('katex_escaped_dollar_stays_text', api.parseMathSegments('price \\$5 and \\$6'), [
      { kind: 'text', text: 'price \\$5 and \\$6' },
    ]);
    expectEqual('katex_inline_does_not_cross_newline', api.parseMathSegments('$a\nb$'), [
      { kind: 'text', text: '$a\nb$' },
    ]);
    expectEqual('katex_currency_plain_text', api.parseMathSegments('Price $100 and $200 today'), [
      { kind: 'text', text: 'Price $100 and $200 today' },
    ]);
    expectEqual('katex_escaped_currency_and_math', api.parseMathSegments('Price \\$19.99 and $x^2$'), [
      { kind: 'text', text: 'Price \\$19.99 and ' },
      { kind: 'math', displayMode: false, tex: 'x^2', raw: '$x^2$' },
    ]);
    expectEqual('katex_currency_prefix_not_math', api.parseMathSegments('US$100 is not math'), [
      { kind: 'text', text: 'US$100 is not math' },
    ]);
    expectEqual('katex_currency_pair_then_math', api.parseMathSegments('Price $100 and formula $x+1$'), [
      { kind: 'text', text: 'Price $100 and formula ' },
      { kind: 'math', displayMode: false, tex: 'x+1', raw: '$x+1$' },
    ]);
    expectEqual('katex_nested_inline_fallback', api.parseMathSegments('$a $b$ c$'), [
      { kind: 'text', text: '$a $b$ c$' },
    ]);
    expectEqual('katex_nested_block_fallback', api.parseMathSegments('$$a $b$ c$$'), [
      { kind: 'text', text: '$$a $b$ c$$' },
    ]);
    expectEqual('katex_unclosed_block_inner_math_fallback', api.parseMathSegments('A $$x+1 $y$'), [
      { kind: 'text', text: 'A $$x+1 $y$' },
    ]);
    expectEqual('katex_unclosed_paren_line_fallback', api.parseMathSegments('A \\(x+ $y$'), [
      { kind: 'text', text: 'A \\(x+ $y$' },
    ]);
    expectEqual('katex_unclosed_square_fallback', api.parseMathSegments('A \\[x+ $y$'), [
      { kind: 'text', text: 'A \\[x+ $y$' },
    ]);
    expectEqual('katex_payload_block_delimiters', api.normalizeMathPayload('$$x^2$$', undefined), { tex: 'x^2', displayMode: true });
    expectEqual('katex_payload_inline_delimiters', api.normalizeMathPayload('$x^2$', undefined), { tex: 'x^2', displayMode: false });
    expectEqual('katex_payload_legacy_block_default', api.normalizeMathPayload('x^2', undefined), { tex: 'x^2', displayMode: true });
    expectEqual('katex_payload_explicit_inline_override', api.normalizeMathPayload('$$x^2$$', false), { tex: 'x^2', displayMode: false });

    // Security deny list, strict options and post-render policy.
    const forbidden = ['\\href{javascript:alert(1)}{x}', '\\htmlClass{evil}{x}', '\\htmlStyle{color:red}{x}', '\\htmlData{x}{y}', '\\htmlId{x}{y}', '\\includegraphics{x}', '\\url{javascript:alert(1)}', '\\style{color:red}{x}', '\\class{evil}{x}', '\\cssId{evil}{x}', '\\def\\x{y}', '\\newcommand{\\x}{y}'];
    check('katex_forbidden_commands_blocked', forbidden.every((source) => api.isUnsafeKatexSource(source) === true), forbidden.filter((source) => !api.isUnsafeKatexSource(source)));
    check('katex_normal_commands_allowed', ['\\frac{1}{2}', '\\sqrt{x}', '\\text{hello}', 'a < b', '\\color{red}{x}'].every((source) => api.isUnsafeKatexSource(source) === false));
    check('katex_oversized_or_control_source_blocked', api.isUnsafeKatexSource('x'.repeat(4097)) && api.isUnsafeKatexSource('x\u0000y'));
    check('katex_source_reject_reason_contracts', api.katexSourceRejectReason('x'.repeat(4097)) === 'oversized' && api.katexSourceRejectReason('x\u0000y') === 'control' && api.katexSourceRejectReason('\\href{x}{y}') === 'forbidden' && api.katexSourceRejectReason('x^2') === null);
    const opts = api.katexRenderOptions(false);
    check('katex_render_options_secure', opts.trust === false && opts.throwOnError === true && opts.displayMode === false && opts.strict === 'ignore' && opts.maxSize === 20 && opts.maxExpand === 200, opts);
    check('katex_render_options_block_mode', api.katexRenderOptions(true).displayMode === true);
    const purify = api.katexPurifyConfig();
    check('katex_purify_forbids_active_tags', ['script', 'style', 'iframe', 'link', 'a', 'img', 'foreignObject'].every((tag) => purify.FORBID_TAGS.includes(tag)), purify.FORBID_TAGS);
    check('katex_purify_allows_mathml_svg', ['span', 'math', 'mrow', 'mfrac', 'svg', 'path'].every((tag) => purify.ALLOWED_TAGS.includes(tag)), purify.ALLOWED_TAGS);
    check('katex_purify_forbids_dangerous_attrs', ['href', 'xlink:href', 'src', 'onerror', 'onload', 'srcdoc'].every((attr) => purify.FORBID_ATTR.includes(attr)), purify.FORBID_ATTR);
    check('katex_purify_allows_style_for_filtering', purify.ALLOWED_ATTR.includes('style') && purify.ALLOW_DATA_ATTR === false);
    const safeCss = api.sanitizeKatexCssValue('height:1.2em;position:relative;color:red;top:-2em;border-bottom-width:0.04em');
    check('katex_css_safe_presentation_kept', safeCss.includes('height: 1.2em') && safeCss.includes('position: relative') && safeCss.includes('color: red') && safeCss.includes('top: -2em'), safeCss);
    const unsafeCss = api.sanitizeKatexCssValue('position:fixed;color:red');
    check('katex_css_fixed_position_dropped_keeps_safe_color', !unsafeCss.includes('position') && unsafeCss.includes('color: red'), unsafeCss);
    check('katex_css_transform_and_calc_style_rejected', api.sanitizeKatexCssValue('transform:scale(2);width:calc(1px);color:red') === null);
    check('katex_css_url_and_expression_dropped', api.sanitizeKatexCssValue('background:url(javascript:alert(1));color:red') === null && api.sanitizeKatexCssValue('color:expression(alert(1))') === null);

    // Bounded LRU cache contract for streaming revisions.
    for (let i = 0; i < api.KATEX_CACHE_MAX + 2; i += 1) api.katexCacheSet(api.katexCacheKey('formula-' + i, false), { ok: true, html: '<span>' + i + '</span>' });
    check('katex_cache_bounded', api.katexCacheSize() === api.KATEX_CACHE_MAX, api.katexCacheSize());
    check('katex_cache_evicts_oldest', api.katexCacheGet(api.katexCacheKey('formula-0', false)) === undefined && api.katexCacheGet(api.katexCacheKey('formula-1', false)) === undefined);
    const refreshedKey = api.katexCacheKey('formula-2', false);
    api.katexCacheGet(refreshedKey);
    api.katexCacheSet(api.katexCacheKey('formula-new', false), { ok: true, html: '<span>new</span>' });
    check('katex_cache_lru_refresh', api.katexCacheGet(refreshedKey) !== undefined && api.katexCacheGet(api.katexCacheKey('formula-3', false)) === undefined);
    api.katexCacheSet(api.katexCacheKey('oversized', false), { ok: true, html: 'x'.repeat(65 * 1024 + 1) });
    check('katex_cache_skips_oversized_html', api.katexCacheGet(api.katexCacheKey('oversized', false)) === undefined);
  }

  // ---- real offline KaTeX 0.16.47 behavior (no DOM/CDN required) ----
  let katex = null;
  if (existsSync(katexJsPath)) {
    const katexCtx = { self: {}, console };
    vm.createContext(katexCtx);
    vm.runInContext(readFileSync(katexJsPath, 'utf8'), katexCtx, { filename: 'katex.min.js' });
    katex = katexCtx.self.katex;
  }
  check('katex_vendor_loads_offline', Boolean(katex) && String(katex.version).startsWith('0.16.'), katex?.version);
  if (api && katex) {
    const inline = api.renderKatexSource(katex, 'x^2 + \\frac{1}{2}', false);
    check('katex_render_inline', inline.ok === true && inline.html.includes('class="katex"') && inline.html.includes('katex-html') && !inline.html.includes('katex-display'), inline);
    const block = api.renderKatexSource(katex, '\\sum_{i=1}^n i', true);
    check('katex_render_block', block.ok === true && block.html.includes('katex-display') && block.html.includes('<math'), block);
    const malformed = api.renderKatexSource(katex, '\\frac{1}{', false);
    check('katex_malformed_fail_open', malformed.ok === false && malformed.reason === 'malformed', malformed);
    const oversizedFormula = api.renderKatexSource(katex, 'x'.repeat(4097), false);
    check('katex_oversized_fail_closed', oversizedFormula.ok === false && oversizedFormula.reason === 'oversized', oversizedFormula);
    const controlFormula = api.renderKatexSource(katex, 'x\u0000y', false);
    check('katex_control_fail_closed', controlFormula.ok === false && controlFormula.reason === 'control', controlFormula);
    const unsafe = api.renderKatexSource(katex, '\\href{javascript:alert(1)}{x}', false);
    check('katex_xss_href_preblocked', unsafe.ok === false && unsafe.reason === 'unsafe', unsafe);
    const escapedImg = api.renderKatexSource(katex, '\\text{<img src=x onerror=alert(1)>}', false);
    check('katex_xss_text_escaped', escapedImg.ok === true && !/<img\b/i.test(escapedImg.html) && !/<script\b/i.test(escapedImg.html), escapedImg);
    const escapedScript = api.renderKatexSource(katex, '\\text{<script>alert(1)</script>}', false);
    check('katex_xss_script_escaped', escapedScript.ok === true && !/<script\b/i.test(escapedScript.html), escapedScript);
    const escapedHtmlClass = api.renderKatexSource(katex, '\\htmlClass{evil}{x}', false);
    check('katex_xss_htmlclass_preblocked', escapedHtmlClass.ok === false && escapedHtmlClass.reason === 'unsafe', escapedHtmlClass);
    const escapedStyle = api.renderKatexSource(katex, '\\htmlStyle{color:red}{x}', false);
    check('katex_xss_htmlstyle_preblocked', escapedStyle.ok === false && escapedStyle.reason === 'unsafe', escapedStyle);

    // Basic offline throughput benchmark (records numbers, conservative ceiling).
    const formulas = ['x^2 + \\frac{1}{2}', '\\sqrt{x}', '\\sum_{i=1}^n i', '\\int_0^1 x dx', '\\begin{pmatrix}a&b\\\\c&d\\end{pmatrix}', '\\overbrace{x}', '\\text{hello}', '\\left(\\frac{a}{b}\\right)'];
    const renderStart = performance.now();
    let renderedCount = 0;
    for (let repeat = 0; repeat < 5; repeat += 1) {
      for (const formula of formulas) {
        const result = api.renderKatexSource(katex, formula, false);
        if (result.ok) renderedCount += 1;
      }
    }
    const renderMs = performance.now() - renderStart;
    metrics.katexRenderMs = Number(renderMs.toFixed(2));
    metrics.katexRenderedFormulas = renderedCount;
    check('katex_render_benchmark', renderedCount === formulas.length * 5 && renderMs < 3000, { renderMs, renderedCount });
  }
  if (api) {
    const parseStart = performance.now();
    let segmentCount = 0;
    for (let i = 0; i < 2000; i += 1) {
      const segments = api.parseMathSegments('Intro $x^2 + ' + i + '$ and $$\\frac{' + i + '}{2}$$ end');
      segmentCount += segments.length;
    }
    const parseMs = performance.now() - parseStart;
    metrics.katexTokenizerMs = Number(parseMs.toFixed(2));
    metrics.katexTokenizerSegments = segmentCount;
    check('katex_tokenizer_benchmark', segmentCount === 10000 && parseMs < 1000, { parseMs, segmentCount });
  }

  const failed = Object.keys(checks).filter((name) => !checks[name]);
  const output = { pass: failed.length === 0, failed, checks, metrics, details };
  console.log(JSON.stringify(output, null, 2));
  process.exit(failed.length === 0 ? 0 : 1);
} catch (error) {
  console.log(JSON.stringify({ pass: false, error: String(error && error.stack ? error.stack : error) }, null, 2));
  process.exit(1);
}
