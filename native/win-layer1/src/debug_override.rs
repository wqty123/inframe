//! Debug-build-only verification overrides (zero-intrusion testing red line).
//!
//! Validating foreground/cursor-dependent behavior used to require real
//! SetForegroundWindow/SetCursorPos calls that ripped focus and the mouse away from
//! the user. These overrides change only the DAEMON'S VIEW of the world — the user's
//! real foreground and cursor never move. Release builds never expose the setters.

#[cfg(windows)]
use std::sync::atomic::{AtomicIsize, AtomicU64, Ordering};

#[cfg(windows)]
static DEBUG_FOREGROUND_OVERRIDE: AtomicIsize = AtomicIsize::new(0);
#[cfg(windows)]
static DEBUG_CURSOR_OVERRIDE: AtomicU64 = AtomicU64::new(0);
/// Separate presence flag: `(-1, -1)` is a legal physical coordinate on multi-monitor
/// layouts (secondary display above/left of the primary) yet packs to u64::MAX, so the
/// packed value alone cannot distinguish set/unset (issue #80).
#[cfg(windows)]
static DEBUG_CURSOR_SET: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(windows)]
pub fn set_foreground_override(hwnd: Option<isize>) {
    DEBUG_FOREGROUND_OVERRIDE.store(hwnd.unwrap_or(0), Ordering::Relaxed);
}

#[cfg(windows)]
pub fn foreground_override() -> Option<isize> {
    let value = DEBUG_FOREGROUND_OVERRIDE.load(Ordering::Relaxed);
    if value == 0 { None } else { Some(value) }
}

#[cfg(windows)]
pub fn set_cursor_override(pos: Option<(i32, i32)>) {
    match pos {
        Some((x, y)) => {
            let packed = ((x as u32 as u64) << 32) | (y as u32 as u64);
            DEBUG_CURSOR_OVERRIDE.store(packed, Ordering::Relaxed);
            DEBUG_CURSOR_SET.store(true, Ordering::Relaxed);
        }
        None => DEBUG_CURSOR_SET.store(false, Ordering::Relaxed),
    }
}

#[cfg(windows)]
pub fn cursor_override() -> Option<(i32, i32)> {
    if !DEBUG_CURSOR_SET.load(Ordering::Relaxed) {
        return None;
    }
    let packed = DEBUG_CURSOR_OVERRIDE.load(Ordering::Relaxed);
    {
        Some(((packed >> 32) as u32 as i32, (packed & 0xffff_ffff) as u32 as i32))
    }
}

#[cfg(not(windows))]
pub fn set_foreground_override(_hwnd: Option<isize>) {}
#[cfg(not(windows))]
pub fn foreground_override() -> Option<isize> { None }
#[cfg(not(windows))]
pub fn set_cursor_override(_pos: Option<(i32, i32)>) {}
#[cfg(not(windows))]
pub fn cursor_override() -> Option<(i32, i32)> { None }
