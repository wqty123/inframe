//! Debug-build-only verification overrides (zero-intrusion testing red line).
//!
//! Validating foreground/cursor-dependent behavior used to require real
//! SetForegroundWindow/SetCursorPos calls that ripped focus and the mouse away from
//! the user. These overrides change only the DAEMON'S VIEW of the world — the user's
//! real foreground and cursor never move. Release builds never expose the setters.
//!
//! Compile-time isolation (issues #100/#117): the override state, setters and getters
//! only exist in debug builds (`debug_assertions`). Release builds compile the no-op
//! stubs below, so no debug RPC or state can leak into production binaries.

#[cfg(all(windows, debug_assertions))]
use std::sync::atomic::{AtomicIsize, Ordering};
#[cfg(all(windows, debug_assertions))]
use std::sync::LazyLock;

#[cfg(all(windows, debug_assertions))]
static DEBUG_FOREGROUND_OVERRIDE: AtomicIsize = AtomicIsize::new(0);
/// Cursor override as a single atomic pointer to an immutable `(x, y)` pair
/// (issue #117). The previous packed-u64 + separate `SET` flag pair let a reader
/// observe the new presence flag with the stale packed value — on multi-monitor
/// layouts that tore to `(0, 0)` — or the flag cleared between the two loads. One
/// `ArcSwapOption` publication is atomic and never tears, and `None` is distinct
/// from the legal `(0, 0)`/`(-1, -1)` coordinates.
#[cfg(all(windows, debug_assertions))]
static DEBUG_CURSOR_OVERRIDE: LazyLock<arc_swap::ArcSwapOption<(i32, i32)>> =
    LazyLock::new(arc_swap::ArcSwapOption::empty);

#[cfg(all(windows, debug_assertions))]
pub fn set_foreground_override(hwnd: Option<isize>) {
    DEBUG_FOREGROUND_OVERRIDE.store(hwnd.unwrap_or(0), Ordering::Release);
}

#[cfg(all(windows, debug_assertions))]
pub fn foreground_override() -> Option<isize> {
    let value = DEBUG_FOREGROUND_OVERRIDE.load(Ordering::Acquire);
    if value == 0 { None } else { Some(value) }
}

#[cfg(all(windows, debug_assertions))]
pub fn set_cursor_override(pos: Option<(i32, i32)>) {
    DEBUG_CURSOR_OVERRIDE.store(pos.map(std::sync::Arc::new));
}

#[cfg(all(windows, debug_assertions))]
pub fn cursor_override() -> Option<(i32, i32)> {
    DEBUG_CURSOR_OVERRIDE.load().as_deref().copied()
}

#[cfg(not(all(windows, debug_assertions)))]
pub fn set_foreground_override(_hwnd: Option<isize>) {}
#[cfg(not(all(windows, debug_assertions)))]
pub fn foreground_override() -> Option<isize> { None }
#[cfg(not(all(windows, debug_assertions)))]
pub fn set_cursor_override(_pos: Option<(i32, i32)>) {}
#[cfg(not(all(windows, debug_assertions)))]
pub fn cursor_override() -> Option<(i32, i32)> { None }

#[cfg(all(test, all(windows, debug_assertions)))]
mod tests {
    use super::*;

    #[test]
    fn cursor_override_roundtrips_negative_and_zero_coordinates() {
        // `(-1, -1)` packs to u64::MAX and `(0, 0)` to 0 — both are legal physical
        // coordinates on multi-monitor layouts and must survive set/get.
        set_cursor_override(Some((-1, -1)));
        assert_eq!(cursor_override(), Some((-1, -1)));
        set_cursor_override(Some((0, 0)));
        assert_eq!(cursor_override(), Some((0, 0)));
        set_cursor_override(None);
        assert_eq!(cursor_override(), None);
    }

    #[test]
    fn foreground_override_roundtrips_and_treats_zero_as_unset() {
        set_foreground_override(Some(0x1234));
        assert_eq!(foreground_override(), Some(0x1234));
        set_foreground_override(None);
        assert_eq!(foreground_override(), None);
    }
}
