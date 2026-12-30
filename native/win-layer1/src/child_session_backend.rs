//! Windows Child Session execution backend (issue #90).
//!
//! [`crate::child_session`] owns the read-only WTS probe/enable and the pure
//! SKU/build/route classification. This module is the explicit, modular layer
//! above that probe:
//!
//! * [`ChildSessionBackend`] — opt-in-gated launch/attach/keepalive phase machine.
//! * [`rdp_client`] — loopback-only endpoint validation, a live TCP reachability
//!   probe and the headless-RDP-client boundary (open-source-first: FreeRDP plan).
//! * [`dwm_keepalive`] — liveness policy for the offscreen child-session DWM host.
//! * [`routing`] — occluded-window capture/input lane decisions and interfaces.
//!
//! # Hard gates
//! 1. Universal semantic interposition — routing is keyed by `session_id`, `hwnd`
//!    and capability only; there is no process-name or scenario special case.
//! 2. Zero border/focus/cursor hijacking — no code here calls `SendInput`,
//!    `SetCursorPos`, `SetForegroundWindow`, `SwitchDesktop` or `SetThreadDesktop`.
//!    The child session has its own cursor/focus; the main desktop keeps theirs.
//! 3. Zero scenario-specific hacks — no WeChat/Qt/Electron branches exist here.
//! 4. Open-source-first (#63) — the RDP boundary targets FreeRDP instead of
//!    reimplementing the RDP stack, and no third-party kernel driver is loaded.
//! 5. Clean fallback/error boundaries — every gate/denial is a typed snake_case
//!    code and the default fallback is `main_session_uia`.
//! 6. 10s E2E / <50ms local deterministic ops — no blocking sleeps live here:
//!    phase transitions, keepalive policy and routing decisions are pure O(1)
//!    operations, and the only I/O (a localhost TCP accept probe) is bounded by
//!    [`rdp_client::LOOPBACK_PROBE_TIMEOUT`].
//!
//! # Honest verification boundary
//! Implemented and unit-tested: capability/opt-in gating, the phase machine,
//! loopback endpoint validation, localhost TCP reachability, the DWM keepalive
//! policy, capture/input routing and the headless FreeRDP launch plan.
//!
//! Not claimed by this module: an RDP protocol handshake/logon, a created child
//! session, DWM composition sampling, or in-session capture/input. Those are
//! hardware-gated acceptance items (Windows Pro/Enterprise/Workstation and a
//! running TermService listener). [`rdp_client::LoopbackRdpClientPoC::connect`]
//! therefore returns a structured `headless_client_not_configured` error instead
//! of opening a visible window or pretending a session exists.

use crate::child_session::{
    ChildSessionCapability, ChildSessionClassification, ChildSessionRouteTier,
};
use serde::{Deserialize, Serialize};

/// Lifecycle phase of the child-session backend.
///
/// ```text
/// Unsupported / Disabled / Unverified   (no launch without explicit opt-in)
/// Disabled --(explicit WTS enable + re-probe)--> Ready
/// Ready --(opt-in + loopback listener reachable)--> Launching
/// Launching --(session-attach evidence)--> Active
/// Active --(keepalive miss)--> Degraded --(recovered)--> Active
/// Degraded --(reconnect exhausted)--> Fallback
/// Launching --(failed)--> Fallback
/// any --(stop)--> Stopped
/// ```
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChildSessionBackendPhase {
    /// The probe classified this host/build as unable to host child sessions.
    Unsupported,
    /// Supported SKU/build, but the machine-wide child-session switch is off.
    /// Only the explicit `enable_child_sessions()` call may change that.
    Disabled,
    /// `WTSIsChildSessionsEnabled` is true but the SKU/build heuristic cannot
    /// vouch for this host (the observed Windows Home live-enabled case).
    /// Launch is gated behind the explicit `accept_unverified_sku` opt-in.
    Unverified,
    /// Child sessions are enabled and no launch has been attempted.
    Ready,
    /// Explicit opt-in launch requested; waiting for session-attach evidence.
    Launching,
    /// A child session was attached after an explicit opt-in launch.
    Active,
    /// The keepalive lost the transport; a reconnect is in progress.
    Degraded,
    /// Launch or keepalive failed: the caller must take the `main_session_uia` route.
    Fallback,
    /// Explicitly stopped; terminal until a fresh probe builds a new backend.
    Stopped,
}

impl ChildSessionBackendPhase {
    /// True only while a verified child session is attached and healthy.
    pub fn is_active(self) -> bool {
        matches!(self, Self::Active)
    }

    /// Terminal phases require a fresh probe before another launch attempt.
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Unsupported | Self::Fallback | Self::Stopped)
    }
}

/// Pure route-tier fallback for a phase: only a healthy attached (`Active`)
/// child session may route off the safe default; every other phase is
/// `main_session_uia`. Kept free of backend/global state for RPC status tests.
pub fn route_tier_for_phase(phase: ChildSessionBackendPhase) -> ChildSessionRouteTier {
    match phase {
        ChildSessionBackendPhase::Active => ChildSessionRouteTier::ChildSession,
        _ => ChildSessionRouteTier::MainSessionUia,
    }
}

/// Explicit opt-in flags for a child-session launch. `Default` is all false:
/// nothing in this module ever opts in on the user's behalf.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
// Round100: explicit opt-in is a closed wire shape. Missing/wrong-type fields are
// already rejected by the derive; unknown fields must not be silently ignored by
// the strict deserializer either (callers parse opt-ins via this type or via the
// canonical camelCase fields).
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChildSessionLaunchOptIn {
    /// The user explicitly opted into launching a child session (and, when it is
    /// still off, into calling the separate `WTSEnableChildSessions` switch).
    pub child_session: bool,
    /// The user explicitly accepted a SKU/build the heuristic cannot vouch for,
    /// e.g. Windows Home where the live WTS probe happens to report enabled.
    pub accept_unverified_sku: bool,
}

/// Machine-readable reason a launch request was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LaunchGateCode {
    UnsupportedHost,
    ChildSessionsDisabled,
    OptInRequired,
    UnverifiedSkuOptInRequired,
    TransportUnreachable,
    InvalidPhase,
    InvalidSessionId,
    InvalidAttachEvidence,
    /// The injectable lifecycle port could not start the headless launch; the
    /// machine is back on the terminal `Fallback`/`main_session_uia` route.
    LaunchFailed,
}

/// Typed gate error; the caller falls back to `main_session_uia` on any denial.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendGateError {
    pub code: LaunchGateCode,
    pub message: String,
}

impl BackendGateError {
    fn new(code: LaunchGateCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for BackendGateError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{:?}: {}", self.code, self.message)
    }
}

impl std::error::Error for BackendGateError {}

/// Serializable backend status. It never carries a raw handle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildSessionBackendStatus {
    pub phase: ChildSessionBackendPhase,
    pub child_sessions_enabled: bool,
    pub unverified_sku: bool,
    pub transport_reachable: bool,
    pub session_id: Option<u32>,
    pub launch_attempts: u32,
    /// True only after a session was attached (never set by a probe or a launch).
    pub session_attached: bool,
    /// `child_session` only while `phase == Active`; otherwise `main_session_uia`.
    pub route: ChildSessionRouteTier,
    pub reason: Option<String>,
}

impl ChildSessionBackendStatus {
    /// Pure read-only status for an RPC probe classification. No launch, attach,
    /// enable or loopback probe is attempted; `route` is derived solely from
    /// the resulting phase via [`route_tier_for_phase`] (default main_session_uia).
    pub fn from_classification(classification: &ChildSessionClassification) -> Self {
        ChildSessionBackend::from_classification(classification).status()
    }
}

/// Evidence gathered from a fresh WTS enumeration after a loopback launch.
/// A bare session id is not enough: the session must be active, must be new
/// since the launch request, and must never be the daemon's own session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionAttachEvidence {
    pub session_id: u32,
    pub active: bool,
    pub new_since_launch: bool,
}

/// Explicit, opt-in-gated child-session backend state machine.
///
/// It never calls WTS itself: the caller runs the read-only
/// [`crate::child_session::probe_child_sessions`] and (only after explicit opt-in)
/// [`crate::child_session::enable_child_sessions`], then constructs this state
/// machine from the fresh classification. Launch requests must carry explicit
/// opt-in flags, a reachable loopback listener and — to become `Active` — real
/// session-attach evidence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChildSessionBackend {
    phase: ChildSessionBackendPhase,
    child_sessions_enabled: bool,
    unverified_sku: bool,
    transport_reachable: bool,
    session_id: Option<u32>,
    launch_attempts: u32,
    reason: Option<String>,
}

impl ChildSessionBackend {
    /// Initial phase from a read-only probe classification. Enables/launches nothing.
    pub fn from_classification(classification: &ChildSessionClassification) -> Self {
        let heuristic_supports =
            classification.child_session_supported && classification.build_supported;
        let (phase, reason) = match classification.capability {
            ChildSessionCapability::Unsupported => (
                ChildSessionBackendPhase::Unsupported,
                Some(classification.reason.clone()),
            ),
            ChildSessionCapability::ProbeOnly => (
                ChildSessionBackendPhase::Disabled,
                Some(classification.reason.clone()),
            ),
            ChildSessionCapability::Ready if !classification.build_supported => (
                ChildSessionBackendPhase::Unsupported,
                Some(
                    "Windows build is below the minimum child-session build; a live enabled reading cannot override the hard build floor — use main_session_uia".to_string(),
                ),
            ),
            ChildSessionCapability::Ready if heuristic_supports => {
                (ChildSessionBackendPhase::Ready, None)
            }
            ChildSessionCapability::Ready => (
                ChildSessionBackendPhase::Unverified,
                Some(
                    "WTSIsChildSessionsEnabled reports enabled but the SKU/build heuristic cannot vouch for this host (e.g. Windows Home); launching requires the explicit accept_unverified_sku opt-in".to_string(),
                ),
            ),
        };
        Self {
            phase,
            child_sessions_enabled: classification.capability == ChildSessionCapability::Ready,
            unverified_sku: phase == ChildSessionBackendPhase::Unverified,
            transport_reachable: false,
            session_id: None,
            launch_attempts: 0,
            reason,
        }
    }

    pub fn phase(&self) -> ChildSessionBackendPhase {
        self.phase
    }

    pub fn child_sessions_enabled(&self) -> bool {
        self.child_sessions_enabled
    }

    pub fn transport_reachable(&self) -> bool {
        self.transport_reachable
    }

    pub fn session_id(&self) -> Option<u32> {
        self.session_id
    }

    pub fn launch_attempts(&self) -> u32 {
        self.launch_attempts
    }

    /// Routing tier this backend currently offers. Only an `Active` session may
    /// route to the child-session lane; everything else stays on the safe default.
    pub fn route_tier(&self) -> ChildSessionRouteTier {
        route_tier_for_phase(self.phase)
    }

    /// Record a pre-launch loopback listener probe. Reachability alone never
    /// activates the backend: a TCP accept is not an RDP session and not
    /// session-attach evidence.
    ///
    /// Only the pre-launch phases (`Ready` / `Unverified`) accept this probe.
    /// Once a launch starts, phase, route and transport state must move together
    /// through `on_keepalive()` / `on_reconnect_exhausted()` / `on_launch_failed()`
    /// so a stray probe cannot leave `Active` routing stale.
    pub fn record_transport_probe(&mut self, reachable: bool) -> Result<(), BackendGateError> {
        match self.phase {
            ChildSessionBackendPhase::Ready | ChildSessionBackendPhase::Unverified => {
                self.transport_reachable = reachable;
                Ok(())
            }
            _ => Err(BackendGateError::new(
                LaunchGateCode::InvalidPhase,
                format!(
                    "record_transport_probe is only valid before launch (phase {:?}); use on_keepalive/on_launch_failed after launch",
                    self.phase
                ),
            )),
        }
    }

    /// Request an explicit opt-in launch. No state changes happen on a denied request.
    pub fn request_launch(
        &mut self,
        opt_in: ChildSessionLaunchOptIn,
    ) -> Result<(), BackendGateError> {
        match self.phase {
            ChildSessionBackendPhase::Unsupported => Err(BackendGateError::new(
                LaunchGateCode::UnsupportedHost,
                "child sessions are unsupported on this host/build; use main_session_uia",
            )),
            ChildSessionBackendPhase::Disabled => Err(BackendGateError::new(
                LaunchGateCode::ChildSessionsDisabled,
                "child sessions are disabled; enabling the machine-wide switch requires an explicit opt-in and a re-probe first",
            )),
            ChildSessionBackendPhase::Ready => {
                if !opt_in.child_session {
                    return Err(BackendGateError::new(
                        LaunchGateCode::OptInRequired,
                        "launching a child session requires the explicit child_session opt-in",
                    ));
                }
                self.begin_launch()
            }
            ChildSessionBackendPhase::Unverified => {
                if !opt_in.child_session {
                    return Err(BackendGateError::new(
                        LaunchGateCode::OptInRequired,
                        "launching a child session requires the explicit child_session opt-in",
                    ));
                }
                if !opt_in.accept_unverified_sku {
                    return Err(BackendGateError::new(
                        LaunchGateCode::UnverifiedSkuOptInRequired,
                        "WTSIsChildSessionsEnabled reports enabled but the SKU/build heuristic cannot vouch for this host (e.g. Windows Home); set accept_unverified_sku only after acknowledging the risk",
                    ));
                }
                self.begin_launch()
            }
            ChildSessionBackendPhase::Launching => Err(BackendGateError::new(
                LaunchGateCode::InvalidPhase,
                "a child-session launch is already in progress",
            )),
            ChildSessionBackendPhase::Active | ChildSessionBackendPhase::Degraded => {
                Err(BackendGateError::new(
                    LaunchGateCode::InvalidPhase,
                    "a child session is already attached to this backend",
                ))
            }
            ChildSessionBackendPhase::Fallback | ChildSessionBackendPhase::Stopped => {
                Err(BackendGateError::new(
                    LaunchGateCode::InvalidPhase,
                    "this backend has ended; re-probe and construct a fresh backend before another launch",
                ))
            }
        }
    }

    fn begin_launch(&mut self) -> Result<(), BackendGateError> {
        if !self.transport_reachable {
            return Err(BackendGateError::new(
                LaunchGateCode::TransportUnreachable,
                "no loopback RDP listener was reachable at the probed endpoint; refusing to launch. On Windows Home the TermService listener is typically absent — use main_session_uia",
            ));
        }
        self.phase = ChildSessionBackendPhase::Launching;
        self.session_id = None;
        self.launch_attempts = self.launch_attempts.saturating_add(1);
        self.reason = Some(
            "explicit opt-in launch requested; waiting for session-attach evidence".to_string(),
        );
        Ok(())
    }

    /// Record real session-attach evidence from a fresh WTS enumeration after the
    /// loopback launch. Only valid while `Launching`; the session must be active,
    /// new since the launch request, non-zero and not the daemon's own session.
    pub fn on_session_attached(
        &mut self,
        evidence: SessionAttachEvidence,
    ) -> Result<(), BackendGateError> {
        if self.phase != ChildSessionBackendPhase::Launching {
            return Err(BackendGateError::new(
                LaunchGateCode::InvalidPhase,
                format!(
                    "cannot attach a child session from phase {:?}; a launch must be in progress",
                    self.phase
                ),
            ));
        }
        if evidence.session_id == 0 {
            return Err(BackendGateError::new(
                LaunchGateCode::InvalidSessionId,
                "session 0 is the services session and cannot be a child session",
            ));
        }
        if !evidence.active || !evidence.new_since_launch {
            return Err(BackendGateError::new(
                LaunchGateCode::InvalidAttachEvidence,
                "session-attach evidence must be an active session that did not exist before the launch request",
            ));
        }
        if routing::current_session_id() == Some(evidence.session_id) {
            return Err(BackendGateError::new(
                LaunchGateCode::InvalidAttachEvidence,
                "the daemon's own session is not a child session",
            ));
        }
        let session_id = evidence.session_id;
        self.phase = ChildSessionBackendPhase::Active;
        self.session_id = Some(session_id);
        self.transport_reachable = true;
        self.reason = Some(format!(
            "session {session_id} attached after explicit opt-in launch"
        ));
        Ok(())
    }

    /// Record a failed launch attempt: fall back to `main_session_uia` immediately.
    pub fn on_launch_failed(&mut self, reason: impl Into<String>) -> Result<(), BackendGateError> {
        if self.phase != ChildSessionBackendPhase::Launching {
            return Err(BackendGateError::new(
                LaunchGateCode::InvalidPhase,
                "on_launch_failed is only valid while a launch is in progress",
            ));
        }
        self.phase = ChildSessionBackendPhase::Fallback;
        self.session_id = None;
        self.transport_reachable = false;
        self.reason = Some(format!(
            "child-session launch failed: {} — fall back to main_session_uia",
            reason.into()
        ));
        Ok(())
    }

    /// Apply one keepalive liveness observation to an attached session.
    /// `false` degrades the route; a later `true` restores `Active`.
    pub fn on_keepalive(&mut self, alive: bool) -> Result<(), BackendGateError> {
        match self.phase {
            ChildSessionBackendPhase::Active => {
                if !alive {
                    self.phase = ChildSessionBackendPhase::Degraded;
                    self.transport_reachable = false;
                    self.reason = Some(
                        "keepalive probe failed; reconnecting the loopback RDP transport (the child-session DWM may stop composing)"
                            .to_string(),
                    );
                }
                Ok(())
            }
            ChildSessionBackendPhase::Degraded => {
                if alive {
                    self.phase = ChildSessionBackendPhase::Active;
                    self.transport_reachable = true;
                    self.reason = Some("keepalive recovered".to_string());
                }
                Ok(())
            }
            _ => Err(BackendGateError::new(
                LaunchGateCode::InvalidPhase,
                "keepalive observations only apply to an attached child session",
            )),
        }
    }

    /// The keepalive policy gave up: stop trusting the child-session DWM and fall back.
    pub fn on_reconnect_exhausted(&mut self) -> Result<(), BackendGateError> {
        if self.phase != ChildSessionBackendPhase::Degraded {
            return Err(BackendGateError::new(
                LaunchGateCode::InvalidPhase,
                "reconnect exhaustion is only valid from the Degraded phase",
            ));
        }
        self.phase = ChildSessionBackendPhase::Fallback;
        self.session_id = None;
        self.transport_reachable = false;
        self.reason = Some(
            "loopback RDP keepalive exhausted; the child-session DWM is no longer trusted — fall back to main_session_uia"
                .to_string(),
        );
        Ok(())
    }

    /// Explicit transport-disconnect observation (for example a dropped RDP
    /// channel): an active session degrades immediately and its route becomes
    /// main_session_uia. Repeated disconnect observations while already Degraded
    /// are harmless; the caller still owns the reconnect-exhausted decision.
    pub fn on_transport_disconnected(&mut self) -> Result<(), BackendGateError> {
        self.on_keepalive(false)
    }

    /// Explicit stop. Clears the attached session id; the second call is a no-op.
    pub fn stop(&mut self, reason: impl Into<String>) -> bool {
        if self.phase == ChildSessionBackendPhase::Stopped {
            return false;
        }
        self.phase = ChildSessionBackendPhase::Stopped;
        self.session_id = None;
        self.transport_reachable = false;
        self.reason = Some(reason.into());
        true
    }

    /// Lifecycle teardown name used by hosts and tests. It is the same
    /// fail-closed terminal transition as [`Self::stop`]: after the first call
    /// the route is main_session_uia, the session id and transport are cleared,
    /// and repeat calls return false without mutating state.
    pub fn shutdown(&mut self, reason: impl Into<String>) -> bool {
        self.stop(reason)
    }

    /// Serializable status snapshot (never a raw handle).
    pub fn status(&self) -> ChildSessionBackendStatus {
        ChildSessionBackendStatus {
            phase: self.phase,
            child_sessions_enabled: self.child_sessions_enabled,
            unverified_sku: self.unverified_sku,
            transport_reachable: self.transport_reachable,
            session_id: self.session_id,
            launch_attempts: self.launch_attempts,
            session_attached: self.session_id.is_some(),
            route: self.route_tier(),
            reason: self.reason.clone(),
        }
    }
}

/// Injectable side-effect boundary for the child-session lifecycle.
///
/// The pure phase machine in [`ChildSessionBackend`] never calls WTS or a
/// headless RDP client itself. A host that wants to wire the real OS calls
/// implements this port and passes it to [`ChildSessionLifecycle`]; tests pass
/// a recording mock and can prove denied requests invoke no side effect.
///
/// The only permitted caller of `enable_child_sessions` (the
/// `WTSEnableChildSessions` boundary) is [`ChildSessionLifecycle::enable_with_opt_in`],
/// after the explicit `child_session` opt-in and only from the `Disabled`
/// phase. Neither a construction, a read-only status call nor a denied launch
/// may call it. No port method may activate, foreground or otherwise move the
/// main desktop's focus/cursor.
pub trait ChildSessionLifecyclePort {
    /// `WTSEnableChildSessions` boundary. Called only after explicit opt-in
    /// validation; returns whether the call itself succeeded.
    fn enable_child_sessions(&mut self) -> bool;
    /// Fresh read-only classification after an explicit enable. Never enables.
    fn reprobe_child_sessions(&mut self) -> ChildSessionClassification;
    /// Start the pre-positioned headless loopback launch. Err is fail-open.
    fn launch_child_session(&mut self) -> Result<(), String>;
    /// Best-effort close of the loopback transport / offscreen host. Must be
    /// idempotent and must never bring a window to the foreground.
    fn shutdown_child_session(&mut self);
}

/// Lifecycle seam combining the pure [`ChildSessionBackend`] phase machine with
/// an injectable side-effect port.
///
/// Ordering is intentional: all opt-in/phase/transport gates run on the pure
/// state machine first, so a denied request never reaches the port. A launch
/// failure is converted to terminal `Fallback` and the port gets one cleanup
/// call. Shutdown clears the state machine to `Stopped` and closes resources
/// exactly once.
pub struct ChildSessionLifecycle<P> {
    backend: ChildSessionBackend,
    port: P,
    /// True after a successful request_launch until shutdown/reconnect-exhausted
    /// cleanup. Used to make port teardown idempotent across the seam.
    host_resources_open: bool,
}

impl<P: ChildSessionLifecyclePort> ChildSessionLifecycle<P> {
    pub fn new(classification: &ChildSessionClassification, port: P) -> Self {
        Self {
            backend: ChildSessionBackend::from_classification(classification),
            port,
            host_resources_open: false,
        }
    }

    pub fn backend(&self) -> &ChildSessionBackend {
        &self.backend
    }

    pub fn port(&self) -> &P {
        &self.port
    }

    pub fn host_resources_open(&self) -> bool {
        self.host_resources_open
    }

    pub fn phase(&self) -> ChildSessionBackendPhase {
        self.backend.phase()
    }

    pub fn status(&self) -> ChildSessionBackendStatus {
        self.backend.status()
    }

    pub fn route_tier(&self) -> ChildSessionRouteTier {
        self.backend.route_tier()
    }

    pub fn session_id(&self) -> Option<u32> {
        self.backend.session_id()
    }

    pub fn launch_attempts(&self) -> u32 {
        self.backend.launch_attempts()
    }

    fn cleanup_host_resources(&mut self) {
        if self.host_resources_open {
            self.port.shutdown_child_session();
            self.host_resources_open = false;
        }
    }

    /// Explicit opt-in enable seam. Only a `Disabled` backend may request the
    /// machine-wide `WTSEnableChildSessions` switch, and only when
    /// `opt_in.child_session` is true. After the port reports success the caller
    /// supplies a fresh read-only classification (via the port's reprobe) which
    /// replaces the old Disabled backend. Denials never call the port.
    pub fn enable_with_opt_in(
        &mut self,
        opt_in: ChildSessionLaunchOptIn,
    ) -> Result<ChildSessionBackendPhase, BackendGateError> {
        match self.backend.phase() {
            ChildSessionBackendPhase::Unsupported => {
                return Err(BackendGateError::new(
                    LaunchGateCode::UnsupportedHost,
                    "child sessions are unsupported on this host/build; use main_session_uia",
                ));
            }
            ChildSessionBackendPhase::Disabled => {}
            phase => {
                return Err(BackendGateError::new(
                    LaunchGateCode::InvalidPhase,
                    format!("explicit enable is only valid from Disabled, not {phase:?}"),
                ));
            }
        }
        if !opt_in.child_session {
            return Err(BackendGateError::new(
                LaunchGateCode::OptInRequired,
                "enabling child sessions requires the explicit child_session opt-in",
            ));
        }
        if !self.port.enable_child_sessions() {
            return Err(BackendGateError::new(
                LaunchGateCode::ChildSessionsDisabled,
                "explicit child-session enable did not succeed; staying on main_session_uia",
            ));
        }
        let classification = self.port.reprobe_child_sessions();
        self.backend = ChildSessionBackend::from_classification(&classification);
        match self.backend.phase() {
            ChildSessionBackendPhase::Ready | ChildSessionBackendPhase::Unverified => Ok(self.backend.phase()),
            ChildSessionBackendPhase::Unsupported => Err(BackendGateError::new(
                LaunchGateCode::UnsupportedHost,
                "fresh probe after enable still classifies this host/build as unsupported",
            )),
            ChildSessionBackendPhase::Disabled => Err(BackendGateError::new(
                LaunchGateCode::ChildSessionsDisabled,
                "fresh probe after enable still reports child sessions disabled",
            )),
            phase => Err(BackendGateError::new(
                LaunchGateCode::InvalidPhase,
                format!("fresh probe after enable returned unexpected phase {phase:?}"),
            )),
        }
    }

    pub fn record_transport_probe(&mut self, reachable: bool) -> Result<(), BackendGateError> {
        self.backend.record_transport_probe(reachable)
    }

    /// Request launch through the pure gate machine first; only a fully admitted
    /// request reaches the port's headless-launch call. Port failure becomes the
    /// terminal `Fallback` route and triggers best-effort cleanup, never a retry
    /// or a visible fallback client.
    pub fn request_launch(
        &mut self,
        opt_in: ChildSessionLaunchOptIn,
    ) -> Result<(), BackendGateError> {
        self.backend.request_launch(opt_in)?;
        match self.port.launch_child_session() {
            Ok(()) => {
                self.host_resources_open = true;
                Ok(())
            }
            Err(reason) => {
                let _ = self.backend.on_launch_failed(reason.clone());
                self.port.shutdown_child_session();
                self.host_resources_open = false;
                Err(BackendGateError::new(LaunchGateCode::LaunchFailed, reason))
            }
        }
    }

    pub fn on_session_attached(
        &mut self,
        evidence: SessionAttachEvidence,
    ) -> Result<(), BackendGateError> {
        self.backend.on_session_attached(evidence)
    }

    pub fn on_launch_failed(&mut self, reason: impl Into<String>) -> Result<(), BackendGateError> {
        self.backend.on_launch_failed(reason)?;
        self.cleanup_host_resources();
        Ok(())
    }

    pub fn on_keepalive(&mut self, alive: bool) -> Result<(), BackendGateError> {
        self.backend.on_keepalive(alive)
    }

    pub fn on_transport_disconnected(&mut self) -> Result<(), BackendGateError> {
        self.backend.on_transport_disconnected()
    }

    pub fn on_reconnect_exhausted(&mut self) -> Result<(), BackendGateError> {
        self.backend.on_reconnect_exhausted()?;
        self.cleanup_host_resources();
        Ok(())
    }

    /// Terminal fail-closed shutdown: the state machine always moves to
    /// `Stopped` and its route becomes main_session_uia; an open host transport
    /// receives exactly one cleanup call. Repeated shutdown is a no-op.
    pub fn shutdown(&mut self, reason: impl Into<String>) -> bool {
        let changed = self.backend.shutdown(reason);
        if changed {
            self.cleanup_host_resources();
        }
        changed
    }
}

/// Loopback/headless RDP client boundary and its PoC implementation.
///
/// A full RDP logon is deliberately *not* implemented here. The boundary is:
/// validate a strictly loopback endpoint, probe whether the local TermService
/// listener accepts TCP, and describe the headless open-source client plan.
/// A reachable listener is never reported as an established session.
pub mod rdp_client {
    use super::*;
    use std::net::{IpAddr, SocketAddr, TcpStream};
    use std::time::Duration;

    /// Windows' default RDP listener port on loopback.
    pub const DEFAULT_LOOPBACK_RDP_PORT: u16 = 3389;

    /// Upper bound for the localhost TCP reachability probe. A local connection
    /// is normally immediate; the bound keeps a misconfigured host from stalling
    /// the caller far below the 10s end-to-end SLA.
    pub const LOOPBACK_PROBE_TIMEOUT: Duration = Duration::from_millis(250);

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum RdpClientErrorCode {
        InvalidEndpoint,
        NonLoopbackEndpoint,
        InvalidPlan,
        HeadlessClientNotConfigured,
        UnsupportedPlatform,
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RdpClientError {
        pub code: RdpClientErrorCode,
        pub message: String,
    }

    impl RdpClientError {
        fn new(code: RdpClientErrorCode, message: impl Into<String>) -> Self {
            Self {
                code,
                message: message.into(),
            }
        }
    }

    impl std::fmt::Display for RdpClientError {
        fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(formatter, "{:?}: {}", self.code, self.message)
        }
    }

    impl std::error::Error for RdpClientError {}

    /// A strictly loopback RDP endpoint. Fields are private so a non-loopback
    /// endpoint cannot be constructed by accident; the same user account is used
    /// for the loopback logon, never a network host.
    #[derive(Debug, Clone, PartialEq, Eq, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct LoopbackRdpEndpoint {
        host: String,
        port: u16,
    }

    impl LoopbackRdpEndpoint {
        /// Validated 127.0.0.1:3389 endpoint.
        pub fn ipv4_loopback() -> Self {
            Self {
                host: "127.0.0.1".to_string(),
                port: DEFAULT_LOOPBACK_RDP_PORT,
            }
        }

        /// Accepts an IPv4/IPv6 loopback literal or the name `localhost` and
        /// canonicalises it. Any other name or address is refused: the child-
        /// session logon must never leave this machine.
        pub fn new(host: impl AsRef<str>, port: u16) -> Result<Self, RdpClientError> {
            let host = host.as_ref().trim();
            if host.is_empty() {
                return Err(RdpClientError::new(
                    RdpClientErrorCode::InvalidEndpoint,
                    "loopback RDP endpoint host must not be empty",
                ));
            }
            if port == 0 {
                return Err(RdpClientError::new(
                    RdpClientErrorCode::InvalidEndpoint,
                    "loopback RDP endpoint port must be 1..=65535",
                ));
            }
            let canonical_host = if host.eq_ignore_ascii_case("localhost") {
                "127.0.0.1".to_string()
            } else {
                match host.parse::<IpAddr>() {
                    Ok(address) if address.is_loopback() => address.to_string(),
                    Ok(_) => {
                        return Err(RdpClientError::new(
                            RdpClientErrorCode::NonLoopbackEndpoint,
                            format!("loopback RDP endpoint refused non-loopback address {host:?}"),
                        ))
                    }
                    Err(_) => {
                        return Err(RdpClientError::new(
                            RdpClientErrorCode::InvalidEndpoint,
                            format!(
                                "loopback RDP endpoint accepts only 127.0.0.0/8, ::1 or localhost (got {host:?})"
                            ),
                        ))
                    }
                }
            };
            Ok(Self {
                host: canonical_host,
                port,
            })
        }

        pub fn host(&self) -> &str {
            &self.host
        }

        pub fn port(&self) -> u16 {
            self.port
        }

        /// Parsed loopback socket address (always succeeds after construction).
        pub fn socket_addr(&self) -> SocketAddr {
            let address: IpAddr = self
                .host
                .parse()
                .expect("LoopbackRdpEndpoint stores a parsed loopback literal");
            SocketAddr::new(address, self.port)
        }

        /// `host:port` / `[::1]:port` form used by client arguments.
        pub fn authority(&self) -> String {
            self.socket_addr().to_string()
        }
    }

    /// Wire form for validated deserialization of [`LoopbackRdpEndpoint`].
    #[derive(Deserialize)]
    struct LoopbackRdpEndpointWire {
        host: String,
        port: u16,
    }

    impl<'de> Deserialize<'de> for LoopbackRdpEndpoint {
        fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
        where
            D: serde::Deserializer<'de>,
        {
            let wire = LoopbackRdpEndpointWire::deserialize(deserializer)?;
            Self::new(&wire.host, wire.port)
                .map_err(|error| <D::Error as serde::de::Error>::custom(error.message))
        }
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum LoopbackProbeOutcome {
        /// A TCP connection was accepted. This is NOT an RDP session.
        ListenerReachable,
        ConnectionRefused,
        TimedOut,
        Unreachable,
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct LoopbackProbeResult {
        pub endpoint: LoopbackRdpEndpoint,
        pub outcome: LoopbackProbeOutcome,
        /// Always false: a TCP accept is not an RDP handshake or a child session.
        pub session_established: bool,
    }

    /// Live, bounded loopback listener reachability probe.
    ///
    /// This is the only part of the RDP boundary that performs I/O today. It
    /// opens and immediately drops a TCP connection; it sends no RDP bytes and
    /// never creates a session. On Windows Home the TermService listener is
    /// typically absent, which yields `ConnectionRefused` and keeps the caller on
    /// the `main_session_uia` fallback.
    pub fn probe_loopback_rdp(
        endpoint: &LoopbackRdpEndpoint,
        timeout: Duration,
    ) -> LoopbackProbeResult {
        let outcome = match TcpStream::connect_timeout(&endpoint.socket_addr(), timeout) {
            Ok(stream) => {
                drop(stream);
                LoopbackProbeOutcome::ListenerReachable
            }
            Err(error) => match error.kind() {
                std::io::ErrorKind::ConnectionRefused => LoopbackProbeOutcome::ConnectionRefused,
                std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock => {
                    LoopbackProbeOutcome::TimedOut
                }
                _ => LoopbackProbeOutcome::Unreachable,
            },
        };
        LoopbackProbeResult {
            endpoint: endpoint.clone(),
            outcome,
            session_established: false,
        }
    }

    /// Pure contract for the headless loopback client invocation.
    ///
    /// Open-source-first (#63): the PoC targets FreeRDP 3 rather than growing a
    /// home-grown RDP stack. `/disable-output` is FreeRDP's headless mode;
    /// `/from-stdin:force` keeps the password out of the argv (which is visible
    /// to every process); `/cert:ignore` is acceptable only because the target is
    /// strictly loopback and the certificate cannot come from a remote network peer.
    /// No fullscreen/span/multimon option is ever emitted, and this module never
    /// launches a visible `mstsc.exe` window on the main desktop.
    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct HeadlessRdpLaunchPlan {
        pub client_family: String,
        pub arguments: Vec<String>,
        /// Credentials are read from stdin (`/from-stdin:force`), never argv.
        pub stdin_carries_credentials: bool,
        /// Always true: the plan never contains display/activation flags.
        pub headless: bool,
    }

    /// Build the validated headless FreeRDP plan for a loopback endpoint.
    /// The caller supplies an installed FreeRDP executable separately and is
    /// responsible for writing credentials to the child's stdin; this pure
    /// builder never spawns anything and never includes a password.
    pub fn headless_freerdp_launch_plan(
        endpoint: &LoopbackRdpEndpoint,
        username: &str,
    ) -> Result<HeadlessRdpLaunchPlan, RdpClientError> {
        if username.is_empty() || username.chars().any(|ch| ch.is_control()) {
            return Err(RdpClientError::new(
                RdpClientErrorCode::InvalidPlan,
                "headless RDP plan requires a non-empty username without control characters",
            ));
        }
        let arguments = vec![
            format!("/v:{}", endpoint.authority()),
            format!("/u:{username}"),
            "/from-stdin:force".to_string(),
            "/cert:ignore".to_string(),
            "/sec:nla".to_string(),
            "/bpp:32".to_string(),
            "/dynamic-resolution".to_string(),
            "/disable-output".to_string(),
        ];
        Ok(HeadlessRdpLaunchPlan {
            client_family: "freerdp".to_string(),
            arguments,
            stdin_carries_credentials: true,
            headless: true,
        })
    }

    /// Boundary a future in-process FreeRDP-hosted (or other open-source)
    /// headless client implements. The main desktop must never gain a visible
    /// window, focus change or cursor move from these calls.
    pub trait LoopbackRdpClient {
        fn probe_listener(
            &mut self,
            endpoint: &LoopbackRdpEndpoint,
            timeout: Duration,
        ) -> LoopbackProbeResult;

        /// Open a *headless* loopback RDP connection (the caller has already
        /// passed the explicit opt-in gate). Must not fall back to a visible client.
        fn connect(&mut self, endpoint: &LoopbackRdpEndpoint) -> Result<(), RdpClientError>;

        fn disconnect(&mut self);
        fn is_connected(&self) -> bool;
    }

    /// PoC boundary implementation: loopback reachability works; establishing a
    /// real headless RDP session reports a structured error until a headless
    /// client (e.g. an in-process FreeRDP host built with `/disable-output`
    /// semantics) is wired and hardware-verified.
    #[derive(Debug, Default, Clone)]
    pub struct LoopbackRdpClientPoC {
        connected: bool,
    }

    impl LoopbackRdpClientPoC {
        pub fn new() -> Self {
            Self::default()
        }
    }

    impl LoopbackRdpClient for LoopbackRdpClientPoC {
        fn probe_listener(
            &mut self,
            endpoint: &LoopbackRdpEndpoint,
            timeout: Duration,
        ) -> LoopbackProbeResult {
            probe_loopback_rdp(endpoint, timeout)
        }

        fn connect(&mut self, _endpoint: &LoopbackRdpEndpoint) -> Result<(), RdpClientError> {
            Err(RdpClientError::new(
                RdpClientErrorCode::HeadlessClientNotConfigured,
                "no headless loopback RDP client is wired in this PoC build; an explicitly configured open-source FreeRDP host is required (never a visible mstsc.exe window)",
            ))
        }

        fn disconnect(&mut self) {
            self.connected = false;
        }

        fn is_connected(&self) -> bool {
            self.connected
        }
    }
}

/// Offscreen DWM keepalive policy for the child-session host (issue #90).
///
/// Design: once a loopback RDP connection attaches a child session, that
/// connection is what keeps the session's DWM compositor active. If the
/// connection drops, DWM may stop composing and in-session captures can stall or
/// turn black. The keepalive therefore (a) probes the loopback RDP transport on
/// a fixed cadence, (b) reconnects with backoff after a miss, and (c) after
/// `max_missed` consecutive failures marks the session lost (the caller falls
/// back to `main_session_uia`). It creates no window and switches no desktop; the
/// headless RDP connection is the keepalive host. `now_ms` is passed in by the
/// caller so the policy is deterministic and testable without sleeping.
pub mod dwm_keepalive {
    use super::*;

    pub const DEFAULT_KEEPALIVE_INTERVAL_MS: u64 = 2_000;
    pub const DEFAULT_MAX_MISSED_KEEPALIVES: u32 = 3;
    pub const DEFAULT_RECONNECT_BACKOFF_MS: u64 = 500;

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum KeepAlivePhase {
        Inactive,
        Healthy,
        /// First miss: a reconnect is scheduled.
        Degraded,
        /// A reconnect attempt also missed; `missed` is still below the limit.
        Reconnecting,
        /// Max misses exhausted: stop trusting the child-session DWM.
        Lost,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum KeepAliveAction {
        None,
        /// Probe/reconnect the loopback RDP transport at the scheduled time.
        Reconnect,
        /// Give up on the child-session lane and use `main_session_uia`.
        FallbackToMainSession,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct KeepAlivePolicy {
        pub interval_ms: u64,
        pub max_missed: u32,
        pub reconnect_backoff_ms: u64,
    }

    impl KeepAlivePolicy {
        /// Validated policy. Bounds keep the cadence far below the 10s E2E SLA
        /// while avoiding a tight spin loop.
        pub fn new(
            interval_ms: u64,
            max_missed: u32,
            reconnect_backoff_ms: u64,
        ) -> Result<Self, String> {
            let policy = Self {
                interval_ms,
                max_missed,
                reconnect_backoff_ms,
            };
            policy.validate().map(|()| policy)
        }

        pub fn validate(&self) -> Result<(), String> {
            if self.interval_ms == 0 || self.interval_ms > 60_000 {
                return Err("keepalive interval_ms must be in 1..=60000".to_string());
            }
            if self.max_missed == 0 || self.max_missed > 20 {
                return Err("keepalive max_missed must be in 1..=20".to_string());
            }
            if self.reconnect_backoff_ms == 0 || self.reconnect_backoff_ms > 60_000 {
                return Err("keepalive reconnect_backoff_ms must be in 1..=60000".to_string());
            }
            Ok(())
        }
    }

    impl Default for KeepAlivePolicy {
        fn default() -> Self {
            Self {
                interval_ms: DEFAULT_KEEPALIVE_INTERVAL_MS,
                max_missed: DEFAULT_MAX_MISSED_KEEPALIVES,
                reconnect_backoff_ms: DEFAULT_RECONNECT_BACKOFF_MS,
            }
        }
    }

    /// Pure, clock-injected DWM keepalive state machine.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct DwmKeepAlive {
        policy: KeepAlivePolicy,
        phase: KeepAlivePhase,
        missed: u32,
        next_check_at_ms: Option<u64>,
    }

    impl DwmKeepAlive {
        pub fn new(policy: KeepAlivePolicy) -> Self {
            Self {
                policy,
                phase: KeepAlivePhase::Inactive,
                missed: 0,
                next_check_at_ms: None,
            }
        }

        pub fn phase(&self) -> KeepAlivePhase {
            self.phase
        }

        pub fn policy(&self) -> KeepAlivePolicy {
            self.policy
        }

        pub fn consecutive_misses(&self) -> u32 {
            self.missed
        }

        pub fn next_check_at_ms(&self) -> Option<u64> {
            self.next_check_at_ms
        }

        /// Start watching an attached child session; first check after one interval.
        pub fn activate(&mut self, now_ms: u64) {
            self.phase = KeepAlivePhase::Healthy;
            self.missed = 0;
            self.next_check_at_ms = Some(now_ms.saturating_add(self.policy.interval_ms));
        }

        /// True when the caller should probe the loopback transport now.
        pub fn due(&self, now_ms: u64) -> bool {
            matches!(
                self.phase,
                KeepAlivePhase::Healthy | KeepAlivePhase::Degraded | KeepAlivePhase::Reconnecting
            ) && self
                .next_check_at_ms
                .is_some_and(|due| now_ms >= due)
        }

        /// Feed one liveness observation (`alive == false` also stops trusting DWM).
        pub fn observe(&mut self, now_ms: u64, alive: bool) -> KeepAliveAction {
            match self.phase {
                KeepAlivePhase::Inactive | KeepAlivePhase::Lost => KeepAliveAction::None,
                KeepAlivePhase::Healthy | KeepAlivePhase::Degraded | KeepAlivePhase::Reconnecting
                    if alive =>
                {
                    self.phase = KeepAlivePhase::Healthy;
                    self.missed = 0;
                    self.next_check_at_ms = Some(now_ms.saturating_add(self.policy.interval_ms));
                    KeepAliveAction::None
                }
                KeepAlivePhase::Healthy
                | KeepAlivePhase::Degraded
                | KeepAlivePhase::Reconnecting => self.miss(now_ms),
            }
        }

        fn miss(&mut self, now_ms: u64) -> KeepAliveAction {
            self.missed = self.missed.saturating_add(1);
            if self.missed >= self.policy.max_missed {
                self.phase = KeepAlivePhase::Lost;
                self.next_check_at_ms = None;
                KeepAliveAction::FallbackToMainSession
            } else {
                self.phase = if self.phase == KeepAlivePhase::Healthy {
                    KeepAlivePhase::Degraded
                } else {
                    KeepAlivePhase::Reconnecting
                };
                self.next_check_at_ms =
                    Some(now_ms.saturating_add(self.policy.reconnect_backoff_ms));
                KeepAliveAction::Reconnect
            }
        }

        /// Stop watching (explicit teardown). Lost only clears on a fresh chain.
        pub fn deactivate(&mut self) {
            self.phase = KeepAlivePhase::Inactive;
            self.missed = 0;
            self.next_check_at_ms = None;
        }
    }
}

/// Occluded-window capture / input routing for Child Session (issue #90).
///
/// Same-session occlusion: `window_capture::latest_window_frame` already uses
/// WGC `CreateForWindow(hwnd)`, so a window fully covered by another window keeps
/// producing frames (as long as it is not minimized) while UIA semantic patterns
/// (Invoke/Value/SelectionItem) act without focus or cursor theft. That is the
/// default lane and needs no child session.
///
/// Child-session targets: window handles are scoped to a session's window station,
/// so the main-session WGC/UIA code cannot address a HWND inside the child
/// session. Capture and input for that lane must flow through the child session's
/// own capture source (in-session WGC/DXGI or the RDP frame stream) and the RDP
/// input channel — never main-session `SendInput`. The traits below are that
/// boundary; lane selection is a pure function of session id and backend phase.
pub mod routing {
    use super::*;

    /// Target window identity. `session_id` is the owning process's session.
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct WindowTarget {
        pub hwnd: isize,
        pub session_id: Option<u32>,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum CaptureLane {
        /// Existing same-session WGC `CreateForWindow` path.
        MainSessionWindowCapture,
        /// In-session capture agent / RDP frame stream for the child session.
        ChildSessionInSessionCapture,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum InputLane {
        /// Same-session UIA semantic patterns; no focus or cursor theft.
        MainSessionUia,
        /// RDP input channel into the child session (its own cursor/focus).
        ChildSessionRdpInputChannel,
        /// Pre-existing optional interception.dll backend — explicit opt-in only.
        InterceptionOptIn,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct OccludedWindowRoute {
        pub capture: CaptureLane,
        pub input: InputLane,
        pub requires_child_session: bool,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum RouteDenialCode {
        NoActiveChildSession,
        InvalidTarget,
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RouteDenial {
        pub code: RouteDenialCode,
        pub message: String,
    }

    impl RouteDenial {
        fn new(code: RouteDenialCode, message: impl Into<String>) -> Self {
            Self {
                code,
                message: message.into(),
            }
        }
    }

    impl std::fmt::Display for RouteDenial {
        fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(formatter, "{:?}: {}", self.code, self.message)
        }
    }

    impl std::error::Error for RouteDenial {}

    /// Pure lane selection for an occluded window target.
    ///
    /// * same session → existing WGC per-window capture + UIA semantic input;
    /// * another session → only when the backend is `Active` for exactly that
    ///   session, the in-session capture + RDP input-channel lane;
    /// * otherwise → typed denial (callers stay on `main_session_uia`).
    pub fn route_occluded_window(
        current_session_id: u32,
        target: WindowTarget,
        backend: &ChildSessionBackend,
    ) -> Result<OccludedWindowRoute, RouteDenial> {
        if target.hwnd == 0 {
            return Err(RouteDenial::new(
                RouteDenialCode::InvalidTarget,
                "window target hwnd must not be null",
            ));
        }
        let Some(target_session) = target.session_id else {
            return Err(RouteDenial::new(
                RouteDenialCode::InvalidTarget,
                "window target session_id is required for lane selection",
            ));
        };
        if target_session == current_session_id {
            return Ok(OccludedWindowRoute {
                capture: CaptureLane::MainSessionWindowCapture,
                input: InputLane::MainSessionUia,
                requires_child_session: false,
            });
        }
        if backend.phase() == ChildSessionBackendPhase::Active
            && backend.session_id() == Some(target_session)
        {
            return Ok(OccludedWindowRoute {
                capture: CaptureLane::ChildSessionInSessionCapture,
                input: InputLane::ChildSessionRdpInputChannel,
                requires_child_session: true,
            });
        }
        Err(RouteDenial::new(
            RouteDenialCode::NoActiveChildSession,
            format!(
                "window is in session {target_session} but this backend has no active child session for it (phase {:?}); use main_session_uia",
                backend.phase()
            ),
        ))
    }

    /// Session id of the daemon process (same-session lane detection).
    #[cfg(windows)]
    pub fn current_session_id() -> Option<u32> {
        use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
        use windows::Win32::System::Threading::GetCurrentProcessId;
        let mut session_id = 0u32;
        unsafe {
            ProcessIdToSessionId(GetCurrentProcessId(), &mut session_id).ok()?;
        }
        Some(session_id)
    }

    #[cfg(not(windows))]
    pub fn current_session_id() -> Option<u32> {
        None
    }

    /// Opaque child-session frame reference (metadata only; no raw pixels).
    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ChildSessionFrame {
        pub hwnd: isize,
        pub width: u32,
        pub height: u32,
        pub sequence: u64,
        /// Shared-memory descriptor name or opaque frame reference.
        pub frame_ref: String,
    }

    /// Capture source for occluded windows inside the child session.
    pub trait ChildSessionCaptureSource {
        fn capture_occluded(&mut self, hwnd: isize) -> Result<ChildSessionFrame, RouteDenial>;
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum PointerButton {
        Left,
        Right,
        Middle,
        X1,
        X2,
    }

    /// Input events sent over the RDP input channel (never main-session SendInput).
    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
    pub enum ChildSessionInputEvent {
        PointerMove { x: i32, y: i32 },
        PointerButton {
            x: i32,
            y: i32,
            button: PointerButton,
            down: bool,
        },
        Wheel { x: i32, y: i32, delta: i32 },
        Key { virtual_key: u16, down: bool },
        /// UTF-16 text for the RDP unicode input path (no LLMHF_INJECTED).
        Text { utf16: Vec<u16> },
    }

    /// Input sink implemented by the RDP input channel.
    pub trait ChildSessionInputSink {
        fn send(&mut self, event: ChildSessionInputEvent) -> Result<(), RouteDenial>;
    }
}

#[cfg(test)]
mod tests {
    use super::dwm_keepalive::*;
    use super::rdp_client::*;
    use super::routing::*;
    use super::*;
    use crate::child_session::classify_child_sessions;
    use std::time::Duration;

    fn classification(capability: ChildSessionCapability) -> ChildSessionClassification {
        match capability {
            ChildSessionCapability::Unsupported => classify_child_sessions(
                Some("Core"),
                Some("Windows 11 Home"),
                Some(26_100),
                false,
            ),
            ChildSessionCapability::ProbeOnly => {
                classify_child_sessions(Some("Professional"), None, Some(22_631), false)
            }
            ChildSessionCapability::Ready => {
                classify_child_sessions(Some("Professional"), None, Some(22_631), true)
            }
        }
    }

    fn unverified_home_classification() -> ChildSessionClassification {
        classify_child_sessions(
            Some("CoreCountrySpecific"),
            Some("Windows 10 Home China"),
            Some(26_300),
            true,
        )
    }

    fn launch_opt_in() -> ChildSessionLaunchOptIn {
        ChildSessionLaunchOptIn {
            child_session: true,
            accept_unverified_sku: false,
        }
    }

    fn attach_evidence(session_id: u32) -> SessionAttachEvidence {
        SessionAttachEvidence {
            session_id,
            active: true,
            new_since_launch: true,
        }
    }

    fn ready_backend() -> ChildSessionBackend {
        let mut backend =
            ChildSessionBackend::from_classification(&classification(ChildSessionCapability::Ready));
        backend.record_transport_probe(true).unwrap();
        backend
    }

    fn attached_backend() -> ChildSessionBackend {
        let mut backend = ready_backend();
        backend.request_launch(launch_opt_in()).unwrap();
        backend.on_session_attached(attach_evidence(7)).unwrap();
        backend
    }

    struct RecordingLifecyclePort {
        events: Vec<&'static str>,
        enable_result: bool,
        reprobe: ChildSessionClassification,
        launch_result: Result<(), String>,
    }

    impl RecordingLifecyclePort {
        fn new(reprobe: ChildSessionClassification) -> Self {
            Self {
                events: Vec::new(),
                enable_result: true,
                reprobe,
                launch_result: Ok(()),
            }
        }

        fn count(&self, event: &str) -> usize {
            self.events.iter().filter(|entry| **entry == event).count()
        }
    }

    impl ChildSessionLifecyclePort for RecordingLifecyclePort {
        fn enable_child_sessions(&mut self) -> bool {
            self.events.push("enable");
            self.enable_result
        }

        fn reprobe_child_sessions(&mut self) -> ChildSessionClassification {
            self.events.push("reprobe");
            self.reprobe.clone()
        }

        fn launch_child_session(&mut self) -> Result<(), String> {
            self.events.push("launch");
            self.launch_result.clone()
        }

        fn shutdown_child_session(&mut self) {
            self.events.push("shutdown");
        }
    }

    fn lifecycle_ready() -> ChildSessionLifecycle<RecordingLifecyclePort> {
        ChildSessionLifecycle::new(
            &classification(ChildSessionCapability::Ready),
            RecordingLifecyclePort::new(classification(ChildSessionCapability::Ready)),
        )
    }

    #[test]
    fn initial_phase_follows_capability_and_unverified_home_gate() {
        assert_eq!(
            ChildSessionBackend::from_classification(&classification(
                ChildSessionCapability::Unsupported
            ))
            .phase(),
            ChildSessionBackendPhase::Unsupported
        );
        assert_eq!(
            ChildSessionBackend::from_classification(&classification(
                ChildSessionCapability::ProbeOnly
            ))
            .phase(),
            ChildSessionBackendPhase::Disabled
        );
        assert_eq!(
            ChildSessionBackend::from_classification(&classification(ChildSessionCapability::Ready))
                .phase(),
            ChildSessionBackendPhase::Ready
        );
        assert_eq!(
            ChildSessionBackend::from_classification(&unverified_home_classification()).phase(),
            ChildSessionBackendPhase::Unverified
        );
    }

    #[test]
    fn child_session_backend_status_roundtrips_every_phase_with_safe_route_tiers() {
        let phases = [
            ChildSessionBackendPhase::Unsupported,
            ChildSessionBackendPhase::Disabled,
            ChildSessionBackendPhase::Unverified,
            ChildSessionBackendPhase::Ready,
            ChildSessionBackendPhase::Launching,
            ChildSessionBackendPhase::Active,
            ChildSessionBackendPhase::Degraded,
            ChildSessionBackendPhase::Fallback,
            ChildSessionBackendPhase::Stopped,
        ];
        for phase in phases {
            let status = ChildSessionBackendStatus {
                phase,
                child_sessions_enabled: false,
                unverified_sku: false,
                transport_reachable: false,
                session_id: None,
                launch_attempts: 0,
                session_attached: false,
                route: route_tier_for_phase(phase),
                reason: None,
            };
            let encoded = serde_json::to_string(&status).unwrap();
            let decoded: ChildSessionBackendStatus = serde_json::from_str(&encoded).unwrap();
            assert_eq!(decoded, status, "status JSON must roundtrip for {phase:?}");
            let expected_route = if phase == ChildSessionBackendPhase::Active {
                ChildSessionRouteTier::ChildSession
            } else {
                ChildSessionRouteTier::MainSessionUia
            };
            assert_eq!(decoded.route, expected_route, "only Active may route to child_session");
            if phase != ChildSessionBackendPhase::Active {
                assert_eq!(decoded.route, ChildSessionRouteTier::MainSessionUia);
            }
        }
    }

    #[test]
    fn child_session_backend_status_from_classification_never_launches_or_claims_active() {
        for (capability, expected_phase) in [
            (ChildSessionCapability::Unsupported, ChildSessionBackendPhase::Unsupported),
            (ChildSessionCapability::ProbeOnly, ChildSessionBackendPhase::Disabled),
            (ChildSessionCapability::Ready, ChildSessionBackendPhase::Ready),
        ] {
            let status = ChildSessionBackendStatus::from_classification(&classification(capability));
            assert_eq!(status.phase, expected_phase);
            assert!(!status.session_attached);
            assert_eq!(status.launch_attempts, 0);
            assert_eq!(status.route, ChildSessionRouteTier::MainSessionUia);
            let json = serde_json::to_value(&status).unwrap();
            assert_eq!(json["route"], serde_json::json!("main_session_uia"));
        }
        let home = ChildSessionBackendStatus::from_classification(&unverified_home_classification());
        assert_eq!(home.phase, ChildSessionBackendPhase::Unverified);
        assert_eq!(home.route, ChildSessionRouteTier::MainSessionUia);
    }

    #[test]
    fn child_session_backend_status_method_is_in_the_ipc_schema() {
        let schema: serde_json::Value =
            serde_json::from_str(include_str!("../../protocol/ipc-v1.schema.json")).unwrap();
        let methods = schema["properties"]["method"]["enum"].as_array().unwrap();
        assert!(methods.iter().any(|method| {
            method.as_str() == Some(crate::protocol::METHOD_CHILD_SESSION_BACKEND_STATUS)
        }));
    }

    #[test]
    fn launch_requires_explicit_opt_in_then_a_reachable_loopback_listener() {
        let mut backend = ChildSessionBackend::from_classification(&classification(
            ChildSessionCapability::Ready,
        ));
        let denied = backend.request_launch(launch_opt_in()).unwrap_err();
        assert_eq!(denied.code, LaunchGateCode::TransportUnreachable);
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Ready);
        assert_eq!(backend.launch_attempts(), 0);

        let denied = backend
            .request_launch(ChildSessionLaunchOptIn::default())
            .unwrap_err();
        assert_eq!(denied.code, LaunchGateCode::OptInRequired);

        backend.record_transport_probe(true).unwrap();
        let denied = backend
            .request_launch(ChildSessionLaunchOptIn::default())
            .unwrap_err();
        assert_eq!(denied.code, LaunchGateCode::OptInRequired);
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Ready);

        backend.request_launch(launch_opt_in()).unwrap();
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Launching);
        assert_eq!(backend.launch_attempts(), 1);
        assert_eq!(backend.session_id(), None, "launching is not attached yet");

        assert_eq!(
            backend.record_transport_probe(false).unwrap_err().code,
            LaunchGateCode::InvalidPhase
        );
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Launching);
        assert!(backend.transport_reachable());

        let denied = backend.request_launch(launch_opt_in()).unwrap_err();
        assert_eq!(denied.code, LaunchGateCode::InvalidPhase);
    }

    #[test]
    fn disabled_and_unsupported_hosts_cannot_launch_even_with_all_opt_ins() {
        for (capability, code) in [
            (ChildSessionCapability::ProbeOnly, LaunchGateCode::ChildSessionsDisabled),
            (ChildSessionCapability::Unsupported, LaunchGateCode::UnsupportedHost),
        ] {
            let mut backend = ChildSessionBackend::from_classification(&classification(capability));
            assert_eq!(
                backend.record_transport_probe(true).unwrap_err().code,
                LaunchGateCode::InvalidPhase
            );
            let denied = backend
                .request_launch(ChildSessionLaunchOptIn {
                    child_session: true,
                    accept_unverified_sku: true,
                })
                .unwrap_err();
            assert_eq!(denied.code, code);
            assert_ne!(backend.phase(), ChildSessionBackendPhase::Launching);
        }
    }

    #[test]
    fn unverified_home_sku_launch_requires_the_extra_explicit_opt_in() {
        let home = unverified_home_classification();
        assert_eq!(home.capability, ChildSessionCapability::Ready);
        assert!(!home.child_session_supported);

        let mut backend = ChildSessionBackend::from_classification(&home);
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Unverified);
        assert_eq!(backend.route_tier(), ChildSessionRouteTier::MainSessionUia);
        backend.record_transport_probe(true).unwrap();

        let denied = backend.request_launch(launch_opt_in()).unwrap_err();
        assert_eq!(denied.code, LaunchGateCode::UnverifiedSkuOptInRequired);
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Unverified);

        let denied = backend
            .request_launch(ChildSessionLaunchOptIn {
                child_session: false,
                accept_unverified_sku: true,
            })
            .unwrap_err();
        assert_eq!(denied.code, LaunchGateCode::OptInRequired);

        backend
            .request_launch(ChildSessionLaunchOptIn {
                child_session: true,
                accept_unverified_sku: true,
            })
            .unwrap();
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Launching);
    }

    #[test]
    fn attach_is_only_valid_from_launching_and_needs_a_nonzero_session_id() {
        let mut backend = ready_backend();
        assert_eq!(
            backend.on_session_attached(attach_evidence(7)).unwrap_err().code,
            LaunchGateCode::InvalidPhase
        );
        backend.request_launch(launch_opt_in()).unwrap();
        assert_eq!(
            backend.on_session_attached(attach_evidence(0)).unwrap_err().code,
            LaunchGateCode::InvalidSessionId
        );
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Launching);
        backend.on_session_attached(attach_evidence(7)).unwrap();
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Active);
        assert_eq!(backend.session_id(), Some(7));
        assert_eq!(backend.route_tier(), ChildSessionRouteTier::ChildSession);
        assert_eq!(
            backend.record_transport_probe(false).unwrap_err().code,
            LaunchGateCode::InvalidPhase
        );
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Active);
        assert_eq!(backend.route_tier(), ChildSessionRouteTier::ChildSession);
    }

    #[test]
    fn attach_evidence_must_be_active_new_and_not_the_current_session() {
        let mut backend = ready_backend();
        backend.request_launch(launch_opt_in()).unwrap();
        for evidence in [
            SessionAttachEvidence {
                session_id: 7,
                active: false,
                new_since_launch: true,
            },
            SessionAttachEvidence {
                session_id: 7,
                active: true,
                new_since_launch: false,
            },
        ] {
            assert_eq!(
                backend.on_session_attached(evidence).unwrap_err().code,
                LaunchGateCode::InvalidAttachEvidence
            );
        }
        if let Some(current) = routing::current_session_id() {
            assert_eq!(
                backend
                    .on_session_attached(attach_evidence(current))
                    .unwrap_err()
                    .code,
                LaunchGateCode::InvalidAttachEvidence
            );
        }
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Launching);
        backend.on_session_attached(attach_evidence(7)).unwrap();
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Active);
    }

    #[test]
    fn build_floor_beats_a_live_enabled_reading() {
        let old_build = classify_child_sessions(
            Some("Professional"),
            None,
            Some(crate::child_session::MIN_CHILD_SESSION_BUILD - 1),
            true,
        );
        assert_eq!(old_build.capability, ChildSessionCapability::Unsupported);
        let mut backend = ChildSessionBackend::from_classification(&old_build);
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Unsupported);
        assert_eq!(backend.route_tier(), ChildSessionRouteTier::MainSessionUia);
        assert_eq!(
            backend
                .request_launch(ChildSessionLaunchOptIn {
                    child_session: true,
                    accept_unverified_sku: true,
                })
                .unwrap_err()
                .code,
            LaunchGateCode::UnsupportedHost
        );
    }

    #[test]
    fn launch_failure_falls_back_cleanly_to_main_session_uia() {
        let mut backend = ready_backend();
        backend.request_launch(launch_opt_in()).unwrap();
        backend.on_launch_failed("loopback listener disappeared").unwrap();
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Fallback);
        assert_eq!(backend.session_id(), None);
        assert_eq!(backend.route_tier(), ChildSessionRouteTier::MainSessionUia);
        assert!(backend.phase().is_terminal());
        assert_eq!(
            backend.request_launch(launch_opt_in()).unwrap_err().code,
            LaunchGateCode::InvalidPhase
        );
    }

    #[test]
    fn keepalive_degrades_recovers_and_falls_back_after_reconnect_exhaustion() {
        let mut backend = attached_backend();
        backend.on_keepalive(false).unwrap();
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Degraded);
        assert_eq!(backend.route_tier(), ChildSessionRouteTier::MainSessionUia);
        backend.on_keepalive(true).unwrap();
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Active);
        assert_eq!(backend.session_id(), Some(7));

        backend.on_keepalive(false).unwrap();
        backend.on_reconnect_exhausted().unwrap();
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Fallback);
        assert_eq!(backend.session_id(), None);
        assert_eq!(backend.route_tier(), ChildSessionRouteTier::MainSessionUia);
        assert_eq!(
            backend.on_keepalive(true).unwrap_err().code,
            LaunchGateCode::InvalidPhase
        );
    }

    #[test]
    fn stop_clears_the_session_and_is_idempotent() {
        let mut backend = attached_backend();
        assert!(backend.stop("user requested stop"));
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Stopped);
        assert_eq!(backend.session_id(), None);
        assert!(!backend.stop("again"));
        assert_eq!(
            backend.request_launch(launch_opt_in()).unwrap_err().code,
            LaunchGateCode::InvalidPhase
        );
    }

    #[test]
    fn status_wire_shape_never_overclaims_a_launch() {
        let mut backend = ready_backend();
        backend.request_launch(launch_opt_in()).unwrap();
        let wire = serde_json::to_value(backend.status()).unwrap();
        assert_eq!(wire["phase"], "launching");
        assert_eq!(wire["sessionAttached"], false);
        assert_eq!(wire["sessionId"], serde_json::Value::Null);
        assert_eq!(wire["route"], "main_session_uia");
        assert_eq!(wire["childSessionsEnabled"], true);
        assert_eq!(wire["launchAttempts"], 1);

        backend.on_session_attached(attach_evidence(9)).unwrap();
        let wire = serde_json::to_value(backend.status()).unwrap();
        assert_eq!(wire["phase"], "active");
        assert_eq!(wire["sessionId"], 9);
        assert_eq!(wire["sessionAttached"], true);
        assert_eq!(wire["route"], "child_session");
    }

    #[test]
    fn loopback_endpoint_accepts_only_loopback_hosts() {
        let endpoint = LoopbackRdpEndpoint::new("127.0.0.1", 3389).unwrap();
        assert_eq!(endpoint.port(), 3389);
        assert_eq!(endpoint.authority(), "127.0.0.1:3389");
        assert_eq!(
            LoopbackRdpEndpoint::new("localhost", 3390).unwrap().host(),
            "127.0.0.1"
        );
        assert_eq!(LoopbackRdpEndpoint::new("::1", 3389).unwrap().host(), "::1");
        assert_eq!(
            LoopbackRdpEndpoint::new("127.1.2.3", 3389).unwrap().host(),
            "127.1.2.3"
        );

        for host in ["192.168.1.10", "10.0.0.1", "::ffff:127.0.0.1"] {
            let error = LoopbackRdpEndpoint::new(host, 3389).unwrap_err();
            assert_eq!(
                error.code,
                RdpClientErrorCode::NonLoopbackEndpoint,
                "host {host} must be refused"
            );
        }
        for host in ["", "not an ip", "example.com"] {
            assert_eq!(
                LoopbackRdpEndpoint::new(host, 3389).unwrap_err().code,
                RdpClientErrorCode::InvalidEndpoint
            );
        }
        assert_eq!(
            LoopbackRdpEndpoint::new("127.0.0.1", 0).unwrap_err().code,
            RdpClientErrorCode::InvalidEndpoint
        );
    }

    #[test]
    fn probe_detects_a_local_listener_and_never_claims_a_session() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let endpoint = LoopbackRdpEndpoint::new("127.0.0.1", port).unwrap();
        let result = probe_loopback_rdp(&endpoint, Duration::from_millis(250));
        assert_eq!(result.outcome, LoopbackProbeOutcome::ListenerReachable);
        assert!(!result.session_established);
        drop(listener);

        let result = probe_loopback_rdp(&endpoint, Duration::from_millis(250));
        assert_ne!(result.outcome, LoopbackProbeOutcome::ListenerReachable);
        assert!(!result.session_established);
    }

    #[test]
    fn poc_rdp_client_reports_structured_error_and_never_connects_a_visible_client() {
        let endpoint = LoopbackRdpEndpoint::ipv4_loopback();
        let mut client = LoopbackRdpClientPoC::new();
        assert!(!client.is_connected());
        let error = client.connect(&endpoint).unwrap_err();
        assert_eq!(error.code, RdpClientErrorCode::HeadlessClientNotConfigured);
        assert!(!client.is_connected());
        client.disconnect();
        assert!(!client.is_connected());
    }

    #[test]
    fn headless_freerdp_plan_is_loopback_only_passwordless_and_never_fullscreen() {
        let endpoint = LoopbackRdpEndpoint::new("127.0.0.1", 3389).unwrap();
        let plan = headless_freerdp_launch_plan(&endpoint, "inframe-user").unwrap();
        assert_eq!(plan.client_family, "freerdp");
        assert!(plan.headless);
        assert!(plan.stdin_carries_credentials);
        assert!(plan.arguments.iter().any(|arg| arg == "/v:127.0.0.1:3389"));
        assert!(plan.arguments.iter().any(|arg| arg == "/u:inframe-user"));
        assert!(plan.arguments.iter().any(|arg| arg == "/from-stdin:force"));
        assert!(plan.arguments.iter().any(|arg| arg == "/disable-output"));
        assert!(!plan.arguments.iter().any(|arg| arg.starts_with("/p:")));
        for forbidden in ["/f", "/span", "/multimon", "/shutdown"] {
            assert!(!plan.arguments.iter().any(|arg| arg == forbidden));
        }
        assert_eq!(
            headless_freerdp_launch_plan(&endpoint, "").unwrap_err().code,
            RdpClientErrorCode::InvalidPlan
        );
        assert_eq!(
            headless_freerdp_launch_plan(&endpoint, "bad\nuser").unwrap_err().code,
            RdpClientErrorCode::InvalidPlan
        );
    }

    #[test]
    fn keepalive_policy_rejects_out_of_range_values() {
        assert!(KeepAlivePolicy::new(0, 3, 500).is_err());
        assert!(KeepAlivePolicy::new(2_000, 0, 500).is_err());
        assert!(KeepAlivePolicy::new(2_000, 3, 0).is_err());
        assert!(KeepAlivePolicy::new(2_000, 3, 500).is_ok());
        assert!(KeepAlivePolicy::default().validate().is_ok());
    }

    #[test]
    fn dwm_keepalive_ticks_on_interval_and_recovers_from_degraded() {
        let mut keepalive = DwmKeepAlive::new(KeepAlivePolicy::default());
        assert_eq!(keepalive.phase(), KeepAlivePhase::Inactive);
        assert!(!keepalive.due(0));

        keepalive.activate(1_000);
        assert_eq!(keepalive.phase(), KeepAlivePhase::Healthy);
        assert_eq!(keepalive.next_check_at_ms(), Some(3_000));
        assert!(!keepalive.due(2_999));
        assert!(keepalive.due(3_000));

        assert_eq!(keepalive.observe(3_000, true), KeepAliveAction::None);
        assert_eq!(keepalive.phase(), KeepAlivePhase::Healthy);
        assert_eq!(keepalive.next_check_at_ms(), Some(5_000));

        assert_eq!(keepalive.observe(5_000, false), KeepAliveAction::Reconnect);
        assert_eq!(keepalive.phase(), KeepAlivePhase::Degraded);
        assert_eq!(keepalive.consecutive_misses(), 1);
        assert_eq!(keepalive.next_check_at_ms(), Some(5_500));
        assert!(!keepalive.due(5_499));
        assert!(keepalive.due(5_500));

        assert_eq!(keepalive.observe(5_500, true), KeepAliveAction::None);
        assert_eq!(keepalive.phase(), KeepAlivePhase::Healthy);
        assert_eq!(keepalive.consecutive_misses(), 0);
        assert_eq!(keepalive.next_check_at_ms(), Some(7_500));
    }

    #[test]
    fn dwm_keepalive_falls_back_to_main_session_after_max_misses() {
        let mut keepalive = DwmKeepAlive::new(KeepAlivePolicy::default());
        keepalive.activate(0);
        assert_eq!(keepalive.observe(2_000, false), KeepAliveAction::Reconnect);
        assert_eq!(keepalive.phase(), KeepAlivePhase::Degraded);
        assert_eq!(keepalive.observe(2_500, false), KeepAliveAction::Reconnect);
        assert_eq!(keepalive.phase(), KeepAlivePhase::Reconnecting);
        assert_eq!(keepalive.consecutive_misses(), 2);
        assert_eq!(
            keepalive.observe(3_000, false),
            KeepAliveAction::FallbackToMainSession
        );
        assert_eq!(keepalive.phase(), KeepAlivePhase::Lost);
        assert_eq!(keepalive.consecutive_misses(), 3);
        assert_eq!(keepalive.next_check_at_ms(), None);
        assert!(!keepalive.due(99_999));
        assert_eq!(keepalive.observe(99_999, true), KeepAliveAction::None);
        assert_eq!(keepalive.phase(), KeepAlivePhase::Lost);

        keepalive.deactivate();
        assert_eq!(keepalive.phase(), KeepAlivePhase::Inactive);
        assert_eq!(keepalive.consecutive_misses(), 0);
    }

    #[test]
    fn same_session_target_uses_occluded_wgc_and_uia_without_a_child_session() {
        let backend = ChildSessionBackend::from_classification(&classification(
            ChildSessionCapability::ProbeOnly,
        ));
        let route = route_occluded_window(
            3,
            WindowTarget {
                hwnd: 100,
                session_id: Some(3),
            },
            &backend,
        )
        .unwrap();
        assert_eq!(route.capture, CaptureLane::MainSessionWindowCapture);
        assert_eq!(route.input, InputLane::MainSessionUia);
        assert!(!route.requires_child_session);
    }

    #[test]
    fn cross_session_target_requires_an_active_child_session_for_that_session() {
        let target = WindowTarget {
            hwnd: 100,
            session_id: Some(42),
        };
        let inactive = ChildSessionBackend::from_classification(&classification(
            ChildSessionCapability::ProbeOnly,
        ));
        let denial = route_occluded_window(3, target, &inactive).unwrap_err();
        assert_eq!(denial.code, RouteDenialCode::NoActiveChildSession);

        let backend = attached_backend(); // attached to session 7
        let denial = route_occluded_window(3, target, &backend).unwrap_err();
        assert_eq!(denial.code, RouteDenialCode::NoActiveChildSession);

        let route = route_occluded_window(
            3,
            WindowTarget {
                hwnd: 100,
                session_id: Some(7),
            },
            &backend,
        )
        .unwrap();
        assert_eq!(route.capture, CaptureLane::ChildSessionInSessionCapture);
        assert_eq!(route.input, InputLane::ChildSessionRdpInputChannel);
        assert!(route.requires_child_session);
    }

    #[test]
    fn target_with_unknown_session_or_zero_hwnd_is_rejected() {
        let backend = attached_backend();
        assert_eq!(
            route_occluded_window(
                3,
                WindowTarget {
                    hwnd: 100,
                    session_id: None,
                },
                &backend
            )
            .unwrap_err()
            .code,
            RouteDenialCode::InvalidTarget
        );
        assert_eq!(
            route_occluded_window(
                3,
                WindowTarget {
                    hwnd: 0,
                    session_id: Some(3),
                },
                &backend
            )
            .unwrap_err()
            .code,
            RouteDenialCode::InvalidTarget
        );
    }

    #[test]
    fn input_event_wire_shape_tags_pointer_and_text() {
        let pointer = serde_json::to_value(ChildSessionInputEvent::PointerMove { x: 3, y: 4 }).unwrap();
        assert_eq!(pointer["kind"], "pointerMove");
        assert_eq!(pointer["x"], 3);
        let button = serde_json::to_value(ChildSessionInputEvent::PointerButton {
            x: 1,
            y: 2,
            button: PointerButton::Left,
            down: true,
        })
        .unwrap();
        assert_eq!(button["kind"], "pointerButton");
        assert_eq!(button["button"], "left");
        let key = serde_json::to_value(ChildSessionInputEvent::Key {
            virtual_key: 0x41,
            down: true,
        })
        .unwrap();
        assert_eq!(key["virtualKey"], 0x41);
        let text = serde_json::to_value(ChildSessionInputEvent::Text {
            utf16: vec![0x4F60],
        })
        .unwrap();
        assert_eq!(text["kind"], "text");
        assert_eq!(text["utf16"][0], 0x4F60);
    }

    #[cfg(windows)]
    #[test]
    fn current_session_id_is_available_on_windows() {
        let session_id = current_session_id().expect("ProcessIdToSessionId should succeed");
        assert_ne!(session_id, u32::MAX);
    }


    #[test]
    fn enable_with_opt_in_is_the_only_gated_wts_enable_seam() {
        let mut unsupported = ChildSessionLifecycle::new(
            &classification(ChildSessionCapability::Unsupported),
            RecordingLifecyclePort::new(classification(ChildSessionCapability::Ready)),
        );
        assert_eq!(
            unsupported.enable_with_opt_in(launch_opt_in()).unwrap_err().code,
            LaunchGateCode::UnsupportedHost
        );
        assert!(unsupported.port().events.is_empty());
        assert_eq!(unsupported.phase(), ChildSessionBackendPhase::Unsupported);

        let mut disabled = ChildSessionLifecycle::new(
            &classification(ChildSessionCapability::ProbeOnly),
            RecordingLifecyclePort::new(classification(ChildSessionCapability::Ready)),
        );
        assert_eq!(
            disabled.enable_with_opt_in(ChildSessionLaunchOptIn::default()).unwrap_err().code,
            LaunchGateCode::OptInRequired
        );
        assert!(disabled.port().events.is_empty(), "denied opt-in must never call WTSEnableChildSessions");

        let mut failing = ChildSessionLifecycle::new(
            &classification(ChildSessionCapability::ProbeOnly),
            RecordingLifecyclePort { enable_result: false, ..RecordingLifecyclePort::new(classification(ChildSessionCapability::Ready)) },
        );
        assert_eq!(
            failing.enable_with_opt_in(launch_opt_in()).unwrap_err().code,
            LaunchGateCode::ChildSessionsDisabled
        );
        assert_eq!(failing.port().events, vec!["enable"]);
        assert_eq!(failing.phase(), ChildSessionBackendPhase::Disabled);

        let mut enabled = ChildSessionLifecycle::new(
            &classification(ChildSessionCapability::ProbeOnly),
            RecordingLifecyclePort::new(classification(ChildSessionCapability::Ready)),
        );
        assert_eq!(enabled.enable_with_opt_in(launch_opt_in()).unwrap(), ChildSessionBackendPhase::Ready);
        assert_eq!(enabled.port().events, vec!["enable", "reprobe"]);
        assert!(enabled.backend().child_sessions_enabled());
        assert_eq!(enabled.phase(), ChildSessionBackendPhase::Ready);
        // Enabling is only legal from Disabled; Ready is already enabled and never re-calls WTS.
        assert_eq!(
            enabled.enable_with_opt_in(launch_opt_in()).unwrap_err().code,
            LaunchGateCode::InvalidPhase
        );
        assert_eq!(enabled.port().events, vec!["enable", "reprobe"]);
    }

    #[test]
    fn lifecycle_request_launch_gates_before_side_effect_and_rejects_duplicate_launch() {
        let mut lifecycle = lifecycle_ready();
        assert_eq!(
            lifecycle.request_launch(launch_opt_in()).unwrap_err().code,
            LaunchGateCode::TransportUnreachable
        );
        assert!(lifecycle.port().events.is_empty());
        assert_eq!(lifecycle.launch_attempts(), 0);

        lifecycle.record_transport_probe(true).unwrap();
        assert_eq!(
            lifecycle.request_launch(ChildSessionLaunchOptIn::default()).unwrap_err().code,
            LaunchGateCode::OptInRequired
        );
        assert!(lifecycle.port().events.is_empty(), "opt-in denial must happen before any port call");

        lifecycle.request_launch(launch_opt_in()).unwrap();
        assert_eq!(lifecycle.phase(), ChildSessionBackendPhase::Launching);
        assert_eq!(lifecycle.launch_attempts(), 1);
        assert_eq!(lifecycle.port().events, vec!["launch"]);
        assert_eq!(lifecycle.port().count("enable"), 0, "request_launch never calls WTSEnableChildSessions");
        assert!(lifecycle.host_resources_open());

        assert_eq!(
            lifecycle.request_launch(launch_opt_in()).unwrap_err().code,
            LaunchGateCode::InvalidPhase
        );
        assert_eq!(lifecycle.launch_attempts(), 1, "duplicate launch must not increment attempts");
        assert_eq!(lifecycle.port().events, vec!["launch"], "duplicate launch must not call the port twice");

        lifecycle.on_session_attached(attach_evidence(7)).unwrap();
        assert_eq!(lifecycle.phase(), ChildSessionBackendPhase::Active);
        assert_eq!(lifecycle.route_tier(), ChildSessionRouteTier::ChildSession);
        assert_eq!(
            lifecycle.request_launch(launch_opt_in()).unwrap_err().code,
            LaunchGateCode::InvalidPhase
        );
        lifecycle.on_keepalive(false).unwrap();
        assert_eq!(lifecycle.phase(), ChildSessionBackendPhase::Degraded);
        assert_eq!(lifecycle.route_tier(), ChildSessionRouteTier::MainSessionUia);
        assert_eq!(
            lifecycle.request_launch(launch_opt_in()).unwrap_err().code,
            LaunchGateCode::InvalidPhase
        );
        assert_eq!(lifecycle.launch_attempts(), 1);
        assert_eq!(lifecycle.port().events, vec!["launch"]);
    }

    #[test]
    fn lifecycle_launch_port_failure_falls_back_and_cleans_partial_host_once() {
        let mut port = RecordingLifecyclePort::new(classification(ChildSessionCapability::Ready));
        port.launch_result = Err("headless client could not start".to_string());
        let mut lifecycle = ChildSessionLifecycle::new(
            &classification(ChildSessionCapability::Ready),
            port,
        );
        lifecycle.record_transport_probe(true).unwrap();
        let error = lifecycle.request_launch(launch_opt_in()).unwrap_err();
        assert_eq!(error.code, LaunchGateCode::LaunchFailed);
        assert_eq!(serde_json::to_value(error.code).unwrap(), "launch_failed");
        assert_eq!(lifecycle.phase(), ChildSessionBackendPhase::Fallback);
        assert!(lifecycle.phase().is_terminal());
        assert_eq!(lifecycle.route_tier(), ChildSessionRouteTier::MainSessionUia);
        assert_eq!(lifecycle.session_id(), None);
        assert!(!lifecycle.host_resources_open());
        assert_eq!(lifecycle.launch_attempts(), 1);
        assert_eq!(lifecycle.port().events, vec!["launch", "shutdown"]);
        assert_eq!(lifecycle.port().count("shutdown"), 1);

        assert!(lifecycle.shutdown("launch failure cleanup"));
        assert_eq!(lifecycle.phase(), ChildSessionBackendPhase::Stopped);
        assert_eq!(lifecycle.port().count("shutdown"), 1, "shutdown must not double-clean the failed launch");
        assert!(!lifecycle.shutdown("again"));
        assert_eq!(lifecycle.port().count("shutdown"), 1);
        assert_eq!(
            lifecycle.request_launch(launch_opt_in()).unwrap_err().code,
            LaunchGateCode::InvalidPhase
        );
        assert_eq!(lifecycle.port().events, vec!["launch", "shutdown"]);
    }

    #[test]
    fn abnormal_disconnect_degrades_then_shutdown_cleans_to_terminal_once() {
        let mut lifecycle = lifecycle_ready();
        lifecycle.record_transport_probe(true).unwrap();
        lifecycle.request_launch(launch_opt_in()).unwrap();
        lifecycle.on_session_attached(attach_evidence(7)).unwrap();
        assert_eq!(lifecycle.port().events, vec!["launch"]);
        assert!(lifecycle.host_resources_open());

        lifecycle.on_transport_disconnected().unwrap();
        assert_eq!(lifecycle.phase(), ChildSessionBackendPhase::Degraded);
        assert_eq!(lifecycle.route_tier(), ChildSessionRouteTier::MainSessionUia);
        assert_eq!(lifecycle.session_id(), Some(7));
        assert_eq!(lifecycle.port().count("shutdown"), 0, "reconnect window stays open until exhaustion/shutdown");
        lifecycle.on_transport_disconnected().unwrap();
        assert_eq!(lifecycle.phase(), ChildSessionBackendPhase::Degraded);

        assert!(lifecycle.shutdown("user shutdown after disconnect"));
        assert_eq!(lifecycle.phase(), ChildSessionBackendPhase::Stopped);
        assert_eq!(lifecycle.session_id(), None);
        assert_eq!(lifecycle.route_tier(), ChildSessionRouteTier::MainSessionUia);
        assert_eq!(lifecycle.status().session_attached, false);
        assert!(!lifecycle.backend().transport_reachable());
        assert!(!lifecycle.host_resources_open());
        assert_eq!(lifecycle.port().events, vec!["launch", "shutdown"]);
        assert_eq!(lifecycle.port().count("shutdown"), 1);
        assert_eq!(lifecycle.status().reason.as_deref(), Some("user shutdown after disconnect"));

        assert!(!lifecycle.shutdown("duplicate shutdown"));
        assert_eq!(lifecycle.port().count("shutdown"), 1, "shutdown must be idempotent");
        assert_eq!(lifecycle.port().events, vec!["launch", "shutdown"]);
    }

    #[test]
    fn shutdown_from_active_immediately_reaches_terminal_and_closes_host_once() {
        let mut lifecycle = lifecycle_ready();
        lifecycle.record_transport_probe(true).unwrap();
        lifecycle.request_launch(launch_opt_in()).unwrap();
        lifecycle.on_session_attached(attach_evidence(7)).unwrap();
        assert!(lifecycle.shutdown("user requested stop"));
        assert_eq!(lifecycle.phase(), ChildSessionBackendPhase::Stopped);
        assert_eq!(lifecycle.route_tier(), ChildSessionRouteTier::MainSessionUia);
        assert_eq!(lifecycle.session_id(), None);
        assert!(!lifecycle.backend().transport_reachable());
        assert!(!lifecycle.host_resources_open());
        assert_eq!(lifecycle.port().events, vec!["launch", "shutdown"]);
        assert_eq!(lifecycle.port().count("shutdown"), 1);
        assert!(!lifecycle.shutdown("again"));
        assert_eq!(lifecycle.port().count("shutdown"), 1);
    }

    #[test]
    fn reconnect_exhaustion_closes_host_once_and_stays_on_main_session_route() {
        let mut lifecycle = lifecycle_ready();
        lifecycle.record_transport_probe(true).unwrap();
        lifecycle.request_launch(launch_opt_in()).unwrap();
        lifecycle.on_session_attached(attach_evidence(7)).unwrap();
        lifecycle.on_transport_disconnected().unwrap();
        lifecycle.on_reconnect_exhausted().unwrap();
        assert_eq!(lifecycle.phase(), ChildSessionBackendPhase::Fallback);
        assert_eq!(lifecycle.route_tier(), ChildSessionRouteTier::MainSessionUia);
        assert_eq!(lifecycle.session_id(), None);
        assert!(!lifecycle.host_resources_open());
        assert_eq!(lifecycle.port().events, vec!["launch", "shutdown"]);
        assert_eq!(lifecycle.port().count("shutdown"), 1);

        assert!(lifecycle.shutdown("session lost"));
        assert_eq!(lifecycle.phase(), ChildSessionBackendPhase::Stopped);
        assert_eq!(lifecycle.port().count("shutdown"), 1, "exhausted host was already cleaned");
        assert_eq!(lifecycle.port().events, vec!["launch", "shutdown"]);
    }

    #[test]
    fn backend_shutdown_and_disconnect_are_fail_closed_aliases() {
        let mut backend = attached_backend();
        backend.on_transport_disconnected().unwrap();
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Degraded);
        assert_eq!(backend.route_tier(), ChildSessionRouteTier::MainSessionUia);
        assert_eq!(backend.session_id(), Some(7));
        assert!(backend.shutdown("shutdown after disconnect"));
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Stopped);
        assert_eq!(backend.session_id(), None);
        assert!(!backend.transport_reachable());
        assert_eq!(backend.route_tier(), ChildSessionRouteTier::MainSessionUia);
        assert!(backend.phase().is_terminal());
        assert!(!backend.shutdown("again"));
    }


    #[test]
    fn round100_opt_in_serde_is_strict_and_rejects_malformed_payloads() {
        let good: ChildSessionLaunchOptIn = serde_json::from_value(serde_json::json!({
            "childSession": true, "acceptUnverifiedSku": true
        })).unwrap();
        assert_eq!(good, ChildSessionLaunchOptIn { child_session: true, accept_unverified_sku: true });
        let roundtrip: ChildSessionLaunchOptIn = serde_json::from_str(&serde_json::to_string(&good).unwrap()).unwrap();
        assert_eq!(roundtrip, good);
        for bad in [
            serde_json::json!({}),
            serde_json::json!({"childSession": true}),
            serde_json::json!({"acceptUnverifiedSku": true}),
            serde_json::json!({"childSession": 1, "acceptUnverifiedSku": true}),
            serde_json::json!({"childSession": "true", "acceptUnverifiedSku": true}),
            serde_json::json!({"childSession": true, "acceptUnverifiedSku": null}),
            serde_json::json!({"childSession": true, "acceptUnverifiedSku": true, "extra": true}),
            serde_json::json!({"child_session": true, "accept_unverified_sku": true}),
            serde_json::json!({"childSession": true, "acceptUnverifiedSku": true, "force": 1}),
        ] {
            assert!(serde_json::from_value::<ChildSessionLaunchOptIn>(bad).is_err());
        }
        assert_eq!(ChildSessionLaunchOptIn::default(), ChildSessionLaunchOptIn { child_session: false, accept_unverified_sku: false });
    }

    #[test]
    fn round100_stop_without_active_session_is_idempotent_and_never_touches_host_resources() {
        let mut lifecycle = lifecycle_ready();
        assert_eq!(lifecycle.phase(), ChildSessionBackendPhase::Ready);
        assert_eq!(lifecycle.session_id(), None);
        assert!(!lifecycle.host_resources_open());
        let attempts = lifecycle.launch_attempts();
        assert!(lifecycle.shutdown("stop before any launch"));
        let stopped = lifecycle.status();
        assert_eq!(stopped.phase, ChildSessionBackendPhase::Stopped);
        assert_eq!(stopped.session_id, None);
        assert!(!stopped.session_attached);
        assert!(!stopped.transport_reachable);
        assert_eq!(stopped.route, ChildSessionRouteTier::MainSessionUia);
        assert_eq!(stopped.launch_attempts, attempts);
        assert!(!lifecycle.host_resources_open());
        assert!(lifecycle.port().events.is_empty(), "no launch meant no host shutdown call");
        assert!(!lifecycle.shutdown("duplicate stop"));
        assert_eq!(lifecycle.status(), stopped, "duplicate stop is a state-free no-op");
        assert!(lifecycle.port().events.is_empty());
        assert_eq!(
            lifecycle.request_launch(launch_opt_in()).unwrap_err().code,
            LaunchGateCode::InvalidPhase
        );
        assert_eq!(lifecycle.status(), stopped);

        // Pure backend with no active session: stop is a terminal transition once,
        // then repeated stop/shutdown are false and byte-for-byte state-free.
        let mut backend = ChildSessionBackend::from_classification(&classification(ChildSessionCapability::ProbeOnly));
        assert_eq!(backend.phase(), ChildSessionBackendPhase::Disabled);
        let before = backend.status();
        assert_eq!(before.session_attached, false);
        assert!(backend.stop("stop with no active child session"));
        let stopped = backend.status();
        assert_eq!(stopped.phase, ChildSessionBackendPhase::Stopped);
        assert_eq!(stopped.session_id, None);
        assert_eq!(stopped.route, ChildSessionRouteTier::MainSessionUia);
        assert_eq!(stopped.launch_attempts, before.launch_attempts);
        assert_eq!(stopped.child_sessions_enabled, before.child_sessions_enabled);
        assert!(!backend.stop("repeat stop"));
        assert_eq!(backend.status(), stopped);
        assert!(!backend.shutdown("repeat shutdown"));
        assert_eq!(backend.status(), stopped);
        assert_eq!(
            backend.request_launch(launch_opt_in()).unwrap_err().code,
            LaunchGateCode::InvalidPhase
        );
        assert_eq!(backend.status(), stopped);
    }

    #[test]
    fn round100_duplicate_request_launch_and_rejected_attach_preserve_exact_state() {
        let mut backend = ready_backend();
        let ready = backend.status();
        assert_eq!(
            backend.request_launch(ChildSessionLaunchOptIn::default()).unwrap_err().code,
            LaunchGateCode::OptInRequired
        );
        assert_eq!(backend.status(), ready, "denied opt-in mutates nothing");
        backend.request_launch(launch_opt_in()).unwrap();
        let launching = backend.status();
        assert_eq!(launching.phase, ChildSessionBackendPhase::Launching);
        assert_eq!(launching.launch_attempts, 1);
        for opt_in in [
            launch_opt_in(),
            ChildSessionLaunchOptIn::default(),
            ChildSessionLaunchOptIn { child_session: false, accept_unverified_sku: true },
            ChildSessionLaunchOptIn { child_session: true, accept_unverified_sku: true },
        ] {
            assert_eq!(backend.request_launch(opt_in).unwrap_err().code, LaunchGateCode::InvalidPhase);
            assert_eq!(backend.status(), launching, "duplicate launch leaves state/attempts untouched");
        }
        let rejected_id = 0xDEAD_BEEF;
        let error = backend.on_session_attached(SessionAttachEvidence {
            session_id: rejected_id, active: false, new_since_launch: true,
        }).unwrap_err();
        assert_eq!(error.code, LaunchGateCode::InvalidAttachEvidence);
        assert_eq!(backend.status(), launching);
        assert_eq!(backend.session_id(), None);
        assert!(!serde_json::to_string(&error).unwrap().contains(&rejected_id.to_string()),
            "rejection must not echo/leak the rejected session identifier");
        assert_eq!(
            backend.on_session_attached(SessionAttachEvidence { session_id: 0, active: true, new_since_launch: true })
                .unwrap_err().code,
            LaunchGateCode::InvalidSessionId
        );
        assert_eq!(backend.status(), launching);
        // A valid attach still succeeds after rejected evidence (not left half-init'd),
        // and duplicate launch in Active is still rejected without mutation.
        backend.on_session_attached(attach_evidence(7)).unwrap();
        let active = backend.status();
        assert_eq!(active.phase, ChildSessionBackendPhase::Active);
        assert_eq!(active.session_id, Some(7));
        assert_eq!(
            backend.request_launch(launch_opt_in()).unwrap_err().code,
            LaunchGateCode::InvalidPhase
        );
        assert_eq!(backend.status(), active);
        let wire = serde_json::to_value(&active).unwrap();
        assert!(wire.get("handle").is_none() && wire.get("rawHandle").is_none());
    }

    #[test]
    fn round100_lifecycle_rejected_attach_keeps_launch_clean_and_recoverable() {
        let mut lifecycle = lifecycle_ready();
        lifecycle.record_transport_probe(true).unwrap();
        lifecycle.request_launch(launch_opt_in()).unwrap();
        let launching = lifecycle.status();
        assert!(lifecycle.host_resources_open());
        assert_eq!(lifecycle.port().events, vec!["launch"]);
        assert_eq!(
            lifecycle.on_session_attached(SessionAttachEvidence { session_id: 0, active: true, new_since_launch: true })
                .unwrap_err().code,
            LaunchGateCode::InvalidSessionId
        );
        assert_eq!(lifecycle.status(), launching);
        assert!(lifecycle.host_resources_open());
        assert_eq!(lifecycle.port().events, vec!["launch"], "rejected evidence must not clean the in-flight host behind the caller's back");
        assert_eq!(lifecycle.port().count("shutdown"), 0);
        assert_eq!(
            lifecycle.on_session_attached(SessionAttachEvidence { session_id: 44, active: false, new_since_launch: true })
                .unwrap_err().code,
            LaunchGateCode::InvalidAttachEvidence
        );
        assert_eq!(lifecycle.status(), launching);
        lifecycle.on_session_attached(attach_evidence(7)).unwrap();
        assert_eq!(lifecycle.phase(), ChildSessionBackendPhase::Active);
        assert_eq!(lifecycle.port().events, vec!["launch"]);
        assert!(lifecycle.host_resources_open());
    }

    #[test]
    fn round100_failed_reprobe_and_still_disabled_are_closed_consistent_states() {
        let mut unsupported = ChildSessionLifecycle::new(
            &classification(ChildSessionCapability::ProbeOnly),
            RecordingLifecyclePort::new(classification(ChildSessionCapability::Unsupported)),
        );
        assert_eq!(
            unsupported.enable_with_opt_in(launch_opt_in()).unwrap_err().code,
            LaunchGateCode::UnsupportedHost
        );
        assert_eq!(unsupported.phase(), ChildSessionBackendPhase::Unsupported);
        assert!(!unsupported.host_resources_open());
        assert_eq!(unsupported.port().events, vec!["enable", "reprobe"]);
        // The failed reprobe result stays terminal/fail-closed: retries never call
        // the port again and never reach launch or cleanup.
        assert_eq!(
            unsupported.enable_with_opt_in(launch_opt_in()).unwrap_err().code,
            LaunchGateCode::UnsupportedHost
        );
        assert_eq!(
            unsupported.request_launch(ChildSessionLaunchOptIn { child_session: true, accept_unverified_sku: true })
                .unwrap_err().code,
            LaunchGateCode::UnsupportedHost
        );
        assert_eq!(unsupported.port().events, vec!["enable", "reprobe"]);
        assert!(!unsupported.host_resources_open());

        let mut still_disabled = ChildSessionLifecycle::new(
            &classification(ChildSessionCapability::ProbeOnly),
            RecordingLifecyclePort::new(classification(ChildSessionCapability::ProbeOnly)),
        );
        assert_eq!(
            still_disabled.enable_with_opt_in(launch_opt_in()).unwrap_err().code,
            LaunchGateCode::ChildSessionsDisabled
        );
        assert_eq!(still_disabled.phase(), ChildSessionBackendPhase::Disabled);
        assert_eq!(still_disabled.port().events, vec!["enable", "reprobe"]);
        assert_eq!(
            still_disabled.request_launch(launch_opt_in()).unwrap_err().code,
            LaunchGateCode::ChildSessionsDisabled
        );
        assert_eq!(still_disabled.port().events, vec!["enable", "reprobe"]);
        assert!(!still_disabled.host_resources_open());
    }
}
