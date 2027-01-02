//! Invisible transient focus-proxy Win32 EDIT for Spatial Ink Chinese IME.
//! After the d0f6668 default promotion the launcher projects persisted
//! spatialInkEditFocusProxy=true to NEWTYPE_TSF_FOCUS_PROXY=1; explicit false
//! clears the env and leaves the legacy path in charge.

#![cfg(windows)]

use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

use windows::core::w;
use windows::Win32::Foundation::{COLORREF, HWND};
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Input::KeyboardAndMouse::SetFocus;
use windows::Win32::UI::Input::Ime::{
    ImmGetCandidateListCountW, ImmGetCandidateListW, ImmGetCompositionStringW,
    ImmGetContext, ImmReleaseContext, GCS_COMPSTR,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DestroyWindow, GetForegroundWindow, GetWindowTextLengthW, IsWindow,
    GetWindowTextW, GetWindowThreadProcessId, SetForegroundWindow, ShowWindow,
    SetLayeredWindowAttributes, ES_AUTOHSCROLL, ES_LEFT, LWA_ALPHA, SW_SHOW, WINDOW_EX_STYLE, WINDOW_STYLE,
    WS_CHILD, WS_EX_LAYERED, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP, WS_TABSTOP, WS_VISIBLE,
};

#[derive(Default)]
struct ProxyState {
    hwnd: Option<HWND>,
    edit: Option<HWND>,
    previous: Option<HWND>,
    last_text: String,
    completed: bool,
    imm_candidate_counted: bool,
}

thread_local! {
    static STATE: RefCell<ProxyState> = RefCell::new(ProxyState::default());
}
static ACTIVE: AtomicBool = AtomicBool::new(false);
static ESCAPE_PENDING: AtomicBool = AtomicBool::new(false);
static PASS_KEYS: AtomicU32 = AtomicU32::new(0);

fn diag() -> bool {
    std::env::var_os("NEWTYPE_TSF_DIAG").is_some()
}

pub fn enabled() -> bool {
    std::env::var_os("NEWTYPE_TSF_FOCUS_PROXY").is_some()
}

pub fn is_active() -> bool {
    ACTIVE.load(Ordering::Acquire)
}

fn window_exists(hwnd: HWND) -> bool {
    unsafe { IsWindow(Some(hwnd)).as_bool() }
}

/// A new Spatial Ink activation (after the previous session completed or lost
/// focus) must not inherit the stale `completed` guard. Call on every
/// ink_set_active(true); no-op while a live proxy still owns the state.
pub fn note_ink_session_start() {
    if !enabled() { return; }
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        if st.hwnd.is_none() {
            st.completed = false;
            st.last_text.clear();
        }
    });
}

pub fn active_hwnd() -> isize {
    STATE.with(|cell| cell.borrow().hwnd.map_or(0, |h| h.0 as isize))
}

pub fn note_key_passthrough(vk: u32, down: bool) {
    let n = PASS_KEYS.fetch_add(1, Ordering::Relaxed);
    if diag() && n < 32 {
        eprintln!("TSFPROXY pass vk={vk} down={down} n={n}");
    }
}

pub fn note_focus_skipped() {
    if diag() { eprintln!("TSFPROXY OnSetFocus_skip_active"); }
}

pub fn note_escape_passed() {
    ESCAPE_PENDING.store(true, Ordering::Release);
    // Allow the EDIT message to be delivered before the overlay-thread service
    // tears down the proxy and restores foreground.
    let _ = std::thread::spawn(|| {
        std::thread::sleep(std::time::Duration::from_millis(80));
        crate::overlay::request_repaint();
    });
}

fn read_text(hwnd: HWND) -> String {
    let len = unsafe { GetWindowTextLengthW(hwnd) };
    if len <= 0 { return String::new(); }
    let mut buf = vec![0u16; len as usize + 1];
    let got = unsafe { GetWindowTextW(hwnd, &mut buf) };
    String::from_utf16_lossy(&buf[..got.max(0) as usize])
}

/// Genuine IMM32 evidence for the bare Win32 EDIT path. TSF host activation
/// on this thread makes Microsoft Pinyin stop feeding the stock EDIT; the EDIT
/// instead works through IMM32. During real nihao composition this host's
/// `ImmGetCompositionStringW(GCS_COMPSTR)` is non-empty (2..12 bytes observed),
/// while Microsoft Pinyin's candidate window is system-owned and neither
/// `ImmGetCandidateListCountW` nor `ImmGetCandidateListW` reports it (0/0).
/// Count non-empty composition as the genuine candidate-phase evidence and
/// retain the list counts in diagnostics for honesty.
fn imm_candidate_probe(edit: HWND) -> Option<(u32, u32, i32)> {
    unsafe {
        let himc = ImmGetContext(edit);
        if himc.is_invalid() { return None; }
        let mut list_count_bytes: u32 = 0;
        let count_ret = ImmGetCandidateListCountW(himc, &mut list_count_bytes);
        let list_size = ImmGetCandidateListW(himc, 0, None, 0);
        let comp_len = ImmGetCompositionStringW(himc, GCS_COMPSTR, None, 0);
        let _ = ImmReleaseContext(edit, himc);
        if comp_len > 0 {
            Some((count_ret.max(list_count_bytes), list_size, comp_len))
        } else {
            None
        }
    }
}

fn restore_and_close(hwnd: HWND, previous: Option<HWND>, why: &str) -> bool {
    unsafe {
        // While our focus-proxy window is foreground, this process may hand
        // foreground back to the HWND the user had before composition.
        // If that original HWND was closed during composition, skip every
        // SetForegroundWindow call for the stale handle: destroy the proxy and
        // let the system choose the next valid foreground window.
        let previous_valid = previous.is_some_and(window_exists);
        let mut ok = false;
        if previous_valid {
            let prev = previous.expect("checked previous_valid");
            ok = SetForegroundWindow(prev).as_bool();
            if !ok || GetForegroundWindow() != prev {
                // Best effort: attach to the currently foreground thread.
                let fg = GetForegroundWindow();
                let fg_tid = GetWindowThreadProcessId(fg, None);
                let cur = GetCurrentThreadId();
                let attached = fg_tid != 0 && fg_tid != cur
                    && AttachThreadInput(cur, fg_tid, true).as_bool();
                let _ = SetForegroundWindow(prev);
                if attached { let _ = AttachThreadInput(cur, fg_tid, false); }
                ok = GetForegroundWindow() == prev;
            }
        }
        let destroyed = DestroyWindow(hwnd).is_ok();
        if previous_valid {
            let prev = previous.expect("checked previous_valid");
            if GetForegroundWindow() != prev {
                let _ = SetForegroundWindow(prev);
                ok = GetForegroundWindow() == prev;
            }
        }
        if diag() {
            eprintln!("TSFPROXY close why={why} previous_valid={previous_valid} destroyed={destroyed} restored={ok} prev=0x{:X} now=0x{:X}",
                previous.map_or(0, |h| h.0 as usize), GetForegroundWindow().0 as usize);
        }
        ok
    }
}

unsafe fn force_foreground(hwnd: HWND, edit: HWND) -> bool {
    let _ = ShowWindow(hwnd, SW_SHOW);
    let direct = SetForegroundWindow(hwnd).as_bool();
    let mut attached_to = 0u32;
    if GetForegroundWindow() != hwnd {
        let fg = GetForegroundWindow();
        let fg_tid = GetWindowThreadProcessId(fg, None);
        let cur = GetCurrentThreadId();
        if fg_tid != 0 && fg_tid != cur && AttachThreadInput(cur, fg_tid, true).as_bool() {
            attached_to = fg_tid;
        }
        let _ = SetForegroundWindow(hwnd);
    }
    let focus_ret = SetFocus(Some(edit));
    if attached_to != 0 {
        let _ = AttachThreadInput(GetCurrentThreadId(), attached_to, false);
    }
    let ok = GetForegroundWindow() == hwnd;
    if diag() {
        eprintln!(
            "TSFPROXY force hwnd=0x{:X} edit=0x{:X} direct={} attached={} focus_ok={} foreground_ok={}",
            hwnd.0 as usize, edit.0 as usize, direct, attached_to != 0, focus_ret.is_ok(), ok
        );
    }
    ok
}

pub fn activate_if_needed() -> bool {
    if !enabled() { return false; }
    let created: Option<(HWND, HWND, HWND)> = STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        if st.hwnd.is_some() || st.completed { return None; }
        let previous = unsafe { GetForegroundWindow() };
        // HARD UX CONSTRAINT: no visible window/box for the focus proxy. A
        // 1x1 fully transparent, borderless popped tool window off-screen has
        // no taskbar chrome and no visible white edit box; it can still take
        // foreground/TSF focus for the one composing session.
        let style = WINDOW_STYLE(
            WS_POPUP.0 | WS_TABSTOP.0 | (ES_AUTOHSCROLL as u32)
        );
        let hwnd = match unsafe {
            CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_LAYERED, w!("STATIC"),
                w!(""), style, -10000, -10000, 1, 1,
                None, None, None, None)
        } {
            Ok(hwnd) => hwnd,
            Err(error) => {
                if diag() { eprintln!("TSFPROXY create parent failed: {error:?}"); }
                return None;
            }
        };
        let child_style = WINDOW_STYLE(
            WS_CHILD.0 | WS_VISIBLE.0 | WS_TABSTOP.0 | (ES_LEFT as u32) | (ES_AUTOHSCROLL as u32)
        );
        let edit = match unsafe {
            CreateWindowExW(WINDOW_EX_STYLE(0), w!("EDIT"), w!(""), child_style,
                0, 0, 1, 1, Some(hwnd), None, None, None)
        } {
            Ok(edit) => edit,
            Err(error) => {
                if diag() { eprintln!("TSFPROXY create EDIT failed: {error:?}"); }
                let _ = unsafe { DestroyWindow(hwnd) };
                return None;
            }
        };
        if let Err(error) = unsafe { SetLayeredWindowAttributes(hwnd, COLORREF(0), 0, LWA_ALPHA) } {
            if diag() { eprintln!("TSFPROXY transparent failed: {error:?}"); }
            let _ = unsafe { DestroyWindow(hwnd) };
            return None;
        }
        st.hwnd = Some(hwnd);
        st.edit = Some(edit);
        st.previous = Some(previous);
        st.last_text.clear();
        st.completed = false;
        st.imm_candidate_counted = false;
        Some((hwnd, edit, previous))
    });
    let Some((hwnd, edit, previous)) = created else { return false; };
    // Make ACTIVE true before SetForegroundWindow/SetFocus can deliver
    // ITfThreadMgrEventSink::OnSetFocus synchronously on this thread.
    ACTIVE.store(true, Ordering::Release);
    ESCAPE_PENDING.store(false, Ordering::Release);
    // Call with the RefCell borrow released: SetForegroundWindow/SetFocus can
    // synchronously deliver ITfThreadMgrEventSink::OnSetFocus -> is_active().
    let ok = unsafe { force_foreground(hwnd, edit) };
    if !ok {
        ACTIVE.store(false, Ordering::Release);
        STATE.with(|cell| {
            let mut st = cell.borrow_mut();
            if st.hwnd == Some(hwnd) {
                st.hwnd = None;
                st.edit = None;
                st.previous = None;
            }
        });
        unsafe { let _ = DestroyWindow(hwnd); }
        if diag() { eprintln!("TSFPROXY activation failed hwnd=0x{:X}", hwnd.0 as usize); }
        return false;
    }
    if diag() {
        eprintln!("TSFPROXY active hwnd=0x{:X} prev=0x{:X}",
            hwnd.0 as usize, previous.0 as usize);
    }
    true
}

pub fn poll_commit() {
    if !enabled() { return; }
    if ESCAPE_PENDING.swap(false, Ordering::AcqRel) {
        if diag() { eprintln!("TSFPROXY escape_passed -> restore previous foreground"); }
        deactivate_after_ink();
        // Bare EDIT mode has no TsfHost ThreadMgrEventSink to observe the
        // foreground restoration. Without this the ink session would stay
        // active after Esc, so the next Space would be swallowed as an
        // in-session key instead of opening a fresh focus-proxy session.
        crate::spatial_ink::tsf_focus_lost();
        return;
    }
    let action = STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        let Some(hwnd) = st.hwnd else { return None; };
        let edit = st.edit.unwrap_or(hwnd);
        // The original foreground may be closed while composing. A stale HWND
        // can make SetForegroundWindow silently fail or chase a destroyed
        // top-level window; degrade by closing the proxy and dropping ACTIVE.
        if st.previous.is_some_and(|prev| !window_exists(prev)) {
            st.hwnd = None; st.edit = None; st.previous = None; st.completed = true; st.last_text.clear();
            let destroyed = unsafe { DestroyWindow(hwnd).is_ok() };
            ACTIVE.store(false, Ordering::Release);
            ESCAPE_PENDING.store(false, Ordering::Release);
            crate::spatial_ink::tsf_focus_lost();
            if diag() {
                eprintln!("TSFPROXY previous_destroyed hwnd=0x{:X} destroyed={destroyed} active=false now=0x{:X}",
                    hwnd.0 as usize, unsafe { GetForegroundWindow() }.0 as usize);
            }
            return None;
        }
        if unsafe { GetForegroundWindow() } != hwnd {
            st.hwnd = None; st.edit = None; st.previous = None; st.completed = true; st.last_text.clear();
            let destroyed = unsafe { DestroyWindow(hwnd).is_ok() };
            ACTIVE.store(false, Ordering::Release);
            crate::spatial_ink::tsf_focus_lost();
            if diag() { eprintln!("TSFPROXY focus_lost hwnd=0x{:X} destroyed={destroyed}", hwnd.0 as usize); }
            return None;
        }
        if !st.imm_candidate_counted {
            if let Some((count, list_size, comp_len)) = imm_candidate_probe(edit) {
                st.imm_candidate_counted = true;
                crate::tsf_host::note_candidate_snapshot(true);
                if diag() {
                    eprintln!("TSFPROXY imm_candidate count={count} list_size={list_size} comp_len={comp_len} counted=true");
                }
            }
        }
        let text = read_text(edit);
        if text.is_empty() || text == st.last_text { return None; }
        let delta = text.strip_prefix(&st.last_text).unwrap_or(&text).to_string();
        st.last_text = text.clone();
        st.completed = true;
        let previous = st.previous.take();
        st.hwnd = None;
        st.edit = None;
        Some((hwnd, previous, delta))
    });
    if let Some((hwnd, previous, delta)) = action {
        ACTIVE.store(false, Ordering::Release);
        let emitted = crate::spatial_ink::emit_ink_text(&delta);
        if diag() { eprintln!("TSFPROXY commit text={delta:?} emitted={emitted}"); }
        let _ = restore_and_close(hwnd, previous, "commit");
        // Same bare-mode requirement as Esc: finish the ink session so the
        // next real Space starts round N+1 (and note_ink_session_start clears
        // the completed guard). The committed ink_text was queued above first.
        crate::spatial_ink::tsf_focus_lost();
    }
}

/// Ink deactivated / Esc / rollback / host disabled: close any lingering
/// focus proxy, restore the previous foreground window, and allow a fresh
/// proxy for the next ink activation.
pub fn deactivate_after_ink() {
    if !enabled() { return; }
    let (hwnd, previous) = STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        let out = (st.hwnd.take(), st.previous.take());
        st.edit = None;
        st.last_text.clear();
        st.completed = false;
        out
    });
    ACTIVE.store(false, Ordering::Release);
    ESCAPE_PENDING.store(false, Ordering::Release);
    if let Some(hwnd) = hwnd { let _ = restore_and_close(hwnd, previous, "ink-inactive"); }
}
