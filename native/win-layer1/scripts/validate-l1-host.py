"""Offline validation for the L1 WebView2 host page.

This validator intentionally does not start or touch the daemon. It proves that the static
host bundle is complete, offline, syntactically valid, and implements the issue #81
readiness/lifecycle/message contracts documented in protocol.md.

Usage: py -3 native/win-layer1/scripts/validate-l1-host.py
"""
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

def _json_excepthook(exc_type, exc, _tb):
    print(json.dumps({'pass': False, 'error': f'{exc_type.__name__}: {exc}'[:400]}), flush=True)
    raise SystemExit(1)
sys.excepthook = _json_excepthook

ROOT = Path(__file__).resolve().parents[1]
HOST = ROOT / 'assets' / 'l1-host'
VENDOR = HOST / 'vendor'


def fail_list(checks):
    return [name for name, ok in checks.items() if not ok]


def main():
    checks = {}
    details = {}

    required_files = [
        HOST / 'index.html',
        HOST / 'host.css',
        HOST / 'host.js',
        HOST / 'protocol.md',
        VENDOR / 'versions.json',
        VENDOR / 'katex' / 'katex.min.js',
        VENDOR / 'katex' / 'katex.min.css',
        VENDOR / 'katex' / 'LICENSE',
        VENDOR / 'mermaid' / 'mermaid.min.js',
        VENDOR / 'mermaid' / 'LICENSE',
        VENDOR / 'dompurify' / 'purify.min.js',
        VENDOR / 'dompurify' / 'LICENSE',
        VENDOR / 'idiomorph.min.js',
        VENDOR / 'idiomorph.LICENSE',
        VENDOR / 'perfect-freehand' / 'index.mjs',
        VENDOR / 'perfect-freehand' / 'LICENSE',
    ]
    checks['required_files_exist'] = all(path.exists() and path.stat().st_size > 0 for path in required_files)
    missing = [str(path.relative_to(HOST)) for path in required_files if not path.exists()]
    details['missing'] = missing

    if not checks['required_files_exist']:
        print(json.dumps({'pass': False, 'checks': checks, 'details': details}, indent=2, ensure_ascii=False))
        return 1

    index = (HOST / 'index.html').read_text(encoding='utf-8')
    css = (HOST / 'host.css').read_text(encoding='utf-8')
    js = (HOST / 'host.js').read_text(encoding='utf-8')
    protocol = (HOST / 'protocol.md').read_text(encoding='utf-8')
    katex_css = (VENDOR / 'katex' / 'katex.min.css').read_text(encoding='utf-8')

    checks['katex_vendor_size'] = (VENDOR / 'katex' / 'katex.min.js').stat().st_size > 100_000
    checks['mermaid_vendor_size'] = (VENDOR / 'mermaid' / 'mermaid.min.js').stat().st_size > 1_000_000
    checks['licenses_mit'] = 'MIT' in (VENDOR / 'katex' / 'LICENSE').read_text(encoding='utf-8', errors='ignore') and 'MIT' in (VENDOR / 'mermaid' / 'LICENSE').read_text(encoding='utf-8', errors='ignore')

    versions = json.loads((VENDOR / 'versions.json').read_text(encoding='utf-8'))
    checks['versions_recorded'] = bool(versions.get('katex')) and bool(versions.get('mermaid')) and bool(versions.get('idiomorph')) and bool(versions.get('perfect_freehand'))
    details['versions'] = versions

    idiomorph_js = (VENDOR / 'idiomorph.min.js').read_text(encoding='utf-8')
    idiomorph_license = (VENDOR / 'idiomorph.LICENSE').read_text(encoding='utf-8')
    checks['idiomorph_vendor_0bsd'] = (
        'var Idiomorph=' in idiomorph_js
        and '0BSD' in idiomorph_js[:300]
        and 'bigskysoftware/idiomorph' in idiomorph_js[:300]
        and 'Zero-Clause BSD' in idiomorph_license
        and versions.get('idiomorph', {}).get('license') == '0BSD'
        and versions.get('idiomorph', {}).get('version') == '0.9.0'
    )

    perfect_freehand_js = (VENDOR / 'perfect-freehand' / 'index.mjs').read_text(encoding='utf-8')
    perfect_freehand_license = (VENDOR / 'perfect-freehand' / 'LICENSE').read_text(encoding='utf-8')
    third_party_notices = (ROOT.parents[1] / 'THIRD_PARTY_NOTICES.md').read_text(encoding='utf-8')
    checks['perfect_freehand_vendor_mit'] = (
        'perfect-freehand v1.2.3' in perfect_freehand_js[:260]
        and 'getStrokeOutlinePoints' in perfect_freehand_js
        and 'MIT License' in perfect_freehand_license
        and 'Stephen Ruiz Ltd' in perfect_freehand_license
        and versions.get('perfect_freehand', {}).get('license') == 'MIT'
        and versions.get('perfect_freehand', {}).get('version') == '1.2.3'
        and '| perfect-freehand | 1.2.3 | MIT |' in third_party_notices
        and 'vendor/perfect-freehand/LICENSE' in third_party_notices
    )

    font_refs = sorted(set(re.findall(r'fonts/([^)\'\"]+?\.woff2)', katex_css)))
    font_dir = VENDOR / 'katex' / 'fonts'
    font_files = sorted(font_dir.glob('*.woff2')) if font_dir.exists() else []
    checks['katex_fonts_complete'] = len(font_refs) >= 20 and len(font_refs) == len(font_files) and all((font_dir / name).exists() for name in font_refs)
    checks['katex_font_magic'] = bool(font_files) and all(path.read_bytes()[:4] == b'wOF2' for path in font_files)
    details['katexFontCount'] = len(font_files)

    # index.html only eagerly loads the stylesheet, DOMPurify and host.js. katex.min.js
    # / mermaid.min.js are lazy-loaded by host.js on first use (issue #112/#124), so do
    # not require synchronous vendor <script> tags in index.html.
    checks['html_references_local_assets'] = all(token in index for token in (
        './vendor/katex/katex.min.css',
        './vendor/dompurify/purify.min.js',
        './host.css',
        './host.js',
    ))
    checks['html_no_sync_katex_mermaid_scripts'] = not any(
        re.search(r'<script[^>]+src=["\']\./vendor/' + vendor + r'/', index)
        for vendor in ('katex', 'mermaid')
    )
    checks['lazy_vendor_loading'] = all(token in js for token in (
        'function loadVendorScript(',
        './vendor/katex/katex.min.js',
        './vendor/mermaid/mermaid.min.js',
    ))
    checks['dompurify_eager_and_sanitized'] = all(token in js for token in ('DOMPurify', 'DOMPurify.sanitize('))
    checks['transparent_background'] = 'background: transparent' in css and '--host-bg-rgb' in css and '--host-polarity' in css
    checks['css_rgb_var_alpha_syntax'] = not re.search(r'rgb\(var\(--[\w-]+\)\s*/', css)
    checks['visual_regression_tokens'] = all(token in css + js for token in (
        'l1-chart l1-surface',
        'is-compact-x',
        'is-compact-y',
        'scheduleQuizFit',
    ))
    # Issue #120/#122: the old --l1-panel-rgb solid-panel lock is gone; lock the new
    # Live Surface / SurfaceMode / Spatial Ink contracts instead.
    checks['new_surface_contract_tokens'] = all(token in js for token in (
        'liveSurface',
        'surfaceMode',
        'live_surface',
        'liveSurface.state',
        'liveSurface.dissolved',
    ))
    checks['spatial_ink_contract_tokens'] = all(token in js for token in (
        'spatialInk',
        'spatialInkPrompt',
        'ink_deactivate',
    ))
    checks['frameless_surface_css'] = all(token in css for token in (
        '.l1-surface',
        'background: transparent',
        'border-radius: 0',
        'backdrop-filter: none',
    ))
    # Issue #99: every component is draggable, drops write back the anchor, and the
    # stale pre-drop layout_sync guard plus the hover-only grip must stay present.
    checks['free_drag_contract_tokens'] = (
        all(token in js for token in ('component_moved', 'l1-drag-handle', 'PENDING_DROP_TTL_MS'))
        and all(token in css for token in ('.l1-drag-handle', '.l1-component.l1-dragging'))
        and 'component_moved' in protocol
    )
    checks['figure_polarity_fallback'] = all(token in css for token in (
        ':root[data-polarity="dark"] .l1-component:not([data-polarity]) .l1-figure img.blend-invert',
        ':root[data-polarity="light"] .l1-component:not([data-polarity]) .l1-figure img.blend-multiply',
    ))
    checks['csp_lockdown'] = all(token in index for token in (
        'Content-Security-Policy',
        "script-src 'self'",
        "connect-src 'none'",
        "object-src 'none'",
    ))
    remote_pattern = re.compile(r'https?://(?!www\.w3\.org/2000/svg)|//unpkg\.com|//cdn\.')
    checks['host_implementation_offline'] = not any(remote_pattern.search(text) for text in (index, css, js))

    node = shutil.which('node') or shutil.which('node.exe')
    if not node:
        nvm_nodes = sorted((Path.home() / '.nvm' / 'versions' / 'node').glob('*/bin/node'))
        if nvm_nodes:
            node = str(nvm_nodes[-1])
    checks['node_available_for_js_syntax'] = node is not None
    if node:
        proc = subprocess.run([node, '--check', str(HOST / 'host.js')], capture_output=True, text=True, timeout=20)
        checks['host_js_syntax'] = proc.returncode == 0
        details['nodeCheck'] = (proc.stderr or proc.stdout).strip()[-500:]
    else:
        checks['host_js_syntax'] = False
        details['nodeCheck'] = 'node executable not found'

    katex_suite = ROOT / 'scripts' / 'validate-l1-katex.mjs'
    if node and katex_suite.exists():
        katex_proc = subprocess.run([node, str(katex_suite)], capture_output=True, text=True, timeout=60)
        checks['katex_offline_suite'] = katex_proc.returncode == 0
        details['katexOfflineSuite'] = (katex_proc.stderr or katex_proc.stdout).strip()[-500:]
    else:
        checks['katex_offline_suite'] = False
        details['katexOfflineSuite'] = 'katex offline suite or node executable not found'

    tables_suite = ROOT / 'scripts' / 'validate-l1-tables.mjs'
    if node and tables_suite.exists():
        tables_proc = subprocess.run([node, str(tables_suite)], capture_output=True, text=True, timeout=30)
        checks['table_offline_suite'] = tables_proc.returncode == 0
        details['tableOfflineSuite'] = (tables_proc.stderr or tables_proc.stdout).strip()[-500:]
    else:
        checks['table_offline_suite'] = False
        details['tableOfflineSuite'] = 'table offline suite or node executable not found'

    mermaid_suite = ROOT / 'scripts' / 'test-l1-mermaid-svg-sanitize.mjs'
    if node and mermaid_suite.exists():
        mermaid_proc = subprocess.run([node, '--test', str(mermaid_suite)], capture_output=True, text=True, timeout=60)
        checks['mermaid_svg_sanitize_suite'] = mermaid_proc.returncode == 0
        details['mermaidSvgSanitizeSuite'] = (mermaid_proc.stderr or mermaid_proc.stdout).strip()[-500:]
    else:
        checks['mermaid_svg_sanitize_suite'] = False
        details['mermaidSvgSanitizeSuite'] = 'mermaid sanitize suite or node executable not found'

    hit_region_dpi_suite = ROOT / 'scripts' / 'test-l1-hit-region-dpi.mjs'
    if node and hit_region_dpi_suite.exists():
        dpi_proc = subprocess.run([node, '--test', str(hit_region_dpi_suite)], capture_output=True, text=True, timeout=30)
        checks['hit_region_dpi_suite'] = dpi_proc.returncode == 0
        details['hitRegionDpiSuite'] = (dpi_proc.stderr or dpi_proc.stdout).strip()[-500:]
    else:
        checks['hit_region_dpi_suite'] = False
        details['hitRegionDpiSuite'] = 'hit-region DPI suite or node executable not found'

    catalog_wiring_suite = ROOT / 'scripts' / 'test-l1-catalog-wiring.mjs'
    if node and catalog_wiring_suite.exists():
        catalog_proc = subprocess.run([node, '--test', str(catalog_wiring_suite)], capture_output=True, text=True, timeout=60)
        checks['catalog_wiring_suite'] = catalog_proc.returncode == 0
        details['catalogWiringSuite'] = (catalog_proc.stderr or catalog_proc.stdout).strip()[-500:]
    else:
        checks['catalog_wiring_suite'] = False
        details['catalogWiringSuite'] = 'catalog wiring suite or node executable not found'

    idiomorph_streaming_suite = ROOT / 'scripts' / 'test-l1-idiomorph-streaming.mjs'
    if node and idiomorph_streaming_suite.exists():
        idiomorph_proc = subprocess.run([node, '--test', str(idiomorph_streaming_suite)], capture_output=True, text=True, timeout=60)
        checks['idiomorph_streaming_suite'] = idiomorph_proc.returncode == 0
        details['idiomorphStreamingSuite'] = (idiomorph_proc.stderr or idiomorph_proc.stdout).strip()[-500:]
    else:
        checks['idiomorph_streaming_suite'] = False
        details['idiomorphStreamingSuite'] = 'Idiomorph streaming suite or node executable not found'

    spatial_ink_freehand_suite = ROOT / 'scripts' / 'test-l1-spatial-ink-freehand.mjs'
    if node and spatial_ink_freehand_suite.exists():
        spatial_ink_proc = subprocess.run([node, '--test', str(spatial_ink_freehand_suite)], capture_output=True, text=True, timeout=60)
        checks['spatial_ink_freehand_suite'] = spatial_ink_proc.returncode == 0
        details['spatialInkFreehandSuite'] = (spatial_ink_proc.stderr or spatial_ink_proc.stdout).strip()[-500:]
    else:
        checks['spatial_ink_freehand_suite'] = False
        details['spatialInkFreehandSuite'] = 'Spatial Ink perfect-freehand suite or node executable not found'

    js_contract_tokens = (
        "kind: 'host_ready'",
        "case 'render'",
        "case 'lifecycle'",
        "op === 'clear_all'",
        "op === 'remove'",
        "op === 'cancel'",
        "kind: 'hit_regions'",
        'rects: regions.filter',
        "kind: action === 'quiz_submit' ? 'quiz_submit' : 'interaction'",
        'quizDeck',
        'chartType',
        'columns',
        'figure',
        'mermaid.render',
        'katex.render',
    )
    checks['host_js_contract_tokens'] = all(token in js for token in js_contract_tokens)
    checks['katex_math_security_contract_tokens'] = all(token in js for token in (
        'trust: false',
        'throwOnError: true',
        'KATEX_FORBIDDEN_COMMAND_RE',
        'sanitizeKatexHtml',
        'katexPurifyConfig',
        'renderKatexSanitized',
        'parseMathSegments',
        'KATEX_CACHE_MAX',
        'katexSourceRejectReason',
        'appendTableCellMath',
        'l1-math-fallback',
    ))
    checks['katex_fallback_css_transparent_monospace'] = all(token in css for token in (
        '.l1-math-fallback',
        'font-family: ui-monospace',
        'background: transparent',
    ))
    checks['katex_error_state_frameless_css'] = all(token in css for token in (
        '.l1-math-fallback[data-math-status="malformed"]',
        '.l1-math-fallback[data-math-status="unsafe"]',
        '.l1-math-fallback[data-math-status="oversized"]',
        'box-shadow: inset 0 -1px 0 rgba(var(--l1-bad-rgb)',
        'color: rgb(var(--l1-ink-rgb))',
    ))
    checks['katex_table_cell_math_raw_edit_contract'] = all(token in js for token in (
        'function appendTableCellMath(',
        'appendTableCellMath(td, initialValue)',
        'appendTableCellMath(td, value)',
        "td.querySelector('.l1-math-inline')",
        "target.dataset.editState === 'editing'",
    ))
    checks['katex_css_offline_no_remote_or_import'] = not re.search(r'https?://|@import', katex_css)

    # Round75: §6.1 canonical table_edit producer + safe text/interaction contract.
    checks['table_edit_contract_tokens'] = all(token in js for token in (
        'function buildTableEditPayload(',
        'function normalizeTableEditValue(',
        'function tableEditId(',
        'overlayId: component.id',
        'data: { ...payload }',
        'syncTableRevision(ts, component)',
        'wrap.dataset.tableRev',
        'ts.rev = built.rev + 1',
        'evaluateTableEditCommit({',
        'resolveTableEditCancel(editingBase)',
        'TABLE_EDIT_DEDUPE_WINDOW_MS',
        "td.contentEditable = 'true'",
        'if (!spec.editable)',
        'td.textContent = value',
        "td.dataset.editState = 'invalid'",
        "td.dataset.editState = 'editing'",
        "td.setAttribute('aria-invalid', 'true')",
        'event.isComposing',
    ))
    checks['table_edit_css_states'] = all(token in css for token in (
        '.l1-table [contenteditable="true"][data-edit-state="editing"]',
        '.l1-table [contenteditable="true"][data-edit-state="invalid"]',
        '.l1-table [contenteditable="true"][aria-invalid="true"]',
        '--l1-bad-rgb',
        '--l1-accent-rgb',
        'font-family: inherit',
    )) and ':lang(ja)' in css and ':lang(zh-CN)' in css and ':lang(en)' in css and ':lang(zh-TW)' in css
    checks['table_edit_cell_text_xss_safe'] = (
        'td.innerHTML' not in js
        and 'td.textContent = initialValue' in js
        and 'td.textContent = value' in js
        and "sendUiEvent(component.id, 'table_edit'" in js
    )
    checks['lang_attr_propagation_tokens'] = all(token in js for token in (
        'function hostLanguageTag(',
        'rootEl.lang = language',
        'element.lang = componentLang',
        "element.removeAttribute('lang')",
    ))

    component_tokens = ('quiz_card', 'chart', 'table', 'figure', 'math', 'mermaid', 'html_fragment')
    checks['component_renderers_present'] = all(token in js for token in component_tokens)
    checks['calibration_target_contract_tokens'] = (
        all(token in js for token in (
            "format === 'calibration_target'",
            "return 'calibration-target'",
            'function renderCalibrationTarget(',
            'function updateCalibrationTarget(',
            "component.type === 'calibration-target'",
            "classList.contains('l1-type-calibration-target')",
        ))
        and all(token in css for token in (
            '.l1-component.l1-type-calibration-target',
            '.l1-calibration-target',
            '--l1-calibration-accent: #ffd633;',
            'transition: left 120ms',
        ))
        and 'calibration_target' in protocol
    )

    catalog_types = ('inline_mask_text', 'metric_strip', 'step_walkthrough', 'comparison_pair', 'key_value_grid', 'anchored_note')
    checks['catalog_host_wiring_contract_tokens'] = (
        all(token in js for token in (
            "import('./components/index.mjs')",
            'defaultCatalog.render(',
            'patchElement(existing, node)',
            'defaultCatalog.afterMount(',
            'loadCatalogModule().then(start)',
            'if (component.__l1CatalogSpec) return buildCatalogContent(component);',
            "root.addEventListener('newtype:ui-action'",
            'function forwardCatalogUiAction(',
        ))
        and all(type_name in js for type_name in catalog_types)
        and '<link rel="stylesheet" href="./components/components.css">' in index
        and 'ui_catalog' in protocol
        and 'newtype.ui-action' in protocol
    )

    checks['idiomorph_streaming_contract_tokens'] = (
        all(token in js for token in (
            "typeof Idiomorph !== 'undefined'",
            'Idiomorph.morph(existing, nextNode, {',
            "morphStyle: 'outerHTML'",
            'restoreFocus: true',
            'ignoreActiveValue: true',
            'function streamMorphSafe(',
            'function morphStreamingSection(',
            'component.__l1StreamMorph === true',
            "merged.__l1StreamMorph = op === 'begin' || op === 'delta' || op === 'ready'",
            'morphStreamingSection(existing, node)',
        ))
        and '<script src="./vendor/idiomorph.min.js" defer></script>' in index
        and index.index('./vendor/idiomorph.min.js') < index.index('./host.js')
        and 'var Idiomorph=' in idiomorph_js
        and 'Idiomorph' in protocol
    )

    checks['spatial_ink_freehand_contract_tokens'] = (
        all(token in js for token in (
            "import('./spatial_ink_freehand.mjs')",
            'createSpatialInkStrokeLayer',
            'getSpatialInkStrokeOutline',
            'getSpatialInkStrokePath',
            'function inkStrokeMessage(',
            "case 'ink_stroke':",
            "case 'spatial_ink_stroke':",
            'beginStroke: inkStrokeBegin',
            'appendStroke: inkStrokeAppend',
            'finishStroke: inkStrokeFinish',
            "'spatial_ink_freehand'",
            "if (typeof inkStrokeClear === 'function') inkStrokeClear();",
        ))
        and all(token in css for token in (
            '.l1-ink-strokes',
            '.l1-ink-stroke',
            'pointer-events: none',
            'fill: CanvasText !important;',
        ))
        and 'perfect-freehand' in protocol
        and 'ink_stroke' in protocol
        and 'thinning' in protocol
        and 'simulatePressure' in protocol
    )

    protocol_tokens = (
        'host_ready',
        'lifecycle',
        'clear_all',
        'cancel',
        'hit_regions',
        'quiz_submit',
        'quizDeck',
        'ChartPayload',
        'TablePayload',
        'FigurePayload',
        '--host-bg-rgb',
        '--host-polarity',
        'viewportCssPixels',
        'devicePixelRatio',
        'liveSurface',
        'surfaceMode',
        'spatialInkPrompt',
        'ui_catalog',
        'newtype.ui-action',
        'Idiomorph',
        'perfect-freehand',
        'spatial_ink_freehand',
        'ink_stroke',
    )
    checks['protocol_contract_complete'] = all(token in protocol for token in protocol_tokens)
    checks['protocol_documents_paint_shape'] = '"kind": "render"' in protocol and '"component"' in protocol and 'rect' in protocol

    # ---- #73/#99 ultimate visual gate: frameless defaults, zero-focus drag, clamp ----
    def top_level_css_rules(text):
        stripped = re.sub(r'/\*.*?\*/', '', text, flags=re.S)
        rules = []
        cursor = 0
        while True:
            brace = stripped.find('{', cursor)
            if brace < 0:
                break
            selector = stripped[cursor:brace].strip()
            depth = 1
            j = brace + 1
            while j < len(stripped) and depth:
                if stripped[j] == '{':
                    depth += 1
                elif stripped[j] == '}':
                    depth -= 1
                j += 1
            body = stripped[brace + 1:j - 1]
            if selector and not selector.startswith('@'):
                rules.append((selector, body))
            cursor = j
        return rules

    css_by_selector = {}
    for selector_group, body in top_level_css_rules(css):
        for selector in selector_group.split(','):
            key = ' '.join(selector.split())
            css_by_selector.setdefault(key, []).append(body)

    def css_decl_values(selector, prop_pattern):
        values = []
        for body in css_by_selector.get(selector, []):
            values.extend(
                match.group(1).strip().lower()
                for match in re.finditer(r'(?<![\w-])' + prop_pattern + r'\s*:\s*([^;]+)', body)
            )
        return values

    # Round75: EN/JA/ZH-CN/ZH-TW offline Windows font stacks, no remote/CDN fonts.
    lang_en_css = ' '.join(css_by_selector.get(':lang(en)', []))
    lang_ja_css = ' '.join(css_by_selector.get(':lang(ja)', []))
    lang_zh_cn_css = ' '.join(css_by_selector.get(':lang(zh-CN)', []))
    lang_zh_tw_css = ' '.join(css_by_selector.get(':lang(zh-TW)', []))
    checks['multilingual_offline_font_fallbacks'] = (
        all(token in css for token in (
            ':lang(en)', ':lang(ja)', ':lang(zh-CN)', ':lang(zh-TW)',
            '--l1-font-sans', '--l1-font-mono', 'font-family: var(--l1-font-sans)',
        ))
        and '"Segoe UI' in lang_en_css
        and '"Yu Gothic UI"' in lang_ja_css
        and '"Meiryo"' in lang_ja_css
        and lang_ja_css.find('"Yu Gothic UI"') < lang_ja_css.find('"Segoe UI"')
        and '"Microsoft YaHei UI"' in lang_zh_cn_css
        and lang_zh_cn_css.find('"Microsoft YaHei UI"') < lang_zh_cn_css.find('"Segoe UI"')
        and '"Microsoft JhengHei UI"' in lang_zh_tw_css
        and not re.search(r'https?://|@import|url\s*\(', ' '.join((lang_en_css, lang_ja_css, lang_zh_cn_css, lang_zh_tw_css)))
    )

    frameless_default_selectors = (
        '.l1-component', '.l1-surface', '.l1-quiz-option', '.l1-score-pill', '.l1-option-key',
        '.l1-nav', '.l1-submit', '.l1-hint-toggle', '.l1-quiz-hint', '.l1-error',
        '.l1-table-wrap', '.l1-table', '.l1-figure', '.l1-math', '.l1-mermaid',
        '.l1-html-fragment', '.l1-live-surface', '.l1-body-text',
    )
    frameless_fill_ok = True
    for selector in frameless_default_selectors:
        if selector not in css_by_selector:
            frameless_fill_ok = False
            break
        for value in css_decl_values(selector, r'background(?:-color)?'):
            if value not in ('transparent', 'none') and not value.startswith('rgba(0, 0, 0, 0)'):
                frameless_fill_ok = False
        for value in css_decl_values(selector, r'box-shadow'):
            if value != 'none':
                frameless_fill_ok = False
    checks['frameless_default_no_fill_or_shadow'] = frameless_fill_ok

    border_ok = True
    for selector in frameless_default_selectors:
        if selector == '.l1-quiz-hint':
            continue  # hint keeps a 2px reading rule, never a box border
        for value in css_decl_values(selector, r'border(?:-(?:top|right|bottom|left))?'):
            if not (value.startswith('0') or value == 'none'):
                border_ok = False
    checks['frameless_default_no_hard_border'] = border_ok

    surface_body = css_by_selector.get('.l1-surface', [''])[0]
    checks['frameless_surface_zero_chrome'] = all(token in surface_body for token in (
        'background: transparent', 'border: 0', 'border-radius: 0',
        'box-shadow: none', 'backdrop-filter: none',
    ))

    renderer_surface_tokens = (
        'l1-quiz l1-surface l1-interactive',
        'l1-chart l1-surface l1-interactive',
        'l1-table-wrap l1-interactive l1-surface',
        'l1-live-surface l1-interactive l1-surface',
        'l1-figure l1-surface',
        'l1-math l1-surface',
        'l1-mermaid l1-surface',
        'l1-body-text l1-surface',
    )
    checks['all_l1_renderers_get_frameless_surface'] = (
        all(token in js for token in renderer_surface_tokens)
        and js.count('l1-html-fragment l1-interactive l1-surface') >= 2
        and "section.classList.add('l1-frameless')" in js
    )
    checks['frameless_ink_halo_only'] = 'text-shadow: 0 0 14px rgba(var(--host-bg-rgb), .30)' in css
    pure_ink_token = 'rgb(var(--l1-spatial-ink-rgb, var(--l1-apca-ink-rgb, var(--l1-ink-rgb))))'
    checks['ink_single_underline_zero_chrome'] = (
        all(token in css for token in (
            'background: transparent;', 'border: 0;',
            'border-bottom: 1px solid ' + pure_ink_token + ';',
            'border-radius: 0;', 'box-shadow: none;', 'outline: none;', 'outline-width: 0;',
            'outline-offset: 0;', 'text-shadow: none;', 'border-bottom-color: transparent;',
        ))
        and 'l1-ink-caret' not in css
        and 'l1-ink-caret' not in js
    )
    checks['spatial_feedback_input_underline_only'] = (
        'border-bottom: 1px solid ' + pure_ink_token + ';' in css
        and '-webkit-appearance: none;' in css
        and 'text-shadow: none;' in css
        and 'box-shadow: inset 0 -1px 0 rgba(var(--l1-accent-rgb), .42);' not in css
    )
    checks['ink_active_suppresses_transient_chrome'] = (
        all(token in css for token in (
            '#l1-root[data-ink-active]::after', '#l1-root[data-ink-active] .l1-drag-handle',
            '#l1-root[data-ink-active] .l1-spatial-layer', '#l1-root[data-ink-active] .l1-background-status',
            '#l1-root[data-ink-active] .l1-live-toggle', 'display: none !important;',
        ))
    )
    checks['table_edit_contenteditable_single_hairline'] = (
        'border-bottom: 1px solid transparent;' in css
        and 'border-bottom-color: rgba(var(--l1-accent-rgb), .88);' in css
        and 'border-bottom-color: rgba(var(--l1-bad-rgb), .92);' in css
        and 'box-shadow: inset 0 0 0 1px rgba(var(--l1-accent-rgb), .48)' not in css
        and 'box-shadow: inset 0 -2px 0 rgba(var(--l1-accent-rgb), .88)' not in css
    )
    checks['typing_inputs_have_no_focus_outline'] = (
        '.l1-table-wrap .l1-table-search:focus-visible { outline: none; outline-width: 0; }' in css
        and '.l1-spatial-style .l1-spatial-style-input:focus-visible { outline: none; outline-width: 0; }' in css
        and '#l1-root .l1-ink-block:focus-visible,' in css
        and '#l1-root .l1-spatial-feedback input:focus-visible,' in css
        and '#l1-root .l1-micro-input-bar input:focus-visible,' in css
        and '.l1-micro-input-bar,' in css
    )

    def js_function_body(name):
        match = re.search(r'function\s+' + re.escape(name) + r'\s*\([^)]*\)\s*\{', js)
        if not match:
            return ''
        depth = 1
        pos = match.end()
        while pos < len(js) and depth:
            if js[pos] == '{':
                depth += 1
            elif js[pos] == '}':
                depth -= 1
            pos += 1
        return js[match.end():pos - 1] if depth == 0 else ''

    begin_drag_body = js_function_body('beginComponentDrag')
    move_drag_body = js_function_body('onComponentDragPointerMove')
    finish_drag_body = js_function_body('finishComponentDrag')

    checks['drag_clamp_viewport_contract'] = (
        'function clampDragToViewport(' in js
        and 'function dragViewportBounds(' in js
        and 'window.innerWidth' in js
        and 'window.innerHeight' in js
        and 'clampDragToViewport(' in move_drag_body
        and 'clampDragToViewport(' in finish_drag_body
        and 'const dx = Math.round(clamped.dx * dpr)' in finish_drag_body
        and 'const dy = Math.round(clamped.dy * dpr)' in finish_drag_body
    )
    checks['drag_report_position_after_clamp'] = (
        'component_moved' in finish_drag_body
        and 'rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }' in finish_drag_body
        and 'devicePixelRatio: dpr' in finish_drag_body
    )
    checks['drag_zero_focus_contract'] = (
        re.search(r'\.focus\s*\(', js) is None
        and 'window.focus' not in js
        and 'event.preventDefault();' in begin_drag_body
        and 'setPointerCapture' in begin_drag_body
        and "node.classList.add('l1-dragging')" in begin_drag_body
        and 'dragstart' in js
        and '-webkit-user-drag: none' in css
    )

    clamp_open = js.find('// <l1-drag-clamp-pure>')
    clamp_close = js.find('// </l1-drag-clamp-pure>')
    clamp_block = js[clamp_open:clamp_close] if 0 <= clamp_open < clamp_close else ''
    checks['drag_clamp_pure_block_present'] = (
        'function clampDragToViewport(' in clamp_block and 'originLeft + dx' in clamp_block
    )
    clamp_ok = False
    if node and clamp_block:
        clamp_harness = '\n'.join((
            "const vm = require('node:vm');",
            'const code = ' + json.dumps(clamp_block) + ';',
            'const ctx = {};',
            'vm.createContext(ctx);',
            "vm.runInContext(code + ';globalThis.f = clampDragToViewport;', ctx);",
            'const f = ctx.f;',
            'const eq = (a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(JSON.stringify(a) + " != " + JSON.stringify(b)); };',
            'eq(f(25, -10, 100, 100, 200, 100, {width: 800, height: 600}), {dx: 25, dy: -10});',
            'eq(f(-500, -500, 100, 100, 200, 100, {width: 800, height: 600}), {dx: -100, dy: -100});',
            'eq(f(10000, 10000, 100, 100, 200, 100, {width: 800, height: 600}), {dx: 500, dy: 400});',
            'eq(f(0, 0, 50, 50, 1000, 1000, {width: 800, height: 600}), {dx: -50, dy: -50});',
            'eq(f(0, 0, -300, 900, 200, 100, {width: 800, height: 600}), {dx: 300, dy: -400});',
            'eq(f(-100, 0, 30, 20, 200, 100, {width: 800, height: 600}), {dx: -30, dy: 0});',
            'eq(f(4, 5, 10, 10, 200, 100, {width: 0, height: 0}), {dx: 4, dy: 5});',
            'eq(f(4, 5, 10, 10, 200, 100, null), {dx: 4, dy: 5});',
            'eq(f(500, 400, 100, 100, 200, 100, {width: 800, height: 600}), {dx: 500, dy: 400});',
            "process.stdout.write('ok');",
        ))
        proc = subprocess.run([node, '-e', clamp_harness], capture_output=True, text=True, timeout=20)
        clamp_ok = proc.returncode == 0 and proc.stdout.strip() == 'ok'
        details['dragClampCheck'] = (proc.stderr or proc.stdout).strip()[-500:]
    checks['drag_clamp_behavior'] = clamp_ok

    # index.html must stay script-inline-free so the CSP script-src 'self' lock
    # keeps its teeth (host.js remains the only executable local script besides
    # DOMPurify).

    # ---- #156 universal spatial editing: every overlay object, no type branches ----
    spatial_block_start = js.find('// Universal spatial editing (issue #156)')
    spatial_block_end = js.find('// Spatial ink typing (issue #96)', spatial_block_start)
    spatial_js = js[spatial_block_start:spatial_block_end] if 0 <= spatial_block_start < spatial_block_end else ''

    checks['spatial_edit_block_present'] = bool(spatial_js) and all(token in spatial_js for token in (
        'spatialMarqueeSelection',
        'spatialResizeBounds',
        'spatialCompileAnnotationPatch',
        'spatialDeleteSelection',
        'compileSpatialAnnotations',
    ))

    checks['spatial_edit_type_agnostic'] = (
        bool(spatial_js)
        and 'switch (component.type)' not in spatial_js
        and "component.type === 'chart'" not in spatial_js
        and "component.type === 'quiz_card'" not in spatial_js
    )

    checks['spatial_marquee_select_contract'] = all(token in spatial_js for token in (
        'spatialRectFromPoints',
        'spatialRectsIntersect',
        'spatialMarqueeSelection',
        'spatialBeginMarquee',
        'finishSpatialMarquee',
        'l1-spatial-marquee',
        "'add' : 'replace'",
    )) and 'spatial_surface' in js

    checks['spatial_delete_targeted_regenerate_contract'] = all(token in spatial_js for token in (
        'spatialDeleteSelection',
        "'spatial_delete'",
        "'targeted_regenerate'",
        'elementIds',
        'not satisfied with this part',
        'feedback',
        'spatialShowFeedback',
        'spatialSubmitFeedback',
    ))

    checks['spatial_handles_resize_contract'] = all(token in spatial_js for token in (
        'SPATIAL_HANDLES',
        'spatialResizeBounds',
        'applySpatialResizeStep',
        'beginSpatialHandleGesture',
        'finishSpatialResize',
        "'spatial_transform'",
        'spatialHandle',
    )) and '[data-spatial-handle]' in js

    checks['spatial_curve_layout_adjust_callback'] = all(token in spatial_js for token in (
        "'curve'",
        'spatialBeginAdjust',
        'spatialEmitAdjust',
        "'spatial_adjust'",
        'spatialAdjustListeners',
        "'l1-spatial-adjust'",
        'CustomEvent',
        'onSpatialAdjust',
    ))

    checks['spatial_annotation_queue_contract'] = all(token in spatial_js for token in (
        'spatial.pins',
        'spatialAddPin',
        'compileSpatialAnnotations',
        'spatialCompileAnnotationPatch',
        'originalBounds',
        'targetBounds',
        'transformDelta',
        'annotations',
        "'spatial_patch'",
    ))

    checks['spatial_enter_compiles_one_patch'] = (
        "case 'spatial_edit'" in js
        and 'spatialHandleKey(keyName)' in js
        and 'compileSpatialAnnotations()' in js_function_body('spatialHandleKey')
        and 'compileSpatialAnnotations()' in js_function_body('onSpatialWindowKeyDown')
        and js.count("sendSpatialEvent('spatial_patch'") == 1
    )

    collect_body = js_function_body('collectHitRegions')
    build_hit_region_body = js_function_body('buildHitRegion')
    svg_allowed_attr_line = next(
        (line for line in js.splitlines() if 'const SVG_ALLOWED_ATTR = ' in line), ''
    )
    svg_css_start = js.find('const SVG_SAFE_CSS_PROPERTIES = new Set([')
    svg_css_end = js.find(']);', svg_css_start)
    svg_css_allowlist = js[svg_css_start:svg_css_end + 3] if 0 <= svg_css_start < svg_css_end else ''
    checks['svg_mermaid_label_centering_attrs'] = all(
        "'" + attr + "'" in svg_allowed_attr_line for attr in ('dx', 'dy', 'alignment-baseline')
    )
    checks['svg_mermaid_label_centering_css'] = all(
        "'" + prop + "'" in svg_css_allowlist for prop in ('alignment-baseline', 'text-align')
    )
    checks['svg_css_transform_still_blocked'] = "'transform'" not in svg_css_allowlist
    checks['mermaid_node_text_centering_fallback'] = all(token in css for token in (
        '.l1-mermaid svg .node text:not([text-anchor])',
        '.l1-diagram svg .node text:not([text-anchor])',
        '.l1-mermaid svg .node text:not([dominant-baseline]):not([alignment-baseline])',
        '.l1-diagram svg .node text:not([dominant-baseline]):not([alignment-baseline])',
        'text-anchor: middle;',
        'text-align: center;',
        'dominant-baseline: middle;',
        'alignment-baseline: middle;',
    ))
    checks['hit_regions_use_window_dpr_for_physical_rects'] = (
        'const dpr = window.devicePixelRatio || 1;' in collect_body
        and 'layoutScale(component)' not in collect_body
        and all(token in build_hit_region_body for token in (
            'physicalX: box.x * dpr', 'physicalY: box.y * dpr',
            'physicalWidth: box.width * dpr', 'physicalHeight: box.height * dpr',
        ))
    )
    checks['spatial_edit_pointer_surface_only_when_active'] = (
        'spatial_surface' in collect_body
        and 'if (spatial.active)' in collect_body
        and '.l1-spatial-layer' in collect_body
    )

    checks['spatial_edit_chrome_frameless'] = (
        '.l1-spatial-toolbar' in css_by_selector
        and '.l1-spatial-feedback' in css_by_selector
        and 'background: transparent' in css_by_selector.get('.l1-spatial-toolbar', [''])[0]
        and 'border: 0' in css_by_selector.get('.l1-spatial-toolbar', [''])[0]
        and 'background: transparent' in css_by_selector.get('.l1-spatial-feedback', [''])[0]
        and 'border: 0' in css_by_selector.get('.l1-spatial-feedback', [''])[0]
    )

    checks['spatial_edit_selection_chrome_css'] = all(token in css for token in (
        '.l1-spatial-layer',
        '.l1-spatial-frame',
        '.l1-spatial-handle',
        '.l1-spatial-marquee',
        '.l1-spatial-pin',
        '.l1-spatial-curve-handle',
    ))

    checks['spatial_edit_never_moves_focus'] = (
        re.search(r'\.focus\s*\(', js) is None
        and 'window.focus' not in js
        and re.search(r'\.focus\s*\(', spatial_js) is None
    )

    spatial_pure_open = js.find('// <l1-spatial-pure>')
    spatial_pure_close = js.find('// </l1-spatial-pure>')
    spatial_pure = js[spatial_pure_open:spatial_pure_close] if 0 <= spatial_pure_open < spatial_pure_close else ''
    checks['spatial_pure_block_present'] = all(token in spatial_pure for token in (
        'function spatialRectFromPoints(',
        'function spatialRectsIntersect(',
        'function spatialMarqueeSelection(',
        'function spatialResizeBounds(',
        'function spatialTransformDelta(',
        'function spatialCompileAnnotationPatch(',
    ))

    spatial_behavior_ok = False
    if node and spatial_pure:
        spatial_harness = '\n'.join((
            "const vm = require('node:vm');",
            'const code = ' + json.dumps(spatial_pure) + ';',
            'const ctx = {};',
            'vm.createContext(ctx);',
            "vm.runInContext(code + ';globalThis.api = { R: spatialRectFromPoints, I: spatialRectsIntersect, M: spatialMarqueeSelection, B: spatialResizeBounds, D: spatialTransformDelta, P: spatialCompileAnnotationPatch };', ctx);",
            'const {R, I, M, B, D, P} = ctx.api;',
            'const eq = (a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(JSON.stringify(a) + " != " + JSON.stringify(b)); };',
            'const check = (cond, msg) => { if (!cond) throw new Error(msg); };',
            'eq(R(100, 50, 20, 90), {x: 20, y: 50, width: 80, height: 40});',
            'eq(R(10, 10, 10, 10), {x: 10, y: 10, width: 0, height: 0});',
            "check(!I({x: 0, y: 0, width: 10, height: 10}, {x: 10, y: 0, width: 10, height: 10}), 'edge touch must not select');",
            "check(I({x: 0, y: 0, width: 10, height: 10}, {x: 9, y: 9, width: 10, height: 10}), 'overlap must select');",
            "const items = [{elementId: 'a', bounds: {x: 0, y: 0, width: 10, height: 10}}, {elementId: 'b', bounds: {x: 50, y: 50, width: 20, height: 20}}, {elementId: 'c', bounds: {x: 90, y: 90, width: 10, height: 10}}];",
            "eq(M(items, {x: 5, y: 5, width: 60, height: 60}), ['a', 'b']);",
            "eq(M(items, {x: 200, y: 200, width: 10, height: 10}), []);",
            "eq(M(items, {x: 49, y: 49, width: 1, height: 1}), []);",
            'const s = {x: 100, y: 100, width: 200, height: 100};',
            "eq(B(s, 'se', 50, 20, {}), {x: 100, y: 100, width: 250, height: 120});",
            "eq(B(s, 'nw', -50, -20, {}), {x: 50, y: 80, width: 250, height: 120});",
            "eq(B(s, 'e', -1000, 0, {minWidth: 48}), {x: 100, y: 100, width: 48, height: 100});",
            "eq(B(s, 'w', 1000, 0, {minWidth: 48}), {x: 252, y: 100, width: 48, height: 100});",
            "eq(B(s, 'se', 10000, 10000, {viewportWidth: 800, viewportHeight: 600}), {x: 100, y: 100, width: 700, height: 500});",
            "eq(B(s, 'nw', -10000, -10000, {viewportWidth: 800, viewportHeight: 600}), {x: 0, y: 0, width: 300, height: 200});",
            'eq(D(s, {x: 120, y: 90, width: 300, height: 150}), {dx: 20, dy: -10, dw: 100, dh: 50, scaleX: 1.5, scaleY: 1.5});',
            "const p = P('el', s, {x: 120, y: 90, width: 300, height: 150}, [{id: 'a', nx: 0.25, ny: 0.5}, {id: 'b', nx: 1, ny: 1}]);",
            "eq(Object.keys(p).sort(), ['annotations', 'elementId', 'originalBounds', 'targetBounds', 'transformDelta']);",
            "check(p.elementId === 'el' && p.annotations.length === 2, 'compiled patch shape');",
            'eq(p.annotations.map((a) => a.index), [0, 1]);',
            'eq(p.originalBounds, s);',
            'eq(p.transformDelta, {dx: 20, dy: -10, dw: 100, dh: 50, scaleX: 1.5, scaleY: 1.5});',
            "check(p.transformDelta === undefined || !Number.isNaN(p.transformDelta.dx), 'finite delta');",
            "const empty = P('z', {x: 0, y: 0, width: 0, height: 0}, {x: 0, y: 0, width: 0, height: 0}, []);",
            'check(Number.isFinite(empty.transformDelta.scaleX) && Number.isFinite(empty.transformDelta.scaleY), "zero-size scale finite");',
            "process.stdout.write('ok');",
        ))
        proc = subprocess.run([node, '-e', spatial_harness], capture_output=True, text=True, timeout=20)
        spatial_behavior_ok = proc.returncode == 0 and proc.stdout.strip() == 'ok'
        details['spatialBehaviorCheck'] = (proc.stderr or proc.stdout).strip()[-500:]
    checks['spatial_behavior'] = spatial_behavior_ok

    table_pure_open = js.find('// <l1-table-edit-pure>')
    table_pure_close = js.find('// </l1-table-edit-pure>')
    table_pure = js[table_pure_open:table_pure_close] if 0 <= table_pure_open < table_pure_close else ''
    checks['table_edit_pure_block_present'] = all(token in table_pure for token in (
        'function buildTableEditPayload(',
        'function normalizeTableEditValue(',
        'function tableEditId(',
        'function isValidTableOverlayId(',
        'function evaluateTableEditCommit(',
        'function tableEditCommitFingerprint(',
        'function resolveTableEditCancel(',
        'TABLE_EDIT_DEDUPE_WINDOW_MS',
        'cell: { row, col, value }',
        'overlayId,',
        'editId,',
        'previousValue,',
        "source: 'contenteditable'",
    ))

    table_behavior_ok = False
    if node and table_pure:
        table_harness = '\n'.join((
            "const vm = require('node:vm');",
            'const code = ' + json.dumps(table_pure) + ';',
            'const ctx = {};',
            'vm.createContext(ctx);',
            "vm.runInContext(code + ';globalThis.api = { B: buildTableEditPayload, N: normalizeTableEditValue, E: tableEditId, V: isValidTableOverlayId };', ctx);",
            'const {B, N, E, V} = ctx.api;',
            'const check = (cond, msg) => { if (!cond) throw new Error(msg); };',
            "const base = {overlayId: 'pdf-table-1', rev: 3, row: 2, col: 1, rowCount: 4, columnCount: 3, value: '42', previousValue: '41', editSeq: 7};",
            'const p = B(base);',
            "check(p && p.overlayId === 'pdf-table-1' && p.rev === 3 && p.editId && p.editId.length <= 128, 'canonical payload');",
            'check(p.cell.row === 2 && p.cell.col === 1 && p.cell.value === "42", "cell shape");',
            "check(p.previousValue === '41' && p.source === 'contenteditable', 'previous/source');",
            "check(B({...base, value: 'a\\r\\nb\\u0000\\tc'}).cell.value === 'a\\nb\\tc', 'value control normalization');",
            "const xss = '<img src=x onerror=alert(1)>';",
            "check(B({...base, value: xss}).cell.value === xss, 'XSS text stays plain text for textContent');",
            "check(B({...base, editSeq: 8}).editId !== p.editId, 'editId changes per attempt');",
            "check(E('x'.repeat(127), 3, 2, 1, 7).length === 128, 'editId bounded at 128');",
            "check(V('pdf-table-1') && !V('') && !V('bad\\nid') && !V('x'.repeat(129)), 'overlayId bounds/control');",
            "check(B({...base, row: 4}) === null && B({...base, col: 3}) === null, 'row/col out of bounds');",
            "check(B({...base, row: -1}) === null && B({...base, row: 1.5}) === null && B({...base, col: '1'}) === null, 'row/col integer');",
            "check(B({...base, rowCount: 0}) === null && B({...base, columnCount: 0}) === null, 'empty table bounds');",
            "check(B({...base, value: 'x'.repeat(4097)}) === null, 'value ceiling 4096');",
            "check(B({...base, value: 42}) === null && B({...base, rev: -1}) === null && B({...base, rev: 1.5}) === null, 'value/rev types');",
            "check(B({...base, overlayId: 'x'.repeat(129)}) === null, 'overlayId ceiling 128');",
            "check(N('a\\r\\nb') === 'a\\nb' && N('\\u0000A\\tB\\u000C') === 'A\\tB', 'normalization helper');",
            "process.stdout.write('ok');",
        ))
        proc = subprocess.run([node, '-e', table_harness], capture_output=True, text=True, timeout=20)
        table_behavior_ok = proc.returncode == 0 and proc.stdout.strip() == 'ok'
        details['tableEditBehaviorCheck'] = (proc.stderr or proc.stdout).strip()[-500:]
    checks['table_edit_behavior'] = table_behavior_ok

    failed = fail_list(checks)
    output = {
        'pass': not failed,
        'failed': failed,
        'checks': checks,
        'details': details,
    }
    print(json.dumps(output, indent=2, ensure_ascii=False))
    return 0 if not failed else 1


if __name__ == '__main__':
    sys.exit(main())
