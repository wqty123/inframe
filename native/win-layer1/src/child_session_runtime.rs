//! Production wiring for issue #90 child sessions.
//!
//! This module is the only place where the pure opt-in lifecycle state machine
//! is connected to real host side effects (WTS probe/enable, a hidden FreeRDP
//! process and a 250 ms supervisor). Every launch is gated by
//! [`ChildSessionLifecycle`] before a side effect can run; every failure path
//! produces the terminal `main_session_uia` fallback.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::Instant;

use crate::child_session::{
    probe_child_sessions, ChildSessionClassification, ChildSessionEnableResult,
};
use crate::child_session_backend::{
    dwm_keepalive::{DwmKeepAlive, KeepAliveAction, KeepAlivePolicy},
    rdp_client::{
        headless_freerdp_launch_plan, probe_loopback_rdp, HeadlessRdpLaunchPlan,
        LoopbackProbeOutcome, LoopbackRdpEndpoint, LOOPBACK_PROBE_TIMEOUT,
    },
    routing::current_session_id,
    BackendGateError, ChildSessionBackendPhase, ChildSessionBackendStatus,
    ChildSessionLaunchOptIn, ChildSessionLifecycle, ChildSessionLifecyclePort,
    LaunchGateCode, SessionAttachEvidence,
};

/// The supervisor wakes on this cadence and enumerates WTS sessions (<=250 ms).
pub const CHILD_SESSION_SUPERVISOR_TICK_MS: u64 = 250;
/// A launched child session must present attach evidence within this bound.
pub const CHILD_SESSION_ATTACH_TIMEOUT_MS: u64 = 10_000;

/// One WTS session row relevant to attach evidence and keepalive checks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WtsSessionObservation {
    pub session_id: u32,
    pub active: bool,
}

/// One supervisor step. Runtime applies these to the owned lifecycle while
/// holding the same lock; pure tests can drive the supervisor directly.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChildSessionSupervisorEvent {
    Attach(SessionAttachEvidence),
    LaunchTimedOut,
    Keepalive(bool),
    ReconnectExhausted,
}

/// Timing policy for the supervisor. Defaults keep WTS checks at <=250 ms.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChildSessionSupervisorConfig {
    pub tick_interval_ms: u64,
    pub attach_timeout_ms: u64,
    pub keepalive_policy: KeepAlivePolicy,
}

impl Default for ChildSessionSupervisorConfig {
    fn default() -> Self {
        Self {
            tick_interval_ms: CHILD_SESSION_SUPERVISOR_TICK_MS,
            attach_timeout_ms: CHILD_SESSION_ATTACH_TIMEOUT_MS,
            keepalive_policy: KeepAlivePolicy::default(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SupervisorPhase {
    Inactive,
    AwaitingAttach {
        deadline_ms: u64,
        baseline_session_ids: Vec<u32>,
        own_session_id: Option<u32>,
    },
    Attached { session_id: u32 },
}

/// Pure, clock-injected attach/keepalive supervisor.
///
/// - Only `active && new_since_launch && != own && != 0` can produce Attach.
/// - While Active, WTS enumeration drives [`DwmKeepAlive`]; a
///   disconnected attached session degrades and, after the policy's miss budget,
///   emits `ReconnectExhausted` so the lifecycle can clean up and fall back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChildSessionSupervisor {
    config: ChildSessionSupervisorConfig,
    phase: SupervisorPhase,
    keepalive: DwmKeepAlive,
}

impl ChildSessionSupervisor {
    pub fn new(config: ChildSessionSupervisorConfig) -> Self {
        let keepalive = DwmKeepAlive::new(config.keepalive_policy.clone());
        Self {
            config,
            phase: SupervisorPhase::Inactive,
            keepalive,
        }
    }

    pub fn is_attached(&self) -> bool {
        matches!(self.phase, SupervisorPhase::Attached { .. })
    }

    /// True while launch attach or attached keepalive still needs WTS snapshots.
    pub fn needs_poll(&self) -> bool {
        !matches!(self.phase, SupervisorPhase::Inactive)
    }

    pub fn attached_session_id(&self) -> Option<u32> {
        match self.phase {
            SupervisorPhase::Attached { session_id } => Some(session_id),
            _ => None,
        }
    }

    /// Arm the attach window after the lifecycle admitted the launch.
    pub fn launch_started(
        &mut self,
        now_ms: u64,
        baseline_session_ids: &[u32],
        own_session_id: Option<u32>,
    ) {
        self.keepalive = DwmKeepAlive::new(self.config.keepalive_policy.clone());
        self.phase = SupervisorPhase::AwaitingAttach {
            deadline_ms: now_ms.saturating_add(self.config.attach_timeout_ms),
            baseline_session_ids: baseline_session_ids.to_vec(),
            own_session_id,
        };
    }

    /// Return the one transition due at `now_ms` (if any).
    pub fn tick(
        &mut self,
        now_ms: u64,
        sessions: &[WtsSessionObservation],
    ) -> Option<ChildSessionSupervisorEvent> {
        match self.phase.clone() {
            SupervisorPhase::Inactive => None,
            SupervisorPhase::AwaitingAttach {
                deadline_ms,
                baseline_session_ids,
                own_session_id,
            } => {
                if now_ms >= deadline_ms {
                    self.phase = SupervisorPhase::Inactive;
                    return Some(ChildSessionSupervisorEvent::LaunchTimedOut);
                }
                // The baseline contains every pre-existing session including our own.
                // If current_session_id() was unavailable, that baseline still excludes
                // the daemon session; the backend applies its own own-session check too.
                let candidate = sessions
                    .iter()
                    .filter(|session| {
                        session.active
                            && session.session_id != 0
                            && own_session_id.is_none_or(|own| session.session_id != own)
                            && !baseline_session_ids.contains(&session.session_id)
                    })
                    .map(|session| session.session_id)
                    .min();
                if let Some(session_id) = candidate {
                    self.phase = SupervisorPhase::Attached { session_id };
                    self.keepalive = DwmKeepAlive::new(self.config.keepalive_policy.clone());
                    self.keepalive.activate(now_ms);
                    return Some(ChildSessionSupervisorEvent::Attach(SessionAttachEvidence {
                        session_id,
                        active: true,
                        new_since_launch: true,
                    }));
                }
                None
            }
            SupervisorPhase::Attached { session_id } => {
                if !self.keepalive.due(now_ms) {
                    return None;
                }
                let alive = sessions
                    .iter()
                    .any(|session| session.session_id == session_id && session.active);
                match self.keepalive.observe(now_ms, alive) {
                    KeepAliveAction::None => Some(ChildSessionSupervisorEvent::Keepalive(true)),
                    KeepAliveAction::Reconnect => Some(ChildSessionSupervisorEvent::Keepalive(false)),
                    KeepAliveAction::FallbackToMainSession => {
                        self.phase = SupervisorPhase::Inactive;
                        Some(ChildSessionSupervisorEvent::ReconnectExhausted)
                    }
                }
            }
        }
    }

    /// Backend rejected attach evidence (should be unreachable with the filters
    /// above); disarm so a later stale deadline cannot fire after another state.
    fn abort_attach(&mut self) {
        self.phase = SupervisorPhase::Inactive;
        self.keepalive.deactivate();
    }

    fn deactivate(&mut self) {
        self.phase = SupervisorPhase::Inactive;
        self.keepalive.deactivate();
    }
}

/// Injectable runtime side-effect seams for supervisor tests.
#[derive(Clone)]
pub struct ChildSessionRuntimeHooks {
    pub now_ms: Arc<dyn Fn() -> u64 + Send + Sync>,
    pub probe_transport_reachable: Arc<dyn Fn() -> bool + Send + Sync>,
    pub observe_sessions: Arc<dyn Fn() -> Result<Vec<WtsSessionObservation>, String> + Send + Sync>,
    pub supervisor: ChildSessionSupervisorConfig,
}

/// Real Windows host hooks: local loopback listener probe, WTS enumeration and
/// monotonic daemon time. This closure does not itself enable, launch or attach.
fn monotonic_now_ms() -> u64 {
    static ORIGIN: OnceLock<Instant> = OnceLock::new();
    ORIGIN.get_or_init(Instant::now).elapsed().as_millis() as u64
}

pub fn host_runtime_hooks() -> ChildSessionRuntimeHooks {
    ChildSessionRuntimeHooks {
        now_ms: Arc::new(monotonic_now_ms),
        probe_transport_reachable: Arc::new(|| {
            let endpoint = LoopbackRdpEndpoint::ipv4_loopback();
            let probe = probe_loopback_rdp(&endpoint, LOOPBACK_PROBE_TIMEOUT);
            probe.outcome == LoopbackProbeOutcome::ListenerReachable
        }),
        observe_sessions: Arc::new(enumerate_wts_sessions),
        supervisor: ChildSessionSupervisorConfig::default(),
    }
}

/// Enumerate WTS sessions for attach/keepalive evidence.
#[cfg(windows)]
pub fn enumerate_wts_sessions() -> Result<Vec<WtsSessionObservation>, String> {
    use windows::Win32::System::RemoteDesktop::{
        WTSActive, WTSEnumerateSessionsW, WTSFreeMemory, WTS_CURRENT_SERVER_HANDLE,
        WTS_SESSION_INFOW,
    };
    unsafe {
        let mut raw: *mut WTS_SESSION_INFOW = std::ptr::null_mut();
        let mut count = 0u32;
        WTSEnumerateSessionsW(
            Some(WTS_CURRENT_SERVER_HANDLE),
            0,
            1,
            &mut raw,
            &mut count,
        )
        .map_err(|error| format!("WTSEnumerateSessionsW failed: {error}"))?;
        let slice = if raw.is_null() {
            &[][..]
        } else {
            std::slice::from_raw_parts(raw, count as usize)
        };
        let observations = slice
            .iter()
            .map(|session| WtsSessionObservation {
                session_id: session.SessionId,
                active: session.State == WTSActive,
            })
            .collect();
        if !raw.is_null() {
            WTSFreeMemory(raw as *mut core::ffi::c_void);
        }
        Ok(observations)
    }
}

#[cfg(not(windows))]
pub fn enumerate_wts_sessions() -> Result<Vec<WtsSessionObservation>, String> {
    Err("WTS session enumeration requires Windows".to_string())
}

/// Host implementation of [`ChildSessionLifecyclePort`]. It runs OS operations
/// only when the lifecycle has already admitted the opt-in gate.
pub struct HostChildSessionPort {
    freerdp_path: Option<String>,
    username: Option<String>,
    password: Option<String>,
    running: Option<HostChildProcess>,
}

struct HostChildProcess {
    child: std::process::Child,
    job: crate::host::JobGuard,
}

impl HostChildSessionPort {
    /// Read deployment credentials/executable from the environment. Nothing is
    /// launched until the lifecycle calls `launch_child_session` after opt-in.
    pub fn from_env() -> Self {
        fn non_empty(name: &str) -> Option<String> {
            std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
        }
        Self {
            freerdp_path: non_empty("INFRAME_FREERDP_PATH")
                .or_else(|| non_empty("INFRAME_CHILD_SESSION_FREERDP_PATH")),
            username: non_empty("INFRAME_CHILD_SESSION_USERNAME")
                .or_else(|| non_empty("USERNAME")),
            // A password may legitimately start/end with spaces; never trim it
            // and never place it in argv, logs or errors.
            password: std::env::var("INFRAME_CHILD_SESSION_PASSWORD").ok().filter(|value| !value.is_empty()),
            running: None,
        }
    }

    /// Explicit constructor for tests/embedding. Credentials still travel only
    /// via the child process stdin, never argv or logs.
    pub fn new(
        freerdp_path: impl Into<String>,
        username: impl Into<String>,
        password: impl Into<String>,
    ) -> Self {
        Self {
            freerdp_path: Some(freerdp_path.into()),
            username: Some(username.into()),
            password: Some(password.into()),
            running: None,
        }
    }

    pub fn has_running_child(&self) -> bool {
        self.running.is_some()
    }

    fn launch_plan(&self) -> Result<HeadlessRdpLaunchPlan, String> {
        let executable = self.freerdp_path.as_deref().ok_or_else(|| {
            "child_session_launch_unavailable: INFRAME_FREERDP_PATH is not configured".to_string()
        })?;
        if executable.trim().is_empty() {
            return Err("child_session_launch_unavailable: empty FreeRDP executable path".into());
        }
        let username = self.username.as_deref().ok_or_else(|| {
            "child_session_launch_unavailable: username is not configured".to_string()
        })?;
        if self.password.is_none() {
            return Err("child_session_launch_unavailable: child-session password is not configured".into());
        }
        let endpoint = LoopbackRdpEndpoint::ipv4_loopback();
        let plan = headless_freerdp_launch_plan(&endpoint, username)
            .map_err(|error| format!("child_session_launch_unavailable: {error}"))?;
        if !plan.headless
            || !plan.stdin_carries_credentials
            || !plan.arguments.iter().any(|argument| argument == "/disable-output")
        {
            return Err("child_session_launch_unavailable: headless FreeRDP plan missing required stdin/headless flags".into());
        }
        Ok(plan)
    }

    #[cfg(windows)]
    fn spawn_headless(&mut self, executable: &str, plan: &HeadlessRdpLaunchPlan) -> Result<(), String> {
        use std::io::Write;
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};
        // Win32 CREATE_NO_WINDOW: FreeRDP `/disable-output` has no visible window,
        // and the launcher never hands it a console; this is not a foreground call.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // Create the Job Object before spawn so a failed job setup can never leave
        // an untracked visible/headless client behind.
        let job = crate::host::create_child_job()
            .map_err(|error| format!("child_session_launch_unavailable: job object creation failed: {error}"))?;
        let mut command = Command::new(executable);
        command.args(&plan.arguments);
        command.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null());
        command.creation_flags(CREATE_NO_WINDOW);
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                drop(job);
                return Err(format!("child_session_launch_unavailable: FreeRDP spawn failed: {error}"));
            }
        };
        if let Err(error) = crate::host::assign_pid_to_job(&job, child.id()) {
            let _ = child.kill();
            let _ = child.wait();
            drop(job);
            return Err(format!("child_session_launch_unavailable: job assignment failed: {error}"));
        }
        let Some(mut stdin) = child.stdin.take() else {
            let _ = child.kill();
            let _ = child.wait();
            drop(job);
            return Err("child_session_launch_unavailable: FreeRDP stdin pipe unavailable".into());
        };
        let password = self.password.as_deref().unwrap_or_default();
        let write_result = stdin
            .write_all(password.as_bytes())
            .and_then(|()| stdin.write_all(b"\r\n"))
            .and_then(|()| stdin.flush());
        drop(stdin);
        if let Err(error) = write_result {
            let _ = child.kill();
            let _ = child.wait();
            drop(job);
            return Err(format!("child_session_launch_unavailable: writing credentials to FreeRDP stdin failed: {error}"));
        }
        self.running = Some(HostChildProcess { child, job });
        Ok(())
    }

    #[cfg(not(windows))]
    fn spawn_headless(&mut self, _executable: &str, _plan: &HeadlessRdpLaunchPlan) -> Result<(), String> {
        Err("child_session_launch_unavailable: headless FreeRDP launch requires Windows".into())
    }
}

impl ChildSessionLifecyclePort for HostChildSessionPort {
    fn enable_child_sessions(&mut self) -> bool {
        let result: ChildSessionEnableResult = crate::child_session::enable_child_sessions();
        // The lifecycle immediately re-probes after true; only the actual API
        // success is reported here, never a deduced capability.
        result.call_succeeded
    }

    fn reprobe_child_sessions(&mut self) -> ChildSessionClassification {
        probe_child_sessions().classification
    }

    fn launch_child_session(&mut self) -> Result<(), String> {
        if self.running.is_some() {
            return Err("child_session_launch_unavailable: a headless FreeRDP child is already running".into());
        }
        let plan = self.launch_plan()?;
        let executable = self.freerdp_path.clone().unwrap_or_default();
        self.spawn_headless(&executable, &plan)
    }

    fn shutdown_child_session(&mut self) {
        if let Some(mut running) = self.running.take() {
            let _ = running.child.kill();
            let _ = running.child.wait();
            // Closing the only Job Object handle invokes KILL_ON_JOB_CLOSE for
            // the whole headless FreeRDP process tree.
            drop(running.job);
        }
    }
}

impl Drop for HostChildSessionPort {
    fn drop(&mut self) {
        self.shutdown_child_session();
    }
}

struct ChildSessionRuntimeInner<P: ChildSessionLifecyclePort> {
    lifecycle: ChildSessionLifecycle<P>,
    supervisor: ChildSessionSupervisor,
}

fn apply_supervisor_event<P: ChildSessionLifecyclePort>(
    inner: &mut ChildSessionRuntimeInner<P>,
    event: ChildSessionSupervisorEvent,
) {
    match event {
        ChildSessionSupervisorEvent::Attach(evidence) => {
            if let Err(error) = inner.lifecycle.on_session_attached(evidence) {
                tracing::warn!(code = ?error.code, error = %error.message, "child-session attach evidence rejected");
                inner.supervisor.abort_attach();
                let _ = inner.lifecycle.on_launch_failed(error.message);
            }
        }
        ChildSessionSupervisorEvent::LaunchTimedOut => {
            let outcome = inner.lifecycle.on_launch_failed(
                "attach evidence timed out before a new active child session appeared",
            );
            if outcome.is_err() {
                tracing::warn!("child-session attach timeout could not transition lifecycle");
            }
        }
        ChildSessionSupervisorEvent::Keepalive(alive) => {
            if inner.lifecycle.on_keepalive(alive).is_err() {
                tracing::warn!(alive, "child-session keepalive applied outside an attached phase");
            }
        }
        ChildSessionSupervisorEvent::ReconnectExhausted => {
            // KeepAlivePolicy allows max_missed == 1: the first miss jumps directly to
            // FallbackToMainSession without a prior Keepalive(false). Degrade Active ->
            // Degraded before the lifecycle accepts reconnect exhaustion.
            let _ = inner.lifecycle.on_keepalive(false);
            if inner.lifecycle.on_reconnect_exhausted().is_err() {
                tracing::warn!("child-session reconnect exhaustion outside an attached phase");
            }
        }
    }
}

/// Owns the lifecycle state machine and its background supervisor thread.
///
/// The generic parameter is only used for deterministic tests; production code
/// uses the default [`HostChildSessionPort`] and [`ChildSessionRuntime::new`].
pub struct ChildSessionRuntime<P: ChildSessionLifecyclePort + Send + 'static = HostChildSessionPort> {
    inner: Arc<Mutex<ChildSessionRuntimeInner<P>>>,
    hooks: ChildSessionRuntimeHooks,
    stop: Arc<AtomicBool>,
    supervisor_thread: Option<JoinHandle<()>>,
}

impl ChildSessionRuntime<HostChildSessionPort> {
    /// Lazy production constructor: one read-only probe, no enable/launch yet.
    pub fn new() -> Result<Self, String> {
        let classification = probe_child_sessions().classification;
        let lifecycle = ChildSessionLifecycle::new(&classification, HostChildSessionPort::from_env());
        Self::with_lifecycle(lifecycle, host_runtime_hooks(), true)
    }
}

impl<P: ChildSessionLifecyclePort + Send + 'static> ChildSessionRuntime<P> {
    /// Construct with injected hooks. `start_supervisor=false` lets deterministic
    /// tests drive [`Self::tick_with_snapshot`] with a fake clock instead of sleeping.
    pub fn with_lifecycle(
        lifecycle: ChildSessionLifecycle<P>,
        hooks: ChildSessionRuntimeHooks,
        start_supervisor: bool,
    ) -> Result<Self, String> {
        if hooks.supervisor.tick_interval_ms == 0 || hooks.supervisor.tick_interval_ms > 250 {
            return Err("child-session supervisor tick_interval_ms must be in 1..=250".into());
        }
        if hooks.supervisor.attach_timeout_ms == 0 {
            return Err("child-session attach timeout must be non-zero".into());
        }
        let inner = Arc::new(Mutex::new(ChildSessionRuntimeInner {
            lifecycle,
            supervisor: ChildSessionSupervisor::new(hooks.supervisor.clone()),
        }));
        let stop = Arc::new(AtomicBool::new(false));
        let supervisor_thread = if start_supervisor {
            let thread_inner = Arc::clone(&inner);
            let thread_hooks = hooks.clone();
            let thread_stop = Arc::clone(&stop);
            Some(
                std::thread::Builder::new()
                    .name("child-session-supervisor".into())
                    .spawn(move || supervisor_loop(thread_inner, thread_hooks, thread_stop))
                    .map_err(|error| format!("child-session supervisor spawn failed: {error}"))?,
            )
        } else {
            None
        };
        Ok(Self { inner, hooks, stop, supervisor_thread })
    }

    pub fn status(&self) -> ChildSessionBackendStatus {
        let guard = self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.lifecycle.status()
    }

    pub fn phase(&self) -> ChildSessionBackendPhase {
        self.status().phase
    }

    /// Explicit opt-in enable. Denied calls stay on the pure gate with no side effect.
    pub fn enable_with_opt_in(
        &self,
        opt_in: ChildSessionLaunchOptIn,
    ) -> Result<ChildSessionBackendPhase, BackendGateError> {
        let mut guard = self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.lifecycle.enable_with_opt_in(opt_in)
    }

    /// Admit `opt_in` through the pure gate, probe the loopback listener, capture
    /// the WTS baseline, then request a non-blocking headless launch. This never
    /// waits for an RDP logon or attach; the supervisor does that off-thread.
    pub fn request_launch(
        &self,
        opt_in: ChildSessionLaunchOptIn,
    ) -> Result<(), BackendGateError> {
        let mut guard = self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        // Preflight on a clone: denied opt-ins/phases never touch a port or probe.
        let mut preflight = guard.lifecycle.backend().clone();
        if let Err(error) = preflight.request_launch(opt_in) {
            if error.code != LaunchGateCode::TransportUnreachable {
                return Err(error);
            }
        }
        let reachable = (self.hooks.probe_transport_reachable)();
        guard.lifecycle.record_transport_probe(reachable)?;
        let mut gate = guard.lifecycle.backend().clone();
        gate.request_launch(opt_in)?;
        let baseline = (self.hooks.observe_sessions)().map_err(|error| BackendGateError {
            code: LaunchGateCode::LaunchFailed,
            message: format!("WTS session baseline unavailable before child-session launch: {error}"),
        })?;
        let baseline_ids: Vec<u32> = baseline.iter().map(|session| session.session_id).collect();
        let now_ms = (self.hooks.now_ms)();
        guard.lifecycle.request_launch(opt_in)?;
        guard.supervisor.launch_started(now_ms, &baseline_ids, current_session_id());
        Ok(())
    }

    /// Apply one deterministic supervisor tick with a caller-provided snapshot.
    /// Production uses this from the background thread; tests call it directly.
    pub fn tick_with_snapshot(
        &self,
        now_ms: u64,
        sessions: &[WtsSessionObservation],
    ) -> Option<ChildSessionSupervisorEvent> {
        let mut guard = self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let event = guard.supervisor.tick(now_ms, sessions)?;
        apply_supervisor_event(&mut guard, event.clone());
        Some(event)
    }

    /// Fail-closed, idempotent shutdown: stops/joins the supervisor, always calls
    /// `lifecycle.shutdown` (which cleans host resources once), and clears the phase.
    pub fn shutdown(&mut self, reason: impl Into<String>) -> bool {
        let reason = reason.into();
        self.stop.store(true, Ordering::Release);
        if let Some(handle) = self.supervisor_thread.take() {
            let _ = handle.join();
        }
        let mut guard = self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let changed = guard.lifecycle.shutdown(reason);
        guard.supervisor.deactivate();
        changed
    }

    /// Internal RPC `layer1.childSession.stop` alias for the fail-closed terminal seam.
    pub fn stop(&mut self, reason: impl Into<String>) -> bool {
        self.shutdown(reason)
    }
}

fn supervisor_loop<P: ChildSessionLifecyclePort + Send + 'static>(
    inner: Arc<Mutex<ChildSessionRuntimeInner<P>>>,
    hooks: ChildSessionRuntimeHooks,
    stop: Arc<AtomicBool>,
) {
    let interval = std::time::Duration::from_millis(hooks.supervisor.tick_interval_ms);
    while !stop.load(Ordering::Acquire) {
        std::thread::sleep(interval);
        if stop.load(Ordering::Acquire) {
            break;
        }
        let needs_poll = {
            let guard = inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.supervisor.needs_poll()
        };
        if !needs_poll {
            continue;
        }
        let sessions = match (hooks.observe_sessions)() {
            Ok(sessions) => sessions,
            Err(error) => {
                tracing::warn!(%error, "child-session supervisor WTS enumeration failed");
                Vec::new()
            }
        };
        let now_ms = (hooks.now_ms)();
        let mut guard = inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(event) = guard.supervisor.tick(now_ms, &sessions) {
            apply_supervisor_event(&mut guard, event);
        }
    }
}

impl<P: ChildSessionLifecyclePort + Send + 'static> Drop for ChildSessionRuntime<P> {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(handle) = self.supervisor_thread.take() {
            let _ = handle.join();
        }
        let mut guard = self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = guard.lifecycle.shutdown("child-session runtime dropped");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::child_session::classify_child_sessions;
    use crate::child_session_backend::dwm_keepalive::KeepAlivePolicy;
    use std::sync::atomic::{AtomicU64, AtomicUsize};

    fn ready_classification() -> ChildSessionClassification {
        classify_child_sessions(Some("Enterprise"), Some("Windows 10 Enterprise"), Some(19045), true)
    }

    fn disabled_classification() -> ChildSessionClassification {
        classify_child_sessions(Some("Enterprise"), Some("Windows 10 Enterprise"), Some(19045), false)
    }

    fn obs(session_id: u32, active: bool) -> WtsSessionObservation {
        WtsSessionObservation { session_id, active }
    }

    fn policy(interval_ms: u64, max_missed: u32, backoff_ms: u64) -> KeepAlivePolicy {
        KeepAlivePolicy { interval_ms, max_missed, reconnect_backoff_ms: backoff_ms }
    }

    fn fresh_session(existing: &[u32]) -> u32 {
        let own = current_session_id().unwrap_or(1);
        let mut id = own.saturating_add(900);
        while id == 0 || existing.contains(&id) {
            id = id.saturating_add(1);
        }
        id
    }

    #[allow(dead_code)]
    struct RecordingPort {
        events: Arc<Mutex<Vec<String>>>,
        enable_result: bool,
        reprobe: ChildSessionClassification,
        launch_result: Result<(), String>,
    }

    #[allow(dead_code)]
    impl RecordingPort {
        fn new(reprobe: ChildSessionClassification, launch_result: Result<(), String>) -> Self {
            Self {
                events: Arc::new(Mutex::new(Vec::new())),
                enable_result: true,
                reprobe,
                launch_result,
            }
        }

        fn count(&self, name: &str) -> usize {
            self.events.lock().unwrap().iter().filter(|entry| entry.as_str() == name).count()
        }
    }

    impl ChildSessionLifecyclePort for RecordingPort {
        fn enable_child_sessions(&mut self) -> bool {
            self.events.lock().unwrap().push("enable".into());
            self.enable_result
        }
        fn reprobe_child_sessions(&mut self) -> ChildSessionClassification {
            self.events.lock().unwrap().push("reprobe".into());
            self.reprobe.clone()
        }
        fn launch_child_session(&mut self) -> Result<(), String> {
            self.events.lock().unwrap().push("launch".into());
            self.launch_result.clone()
        }
        fn shutdown_child_session(&mut self) {
            self.events.lock().unwrap().push("shutdown".into());
        }
    }

    #[allow(dead_code)]
    struct HookKit {
        hooks: ChildSessionRuntimeHooks,
        sessions: Arc<Mutex<Vec<WtsSessionObservation>>>,
        now: Arc<AtomicU64>,
        probe_calls: Arc<AtomicUsize>,
        reachable: Arc<AtomicBool>,
    }

    #[allow(dead_code)]
    impl HookKit {
        fn new(config: ChildSessionSupervisorConfig) -> Self {
            let sessions = Arc::new(Mutex::new(Vec::<WtsSessionObservation>::new()));
            let now = Arc::new(AtomicU64::new(0));
            let probe_calls = Arc::new(AtomicUsize::new(0));
            let reachable = Arc::new(AtomicBool::new(true));
            let hooks = ChildSessionRuntimeHooks {
                now_ms: {
                    let now = Arc::clone(&now);
                    Arc::new(move || now.load(Ordering::Relaxed))
                },
                probe_transport_reachable: {
                    let reachable = Arc::clone(&reachable);
                    let probe_calls = Arc::clone(&probe_calls);
                    Arc::new(move || {
                        probe_calls.fetch_add(1, Ordering::Relaxed);
                        reachable.load(Ordering::Relaxed)
                    })
                },
                observe_sessions: {
                    let sessions = Arc::clone(&sessions);
                    Arc::new(move || Ok(sessions.lock().unwrap().clone()))
                },
                supervisor: config,
            };
            Self { hooks, sessions, now, probe_calls, reachable }
        }

        fn set_sessions(&self, sessions: &[WtsSessionObservation]) {
            *self.sessions.lock().unwrap() = sessions.to_vec();
        }
    }

    fn test_config() -> ChildSessionSupervisorConfig {
        ChildSessionSupervisorConfig {
            tick_interval_ms: 10,
            attach_timeout_ms: 100,
            keepalive_policy: policy(10, 2, 5),
        }
    }

    fn runtime_with_port(
        classification: ChildSessionClassification,
        port: RecordingPort,
        kit: &HookKit,
    ) -> ChildSessionRuntime<RecordingPort> {
        let lifecycle = ChildSessionLifecycle::new(&classification, port);
        ChildSessionRuntime::with_lifecycle(lifecycle, kit.hooks.clone(), false).unwrap()
    }

    #[test]
    fn supervisor_requires_a_new_active_non_own_session_and_times_out() {
        let config = ChildSessionSupervisorConfig {
            tick_interval_ms: 10,
            attach_timeout_ms: 100,
            keepalive_policy: policy(50, 2, 5),
        };
        let mut supervisor = ChildSessionSupervisor::new(config);
        supervisor.launch_started(1000, &[1, 7], Some(7));
        // Existing (baseline), own, zero, and inactive new sessions are never enough.
        assert_eq!(supervisor.tick(1001, &[obs(1, true), obs(7, true), obs(0, true), obs(9, false)]), None);
        assert!(!supervisor.is_attached());
        let new_id = fresh_session(&[1, 7]);
        assert_eq!(
            supervisor.tick(1002, &[obs(1, true), obs(7, true), obs(new_id, true)]),
            Some(ChildSessionSupervisorEvent::Attach(SessionAttachEvidence {
                session_id: new_id, active: true, new_since_launch: true,
            })),
        );
        assert_eq!(supervisor.attached_session_id(), Some(new_id));

        let mut timed = ChildSessionSupervisor::new(ChildSessionSupervisorConfig::default());
        timed.launch_started(500, &[1], Some(1));
        assert_eq!(timed.tick(10_499, &[]), None);
        assert_eq!(timed.tick(10_500, &[]), Some(ChildSessionSupervisorEvent::LaunchTimedOut));
        assert!(!timed.needs_poll());

        // A baseline session that merely becomes active is not new_since_launch.
        let mut existing = ChildSessionSupervisor::new(ChildSessionSupervisorConfig::default());
        existing.launch_started(0, &[42], Some(42));
        assert_eq!(existing.tick(10, &[obs(42, true)]), None);
        // If current_session_id() is unavailable the baseline still excludes our own id.
        let mut unknown_own = ChildSessionSupervisor::new(ChildSessionSupervisorConfig::default());
        unknown_own.launch_started(0, &[5], None);
        assert!(matches!(unknown_own.tick(10, &[obs(6, true)]), Some(ChildSessionSupervisorEvent::Attach(_))));
    }

    #[test]
    fn supervisor_excludes_own_session_for_zero_and_one_without_baseline_help() {
        for own in [0_u32, 1_u32] {
            let mut supervisor = ChildSessionSupervisor::new(ChildSessionSupervisorConfig::default());
            // Deliberately no baseline: the own-session filter must do this work.
            supervisor.launch_started(0, &[], Some(own));
            assert_eq!(
                supervisor.tick(1, &[obs(own, true)]),
                None,
                "own session {own} must not attach even when it is not in the baseline",
            );
            let id = fresh_session(&[own]);
            assert_ne!(id, own);
            assert!(
                matches!(
                    supervisor.tick(2, &[obs(own, true), obs(id, true)]),
                    Some(ChildSessionSupervisorEvent::Attach(ref evidence)) if evidence.session_id == id,
                ),
                "a newer non-own active session attaches for own session {own}",
            );
        }
    }

    #[test]
    fn supervisor_keepalive_recovers_then_degrades_to_reconnect_exhausted() {
        let config = ChildSessionSupervisorConfig {
            tick_interval_ms: 10,
            attach_timeout_ms: 100,
            keepalive_policy: policy(10, 2, 5),
        };
        let mut supervisor = ChildSessionSupervisor::new(config);
        supervisor.launch_started(0, &[1], Some(1));
        let id = fresh_session(&[1]);
        assert!(matches!(supervisor.tick(1, &[obs(1, true), obs(id, true)]), Some(ChildSessionSupervisorEvent::Attach(_))));
        assert_eq!(supervisor.tick(10, &[obs(1, true), obs(id, true)]), None); // due at 11
        // first miss -> Degraded/reconnect, then an alive probe recovers to Active
        assert_eq!(supervisor.tick(11, &[obs(1, true), obs(id, false)]), Some(ChildSessionSupervisorEvent::Keepalive(false)));
        assert_eq!(supervisor.tick(16, &[obs(1, true), obs(id, true)]), Some(ChildSessionSupervisorEvent::Keepalive(true)));
        assert_eq!(supervisor.attached_session_id(), Some(id));
        // healthy cadence restarts after recovery; max_missed=2 exhausts after two misses
        assert_eq!(supervisor.tick(26, &[obs(1, true), obs(id, false)]), Some(ChildSessionSupervisorEvent::Keepalive(false)));
        assert_eq!(supervisor.tick(31, &[obs(1, true)]), Some(ChildSessionSupervisorEvent::ReconnectExhausted));
        assert!(!supervisor.needs_poll());
    }

    #[test]
    fn keepalive_max_missed_one_emits_reconnect_exhausted_from_active() {
        let mut supervisor = ChildSessionSupervisor::new(ChildSessionSupervisorConfig {
            tick_interval_ms: 10, attach_timeout_ms: 100, keepalive_policy: policy(10, 1, 5),
        });
        supervisor.launch_started(0, &[1], Some(1));
        let id = fresh_session(&[1]);
        assert!(matches!(supervisor.tick(1, &[obs(1, true), obs(id, true)]), Some(ChildSessionSupervisorEvent::Attach(_))));
        assert_eq!(supervisor.tick(11, &[obs(1, true), obs(id, false)]), Some(ChildSessionSupervisorEvent::ReconnectExhausted));
        assert!(!supervisor.needs_poll());
    }

    #[test]
    fn denied_launch_never_calls_the_recording_port_or_transport_probe() {
        let kit = HookKit::new(test_config());
        let port = RecordingPort::new(ready_classification(), Ok(()));
        let events = Arc::clone(&port.events);
        let runtime = runtime_with_port(ready_classification(), port, &kit);
        let error = runtime.request_launch(ChildSessionLaunchOptIn::default()).unwrap_err();
        assert_eq!(error.code, LaunchGateCode::OptInRequired);
        assert_eq!(runtime.phase(), ChildSessionBackendPhase::Ready);
        assert!(events.lock().unwrap().is_empty());
        assert_eq!(kit.probe_calls.load(Ordering::Relaxed), 0);

        // Disabled + no opt-in is also zero side effects (not even enable).
        let disabled_port = RecordingPort::new(ready_classification(), Ok(()));
        let disabled_events = Arc::clone(&disabled_port.events);
        let disabled_kit = HookKit::new(test_config());
        let disabled_runtime = runtime_with_port(disabled_classification(), disabled_port, &disabled_kit);
        let error = disabled_runtime.request_launch(ChildSessionLaunchOptIn::default()).unwrap_err();
        assert_eq!(error.code, LaunchGateCode::ChildSessionsDisabled);
        assert!(disabled_events.lock().unwrap().is_empty());
        assert_eq!(disabled_kit.probe_calls.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn opt_in_enable_is_separate_then_launch_and_supervisor_attaches() {
        let kit = HookKit::new(test_config());
        let port = RecordingPort::new(ready_classification(), Ok(()));
        let events = Arc::clone(&port.events);
        let runtime = runtime_with_port(disabled_classification(), port, &kit);
        let opt_in = ChildSessionLaunchOptIn { child_session: true, accept_unverified_sku: false };
        // Disabled launch is refused: only the separate explicit enable may call WTSEnable.
        let error = runtime.request_launch(opt_in).unwrap_err();
        assert_eq!(error.code, LaunchGateCode::ChildSessionsDisabled);
        assert!(events.lock().unwrap().is_empty());
        assert_eq!(runtime.enable_with_opt_in(opt_in).unwrap(), ChildSessionBackendPhase::Ready);
        assert_eq!(*events.lock().unwrap(), vec!["enable", "reprobe"]);
        // Use the runner's actual own session for the pre-launch baseline and
        // snapshot. It is 1 on a desktop host but may be Session 0 on CI.
        let own = current_session_id().unwrap_or(1);
        let id = fresh_session(&[own]);
        kit.set_sessions(&[obs(own, true)]);
        runtime.request_launch(opt_in).unwrap();
        assert_eq!(*events.lock().unwrap(), vec!["enable", "reprobe", "launch"]);
        assert_eq!(kit.probe_calls.load(Ordering::Relaxed), 1);
        assert_eq!(runtime.phase(), ChildSessionBackendPhase::Launching);

        assert_eq!(
            runtime.tick_with_snapshot(50, &[obs(own, true), obs(id, true)]),
            Some(ChildSessionSupervisorEvent::Attach(SessionAttachEvidence {
                session_id: id, active: true, new_since_launch: true,
            })),
        );
        let status = runtime.status();
        assert_eq!(status.phase, ChildSessionBackendPhase::Active);
        assert_eq!(status.session_id, Some(id));
        assert!(status.session_attached);
        assert_eq!(status.route, crate::child_session::ChildSessionRouteTier::ChildSession);
    }

    #[test]
    fn launch_error_falls_back_and_shutdown_is_single_and_idempotent() {
        let kit = HookKit::new(test_config());
        let port = RecordingPort::new(ready_classification(), Err("round61_fake_launch_error".into()));
        let events = Arc::clone(&port.events);
        let mut runtime = runtime_with_port(ready_classification(), port, &kit);
        let error = runtime.request_launch(ChildSessionLaunchOptIn { child_session: true, accept_unverified_sku: false }).unwrap_err();
        assert_eq!(error.code, LaunchGateCode::LaunchFailed);
        assert!(error.message.contains("round61_fake_launch_error"));
        assert_eq!(runtime.phase(), ChildSessionBackendPhase::Fallback);
        assert_eq!(*events.lock().unwrap(), vec!["launch", "shutdown"]);
        assert!(runtime.shutdown("test stop after fallback"));
        assert_eq!(runtime.phase(), ChildSessionBackendPhase::Stopped);
        assert!(!runtime.shutdown("duplicate stop"));
        assert_eq!(events.lock().unwrap().iter().filter(|e| e.as_str() == "shutdown").count(), 1);
    }

    #[test]
    fn attach_timeout_falls_back_and_shutdown_is_idempotent() {
        let kit = HookKit::new(test_config());
        let port = RecordingPort::new(ready_classification(), Ok(()));
        let events = Arc::clone(&port.events);
        let runtime = runtime_with_port(ready_classification(), port, &kit);
        runtime.request_launch(ChildSessionLaunchOptIn { child_session: true, accept_unverified_sku: false }).unwrap();
        assert_eq!(runtime.phase(), ChildSessionBackendPhase::Launching);
        assert_eq!(runtime.tick_with_snapshot(99, &[]), None);
        assert_eq!(runtime.tick_with_snapshot(100, &[]), Some(ChildSessionSupervisorEvent::LaunchTimedOut));
        assert_eq!(runtime.phase(), ChildSessionBackendPhase::Fallback);
        assert_eq!(events.lock().unwrap().iter().filter(|e| e.as_str() == "shutdown").count(), 1);
        assert_eq!(runtime.tick_with_snapshot(101, &[]), None);
        assert_eq!(events.lock().unwrap().iter().filter(|e| e.as_str() == "shutdown").count(), 1);
    }

    #[test]
    fn active_keepalive_recovery_exhaustion_and_manual_shutdown_are_idempotent() {
        let kit = HookKit::new(test_config());
        let port = RecordingPort::new(ready_classification(), Ok(()));
        let events = Arc::clone(&port.events);
        let mut runtime = runtime_with_port(ready_classification(), port, &kit);
        // The actual own session may be Session 0 on CI; seed it as the
        // pre-launch baseline and keep it in every snapshot.
        let own = current_session_id().unwrap_or(1);
        let id = fresh_session(&[own]);
        kit.set_sessions(&[obs(own, true)]);
        runtime.request_launch(ChildSessionLaunchOptIn { child_session: true, accept_unverified_sku: false }).unwrap();
        assert!(matches!(
            runtime.tick_with_snapshot(10, &[obs(own, true), obs(id, true)]),
            Some(ChildSessionSupervisorEvent::Attach(_)),
        ));
        assert_eq!(runtime.tick_with_snapshot(20, &[obs(own, true), obs(id, false)]), Some(ChildSessionSupervisorEvent::Keepalive(false)));
        assert_eq!(runtime.phase(), ChildSessionBackendPhase::Degraded);
        assert_eq!(runtime.tick_with_snapshot(25, &[obs(own, true), obs(id, true)]), Some(ChildSessionSupervisorEvent::Keepalive(true)));
        assert_eq!(runtime.phase(), ChildSessionBackendPhase::Active);
        assert_eq!(runtime.tick_with_snapshot(35, &[obs(own, true), obs(id, false)]), Some(ChildSessionSupervisorEvent::Keepalive(false)));
        assert_eq!(runtime.tick_with_snapshot(40, &[obs(own, true)]), Some(ChildSessionSupervisorEvent::ReconnectExhausted));
        assert_eq!(runtime.phase(), ChildSessionBackendPhase::Fallback);
        assert_eq!(events.lock().unwrap().iter().filter(|e| e.as_str() == "shutdown").count(), 1);
        assert!(runtime.shutdown("round61 test shutdown"));
        assert_eq!(runtime.phase(), ChildSessionBackendPhase::Stopped);
        assert!(!runtime.shutdown("round61 duplicate shutdown"));
        assert_eq!(events.lock().unwrap().iter().filter(|e| e.as_str() == "shutdown").count(), 1);
    }

    #[test]
    fn host_port_builds_headless_plan_with_stdin_credentials_and_fails_without_configuration() {
        let port = HostChildSessionPort::new("round61-free-rdp-unused", "round61-user", "s3cret with spaces ");
        let plan = port.launch_plan().unwrap();
        assert!(plan.headless);
        assert!(plan.stdin_carries_credentials);
        assert!(plan.arguments.iter().any(|argument| argument == "/disable-output"));
        assert!(plan.arguments.iter().any(|argument| argument == "/from-stdin:force"));
        assert!(!plan.arguments.iter().any(|argument| argument.contains("s3cret")));

        let mut missing = HostChildSessionPort {
            freerdp_path: None,
            username: Some("round61-user".into()),
            password: Some("round61-password".into()),
            running: None,
        };
        let error = missing.launch_child_session().unwrap_err();
        assert!(error.contains("child_session_launch_unavailable"));
        assert!(!error.contains("round61-password"));
        assert!(!missing.has_running_child());
    }
}
