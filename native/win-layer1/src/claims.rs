//! Unified input-claim snapshot (issue #97 item 1, modeled on margincue-relay's
//! `Down::Claims` contract): the default state of the world is **everything passes
//! through to the host untouched** — the daemon only ever *temporarily claims*
//! specific input (a hit rect, a swallowed click pair, a drag, the ink keyboard
//! grab) and every claim carries an epoch + TTL so a stuck writer can never
//! intercept input indefinitely.
//!
//! The low-level hooks read ONE lock-free snapshot (arc-swap, single atomic load)
//! instead of scattered atomics — preserves the zero-blocking red line while
//! giving every claim a consistent versioning/expiry model.

use arc_swap::ArcSwap;
use serde::Serialize;
use std::sync::LazyLock;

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
    /// ms timestamp of the last drag-relevant down inside a hit region
    /// (0 = no active drag). Expires after DRAG_TTL_MS.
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
            drag_since_ms: 0,
            ink_active: false,
            ink_since_ms: 0,
        }
    }
}

/// A swallowed click pair must never outlive a stuck writer (issue #97): if the
/// UP never arrives the claim expires and the next UP passes through natively.
pub const SWALLOW_TTL_MS: u64 = 2_000;
/// Drag capture likewise decays — a crashed page cannot hold the mouse hostage.
pub const DRAG_TTL_MS: u64 = 5_000;
/// Hit regions expire when the host page stops reporting altogether (crash,
/// wedged renderer). Generous because static cards re-report only on layout
/// change; the disconnect cleanup path is the primary reset, this is the backstop.
pub const HIT_REGION_TTL_MS: u64 = 120_000;

static SNAPSHOT: LazyLock<ArcSwap<ClaimSnapshot>> =
    LazyLock::new(|| ArcSwap::from_pointee(ClaimSnapshot::default()));

/// Hit-region publish timestamp — separate from the snapshot so expiry compares
/// against the last *report*, not the last unrelated mutation.
static HIT_REGIONS_SINCE_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn now() -> u64 {
    crate::input_preemption::now_ms()
}

/// Lock-free read for hook threads: one atomic load, no mutex, no allocation.
pub fn load() -> arc_swap::Guard<std::sync::Arc<ClaimSnapshot>> {
    SNAPSHOT.load()
}

fn mutate(f: impl FnOnce(&mut ClaimSnapshot)) {
    let mut next = (**SNAPSHOT.load()).clone();
    f(&mut next);
    next.epoch = next.epoch.wrapping_add(1);
    SNAPSHOT.store(std::sync::Arc::new(next));
}

pub fn replace_hit_regions(regions: Vec<HitRegionClaim>) {
    HIT_REGIONS_SINCE_MS.store(now(), std::sync::atomic::Ordering::SeqCst);
    mutate(|s| s.hit_regions = regions);
}

pub fn clear_hit_regions() {
    HIT_REGIONS_SINCE_MS.store(0, std::sync::atomic::Ordering::SeqCst);
    mutate(|s| s.hit_regions.clear());
}

pub fn note_swallow() {
    mutate(|s| s.swallow_since_ms = now());
}

pub fn clear_swallow() {
    mutate(|s| s.swallow_since_ms = 0);
}

/// Atomic check-and-clear for the hook's click-up path: returns true when a
/// swallow was pending (and consumes it) so the paired UP forwards into the
/// page exactly once.
pub fn take_swallow() -> bool {
    let pending = swallow_pending();
    if pending {
        clear_swallow();
    }
    pending
}

pub fn note_drag() {
    mutate(|s| s.drag_since_ms = now());
}

pub fn clear_drag() {
    mutate(|s| s.drag_since_ms = 0);
}

pub fn set_ink(active: bool) {
    mutate(|s| {
        s.ink_active = active;
        s.ink_since_ms = if active { now() } else { 0 };
    });
}

/// Hit test with TTL enforcement: expired regions transparently vanish — the
/// input falls back to native pass-through, never stuck-swallowed.
pub fn hit_test(x: i32, y: i32) -> bool {
    let snap = load();
    if snap.hit_regions.is_empty() {
        return false;
    }
    let reported = HIT_REGIONS_SINCE_MS.load(std::sync::atomic::Ordering::Relaxed);
    if reported == 0 || now().saturating_sub(reported) > HIT_REGION_TTL_MS {
        return false;
    }
    snap.hit_regions.iter().any(|r| {
        x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height
    })
}

/// Swallow state with TTL baked in — readers never need to know the constant.
pub fn swallow_pending() -> bool {
    let since = load().swallow_since_ms;
    since != 0 && now().saturating_sub(since) <= SWALLOW_TTL_MS
}

pub fn swallow_since_ms() -> u64 {
    load().swallow_since_ms
}

pub fn drag_active() -> bool {
    let since = load().drag_since_ms;
    since != 0 && now().saturating_sub(since) <= DRAG_TTL_MS
}

pub fn ink_active() -> bool {
    load().ink_active
}

pub fn ink_since_ms() -> u64 {
    load().ink_since_ms
}
