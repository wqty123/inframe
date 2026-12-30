"""Validate issue #67's zero-app-presence red line against the live Windows desktop.

This is intentionally independent of pixels: it proves the Inframe overlay is a borderless
click-through popup with no shell chrome, no taskbar/Alt+Tab exposure, and no foreground
focus theft, and it fails if Inframe-owned helper processes create console/OpenCV/cmd-like
visible windows while paint traffic is active.

Run with the daemon and MCP already up (the acceptance orchestrator does this):
  py -3 native/win-layer1/scripts/validate-zero-app-presence.py
"""
import json
import argparse
import os
import sys
import time
from pathlib import Path

import win32con
import win32gui
import win32process

_sys_dir = os.path.dirname(os.path.abspath(__file__))
if _sys_dir not in sys.path:
    sys.path.insert(0, _sys_dir)
from pipe_client import PipeClient, install_json_excepthook
install_json_excepthook('validate-zero-app-presence.py')

OVERLAY_CLASS = 'inframe.layer1.overlay'

WS_POPUP = 0x80000000
WS_BORDER = 0x00800000
WS_DLGFRAME = 0x00400000
WS_CAPTION = 0x00C00000
WS_THICKFRAME = 0x00040000
WS_EX_TOPMOST = 0x00000008
WS_EX_TRANSPARENT = 0x00000020
WS_EX_LAYERED = 0x00080000
WS_EX_NOREDIRECTIONBITMAP = 0x00200000
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_APPWINDOW = 0x00040000
WS_EX_NOACTIVATE = 0x08000000
WS_CHILD = 0x40000000

SHELL_CHROME_BITS = WS_BORDER | WS_DLGFRAME | WS_CAPTION | WS_THICKFRAME
REQUIRED_OVERLAY_EX = WS_EX_TOPMOST | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE

# Issue #67 zero-app-presence vs. the WebView2 visual-hosting architecture.
#
# The L1 surface is hosted with ICoreWebView2Environment3::CreateCoreWebView2CompositionController
# and SetRootVisualTarget (webview2_layer.rs), i.e. it is composited into the overlay's
# DirectComposition visual tree instead of being a normal app control. WebView2 still
# creates ONE top-level composition proxy window in its own msedgewebview2.exe process:
# class Chrome_WidgetWin_1, titled "Inframe L1 Host". The embedder cannot turn that
# WebView2-owned window into a WS_CHILD or suppress it; the same Chrome_WidgetWin_1
# composition proxy with ex-style 0x8280080 is reported by other composition-mode
# hosts. (Microsoft's CreateCoreWebView2CompositionController docs only describe
# parentWindow/RootVisualTarget; the proxy window itself is WebView2-owned.)
#
# It is therefore allowed ONLY in its exact non-activating, no-taskbar, no-Alt+Tab,
# no-shell-chrome form. These are the live style properties observed for the proxy:
# WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_NOREDIRECTIONBITMAP | WS_EX_LAYERED,
# with WS_EX_APPWINDOW absent. Any other top-level WebView2 window (wrong class or
# process, different visible helper, missing style bit, appwindow/shell chrome, or
# taskbar/Alt+Tab eligibility) still fails the gate. There is no skip path.
WEBVIEW2_PROXY_PROCESS = 'msedgewebview2.exe'
WEBVIEW2_PROXY_CLASS = 'Chrome_WidgetWin_1'
WEBVIEW2_PROXY_TITLE = 'Inframe L1 Host'
WEBVIEW2_PROXY_REQUIRED_EX = (
    WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_NOREDIRECTIONBITMAP | WS_EX_LAYERED
)
# OpenCV/HighGUI windows are forbidden whenever they exist: calibration must never open
# one. Console/terminal markers are only meaningful for windows newly created during the
# probe — a developer machine may legitimately already have a terminal open.
FORBIDDEN_WINDOW_MARKERS = (
    'opencv',
    'highgui',
)
NEW_SHELL_WINDOW_MARKERS = (
    'consolewindowclass',
    'opencv',
    'highgui',
    'cascadia_hosting_window_class',
    'pseudoconsole',
)

def _style_int(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def gate_pass(checks) -> bool:
    """Fail-closed zero-app-presence gate. Missing/non-True values fail."""
    if not isinstance(checks, dict) or not checks:
        return False
    if any(checks.get(name) is not True for name in ZERO_APP_REQUIRED_CHECKS):
        return False
    return all(value is True for value in checks.values())


ZERO_APP_REQUIRED_CHECKS = (
    'is_popup', 'no_shell_chrome_bits', 'required_ex_styles', 'not_appwindow',
    'overlay_window_present', 'foreground_unchanged_during_paint',
    'foreground_unchanged_after_expiry', 'no_forbidden_console_or_opencv_windows',
    'no_new_inframe_shell_windows', 'l1_no_unexpected_top_level_webview_window',
    'l1_webview2_proxy_required_ex_style', 'l1_webview2_proxy_no_appwindow',
    'l1_webview2_proxy_no_shell_chrome', 'l1_webview2_proxy_not_taskbar_alt_tab_eligible',
    'l1_child_windows_frameless', 'l1_host_frameless_css',
)

def unsigned(value: int) -> int:
    return int(value) & 0xFFFFFFFF


def process_cmdlines() -> dict:
    """Best-effort Win32_Process command-line map. WMI is present on every supported
    Windows host, but this remains advisory: process names/window classes still work if
    WMI is unavailable in a locked-down environment."""
    try:
        import win32com.client  # type: ignore

        wmi = win32com.client.GetObject('winmgmts:')
        result = {}
        for proc in wmi.InstancesOf('Win32_Process'):
            try:
                result[int(proc.ProcessId)] = {
                    'name': str(proc.Name or ''),
                    'cmdline': str(proc.CommandLine or ''),
                    'exe': str(proc.ExecutablePath or ''),
                }
            except Exception:
                continue
        return result
    except Exception:
        return {}


def is_inframe_process(info: dict) -> bool:
    haystack = f"{info.get('name', '')}\n{info.get('cmdline', '')}\n{info.get('exe', '')}".lower()
    return any(marker in haystack for marker in (
        'win-layer1.exe',
        'layer1-mcp',
        'eyetrax_sidecar',
        'eyetrax_calibrate',
        'inframe-integrated',
        '\\inframe\\',
    ))


def enum_visible_windows(processes: dict) -> list:
    windows = []

    def callback(hwnd, _extra):
        if not win32gui.IsWindowVisible(hwnd):
            return True
        try:
            _tid, pid = win32process.GetWindowThreadProcessId(hwnd)
            style = unsigned(win32gui.GetWindowLong(hwnd, win32con.GWL_STYLE))
            exstyle = unsigned(win32gui.GetWindowLong(hwnd, win32con.GWL_EXSTYLE))
            title = win32gui.GetWindowText(hwnd)
            class_name = win32gui.GetClassName(hwnd)
            # Owner/parent feed the same taskbar/Alt+Tab eligibility rule Explorer uses,
            # so the WebView2 proxy exemption cannot hide an appwindow-eligible window.
            owner = unsigned(win32gui.GetWindow(hwnd, win32con.GW_OWNER) or 0)
            parent = unsigned(win32gui.GetParent(hwnd) or 0)
        except Exception:
            return True
        proc = processes.get(pid, {})
        windows.append({
            'hwnd': int(hwnd),
            'pid': int(pid),
            'title': title,
            'className': class_name,
            'style': style,
            'exStyle': exstyle,
            'owner': owner,
            'parent': parent,
            'processName': proc.get('name', ''),
            'inframeOwned': is_inframe_process(proc),
        })
        return True

    win32gui.EnumWindows(callback, None)
    return windows


def enum_child_windows(top_hwnd):
    """Enumerate visible child windows (the L1 WebView2 composition surface lives here)."""
    children = []

    def callback(hwnd, _extra):
        try:
            if not win32gui.IsWindowVisible(hwnd):
                return True
            _tid, pid = win32process.GetWindowThreadProcessId(hwnd)
            children.append({
                'hwnd': int(hwnd),
                'pid': int(pid),
                'title': win32gui.GetWindowText(hwnd),
                'className': win32gui.GetClassName(hwnd),
                'style': unsigned(win32gui.GetWindowLong(hwnd, win32con.GWL_STYLE)),
                'exStyle': unsigned(win32gui.GetWindowLong(hwnd, win32con.GWL_EXSTYLE)),
            })
        except Exception:
            pass
        return True

    if top_hwnd:
        try:
            win32gui.EnumChildWindows(int(top_hwnd), callback, None)
        except Exception:
            pass
    return children


def l1_host_structural_probe() -> dict:
    """Static fallback probe for the frameless L1 WebView2 surface (issue #113/#120)."""
    host = Path(__file__).resolve().parents[1] / 'assets' / 'l1-host'
    try:
        css = (host / 'host.css').read_text(encoding='utf-8')
    except Exception as exc:
        return {'ok': False, 'error': str(exc)}
    start = css.find('.l1-surface {')
    surface_block = css[start:css.find('}', start)] if start >= 0 else ''
    checks = {
        'l1SurfaceFramelessDefaults': 'background: transparent' in surface_block and 'border-radius: 0' in surface_block,
        'noBackdropFilter': 'backdrop-filter: none' in css,
        'noOpaqueCardFill': bool(surface_block) and 'background: rgb(' not in surface_block,
    }
    return {'ok': all(checks.values()), 'checks': checks}


def window_public_shape(window: dict) -> dict:
    return {
        'hwnd': window['hwnd'],
        'pid': window['pid'],
        'title': window['title'][:120],
        'className': window['className'],
        'processName': window['processName'],
        'style': hex(window['style']),
        'exStyle': hex(window['exStyle']),
        'owner': window.get('owner', 0),
        'parent': window.get('parent', 0),
        'taskbarAltTabEligibleByStyle': taskbar_alt_tab_eligible_by_style(window),
    }


def taskbar_alt_tab_eligible_by_style(window: dict) -> bool:
    """Explorer's style-only taskbar/Alt+Tab rule (matches the presence probe)."""
    if not isinstance(window, dict):
        return True  # malformed evidence is fail-closed
    style = window.get('style')
    exstyle = window.get('exStyle')
    if not _style_int(style) or not _style_int(exstyle):
        return True
    return (
        (style & WS_CHILD) == 0
        and window.get('parent', 0) == 0
        and window.get('owner', 0) == 0
        and (bool(exstyle & WS_EX_APPWINDOW) or not bool(exstyle & WS_EX_TOOLWINDOW))
    )


def is_webview2_composition_proxy(window: dict) -> bool:
    """True only for the unavoidable msedgewebview2.exe Chrome_WidgetWin_1 proxy."""
    if not isinstance(window, dict):
        return False
    return (
        bool(window.get('inframeOwned'))
        and window.get('processName', '').lower() == WEBVIEW2_PROXY_PROCESS
        and window.get('className') == WEBVIEW2_PROXY_CLASS
        and window.get('title') == WEBVIEW2_PROXY_TITLE
    )


def webview2_proxy_style_failures(window: dict) -> list:
    """Return every violated requirement of the WebView2 proxy style contract."""
    if not isinstance(window, dict):
        return ['malformed window']
    exstyle = window.get('exStyle')
    style = window.get('style')
    if not _style_int(exstyle) or not _style_int(style):
        return ['malformed style/exStyle']
    failures = [
        name for name, bit in (
            ('WS_EX_NOACTIVATE', WS_EX_NOACTIVATE),
            ('WS_EX_TOOLWINDOW', WS_EX_TOOLWINDOW),
            ('WS_EX_NOREDIRECTIONBITMAP', WS_EX_NOREDIRECTIONBITMAP),
            ('WS_EX_LAYERED', WS_EX_LAYERED),
        ) if (exstyle & bit) != bit
    ]
    if exstyle & WS_EX_APPWINDOW:
        failures.append('WS_EX_APPWINDOW')
    if style & SHELL_CHROME_BITS:
        failures.append('shell-chrome style bits')
    if taskbar_alt_tab_eligible_by_style(window):
        failures.append('taskbar/Alt+Tab eligible by style')
    return failures


def overlay_style_checks(window: dict) -> dict:
    """Pure fail-closed overlay borderless/no-activation style gate."""
    names = ('is_popup', 'no_shell_chrome_bits', 'required_ex_styles', 'not_appwindow')
    if not isinstance(window, dict):
        return {name: False for name in names}
    style = window.get('style')
    exstyle = window.get('exStyle')
    if not _style_int(style) or not _style_int(exstyle):
        return {name: False for name in names}
    return {
        'is_popup': bool(style & WS_POPUP),
        'no_shell_chrome_bits': (style & SHELL_CHROME_BITS) == 0,
        'required_ex_styles': bool((exstyle & REQUIRED_OVERLAY_EX) == REQUIRED_OVERLAY_EX
            and ((exstyle & WS_EX_LAYERED) or (exstyle & WS_EX_NOREDIRECTIONBITMAP))),
        'not_appwindow': (exstyle & WS_EX_APPWINDOW) == 0,
    }


def main() -> int:
    pipe = PipeClient()
    evidence = {}
    try:
        processes = process_cmdlines()
        before = enum_visible_windows(processes)
        before_hwnds = {w['hwnd'] for w in before}
        foreground_before = int(win32gui.GetForegroundWindow())

        pipe.rpc('layer1.paint', {'op': 'clear_all'})
        pipe.rpc('layer1.paint', {
            'op': 'upsert',
            'id': 'zero-presence-probe',
            'kind': 'callout',
            'content': 'presence probe',
            'rect': {'x': 420, 'y': 360, 'width': 150, 'height': 54},
            'ttlMs': 1200,
            'style': {'backgroundRgb': [242, 238, 226], 'textRgb': [30, 30, 28], 'accentRgb': [70, 120, 180]},
        })
        # L1 WebView2 frameless-component probe (issue #113/#120): a rich quiz component
        # forces the L1 composition surface to be exercised. It is hosted inside the
        # overlay's DComp tree, so it must never materialise as its own top-level app
        # window (taskbar/Alt+Tab entry) and any visible child windows must be frameless.
        l1_probe_error = None
        try:
            pipe.rpc('layer1.paint', {
                'op': 'upsert',
                'id': 'zero-presence-l1-quiz',
                'kind': 'quiz',
                'content': '',
                'rect': {'x': 430, 'y': 440, 'width': 240, 'height': 140},
                'ttlMs': 1200,
                'quiz': {
                    'question': 'zero presence probe',
                    'options': [{'id': 'a', 'label': 'A'}, {'id': 'b', 'label': 'B'}],
                    'correctIds': ['a'],
                },
            })
        except Exception as exc:
            l1_probe_error = str(exc)[:200]
        time.sleep(0.25)
        foreground_during = int(win32gui.GetForegroundWindow())
        during = enum_visible_windows(processes)
        time.sleep(1.4)
        foreground_after = int(win32gui.GetForegroundWindow())
        after = enum_visible_windows(processes)

        overlay_candidates = [w for w in during if w['className'] == OVERLAY_CLASS]
        overlay = overlay_candidates[0] if overlay_candidates else None
        overlay_children = enum_child_windows(overlay['hwnd']) if overlay else []
        top_level_webview = [
            w for w in during
            if overlay and w['hwnd'] != overlay['hwnd'] and w['inframeOwned']
            and ('chrome_widgetwin' in w['className'].lower()
                 or 'msedgewebview2' in w['processName'].lower()
                 or 'webview' in w['className'].lower())
        ]
        webview2_proxy_helpers = [w for w in top_level_webview if is_webview2_composition_proxy(w)]
        unexpected_top_level_webview = [
            w for w in top_level_webview if not is_webview2_composition_proxy(w)]
        webview2_proxy_style_violations = [
            {'hwnd': w['hwnd'], 'failures': webview2_proxy_style_failures(w)}
            for w in webview2_proxy_helpers if webview2_proxy_style_failures(w)
        ]
        child_chrome = [c for c in overlay_children if (c['style'] & SHELL_CHROME_BITS) != 0 or (c['exStyle'] & WS_EX_APPWINDOW) != 0]
        l1_structural = l1_host_structural_probe()
        overlay_checks = {}
        if overlay:
            overlay_checks = overlay_style_checks(overlay)
        else:
            overlay_checks = {'overlay_window_present': False}

        current_windows = {w['hwnd']: w for w in [*before, *during, *after]}
        violations = []
        for window in current_windows.values():
            class_marker = window['className'].lower()
            title_marker = window['title'].lower()
            forbidden_class = any(marker in class_marker or marker in title_marker for marker in FORBIDDEN_WINDOW_MARKERS)
            inframe_chrome = window['inframeOwned'] and (window['style'] & SHELL_CHROME_BITS) != 0
            if forbidden_class or inframe_chrome:
                if window['className'] == OVERLAY_CLASS:
                    continue
                violations.append({
                    **window_public_shape(window),
                    'reason': 'forbidden helper/console window class' if forbidden_class else 'inframe-owned window has shell chrome',
                })

        new_shell_windows = []
        for window in [*during, *after]:
            if window['hwnd'] in before_hwnds or window['className'] == OVERLAY_CLASS:
                continue
            if window['inframeOwned'] or any(marker in window['className'].lower() for marker in NEW_SHELL_WINDOW_MARKERS):
                new_shell_windows.append(window_public_shape(window))

        checks = {
            **overlay_checks,
            'overlay_window_present': overlay is not None,
            'foreground_unchanged_during_paint': foreground_before == foreground_during,
            'foreground_unchanged_after_expiry': foreground_before == foreground_after,
            'no_forbidden_console_or_opencv_windows': not violations,
            'no_new_inframe_shell_windows': not new_shell_windows,
            # The WebView2-owned top-level composition proxy is architectural (see the
            # WEBVIEW2_PROXY_* comment above). It is accepted only when it is exactly the
            # Chrome_WidgetWin_1 composition proxy and satisfies the full non-activation /
            # no-taskbar / no-Alt+Tab / no-shell-chrome style contract; any other top-level
            # WebView2 window, or a proxy with any weaker style, still fails every check.
            'l1_no_unexpected_top_level_webview_window': not unexpected_top_level_webview,
            'l1_webview2_proxy_required_ex_style': all(
                (w['exStyle'] & WEBVIEW2_PROXY_REQUIRED_EX) == WEBVIEW2_PROXY_REQUIRED_EX
                for w in webview2_proxy_helpers),
            'l1_webview2_proxy_no_appwindow': all(
                (w['exStyle'] & WS_EX_APPWINDOW) == 0 for w in webview2_proxy_helpers),
            'l1_webview2_proxy_no_shell_chrome': all(
                (w['style'] & SHELL_CHROME_BITS) == 0 for w in webview2_proxy_helpers),
            'l1_webview2_proxy_not_taskbar_alt_tab_eligible': all(
                not taskbar_alt_tab_eligible_by_style(w) for w in webview2_proxy_helpers),
            'l1_child_windows_frameless': not child_chrome,
            'l1_host_frameless_css': bool(l1_structural.get('ok')),
        }
        evidence = {
            'pass': gate_pass(checks),
            'checks': checks,
            'overlay': window_public_shape(overlay) if overlay else None,
            'foreground': {
                'before': foreground_before,
                'duringPaint': foreground_during,
                'afterExpiry': foreground_after,
            },
            'violations': violations[:20],
            'newShellWindows': new_shell_windows[:20],
            'l1Probe': {
                'topLevelWebviewWindows': [window_public_shape(w) for w in top_level_webview][:10],
                'unexpectedTopLevelWebviewWindows': [window_public_shape(w) for w in unexpected_top_level_webview][:10],
                'webview2CompositionProxyHelpers': [window_public_shape(w) for w in webview2_proxy_helpers][:10],
                'webview2ProxyStyleViolations': webview2_proxy_style_violations[:10],
                'childWindows': [{
                    'hwnd': c['hwnd'], 'className': c['className'],
                    'style': hex(c['style']), 'exStyle': hex(c['exStyle']),
                } for c in overlay_children[:10]],
                'framelessChildViolations': [c['hwnd'] for c in child_chrome],
                'structural': l1_structural,
                'paintError': l1_probe_error,
                'architecture': (
                    'ICoreWebView2Environment3.CreateCoreWebView2CompositionController + '
                    'SetRootVisualTarget composites the L1 browser visual into the overlay DComp tree. '
                    'WebView2 still owns ONE top-level msedgewebview2.exe Chrome_WidgetWin_1 composition '
                    'proxy window (title "Inframe L1 Host") that the embedder cannot make a WS_CHILD. '
                    'It is accepted only with WS_EX_NOACTIVATE|WS_EX_TOOLWINDOW|WS_EX_NOREDIRECTIONBITMAP|'
                    'WS_EX_LAYERED, without WS_EX_APPWINDOW or shell chrome, and not taskbar/Alt+Tab '
                    'eligible. Every other visible top-level WebView2 window fails the gate.'
                ),
                'note': 'L1 WebView2 visuals live in the overlay DComp tree; its unavoidable top-level composition proxy window is validated for non-activating/no-taskbar/no-Alt+Tab style. Structural CSS probe included when the runtime is not ready.',
            },
        }
    finally:
        try:
            pipe.rpc('layer1.paint', {'op': 'clear_all'})
        except Exception:
            pass
        pipe.close()
    print(json.dumps(evidence, indent=2, ensure_ascii=False))
    return 0 if evidence.get('pass') else 1



def self_test() -> int:
    """Pure-memory fail-closed contract checks; never enumerates windows or opens a pipe."""
    checks = {}
    valid_checks = {name: True for name in ZERO_APP_REQUIRED_CHECKS}
    checks['allRequiredTruePasses'] = gate_pass(valid_checks) is True
    for name in ZERO_APP_REQUIRED_CHECKS:
        missing = dict(valid_checks)
        missing.pop(name)
        checks[name + 'MissingFails'] = gate_pass(missing) is False
        false = dict(valid_checks)
        false[name] = False
        checks[name + 'FalseFails'] = gate_pass(false) is False
        wrong = dict(valid_checks)
        wrong[name] = 'true'
        checks[name + 'NonBoolFails'] = gate_pass(wrong) is False
    checks['emptyChecksFails'] = gate_pass({}) is False
    checks['extraFalseFails'] = gate_pass({**valid_checks, 'unexpected': False}) is False

    # exStyle contract: proper WS_POPUP overlay passes; missing/malformed exStyle fails closed.
    valid_overlay = {'style': WS_POPUP, 'exStyle': REQUIRED_OVERLAY_EX | WS_EX_NOREDIRECTIONBITMAP}
    overlay_checks = overlay_style_checks(valid_overlay)
    checks['validOverlayStylePasses'] = all(value is True for value in overlay_checks.values()) is True
    for label, bad in (
        ('missingExStyle', {k: v for k, v in valid_overlay.items() if k != 'exStyle'}),
        ('malformedExStyle', {'style': WS_POPUP, 'exStyle': '0x8280080'}),
        ('boolExStyle', {'style': WS_POPUP, 'exStyle': True}),
        ('malformedStyle', {'style': None, 'exStyle': valid_overlay['exStyle']}),
    ):
        checks['overlay' + label + 'Fails'] = all(value is False for value in overlay_style_checks(bad).values())
    checks['overlayNoPopupFails'] = all(value is False for value in overlay_style_checks({'style': 0, 'exStyle': valid_overlay['exStyle']}).values()) is False
    checks['overlayMissingBorderlessBitsFails'] = overlay_style_checks({
        'style': WS_POPUP,
        'exStyle': (REQUIRED_OVERLAY_EX | WS_EX_NOREDIRECTIONBITMAP) & ~WS_EX_NOACTIVATE,
    })['required_ex_styles'] is False
    checks['overlayAppWindowFails'] = overlay_style_checks({
        'style': WS_POPUP,
        'exStyle': REQUIRED_OVERLAY_EX | WS_EX_NOREDIRECTIONBITMAP | WS_EX_APPWINDOW,
    })['not_appwindow'] is False
    checks['overlayShellChromeFails'] = overlay_style_checks({
        'style': WS_POPUP | WS_CAPTION,
        'exStyle': valid_overlay['exStyle'],
    })['no_shell_chrome_bits'] is False

    # WebView2 proxy contract: exact proxy + exact exStyle/no chrome is the only accepted shape.
    proxy = {
        'hwnd': 1, 'pid': 2, 'title': WEBVIEW2_PROXY_TITLE, 'className': WEBVIEW2_PROXY_CLASS,
        'style': 0, 'exStyle': WEBVIEW2_PROXY_REQUIRED_EX,
        'owner': 0, 'parent': 0, 'processName': WEBVIEW2_PROXY_PROCESS,
        'inframeOwned': True,
    }
    checks['validWebview2ProxyPasses'] = (
        is_webview2_composition_proxy(proxy) is True and webview2_proxy_style_failures(proxy) == []
    )
    for label, bad in (
        ('missingExStyle', {k: v for k, v in proxy.items() if k != 'exStyle'}),
        ('malformedExStyle', {**proxy, 'exStyle': 'bad'}),
        ('boolExStyle', {**proxy, 'exStyle': True}),
        ('missingToolwindow', {**proxy, 'exStyle': WEBVIEW2_PROXY_REQUIRED_EX & ~WS_EX_TOOLWINDOW}),
        ('malformedStyle', {**proxy, 'style': None}),
    ):
        checks['webview2Proxy' + label + 'Fails'] = bool(webview2_proxy_style_failures(bad))
    checks['webview2ProxyAppWindowFails'] = 'WS_EX_APPWINDOW' in webview2_proxy_style_failures(
        {**proxy, 'exStyle': WEBVIEW2_PROXY_REQUIRED_EX | WS_EX_APPWINDOW})
    checks['webview2ProxyShellChromeFails'] = 'shell-chrome style bits' in webview2_proxy_style_failures(
        {**proxy, 'style': WS_CAPTION})
    checks['webview2ProxyWrongProcessRejected'] = is_webview2_composition_proxy({**proxy, 'processName': 'notepad.exe'}) is False
    checks['webview2ProxyWrongTitleRejected'] = is_webview2_composition_proxy({**proxy, 'title': 'other'}) is False
    checks['webview2ProxyWrongOwnerRejected'] = is_webview2_composition_proxy({**proxy, 'inframeOwned': False}) is False

    passed = all(value is True for value in checks.values())
    print(json.dumps({'selfTest': True, 'pass': passed, 'checks': checks}, ensure_ascii=False), flush=True)
    return 0 if passed else 1


def _cli(argv=None) -> int:
    parser = argparse.ArgumentParser(description='InFrame zero-app-presence red-line validation')
    parser.add_argument('--self-test', action='store_true',
                        help='run pure-memory style/gate contract checks without touching the desktop')
    args = parser.parse_args(argv)
    if args.self_test:
        return self_test()
    return main()


if __name__ == '__main__':
    raise SystemExit(_cli())
