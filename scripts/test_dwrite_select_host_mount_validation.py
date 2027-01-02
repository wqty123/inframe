#!/usr/bin/env python3
"""Zero-Cargo unit tests for the DWrite host mount validation scripts."""
from __future__ import annotations

import ctypes
import io
import json
import os
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import hwnd_zero_system_border_audit as hwnd  # noqa: E402
import dwrite_select_host_mount_validation as mount  # noqa: E402


def rec(**kw):
    r = {
        'hwnd': 0x1234, 'pid': 4242,
        'className': 'Newtype.DwriteSelectHostFixture.test',
        'title': 'Newtype DWrite fixture', 'style': hwnd.WS_POPUP,
        'exStyle': hwnd.WS_EX_TOOLWINDOW | hwnd.WS_EX_NOACTIVATE | hwnd.WS_EX_TRANSPARENT,
        'visible': False, 'processName': 'python.exe',
    }
    r.update(kw)
    return r


class ZeroSystemBorderUnitTests(unittest.TestCase):
    def test_borderless_popup_passes(self):
        r = hwnd.audit_records([rec()])
        self.assertTrue(r['pass'])
        self.assertEqual(r['checkedCount'], 1)
        self.assertEqual(r['violationCount'], 0)

    def test_every_forbidden_style_bit_fails(self):
        for name, bit in hwnd.FORBIDDEN_STYLE_BITS:
            with self.subTest(style=name):
                r = hwnd.audit_records([rec(style=hwnd.WS_POPUP | bit)])
                self.assertFalse(r['pass'])
                self.assertIn(name, r['violations'][0]['violations'])

    def test_every_forbidden_exstyle_bit_fails(self):
        for name, bit in hwnd.FORBIDDEN_EXSTYLE_BITS:
            with self.subTest(exstyle=name):
                r = hwnd.audit_records([rec(exStyle=hwnd.WS_EX_TOOLWINDOW | bit)])
                self.assertFalse(r['pass'])
                self.assertIn(name, r['violations'][0]['violations'])

    def test_empty_selection_fails_closed_unless_allowed(self):
        self.assertFalse(hwnd.audit_records([])['pass'])
        r = hwnd.audit_records([], require_match=False)
        self.assertTrue(r['pass'])
        self.assertEqual(r['checkedCount'], 0)

    def test_assertion_raises_on_caption(self):
        with self.assertRaises(hwnd.SystemBorderAuditError):
            hwnd.assert_zero_system_border([rec(style=hwnd.WS_POPUP | hwnd.WS_CAPTION)])

    def test_fixture_scope_and_newtype_scope_selection(self):
        rows = [
            rec(hwnd=1, pid=10, className='Newtype.DwriteSelectHostFixture.abc'),
            rec(hwnd=2, pid=20, className='Other', title='Newtype overlay', processName='win-layer1.exe'),
            rec(hwnd=3, pid=30, className='Other', title='Notepad', processName='notepad.exe'),
        ]
        a = hwnd.select_records(rows, scope='fixture')
        self.assertEqual([r['hwnd'] for r in a], [1])
        b = hwnd.select_records(rows, scope='newtype')
        self.assertEqual(sorted(r['hwnd'] for r in b), [1, 2])
        c = hwnd.select_records(rows, scope='pid', pids=[30])
        self.assertEqual([r['hwnd'] for r in c], [3])

    def test_record_normalisation_keeps_unsigned_hex(self):
        r = hwnd.audit_records([rec(style=0x00040000 | hwnd.WS_POPUP)])
        v = r['violations'][0]
        self.assertEqual(v['styleHex'], f"0x{hwnd.unsigned32(v['style']):08X}")
        self.assertIn('WS_THICKFRAME', v['violations'])

    @unittest.skipUnless(os.name == 'nt', 'real hidden fixture needs Windows')
    def test_headless_fixture_is_real_hidden_and_always_closable(self):
        f = hwnd.create_headless_fixture('Newtype.DwriteSelectHostFixture.unittest')
        try:
            picked = hwnd.audit_hwnds(scope='fixture',
                                       class_prefixes=(f.class_name,),
                                       include_hidden=True, require_match=True)
            self.assertTrue(picked['pass'], picked)
            self.assertEqual(picked['checkedCount'], 1)
            row = picked['checked'][0]
            self.assertFalse(row['visible'])
            self.assertTrue(row['style'] & hwnd.WS_POPUP)
            self.assertEqual(row['violations'], [])
        finally:
            f.close()
        after = hwnd.audit_hwnds(scope='fixture', class_prefixes=(f.class_name,),
                                 include_hidden=True, require_match=False)
        self.assertEqual(after['checkedCount'], 0)

    @unittest.skipUnless(os.name == 'nt', 'real hidden fixture CLI needs Windows')
    def test_cli_exit_code_is_zero_for_fixture_and_one_when_scope_is_empty(self):
        f = hwnd.create_headless_fixture()
        args = ['--scope', 'fixture', '--class-prefix', f.class_name]
        try:
            with redirect_stdout(io.StringIO()) as out:
                code = hwnd.main(args)
            self.assertEqual(code, 0)
            self.assertIn('HWND zero-system-border audit: PASS', out.getvalue())
        finally:
            f.close()
        with redirect_stdout(io.StringIO()) as out:
            code = hwnd.main(args)
        self.assertEqual(code, 1)
        self.assertIn('HWND zero-system-border audit: FAIL', out.getvalue())



class HarnessOutputUnitTests(unittest.TestCase):
    SAMPLE = (
        'OBSERVATION boundary=DrawTextLayout text_ok=true locale="en-US" handle_ok=true '
        'sequence=1 frame=1 geometry=true x=0.0368 y=0.1440 w=0.4222 h=0.1110 baseline=1 font_px=1\n'
        'RESULT pass=true observation_count=1 layouts_recorded=1 observations_emitted=1 '
        'geometry_emitted=1 teardown=true detached=true backend_clean=true state=Detached\n'
    )

    def test_parse_sample_and_validate(self):
        parsed = mount.parse_harness_text(self.SAMPLE)
        self.assertEqual(parsed['result']['pass'], True)
        self.assertEqual(parsed['result']['observation_count'], 1)
        self.assertEqual(parsed['observation']['locale'], 'en-US')
        checks = mount.validate_mount_result(parsed['result'], parsed['observation'])
        self.assertTrue(all(checks.values()), checks)

    def test_windows_lowercase_locale_is_accepted_case_insensitively(self):
        parsed = mount.parse_harness_text(self.SAMPLE.replace('locale="en-US"', 'locale="en-us"'))
        self.assertEqual(parsed['observation']['locale'], 'en-us')
        checks = mount.validate_mount_result(parsed['result'], parsed['observation'])
        self.assertTrue(all(checks.values()), checks)

    def test_mode_live_cli_flag_selects_live_and_mode_dry_run_is_static(self):
        live = mount._parser().parse_args(['--mode', 'live'])
        self.assertEqual(live.mode, 'live')
        self.assertFalse(live.dry_run)
        dry = mount._parser().parse_args(['--mode', 'dry-run'])
        report, code = mount.run_validation(dry)
        self.assertEqual(code, 0)
        self.assertEqual(report['mode'], 'dry-run')
        self.assertFalse(report['fullValidationExecuted'])

    def test_missing_or_malformed_result_fails_closed(self):
        parsed = mount.parse_harness_text('no structured output here\n')
        self.assertEqual(parsed['result'], {})
        checks = mount.validate_mount_result(parsed['result'], parsed['observation'])
        self.assertFalse(all(checks.values()))

    def test_dry_run_gives_structured_static_report(self):
        args = mount._parser().parse_args(['--dry-run'])
        report, code = mount.run_validation(args)
        self.assertEqual(code, 0)
        self.assertTrue(report['pass'])
        self.assertEqual(report['mode'], 'dry-run')
        self.assertFalse(report['fullValidationExecuted'])
        self.assertFalse(report['cargoRustcInvoked'])
        self.assertTrue(report['staticPreflightPass'])
        self.assertTrue(report['preflight']['checks'])
        self.assertEqual(report['cleanup']['fixtureCreated'], False)
        self.assertEqual(report['cleanup']['remainingSameClass'], 0)


if __name__ == '__main__':
    unittest.main(verbosity=2)
