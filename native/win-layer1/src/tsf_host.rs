//! ADR-2a host-side Text Services thread-manager boundary (#96/#132).
//!
//! Scope (honest): this is the independent host seam for a TSF application
//! context on the daemon's overlay thread. It never registers a Text Service,
//! writes HKLM, elevates through UAC, simulates input or changes the Win32
//! foreground/focus. TSF activation and document focus are thread-local COM
//! state; they are deliberately thread-affine and must stay on the overlay
//! thread that already owns the message pump.
//!
//! The public API is split so the lifecycle and key/candidate contracts are
//! fully testable without a live IME or a Windows 11 TSF server:
//! * TsfHost is the generic lifecycle/candidate/key state machine; tests
//!   drive it with a tiny mock implementation of TsfHostBackend.
//! * WindowsTsfBackend is the real ITfThreadMgr + document manager boundary.
//!   It only uses the COM TSF thread manager and never an overlay or
//!   foreground activation API.
//!
//! Full text-service callbacks (ITfContextOwner, ITfTextEditSink, the key event
//! sink, ITfUIElement::GetRect and the existing candidate sink) are intentionally
//! left to the glue PR after the overlapping #129/#132 branch lands; this module
//! already carries the candidate/composition state machine, bounded key queue,
//! idempotent lifecycle, teardown and unavailable-health contracts those hooks
//! will call.

use std::collections::VecDeque;
use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, TryLockError};
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

use crate::ime_candidate::{
    CandidateWindowSnapshot, CandidateWindowTracker, CompositionWindowPlacement, ImeRect,
};

/// Zero-focus contract for the host side: only TSF thread-local COM activation
/// and document focus are allowed. There is no OS foreground activation, no
/// simulated keyboard/mouse input and no desktop switch in this path.
pub const HOST_ZERO_FOCUS_CONTRACT: &str = "TSF thread-local COM activation only: no Win32 foreground activation, no synthetic input, no desktop switch; candidate state never outlives an inactive host";

/// Emergency rollback switch (default on). `NEWTYPE_TSF_HOST=0` never touches
/// the TSF host, leaves the existing ASCII/Unicode ink path in place, and makes
/// initialization report an unavailable health reason instead of throwing.
pub const TSF_HOST_ENV: &str = "NEWTYPE_TSF_HOST";

pub fn tsf_host_enabled_from(raw: Option<&str>) -> bool {
    !matches!(raw.map(str::trim), Some("0") | Some("false") | Some("off") | Some("no"))
}

pub fn tsf_host_enabled() -> bool {
    tsf_host_enabled_from(std::env::var(TSF_HOST_ENV).ok().as_deref())
}

/// Hook->overlay handoff queue (ADR-2a). The LL hook only calls the
/// non-blocking `try_lock` push; COM/key routing happens on the overlay thread.
static HOST_KEY_QUEUE: OnceLock<TsfKeyQueue> = OnceLock::new();
/// True only while an initialized overlay-thread TSF host is serving ink.
static HOST_ROUTING_ACTIVE: AtomicBool = AtomicBool::new(false);
/// True after the live TSF keystroke manager reports a real consumed key
/// (`TestKeyDown`/`TestKeyUp` returned eaten=TRUE) in the currently active host.
/// Cleared when host routing goes inactive; the TS gate requires this (or
/// candidate/commit evidence) before letting TSF own IME input.
static TSF_KEY_CONSUMED: AtomicBool = AtomicBool::new(false);

fn host_key_queue() -> &'static TsfKeyQueue {
    HOST_KEY_QUEUE.get_or_init(|| TsfKeyQueue::new(TSF_HOST_KEY_QUEUE_CAPACITY))
}

pub fn host_routing_active() -> bool {
    HOST_ROUTING_ACTIVE.load(Ordering::Acquire) && tsf_host_enabled()
}

pub fn set_host_routing_active(active: bool) {
    HOST_ROUTING_ACTIVE.store(active && tsf_host_enabled(), Ordering::Release);
    if !active {
        TSF_KEY_CONSUMED.store(false, Ordering::Release);
    }
}

/// Called from the LL hook thread: queue raw input without any COM or blocking.
/// Returns true only when the TSF overlay host owns routing and the queue
/// accepted the event; false (disabled/unavailable/contended/full) tells
/// `ink_forward_key` to use the existing synchronous JSON path.
pub fn enqueue_host_key_from_hook(vk: u32, down: bool) -> bool {
    if !host_routing_active() {
        return false;
    }
    host_key_queue().push(TsfKeyEvent::new(vk, down))
}

/// Overlay-thread only: drain raw key events pushed by the hook thread.
pub fn take_host_keys() -> Vec<TsfKeyEvent> {
    host_key_queue().drain()
}

pub fn host_key_queue_dropped() -> u64 {
    host_key_queue().dropped()
}


static TSF_CANDIDATE_SEEN: AtomicU64 = AtomicU64::new(0);
static TSF_COMMIT_SEEN: AtomicU64 = AtomicU64::new(0);
static TSF_LAST_UNAVAILABLE: Mutex<Option<String>> = Mutex::new(None);
static TSF_KEY_SINK_DEGRADED: Mutex<Option<String>> = Mutex::new(None);

/// Counted when a non-empty candidate snapshot becomes visible.
pub fn note_candidate_snapshot(visible: bool) {
    if visible {
        TSF_CANDIDATE_SEEN.fetch_add(1, Ordering::Relaxed);
    }
}

/// Counted when ITfTextEditSink commits a non-empty ink_text delta into the page.
pub fn note_commit() {
    TSF_COMMIT_SEEN.fetch_add(1, Ordering::Relaxed);
}

const HOST_STATUS_DISABLED_REASON: &str =
    "disabled by NEWTYPE_TSF_HOST=0 (emergency rollback)";
const HOST_STATUS_INACTIVE_REASON: &str =
    "inactive: TSF host is not activated (no active spatial ink route)";

fn non_empty_reason(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|reason| !reason.is_empty())
}

/// Inputs for the pure, testable composition of the TS/observe `tsfHost`
/// diagnostic contract. Kept separate from the process-wide atomics so the
/// honest unavailable/inactive and degraded states can be asserted in unit
/// tests without mutating global TSF state.
#[derive(Debug, Clone, Default)]
struct HostStatusFacts {
    enabled: bool,
    routing_active: bool,
    candidate_visible: bool,
    candidate_seen: u64,
    commit_seen: u64,
    queue_drops: u64,
    unavailable_reason: Option<String>,
    key_sink_degraded_reason: Option<String>,
    key_consumed: bool,
}

impl HostStatusFacts {
    fn into_status(self) -> crate::protocol::SpatialInkImeStatus {
        // A stale `HOST_ROUTING_ACTIVE` can never make a disabled host look
        // healthy. Conversely an actual active route never advertises a stale
        // failure reason.
        let routing_active = self.enabled && self.routing_active;
        let unavailable_reason = if !self.enabled {
            Some(HOST_STATUS_DISABLED_REASON.to_string())
        } else if routing_active {
            None
        } else {
            Some(
                non_empty_reason(self.unavailable_reason.as_deref())
                    .unwrap_or(HOST_STATUS_INACTIVE_REASON)
                    .to_string(),
            )
        };
        let key_sink_degraded_reason = if self.enabled {
            non_empty_reason(self.key_sink_degraded_reason.as_deref()).map(str::to_string)
        } else {
            // A rollback-disabled host is unavailable, not a healthy degraded
            // host: do not let an old degradation reason outrank the real cause.
            None
        };
        crate::protocol::SpatialInkImeStatus {
            routing_active,
            candidate_visible: self.enabled && self.candidate_visible,
            candidate_seen: self.candidate_seen,
            commit_seen: self.commit_seen,
            queue_drops: self.queue_drops,
            unavailable_reason,
            key_sink_degraded_reason,
            key_consumed: self.enabled && self.key_consumed,
        }
    }
}

/// Always-present observe / ai.status diagnostic consumed by the TS P-5 gate
/// and `validate-spatial-ink-ime.py`. `routingActive` is true only while the
/// overlay-thread TSF host really owns routing; an idle, disabled or failed
/// host instead reports `routingActive=false` plus an honest `unavailableReason`
/// (never a fabricated healthy state). This is a pure state read: it never
/// initializes COM, activates a window, or calls a Win32 focus/input API. The
/// `Option` return is retained for source compatibility but is now always
/// `Some`: observe/AI status must not omit the native diagnostics again.
pub fn host_status_snapshot() -> Option<crate::protocol::SpatialInkImeStatus> {
    let facts = HostStatusFacts {
        enabled: tsf_host_enabled(),
        routing_active: HOST_ROUTING_ACTIVE.load(Ordering::Acquire),
        candidate_visible: crate::spatial_ink::candidate_snapshot_visible(),
        candidate_seen: TSF_CANDIDATE_SEEN.load(Ordering::Relaxed),
        commit_seen: TSF_COMMIT_SEEN.load(Ordering::Relaxed),
        queue_drops: host_key_queue_dropped(),
        unavailable_reason: TSF_LAST_UNAVAILABLE
            .lock()
            .ok()
            .and_then(|guard| guard.clone()),
        key_sink_degraded_reason: TSF_KEY_SINK_DEGRADED
            .lock()
            .ok()
            .and_then(|guard| guard.clone()),
        key_consumed: TSF_KEY_CONSUMED.load(Ordering::Acquire),
    };
    Some(facts.into_status())
}

static HOST_DEACTIVATE_PENDING: AtomicBool = AtomicBool::new(false);

/// Non-blocking signal from any thread (hook, TTL, Esc/undo, desync) telling
/// the overlay-thread host to clear composition/candidates. Safe from hook.
pub fn signal_host_deactivate() {
    HOST_DEACTIVATE_PENDING.store(true, Ordering::Release);
}

#[cfg(windows)]
thread_local! {
    static OVERLAY_HOST: RefCell<Option<TsfHost<WindowsTsfBackend>>> = const { RefCell::new(None) };
}

/// Overlay-thread service entry (called from present_frame): lazily creates the
/// thread-local TSF host, publishes the current ink anchor as composition rect,
/// drains the hook key queue via TestKeyDown/KeyDown, and mirrors candidate
/// snapshots to spatial_ink. It never calls an OS foreground/focus API.
#[cfg(windows)]
pub fn service_overlay_thread(overlay_hwnd: isize) {
    service_overlay_thread_with_switch(overlay_hwnd, tsf_host_enabled());
}

#[cfg(windows)]
fn service_overlay_thread_with_switch(overlay_hwnd: isize, enabled: bool) {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
        SM_YVIRTUALSCREEN,
    };
    if !enabled {
        OVERLAY_HOST.with(|slot| {
            if let Some(mut host) = slot.borrow_mut().take() {
                host.shutdown();
            }
        });
        let _ = take_host_keys();
        HOST_DEACTIVATE_PENDING.store(false, Ordering::Release);
        set_host_routing_active(false);
        crate::tsf_focus_proxy::deactivate_after_ink();
        return;
    }
    let deactivate_pending = HOST_DEACTIVATE_PENDING.swap(false, Ordering::AcqRel);
    let ink_active = crate::spatial_ink::ink_active();
    // Stock-EDIT serial path: no ITfThreadMgr activation at all (activating the
    // TSF host on this thread blocks the stock EDIT's own IME input). Selected
    // by the launcher alongside NEWTYPE_TSF_FOCUS_PROXY after default promotion.
    if crate::tsf_focus_proxy::enabled()
        && std::env::var_os("NEWTYPE_TSF_FOCUS_PROXY_BARE").is_some()
    {
        if !ink_active {
            set_host_routing_active(false);
            crate::tsf_focus_proxy::deactivate_after_ink();
            return;
        }
        crate::tsf_focus_proxy::activate_if_needed();
        crate::tsf_focus_proxy::poll_commit();
        set_host_routing_active(true);
        return;
    }
    OVERLAY_HOST.with(|slot| {
        let mut borrowed = slot.borrow_mut();
        if !ink_active {
            set_host_routing_active(false);
            crate::tsf_focus_proxy::deactivate_after_ink();
            let _ = take_host_keys();
            if let Some(host) = borrowed.as_mut() {
                let cleared = host.deactivate_ink();
                if cleared {
                    crate::spatial_ink::set_candidate_snapshot(None);
                }
            }
            return;
        }
        if borrowed.is_none() {
            let (vx, vy, vw, vh) = unsafe {
                (
                    GetSystemMetrics(SM_XVIRTUALSCREEN),
                    GetSystemMetrics(SM_YVIRTUALSCREEN),
                    GetSystemMetrics(SM_CXVIRTUALSCREEN),
                    GetSystemMetrics(SM_CYVIRTUALSCREEN),
                )
            };
            let host = TsfHost::new(
                WindowsTsfBackend::new(),
                overlay_hwnd,
                ImeRect::new(vx, vy, vx.saturating_add(vw), vy.saturating_add(vh)),
                (vx, vy),
            );
            *borrowed = Some(host);
        }
        let host = borrowed.as_mut().expect("overlay TSF host");
        if deactivate_pending {
            host.deactivate_ink();
            let _ = take_host_keys();
            crate::spatial_ink::set_candidate_snapshot(None);
            set_host_routing_active(false);
            crate::tsf_focus_proxy::deactivate_after_ink();
            return;
        }
        if !host.is_active() {
            if host.phase() == TsfHostPhase::Uninitialized {
                if !host.initialize() {
                    if let Some(reason) = host.health().reason.clone() {
                        if let Ok(mut slot) = TSF_LAST_UNAVAILABLE.lock() {
                            *slot = Some(reason);
                        }
                    }
                    if let Ok(mut slot) = TSF_KEY_SINK_DEGRADED.lock() {
                        *slot = None;
                    }
                    set_host_routing_active(false);
                    crate::spatial_ink::set_candidate_snapshot(None);
                    return;
                }
            } else {
                set_host_routing_active(false);
                return;
            }
        }
        if let Ok(mut slot) = TSF_LAST_UNAVAILABLE.lock() {
            *slot = None;
        }
        if let Ok(mut slot) = TSF_KEY_SINK_DEGRADED.lock() {
            *slot = host.health().key_sink_degraded_reason.clone();
        }
        if let Some((left, top, right, bottom)) = crate::spatial_ink::ink_composition_screen_rect() {
            host.set_active_composition(ImeRect::new(left, top, right, bottom));
        }
        // Invisible zero-chrome Win32 EDIT focus proxy: after activation the LL
        // hook passes real keys straight to that EDIT (OS Microsoft Pinyin path),
        // so no manual TSF TestKeyDown queue is drained in this mode.
        crate::tsf_focus_proxy::activate_if_needed();
        let events = if crate::tsf_focus_proxy::is_active() {
            let _ = take_host_keys();
            Vec::new()
        } else {
            take_host_keys()
        };
        for event in events {
            let consumed = host
                .backend
                .as_ref()
                .and_then(|backend| backend.test_and_dispatch_key(event.vk, event.down).ok())
                .unwrap_or(false);
            if host.route_key_event(consumed) == TsfKeyDelivery::Passthrough {
                crate::spatial_ink::ink_forward_key_legacy(event.vk, event.down);
            }
        }
        if let Some(backend) = host.backend.as_ref() {
            backend.sync_ui_candidate_list();
        }
        crate::tsf_focus_proxy::poll_commit();
        let snapshot = host.candidate_snapshot();
        if snapshot.candidates.is_empty() && snapshot.ui_element_id.is_none() {
            if host.is_ink_active() {
                crate::spatial_ink::set_candidate_snapshot(None);
            }
        } else {
            crate::spatial_ink::set_candidate_snapshot(Some(snapshot));
        }
        set_host_routing_active(true);
    });
}

/// Lifecycle phase reported in TsfHostHealth.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum TsfHostPhase {
    #[default]
    Uninitialized,
    Active,
    Unavailable,
    Stopped,
}

/// Observable, serializable host health. This is deliberately a standalone
/// diagnostic contract in this first module; the later glue can publish it in
/// the same degraded-only style as the existing inputHealth observation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TsfHostHealth {
    pub phase: TsfHostPhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// Legacy optional degraded detail for fake backends. The real Windows
    /// backend never attempts app-level key-sink advice (invalid for an app
    /// client_id), so this stays absent there.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_sink_degraded_reason: Option<String>,
    pub init_attempts: u32,
    pub init_failures: u32,
    pub teardown_count: u32,
    pub focus_lost_clears: u64,
    pub ink_deactivations: u64,
}

impl Default for TsfHostHealth {
    fn default() -> Self {
        Self {
            phase: TsfHostPhase::Uninitialized,
            reason: None,
            key_sink_degraded_reason: None,
            init_attempts: 0,
            init_failures: 0,
            teardown_count: 0,
            focus_lost_clears: 0,
            ink_deactivations: 0,
        }
    }
}

impl TsfHostHealth {
    /// A failed initialization is observable and selects the existing ASCII
    /// fallback; no process-wide state or focus is touched.
    pub fn unavailable(reason: impl Into<String>) -> Self {
        Self {
            phase: TsfHostPhase::Unavailable,
            reason: Some(reason.into()),
            init_attempts: 1,
            init_failures: 1,
            ..Self::default()
        }
    }

    pub fn is_active(&self) -> bool {
        matches!(self.phase, TsfHostPhase::Active)
    }

    pub fn is_unavailable(&self) -> bool {
        matches!(self.phase, TsfHostPhase::Unavailable)
    }
}

/// Exact stage that failed while bringing up the host thread manager.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TsfInitStage {
    ThreadManager,
    Activate,
    DocumentManager,
    Context,
    ContextPush,
    KeystrokeManager,
    ThreadFocus,
    Callbacks,
}

impl TsfInitStage {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ThreadManager => "thread_manager",
            Self::Activate => "activate",
            Self::DocumentManager => "document_manager",
            Self::Context => "context",
            Self::ContextPush => "context_push",
            Self::KeystrokeManager => "keystroke_manager",
            Self::ThreadFocus => "thread_focus",
            Self::Callbacks => "callbacks",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TsfHostError {
    pub stage: TsfInitStage,
    pub message: String,
}

impl TsfHostError {
    pub fn new(stage: TsfInitStage, message: impl Into<String>) -> Self {
        Self { stage, message: message.into() }
    }

    /// Short serializable reason prefix for health consumers.
    pub fn reason(&self) -> String {
        format!("{}: {}", self.stage.as_str(), self.message)
    }
}

impl std::fmt::Display for TsfHostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.reason())
    }
}

impl std::error::Error for TsfHostError {}

/// The small OS/COM seam the lifecycle state machine drives. Implementors own
/// only thread-local TSF state and must make shutdown idempotent.
pub trait TsfHostBackend {
    /// Co-create/activate the thread manager and install its document/context
    /// and key manager. Return the TSF client id on success.
    fn start(&mut self) -> Result<u32, TsfHostError>;
    /// Best-effort teardown of every partially or fully acquired TSF resource.
    fn shutdown(&mut self);
    /// Give a real COM backend access to the host's candidate/composition
    /// tracker so its UIElement sink can drive the same state the renderer reads.
    fn attach_candidate_tracker(&mut self, _tracker: Arc<Mutex<CandidateWindowTracker>>) {}
    /// Legacy optional key-sink degradation detail for fake backends. The real
    /// backend does not attempt the invalid app-level Advice path.
    fn key_sink_degraded_reason(&self) -> Option<String> { None }
    /// Deactivate/focus-loss hook: reset per-composition committed-text history.
    fn reset_text_edit_history(&mut self) {}
}

/// One raw key event queued by the LL hook thread. The queue carries plain data;
/// the hook never calls COM. Only the overlay thread drains it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TsfKeyEvent {
    pub vk: u32,
    pub down: bool,
}

impl TsfKeyEvent {
    pub const fn new(vk: u32, down: bool) -> Self {
        Self { vk, down }
    }
}

/// Bounded, thread-safe key queue (ADR-2a hook -> overlay handoff). Overflow
/// drops are counted explicitly rather than blocking the hook.
pub const TSF_HOST_KEY_QUEUE_CAPACITY: usize = 64;

pub struct TsfKeyQueue {
    events: Mutex<VecDeque<TsfKeyEvent>>,
    capacity: usize,
    dropped: AtomicU64,
}

impl TsfKeyQueue {
    pub fn new(capacity: usize) -> Self {
        let capacity = capacity.max(1);
        Self {
            events: Mutex::new(VecDeque::with_capacity(capacity)),
            capacity,
            dropped: AtomicU64::new(0),
        }
    }

    /// O(1) non-blocking push from the hook thread. Returns false and counts a
    /// drop when full.
    pub fn push(&self, event: TsfKeyEvent) -> bool {
        // Gate 1: this is called from the WH_KEYBOARD_LL hook thread. Never
        // block on the queue mutex there: contention drops this event (counted)
        // and returns immediately. Only the overlay thread may wait/retry.
        let mut events = match self.events.try_lock() {
            Ok(events) => events,
            Err(TryLockError::WouldBlock) => {
                self.dropped.fetch_add(1, Ordering::Relaxed);
                return false;
            }
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
        };
        if events.len() >= self.capacity {
            self.dropped.fetch_add(1, Ordering::Relaxed);
            false
        } else {
            events.push_back(event);
            true
        }
    }

    pub fn drain(&self) -> Vec<TsfKeyEvent> {
        let mut events = self.events.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        events.drain(..).collect()
    }

    pub fn len(&self) -> usize {
        self.events.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn dropped(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }
}

impl Default for TsfKeyQueue {
    fn default() -> Self {
        Self::new(TSF_HOST_KEY_QUEUE_CAPACITY)
    }
}

/// Pure decision for a key event after the TSF keystroke-manager probe:
/// consumed keys never reach the JSON ink_key path; passthrough returns the
/// original event unchanged to the existing path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TsfKeyDelivery {
    Consumed,
    Passthrough,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TsfKeyRouter {
    pub seen: u64,
    pub consumed: u64,
    pub passthrough: u64,
}

impl TsfKeyRouter {
    /// test_consumed is the injected/mock result of TestKeyDown/TestKeyUp.
    /// Unavailable hosts route every event to the existing passthrough path.
    pub fn route(&mut self, test_consumed: bool) -> TsfKeyDelivery {
        self.seen += 1;
        if test_consumed {
            self.consumed += 1;
            TsfKeyDelivery::Consumed
        } else {
            self.passthrough += 1;
            TsfKeyDelivery::Passthrough
        }
    }
}

/// Generic ADR-2a host state machine. Compose it with a backend (the real
/// Windows TSF thread manager, or a mock for deterministic offline tests).
pub struct TsfHost<B: TsfHostBackend> {
    backend: Option<B>,
    health: TsfHostHealth,
    client_id: Option<u32>,
    candidate_tracker: Arc<Mutex<CandidateWindowTracker>>,
    key_queue: TsfKeyQueue,
    key_router: TsfKeyRouter,
}

impl<B: TsfHostBackend> TsfHost<B> {
    pub fn new(
        mut backend: B,
        overlay_hwnd: isize,
        screen_bounds: ImeRect,
        client_origin: (i32, i32),
    ) -> Self {
        let candidate_tracker = Arc::new(Mutex::new(CandidateWindowTracker::new(
            overlay_hwnd,
            screen_bounds,
            client_origin,
        )));
        backend.attach_candidate_tracker(Arc::clone(&candidate_tracker));
        Self {
            backend: Some(backend),
            health: TsfHostHealth::default(),
            client_id: None,
            candidate_tracker,
            key_queue: TsfKeyQueue::default(),
            key_router: TsfKeyRouter::default(),
        }
    }

    pub fn initialize(&mut self) -> bool {
        self.initialize_with_switch(tsf_host_enabled())
    }

    /// Explicit-switch variant for tests and the overlay loop. Disabled hosts
    /// stay unavailable and never invoke a COM backend.
    pub fn initialize_with_switch(&mut self, enabled: bool) -> bool {
        match self.health.phase {
            TsfHostPhase::Active => return true,
            TsfHostPhase::Unavailable | TsfHostPhase::Stopped => return false,
            TsfHostPhase::Uninitialized => {}
        }
        if !enabled {
            self.health = TsfHostHealth::unavailable("disabled by NEWTYPE_TSF_HOST=0 (emergency rollback)");
            self.candidate_tracker
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .deactivate();
            return false;
        }
        self.health.init_attempts += 1;
        let result = match self.backend.as_mut() {
            Some(backend) => backend.start(),
            None => Err(TsfHostError::new(TsfInitStage::ThreadManager, "host backend missing")),
        };
        match result {
            Ok(client_id) => {
                self.client_id = Some(client_id);
                self.health.phase = TsfHostPhase::Active;
                self.health.reason = None;
                self.health.key_sink_degraded_reason = self
                    .backend
                    .as_ref()
                    .and_then(|backend| backend.key_sink_degraded_reason());
                true
            }
            Err(error) => {
                if let Some(mut backend) = self.backend.take() {
                    backend.shutdown();
                    self.health.teardown_count += 1;
                }
                self.health.init_failures += 1;
                self.health.phase = TsfHostPhase::Unavailable;
                self.health.reason = Some(error.reason());
                self.client_id = None;
                self.candidate_tracker
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .deactivate();
                false
            }
        }
    }

    /// Explicit teardown (also called by Drop). Idempotent: only an active
    /// backend is shut down once; repeated calls cannot double-release COM.
    pub fn shutdown(&mut self) {
        if matches!(self.health.phase, TsfHostPhase::Uninitialized | TsfHostPhase::Stopped) {
            return;
        }
        if let Some(mut backend) = self.backend.take() {
            backend.shutdown();
            self.health.teardown_count += 1;
        }
        self.client_id = None;
        self.candidate_tracker
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .deactivate();
        self.health.phase = TsfHostPhase::Stopped;
    }

    pub fn health(&self) -> &TsfHostHealth {
        &self.health
    }

    pub fn phase(&self) -> TsfHostPhase {
        self.health.phase
    }

    pub fn is_active(&self) -> bool {
        self.health.is_active()
    }

    pub fn client_id(&self) -> Option<u32> {
        self.client_id
    }

    pub fn key_router(&self) -> &TsfKeyRouter {
        &self.key_router
    }

    pub fn enqueue_key(&self, event: TsfKeyEvent) -> bool {
        self.key_queue.push(event)
    }

    pub fn drain_keys(&self) -> Vec<TsfKeyEvent> {
        self.key_queue.drain()
    }

    pub fn key_queue_len(&self) -> usize {
        self.key_queue.len()
    }

    pub fn key_queue_dropped(&self) -> u64 {
        self.key_queue.dropped()
    }

    /// Feed the result of the real/mock TSF keystroke-manager probe. When the
    /// host is unavailable (or not active), always pass through to the existing
    /// JSON path regardless of the injected probe result (fail-open fallback).
    pub fn route_key_event(&mut self, test_consumed: bool) -> TsfKeyDelivery {
        self.key_router.route(test_consumed && self.is_active())
    }

    pub fn candidate_snapshot(&self) -> CandidateWindowSnapshot {
        self.candidate_tracker
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .snapshot()
    }

    pub fn is_ink_active(&self) -> bool {
        self.candidate_tracker
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_ink_active()
    }

    pub fn composition_screen_rect(&self) -> Option<ImeRect> {
        self.candidate_tracker
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .composition_screen_rect()
    }

    pub fn set_active_composition(&mut self, screen_rect: ImeRect) -> Option<CompositionWindowPlacement> {
        if !self.is_active() {
            return None;
        }
        self.candidate_tracker
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .set_active_composition(screen_rect)
    }

    pub fn begin_ui_element(&mut self, id: u32) -> bool {
        self.is_active()
            && self
                .candidate_tracker
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .begin_ui_element(id)
    }

    pub fn update_ui_element(&mut self, id: u32) -> Option<CompositionWindowPlacement> {
        if !self.is_active() {
            return None;
        }
        self.candidate_tracker
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .update_ui_element(id)
    }

    pub fn end_ui_element(&mut self, id: u32) -> bool {
        self.is_active()
            && self
                .candidate_tracker
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .end_ui_element(id)
    }

    pub fn set_candidates(&mut self, candidates: Vec<String>, selected_index: usize) -> bool {
        self.is_active()
            && self
                .candidate_tracker
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .set_candidates(candidates, selected_index)
    }

    /// Focus loss must clear candidate and composition state immediately so a
    /// stale candidate cannot leak into the next activation.
    pub fn focus_lost(&mut self) -> bool {
        let cleared = self
            .candidate_tracker
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .focus_lost();
        if cleared {
            self.health.focus_lost_clears += 1;
        }
        if let Some(backend) = self.backend.as_mut() {
            backend.reset_text_edit_history();
        }
        cleared
    }

    /// ink_set_active(false), Esc undo, TTL fuse and disconnect all converge
    /// here in the later wiring; state must clear even when the host is inactive.
    pub fn deactivate_ink(&mut self) -> bool {
        let cleared = self
            .candidate_tracker
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .deactivate();
        if cleared {
            self.health.ink_deactivations += 1;
        }
        if let Some(backend) = self.backend.as_mut() {
            backend.reset_text_edit_history();
        }
        cleared
    }
}

impl<B: TsfHostBackend> Drop for TsfHost<B> {
    fn drop(&mut self) {
        self.shutdown();
    }
}


/// Real Windows TSF thread-manager backend. It intentionally stays a thin,
/// thread-local COM boundary: no OS foreground/focus API, no global hooks, no
/// machine-wide registration. All fields are released by shutdown/Drop.
#[cfg(windows)]
pub struct WindowsTsfBackend {
    thread_mgr: Option<windows::Win32::UI::TextServices::ITfThreadMgr>,
    document_mgr: Option<windows::Win32::UI::TextServices::ITfDocumentMgr>,
    keystroke_mgr: Option<windows::Win32::UI::TextServices::ITfKeystrokeMgr>,
    ui_manager: Option<windows::Win32::UI::TextServices::ITfUIElementMgr>,
    context_owner: Option<windows::Win32::UI::TextServices::ITfContextOwner>,
    context: Option<windows::Win32::UI::TextServices::ITfContext>,
    ui_sink: Option<windows::Win32::UI::TextServices::ITfUIElementSink>,
    ui_cookie: Option<u32>,
    thread_sink: Option<windows::Win32::UI::TextServices::ITfThreadMgrEventSink>,
    thread_cookie: Option<u32>,
    text_sink: Option<windows::Win32::UI::TextServices::ITfTextEditSink>,
    text_cookie: Option<u32>,
    last_committed: Arc<Mutex<String>>,
    candidate_tracker: Option<Arc<Mutex<CandidateWindowTracker>>>,
    client_id: Option<u32>,
    activated: bool,
    context_pushed: bool,
}

#[cfg(windows)]
impl WindowsTsfBackend {
    pub fn new() -> Self {
        Self {
            thread_mgr: None,
            document_mgr: None,
            keystroke_mgr: None,
            ui_manager: None,
            context_owner: None,
            context: None,
            ui_sink: None,
            ui_cookie: None,
            thread_sink: None,
            thread_cookie: None,
            text_sink: None,
            text_cookie: None,
            last_committed: Arc::new(Mutex::new(String::new())),
            candidate_tracker: None,
            client_id: None,
            activated: false,
            context_pushed: false,
        }
    }

    pub fn keystroke_manager_available(&self) -> bool {
        self.keystroke_mgr.is_some()
    }

    pub fn candidate_tracker(&self) -> Option<Arc<Mutex<CandidateWindowTracker>>> {
        self.candidate_tracker.as_ref().map(Arc::clone)
    }

    pub fn sync_ui_candidate_list(&self) {
        let (Some(tracker), Some(manager)) = (self.candidate_tracker.as_ref(), self.ui_manager.as_ref()) else { return };
        let id = {
            let state = tracker.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if !state.is_ink_active() { return; }
            state.active_ui_element()
        };
        if let Some(id) = id {
            com_callbacks::sync_candidate_list(tracker, manager, id);
            com_callbacks::publish_candidate_snapshot(tracker);
        }
    }

    /// Overlay-thread key probe: TestKeyDown/Up then dispatch KeyDown/Up only
    /// when TSF reports the key consumed. Never called from the LL hook thread.
    pub fn test_and_dispatch_key(&self, vk: u32, down: bool) -> Result<bool, String> {
        use windows::Win32::Foundation::{LPARAM, WPARAM};
        use windows::Win32::UI::Input::KeyboardAndMouse::{MapVirtualKeyW, MAPVK_VK_TO_VSC};
        let Some(keystroke) = self.keystroke_mgr.as_ref() else {
            return Err("keystroke manager unavailable".to_string());
        };
        let scan = unsafe { MapVirtualKeyW(vk, MAPVK_VK_TO_VSC) } as usize;
        let mut lparam = 1usize | ((scan & 0xff) << 16);
        if !down {
            lparam |= (1 << 30) | (1 << 31);
        }
        unsafe {
            let tested = if down {
                keystroke.TestKeyDown(WPARAM(vk as usize), LPARAM(lparam as isize))
            } else {
                keystroke.TestKeyUp(WPARAM(vk as usize), LPARAM(lparam as isize))
            }
            .map_err(|error| error.to_string())?;
            if tested.as_bool() {
                // Positive evidence from the TSF keystroke manager: a real TIP
                // consumed this key. The TS gate may now trust tsf_host routing.
                TSF_KEY_CONSUMED.store(true, Ordering::Release);
                if down {
                    let _ = keystroke.KeyDown(WPARAM(vk as usize), LPARAM(lparam as isize));
                } else {
                    let _ = keystroke.KeyUp(WPARAM(vk as usize), LPARAM(lparam as isize));
                }
                Ok(true)
            } else {
                Ok(false)
            }
        }
    }
}

#[cfg(windows)]
impl Default for WindowsTsfBackend {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(windows)]
impl TsfHostBackend for WindowsTsfBackend {
    fn attach_candidate_tracker(&mut self, tracker: Arc<Mutex<CandidateWindowTracker>>) {
        self.candidate_tracker = Some(tracker);
    }

    fn reset_text_edit_history(&mut self) {
        self.last_committed
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
    }

    fn start(&mut self) -> Result<u32, TsfHostError> {
        use windows::core::Interface;
        use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
        use windows::Win32::UI::TextServices::{
            ITfContext, ITfContextOwner, ITfKeystrokeMgr, ITfThreadMgr, CLSID_TF_ThreadMgr,
        };

        if self.thread_mgr.is_some() {
            return Err(TsfHostError::new(TsfInitStage::Activate, "host already initialized"));
        }
        unsafe {
            let thread_mgr: ITfThreadMgr =
                match CoCreateInstance(&CLSID_TF_ThreadMgr, None, CLSCTX_INPROC_SERVER) {
                    Ok(manager) => manager,
                    Err(error) => {
                        return Err(TsfHostError::new(
                            TsfInitStage::ThreadManager,
                            error.to_string(),
                        ));
                    }
                };
            let client_id = match thread_mgr.Activate() {
                Ok(client_id) => client_id,
                Err(error) => {
                    return Err(TsfHostError::new(TsfInitStage::Activate, error.to_string()));
                }
            };
            self.thread_mgr = Some(thread_mgr.clone());
            self.activated = true;
            self.client_id = Some(client_id);
            let early_keystroke: ITfKeystrokeMgr = match thread_mgr.cast() {
                Ok(manager) => manager,
                Err(error) => {
                    self.shutdown();
                    return Err(TsfHostError::new(TsfInitStage::KeystrokeManager, error.to_string()));
                }
            };
            self.keystroke_mgr = Some(early_keystroke.clone());
            // Never call ITfKeystrokeMgr::AdviseKeyEventSink here. Its TfClientId
            // must identify a registered TIP (CTip), while `client_id` from
            // ITfThreadMgr::Activate identifies this application. The 6cde259
            // real-device acceptance reproduced E_INVALIDARG for this misuse.
            // Keep only the TSF-aware application probe path (TestKeyDown/KeyDown).

            let document_mgr = match thread_mgr.CreateDocumentMgr() {
                Ok(document_mgr) => document_mgr,
                Err(error) => {
                    self.shutdown();
                    return Err(TsfHostError::new(
                        TsfInitStage::DocumentManager,
                        error.to_string(),
                    ));
                }
            };
            self.document_mgr = Some(document_mgr.clone());

            let mut context: Option<ITfContext> = None;
            let mut edit_cookie = 0u32;
            let overlay_hwnd = self
                .candidate_tracker
                .as_ref()
                .map(|tracker| {
                    tracker
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .overlay_hwnd()
                })
                .unwrap_or(0);
            let owner: ITfContextOwner =
                com_callbacks::HostContextOwner { overlay_hwnd }.into();
            let owner_unknown: windows::core::IUnknown = match owner.cast() {
                Ok(unknown) => unknown,
                Err(error) => {
                    self.shutdown();
                    return Err(TsfHostError::new(TsfInitStage::Callbacks, format!("cast ITfContextOwner: {error}")));
                }
            };
            self.context_owner = Some(owner);
            if let Err(error) = document_mgr.CreateContext(
                client_id,
                0,
                &owner_unknown,
                &mut context,
                &mut edit_cookie,
            ) {
                self.shutdown();
                return Err(TsfHostError::new(TsfInitStage::Context, error.to_string()));
            }
            let Some(context) = context else {
                self.shutdown();
                return Err(TsfHostError::new(
                    TsfInitStage::Context,
                    "CreateContext returned no context",
                ));
            };
            if let Err(error) = document_mgr.Push(&context) {
                self.shutdown();
                return Err(TsfHostError::new(
                    TsfInitStage::ContextPush,
                    error.to_string(),
                ));
            }
            self.context_pushed = true;
            self.context = Some(context.clone());

            if let Err(error) = thread_mgr.SetFocus(&document_mgr) {
                self.shutdown();
                return Err(TsfHostError::new(TsfInitStage::ThreadFocus, error.to_string()));
            }
            // Full callback boundary, all TSF thread-local COM sinks. Failure
            // of any advisory degrades the whole host (ASCII/Unicode fallback).
            let Some(tracker) = self.candidate_tracker.as_ref().map(Arc::clone) else {
                self.shutdown();
                return Err(TsfHostError::new(
                    TsfInitStage::Callbacks,
                    "candidate tracker was not attached",
                ));
            };
            let thread_sink: windows::Win32::UI::TextServices::ITfThreadMgrEventSink =
                com_callbacks::HostThreadEventSink {
                    tracker: Arc::clone(&tracker),
                    last_committed: Arc::clone(&self.last_committed),
                }
                .into();
            match com_callbacks::advise_thread_event_sink(&thread_mgr, &thread_sink) {
                Ok(cookie) => {
                    self.thread_sink = Some(thread_sink);
                    self.thread_cookie = Some(cookie);
                }
                Err(error) => {
                    self.shutdown();
                    return Err(TsfHostError::new(TsfInitStage::Callbacks, format!("advise ThreadMgrEventSink: {error}")));
                }
            }
            let ui_manager: windows::Win32::UI::TextServices::ITfUIElementMgr =
                match thread_mgr.cast() {
                    Ok(manager) => manager,
                    Err(error) => {
                        self.shutdown();
                        return Err(TsfHostError::new(TsfInitStage::Callbacks, format!("cast ITfUIElementMgr: {error}")));
                    }
                };
            self.ui_manager = Some(ui_manager.clone());
            let ui_sink: windows::Win32::UI::TextServices::ITfUIElementSink =
                com_callbacks::HostUiElementSink {
                    tracker: Arc::clone(&tracker),
                }
                .into();
            match crate::ime_candidate::tsf_com::advise_ui_element_sink(&thread_mgr, &ui_sink) {
                Ok(cookie) => {
                    self.ui_sink = Some(ui_sink);
                    self.ui_cookie = Some(cookie);
                }
                Err(error) => {
                    self.shutdown();
                    return Err(TsfHostError::new(TsfInitStage::Callbacks, format!("advise UIElementSink: {error}")));
                }
            }
            let text_sink: windows::Win32::UI::TextServices::ITfTextEditSink =
                com_callbacks::HostTextEditSink {
                    tracker: Arc::clone(&tracker),
                    last_committed: Arc::clone(&self.last_committed),
                }
                .into();
            match com_callbacks::advise_text_edit_sink(&context, &text_sink) {
                Ok(cookie) => {
                    self.text_sink = Some(text_sink);
                    self.text_cookie = Some(cookie);
                }
                Err(error) => {
                    self.shutdown();
                    return Err(TsfHostError::new(TsfInitStage::Callbacks, format!("advise TextEditSink: {error}")));
                }
            }
            Ok(client_id)
        }
    }

    fn shutdown(&mut self) {
        use windows::core::Interface;
        use windows::Win32::UI::TextServices::{ITfDocumentMgr, ITfSource};
        unsafe {
            if let Some(cookie) = self.ui_cookie.take() {
                if let Some(thread_mgr) = self.thread_mgr.as_ref() {
                    let _ = crate::ime_candidate::tsf_com::unadvise_ui_element_sink(
                        thread_mgr,
                        cookie,
                    );
                }
            }
            if let Some(cookie) = self.thread_cookie.take() {
                if let Some(thread_mgr) = self.thread_mgr.as_ref() {
                    if let Ok(source) = thread_mgr.cast::<ITfSource>() {
                        let _ = source.UnadviseSink(cookie);
                    }
                }
            }
            if let Some(cookie) = self.text_cookie.take() {
                if let Some(context) = self.context.as_ref() {
                    if let Ok(source) = context.cast::<ITfSource>() {
                        let _ = source.UnadviseSink(cookie);
                    }
                }
            }
            self.ui_sink = None;
            self.ui_manager = None;
            self.thread_sink = None;
            self.text_sink = None;
            if let Some(thread_mgr) = self.thread_mgr.as_ref() {
                if self.activated {
                    let _ = thread_mgr.SetFocus(None::<&ITfDocumentMgr>);
                }
            }
            if let Some(document_mgr) = self.document_mgr.take() {
                if self.context_pushed {
                    let _ = document_mgr.Pop(0);
                }
            }
            self.context_pushed = false;
            self.context = None;
            self.context_owner = None;
            self.keystroke_mgr = None;
            if let Some(thread_mgr) = self.thread_mgr.take() {
                if self.activated {
                    let _ = thread_mgr.Deactivate();
                }
            }
            self.activated = false;
            self.client_id = None;
        }
    }
}

#[cfg(windows)]
impl Drop for WindowsTsfBackend {
    fn drop(&mut self) {
        self.shutdown();
    }
}


#[cfg(windows)]
mod com_callbacks {
    use super::*;
    use crate::ime_candidate::tsf_com::CandidateListElementAdapter;
    use windows::core::{implement, Interface, BOOL};
    use windows::Win32::Foundation::{E_NOTIMPL, HWND, POINT, RECT};
    use windows::Win32::System::Variant::VARIANT;
    use windows::Win32::UI::TextServices::{
        ITfCandidateListUIElement, ITfContext, ITfContextOwner, ITfContextOwner_Impl,
        ITfDocumentMgr, ITfEditRecord, ITfTextEditSink, ITfTextEditSink_Impl,
        ITfThreadMgrEventSink, ITfThreadMgrEventSink_Impl, ITfUIElementMgr, ITfUIElementSink,
        ITfUIElementSink_Impl, TF_HALTCOND, TS_STATUS,
    };

    pub(super) fn publish_candidate_snapshot(tracker: &Arc<Mutex<CandidateWindowTracker>>) {
        let snapshot = tracker
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .snapshot();
        if snapshot.candidates.is_empty() && snapshot.ui_element_id.is_none() {
            crate::spatial_ink::set_candidate_snapshot(None);
        } else {
            crate::spatial_ink::set_candidate_snapshot(Some(snapshot));
        }
    }

    /// Minimal ITfContextOwner: reports the no-activate overlay HWND and the
    /// current ink-anchor physical screen rect. It never creates or activates a
    /// window; other optional attribute/text-ext queries return E_NOTIMPL.
    #[implement(ITfContextOwner)]
    pub(super) struct HostContextOwner {
        pub(super) overlay_hwnd: isize,
    }

    impl ITfContextOwner_Impl for HostContextOwner_Impl {
        fn GetACPFromPoint(&self, _ptscreen: *const POINT, _dwflags: u32) -> windows::core::Result<i32> {
            Err(windows::core::Error::from(E_NOTIMPL))
        }

        fn GetTextExt(
            &self,
            _acpstart: i32,
            _acpend: i32,
            _prc: *mut RECT,
            _pfclipped: *mut BOOL,
        ) -> windows::core::Result<()> {
            Err(windows::core::Error::from(E_NOTIMPL))
        }

        fn GetScreenExt(&self) -> windows::core::Result<RECT> {
            // The active ink anchor defines the candidate/composition screen rect;
            // virtual-desktop negative coordinates pass through unchanged.
            let (left, top, right, bottom) =
                crate::spatial_ink::ink_composition_screen_rect().unwrap_or((0, 0, 0, 0));
            Ok(RECT { left, top, right, bottom })
        }

        fn GetStatus(&self) -> windows::core::Result<TS_STATUS> {
            Ok(unsafe { std::mem::zeroed() })
        }

        fn GetWnd(&self) -> windows::core::Result<HWND> {
            Ok(HWND(self.overlay_hwnd as *mut core::ffi::c_void))
        }

        fn GetAttribute(&self, _rguidattribute: *const windows::core::GUID) -> windows::core::Result<VARIANT> {
            Err(windows::core::Error::from(E_NOTIMPL))
        }
    }

    /// ITfThreadMgrEventSink: TSF focus leaving our document manager clears all
    /// candidate/composition state immediately so it cannot leak into the next
    /// activation. TSF document focus is internal; no Win32 focus API is called.
    #[implement(ITfThreadMgrEventSink)]
    pub(super) struct HostThreadEventSink {
        pub(super) tracker: Arc<Mutex<CandidateWindowTracker>>,
        /// Shared with the TextEditSink so focus loss clears committed-text
        /// history together with candidate state (new composition starts clean).
        pub(super) last_committed: Arc<Mutex<String>>,
    }

    impl ITfThreadMgrEventSink_Impl for HostThreadEventSink_Impl {
        fn OnInitDocumentMgr(&self, _pdim: windows::core::Ref<ITfDocumentMgr>) -> windows::core::Result<()> { Ok(()) }
        fn OnUninitDocumentMgr(&self, _pdim: windows::core::Ref<ITfDocumentMgr>) -> windows::core::Result<()> { Ok(()) }
        fn OnSetFocus(
            &self,
            _pdimfocus: windows::core::Ref<ITfDocumentMgr>,
            _pdimprevfocus: windows::core::Ref<ITfDocumentMgr>,
        ) -> windows::core::Result<()> {
            if crate::tsf_focus_proxy::is_active() {
                // The invisible EDIT focus proxy legitimately moves TSF focus to
                // the stock Win32 EDIT document while the user is composing.
                crate::tsf_focus_proxy::note_focus_skipped();
                return Ok(());
            }
            let cleared = self
                .tracker
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .focus_lost();
            self.last_committed
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clear();
            if cleared {
                crate::spatial_ink::set_candidate_snapshot(None);
                crate::spatial_ink::tsf_focus_lost();
            }
            Ok(())
        }
        fn OnPushContext(&self, _pic: windows::core::Ref<ITfContext>) -> windows::core::Result<()> { Ok(()) }
        fn OnPopContext(&self, _pic: windows::core::Ref<ITfContext>) -> windows::core::Result<()> { Ok(()) }
    }

    /// ITfUIElementSink boundary. Begin suppresses the OS candidate window;
    /// Update reads the active element through ITfUIElementMgr::GetUIElement
    /// (candidate-list strings) and republishes the shared tracker snapshot.
    /// Note: the Windows 0.101 TextServices metadata exposes no ITfUIElement
    /// GetRect method (only description/GUID/show); the active ink anchor from
    /// ITfContextOwner::GetScreenExt is what drives set_active_composition.
    #[implement(ITfUIElementSink)]
    pub(super) struct HostUiElementSink {
        pub(super) tracker: Arc<Mutex<CandidateWindowTracker>>,
    }

    pub(super) fn sync_candidate_list(
        tracker: &Arc<Mutex<CandidateWindowTracker>>,
        manager: &ITfUIElementMgr,
        id: u32,
    ) {
        let Ok(element) = (unsafe { manager.GetUIElement(id) }) else { return };
        let Ok(list) = element.cast::<ITfCandidateListUIElement>() else { return };
        let adapter = CandidateListElementAdapter::new(&list);
        let mut state = tracker
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = state.sync_candidate_list(&adapter);
    }

    impl ITfUIElementSink_Impl for HostUiElementSink_Impl {
        fn BeginUIElement(&self, id: u32, pbshow: *mut BOOL) -> windows::core::Result<()> {
            if !pbshow.is_null() {
                // Normal path suppresses the OS candidate window and draws the
                // read-only snapshot in the overlay. When the invisible EDIT
                // focus proxy is active, let Microsoft Pinyin's real candidate
                // window show for the focused EDIT while still tracking it.
                unsafe {
                    *pbshow = BOOL(if crate::tsf_focus_proxy::is_active() { 1 } else { 0 });
                }
            }
            let mut state = self
                .tracker
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let _ = state.begin_ui_element_boundary(id);
            Ok(())
        }

        fn UpdateUIElement(&self, id: u32) -> windows::core::Result<()> {
            {
                let mut state = self
                    .tracker
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let _ = state.update_ui_element(id);
            }
            publish_candidate_snapshot(&self.tracker);
            Ok(())
        }

        fn EndUIElement(&self, id: u32) -> windows::core::Result<()> {
            let mut state = self
                .tracker
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let _ = state.end_ui_element(id);
            drop(state);
            publish_candidate_snapshot(&self.tracker);
            Ok(())
        }
    }

    fn read_context_text(context: &ITfContext, ec: u32) -> Option<String> {
        unsafe {
            let range = context.GetStart(ec).ok()?;
            let mut shifted = 0i32;
            let _ = range.ShiftEnd(ec, i32::MAX, &mut shifted, std::ptr::null::<TF_HALTCOND>());
            let mut buffer = vec![0u16; 2048];
            let mut cch = 0u32;
            range.GetText(ec, 0, &mut buffer, &mut cch).ok()?;
            let count = (cch as usize).min(buffer.len());
            let text = String::from_utf16_lossy(&buffer[..count]);
            Some(text.trim_end_matches('\0').to_string())
        }
    }

    /// ITfTextEditSink -> committed text enters the same page buffer through
    /// the unified ink_text JSON message; no native pinyin state machine.
    #[implement(ITfTextEditSink)]
    pub(super) struct HostTextEditSink {
        pub(super) tracker: Arc<Mutex<CandidateWindowTracker>>,
        pub(super) last_committed: Arc<Mutex<String>>,
    }

    impl ITfTextEditSink_Impl for HostTextEditSink_Impl {
        fn OnEndEdit(
            &self,
            pic: windows::core::Ref<ITfContext>,
            ecreadonly: u32,
            _peditrecord: windows::core::Ref<ITfEditRecord>,
        ) -> windows::core::Result<()> {
            let active = self
                .tracker
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .is_ink_active();
            if !active {
                return Ok(());
            }
            let Ok(context) = pic.ok() else { return Ok(()) };
            let Some(text) = read_context_text(context, ecreadonly) else { return Ok(()) };
            if text.is_empty() {
                return Ok(());
            }
            let mut last = self
                .last_committed
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if *last == text {
                return Ok(());
            }
            let delta = text.strip_prefix(last.as_str()).unwrap_or(&text).to_string();
            *last = text;
            if !delta.is_empty() {
                let _ = crate::spatial_ink::emit_ink_text(&delta);
            }
            Ok(())
        }
    }

    pub(super) fn advise_thread_event_sink(
        thread_mgr: &windows::Win32::UI::TextServices::ITfThreadMgr,
        sink: &ITfThreadMgrEventSink,
    ) -> windows::core::Result<u32> {
        let source: windows::Win32::UI::TextServices::ITfSource = thread_mgr.cast()?;
        unsafe { source.AdviseSink(&ITfThreadMgrEventSink::IID, sink) }
    }

    pub(super) fn advise_text_edit_sink(
        context: &ITfContext,
        sink: &ITfTextEditSink,
    ) -> windows::core::Result<u32> {
        let source: windows::Win32::UI::TextServices::ITfSource = context.cast()?;
        unsafe { source.AdviseSink(&ITfTextEditSink::IID, sink) }
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    type TestTrace = Arc<Mutex<Vec<&'static str>>>;

    struct MockBackend {
        trace: TestTrace,
        fail_stage: Option<TsfInitStage>,
    }

    impl TsfHostBackend for MockBackend {
        fn start(&mut self) -> Result<u32, TsfHostError> {
            self.trace.lock().unwrap().push("start");
            if let Some(stage) = self.fail_stage {
                self.trace.lock().unwrap().push("start-failed");
                return Err(TsfHostError::new(stage, "mock backend failure"));
            }
            Ok(7)
        }

        fn shutdown(&mut self) {
            self.trace.lock().unwrap().push("shutdown");
        }
    }

    fn test_host(fail_stage: Option<TsfInitStage>) -> (TsfHost<MockBackend>, TestTrace) {
        let trace = Arc::new(Mutex::new(Vec::new()));
        let backend = MockBackend { trace: Arc::clone(&trace), fail_stage };
        let bounds = ImeRect::new(0, 0, 1920, 1080);
        let host = TsfHost::new(backend, 0x1234, bounds, (0, 0));
        (host, trace)
    }

    #[test]
    fn initialization_is_idempotent_and_shutdown_releases_once() {
        let (mut host, trace) = test_host(None);
        assert_eq!(host.phase(), TsfHostPhase::Uninitialized);
        assert!(!host.is_active());
        assert!(host.initialize());
        assert!(host.is_active());
        assert_eq!(host.client_id(), Some(7));
        assert_eq!(host.health().init_attempts, 1);
        assert_eq!(*trace.lock().unwrap(), vec!["start"]);

        let calls = trace.lock().unwrap().len();
        assert!(host.initialize());
        assert_eq!(trace.lock().unwrap().len(), calls, "repeat init must not call COM again");
        assert_eq!(host.health().init_attempts, 1);
        assert_eq!(host.client_id(), Some(7));

        host.shutdown();
        host.shutdown();
        assert_eq!(*trace.lock().unwrap(), vec!["start", "shutdown"]);
        assert_eq!(host.health().teardown_count, 1);
        assert_eq!(host.phase(), TsfHostPhase::Stopped);
        assert_eq!(host.client_id(), None);
        assert!(!host.initialize(), "a stopped one-shot host must not restart");
        assert_eq!(*trace.lock().unwrap(), vec!["start", "shutdown"]);
    }

    #[test]
    fn initialization_failure_is_observable_and_fallback_is_fail_open() {
        let (mut host, trace) = test_host(Some(TsfInitStage::Context));
        assert!(!host.initialize());
        let health = host.health();
        assert_eq!(health.phase, TsfHostPhase::Unavailable);
        assert!(health.is_unavailable());
        assert!(health.reason.as_deref().unwrap().contains("context: mock backend failure"));
        assert_eq!(health.init_attempts, 1);
        assert_eq!(health.init_failures, 1);
        assert_eq!(health.teardown_count, 1);
        assert_eq!(*trace.lock().unwrap(), vec!["start", "start-failed", "shutdown"]);

        let calls = trace.lock().unwrap().len();
        assert!(!host.initialize(), "unavailable is sticky and does not retry COM");
        assert_eq!(trace.lock().unwrap().len(), calls);
        assert_eq!(host.health().init_attempts, 1);
        assert_eq!(host.route_key_event(true), TsfKeyDelivery::Passthrough);
        assert_eq!(host.key_router().consumed, 0);
        assert_eq!(host.key_router().passthrough, 1);
        assert_eq!(host.set_active_composition(ImeRect::new(1, 2, 3, 4)), None);
        let snapped = serde_json::to_value(host.health()).unwrap();
        assert_eq!(snapped["phase"], "unavailable");
        assert!(snapped["reason"].as_str().unwrap().contains("context"));
        let roundtrip: TsfHostHealth = serde_json::from_value(snapped).unwrap();
        assert_eq!(roundtrip.phase, TsfHostPhase::Unavailable);
    }

    #[test]
    fn thread_exit_drops_host_and_releases_tsf_state() {
        let trace = Arc::new(Mutex::new(Vec::new()));
        let thread_trace = Arc::clone(&trace);
        let client = std::thread::spawn(move || {
            let backend = MockBackend { trace: thread_trace, fail_stage: None };
            let mut host = TsfHost::new(backend, 0x1234, ImeRect::new(0, 0, 800, 600), (0, 0));
            assert!(host.initialize());
            assert!(host.is_active());
            host.client_id()
        })
        .join()
        .expect("host lifecycle thread must not panic");
        assert_eq!(client, Some(7));
        assert_eq!(*trace.lock().unwrap(), vec!["start", "shutdown"]);
    }

    #[test]
    fn candidate_and_composition_state_clears_on_focus_loss_and_deactivation() {
        let (mut host, _trace) = test_host(None);
        assert!(host.initialize());
        assert_eq!(
            host.set_active_composition(ImeRect::new(300, 200, 420, 264)),
            None,
            "an active ink anchor alone has no candidate placement yet"
        );
        assert!(host.begin_ui_element(7));
        assert!(host.set_candidates(vec!["你好".to_string(), "泥嚎".to_string()], 0));
        let placement = host.update_ui_element(7).expect("placement for active ui element");
        assert_eq!(placement.ui_element_id, 7);
        assert_eq!(host.candidate_snapshot().candidates.len(), 2);
        assert_eq!(host.candidate_snapshot().ui_element_id, Some(7));

        assert!(host.focus_lost());
        let after_focus = host.candidate_snapshot();
        assert!(after_focus.candidates.is_empty());
        assert_eq!(after_focus.ui_element_id, None);
        assert_eq!(after_focus.client_rect, None);
        assert!(!host.is_ink_active());
        assert!(!host.begin_ui_element(8), "old candidates must not leak into the next activation");
        assert_eq!(host.health().focus_lost_clears, 1);

        assert!(host.set_active_composition(ImeRect::new(300, 200, 420, 264)).is_none());
        assert!(host.begin_ui_element(8));
        assert!(host.candidate_snapshot().candidates.is_empty());
        assert!(host.deactivate_ink());
        assert!(!host.is_ink_active());
        assert_eq!(host.health().ink_deactivations, 1);
    }


    #[test]
    fn negative_virtual_desktop_anchor_maps_to_client_relative_candidate_rect() {
        let trace = Arc::new(Mutex::new(Vec::new()));
        let backend = MockBackend { trace, fail_stage: None };
        let mut host = TsfHost::new(
            backend,
            0x1234,
            ImeRect::new(-1920, 0, 0, 1080),
            (-1920, 0),
        );
        assert!(host.initialize());
        let screen = ImeRect::new(-1900, 100, -1700, 140);
        assert_eq!(host.set_active_composition(screen), None);
        assert!(host.begin_ui_element(7));
        let placement = host.update_ui_element(7).expect("active ui element placement");
        assert_eq!(placement.screen_rect, screen);
        assert_eq!(placement.client_rect, ImeRect::new(20, 100, 220, 140));
        assert_eq!(placement.client_point, crate::ime_candidate::ImePoint { x: 20, y: 100 });
    }

    #[test]
    fn key_router_consumes_only_active_tsf_results_and_queue_is_bounded() {
        let (mut host, _trace) = test_host(None);
        assert_eq!(host.route_key_event(true), TsfKeyDelivery::Passthrough,
            "inactive host must fail open to the existing JSON path");
        assert!(host.initialize());
        assert_eq!(host.route_key_event(true), TsfKeyDelivery::Consumed);
        assert_eq!(host.route_key_event(false), TsfKeyDelivery::Passthrough);
        assert_eq!(host.key_router().seen, 3);
        assert_eq!(host.key_router().consumed, 1);
        assert_eq!(host.key_router().passthrough, 2);

        for vk in 0..TSF_HOST_KEY_QUEUE_CAPACITY as u32 {
            assert!(host.enqueue_key(TsfKeyEvent::new(vk, true)));
        }
        assert!(!host.enqueue_key(TsfKeyEvent::new(99, true)));
        assert_eq!(host.key_queue_len(), TSF_HOST_KEY_QUEUE_CAPACITY);
        assert_eq!(host.key_queue_dropped(), 1);
        let drained = host.drain_keys();
        assert_eq!(drained.len(), TSF_HOST_KEY_QUEUE_CAPACITY);
        assert_eq!(drained[0].vk, 0);
        assert_eq!(drained.last().unwrap().vk, 63);
        assert!(host.drain_keys().is_empty());
    }


    #[test]
    fn key_queue_push_try_lock_never_blocks_on_contention_and_counts_the_drop() {
        let queue = TsfKeyQueue::new(4);
        let held = queue.events.lock().unwrap();
        let started = std::time::Instant::now();
        assert!(!queue.push(TsfKeyEvent::new(65, true)));
        assert!(started.elapsed() < std::time::Duration::from_millis(50),
            "push must return immediately when the hook-side mutex is contended");
        assert_eq!(queue.dropped(), 1);
        drop(held);
        assert!(queue.is_empty());
        assert!(queue.push(TsfKeyEvent::new(65, true)), "once uncontended the same push succeeds");
        assert_eq!(queue.len(), 1);
        assert_eq!(queue.dropped(), 1);
    }

    #[test]
    fn tsf_host_env_switch_defaults_on_and_disabled_initialization_is_observable() {
        assert!(tsf_host_enabled_from(None));
        assert!(tsf_host_enabled_from(Some("")));
        assert!(tsf_host_enabled_from(Some("1")));
        assert!(tsf_host_enabled_from(Some("true")));
        for raw in [Some("0"), Some(" 0 "), Some("false"), Some("off"), Some("no")] {
            assert!(!tsf_host_enabled_from(raw), "{raw:?} must roll back to the ASCII path");
        }
        let (mut host, trace) = test_host(None);
        assert!(!host.initialize_with_switch(false));
        assert_eq!(host.phase(), TsfHostPhase::Unavailable);
        assert!(host.health().reason.as_deref().unwrap().contains("NEWTYPE_TSF_HOST=0"));
        assert!(trace.lock().unwrap().is_empty(), "disabled host must never touch COM");
        assert_eq!(host.route_key_event(true), TsfKeyDelivery::Passthrough);
    }


    #[test]
    fn mocked_tsf_key_down_true_emits_no_ink_key_and_false_replays_identical_json() {
        let _guard = crate::claims::test_guard();
        crate::claims::debug_reset();
        set_host_routing_active(false);
        let _ = take_host_keys();
        crate::spatial_ink::ink_set_active(true);
        crate::webview2_layer::debug_clear_outbox_for_tests();
        crate::spatial_ink::ink_forward_key(65, true);
        let baseline = crate::webview2_layer::debug_take_outbox_json_for_tests();
        let baseline_key = baseline
            .iter()
            .find(|json| json.contains("\"kind\":\"ink_key\"") && json.contains("\"vk\":65"))
            .cloned()
            .expect("legacy forward must emit ink_key");
        let (mut host, _trace) = test_host(None);
        assert!(host.initialize());

        // mock TestKeyDown = true -> TSF consumed: the production service loop
        // would skip ink_forward_key_legacy, so outbox receives no ink_key.
        crate::webview2_layer::debug_clear_outbox_for_tests();
        assert_eq!(host.route_key_event(true), TsfKeyDelivery::Consumed);
        assert!(crate::webview2_layer::debug_take_outbox_json_for_tests().is_empty(),
            "consumed mock key must not append ink_key JSON");

        // mock TestKeyDown = false -> PassThrough: replay existing JSON bytes.
        crate::webview2_layer::debug_clear_outbox_for_tests();
        assert_eq!(host.route_key_event(false), TsfKeyDelivery::Passthrough);
        crate::spatial_ink::ink_forward_key_legacy(65, true);
        let replay = crate::webview2_layer::debug_take_outbox_json_for_tests();
        let replay_key = replay
            .iter()
            .find(|json| json.contains("\"kind\":\"ink_key\"") && json.contains("\"vk\":65"))
            .cloned()
            .expect("pass-through must emit the legacy ink_key");
        assert_eq!(baseline_key, replay_key, "TSF pass-through must preserve exact ink_key bytes");

        crate::spatial_ink::ink_set_active(false);
        crate::webview2_layer::debug_clear_outbox_for_tests();
        crate::claims::debug_reset();
    }

    #[test]
    fn zero_focus_contract_and_tsf_only_source_are_preserved() {
        let source = include_str!("tsf_host.rs");
        for forbidden in [
            concat!("SetForeground", "Window"),
            concat!("Send", "Input"),
            concat!("Switch", "Desktop"),
            concat!("SetActive", "Window"),
            concat!("AttachThread", "Input"),
        ] {
            assert!(!source.contains(forbidden), "forbidden focus path token: {forbidden}");
        }
        assert!(source.contains("CLSID_TF_ThreadMgr"));
        assert!(source.contains("thread_mgr.SetFocus(&document_mgr)"));
        assert!(source.contains("thread_mgr.Deactivate()"));
        assert!(HOST_ZERO_FOCUS_CONTRACT.contains("no Win32 foreground activation"));
    }

    fn contract_key_set(value: &serde_json::Value) -> std::collections::BTreeSet<String> {
        value
            .as_object()
            .expect("tsfHost diagnostics must be a JSON object")
            .keys()
            .cloned()
            .collect()
    }

    #[test]
    fn host_status_always_reports_honest_availability_and_degradation() {
        let disabled = HostStatusFacts::default().into_status();
        assert!(!disabled.routing_active);
        assert!(!disabled.candidate_visible);
        assert_eq!(
            disabled.unavailable_reason.as_deref(),
            Some(HOST_STATUS_DISABLED_REASON),
            "NEWTYPE_TSF_HOST=0 must surface an honest unavailable reason"
        );

        let disabled_stale = HostStatusFacts {
            enabled: false,
            routing_active: true,
            candidate_visible: true,
            key_sink_degraded_reason: Some("advise KeyEventSink: E_INVALIDARG".into()),
            key_consumed: true,
            ..HostStatusFacts::default()
        }
        .into_status();
        assert!(!disabled_stale.routing_active, "a disabled host must never look active");
        assert!(!disabled_stale.candidate_visible, "a disabled host cannot advertise a candidate");
        assert!(
            disabled_stale.key_sink_degraded_reason.is_none(),
            "the rollback reason must outrank a stale degradation reason"
        );
        assert!(!disabled_stale.key_consumed, "a disabled host cannot claim observed TIP consumption");

        let idle = HostStatusFacts { enabled: true, ..HostStatusFacts::default() }.into_status();
        assert!(!idle.routing_active);
        assert_eq!(idle.unavailable_reason.as_deref(), Some(HOST_STATUS_INACTIVE_REASON));
        assert!(HOST_STATUS_INACTIVE_REASON.contains("inactive"));

        let failed = HostStatusFacts {
            enabled: true,
            unavailable_reason: Some("thread_manager: denied".into()),
            ..HostStatusFacts::default()
        }
        .into_status();
        assert_eq!(failed.unavailable_reason.as_deref(), Some("thread_manager: denied"));

        let active = HostStatusFacts {
            enabled: true,
            routing_active: true,
            candidate_visible: true,
            candidate_seen: 2,
            commit_seen: 1,
            queue_drops: 3,
            key_consumed: true,
            unavailable_reason: Some("stale init failure".into()),
            ..HostStatusFacts::default()
        }
        .into_status();
        assert!(active.routing_active);
        assert!(active.unavailable_reason.is_none(), "an active route must not advertise stale failure");
        assert_eq!(active.candidate_seen, 2);
        assert_eq!(active.commit_seen, 1);
        assert_eq!(active.queue_drops, 3);
        assert!(active.key_consumed);

        let degraded = HostStatusFacts {
            enabled: true,
            routing_active: true,
            key_sink_degraded_reason: Some("advise KeyEventSink: E_INVALIDARG".into()),
            ..HostStatusFacts::default()
        }
        .into_status();
        assert!(degraded.routing_active);
        assert!(degraded.unavailable_reason.is_none());
        assert_eq!(
            degraded.key_sink_degraded_reason.as_deref(),
            Some("advise KeyEventSink: E_INVALIDARG")
        );
    }

    #[test]
    fn host_status_serializes_the_exact_ts_strict_contract_fields() {
        let full = crate::protocol::SpatialInkImeStatus {
            routing_active: true,
            candidate_visible: true,
            candidate_seen: 2,
            commit_seen: 1,
            queue_drops: 3,
            unavailable_reason: Some("thread_manager: denied".into()),
            key_sink_degraded_reason: Some("advise KeyEventSink: E_INVALIDARG".into()),
            key_consumed: true,
        };
        let wire = serde_json::to_value(&full).unwrap();
        assert_eq!(
            contract_key_set(&wire),
            std::collections::BTreeSet::from([
                "routingActive".to_string(),
                "candidateVisible".to_string(),
                "candidateSeen".to_string(),
                "commitSeen".to_string(),
                "queueDrops".to_string(),
                "unavailableReason".to_string(),
                "keySinkDegradedReason".to_string(),
                "keyConsumed".to_string(),
            ]),
            "tsfHost must exactly match the TS strict schema field contract",
        );
        assert_eq!(wire["routingActive"], true);
        assert_eq!(wire["candidateVisible"], true);
        assert_eq!(wire["candidateSeen"], 2);
        assert_eq!(wire["commitSeen"], 1);
        assert_eq!(wire["queueDrops"], 3);
        assert_eq!(wire["unavailableReason"], "thread_manager: denied");
        assert_eq!(wire["keySinkDegradedReason"], "advise KeyEventSink: E_INVALIDARG");
        assert_eq!(wire["keyConsumed"], true);
        let decoded: crate::protocol::SpatialInkImeStatus = serde_json::from_value(wire).unwrap();
        assert_eq!(decoded, full);

        let idle = HostStatusFacts { enabled: true, ..HostStatusFacts::default() }.into_status();
        let idle_wire = serde_json::to_value(&idle).unwrap();
        assert_eq!(
            contract_key_set(&idle_wire),
            std::collections::BTreeSet::from([
                "routingActive".to_string(),
                "candidateVisible".to_string(),
                "unavailableReason".to_string(),
            ]),
            "zero counters and absent degradation reasons stay omitted on the wire",
        );
        assert_eq!(idle_wire["routingActive"], false);
        assert_eq!(idle_wire["candidateVisible"], false);
        assert!(idle_wire["unavailableReason"].as_str().is_some_and(|reason| !reason.is_empty()));
        assert!(idle_wire.get("candidateSeen").is_none());
        assert!(idle_wire.get("commitSeen").is_none());
        assert!(idle_wire.get("queueDrops").is_none());
        assert!(idle_wire.get("keySinkDegradedReason").is_none());
    }


    #[cfg(windows)]
    #[test]
    fn windows_backend_smoke_reports_active_or_unavailable_without_panicking() {
        use windows::Win32::UI::WindowsAndMessaging::{PeekMessageW, MSG, PM_NOREMOVE};
        use windows::Win32::System::Com::{
            CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED,
        };

        unsafe {
            let mut queue_probe = MSG::default();
            let _ = PeekMessageW(&mut queue_probe, None, 0, 0, PM_NOREMOVE);
            if CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_err() {
                return; // COM unavailable in this offline harness: fallback is the expected state
            }
            let mut host = TsfHost::new(
                WindowsTsfBackend::new(),
                0x1234,
                ImeRect::new(0, 0, 800, 600),
                (0, 0),
            );
            let active = host.initialize();
            eprintln!("round50 windows TSF smoke: active={active} phase={:?} reason={:?}", host.phase(), host.health().reason);
            if active {
                assert!(host.is_active());
                assert!(host.health().reason.is_none());
                assert!(host.client_id().is_some());
                let backend = host.backend.as_ref().expect("active host has backend");
                assert!(
                    host.health().key_sink_degraded_reason.is_none(),
                    "the invalid app-level key-sink advice must not be attempted or recorded"
                );
                assert!(backend.ui_manager.is_some(), "active host owns ITfUIElementMgr");
                let mut backend = host.backend.take().expect("take active backend for shutdown assertions");
                backend.shutdown();
                assert!(backend.ui_manager.is_none(), "shutdown must release the UI element manager reference");
                host.shutdown();
                assert_eq!(host.phase(), TsfHostPhase::Stopped);
            } else {
                assert_eq!(host.phase(), TsfHostPhase::Unavailable);
                assert!(host.health().reason.as_deref().is_some_and(|reason| !reason.is_empty()));
            }
            drop(host);
            CoUninitialize();
        }
    }

    #[derive(Clone)]
    struct HistoryProbeBackend {
        committed: Arc<Mutex<String>>,
        resets: Arc<Mutex<u32>>,
        degraded_reason: Option<String>,
    }

    impl TsfHostBackend for HistoryProbeBackend {
        fn start(&mut self) -> Result<u32, TsfHostError> { Ok(17) }
        fn shutdown(&mut self) {}
        fn key_sink_degraded_reason(&self) -> Option<String> { self.degraded_reason.clone() }
        fn reset_text_edit_history(&mut self) {
            *self.resets.lock().unwrap() += 1;
            self.committed.lock().unwrap().clear();
        }
    }

    #[test]
    fn key_sink_degraded_reason_is_optional_on_the_health_wire_shape() {
        let history = Arc::new(Mutex::new(String::new()));
        let resets = Arc::new(Mutex::new(0));
        let degraded = "advise KeyEventSink: E_INVALIDARG";
        let mut host = TsfHost::new(
            HistoryProbeBackend {
                committed: Arc::clone(&history),
                resets: Arc::clone(&resets),
                degraded_reason: Some(degraded.to_string()),
            },
            0x1234, ImeRect::new(0, 0, 800, 600), (0, 0),
        );
        assert!(host.initialize());
        assert_eq!(host.health().key_sink_degraded_reason.as_deref(), Some(degraded));
        let wire = serde_json::to_value(host.health()).unwrap();
        assert_eq!(wire["keySinkDegradedReason"], degraded);
        let (mut plain, _trace) = test_host(None);
        assert!(plain.initialize());
        let wire = serde_json::to_value(plain.health()).unwrap();
        assert!(wire.get("keySinkDegradedReason").is_none(), "healthy wire format must be unchanged");
    }

    #[test]
    fn focus_loss_and_deactivate_reset_shared_text_edit_history() {
        let history = Arc::new(Mutex::new("你好".to_string()));
        let resets = Arc::new(Mutex::new(0));
        let mut host = TsfHost::new(
            HistoryProbeBackend { committed: Arc::clone(&history), resets: Arc::clone(&resets), degraded_reason: None },
            0x1234, ImeRect::new(0, 0, 800, 600), (0, 0),
        );
        assert!(host.initialize());
        assert!(host.set_active_composition(ImeRect::new(10, 20, 110, 60)).is_none());
        assert!(host.begin_ui_element(3));
        assert!(host.focus_lost());
        assert!(history.lock().unwrap().is_empty(), "focus loss must reset last_committed");
        assert_eq!(*resets.lock().unwrap(), 1);
        assert!(host.set_active_composition(ImeRect::new(10, 20, 110, 60)).is_none());
        assert!(host.begin_ui_element(4));
        *history.lock().unwrap() = "世界".to_string();
        assert!(host.deactivate_ink());
        assert!(history.lock().unwrap().is_empty(), "deactivate must reset last_committed");
        assert_eq!(*resets.lock().unwrap(), 2);
    }

    #[cfg(windows)]
    #[test]
    fn real_backend_resets_shared_last_committed_history() {
        let mut backend = WindowsTsfBackend::new();
        let shared = Arc::clone(&backend.last_committed);
        *shared.lock().unwrap() = "你好".to_string();
        backend.reset_text_edit_history();
        assert!(shared.lock().unwrap().is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn disabled_and_inactive_service_clear_queued_hook_keys() {
        let _guard = crate::claims::test_guard();
        let _ = take_host_keys();
        assert!(host_key_queue().push(TsfKeyEvent::new(65, true)));
        service_overlay_thread_with_switch(0, false);
        assert!(host_key_queue().is_empty(), "disabled TSF host must drop queued raw keys");

        crate::claims::debug_reset();
        crate::spatial_ink::ink_set_active(false);
        HOST_DEACTIVATE_PENDING.store(false, Ordering::Release);
        assert!(host_key_queue().push(TsfKeyEvent::new(66, true)));
        service_overlay_thread_with_switch(0, true);
        assert!(host_key_queue().is_empty(), "inactive ink must drop queued raw keys");
        HOST_DEACTIVATE_PENDING.store(false, Ordering::Release);
    }

    #[cfg(windows)]
    #[test]
    fn deactivate_pending_service_clears_queued_hook_keys() {
        let _guard = crate::claims::test_guard();
        crate::claims::debug_reset();
        let _ = take_host_keys();
        crate::spatial_ink::ink_set_active(true);
        HOST_DEACTIVATE_PENDING.store(true, Ordering::Release);
        assert!(host_key_queue().push(TsfKeyEvent::new(67, true)));
        service_overlay_thread_with_switch(0, true);
        assert!(host_key_queue().is_empty(), "deactivate_pending must drop queued raw keys");
        assert!(!host_routing_active());
        crate::spatial_ink::ink_set_active(false);
        HOST_DEACTIVATE_PENDING.store(false, Ordering::Release);
        crate::claims::debug_reset();
    }
}
