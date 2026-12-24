//! Spatial ink typing (issue #96): frameless anywhere-typing. Space pressed while
//! the cursor rests over a non-editable surface opens a transparent ink block at the
//! cursor — zero dialog chrome, zero focus change. Additional Space presses on other
//! spots open further blocks; Enter submits all uncommitted anchors as one structured
//! spatialInkPrompt; Esc undoes the last block.
//!
//! v1 input delivery: keys are forwarded to the L1 host page as JSON and the page
//! maintains the text buffers (ASCII printable + editing keys).
//! Submit chord and activation gesture are configurable (issue #96):
//! `INFRAME_INK_SUBMIT` = `enter` (default) | `ctrl_enter`;
//! `INFRAME_INK_TRIGGER` = `space_on_non_editable` (default) | `double_space` |
//! `alt_space` | `off`. Both are resolved on the input side and echoed in every
//! `ink_activate` message, together with the foreground host HWND.
//!
//! Audit fixes (issue #98/#100/#111/#125):
//! - `foreground_is_text_editable()` is now a single atomic load. A background
//!   WinEvent/UIA watcher (`start_focus_watcher`) maintains `FOCUS_IS_EDITABLE`
//!   off the hook path, so self-drawn-caret editors (VS Code, Chrome, WeChat) are
//!   recognized as editable and Space is never blindly hijacked.
//! - Ink blocks are positioned in virtual-desktop-relative physical pixels (the
//!   virtual desktop origin is subtracted), matching `layout_sync` and fixing
//!   negative-origin secondary monitors.
//! - Shift is derived from `GetAsyncKeyState(VK_SHIFT/VK_LSHIFT/VK_RSHIFT)` and
//!   mirrored to the page as synthetic VK 16 transitions, so a modifier held
//!   before activation (or both Shift keys) no longer sticks or drops.
//! - Pointer moved beyond `INK_ANCHOR_DISTANCE_PX` then Space opens a new anchor
//!   (multi-point continuation).
//! - Deactivation and the idle TTL fuse clear `INK_POINTS` and request a repaint;
//!   the fixed 560×44 window-region clip is gone (regions extend from each anchor
//!   to the right edge of the virtual desktop with room for the ink shadow).
//!
//! Chinese IME plan (issue #98, tracked, not in v1): pinyin composition needs
//! `ICoreWebView2CompositionController3::SendKeyboardInput` together with a native
//! IMM32/TSF-aware composition window that follows the ink caret. The planned
//! split is: (1) the hook keeps swallowing VK_PROCESSKEY and forwards the raw
//! virtual key to the page so WebView2's own TSF sees composition; (2) for
//! candidate-window positioning, a COM vtable wrapper around
//! `ITfThreadMgr`/`ITfUIElementSink` tracks the composition rectangle and feeds it
//! through `SetCompositionWindow` relative to the overlay HWND (the vendored
//! webview2-com 0.39 crate does not expose SendKeyboardInput yet, so this stays
//! documented until the binding is regenerated). Until then ASCII text is typed
//! directly; non-ASCII text is pasted via the runtime, never half-composed.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

/// Idle fuse shared with the claim snapshot (`claims::INK_IDLE_TTL_MS`).
pub use crate::claims::INK_IDLE_TTL_MS;

/// True while at least one uncommitted ink block exists — all keystrokes then route
/// into the page instead of the underlying host.
static INK_ACTIVE: AtomicBool = AtomicBool::new(false);
/// Monotonic activation stamp for diagnostics/stale-state sweeps.
static INK_SINCE_MS: AtomicU64 = AtomicU64::new(0);

/// Last Shift state mirrored to the page as a synthetic VK 16 transition.
#[cfg(windows)]
static INK_SHIFT_REPORTED: AtomicBool = AtomicBool::new(false);

/// Background-maintained answer to "does the foreground own the keyboard as a
/// text-editing surface (or another control that consumes Space)?" Default true:
/// before the watcher has a definite answer Space passes through (never hijack).
#[cfg(windows)]
static FOCUS_IS_EDITABLE: AtomicBool = AtomicBool::new(true);

pub fn ink_active() -> bool {
    if crate::claims::ink_active() {
        return true;
    }
    // The claim snapshot's idle TTL (issue #100/#125) tripped, or the page went
    // quiet without clearing its grab: reap any local ink state exactly once so
    // the keyboard can never stay captured and stale window-region reservations
    // disappear.
    if INK_ACTIVE.swap(false, Ordering::AcqRel) {
        INK_SINCE_MS.store(0, Ordering::Relaxed);
        crate::claims::set_ink(false);
        ink_clear_points();
        crate::overlay::request_repaint();
        crate::webview2_layer::queue_static_json(INK_DEACTIVATE_JSON);
    }
    false
}

/// Active ink anchor points in physical screen coordinates (issue #96 window-region
/// fix): the overlay window is hard-clipped by SetWindowRgn to the union of patch
/// rects, so zero-chrome ink text outside any patch would be invisible no matter
/// how correctly the host page renders it. Each activation registers a reservation
/// starting at the anchor and running to the right edge of the virtual desktop
/// (ink is single-line and grows rightward); submit/deactivate/TTL clears the set.
static INK_POINTS: std::sync::Mutex<Vec<(i32, i32)>> = std::sync::Mutex::new(Vec::new());

const MAX_INK_ANCHORS: usize = 64;
/// Moving the pointer farther than this from the newest anchor lets the next
/// Space open another anchor instead of typing a space (issue #98).
pub const INK_ANCHOR_DISTANCE_PX: i32 = 48;

// Window-region reservation geometry (issue #111: the hard 560×44 clip cut off
// long ink strings and the text shadow). Width is no longer capped at 560 px:
// each anchor reserves from just left of the caret to the virtual desktop's right
// edge; height covers the 17 px glyph plus its 14 px shadow bloom and font scale.
const INK_REGION_PAD_LEFT: i32 = 16;
const INK_REGION_PAD_TOP: i32 = 20;
const INK_LINE_HEIGHT_PX: i32 = 64;
const INK_MIN_REGION_WIDTH: i32 = 96;

pub const INK_DEACTIVATE_JSON: &str = "{\"kind\":\"ink_deactivate\"}";

#[cfg(windows)]
fn virtual_desktop() -> (i32, i32, i32, i32) {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
        SM_YVIRTUALSCREEN,
    };
    unsafe {
        (
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        )
    }
}

#[cfg(not(windows))]
fn virtual_desktop() -> (i32, i32, i32, i32) {
    (0, 0, 1920, 1080)
}

fn ink_region_rect_for(x: i32, y: i32, virtual_right: i32) -> (i32, i32, i32, i32) {
    let left = x.saturating_sub(INK_REGION_PAD_LEFT);
    let width = virtual_right
        .saturating_sub(left)
        .max(INK_MIN_REGION_WIDTH);
    (
        left,
        y.saturating_sub(INK_REGION_PAD_TOP),
        width,
        INK_LINE_HEIGHT_PX,
    )
}

pub fn ink_region_rects() -> Vec<(i32, i32, i32, i32)> {
    let (vx, _vy, vw, _vh) = virtual_desktop();
    let virtual_right = vx.saturating_add(vw);
    INK_POINTS
        .lock()
        .map(|pts| {
            pts.iter()
                .map(|&(x, y)| ink_region_rect_for(x, y, virtual_right))
                .collect()
        })
        .unwrap_or_default()
}

fn ink_note_point(x: i32, y: i32) {
    if let Ok(mut pts) = INK_POINTS.lock() {
        if pts.len() >= MAX_INK_ANCHORS {
            pts.remove(0);
        }
        pts.push((x, y));
    }
}

fn ink_clear_points() -> bool {
    if let Ok(mut pts) = INK_POINTS.lock() {
        let had = !pts.is_empty();
        pts.clear();
        return had;
    }
    false
}

fn anchor_distance_exceeded(last: (i32, i32), current: (i32, i32), threshold: i32) -> bool {
    let dx = (current.0 as i64) - (last.0 as i64);
    let dy = (current.1 as i64) - (last.1 as i64);
    let limit = (threshold as i64) * (threshold as i64);
    dx * dx + dy * dy > limit
}

/// Should a Space press while ink is active open a new anchor at the cursor?
/// Only after the pointer has moved away from the newest anchor by more than
/// `INK_ANCHOR_DISTANCE_PX` (issue #98 multi-point continuation).
pub fn ink_should_open_anchor(x: i32, y: i32) -> bool {
    let Ok(pts) = INK_POINTS.lock() else {
        return false;
    };
    let Some(&last) = pts.last() else {
        return true;
    };
    anchor_distance_exceeded(last, (x, y), INK_ANCHOR_DISTANCE_PX)
}

pub fn ink_set_active(active: bool) {
    if active {
        INK_ACTIVE.store(true, Ordering::Release);
        INK_SINCE_MS.store(crate::input_preemption::now_ms(), Ordering::Relaxed);
        crate::claims::set_ink(true);
    } else {
        INK_ACTIVE.store(false, Ordering::Release);
        INK_SINCE_MS.store(0, Ordering::Relaxed);
        crate::claims::set_ink(false);
        // Commit / undo / page-side completion (issue #100/#111): drop every
        // window-region reservation and repaint so the overlay region shrinks back.
        ink_clear_points();
        crate::overlay::request_repaint();
    }
}

// ---------------------------------------------------------------------------
// Foreground editability — background WinEvent/UIA watcher (issue #98)
// ---------------------------------------------------------------------------

/// Hook-safe foreground probe: a single atomic load. The value is maintained
/// off the hook path by the background watcher started from
/// `start_focus_watcher()` (also warmed by `InputPreemptionMonitor::start`).
#[cfg(windows)]
pub fn foreground_is_text_editable() -> bool {
    start_focus_watcher();
    FOCUS_IS_EDITABLE.load(Ordering::Acquire)
}

#[cfg(not(windows))]
pub fn foreground_is_text_editable() -> bool {
    true
}

/// Start the background WinEvent/UIA focus watcher once per process. Safe to
/// call from any thread (including the hook thread: only the first call spawns).
pub fn start_focus_watcher() {
    #[cfg(windows)]
    {
        static STARTED: std::sync::Once = std::sync::Once::new();
        STARTED.call_once(|| {
            if let Err(err) = std::thread::Builder::new()
                .name("inframe-focus-watch".into())
                .spawn(|| unsafe { focus_watch_thread_main() })
            {
                tracing::warn!("failed to spawn foreground focus watcher: {err}");
            }
        });
    }
}

#[cfg(windows)]
mod focus_watch {
    use super::*;
    use std::cell::RefCell;
    use uiautomation::patterns::UITextPattern;
    use uiautomation::types::{ControlType, TextAttribute, UIProperty};
    use uiautomation::variants::Value as UiaVariantValue;
    use uiautomation::{UIAutomation, UIElement};

    thread_local! {
        static FOCUS_UIA: RefCell<Option<UIAutomation>> = const { RefCell::new(None) };
    }

    fn prop_bool(element: &UIElement, property: UIProperty) -> Option<bool> {
        element
            .get_property_value(property)
            .ok()
            .and_then(|variant| variant.get_value().ok())
            .and_then(|value| match value {
                UiaVariantValue::BOOL(flag) => Some(flag),
                UiaVariantValue::I4(number) | UiaVariantValue::INT(number) => Some(number != 0),
                _ => None,
            })
    }

    /// Ask the focused element's TextPattern whether its document text is
    /// read-only (None = the pattern / attribute is unavailable).
    fn text_pattern_editable(element: &UIElement) -> Option<bool> {
        let pattern = element.get_pattern::<UITextPattern>().ok()?;
        let range = pattern.get_document_range().ok()?;
        let variant = range.get_attribute_value(TextAttribute::IsReadOnly).ok()?;
        let value = variant.get_value().ok()?;
        match value {
            UiaVariantValue::BOOL(read_only) => Some(!read_only),
            UiaVariantValue::I4(number) | UiaVariantValue::INT(number) => Some(number == 0),
            _ => None,
        }
    }

    /// UIA classification of the element that currently owns keyboard focus.
    /// `Some(true)` means the foreground legitimately owns Space (editable text,
    /// password field, or an interactive control activated by Space).
    fn focused_element_owns_space(automation: &UIAutomation) -> Option<bool> {
        let element = automation.get_focused_element().ok()?;
        if prop_bool(&element, UIProperty::IsPassword) == Some(true) {
            return Some(true);
        }
        match element.get_control_type().ok() {
            Some(ControlType::Edit) | Some(ControlType::Spinner) => Some(true),
            Some(ControlType::ComboBox) => {
                let editable_pattern = prop_bool(&element, UIProperty::IsTextPatternAvailable)
                    .unwrap_or(false)
                    || prop_bool(&element, UIProperty::IsValuePatternAvailable).unwrap_or(false);
                let read_only = prop_bool(&element, UIProperty::ValueIsReadOnly).unwrap_or(false);
                Some(editable_pattern && !read_only)
            }
            Some(ControlType::Document) => {
                // Word / Electron editors (VS Code, Chrome contenteditable) expose
                // their editing surface as Document; read-only PDF viewers do too.
                if let Some(editable) = text_pattern_editable(&element) {
                    return Some(editable);
                }
                if prop_bool(&element, UIProperty::IsValuePatternAvailable) == Some(true) {
                    return Some(prop_bool(&element, UIProperty::ValueIsReadOnly) == Some(false));
                }
                // No inspectable read-only attribute: conservative — an editable
                // surface is costlier to mis-hijack than a missed ink trigger.
                Some(true)
            }
            // Space activates the focused control — that key belongs to the
            // foreground app, never to ink.
            Some(
                ControlType::Button
                | ControlType::CheckBox
                | ControlType::RadioButton
                | ControlType::Hyperlink
                | ControlType::MenuItem
                | ControlType::ListItem
                | ControlType::TabItem
                | ControlType::TreeItem
                | ControlType::Slider
                | ControlType::DataItem,
            ) => Some(true),
            _ => {
                // Custom controls with self-drawn carets (WeChat input, custom
                // editors): a writable ValuePattern or an editable TextPattern is
                // positive evidence of a text control.
                let value_available =
                    prop_bool(&element, UIProperty::IsValuePatternAvailable) == Some(true);
                if value_available && prop_bool(&element, UIProperty::ValueIsReadOnly) == Some(false) {
                    return Some(true);
                }
                if prop_bool(&element, UIProperty::IsTextPatternAvailable) == Some(true) {
                    if let Some(editable) = text_pattern_editable(&element) {
                        return Some(editable);
                    }
                    return Some(true);
                }
                Some(false)
            }
        }
    }

    /// Legacy fallback: a blinking system caret in the foreground thread is
    /// positive evidence of an editable text field (covers classic Win32 edits
    /// where UIA is unavailable). `None` = probe failed.
    fn system_caret_visible() -> Option<bool> {
        use windows::Win32::UI::WindowsAndMessaging::{
            GetForegroundWindow, GetGUIThreadInfo, GetWindowThreadProcessId, GUITHREADINFO,
            GUI_CARETBLINKING,
        };
        unsafe {
            let foreground = GetForegroundWindow();
            if foreground.0.is_null() {
                return None;
            }
            let thread = GetWindowThreadProcessId(foreground, None);
            if thread == 0 {
                return None;
            }
            let mut info = GUITHREADINFO {
                cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
                ..Default::default()
            };
            if GetGUIThreadInfo(thread, &mut info).is_err() {
                return None;
            }
            Some((info.flags.0 & GUI_CARETBLINKING.0) != 0 && !info.hwndCaret.0.is_null())
        }
    }

    fn with_uia<T>(f: impl FnOnce(&UIAutomation) -> T) -> Option<T> {
        FOCUS_UIA.with(|cell| {
            // try_borrow: a re-entrant WinEvent callback must never panic the
            // watcher thread; it simply falls back to the caret probe.
            let mut borrow = cell.try_borrow_mut().ok()?;
            if borrow.is_none() {
                // UIAutomation::new() initializes COM (MTA) for this watcher thread.
                *borrow = UIAutomation::new().ok();
            }
            borrow.as_ref().map(f)
        })
    }

    pub(super) fn refresh_focus_editable() {
        use windows::Win32::System::Threading::GetCurrentProcessId;
        use windows::Win32::UI::WindowsAndMessaging::{
            GetForegroundWindow, GetWindowThreadProcessId,
        };
        let foreground_before = unsafe { GetForegroundWindow() };
        if foreground_before.0.is_null() {
            FOCUS_IS_EDITABLE.store(true, Ordering::Release);
            return;
        }
        let mut pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(foreground_before, Some(&mut pid as *mut u32));
            if pid == GetCurrentProcessId() {
                // Our own non-activating overlay / host shell is never a typing
                // target — Space must keep flowing to whatever the user was doing.
                FOCUS_IS_EDITABLE.store(true, Ordering::Release);
                return;
            }
        }
        let uia = with_uia(|automation| focused_element_owns_space(automation)).flatten();
        let caret = system_caret_visible();
        // If the foreground switched while UIA was probing, drop the stale answer;
        // the queued foreground event will refresh again.
        let foreground_after = unsafe { GetForegroundWindow() };
        if foreground_after != foreground_before {
            return;
        }
        let editable = match (uia, caret) {
            (Some(true), _) | (_, Some(true)) => true,
            (Some(false), _) | (None, Some(false)) => false,
            (None, None) => true,
        };
        if editable != FOCUS_IS_EDITABLE.load(Ordering::Relaxed) {
            tracing::debug!(editable, "foreground keyboard ownership changed");
        }
        FOCUS_IS_EDITABLE.store(editable, Ordering::Release);
    }

    unsafe extern "system" fn win_event_proc(
        _hook: windows::Win32::UI::Accessibility::HWINEVENTHOOK,
        event: u32,
        _hwnd: windows::Win32::Foundation::HWND,
        _id_object: i32,
        _id_child: i32,
        _id_event_thread: u32,
        _dwm_event_time: u32,
    ) {
        use windows::Win32::UI::WindowsAndMessaging::{EVENT_OBJECT_FOCUS, EVENT_SYSTEM_FOREGROUND};
        if event == EVENT_SYSTEM_FOREGROUND || event == EVENT_OBJECT_FOCUS {
            refresh_focus_editable();
        }
    }

    pub(super) unsafe fn focus_watch_thread_main() {
        use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent};
        use windows::Win32::UI::WindowsAndMessaging::{
            DispatchMessageW, GetMessageW, PeekMessageW, TranslateMessage, EVENT_OBJECT_FOCUS,
            EVENT_SYSTEM_FOREGROUND, MSG, PM_NOREMOVE, WINEVENT_OUTOFCONTEXT,
            WINEVENT_SKIPOWNPROCESS,
        };
        // Create this thread's message queue before publishing anything so
        // cross-thread posts and WinEvent delivery have a queue to land on.
        let mut queue_msg = MSG::default();
        let _ = PeekMessageW(&mut queue_msg, None, 0, 0, PM_NOREMOVE);
        refresh_focus_editable();
        let flags = WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS;
        let foreground_hook = SetWinEventHook(
            EVENT_SYSTEM_FOREGROUND,
            EVENT_SYSTEM_FOREGROUND,
            None,
            Some(win_event_proc),
            0,
            0,
            flags,
        );
        let focus_hook = SetWinEventHook(
            EVENT_OBJECT_FOCUS,
            EVENT_OBJECT_FOCUS,
            None,
            Some(win_event_proc),
            0,
            0,
            flags,
        );
        let mut message = MSG::default();
        while GetMessageW(&mut message, None, 0, 0).0 > 0 {
            let _ = TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        if !foreground_hook.0.is_null() {
            let _ = UnhookWinEvent(foreground_hook);
        }
        if !focus_hook.0.is_null() {
            let _ = UnhookWinEvent(focus_hook);
        }
    }
}

#[cfg(windows)]
use focus_watch::focus_watch_thread_main;

// ---------------------------------------------------------------------------
// Activation and key forwarding
// ---------------------------------------------------------------------------

/// Foreground host HWND for anchor context (issue #96). Context only: this probe
/// never activates or focuses a window; `None` serializes as JSON null.
#[cfg(windows)]
fn foreground_host_hwnd() -> Option<isize> {
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    let hwnd = unsafe { GetForegroundWindow() };
    if hwnd.0.is_null() {
        None
    } else {
        Some(hwnd.0 as isize)
    }
}

#[cfg(not(windows))]
fn foreground_host_hwnd() -> Option<isize> {
    None
}

/// Build the page's `ink_activate` message (issue #96): x/y stay page-space
/// physical pixels (virtual origin subtracted), plus the resolved submit-key
/// and trigger-mode policies and the foreground host HWND for anchor context.
fn ink_activate_message(
    x: i32,
    y: i32,
    origin: (i32, i32),
    submit_key: &str,
    trigger_mode: &str,
    host_hwnd: Option<isize>,
) -> serde_json::Value {
    serde_json::json!({
        "kind": "ink_activate",
        "x": x.saturating_sub(origin.0),
        "y": y.saturating_sub(origin.1),
        "submitKey": submit_key,
        "triggerMode": trigger_mode,
        "hostHwnd": host_hwnd,
    })
}

/// Activate ink at the cursor position (physical screen coordinates): record the
/// window-region reservation, convert to page-space coordinates, then notify the
/// host page.
#[cfg(windows)]
pub fn ink_activate_at(x: i32, y: i32) {
    ink_set_active(true);
    ink_note_point(x, y);
    crate::overlay::request_repaint();
    // The host page positions ink blocks in virtual-desktop-relative physical
    // pixels (same space as layout_sync rects): subtract the virtual desktop
    // origin so negative-origin secondary monitors don't place blocks offscreen.
    let (vx, vy, _, _) = virtual_desktop();
    let message = ink_activate_message(
        x,
        y,
        (vx, vy),
        crate::input_preemption::ink_submit_key_wire(),
        crate::input_preemption::ink_trigger_mode_wire(),
        foreground_host_hwnd(),
    );
    crate::webview2_layer::queue_json(message.to_string());
    // A modifier held before activation predates the page's key tracking: push
    // the real Shift state right after the activation message (FIFO outbox).
    force_report_shift();
}

#[cfg(windows)]
fn async_key_down(vk: i32) -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    unsafe { (GetAsyncKeyState(vk) as u16 & 0x8000) != 0 }
}

/// Real-time Ctrl snapshot attached to every `ink_key` message (issue #96):
/// mirrors the host page's optional `message.ctrl` hint so Ctrl held across
/// activation is seen on the first forwarded key. Generic + left/right VKs.
#[cfg(windows)]
fn ctrl_state_down() -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::{VK_CONTROL, VK_LCONTROL, VK_RCONTROL};
    async_key_down(VK_CONTROL.0 as i32)
        || async_key_down(VK_LCONTROL.0 as i32)
        || async_key_down(VK_RCONTROL.0 as i32)
}

/// Shift state for a key event, derived from the async key table rather than
/// from remembered VK 16 events (issue #98): custom-drawn editors ignore the
/// system caret and the host page may not have seen the Shift DOWN at all.
#[cfg(windows)]
fn shift_state_for(vk: u32, down: bool) -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::{VK_LSHIFT, VK_RSHIFT, VK_SHIFT};
    let lshift = VK_LSHIFT.0 as u32;
    let rshift = VK_RSHIFT.0 as u32;
    let generic = VK_SHIFT.0 as u32;
    if vk == lshift || vk == rshift || vk == generic {
        if down {
            return true;
        }
        // Releasing one Shift key: the other one may still be held. Do not trust
        // GetAsyncKeyState for the key being released (it may lag the event).
        return match vk {
            key if key == lshift => async_key_down(rshift as i32),
            key if key == rshift => async_key_down(lshift as i32),
            _ => async_key_down(lshift as i32) || async_key_down(rshift as i32),
        };
    }
    async_key_down(generic as i32)
        || async_key_down(lshift as i32)
        || async_key_down(rshift as i32)
}

/// Mirror the physical Shift state to the page as a synthetic VK 16 transition.
#[cfg(windows)]
fn report_shift(state: bool) {
    if INK_SHIFT_REPORTED.swap(state, Ordering::Relaxed) != state {
        crate::webview2_layer::queue_json(
            serde_json::json!({
                "kind": "ink_key",
                "vk": 16u32,
                "down": state,
                "ctrl": ctrl_state_down(),
            })
            .to_string(),
        );
    }
}

/// Unconditional Shift sync used on activation (forces one VK 16 message).
#[cfg(windows)]
fn force_report_shift() {
    use windows::Win32::UI::Input::KeyboardAndMouse::{VK_LSHIFT, VK_RSHIFT, VK_SHIFT};
    let state = async_key_down(VK_SHIFT.0 as i32)
        || async_key_down(VK_LSHIFT.0 as i32)
        || async_key_down(VK_RSHIFT.0 as i32);
    INK_SHIFT_REPORTED.store(!state, Ordering::Relaxed);
    report_shift(state);
}

pub fn ink_forward_key(vk: u32, down: bool) {
    // Every forwarded key is keyboard activity for the idle TTL fuse.
    crate::claims::touch_ink();
    #[cfg(windows)]
    {
        const VK_SHIFT_GENERIC: u32 = 16;
        const VK_LSHIFT_CODE: u32 = 160;
        const VK_RSHIFT_CODE: u32 = 161;
        let is_shift_key = vk == VK_SHIFT_GENERIC || vk == VK_LSHIFT_CODE || vk == VK_RSHIFT_CODE;
        let shift = shift_state_for(vk, down);
        report_shift(shift);
        if is_shift_key {
            // Shift is conveyed as the synthetic VK 16 transition above; the
            // page keys off 16 and would treat 160/161 as unmapped.
            return;
        }
        crate::webview2_layer::queue_json(
            serde_json::json!({
                "kind": "ink_key",
                "vk": vk,
                "down": down,
                "shift": shift,
                "ctrl": ctrl_state_down(),
            })
            .to_string(),
        );
    }
    #[cfg(not(windows))]
    {
        crate::webview2_layer::queue_json(
            serde_json::json!({
                "kind": "ink_key",
                "vk": vk,
                "down": down,
                "ctrl": false,
            })
            .to_string(),
        );
    }
}

pub fn ink_deactivate() {
    ink_set_active(false);
    crate::webview2_layer::queue_static_json(INK_DEACTIVATE_JSON);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn anchor_distance_threshold_is_inclusive_at_limit() {
        assert!(!anchor_distance_exceeded((100, 100), (100, 100), 48));
        assert!(!anchor_distance_exceeded((100, 100), (148, 100), 48));
        assert!(anchor_distance_exceeded((100, 100), (149, 100), 48));
        assert!(anchor_distance_exceeded((100, 100), (100, 40), 48));
        // Negative coordinates (secondary monitor left of the primary).
        assert!(anchor_distance_exceeded((-800, 100), (-700, 100), 48));
    }

    #[test]
    fn ink_region_scales_past_old_hard_clip() {
        let (left, top, width, height) = ink_region_rect_for(300, 200, 1920);
        assert_eq!(left, 300 - INK_REGION_PAD_LEFT);
        assert_eq!(top, 200 - INK_REGION_PAD_TOP);
        assert_eq!(width, 1920 - left);
        assert!(width > 560, "the old fixed 560 px clip must be gone");
        assert!(height >= 44, "region must leave room for the ink shadow");
        // An anchor at the right edge still gets a usable minimum reservation.
        let (_, _, width, _) = ink_region_rect_for(1910, 100, 1920);
        assert_eq!(width, INK_MIN_REGION_WIDTH);
    }

    #[test]
    fn anchors_open_a_new_block_only_after_moving_away() {
        let _guard = crate::claims::test_guard();
        let _ = ink_clear_points();
        assert!(ink_should_open_anchor(0, 0), "no anchor yet → open the first");
        ink_note_point(0, 0);
        assert!(!ink_should_open_anchor(20, 10));
        assert!(ink_should_open_anchor(200, 10));
        ink_note_point(200, 10);
        // The threshold is relative to the newest anchor, not the first one.
        assert!(!ink_should_open_anchor(220, 10));
        assert!(ink_should_open_anchor(20, 10));
        let _ = ink_clear_points();
        assert!(ink_region_rects().is_empty());
    }

    #[test]
    fn ink_region_rects_follow_anchors_and_clear() {
        let _guard = crate::claims::test_guard();
        let _ = ink_clear_points();
        ink_note_point(300, 200);
        let rects = ink_region_rects();
        assert_eq!(rects.len(), 1);
        assert!(rects[0].2 > 560);
        ink_note_point(310, 230);
        assert_eq!(ink_region_rects().len(), 2);
        ink_clear_points();
        assert!(ink_region_rects().is_empty());
    }

    #[test]
    fn deactivate_clears_points_and_ttl_reap_releases_the_grab() {
        let _guard = crate::claims::test_guard();
        crate::claims::debug_reset();
        let _ = ink_clear_points();
        ink_note_point(50, 60);
        ink_set_active(true);
        assert!(ink_active());
        assert!(!ink_region_rects().is_empty());
        ink_set_active(false);
        assert!(ink_region_rects().is_empty(), "deactivate must drop reservations");
        assert!(!ink_active());

        // Idle TTL fuse: stale claim is reaped through the same cleanup path.
        ink_note_point(80, 90);
        ink_set_active(true);
        crate::claims::debug_backdate_ink(INK_IDLE_TTL_MS + 1);
        assert!(!ink_active(), "idle ink grab must expire");
        assert!(ink_region_rects().is_empty(), "TTL reap must drop reservations");
        crate::claims::debug_reset();
    }

    #[test]
    fn ink_activate_message_carries_policy_fields_and_host_hwnd() {
        let msg = ink_activate_message(
            -500,
            321,
            (-800, 0),
            "ctrl_enter",
            "space_on_non_editable",
            Some(0x1234),
        );
        assert_eq!(msg["kind"], "ink_activate");
        assert_eq!(msg["x"].as_i64(), Some(300), "x stays page-space physical");
        assert_eq!(msg["y"].as_i64(), Some(321));
        assert_eq!(msg["submitKey"], "ctrl_enter");
        assert_eq!(msg["triggerMode"], "space_on_non_editable");
        assert_eq!(msg["hostHwnd"].as_i64(), Some(0x1234));

        let unknown_host = ink_activate_message(10, 20, (0, 0), "enter", "double_space", None);
        assert_eq!(unknown_host["submitKey"], "enter");
        assert_eq!(unknown_host["triggerMode"], "double_space");
        assert!(
            unknown_host["hostHwnd"].is_null(),
            "unknown HWND is a harmless null"
        );
        assert_eq!(unknown_host["x"].as_i64(), Some(10));
        assert_eq!(unknown_host["y"].as_i64(), Some(20));
    }
}
