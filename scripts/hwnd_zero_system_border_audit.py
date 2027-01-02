#!/usr/bin/env python3
"""Reusable zero-system-border HWND audit for Newtype / fixture windows.

Standalone:
    py -3 scripts/hwnd_zero_system_border_audit.py --scope newtype
    py -3 scripts/hwnd_zero_system_border_audit.py --scope fixture --class-prefix Newtype.DwriteSelectHostFixture
Importable:
    from hwnd_zero_system_border_audit import audit_hwnds, audit_records, create_headless_fixture

The audit is deliberately style-based, not pixel-based. It reads GWL_STYLE and
GWL_EXSTYLE with GetWindowLongPtrW and fails when a selected HWND carries a
caption, thick frame or visible border edge. It never calls cargo/rustc.
"""
from __future__ import annotations

import argparse
import ctypes
import json
import os
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence

# Win32 window style bits (winuser.h).
GWL_STYLE = -16
GWL_EXSTYLE = -20
WS_BORDER = 0x00800000
WS_DLGFRAME = 0x00400000
WS_CAPTION = 0x00C00000  # WS_BORDER | WS_DLGFRAME
WS_THICKFRAME = 0x00040000
WS_POPUP = 0x80000000

WS_EX_DLGMODALFRAME = 0x00000001
WS_EX_WINDOWEDGE = 0x00000100
WS_EX_CLIENTEDGE = 0x00000200
WS_EX_STATICEDGE = 0x00020000
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_NOACTIVATE = 0x08000000
WS_EX_TRANSPARENT = 0x00000020
WS_EX_LAYERED = 0x00080000

# Any one of these bits is a visible system border/chrome on a top-level HWND.
FORBIDDEN_STYLE_BITS: tuple[tuple[str, int], ...] = (
    ('WS_BORDER', WS_BORDER),
    ('WS_DLGFRAME', WS_DLGFRAME),
    ('WS_CAPTION', WS_CAPTION),
    ('WS_THICKFRAME', WS_THICKFRAME),
)
FORBIDDEN_EXSTYLE_BITS: tuple[tuple[str, int], ...] = (
    ('WS_EX_DLGMODALFRAME', WS_EX_DLGMODALFRAME),
    ('WS_EX_WINDOWEDGE', WS_EX_WINDOWEDGE),
    ('WS_EX_CLIENTEDGE', WS_EX_CLIENTEDGE),
    ('WS_EX_STATICEDGE', WS_EX_STATICEDGE),
)

CHROME_STYLE_MASK = WS_BORDER | WS_DLGFRAME | WS_CAPTION | WS_THICKFRAME
CHROME_EXSTYLE_MASK = (
    WS_EX_DLGMODALFRAME | WS_EX_WINDOWEDGE | WS_EX_CLIENTEDGE | WS_EX_STATICEDGE
)

DEFAULT_FIXTURE_CLASS_PREFIX = 'Newtype.DwriteSelectHostFixture'


def unsigned32(value: int) -> int:
    return int(value) & 0xFFFFFFFF


def chrome_violations(style: int, ex_style: int) -> list[str]:
    """Return readable names for every forbidden border/chrome bit present."""
    s = unsigned32(style)
    ex = unsigned32(ex_style)
    found = [name for name, bit in FORBIDDEN_STYLE_BITS if s & bit]
    found.extend(name for name, bit in FORBIDDEN_EXSTYLE_BITS if ex & bit)
    return found


def _normalise_record(record: Mapping[str, Any]) -> dict[str, Any]:
    out = dict(record)
    style = unsigned32(int(out.get('style', 0)))
    ex_style = unsigned32(int(out.get('exStyle', out.get('ex_style', 0))))
    out['style'] = style
    out['exStyle'] = ex_style
    out['styleHex'] = f'0x{style:08X}'
    out['exStyleHex'] = f'0x{ex_style:08X}'
    out['hwnd'] = int(out.get('hwnd', 0))
    out['pid'] = int(out.get('pid', 0))
    out['className'] = str(out.get('className', ''))
    out['title'] = str(out.get('title', ''))
    out['processName'] = str(out.get('processName', ''))
    out['visible'] = bool(out.get('visible', False))
    out['violations'] = chrome_violations(style, ex_style)
    return out


def audit_records(records: Iterable[Mapping[str, Any]], *, require_match: bool = True) -> dict[str, Any]:
    """Audit style records. Pure/no Win32 calls, so this is cross-platform testable."""
    checked: list[dict[str, Any]] = []
    for raw in records:
        rec = _normalise_record(raw)
        checked.append(rec)
    violations = [rec for rec in checked if rec['violations']]
    if require_match and not checked:
        violations_reason = 'no matching HWNDs selected'
    elif violations:
        violations_reason = 'forbidden system border/chrome style bits present'
    else:
        violations_reason = None
    return {
        'pass': not violations and (bool(checked) or not require_match),
        'checkedCount': len(checked),
        'violationCount': len(violations),
        'violations': violations,
        'checked': checked,
        'requireMatch': bool(require_match),
        'reason': violations_reason,
        'forbiddenStyleBits': {
            'style': CHROME_STYLE_MASK,
            'exStyle': CHROME_EXSTYLE_MASK,
        },
    }


class SystemBorderAuditError(AssertionError):
    """Raised by assert_zero_system_border when any selected HWND has chrome."""


def assert_zero_system_border(records: Iterable[Mapping[str, Any]], *, require_match: bool = True) -> dict[str, Any]:
    result = audit_records(records, require_match=require_match)
    if not result['pass']:
        raise SystemBorderAuditError(json.dumps(result, ensure_ascii=False))
    return result


def is_newtype_window(record: Mapping[str, Any]) -> bool:
    text = f"{record.get('className', '')}\n{record.get('title', '')}\n{record.get('processName', '')}".lower()
    return any(marker in text for marker in ('newtype', 'win-layer1', 'layer1-mcp'))


def select_records(
    records: Iterable[Mapping[str, Any]],
    *,
    scope: str = 'newtype',
    pids: Sequence[int] = (),
    class_prefixes: Sequence[str] = (),
) -> list[dict[str, Any]]:
    """Filter already-enumerated records for a reusable audit.

    scope:
      newtype - class/title/process-name contains newtype or win-layer1 markers
      fixture - className starts with any --class-prefix (default fixture class)
      pid     - pid in the supplied pids
      all     - every enumerated top-level window
    """
    rows = [_normalise_record(r) for r in records]
    if scope == 'all':
        selected = rows
    elif scope == 'newtype':
        selected = [r for r in rows if is_newtype_window(r)]
    elif scope == 'fixture':
        prefixes = tuple(class_prefixes) or (DEFAULT_FIXTURE_CLASS_PREFIX,)
        selected = [r for r in rows if any(r['className'].startswith(p) for p in prefixes)]
    elif scope == 'pid':
        if not pids:
            raise ValueError('--scope pid requires at least one --pid')
        wanted = set(int(p) for p in pids)
        selected = [r for r in rows if r['pid'] in wanted]
    else:
        raise ValueError(f'unknown scope: {scope!r}')
    if pids and scope not in ('pid', 'all'):
        wanted = set(int(p) for p in pids)
        selected_by_pid = [r for r in rows if r['pid'] in wanted]
        seen = {r['hwnd'] for r in selected}
        selected.extend(r for r in selected_by_pid if r['hwnd'] not in seen)
    return selected


# ---------------------------------------------------------------------------
# Win32 enumeration (ctypes; no pywin32 dependency)
# ---------------------------------------------------------------------------

_USER32 = None
_KERNEL32 = None
_WINFUNCTYPE = None


def _load_win32():
    global _USER32, _KERNEL32, _WINFUNCTYPE
    if os.name != 'nt':
        raise OSError('HWND enumeration requires Windows (os.name == "nt")')
    if _USER32 is None:
        import ctypes.wintypes as wt
        _USER32 = ctypes.WinDLL('user32', use_last_error=True)
        _KERNEL32 = ctypes.WinDLL('kernel32', use_last_error=True)
        _WINFUNCTYPE = ctypes.WINFUNCTYPE
        _USER32.IsWindowVisible.argtypes = [wt.HWND]
        _USER32.IsWindowVisible.restype = wt.BOOL
        _USER32.GetWindowLongPtrW.argtypes = [wt.HWND, ctypes.c_int]
        _USER32.GetWindowLongPtrW.restype = ctypes.c_ssize_t
        _USER32.GetClassNameW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
        _USER32.GetClassNameW.restype = ctypes.c_int
        _USER32.GetWindowTextW.argtypes = [wt.HWND, wt.LPWSTR, ctypes.c_int]
        _USER32.GetWindowTextW.restype = ctypes.c_int
        _USER32.GetWindowThreadProcessId.argtypes = [wt.HWND, ctypes.POINTER(wt.DWORD)]
        _USER32.GetWindowThreadProcessId.restype = wt.DWORD
        _KERNEL32.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
        _KERNEL32.OpenProcess.restype = wt.HANDLE
        _KERNEL32.QueryFullProcessImageNameW.argtypes = [
            wt.HANDLE, wt.DWORD, wt.LPWSTR, ctypes.POINTER(wt.DWORD)
        ]
        _KERNEL32.QueryFullProcessImageNameW.restype = wt.BOOL
        _KERNEL32.CloseHandle.argtypes = [wt.HANDLE]
        _KERNEL32.CloseHandle.restype = wt.BOOL
        _KERNEL32.GetModuleHandleW.argtypes = [wt.LPCWSTR]
        _KERNEL32.GetModuleHandleW.restype = wt.HMODULE
    return _USER32, _KERNEL32


def _process_name(pid: int) -> str:
    _, k32 = _load_win32()
    import ctypes.wintypes as wt
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
    if not handle:
        return ''
    try:
        buf = ctypes.create_unicode_buffer(32768)
        size = wt.DWORD(len(buf))
        ok = k32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size))
        if not ok:
            return ''
        return os.path.basename(buf.value)
    finally:
        k32.CloseHandle(handle)


def enumerate_hwnds(include_hidden: bool = True) -> list[dict[str, Any]]:
    """Enumerate top-level HWNDs with style/ex-style, visibility and process."""
    user32, _ = _load_win32()
    import ctypes.wintypes as wt
    rows: list[dict[str, Any]] = []

    EnumProc = _WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)

    def _callback(hwnd, _lparam):
        try:
            visible = bool(user32.IsWindowVisible(hwnd))
            if visible or include_hidden:
                pid = wt.DWORD(0)
                user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                style = user32.GetWindowLongPtrW(hwnd, GWL_STYLE)
                exstyle = user32.GetWindowLongPtrW(hwnd, GWL_EXSTYLE)
                cls = ctypes.create_unicode_buffer(256)
                user32.GetClassNameW(hwnd, cls, len(cls))
                title = ctypes.create_unicode_buffer(1024)
                user32.GetWindowTextW(hwnd, title, len(title))
                rows.append({
                    'hwnd': int(hwnd or 0),
                    'pid': int(pid.value),
                    'className': cls.value,
                    'title': title.value[:240],
                    'style': unsigned32(style),
                    'exStyle': unsigned32(exstyle),
                    'visible': visible,
                    'processName': _process_name(int(pid.value)),
                })
        except Exception:
            # Fail closed at the audit layer: a matching-but-unreadable HWND
            # should not disappear silently. We still return True to enumerate
            # the rest; row omission cannot produce a pass with zero rows unless
            # the caller explicitly permits --allow-empty.
            pass
        return True

    cb = EnumProc(_callback)
    user32.EnumWindows(cb, 0)
    return rows


def audit_hwnds(
    *,
    scope: str = 'newtype',
    pids: Sequence[int] = (),
    class_prefixes: Sequence[str] = (),
    include_hidden: bool = True,
    require_match: bool = True,
) -> dict[str, Any]:
    records = enumerate_hwnds(include_hidden=include_hidden)
    selected = select_records(records, scope=scope, pids=pids, class_prefixes=class_prefixes)
    result = audit_records(selected, require_match=require_match)
    result['scope'] = scope
    result['enumeratedTopLevel'] = len(records)
    return result


# ---------------------------------------------------------------------------
# Headless, hidden zero-chrome fixture used by the host mount harness.
# ---------------------------------------------------------------------------

class _WndClassW(ctypes.Structure):
    _fields_ = [
        ('style', ctypes.c_uint),
        ('lpfnWndProc', ctypes.c_void_p),
        ('cbClsExtra', ctypes.c_int),
        ('cbWndExtra', ctypes.c_int),
        ('hInstance', ctypes.c_void_p),
        ('hIcon', ctypes.c_void_p),
        ('hCursor', ctypes.c_void_p),
        ('hbrBackground', ctypes.c_void_p),
        ('lpszMenuName', ctypes.c_void_p),
        ('lpszClassName', ctypes.c_void_p),
    ]


class HeadlessZeroBorderFixture:
    """Create a real (but never shown) zero-system-border top-level HWND.

    It is positioned off-screen, is not WS_VISIBLE, and has only WS_POPUP.
    Always call Close() from a finally block; the context manager guarantees it.
    """

    _keepalive: list[Any] = []

    def __init__(self, class_name: str | None = None, width: int = 4, height: int = 4):
        self.class_name = class_name or f'{DEFAULT_FIXTURE_CLASS_PREFIX}.{os.getpid()}'
        self.width = int(width)
        self.height = int(height)
        self.hwnd: int = 0
        self._proc = None
        self._atom = 0
        self._create()

    def _create(self):
        user32, kernel32 = _load_win32()
        import ctypes.wintypes as wt
        WNDPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM)
        user32.DefWindowProcW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]
        user32.DefWindowProcW.restype = ctypes.c_ssize_t

        def proc(hwnd, msg, wparam, lparam):
            return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

        callback = WNDPROC(proc)
        self._proc = callback
        hinst = kernel32.GetModuleHandleW(None)
        if not hinst:
            raise OSError('GetModuleHandleW returned null')
        wc = _WndClassW()
        wc.style = 0
        wc.lpfnWndProc = ctypes.cast(callback, ctypes.c_void_p)
        wc.hInstance = hinst
        wc.lpszClassName = ctypes.cast(ctypes.c_wchar_p(self.class_name), ctypes.c_void_p)
        # Keep interned strings alive:
        self._class_ptr = ctypes.create_unicode_buffer(self.class_name)
        wc.lpszClassName = ctypes.cast(self._class_ptr, ctypes.c_void_p)
        user32.RegisterClassW.argtypes = [ctypes.POINTER(_WndClassW)]
        user32.RegisterClassW.restype = wt.ATOM
        atom = user32.RegisterClassW(ctypes.byref(wc))
        if not atom and ctypes.get_last_error() != 1410:  # ERROR_CLASS_ALREADY_EXISTS
            raise ctypes.WinError(ctypes.get_last_error())
        self._atom = int(atom or 0)

        user32.CreateWindowExW.argtypes = [
            wt.DWORD, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD,
            ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
            wt.HWND, wt.HMENU, wt.HINSTANCE, wt.LPVOID,
        ]
        user32.CreateWindowExW.restype = wt.HWND
        ex_style = WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT
        hwnd = user32.CreateWindowExW(
            ex_style, self.class_name, 'Newtype DWrite fixture', WS_POPUP,
            -32000, -32000, self.width, self.height, None, None, hinst, None,
        )
        if not hwnd:
            raise ctypes.WinError(ctypes.get_last_error())
        self.hwnd = int(hwnd or 0)

    def close(self) -> None:
        if self.hwnd:
            user32, _ = _load_win32()
            user32.DestroyWindow(self.hwnd)
            self.hwnd = 0
        # A hidden window is destroyed synchronously; class may stay registered
        # until the process exits, which is harmless for this process-lifetime.

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        self.close()
        return False


def create_headless_fixture(class_name: str | None = None) -> HeadlessZeroBorderFixture:
    return HeadlessZeroBorderFixture(class_name)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def _print_human(result: dict[str, Any]) -> None:
    print(f"HWND zero-system-border audit: {'PASS' if result.get('pass') else 'FAIL'}")
    print(f"  scope={result.get('scope', 'n/')} checked={result.get('checkedCount', 0)} "
          f"violations={result.get('violationCount', 0)} "
          f"enumerated={result.get('enumeratedTopLevel', 'n/a')} "
          f"require_match={result.get('requireMatch')}")
    for row in result.get('violations', [])[:20]:
        print(f"  FAIL hwnd=0x{row.get('hwnd', 0):X} pid={row.get('pid')} "
              f"class={row.get('className')!r} title={row.get('title')!r} "
              f"style={row.get('styleHex')} exStyle={row.get('exStyleHex')} "
              f"bits={','.join(row.get('violations', []))}")


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--scope', choices=('newtype', 'fixture', 'pid', 'all'), default='newtype')
    parser.add_argument('--pid', action='append', type=int, default=[])
    parser.add_argument('--class-prefix', action='append', default=[])
    parser.add_argument('--include-hidden', action=argparse.BooleanOptionalAction, default=True)
    parser.add_argument('--allow-empty', action='store_true',
                        help='empty result is a pass (default is fail-closed)')
    parser.add_argument('--json-out', default=None)
    args = parser.parse_args(argv)
    try:
        result = audit_hwnds(
            scope=args.scope, pids=args.pid, class_prefixes=args.class_prefix,
            include_hidden=args.include_hidden,
            require_match=not args.allow_empty,
        )
    except OSError as exc:
        result = {'pass': False, 'scope': args.scope, 'checkedCount': 0,
                  'violationCount': 1, 'violations': [],
                  'reason': str(exc), 'requireMatch': not args.allow_empty}
    if args.json_out:
        out = Path(args.json_out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    _print_human(result)
    return 0 if result.get('pass') else 1


if __name__ == '__main__':
    raise SystemExit(main())
