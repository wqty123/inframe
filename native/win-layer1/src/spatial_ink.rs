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
//!   the fixed 560×44 window-region clip is gone and each anchor's reservation is
//!   sized to its current line text width plus a 120 px predictive buffer, then
//!   clamped to the virtual desktop (room for the ink shadow is kept).
//!
//! Chinese IME plan (issue #98, tracked, not in v1): there is no WebView2
//! keyboard-injection escape hatch to build on. `ICoreWebView2CompositionController3`
//! is the pointer/mouse/drag-drop input interface — it has `SendMouseInput` /
//! `SendPointerInput` and **no** `SendKeyboardInput`; keyboard focus cannot be
//! handed to the composition controller. Pinyin composition therefore needs the
//! native TSF route: a COM `ITfThreadMgr`/`ITfUIElementSink` implementation
//! (with `ITextStoreACP` support as needed) tracks the composition and feeds its
//! rectangle through `SetCompositionWindow` relative to the overlay HWND, while
//! the hook keeps swallowing VK_PROCESSKEY and lets that TSF client own the
//! composition. Until then ASCII text is typed directly; non-ASCII text is pasted
//! via the runtime, never half-composed.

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
/// around the anchor sized to its current line estimate plus the predictive
/// buffer (ink is single-line and grows rightward); submit/deactivate/TTL clears
/// the set.
static INK_POINTS: std::sync::Mutex<Vec<InkAnchor>> = std::sync::Mutex::new(Vec::new());

/// One open ink block anchor plus the estimated width of its current line.
/// The host page owns the real text buffer; the native side only tracks the
/// advances it forwards (see `ink_track_line_width`) so the window region can
/// stay small while the page text grows.
#[derive(Debug)]
struct InkAnchor {
    x: i32,
    y: i32,
    /// Estimated physical-pixel advance of every character on the current line.
    line_advances: Vec<i32>,
}

impl InkAnchor {
    fn new(x: i32, y: i32) -> Self {
        Self {
            x,
            y,
            line_advances: Vec::new(),
        }
    }

    fn line_text_width_px(&self) -> i32 {
        self.line_advances
            .iter()
            .fold(0i32, |sum, &advance| sum.saturating_add(advance))
    }
}

const MAX_INK_ANCHORS: usize = 64;
/// Moving the pointer farther than this from the newest anchor lets the next
/// Space open another anchor instead of typing a space (issue #98).
pub const INK_ANCHOR_DISTANCE_PX: i32 = 48;

// Window-region reservation geometry (issue #111/#132: the hard 560×44 clip cut
// off long ink strings and the text shadow, while reserving from each anchor to
// the virtual desktop's right edge kept a needlessly huge layered window alive).
// Width is now the current line's estimated text width plus a 120 px predictive
// buffer, clamped to the virtual desktop; height covers the 17 px glyph plus its
// 14 px shadow bloom and font scale.
const INK_REGION_PAD_LEFT: i32 = 16;
const INK_REGION_PAD_TOP: i32 = 20;
const INK_LINE_HEIGHT_PX: i32 = 64;
const INK_MIN_REGION_WIDTH: i32 = 96;
/// Look-ahead for the next few keystrokes so the region does not have to grow on
/// every forwarded key. Also the reservation of a freshly opened, empty block.
const INK_PREDICTIVE_BUFFER_PX: i32 = 120;
/// The host page stops accepting printable input after this many UTF-16 units.
const INK_MAX_TEXT_CHARS: usize = 500;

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

/// Width reserved for a line whose estimated text width is `line_text_width_px`:
/// the text plus the predictive buffer (at least the historical minimum), never
/// extending past `available_width_px`.
fn ink_region_width(line_text_width_px: i32, available_width_px: i32) -> i32 {
    let desired = line_text_width_px
        .max(0)
        .saturating_add(INK_PREDICTIVE_BUFFER_PX)
        .max(INK_MIN_REGION_WIDTH);
    desired.min(available_width_px.max(0))
}

fn ink_region_rect_for(
    x: i32,
    y: i32,
    virtual_left: i32,
    virtual_top: i32,
    virtual_right: i32,
    virtual_bottom: i32,
    line_text_width_px: i32,
) -> (i32, i32, i32, i32) {
    let left = x.saturating_sub(INK_REGION_PAD_LEFT).max(virtual_left);
    let top = y.saturating_sub(INK_REGION_PAD_TOP).max(virtual_top);
    let available_width = virtual_right.saturating_sub(left);
    let available_height = virtual_bottom.saturating_sub(top).max(0);
    (
        left,
        top,
        ink_region_width(line_text_width_px, available_width),
        INK_LINE_HEIGHT_PX.min(available_height),
    )
}

pub fn ink_region_rects() -> Vec<(i32, i32, i32, i32)> {
    let (vx, vy, vw, vh) = virtual_desktop();
    let virtual_right = vx.saturating_add(vw);
    let virtual_bottom = vy.saturating_add(vh);
    INK_POINTS
        .lock()
        .map(|pts| {
            pts.iter()
                .map(|anchor| {
                    ink_region_rect_for(
                        anchor.x,
                        anchor.y,
                        vx,
                        vy,
                        virtual_right,
                        virtual_bottom,
                        anchor.line_text_width_px(),
                    )
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Screen-space composition rect for the newest ink anchor (issue #132): the
/// future TSF/IME adapter feeds this to `ime_candidate::CandidateWindowTracker`
/// as the composition rect. It is the same clamped `ink_region_rect_for`
/// geometry as the anchor's window-region reservation, so long lines and
/// negative-origin monitors stay consistent. `None` while no ink block is open.
pub fn ink_composition_screen_rect() -> Option<(i32, i32, i32, i32)> {
    let (vx, vy, vw, vh) = virtual_desktop();
    let pts = INK_POINTS.lock().ok()?;
    let anchor = pts.last()?;
    Some(ink_region_rect_for(
        anchor.x,
        anchor.y,
        vx,
        vy,
        vx.saturating_add(vw),
        vy.saturating_add(vh),
        anchor.line_text_width_px(),
    ))
}

fn ink_note_point(x: i32, y: i32) {
    if let Ok(mut pts) = INK_POINTS.lock() {
        if pts.len() >= MAX_INK_ANCHORS {
            pts.remove(0);
        }
        pts.push(InkAnchor::new(x, y));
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

/// Translate a forwarded VK into the printable ASCII character the host page
/// appends (`None` for editing/navigation keys). Mirrors `vkToChar` in host.js.
fn ink_vk_char(vk: u32, shift: bool) -> Option<char> {
    if (65..=90).contains(&vk) {
        let base = vk as u8;
        return Some((if shift { base } else { base + 32 }) as char);
    }
    if (48..=57).contains(&vk) {
        let shifted = [')', '!', '@', '#', '$', '%', '^', '&', '*', '('];
        return Some(if shift {
            shifted[(vk - 48) as usize]
        } else {
            (b'0' + (vk as u8 - 48)) as char
        });
    }
    if (96..=105).contains(&vk) {
        return Some((b'0' + (vk as u8 - 96)) as char); // numpad digits
    }
    if vk == 32 {
        return Some(' ');
    }
    let pair = match vk {
        186 => (';', ':'),
        187 => ('=', '+'),
        188 => (',', '<'),
        189 => ('-', '_'),
        190 => ('.', '>'),
        191 => ('/', '?'),
        192 => ('`', '~'),
        219 => ('[', '{'),
        220 => ('\\', '|'),
        221 => (']', '}'),
        222 => ('\'', '"'),
        _ => return None,
    };
    Some(if shift { pair.1 } else { pair.0 })
}

/// Cheap advance-width estimate (physical pixels) for the 17 px ink font, with
/// headroom for the host's 1.5x font-scale setting. The host page owns the real
/// glyph metrics; the 120 px predictive buffer absorbs the error, and
/// over-estimating is the safe direction (a region that is too small would clip
/// ink text).
fn ink_char_advance_px(vk: u32, shift: bool) -> Option<i32> {
    let ch = ink_vk_char(vk, shift)?;
    Some(match ch {
        ' ' => 8,
        'i' | 'l' | 'I' | '1' | '!' | '.' | ',' | '\'' | '`' | ';' | ':' | '|' => 8,
        'W' | 'M' | 'w' | 'm' | '@' | '%' => 21,
        _ if ch.is_ascii_uppercase() => 16,
        _ => 14,
    })
}

/// Track the newest anchor's current-line width from a forwarded key. Mirrors
/// the host page's editing keys closely enough for window-region sizing:
/// Backspace pops the last advance, Enter starts a new line (or submits, which
/// clears the anchors via `ink_state` anyway), printable VKs append an advance.
fn ink_track_line_width(vk: u32, down: bool, shift: bool) {
    if !down {
        return;
    }
    let Ok(mut pts) = INK_POINTS.lock() else {
        return;
    };
    let Some(anchor) = pts.last_mut() else {
        return;
    };
    match vk {
        13 => anchor.line_advances.clear(),
        8 => {
            anchor.line_advances.pop();
        }
        _ => {
            if anchor.line_advances.len() < INK_MAX_TEXT_CHARS {
                if let Some(advance) = ink_char_advance_px(vk, shift) {
                    anchor.line_advances.push(advance);
                }
            }
        }
    }
}

/// Should a Space press while ink is active open a new anchor at the cursor?
/// Only after the pointer has moved away from the newest anchor by more than
/// `INK_ANCHOR_DISTANCE_PX` (issue #98 multi-point continuation).
pub fn ink_should_open_anchor(x: i32, y: i32) -> bool {
    let Ok(pts) = INK_POINTS.lock() else {
        return false;
    };
    let Some(last) = pts.last() else {
        return true;
    };
    anchor_distance_exceeded((last.x, last.y), (x, y), INK_ANCHOR_DISTANCE_PX)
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

/// Conservative Space-ownership decision for a focused `ControlType::Document`.
/// Each argument is an independent UIA probe where `None` means the attribute
/// (or the whole pattern) was unavailable. Only explicit read-only evidence, or
/// a TextPattern that explicitly reports editable/read-only, settles the answer;
/// missing read-only attributes keep Space with the foreground rather than risk
/// hijacking an editor whose attributes are not exposed.
fn document_owns_space(
    text_pattern_editable: Option<bool>,
    value_pattern_available: Option<bool>,
    value_is_read_only: Option<bool>,
) -> bool {
    if let Some(editable) = text_pattern_editable {
        return editable;
    }
    if value_pattern_available == Some(true) {
        // A ValuePattern is only positive evidence when it is explicitly not
        // read-only. `ValueIsReadOnly == None` must not be treated as writable.
        return value_is_read_only != Some(true);
    }
    // No inspectable read-only attribute: conservative — an editable surface is
    // costlier to mis-hijack than a missed ink trigger.
    true
}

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
                Some(document_owns_space(
                    text_pattern_editable(&element),
                    prop_bool(&element, UIProperty::IsValuePatternAvailable),
                    prop_bool(&element, UIProperty::ValueIsReadOnly),
                ))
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
        ink_track_line_width(vk, down, shift);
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
        ink_track_line_width(vk, down, false);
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
    fn ink_region_width_uses_line_width_plus_predictive_buffer() {
        let rect = |x, y, text_width| ink_region_rect_for(x, y, 0, 0, 1920, 1080, text_width);

        // An empty line reserves only the predictive buffer, not the whole desktop.
        let (left, top, width, height) = rect(300, 200, 0);
        assert_eq!(left, 300 - INK_REGION_PAD_LEFT);
        assert_eq!(top, 200 - INK_REGION_PAD_TOP);
        assert_eq!(width, INK_PREDICTIVE_BUFFER_PX);
        assert_eq!(height, INK_LINE_HEIGHT_PX);

        // Width follows the current line's text width plus the 120 px buffer.
        assert_eq!(rect(300, 200, 40).2, 40 + INK_PREDICTIVE_BUFFER_PX);
        assert_eq!(rect(300, 200, 500).2, 500 + INK_PREDICTIVE_BUFFER_PX);
        assert!(
            rect(300, 200, 500).2 > 560,
            "the old fixed 560 px clip must be gone"
        );
        assert!(height >= 44, "region must leave room for the ink shadow");

        // Clamped to the virtual right edge (left = 1910 - 16, only 26 px remain).
        let (_, _, at_right, _) = rect(1910, 100, 500);
        assert_eq!(at_right, 1920 - (1910 - INK_REGION_PAD_LEFT));

        // Saturation and negative requested widths cannot overflow the clamp.
        assert_eq!(rect(300, 200, i32::MAX).2, 1920 - (300 - INK_REGION_PAD_LEFT));
        assert_eq!(rect(300, 200, -50).2, INK_PREDICTIVE_BUFFER_PX);

        // The left edge clamps to a negative-origin secondary virtual desktop.
        let (left, _, width, _) = ink_region_rect_for(-1910, 100, -1920, 0, 0, 1080, 0);
        assert_eq!(left, -1920);
        assert_eq!(width, INK_PREDICTIVE_BUFFER_PX);

        // ...and the height clamps to the virtual bottom.
        let (_, top, _, height) = rect(300, 1070, 0);
        assert_eq!(top, 1050);
        assert_eq!(height, 30);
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
        assert_eq!(rects[0].2, INK_PREDICTIVE_BUFFER_PX);
        for _ in 0..60 {
            ink_track_line_width(65, true, false); // 'a'
        }
        assert!(ink_region_rects()[0].2 > 560, "long lines outgrow the old clip");
        ink_note_point(310, 230);
        let rects = ink_region_rects();
        assert_eq!(rects.len(), 2);
        assert_eq!(rects[1].2, INK_PREDICTIVE_BUFFER_PX, "new anchor starts empty");
        ink_clear_points();
        assert!(ink_region_rects().is_empty());
    }

    #[test]
    fn line_width_tracker_handles_typing_backspace_and_newline() {
        let _guard = crate::claims::test_guard();
        let _ = ink_clear_points();
        ink_note_point(300, 200);
        ink_track_line_width(65, true, false); // a
        ink_track_line_width(66, true, false); // b
        let a = ink_char_advance_px(65, false).unwrap();
        let b = ink_char_advance_px(66, false).unwrap();
        assert_eq!(ink_region_rects()[0].2, a + b + INK_PREDICTIVE_BUFFER_PX);
        // Key-up never changes the width; Backspace removes the last glyph.
        ink_track_line_width(67, false, false);
        assert_eq!(ink_region_rects()[0].2, a + b + INK_PREDICTIVE_BUFFER_PX);
        ink_track_line_width(8, true, false);
        assert_eq!(ink_region_rects()[0].2, a + INK_PREDICTIVE_BUFFER_PX);
        // Enter either submits or starts a new line: the current line is empty.
        ink_track_line_width(13, true, false);
        assert_eq!(ink_region_rects()[0].2, INK_PREDICTIVE_BUFFER_PX);
        // Unsupported navigation keys are ignored.
        ink_track_line_width(37, true, false);
        assert_eq!(ink_region_rects()[0].2, INK_PREDICTIVE_BUFFER_PX);
        let _ = ink_clear_points();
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

    #[test]
    fn document_missing_readonly_attributes_stay_conservative() {
        // TextPattern that explicitly reports read-only: Space belongs to the foreground.
        assert!(!document_owns_space(Some(false), None, None));
        assert!(document_owns_space(Some(true), None, None));

        // Document with a ValuePattern but no readable ValueIsReadOnly attribute:
        // missing evidence stays conservative (never hijack an unknown editor).
        assert!(document_owns_space(None, Some(true), None));
        assert!(document_owns_space(None, Some(true), Some(false)));
        assert!(!document_owns_space(None, Some(true), Some(true)));

        // No pattern/read-only evidence at all is also conservative true.
        assert!(document_owns_space(None, Some(false), None));
        assert!(document_owns_space(None, None, None));
    }

    #[test]
    fn composition_screen_rect_tracks_the_newest_anchor_region() {
        let _guard = crate::claims::test_guard();
        let _ = ink_clear_points();
        assert!(ink_composition_screen_rect().is_none());

        ink_note_point(300, 200);
        assert_eq!(ink_composition_screen_rect(), Some(ink_region_rects()[0]));
        ink_note_point(310, 230);
        let rects = ink_region_rects();
        assert_eq!(ink_composition_screen_rect(), rects.last().copied(), "newest anchor wins");

        ink_track_line_width(65, true, false); // 'a'
        let rects = ink_region_rects();
        assert_eq!(ink_composition_screen_rect(), rects.last().copied(), "line width is reflected");
        let _ = ink_clear_points();
        assert!(ink_composition_screen_rect().is_none());
    }
}
