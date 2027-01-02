#!/usr/bin/env python3
"""Host-app mount validation harness for the #374 dwrite_selective_adapter.

One command, Windows x64, C++20 toolchain + CMake + pinned MinHook-Detours:
    py -3 scripts/dwrite_select_host_mount_validation.py
or:
    py -3 scripts/dwrite_select_host_mount_validation.py --dry-run --json-out report.json

The real host path is scripts/dwrite_select_host/dwrite_selective_host_harness.cpp:
real DirectWrite factory, real offscreen ID2D1DCRenderTarget (no visible window),
vtable slot 18/28 resolve, MinHook-Detours attach, OnLayoutCreated ->
OnDrawTextLayout -> sink, watchdog teardown. This driver adds preflight,
a hidden zero-border fixture HWND audit, try/finally auto-cleanup, structured
JSON report, and a fail-closed exit code.

It NEVER invokes cargo or rustc. It builds only the standalone C++20 target
using cmake --build (direct, no shell).
"""
from __future__ import annotations

import argparse
import ctypes
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Sequence

SCRIPTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS_DIR.parent
HARNESS_SOURCE_DIR = SCRIPTS_DIR / 'dwrite_select_host'
HARNESS_SOURCE = HARNESS_SOURCE_DIR / 'dwrite_selective_host_harness.cpp'
HARNESS_CMAKE = HARNESS_SOURCE_DIR / 'CMakeLists.txt'
ADAPTER_HEADER = REPO_ROOT / 'native' / 'win-hook-driver' / 'src' / 'dwrite_selective_adapter.hpp'
HOOK_DRIVER_SRC = REPO_ROOT / 'native' / 'win-hook-driver' / 'src'
DEFAULT_BUILD_DIR = REPO_ROOT / 'build' / 'dwrite_select_host_harness'
DEFAULT_MINHOOK_SOURCE = Path('D:/newtype-cache/minhook-detours-v1.0.7')
PINNED_MINHOOK_COMMIT = 'e7d5427ede9e658f1810e742822fab2936e058da'
TARGET_NAME = 'newtype_dwrite_select_host_harness'

if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))
import hwnd_zero_system_border_audit as hwnd_audit  # noqa: E402


def _coerce_value(value: str) -> Any:
    if value == 'true':
        return True
    if value == 'false':
        return False
    if re.fullmatch(r'-?\d+', value):
        try:
            return int(value)
        except ValueError:
            return value
    if re.fullmatch(r'-?(?:\d+\.\d*|\d*\.\d+)', value):
        try:
            return float(value)
        except ValueError:
            return value
    return value


def parse_harness_text(text: str) -> dict[str, Any]:
    """Parse the C++ harness's OBSERVATION/RESULT key=value lines."""
    result: dict[str, Any] = {}
    observation: dict[str, Any] = {}
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith('OBSERVATION '):
            target = observation
        elif line.startswith('RESULT '):
            target = result
        else:
            continue
        try:
            pieces = shlex.split(line)
        except ValueError:
            continue
        for piece in pieces[1:]:
            key, sep, value = piece.partition('=')
            if sep and key:
                target[key] = _coerce_value(value)
    return {'result': result, 'observation': observation}


def validate_mount_result(result: dict[str, Any], observation: dict[str, Any]) -> dict[str, bool]:
    expected_result = {
        'pass': True,
        'observation_count': 1,
        'layouts_recorded': 1,
        'observations_emitted': 1,
        'geometry_emitted': 1,
        'teardown': True,
        'detached': True,
        'backend_clean': True,
        'state': 'Detached',
    }
    checks = {f'result.{k}': result.get(k) == v for k, v in expected_result.items()}
    checks['observation.boundary'] = observation.get('boundary') == 'DrawTextLayout'
    checks['observation.text_ok'] = observation.get('text_ok') is True
    checks['observation.handle_ok'] = observation.get('handle_ok') is True
    checks['observation.locale'] = str(observation.get('locale', '')).lower() == 'en-us'
    checks['observation.geometry'] = observation.get('geometry') is True
    checks['observation.sequence'] = isinstance(observation.get('sequence'), int) and observation['sequence'] >= 1
    return checks


def _check(name: str, ok: bool, detail: str, *, kind: str = 'static') -> dict[str, Any]:
    return {'name': name, 'kind': kind, 'pass': bool(ok), 'detail': detail}


def _which_cmake(explicit: str | None) -> str | None:
    if explicit:
        return str(Path(explicit)) if Path(explicit).is_file() else None
    return shutil.which('cmake') or shutil.which('cmake.exe')


def _git_head(path: Path) -> str:
    try:
        cp = subprocess.run(['git', '-C', str(path), 'rev-parse', 'HEAD'],
                            capture_output=True, text=True, timeout=10)
        return cp.stdout.strip() if cp.returncode == 0 else ''
    except Exception:
        return ''


def _resolve_minhook(arg_value: str | None) -> Path:
    if arg_value:
        return Path(arg_value)
    env = os.environ.get('NEWTYPE_MINHOOK_DETOURS_SOURCE_DIR')
    if env:
        return Path(env)
    return DEFAULT_MINHOOK_SOURCE


def _process_activity() -> list[str]:
    """Advisory only: show Cargo/rustc process names; this script never invokes them."""
    try:
        cp = subprocess.run(['tasklist', '/FO', 'CSV', '/NH'], capture_output=True,
                            text=True, timeout=10)
        names = []
        for line in cp.stdout.splitlines():
            if line.lower().startswith(('"cargo.exe"', '"rustc.exe"')):
                names.append(line.split(',')[0].strip('"'))
        return sorted(set(names))
    except Exception:
        return []


def preflight(args: argparse.Namespace) -> dict[str, Any]:
    """Return structured static and runtime readiness checks; never builds."""
    checks: list[dict[str, Any]] = []
    is_win = os.name == 'nt'
    is_64 = ctypes.sizeof(ctypes.c_void_p) == 8
    checks.append(_check('windows_host', is_win, f'os.name={os.name!r}'))
    checks.append(_check('python_x64', is_64, f'pointer_size={ctypes.sizeof(ctypes.c_void_p)}'))
    checks.append(_check('adapter_header', ADAPTER_HEADER.is_file(), str(ADAPTER_HEADER)))
    checks.append(_check('hook_driver_source_tree', HOOK_DRIVER_SRC.is_dir(), str(HOOK_DRIVER_SRC)))
    checks.append(_check('harness_source', HARNESS_SOURCE.is_file(), str(HARNESS_SOURCE)))
    checks.append(_check('harness_cmake', HARNESS_CMAKE.is_file(), str(HARNESS_CMAKE)))

    cmake_path = _which_cmake(args.cmake)
    cmake_ok = bool(cmake_path)
    checks.append(_check('cmake_available', cmake_ok,
                         cmake_path or 'CMake is not on PATH (use x64 VS 2022 Developer Prompt / --cmake)',
                         kind='runtime'))

    harness_exe = Path(args.harness_exe) if args.harness_exe else None
    if harness_exe is not None:
        checks.append(_check('harness_exe', harness_exe.is_file(), str(harness_exe), kind='runtime'))
        runtime_ready = harness_exe.is_file()
    else:
        minhook = _resolve_minhook(args.minhook_source)
        mh_ok = (minhook / 'src' / 'MinHook.c').is_file()
        checks.append(_check('minhook_detours_source', mh_ok,
                             str(minhook) + ' (pinned v1.0.7 e7d5427e...)', kind='runtime'))
        if mh_ok:
            head = _git_head(minhook)
            if head:
                checks.append(_check('minhook_pinned_commit', head == PINNED_MINHOOK_COMMIT,
                                     f'{head} expected {PINNED_MINHOOK_COMMIT}', kind='runtime'))
        runtime_ready = cmake_ok and mh_ok

    static_pass = all(c['pass'] for c in checks if c['kind'] == 'static')
    runtime_pass = all(c['pass'] for c in checks if c['kind'] == 'runtime')
    return {
        'checks': checks,
        'staticPass': static_pass,
        'runtimeReady': bool(runtime_ready and runtime_pass),
        'blockers': [c['name'] for c in checks if not c['pass']],
        'cargo_rustc_process_names': _process_activity(),
        'note': 'Cargo/rustc activity is advisory only; this script never launches them.',
    }


def _run(cmd: Sequence[str], *, timeout: float, cwd: Path | None = None) -> dict[str, Any]:
    started = time.monotonic()
    try:
        cp = subprocess.run(list(cmd), capture_output=True, text=True,
                            encoding='utf-8', errors='replace', timeout=timeout, cwd=cwd)
        return {'exitCode': cp.returncode, 'timedOut': False,
                'durationMs': round((time.monotonic() - started) * 1000),
                'stdout': cp.stdout, 'stderr': cp.stderr}
    except subprocess.TimeoutExpired as exc:
        return {'exitCode': None, 'timedOut': True,
                'durationMs': round((time.monotonic() - started) * 1000),
                'stdout': (exc.stdout or '') if isinstance(exc.stdout, str) else '',
                'stderr': (exc.stderr or '') if isinstance(exc.stderr, str) else '',
                'error': f'timeout after {timeout}s'}
    except Exception as exc:
        return {'exitCode': None, 'timedOut': False,
                'durationMs': round((time.monotonic() - started) * 1000),
                'stdout': '', 'stderr': '', 'error': f'{type(exc).__name__}: {exc}'}


def _tail(text: str, limit: int = 1600) -> str:
    return text if len(text) <= limit else text[-limit:]


def build_or_reuse(args: argparse.Namespace, report: dict[str, Any]) -> Path:
    """Build the standalone C++20 harness (never cargo) or return --harness-exe."""
    if args.harness_exe:
        exe = Path(args.harness_exe)
        report['build'] = {'performed': False, 'reused': True, 'exe': str(exe)}
        return exe

    cmake = _which_cmake(args.cmake)
    if not cmake:
        raise RuntimeError('cmake not available')
    minhook = _resolve_minhook(args.minhook_source)
    build_dir = Path(args.build_dir)
    build_dir.mkdir(parents=True, exist_ok=True)
    configure = [cmake, '-S', str(HARNESS_SOURCE_DIR), '-B', str(build_dir),
                 '-G', args.generator]
    if 'Visual Studio' in args.generator:
        configure += ['-A', args.architecture]
    # CMake 3.31 VS generator parses add_executable's source strings and treats
    # unescaped Windows backslashes as escape sequences (e.g. \m in a path).
    # The resolved Path object stringifies with backslashes on Windows, so pass
    # its forward-slash spelling through the CMake define explicitly.
    configure += [f'-DNEWTYPE_MINHOOK_DETOURS_SOURCE_DIR={minhook.as_posix()}']
    steps: list[dict[str, Any]] = []
    first = _run(configure, timeout=args.build_timeout_seconds, cwd=REPO_ROOT)
    steps.append({'name': 'configure', 'cmd': configure,
                  'exitCode': first['exitCode'], 'timedOut': first['timedOut'],
                  'stderrTail': _tail(first['stderr']), 'stdoutTail': _tail(first['stdout'])})
    if first['exitCode'] != 0:
        report['build'] = {'performed': True, 'steps': steps,
                           'exe': None, 'ok': False}
        raise RuntimeError('CMake configure failed')

    build = [cmake, '--build', str(build_dir), '--config', 'Release', '--target', TARGET_NAME]
    second = _run(build, timeout=args.build_timeout_seconds, cwd=REPO_ROOT)
    steps.append({'name': 'build', 'cmd': build,
                  'exitCode': second['exitCode'], 'timedOut': second['timedOut'],
                  'stderrTail': _tail(second['stderr']), 'stdoutTail': _tail(second['stdout'])})
    if second['exitCode'] != 0:
        report['build'] = {'performed': True, 'steps': steps,
                           'exe': None, 'ok': False}
        raise RuntimeError('CMake build failed')

    found = sorted(p for p in build_dir.rglob('*.exe') if p.name.lower() == TARGET_NAME + '.exe')
    if not found:
        report['build'] = {'performed': True, 'steps': steps,
                           'exe': None, 'ok': False}
        raise RuntimeError('built harness executable not found')
    exe = found[0]
    report['build'] = {'performed': True, 'steps': steps, 'exe': str(exe), 'ok': True}
    return exe


def _window_record_snapshot() -> list[dict[str, Any]]:
    return hwnd_audit.enumerate_hwnds(include_hidden=True)


def cleanup_and_leak_check(fixture, fixture_class: str, report: dict[str, Any]) -> None:
    """finally-phase: destroy fixture and verify no same-class HWND remains."""
    cleanup = report.get('cleanup')
    if not isinstance(cleanup, dict):
        cleanup = {}
        report['cleanup'] = cleanup
    cleanup['fixtureCreated'] = fixture is not None
    cleanup['fixtureClass'] = fixture_class
    if fixture is not None:
        try:
            cleanup['fixtureHwnd'] = int(fixture.hwnd)
            fixture.close()
            cleanup['destroyed'] = True
        except Exception as exc:
            cleanup['destroyed'] = False
            cleanup['error'] = f'{type(exc).__name__}: {exc}'
    try:
        rows = _window_record_snapshot()
        leaked = [r for r in rows if fixture_class and r.get('className') == fixture_class]
        cleanup['remainingSameClass'] = len(leaked)
        cleanup['leakCheckPass'] = not leaked
        cleanup['checkedAfterClose'] = True
    except Exception as exc:
        cleanup['leakCheckPass'] = False
        cleanup['leakCheckError'] = f'{type(exc).__name__}: {exc}'


def run_validation(args: argparse.Namespace) -> tuple[dict[str, Any], int]:
    # Accept the explicit `--mode live|dry-run` spelling requested by the live
    # acceptance contract. Keep --dry-run as the existing shorthand; a supplied
    # mode is authoritative for this run.
    mode = getattr(args, 'mode', None)
    if mode is not None:
        args.dry_run = (mode == 'dry-run')
    started = time.time()
    report: dict[str, Any] = {
        'tool': 'dwrite_select_host_mount_validation',
        'schemaVersion': 1,
        'mode': 'dry-run' if args.dry_run else 'live',
        'repoRoot': str(REPO_ROOT),
        'timestamp': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
        'pass': False,
        'staticPreflightPass': False,
        'runtimeReady': False,
        'preflight': None,
        'build': None,
        'hwndAudit': None,
        'harness': None,
        'cleanup': None,
        'errors': [],
        'cargoRustcInvoked': False,
    }
    fixture = None
    fixture_class = ''
    exit_code = 1
    try:
        pf = preflight(args)
        report['preflight'] = pf
        report['staticPreflightPass'] = bool(pf['staticPass'])
        report['runtimeReady'] = bool(pf['runtimeReady'])
        if args.dry_run:
            report['fullValidationExecuted'] = False
            report['pass'] = bool(pf['staticPass'])
            exit_code = 0 if report['pass'] else 1
            report['note'] = ('dry-run only: static preflight and planned steps; no build, no HWND, '
                              'no hook install, no cargo/rustc.')
        elif not pf['staticPass'] or not pf['runtimeReady']:
            report['errors'].append('preflight failed: ' + ', '.join(pf['blockers']))
            exit_code = 2
        else:
            report['fullValidationExecuted'] = True
            # Hidden, never-shown zero-border fixture; cleaned in finally below.
            fixture = hwnd_audit.create_headless_fixture()
            fixture_class = fixture.class_name
            f_audit = hwnd_audit.audit_hwnds(
                scope='fixture', class_prefixes=(fixture_class,),
                include_hidden=True, require_match=True,
            )
            report['hwndAudit'] = {
                'scope': 'fixture (hidden, offscreen, WS_POPUP only)',
                'fixtureHwnd': int(fixture.hwnd),
                'fixtureClass': fixture_class,
                'pass': f_audit['pass'],
                'checkedCount': f_audit['checkedCount'],
                'violationCount': f_audit['violationCount'],
                'violations': f_audit['violations'],
                'checked': f_audit['checked'],
            }
            if not f_audit['pass']:
                raise RuntimeError('zero-system-border fixture audit failed')
            exe = build_or_reuse(args, report)
            run_result = _run([str(exe)], timeout=args.timeout_seconds, cwd=REPO_ROOT)
            parsed = parse_harness_text(run_result['stdout'])
            mount_checks = validate_mount_result(parsed['result'], parsed['observation'])
            harness_ok = (run_result['exitCode'] == 0 and not run_result['timedOut']
                          and all(mount_checks.values()))
            report['harness'] = {
                'exe': str(exe),
                'exitCode': run_result['exitCode'],
                'timedOut': run_result['timedOut'],
                'durationMs': run_result['durationMs'],
                'result': parsed['result'],
                'observation': parsed['observation'],
                'checks': mount_checks,
                'ok': harness_ok,
                'stdoutTail': _tail(run_result['stdout']),
                'stderrTail': _tail(run_result['stderr']),
            }
            if not harness_ok:
                report['errors'].append('harness mount/report validation failed')
            # Re-run the same fixture audit after the mount+teardown; must still pass.
            after_audit = hwnd_audit.audit_hwnds(
                scope='fixture', class_prefixes=(fixture_class,),
                include_hidden=True, require_match=True,
            )
            report['hwndAuditAfterMount'] = {
                'pass': after_audit['pass'],
                'checkedCount': after_audit['checkedCount'],
                'violationCount': after_audit['violationCount'],
                'violations': after_audit['violations'],
            }
            report['pass'] = bool(harness_ok and f_audit['pass'] and after_audit['pass'])
            exit_code = 0 if report['pass'] else 1
    except Exception as exc:
        report['errors'].append(f'{type(exc).__name__}: {exc}')
        report['pass'] = False
        exit_code = exit_code if exit_code != 0 else 1
    finally:
        cleanup_and_leak_check(fixture, fixture_class, report)
        report['durationMs'] = round((time.time() - started) * 1000)
    # Any cleanup failure is fail-closed even if the earlier checks passed.
    cleanup = report.get('cleanup') or {}
    if fixture is not None and not cleanup.get('leakCheckPass', False):
        report['pass'] = False
        report['errors'].append('fixture cleanup/leak check failed')
        exit_code = 1
    if args.dry_run:
        report['pass'] = bool(report['staticPreflightPass'])
        exit_code = 0 if report['pass'] else 1
    return report, exit_code


def _parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--mode', choices=('live', 'dry-run'), default=None,
                   help='explicit run mode (live = real fixture/build/hook; dry-run = static only)')
    p.add_argument('--dry-run', action='store_true',
                   help='static preflight + plan only; no build, no window, no hook')
    p.add_argument('--harness-exe', help='use an already built C++ harness instead of CMake build')
    p.add_argument('--build-dir', default=str(DEFAULT_BUILD_DIR))
    p.add_argument('--minhook-source', default=None,
                   help='pinned m417z/minhook-detours v1.0.7 checkout (default env or D:/newtype-cache/minhook-detours-v1.0.7)')
    p.add_argument('--cmake', default=None, help='cmake.exe path (default: PATH)')
    p.add_argument('--generator', default='Visual Studio 17 2022')
    p.add_argument('--architecture', default='x64')
    p.add_argument('--timeout-seconds', type=float, default=120.0)
    p.add_argument('--build-timeout-seconds', type=float, default=600.0)
    p.add_argument('--json-out', default=None)
    p.add_argument('--verbose', action='store_true')
    return p


def main(argv: Sequence[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    report, code = run_validation(args)
    text = json.dumps(report, ensure_ascii=False, indent=2)
    if args.json_out:
        out = Path(args.json_out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(text + '\n', encoding='utf-8')
    print(f"dwrite_select_host_mount_validation: {'PASS' if report.get('pass') else 'FAIL'} "
          f"mode={report.get('mode')} exit={code}")
    print(f"  staticPreflightPass={report.get('staticPreflightPass')} "
          f"runtimeReady={report.get('runtimeReady')} errors={len(report.get('errors', []))}")
    for err in report.get('errors', []):
        print(f"  error: {err}")
    if args.verbose:
        preflight = report.get('preflight') or {}
        for c in preflight.get('checks', []):
            print(f"  {'OK' if c.get('pass') else 'BLOCKED'} {c.get('kind')}:{c.get('name')} - {c.get('detail')}")
        cleanup = report.get('cleanup') or {}
        print(f"  cleanup: destroyed={cleanup.get('destroyed')} leakCheckPass={cleanup.get('leakCheckPass')}")
    print('JSON_REPORT ' + json.dumps(report, ensure_ascii=False, separators=(',', ':')))
    return code


if __name__ == '__main__':
    raise SystemExit(main())
