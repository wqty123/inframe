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
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::ime_candidate::{
    CandidateWindowSnapshot, CandidateWindowTracker, CompositionWindowPlacement, ImeRect,
};

/// Zero-focus contract for the host side: only TSF thread-local COM activation
/// and document focus are allowed. There is no OS foreground activation, no
/// simulated keyboard/mouse input and no desktop switch in this path.
pub const HOST_ZERO_FOCUS_CONTRACT: &str = "TSF thread-local COM activation only: no Win32 foreground activation, no synthetic input, no desktop switch; candidate state never outlives an inactive host";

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
        let mut events = self.events.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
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
    candidate_tracker: CandidateWindowTracker,
    key_queue: TsfKeyQueue,
    key_router: TsfKeyRouter,
}

impl<B: TsfHostBackend> TsfHost<B> {
    pub fn new(
        backend: B,
        overlay_hwnd: isize,
        screen_bounds: ImeRect,
        client_origin: (i32, i32),
    ) -> Self {
        Self {
            backend: Some(backend),
            health: TsfHostHealth::default(),
            client_id: None,
            candidate_tracker: CandidateWindowTracker::new(overlay_hwnd, screen_bounds, client_origin),
            key_queue: TsfKeyQueue::default(),
            key_router: TsfKeyRouter::default(),
        }
    }

    pub fn initialize(&mut self) -> bool {
        match self.health.phase {
            TsfHostPhase::Active => return true,
            TsfHostPhase::Unavailable | TsfHostPhase::Stopped => return false,
            TsfHostPhase::Uninitialized => {}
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
                self.candidate_tracker.deactivate();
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
        self.candidate_tracker.deactivate();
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
        self.candidate_tracker.snapshot()
    }

    pub fn is_ink_active(&self) -> bool {
        self.candidate_tracker.is_ink_active()
    }

    pub fn composition_screen_rect(&self) -> Option<ImeRect> {
        self.candidate_tracker.composition_screen_rect()
    }

    pub fn set_active_composition(&mut self, screen_rect: ImeRect) -> Option<CompositionWindowPlacement> {
        if !self.is_active() {
            return None;
        }
        self.candidate_tracker.set_active_composition(screen_rect)
    }

    pub fn begin_ui_element(&mut self, id: u32) -> bool {
        self.is_active() && self.candidate_tracker.begin_ui_element(id)
    }

    pub fn update_ui_element(&mut self, id: u32) -> Option<CompositionWindowPlacement> {
        if !self.is_active() {
            return None;
        }
        self.candidate_tracker.update_ui_element(id)
    }

    pub fn end_ui_element(&mut self, id: u32) -> bool {
        self.is_active() && self.candidate_tracker.end_ui_element(id)
    }

    pub fn set_candidates(&mut self, candidates: Vec<String>, selected_index: usize) -> bool {
        self.is_active() && self.candidate_tracker.set_candidates(candidates, selected_index)
    }

    /// Focus loss must clear candidate and composition state immediately so a
    /// stale candidate cannot leak into the next activation.
    pub fn focus_lost(&mut self) -> bool {
        let cleared = self.candidate_tracker.focus_lost();
        if cleared {
            self.health.focus_lost_clears += 1;
        }
        cleared
    }

    /// ink_set_active(false), Esc undo, TTL fuse and disconnect all converge
    /// here in the later wiring; state must clear even when the host is inactive.
    pub fn deactivate_ink(&mut self) -> bool {
        let cleared = self.candidate_tracker.deactivate();
        if cleared {
            self.health.ink_deactivations += 1;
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
            client_id: None,
            activated: false,
            context_pushed: false,
        }
    }

    pub fn keystroke_manager_available(&self) -> bool {
        self.keystroke_mgr.is_some()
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
    fn start(&mut self) -> Result<u32, TsfHostError> {
        use windows::core::Interface;
        use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
        use windows::Win32::UI::TextServices::{
            ITfContext, ITfKeystrokeMgr, ITfThreadMgr, CLSID_TF_ThreadMgr,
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
            if let Err(error) = document_mgr.CreateContext(
                client_id,
                0,
                None::<&windows::core::IUnknown>,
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

            let keystroke_mgr: ITfKeystrokeMgr = match thread_mgr.cast() {
                Ok(manager) => manager,
                Err(error) => {
                    self.shutdown();
                    return Err(TsfHostError::new(
                        TsfInitStage::KeystrokeManager,
                        error.to_string(),
                    ));
                }
            };
            self.keystroke_mgr = Some(keystroke_mgr);

            if let Err(error) = thread_mgr.SetFocus(&document_mgr) {
                self.shutdown();
                return Err(TsfHostError::new(TsfInitStage::ThreadFocus, error.to_string()));
            }
            Ok(client_id)
        }
    }

    fn shutdown(&mut self) {
        use windows::Win32::UI::TextServices::ITfDocumentMgr;
        unsafe {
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
    fn zero_focus_contract_and_tsf_only_source_are_preserved() {
        let source = include_str!("tsf_host.rs");
        for forbidden in [
            concat!("SetForeground", "Window"),
            concat!("Send", "Input"),
            concat!("Switch", "Desktop"),
            concat!("Win32::UI::", "Input::", "KeyboardAndMouse"),
            concat!("Win32::UI::", "WindowsAndMessaging"),
        ] {
            assert!(!source.contains(forbidden), "forbidden focus path token: {forbidden}");
        }
        assert!(source.contains("CLSID_TF_ThreadMgr"));
        assert!(source.contains("thread_mgr.SetFocus(&document_mgr)"));
        assert!(source.contains("thread_mgr.Deactivate()"));
        assert!(HOST_ZERO_FOCUS_CONTRACT.contains("no Win32 foreground activation"));
    }

    #[cfg(windows)]
    #[test]
    fn windows_backend_smoke_reports_active_or_unavailable_without_panicking() {
        use windows::Win32::System::Com::{
            CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED,
        };

        unsafe {
            if CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_err() {
                return; // COM unavailable in this offline harness: fallback is the expected state
            }
            let mut host = TsfHost::new(
                WindowsTsfBackend::new(),
                0x1234,
                ImeRect::new(0, 0, 800, 600),
                (0, 0),
            );
            if host.initialize() {
                assert!(host.is_active());
                assert!(host.health().reason.is_none());
                assert!(host.client_id().is_some());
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
}
