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
    checks['versions_recorded'] = bool(versions.get('katex')) and bool(versions.get('mermaid'))
    details['versions'] = versions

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

    component_tokens = ('quiz_card', 'chart', 'table', 'figure', 'math', 'mermaid', 'html_fragment')
    checks['component_renderers_present'] = all(token in js for token in component_tokens)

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
    )
    checks['protocol_contract_complete'] = all(token in protocol for token in protocol_tokens)
    checks['protocol_documents_paint_shape'] = '"kind": "render"' in protocol and '"component"' in protocol and 'rect' in protocol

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
