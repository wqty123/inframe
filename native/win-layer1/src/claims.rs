//! Unified input-claim snapshot (issue #97 item 1, modeled on margincue-relay's
//! `Down::Claims` contract): the default state of the world is **everything passes
//! through to the host untouched** — the daemon only ever *temporarily claims*
//! specific input (a hit rect, a swallowed click pair, a drag, the ink keyboard
//! grab) and every transient claim carries an epoch + TTL so a stuck writer can
//! never intercept input indefinitely.
//!
//! The low-level hooks read ONE lock-free snapshot (arc-swap, single atomic load)
//! instead of scattered atomics — preserves the zero-blocking red line while
//! giving every claim a consistent versioning/expiry model.
//!
//! Audit fixes (issue #100/#111/#125):
//! - `mutate()` is a real arc-swap RCU/CAS loop; the previous load-clone-store
//!   sequence silently lost concurrent updates (hook-side swallow vs IPC-side
//!   hit-region publish).
//! - Hit regions no longer silently vanish after 120 s. A static card that only
//!   reports on layout change used to lose its claim while still visible; claims
//!   now live until replaced/cleared (page update, disconnect cleanup, reset).
//! - Swallow + drag share one interaction TTL, renewed while a drag is moving.
//! - Swallow records its target (`SwallowTarget`) so only L1 WebView clicks get
//!   their paired `WM_LBUTTONUP` (514) replayed; L0 quiz clicks stay local.
//! - Pointer capture is tracked separately from the TTL'd snapshot so a held
//!   drag keeps owning the pointer and its UP is always paired.
//! - `ink_active()` has an idle TTL fuse: a crashed L1 page can never hold the
//!   keyboard forever.
//! - Drag moves renew through an allocation-free atomic heartbeat (issue #138):
//!   `renew_drag()` is a single store, not a snapshot clone/RCU publish.

use arc_swap::ArcSwap;
use serde::Serialize;
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, LazyLock};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HitRegionClaim {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    /// Which pipe client published this region ("runtime" when unattributed —
    /// the daemon currently serves a single control plane, but the field keeps
    /// the contract honest for the multi-client future).
    pub owner: &'static str,
}

/// What a swallowed left-button DOWN was for (issue #111). Only a click that
/// belongs to the L1 WebView may replay its paired UP (`WM_LBUTTONUP` / 514)
/// into the page; an L0 quiz click is consumed entirely — forwarding 514 there
/// injected an orphan button-up into WebView2.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SwallowTarget {
    #[default]
    None,
    L0Quiz,
    L1WebView,
}

impl SwallowTarget {
    fn to_u8(self) -> u8 {
        match self {
            SwallowTarget::None => 0,
            SwallowTarget::L0Quiz => 1,
            SwallowTarget::L1WebView => 2,
        }
    }

    fn from_u8(value: u8) -> Self {
        match value {
            1 => SwallowTarget::L0Quiz,
            2 => SwallowTarget::L1WebView,
            _ => SwallowTarget::None,
        }
    }

    pub fn is_l1_webview(self) -> bool {
        matches!(self, SwallowTarget::L1WebView)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimSnapshot {
    /// Monotonic epoch — bumped on every publish so readers can detect staleness.
    pub epoch: u64,
    /// Interactive L1 regions currently claiming pointer input.
    pub hit_regions: Vec<HitRegionClaim>,
    /// ms timestamp of the last swallowed click-down whose paired UP must also be
    /// swallowed (0 = no pending swallow). Expires after SWALLOW_TTL_MS.
    pub swallow_since_ms: u64,
    /// Which click target owns the pending swallow (issue #111).
    pub swallow_target: SwallowTarget,
    /// ms timestamp of the initial drag-relevant down inside a hit region
    /// (0 = no active drag). Later moves slide the TTL through the heartbeat;
    /// expires after DRAG_TTL_MS.
    pub drag_since_ms: u64,
    /// Spatial ink keyboard grab.
    pub ink_active: bool,
    pub ink_since_ms: u64,
}

impl Default for ClaimSnapshot {
    fn default() -> Self {
        Self {
            epoch: 0,
            hit_regions: Vec::new(),
            swallow_since_ms: 0,
            swallow_target: SwallowTarget::None,
            drag_since_ms: 0,
            ink_active: false,
            ink_since_ms: 0,
        }
    }
}

/// One lifecycle for every pointer-interaction claim (issue #125): the swallowed
/// click pair and the drag capture used to carry separate 2 s / 5 s TTLs, so a
/// drag could outlive its swallow (or vice versa) and leave the UP unpaired.
/// Both now share this TTL and are refreshed together while a drag is moving.
pub const INTERACTION_TTL_MS: u64 = 5_000;
/// A swallowed click pair must never outlive a stuck writer (issue #97): if the
/// UP never arrives the claim expires and the next UP passes through natively.
pub const SWALLOW_TTL_MS: u64 = INTERACTION_TTL_MS;
/// Drag capture likewise decays — a crashed page cannot hold the mouse hostage.
pub const DRAG_TTL_MS: u64 = INTERACTION_TTL_MS;
/// Idle fuse for the ink keyboard grab (issue #100/#125): a crashed or wedged L1
/// host page must never hold the keyboard forever. Every swallowed keystroke
/// refreshes the lock-free activity stamp (`touch_ink`); a grab with no keyboard
/// activity for this long is reaped by the hook (see `spatial_ink::ink_active`).
pub const INK_IDLE_TTL_MS: u64 = 15_000;

static SNAPSHOT: LazyLock<ArcSwap<ClaimSnapshot>> =
    LazyLock::new(|| ArcSwap::from_pointee(ClaimSnapshot::default()));

/// Lock-free keyboard-activity heartbeat for the ink grab (issue #100/#125).
/// Kept outside the snapshot so the hook's per-keystroke refresh is a single
/// atomic store (no allocation, no RCU retry).
static INK_ACTIVITY_MS: AtomicU64 = AtomicU64::new(0);

/// Lock-free drag-activity heartbeat (issue #138). The snapshot's
/// `drag_since_ms` is still written on the initial DOWN; while a drag moves,
/// `renew_drag` is a single store here (no ArcSwap clone/RCU at 125-1000 Hz).
/// Readers use the max of the snapshot stamp and this heartbeat so the
/// initial DOWN still arms the claim and the shared swallow TTL slides with it.
static DRAG_ACTIVITY_MS: AtomicU64 = AtomicU64::new(0);

/// Unpaired pointer-down capture (issue #125): independent from the TTL'd
/// snapshot so a still-held drag survives idle pauses and its paired UP always
/// arrives even if the snapshot TTL elapsed. Cleared by the paired UP, by any
/// unclaimed physical left-button down, or by disconnect cleanup; a lost UP
/// while L1 owns the pointer is self-healed from the physical button state.
static POINTER_CAPTURE: AtomicU8 = AtomicU8::new(0);

fn now() -> u64 {
    crate::input_preemption::now_ms()
}

/// Lock-free read for hook threads: one atomic load, no mutex, no allocation.
pub fn load() -> arc_swap::Guard<Arc<ClaimSnapshot>> {
    SNAPSHOT.load()
}

/// Copy-on-write mutation via arc-swap's RCU/CAS retry loop (issue #100): the
/// old load-clone-store sequence lost concurrent updates (a hook-side swallow
/// and an IPC-side hit-region publish overwrote each other). The closure may be
/// invoked more than once when another writer wins the race, so it must be
/// idempotent with respect to the snapshot it receives.
fn mutate(mut f: impl FnMut(&mut ClaimSnapshot)) {
    SNAPSHOT.rcu(|current| {
        let mut next = (**current).clone();
        f(&mut next);
        next.epoch = next.epoch.wrapping_add(1);
        Arc::new(next)
    });
}

pub fn replace_hit_regions(regions: Vec<HitRegionClaim>) {
    mutate(|s| s.hit_regions = regions.clone());
}

pub fn clear_hit_regions() {
    mutate(|s| s.hit_regions.clear());
}

pub fn note_swallow() {
    note_swallow_target(SwallowTarget::L1WebView);
}

/// Record a swallowed left-button DOWN and which layer consumed it (issue #111).
pub fn note_swallow_target(target: SwallowTarget) {
    let since = if target == SwallowTarget::None { 0 } else { now() };
    mutate(|s| {
        s.swallow_since_ms = since;
        s.swallow_target = target;
    });
}

pub fn clear_swallow() {
    mutate(|s| {
        s.swallow_since_ms = 0;
        s.swallow_target = SwallowTarget::None;
    });
}

fn fresh_swallow(snap: &ClaimSnapshot, at_ms: u64) -> SwallowTarget {
    if snap.swallow_target == SwallowTarget::None || snap.swallow_since_ms == 0 {
        return SwallowTarget::None;
    }
    // renew_drag() slides the paired swallow through the drag heartbeat (issue
    // #138) instead of rewriting both snapshot stamps on every mouse move.
    let last = snap.swallow_since_ms.max(DRAG_ACTIVITY_MS.load(Ordering::Acquire));
    if at_ms.saturating_sub(last) > SWALLOW_TTL_MS {
        return SwallowTarget::None;
    }
    snap.swallow_target
}

/// Atomically check-and-consume the pending swallow target (issue #111): the
/// hook's UP path learns whether this release belongs to L1 WebView (forward
/// 514), L0 quiz (swallow silently) or nobody (physical pass-through). A stale
/// claim past its TTL is dropped rather than consumed.
pub fn take_swallow_target() -> SwallowTarget {
    let at_ms = now();
    let mut taken = SwallowTarget::None;
    SNAPSHOT.rcu(|current| {
        let target = fresh_swallow(current, at_ms);
        if target == SwallowTarget::None && current.swallow_target == SwallowTarget::None {
            return Arc::clone(current);
        }
        taken = target;
        let mut next = (**current).clone();
        next.swallow_since_ms = 0;
        next.swallow_target = SwallowTarget::None;
        next.epoch = next.epoch.wrapping_add(1);
        Arc::new(next)
    });
    taken
}

/// Compatibility wrapper: true when a pending swallow (any target) was consumed.
pub fn take_swallow() -> bool {
    take_swallow_target() != SwallowTarget::None
}

pub fn note_drag() {
    let since = now();
    DRAG_ACTIVITY_MS.store(since, Ordering::Release);
    mutate(|s| s.drag_since_ms = since);
}

/// Sliding renewal while a drag is moving (issue #125): a long drag must not
/// hit the TTL; every move refreshes the drag and its paired L1 swallow so the
/// UP still forwards 514 to the page. Issue #138 makes this a single atomic
/// store: no snapshot clone, no allocation, no RCU retry on the hook's move
/// path. Readers see the heartbeat through `drag_active`/`fresh_swallow`.
pub fn renew_drag() {
    DRAG_ACTIVITY_MS.store(now(), Ordering::Release);
}

pub fn clear_drag() {
    // Reset the heartbeat as well as the published stamp: otherwise
    // max(snapshot = 0, heartbeat = recent) would resurrect the cleared drag.
    DRAG_ACTIVITY_MS.store(0, Ordering::Release);
    mutate(|s| s.drag_since_ms = 0);
    // Close the store-vs-publish race: a renewal that landed between those two
    // writes must not survive the clear either.
    DRAG_ACTIVITY_MS.store(0, Ordering::Release);
}

/// Record an unpaired pointer-down capture (issue #125). Lock-free on purpose:
/// the hook sets this on every swallowed left-button DOWN.
pub fn note_pointer_capture(target: SwallowTarget) {
    POINTER_CAPTURE.store(target.to_u8(), Ordering::Release);
}

pub fn pointer_captured() -> SwallowTarget {
    SwallowTarget::from_u8(POINTER_CAPTURE.load(Ordering::Acquire))
}

/// Consume the unpaired pointer-down capture on the paired UP.
pub fn take_pointer_capture() -> SwallowTarget {
    SwallowTarget::from_u8(POINTER_CAPTURE.swap(0, Ordering::AcqRel))
}

pub fn clear_pointer_capture() {
    POINTER_CAPTURE.store(0, Ordering::Release);
}

pub fn set_ink(active: bool) {
    let stamp = if active { now() } else { 0 };
    INK_ACTIVITY_MS.store(stamp, Ordering::Release);
    mutate(|s| {
        s.ink_active = active;
        s.ink_since_ms = stamp;
    });
}

/// Allocation-free ink heartbeat: refreshes the idle TTL for an already-active
/// grab. Called from the keyboard hook on every swallowed keystroke. A stale
/// (already expired) grab is never revived by a stray heartbeat.
pub fn touch_ink() {
    // Check the TTL-fused state, not the raw flag: an already-expired grab must
    // not be revived by a late keystroke.
    if ink_active() {
        INK_ACTIVITY_MS.store(now(), Ordering::Release);
    }
}

/// Hit test against the active L1 regions. No silent timer (issue #125): regions
/// stay claimed until the page replaces/clears them or the connection resets.
pub fn hit_test(x: i32, y: i32) -> bool {
    let snap = load();
    if snap.hit_regions.is_empty() {
        return false;
    }
    snap.hit_regions.iter().any(|r| {
        x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height
    })
}

/// Swallow state with TTL baked in — readers never need to know the constant.
pub fn swallow_pending() -> bool {
    fresh_swallow(&load(), now()) != SwallowTarget::None
}

pub fn swallow_since_ms() -> u64 {
    load().swallow_since_ms
}

fn fresh_drag(snap: &ClaimSnapshot, at_ms: u64) -> bool {
    let last = snap.drag_since_ms.max(DRAG_ACTIVITY_MS.load(Ordering::Acquire));
    last != 0 && at_ms.saturating_sub(last) <= DRAG_TTL_MS
}

pub fn drag_active() -> bool {
    fresh_drag(&load(), now())
}

/// Effective last drag activity: snapshot DOWN stamp or lock-free heartbeat.
pub fn drag_since_ms() -> u64 {
    let snap = load();
    snap.drag_since_ms.max(DRAG_ACTIVITY_MS.load(Ordering::Acquire))
}

/// Ink keyboard grab with an idle TTL fuse (issue #100/#125).
pub fn ink_active() -> bool {
    let snap = load();
    if !snap.ink_active {
        return false;
    }
    let last = snap.ink_since_ms.max(INK_ACTIVITY_MS.load(Ordering::Acquire));
    last != 0 && now().saturating_sub(last) <= INK_IDLE_TTL_MS
}

pub fn ink_since_ms() -> u64 {
    load().ink_since_ms.max(INK_ACTIVITY_MS.load(Ordering::Acquire))
}

#[cfg(test)]
pub(crate) fn test_guard() -> std::sync::MutexGuard<'static, ()> {
    static TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
pub(crate) fn debug_reset() {
    POINTER_CAPTURE.store(0, Ordering::Release);
    INK_ACTIVITY_MS.store(0, Ordering::Release);
    DRAG_ACTIVITY_MS.store(0, Ordering::Release);
    SNAPSHOT.store(Arc::new(ClaimSnapshot::default()));
}

#[cfg(test)]
pub(crate) fn debug_backdate_ink(age_ms: u64) {
    let stamp = now().saturating_sub(age_ms);
    INK_ACTIVITY_MS.store(stamp, Ordering::Release);
    mutate(|s| s.ink_since_ms = stamp);
}

/// Test-only backdate for the drag claim (issue #91): lets the lost-UP self-heal
/// and TTL-expiry paths be exercised deterministically without a 5 s sleep.
#[cfg(test)]
pub(crate) fn debug_backdate_drag(age_ms: u64) {
    let stamp = now().saturating_sub(age_ms);
    DRAG_ACTIVITY_MS.store(stamp, Ordering::Release);
    mutate(|s| s.drag_since_ms = stamp);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Thread-local allocation probe for the renew_drag fast-path test (issue
    /// #138). Only `cfg(test)` builds of this crate are wrapped; the counting
    /// allocator is a thin `System` pass-through.
    mod alloc_probe {
        use std::alloc::{GlobalAlloc, Layout, System};
        use std::cell::Cell;

        pub struct CountingAllocator;

        thread_local! {
            static ALLOCATIONS: Cell<usize> = const { Cell::new(0) };
        }

        unsafe impl GlobalAlloc for CountingAllocator {
            unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
                let _ = ALLOCATIONS.try_with(|n| n.set(n.get().wrapping_add(1)));
                unsafe { System.alloc(layout) }
            }

            unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
                unsafe { System.dealloc(ptr, layout) }
            }
        }

        #[global_allocator]
        static GLOBAL: CountingAllocator = CountingAllocator;

        /// Allocations made on THIS thread so far.
        pub fn allocations() -> usize {
            ALLOCATIONS.try_with(|n| n.get()).unwrap_or(0)
        }
    }

    fn guard() -> std::sync::MutexGuard<'static, ()> {
        let guard = test_guard();
        debug_reset();
        guard
    }

    fn region() -> HitRegionClaim {
        HitRegionClaim { x: 10, y: 20, width: 100, height: 50, owner: "test" }
    }

    #[test]
    fn hit_regions_do_not_silently_expire() {
        let _guard = guard();
        replace_hit_regions(vec![region()]);
        assert!(hit_test(50, 40));
        assert!(!hit_test(9, 40));
        // A static page that stops re-reporting keeps its claim: there is no timer.
        assert!(hit_test(50, 40));
        clear_hit_regions();
        assert!(!hit_test(50, 40));
    }

    #[test]
    fn swallow_target_is_consumed_once_and_expires() {
        let _guard = guard();
        note_swallow_target(SwallowTarget::L0Quiz);
        assert!(swallow_pending());
        assert_eq!(take_swallow_target(), SwallowTarget::L0Quiz);
        assert_eq!(take_swallow_target(), SwallowTarget::None);
        assert!(!swallow_pending());

        note_swallow_target(SwallowTarget::L1WebView);
        mutate(|s| s.swallow_since_ms = now().saturating_sub(SWALLOW_TTL_MS + 1));
        assert!(!swallow_pending(), "past-TTL swallow must not stay pending");
        assert_eq!(take_swallow_target(), SwallowTarget::None);
        assert_eq!(load().swallow_target, SwallowTarget::None);
    }

    #[test]
    fn pointer_capture_pairs_once_and_is_target_aware() {
        let _guard = guard();
        assert_eq!(pointer_captured(), SwallowTarget::None);
        note_pointer_capture(SwallowTarget::L0Quiz);
        assert_eq!(pointer_captured(), SwallowTarget::L0Quiz);
        assert_eq!(take_pointer_capture(), SwallowTarget::L0Quiz);
        assert_eq!(take_pointer_capture(), SwallowTarget::None);
        note_pointer_capture(SwallowTarget::L1WebView);
        assert!(pointer_captured().is_l1_webview());
        clear_pointer_capture();
        assert_eq!(pointer_captured(), SwallowTarget::None);
    }

    #[test]
    fn drag_and_swallow_share_one_ttl_and_renew_together() {
        let _guard = guard();
        assert_eq!(SWALLOW_TTL_MS, DRAG_TTL_MS);
        note_swallow_target(SwallowTarget::L1WebView);
        note_drag();
        debug_backdate_drag(DRAG_TTL_MS - 1);
        mutate(|s| s.swallow_since_ms = now().saturating_sub(SWALLOW_TTL_MS - 1));
        assert!(drag_active() && swallow_pending());
        let initial_stamp = load().drag_since_ms;
        let before = now();
        renew_drag();
        assert!(drag_since_ms() >= before, "drag must slide forward via the heartbeat");
        assert!(drag_active() && swallow_pending(), "paired swallow renews with the drag");
        let snap = load();
        assert_eq!(
            snap.drag_since_ms, initial_stamp,
            "renew_drag leaves the snapshot's DOWN stamp alone"
        );
    }

    #[test]
    fn concurrent_mutations_are_not_lost() {
        let _guard = guard();
        let barrier = Arc::new(std::sync::Barrier::new(4));
        let mut threads = Vec::new();
        for index in 0..4u8 {
            let barrier = barrier.clone();
            threads.push(std::thread::spawn(move || {
                barrier.wait();
                for _ in 0..400 {
                    match index {
                        0 => note_drag(),
                        1 => note_swallow_target(SwallowTarget::L1WebView),
                        2 => note_pointer_capture(SwallowTarget::L1WebView),
                        _ => set_ink(true),
                    }
                }
            }));
        }
        for thread in threads {
            thread.join().unwrap();
        }
        // The CAS loop is linearizable: whichever writer landed last must have
        // observed every earlier writer, so all four claims are still present.
        assert!(drag_active(), "drag renewal lost");
        assert!(swallow_pending(), "swallow claim lost");
        assert_eq!(pointer_captured(), SwallowTarget::L1WebView);
        assert!(ink_active(), "ink claim lost");
    }

    #[test]
    fn ink_idle_fuse_expires_without_activity() {
        let _guard = guard();
        set_ink(true);
        assert!(ink_active());
        touch_ink();
        assert!(ink_active());
        debug_backdate_ink(INK_IDLE_TTL_MS + 1);
        assert!(!ink_active(), "idle ink grab must fuse out");
        touch_ink();
        assert!(!ink_active(), "a stray heartbeat must not revive an expired grab");
        set_ink(true);
        debug_backdate_ink(INK_IDLE_TTL_MS - 100);
        assert!(ink_active());
        set_ink(false);
        assert!(!ink_active());
        assert!(!swallow_pending());
    }

    #[test]
    fn renew_drag_is_a_zero_allocation_heartbeat() {
        let _guard = guard();
        note_swallow_target(SwallowTarget::L1WebView);
        note_drag();
        renew_drag(); // warm up any lazy state outside the measurement

        let snapshot_before: Arc<ClaimSnapshot> = Arc::clone(&load());
        let ptr_before = Arc::as_ptr(&snapshot_before);
        let epoch_before = snapshot_before.epoch;
        let stamp_before = snapshot_before.drag_since_ms;
        let _ = alloc_probe::allocations();
        let allocations_before = alloc_probe::allocations();
        for _ in 0..10_000 {
            renew_drag();
        }
        let allocations_after = alloc_probe::allocations();

        assert_eq!(
            allocations_after - allocations_before,
            0,
            "10,000 renew_drag heartbeats must not allocate"
        );
        let snap = load();
        assert_eq!(snap.epoch, epoch_before, "renew_drag must not publish a new snapshot");
        assert_eq!(snap.drag_since_ms, stamp_before, "snapshot keeps the initial DOWN stamp");
        assert!(
            std::ptr::eq(Arc::as_ptr(&*snap), ptr_before),
            "snapshot Arc must not be cloned/replaced by renewal"
        );
        assert!(drag_active(), "the heartbeat keeps the drag alive");
        assert!(swallow_pending(), "the heartbeat slides the paired swallow too");
        drop(snap);
        drop(snapshot_before);
    }

    #[test]
    fn drag_heartbeat_preserves_ttl_boundaries_and_expiry() {
        let _guard = guard();
        note_drag();
        let initial = load().drag_since_ms;
        assert_ne!(initial, 0);
        assert_eq!(drag_since_ms(), initial);

        // Boundary: exactly at the TTL the claim is still fresh; one ms past is not.
        let at = initial + DRAG_TTL_MS;
        assert!(fresh_drag(&load(), at));
        assert!(!fresh_drag(&load(), at + 1));

        // A renewal through the heartbeat slides the effective stamp without
        // touching the snapshot's diagnostic DOWN stamp.
        DRAG_ACTIVITY_MS.store(at + 1, Ordering::Release);
        assert_eq!(load().drag_since_ms, initial);
        assert_eq!(drag_since_ms(), at + 1);
        assert!(fresh_drag(&load(), at + 1 + DRAG_TTL_MS));
        assert!(!fresh_drag(&load(), at + 2 + DRAG_TTL_MS));

        // Both halves expire once the heartbeat itself ages out.
        debug_backdate_drag(DRAG_TTL_MS + 1);
        assert!(!drag_active());
        // A captured move revives an expired drag through the heartbeat (same
        // as the pre-#138 renew path).
        renew_drag();
        assert!(drag_active());
    }

    #[test]
    fn take_swallow_target_uses_the_drag_heartbeat_for_freshness() {
        let _guard = guard();
        note_swallow_target(SwallowTarget::L1WebView);
        note_drag();
        // Age only the snapshot stamps past the TTL while a live drag heartbeat
        // (what renew_drag leaves) is fresh: the paired swallow must still be
        // consumable, exactly as renew_drag used to extend swallow_since_ms.
        let stale = now().saturating_sub(INTERACTION_TTL_MS + 1);
        mutate(|s| {
            s.swallow_since_ms = stale;
            s.drag_since_ms = stale;
        });
        DRAG_ACTIVITY_MS.store(now(), Ordering::Release);
        assert!(swallow_pending());
        assert_eq!(take_swallow_target(), SwallowTarget::L1WebView);
        assert!(!swallow_pending());
        assert_eq!(take_swallow_target(), SwallowTarget::None);
        // Consuming the swallow must not drop the still-live drag claim.
        assert!(drag_active());
    }

    #[test]
    fn clearing_drag_resets_the_heartbeat_so_stale_activity_cannot_revive_it() {
        let _guard = guard();
        note_drag();
        renew_drag();
        clear_drag();
        assert!(!drag_active(), "a cleared drag must not be kept alive by a stale heartbeat");
        assert_eq!(load().drag_since_ms, 0);
        assert_eq!(drag_since_ms(), 0, "clear_drag must zero the heartbeat as well");

        // An expired drag whose heartbeat aged out stays expired.
        note_drag();
        debug_backdate_drag(DRAG_TTL_MS + 1);
        assert!(!drag_active());
        clear_drag();
        assert!(!drag_active());

        // Clearing the swallow must not disturb the shared drag heartbeat.
        note_drag();
        note_swallow_target(SwallowTarget::L1WebView);
        renew_drag();
        clear_swallow();
        assert!(!swallow_pending());
        assert!(drag_active(), "clear_swallow must leave the shared drag heartbeat alone");
        // ...and a cleared swallow stays cleared while that drag keeps renewing.
        renew_drag();
        assert!(!swallow_pending());

        // Full disconnect reset: every interaction claim is gone.
        clear_drag();
        clear_swallow();
        clear_pointer_capture();
        assert!(!drag_active());
        assert!(!swallow_pending());
    }
}
