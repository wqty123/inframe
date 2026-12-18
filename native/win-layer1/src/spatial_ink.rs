//! Spatial ink typing (issue #96): frameless anywhere-typing. Space pressed while
//! the cursor rests over a non-editable surface opens a transparent ink block at the
//! cursor — zero dialog chrome, zero focus change. Additional Space presses on other
//! spots open further blocks; Enter submits all uncommitted anchors as one structured
//! spatialInkPrompt; Esc undoes the last block.
//!
//! v1 input delivery: keys are forwarded to the L1 host page as JSON and the page
//! maintains the text buffers (ASCII printable + editing keys). System IME
//! composition requires ICoreWebView2CompositionController3::SendKeyboardInput,
//! which the vendored webview2-com 0.39 crate does not expose — tracked as the
//! Chinese-IME upgrade path.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

/// True while at least one uncommitted ink block exists — all keystrokes then route
/// into the page instead of the underlying host.
static INK_ACTIVE: AtomicBool = AtomicBool::new(false);
/// Monotonic activation stamp for diagnostics/stale-state sweeps.
static INK_SINCE_MS: AtomicU64 = AtomicU64::new(0);

pub fn ink_active() -> bool {
    // Unified claim snapshot (issue #97): the hook reads ink state from the same
    // lock-free snapshot as every other input claim.
    crate::claims::ink_active()
}

/// Active ink anchor points in physical screen coordinates (issue #96 window-region
/// fix): the overlay window is hard-clipped by SetWindowRgn to the union of patch
/// rects, so zero-chrome ink text outside any patch would be invisible no matter
/// how correctly the host page renders it. Each activation registers a generous
/// region reservation (text grows rightward from the caret); submit/deactivate
/// clears the set.
static INK_POINTS: std::sync::Mutex<Vec<(i32, i32)>> = std::sync::Mutex::new(Vec::new());

pub fn ink_region_rects() -> Vec<(i32, i32, i32, i32)> {
    INK_POINTS
        .lock()
        .map(|pts| pts.iter().map(|&(x, y)| (x - 4, y - 6, 560, 44)).collect())
        .unwrap_or_default()
}

fn ink_note_point(x: i32, y: i32) {
    if let Ok(mut pts) = INK_POINTS.lock() {
        if pts.len() < 32 {
            pts.push((x, y));
        }
    }
}

fn ink_clear_points() {
    if let Ok(mut pts) = INK_POINTS.lock() {
        pts.clear();
    }
}

pub fn ink_set_active(active: bool) {
    INK_ACTIVE.store(active, Ordering::Relaxed);
    INK_SINCE_MS.store(if active { crate::input_preemption::now_ms() } else { 0 }, Ordering::Relaxed);
    crate::claims::set_ink(active);
}

/// Fast editable-context probe (<1ms, hook-safe): the foreground thread owning a
/// visible system caret means a text control is live — space must pass through.
/// Conservative: any doubt resolves to editable (pass-through), never the reverse.
#[cfg(windows)]
pub fn foreground_is_text_editable() -> bool {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetGUIThreadInfo, GetWindowThreadProcessId, GUITHREADINFO,
        GUI_CARETBLINKING,
    };
    unsafe {
        let foreground = GetForegroundWindow();
        if foreground.0.is_null() {
            return true;
        }
        let thread = GetWindowThreadProcessId(foreground, None);
        if thread == 0 {
            return true;
        }
        let mut info = GUITHREADINFO {
            cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        if GetGUIThreadInfo(thread, &mut info).is_err() {
            return true;
        }
        // A blinking caret anywhere in the foreground thread means a live text field.
        if (info.flags.0 & GUI_CARETBLINKING.0) != 0 && !info.hwndCaret.0.is_null() {
            return true;
        }
        // UIA-level control-type check is NOT hook-safe (cross-process COM costs
        // milliseconds) — v1 treats caret-less foregrounds as non-editable. Hosts that
        // draw their own caret without the system caret (some browsers) can false-
        // positive the ink trigger; the Esc undo and double-check configuration
        // mitigate until the cached-UIA upgrade lands.
        false
    }
}

#[cfg(not(windows))]
pub fn foreground_is_text_editable() -> bool {
    true
}

/// Activate ink at the cursor position: sample the ambient color so the page can
/// pick contrast ink immediately, then notify the host page.
#[cfg(windows)]
pub fn ink_activate_at(x: i32, y: i32) {
    ink_set_active(true);
    ink_note_point(x, y);
    crate::overlay::request_repaint();
    crate::webview2_layer::queue_json(
        serde_json::json!({
            "kind": "ink_activate",
            "x": x,
            "y": y,
        })
        .to_string(),
    );
}

pub fn ink_forward_key(vk: u32, down: bool) {
    crate::webview2_layer::queue_json(
        serde_json::json!({
            "kind": "ink_key",
            "vk": vk,
            "down": down,
        })
        .to_string(),
    );
}

pub fn ink_deactivate() {
    ink_set_active(false);
    ink_clear_points();
    crate::overlay::request_repaint();
    crate::webview2_layer::queue_json(
        serde_json::json!({ "kind": "ink_deactivate" }).to_string(),
    );
}
