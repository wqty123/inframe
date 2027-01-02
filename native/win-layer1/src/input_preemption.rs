use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

static INPUT_EVENT_SEQ: AtomicU64 = AtomicU64::new(0);
/// Wall-clock time (ms since epoch) of the most recent physical input event.
static LAST_PHYSICAL_INPUT_MS: AtomicU64 = AtomicU64::new(0);
#[cfg(windows)]
static LAST_MOUSE_NACK_MS: AtomicU64 = AtomicU64::new(0);
#[cfg(windows)]
static LAST_KEY_NACK_MS: AtomicU64 = AtomicU64::new(0);

use crate::claims::SwallowTarget;
use crate::protocol::InputNackEvent;

/// Magic `dwExtraInfo` written by the daemon's own SendInput injection paths. The
/// low-level hooks use it to distinguish the daemon's synthetic input from both physical
/// input and *other* automation software: the LLMHF_INJECTED flag alone cannot make that
/// distinction and is not even guaranteed on every injection path.
#[cfg(windows)]
pub const NEWTYPE_INJECTED_TAG: usize = 0x494E_4652; // "INFR"

#[cfg(windows)]
static EVENT_TX: Mutex<Option<mpsc::Sender<InputNackEvent>>> = Mutex::new(None);
#[cfg(windows)]
static HOOK_THREAD_ID: AtomicU32 = AtomicU32::new(0);
#[cfg(windows)]
static MOUSE_HOOK_HANDLE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
#[cfg(windows)]
static KEYBOARD_HOOK_HANDLE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// Esc forwarded to the L1 host page when the pointer hovers a hosted component
/// (issue #98/#111): a compile-time constant so the global keyboard hook path does
/// zero heap allocation for it.
pub const ESC_FORWARD_JSON: &str = "{\"kind\":\"key\",\"key\":\"escape\"}";

/// Driver-level (Interception) injection bookings (issue #111/#125). Hardware-stack
/// events carry no `dwExtraInfo` tag — indistinguishable from real input by design —
/// so each device keeps its own count of in-flight strokes and the matching low-level
/// hook consumes exactly that many. The previous single shared counter let a mouse
/// stroke swallow a keystroke (and vice versa), and without an expiry a dropped stroke
/// swallowed physical input forever. Every booking now carries a microsecond expiry.
const DRIVER_INJECTION_TTL_US: u64 = 100_000;

fn now_us() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as u64
}

/// One device's in-flight driver-injection booking: a count plus the microsecond
/// deadline after which the booking is considered lost and dropped.
struct DriverInjectionGate {
    pending: AtomicU32,
    expires_at_us: AtomicU64,
}

impl DriverInjectionGate {
    const fn new() -> Self {
        Self {
            pending: AtomicU32::new(0),
            expires_at_us: AtomicU64::new(0),
        }
    }

    fn note_at(&self, count: u32, at_us: u64) {
        self.expires_at_us
            .store(at_us.saturating_add(DRIVER_INJECTION_TTL_US), Ordering::SeqCst);
        self.pending.fetch_add(count, Ordering::SeqCst);
    }

    fn note(&self, count: u32) {
        self.note_at(count, now_us());
    }

    /// Consume one booking for an event observed at `at_us`. Expired or absent
    /// bookings return false and are dropped so real input is never misread as ours.
    fn consume_at(&self, at_us: u64) -> bool {
        let until = self.expires_at_us.load(Ordering::SeqCst);
        if until == 0 || at_us > until {
            if self.pending.swap(0, Ordering::SeqCst) != 0 || until != 0 {
                self.expires_at_us.store(0, Ordering::SeqCst);
            }
            return false;
        }
        // Explicit CAS loop (no eager n - 1 underflow at n = 0, which would panic
        // inside a non-unwinding hook callback).
        let mut current = self.pending.load(Ordering::SeqCst);
        loop {
            if current == 0 {
                return false;
            }
            match self.pending.compare_exchange(
                current,
                current - 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => return true,
                Err(actual) => current = actual,
            }
        }
    }

    fn consume(&self) -> bool {
        self.consume_at(now_us())
    }
}

static DRIVER_MOUSE_GATE: DriverInjectionGate = DriverInjectionGate::new();
static DRIVER_KEY_GATE: DriverInjectionGate = DriverInjectionGate::new();

/// Disconnect degradation (issue #97): when a control client vanishes mid-drag,
/// mid-click or mid-ink, its capture state must not keep swallowing the user's
/// physical input. Idempotent — safe to call on every pipe disconnect regardless
/// of which client it was.
pub fn reset_interaction_capture_state() {
    SWALLOWED_KEYS.clear();
    crate::claims::clear_drag();
    crate::claims::clear_swallow();
    crate::claims::clear_pointer_capture();
    // ADR-2b: a vanished client's stale hit regions must not keep eating
    // physical clicks — disconnect/reset clears them with the other claims.
    crate::claims::clear_hit_regions();
    // A vanished control client owns neither the keyboard grab nor its reservations.
    if crate::spatial_ink::ink_active() {
        crate::spatial_ink::ink_deactivate();
    }
}

/// Called by the interception backend AFTER each successful mouse stroke send
/// (issue #84): per-stroke accounting stays exact even for multi-stroke humanized
/// sequences — injectors no longer pre-book events.
pub fn note_driver_injection_sent(count: u32) {
    DRIVER_MOUSE_GATE.note(count);
}

/// Mouse-specific driver booking (issue #111/#125): consumed only by the mouse hook.
pub fn note_driver_mouse_injection_sent(count: u32) {
    DRIVER_MOUSE_GATE.note(count);
}

/// Keyboard-specific driver booking (issue #111/#125): consumed only by the keyboard hook.
pub fn note_driver_key_injection_sent(count: u32) {
    DRIVER_KEY_GATE.note(count);
}

/// 256-bit lock-free pairing bitmap for keys swallowed on DOWN (issue #98/#111):
/// the matching WM_KEYUP/WM_SYSKEYUP is swallowed too (and forwarded to the ink
/// page) so no half key event leaks to the host.
struct KeySwallowMap {
    words: [AtomicU64; 4],
}

impl KeySwallowMap {
    const fn new() -> Self {
        Self {
            words: [
                AtomicU64::new(0),
                AtomicU64::new(0),
                AtomicU64::new(0),
                AtomicU64::new(0),
            ],
        }
    }

    fn slot(vk: u32) -> Option<(usize, u64)> {
        if vk >= 256 {
            return None;
        }
        Some(((vk / 64) as usize, 1u64 << (vk % 64)))
    }

    fn mark(&self, vk: u32) {
        if let Some((index, bit)) = Self::slot(vk) {
            self.words[index].fetch_or(bit, Ordering::Relaxed);
        }
    }

    fn take(&self, vk: u32) -> bool {
        let Some((index, bit)) = Self::slot(vk) else {
            return false;
        };
        (self.words[index].fetch_and(!bit, Ordering::Relaxed) & bit) != 0
    }

    fn clear(&self) {
        for word in &self.words {
            word.store(0, Ordering::Relaxed);
        }
    }
}

static SWALLOWED_KEYS: KeySwallowMap = KeySwallowMap::new();

/// Spatial Ink trigger policy (issue #96). `SpaceOnNonEditable` is the default
/// (`space` is accepted as an alias), `double_space` needs two Space presses
/// inside `DOUBLE_SPACE_WINDOW_MS`, `alt_space` requires Alt, and `off` disables
/// keyboard activation. Resolved once from `NEWTYPE_INK_TRIGGER` — the hook
/// must never call `std::env::var` per keystroke.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InkTriggerMode {
    SpaceOnNonEditable,
    DoubleSpace,
    AltSpace,
    Off,
}

impl InkTriggerMode {
    /// Wire value embedded in every `ink_activate` message for the host page.
    pub const fn wire(self) -> &'static str {
        match self {
            InkTriggerMode::SpaceOnNonEditable => "space_on_non_editable",
            InkTriggerMode::DoubleSpace => "double_space",
            InkTriggerMode::AltSpace => "alt_space",
            InkTriggerMode::Off => "off",
        }
    }
}

/// Lowercase alphanumeric-only normalization for env config aliases:
/// `space_on_non_editable`, `Alt-Space`, `ctrl+enter` and `control_enter`
/// all match their canonical spellings.
fn normalize_ink_config(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

fn resolve_ink_trigger(raw: &str) -> InkTriggerMode {
    match normalize_ink_config(raw).as_str() {
        "off" | "none" | "disabled" => InkTriggerMode::Off,
        "altspace" | "alt" => InkTriggerMode::AltSpace,
        "doublespace" | "double" => InkTriggerMode::DoubleSpace,
        _ => InkTriggerMode::SpaceOnNonEditable,
    }
}

static INK_TRIGGER: OnceLock<InkTriggerMode> = OnceLock::new();

fn ink_trigger_mode() -> InkTriggerMode {
    *INK_TRIGGER.get_or_init(|| {
        resolve_ink_trigger(&std::env::var("NEWTYPE_INK_TRIGGER").unwrap_or_default())
    })
}

/// Public wire helper for `ink_activate` (issue #96): the resolved
/// `NEWTYPE_INK_TRIGGER` policy as `space_on_non_editable`, `double_space`,
/// `alt_space` or `off`.
pub fn ink_trigger_mode_wire() -> &'static str {
    ink_trigger_mode().wire()
}

/// ADR-2b emergency kill-switch: `NEWTYPE_DISABLE_LL_HOOK_SWALLOW=1` makes
/// every low-level-hook swallow decision fail open (all physical input passes
/// through untouched) for real-machine debugging. Resolved once and warmed in
/// `InputPreemptionMonitor::start`, so the hook path never reads the env.
static LL_HOOK_SWALLOW_KILL: OnceLock<bool> = OnceLock::new();

// Test-only override for the kill-switch (thread-local so parallel tests do
// not leak forced state into one another).
#[cfg(test)]
thread_local! {
    static LL_HOOK_SWALLOW_KILL_TEST: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

fn ll_hook_swallow_disabled() -> bool {
    #[cfg(test)]
    if LL_HOOK_SWALLOW_KILL_TEST.with(|cell| cell.get()) {
        return true;
    }
    *LL_HOOK_SWALLOW_KILL.get_or_init(|| {
        std::env::var("NEWTYPE_DISABLE_LL_HOOK_SWALLOW")
            .map(|value| value.trim() == "1")
            .unwrap_or(false)
    })
}

#[cfg(test)]
fn debug_set_ll_hook_swallow_disabled(disabled: bool) {
    LL_HOOK_SWALLOW_KILL_TEST.with(|cell| cell.set(disabled));
}

/// Low-level-hook latency policy (Gate 1 watchdog, Round66).
///
/// Windows removes a low-level hook whose callback stalls past its
/// `LowLevelHooksTimeout`; these defaults leave a large margin while still
/// noticing a single severe stall or a short run of slow callbacks.
pub const LL_HOOK_LATENCY_WARN_MS: u64 = 50;
pub const LL_HOOK_LATENCY_SEVERE_MS: u64 = 250;
pub const LL_HOOK_LATENCY_CONSECUTIVE_LIMIT: u32 = 3;
pub const LL_HOOK_LATENCY_BACKOFF_MS: u64 = 1_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LlHookLatencyAction {
    Normal,
    Slow,
    Backoff,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LlHookLatencySnapshot {
    pub last_ms: u64,
    pub max_ms: u64,
    pub slow_callbacks: u64,
    pub consecutive_slow: u32,
    pub backoff_entries: u64,
    pub backoff_until_ms: u64,
    pub force_pass_through: bool,
}

/// Lock-free, allocation-free LL-hook latency watchdog.
///
/// Every field is an atomic scalar. The hook callback records its latency in
/// microseconds; a single severe stall (>250ms by default) or 3 consecutive
/// slow callbacks (>50ms) arms a short pass-through window. During that window
/// the hook procs return `CallNextHookEx` unconditionally instead of swallowing
/// physical input. The existing `NEWTYPE_DISABLE_LL_HOOK_SWALLOW` kill-switch
/// remains a separate, earlier branch and the highest priority fail-open path.
pub struct LlHookLatencyWatchdog {
    warn_us: u64,
    severe_us: u64,
    backoff_us: u64,
    consecutive_limit: u32,
    last_ms: AtomicU64,
    max_ms: AtomicU64,
    slow_callbacks: AtomicU64,
    backoff_entries: AtomicU64,
    consecutive_slow: AtomicU32,
    backoff_until_us: AtomicU64,
}

impl LlHookLatencyWatchdog {
    pub const fn new() -> Self {
        Self::with_policy_ms(
            LL_HOOK_LATENCY_WARN_MS,
            LL_HOOK_LATENCY_SEVERE_MS,
            LL_HOOK_LATENCY_CONSECUTIVE_LIMIT,
            LL_HOOK_LATENCY_BACKOFF_MS,
        )
    }

    pub const fn with_policy_ms(
        warn_ms: u64,
        severe_ms: u64,
        consecutive_limit: u32,
        backoff_ms: u64,
    ) -> Self {
        Self {
            warn_us: warn_ms.saturating_mul(1_000),
            severe_us: severe_ms.saturating_mul(1_000),
            backoff_us: backoff_ms.saturating_mul(1_000),
            consecutive_limit: if consecutive_limit == 0 { 1 } else { consecutive_limit },
            last_ms: AtomicU64::new(0),
            max_ms: AtomicU64::new(0),
            slow_callbacks: AtomicU64::new(0),
            backoff_entries: AtomicU64::new(0),
            consecutive_slow: AtomicU32::new(0),
            backoff_until_us: AtomicU64::new(0),
        }
    }

    pub fn reset(&self) {
        self.last_ms.store(0, Ordering::Relaxed);
        self.max_ms.store(0, Ordering::Relaxed);
        self.slow_callbacks.store(0, Ordering::Relaxed);
        self.backoff_entries.store(0, Ordering::Relaxed);
        self.consecutive_slow.store(0, Ordering::Relaxed);
        self.backoff_until_us.store(0, Ordering::Relaxed);
    }

    /// True while the short pass-through window is armed. Expiry clears the
    /// window and the slow streak so normal swallowing can resume cleanly.
    #[inline]
    pub fn is_backoff_active(&self, now_us: u64) -> bool {
        let mut until = self.backoff_until_us.load(Ordering::Acquire);
        loop {
            if until == 0 {
                return false;
            }
            if now_us < until {
                return true;
            }
            match self.backoff_until_us.compare_exchange(
                until,
                0,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => {
                    self.consecutive_slow.store(0, Ordering::Relaxed);
                    return false;
                }
                Err(latest) => until = latest,
            }
        }
    }

    #[inline]
    pub fn is_backoff_active_ms(&self, now_ms: u64) -> bool {
        self.is_backoff_active(now_ms.saturating_mul(1_000))
    }

    fn arm_backoff(&self, now_us: u64) {
        let deadline = now_us.saturating_add(self.backoff_us);
        let previous = self.backoff_until_us.fetch_max(deadline, Ordering::AcqRel);
        if previous == 0 {
            self.backoff_entries.fetch_add(1, Ordering::Relaxed);
        }
    }

    /// Record one completed hook callback. All thresholds compare strictly:
    /// exactly 50ms / 250ms is not over. The streak is cleared on a fast call;
    /// slow candidates are still measured after a rejected attempt (no early
    /// break) so a later small callback cannot leave a stale backoff armed.
    pub fn record_callback_us(&self, duration_us: u64, now_us: u64) -> LlHookLatencyAction {
        self.is_backoff_active(now_us);
        let duration_ms = duration_us.saturating_add(999) / 1_000;
        self.last_ms.store(duration_ms, Ordering::Relaxed);
        self.max_ms.fetch_max(duration_ms, Ordering::Relaxed);
        if duration_us > self.warn_us {
            self.slow_callbacks.fetch_add(1, Ordering::Relaxed);
            let streak = self
                .consecutive_slow
                .fetch_add(1, Ordering::Relaxed)
                .saturating_add(1);
            if duration_us > self.severe_us || streak >= self.consecutive_limit {
                self.consecutive_slow.store(0, Ordering::Relaxed);
                self.arm_backoff(now_us);
                return LlHookLatencyAction::Backoff;
            }
            return LlHookLatencyAction::Slow;
        }
        self.consecutive_slow.store(0, Ordering::Relaxed);
        LlHookLatencyAction::Normal
    }

    pub fn record_callback_ms(&self, duration_ms: u64, now_ms: u64) -> LlHookLatencyAction {
        self.record_callback_us(
            duration_ms.saturating_mul(1_000),
            now_ms.saturating_mul(1_000),
        )
    }

    pub fn snapshot(&self, now_us: u64) -> LlHookLatencySnapshot {
        let force_pass_through = self.is_backoff_active(now_us);
        LlHookLatencySnapshot {
            last_ms: self.last_ms.load(Ordering::Relaxed),
            max_ms: self.max_ms.load(Ordering::Relaxed),
            slow_callbacks: self.slow_callbacks.load(Ordering::Relaxed),
            consecutive_slow: self.consecutive_slow.load(Ordering::Relaxed),
            backoff_entries: self.backoff_entries.load(Ordering::Relaxed),
            backoff_until_ms: self.backoff_until_us.load(Ordering::Acquire) / 1_000,
            force_pass_through,
        }
    }
}

impl Default for LlHookLatencyWatchdog {
    fn default() -> Self { Self::new() }
}

static LL_HOOK_LATENCY_WATCHDOG: LlHookLatencyWatchdog = LlHookLatencyWatchdog::new();

/// Convert a monotonic QPC tick span to microseconds without allocating.
/// Non-Windows test builds use the capture helper's nanosecond clock stand-in.
#[inline]
fn qpc_ticks_to_us_with_frequency(ticks: u64, frequency: u64) -> u64 {
    if frequency == 0 {
        return 0;
    }
    let micros = (ticks as u128).saturating_mul(1_000_000) / (frequency as u128);
    micros.min(u64::MAX as u128) as u64
}

#[inline]
fn qpc_ticks_to_us(ticks: u64) -> u64 {
    #[cfg(windows)]
    let frequency = crate::protocol::qpc_freq_hz();
    #[cfg(not(windows))]
    let frequency = 1_000_000_000u64;
    qpc_ticks_to_us_with_frequency(ticks, frequency)
}

/// RAII measurement for one low-level hook callback. Drop always records the
/// elapsed callback time (including the final CallNextHookEx) on every return path.
struct LlHookLatencyGuard {
    start_tick: u64,
    start_us: u64,
    force_pass_through: bool,
}

impl LlHookLatencyGuard {
    #[inline]
    fn enter() -> Self {
        let start_tick = crate::capture_stream::query_performance_counter_tick();
        let start_us = qpc_ticks_to_us(start_tick);
        let force_pass_through = LL_HOOK_LATENCY_WATCHDOG.is_backoff_active(start_us);
        Self { start_tick, start_us, force_pass_through }
    }

    #[inline]
    fn force_pass_through(&self) -> bool {
        self.force_pass_through
    }
}

impl Drop for LlHookLatencyGuard {
    fn drop(&mut self) {
        let end_tick = crate::capture_stream::query_performance_counter_tick();
        let duration_us = qpc_ticks_to_us(end_tick.saturating_sub(self.start_tick));
        LL_HOOK_LATENCY_WATCHDOG.record_callback_us(
            duration_us,
            self.start_us.saturating_add(duration_us),
        );
    }
}

/// Shared fail-open branch for hook procs. The kill-switch is passed separately
/// (and evaluated before the watchdog guard is entered) so it always wins.
#[inline]
fn ll_hook_force_pass_through(kill_switch: bool, watchdog_backoff: bool) -> bool {
    kill_switch || watchdog_backoff
}

/// Round94: result of the ambient typing admission decision inside the keyboard hook.
#[cfg(windows)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AmbientTypingHookRoute {
    /// Not handled by ambient typing: continue the existing keyboard hook logic.
    Legacy,
    /// Blank-desktop ambient gate captured this physical key: swallow it.
    SwallowAmbient,
    /// Ambient gate was armed but refused (shortcut/IME/unsupported/...): immediately
    /// pass through with CallNextHookEx, zero swallow and a reset capture buffer.
    PassThroughAmbient,
}

// Round99: wall-clock reading accepted by the ambient hook adapter on this hook
// thread. Thread-local (const-initialized) keeps the hook hot path lock-free and
// allocation-free while preventing cross-thread/test leakage. It is only touched
// after `runtime_enabled == true`, so the default-disabled path is unchanged.
#[cfg(windows)]
thread_local! {
    static AMBIENT_HOOK_LAST_NOW_MS: std::cell::Cell<Option<u64>> =
        const { std::cell::Cell::new(None) };
}

/// Round99 clock-boundary guard for the hook adapter. `u64::MAX` is a sentinel
/// boundary (not a valid wall-clock reading): never pass it into the capture
/// state machine, since it would poison last_activity_ms and turn the next key
/// into a false idle expiry. A reading earlier than the previous accepted one
/// is a wall-clock rollback; fail open for that event instead of trusting the
/// stale session. After a rollback the new reading becomes the baseline so the
/// adapter recovers without remaining permanently pass-through.
#[cfg(windows)]
#[inline]
fn ambient_hook_clock_accept(now_ms: u64) -> bool {
    if now_ms == u64::MAX {
        return false;
    }
    AMBIENT_HOOK_LAST_NOW_MS.with(|last| {
        let previous = last.get();
        last.set(Some(now_ms));
        match previous {
            Some(prev) => now_ms >= prev,
            None => true,
        }
    })
}

#[cfg(all(test, windows))]
fn reset_ambient_hook_clock_for_test() {
    AMBIENT_HOOK_LAST_NOW_MS.with(|last| last.set(None));
}

/// Pure, allocation-free admission adapter for the WH_KEYBOARD_LL callback. This is
/// a direct atomic load when `runtime_enabled` is false: default-off has no state
/// mutation and leaves the legacy hook path untouched. It never locks, allocates,
/// calls COM/I/O, or blocks. Every non-armed/injected/unsafe path resets and passes
/// through; only an armed blank-desktop printable/Backspace/Enter capture can swallow.
#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
fn ambient_typing_hook_route(
    runtime: &crate::ambient_typing::AmbientTypingRuntime,
    runtime_enabled: bool,
    vk: u32,
    is_key_down: bool,
    injected: bool,
    ink_active: bool,
    modifiers: crate::ambient_typing::AmbientTypingModifiers,
    now_ms: u64,
) -> AmbientTypingHookRoute {
    use crate::ambient_typing::{AmbientTypingKeyEvent, AmbientTypingRoute};
    if !runtime_enabled {
        return AmbientTypingHookRoute::Legacy;
    }
    // Round99: reject u64::MAX and historically backwards wall-clock readings
    // before they reach the capture state machine. This runs for every ambient
    // key message so a rollback observed on key-up/injected input also clears the
    // stale buffered session; only armed physical key-down returns hard pass-through.
    let clock_accepted = ambient_hook_clock_accept(now_ms);
    if !clock_accepted {
        let _ = runtime.fail_open_reset();
    }
    if injected {
        // Synthetic input is never ambient physical typing; clear stale local state.
        let _ = runtime.fail_open_reset();
        return AmbientTypingHookRoute::Legacy;
    }
    if !is_key_down {
        // Key-up never captures, and paired SWALLOWED_KEYS handling stays legacy.
        return AmbientTypingHookRoute::Legacy;
    }
    if ink_active {
        // Spatial ink already owns the keyboard: fail open to that legacy path.
        let _ = runtime.fail_open_reset();
        return AmbientTypingHookRoute::Legacy;
    }
    if !runtime.ambient_typing_armed() {
        let _ = runtime.fail_open_reset();
        return AmbientTypingHookRoute::Legacy;
    }
    if !clock_accepted {
        // The clock boundary invalidated this admission: never swallow and never
        // let the legacy space/Esc/hit-region branches consume the same key.
        let _ = runtime.fail_open_reset();
        return AmbientTypingHookRoute::PassThroughAmbient;
    }
    let outcome = runtime.handle_key(
        AmbientTypingKeyEvent {
            vk,
            is_key_down: true,
            modifiers,
            injected: false,
            ime_composing: false,
        },
        now_ms,
    );
    if outcome.swallow() {
        // Round99 narrow a fast-toggle race: the admission decision is atomic but a
        // disable/focus/IME transition can land between handle_key and the hook
        // return. Re-check once before consuming the physical event; if ambient is
        // no longer armed, fail open with a reset instead of swallowing one key.
        if runtime.ambient_typing_armed() {
            AmbientTypingHookRoute::SwallowAmbient
        } else {
            let _ = runtime.fail_open_reset();
            AmbientTypingHookRoute::PassThroughAmbient
        }
    } else if outcome.route == AmbientTypingRoute::PassThrough {
        AmbientTypingHookRoute::PassThroughAmbient
    } else {
        AmbientTypingHookRoute::Legacy
    }
}

/// ADR-2b fail-open gate for L1 hit-region swallowing: a physical event may be
/// consumed only while the WebView2 host is live and the point is inside a
/// currently reported hit region. Residual regions cannot eat physical input
/// after the host goes away.
fn l1_hit_swallow_allowed(x: i32, y: i32) -> bool {
    decide_l1_hit_swallow(
        crate::webview2_layer::is_live(),
        crate::webview2_layer::hit_test(x, y),
        ll_hook_swallow_disabled(),
    )
}

/// Pure ADR-2b decision: live host AND valid hit AND kill-switch off.
fn decide_l1_hit_swallow(live: bool, hit: bool, kill_switch: bool) -> bool {
    live && hit && !kill_switch
}

/// Submit-key policy (issue #96): Enter submits by default; `ctrl_enter` makes
/// plain Enter a newline inside the block and Ctrl+Enter the submit chord.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InkSubmitKey {
    Enter,
    CtrlEnter,
}

impl InkSubmitKey {
    const fn wire(self) -> &'static str {
        match self {
            InkSubmitKey::Enter => "enter",
            InkSubmitKey::CtrlEnter => "ctrl_enter",
        }
    }
}

static INK_SUBMIT: OnceLock<InkSubmitKey> = OnceLock::new();

fn resolve_ink_submit(raw: &str) -> InkSubmitKey {
    match normalize_ink_config(raw).as_str() {
        "ctrlenter" | "controlenter" | "ctrlreturn" | "controlreturn" => {
            InkSubmitKey::CtrlEnter
        }
        _ => InkSubmitKey::Enter,
    }
}

fn ink_submit_key() -> InkSubmitKey {
    *INK_SUBMIT.get_or_init(|| {
        resolve_ink_submit(&std::env::var("NEWTYPE_INK_SUBMIT").unwrap_or_default())
    })
}

/// Public wire helper for `ink_activate` (issue #96): `enter` (default) or
/// `ctrl_enter`.
pub fn ink_submit_key_wire() -> &'static str {
    ink_submit_key().wire()
}

/// While ink is already active the keyboard is already captured, so the
/// multi-anchor gesture is policy-independent (issue #96): a bare Space after
/// the pointer moved >48 px opens another anchor; Alt must be held only for
/// `alt_space`; `off` disables keyboard triggering entirely.
fn ink_trigger_allows(mode: InkTriggerMode, alt_down: bool) -> bool {
    match mode {
        InkTriggerMode::Off => false,
        InkTriggerMode::SpaceOnNonEditable | InkTriggerMode::DoubleSpace => true,
        InkTriggerMode::AltSpace => alt_down,
    }
}

/// Double-space chord window (issue #96): the second Space press must land
/// within this many ms of the first (400 ms sits in the requested 350–400 ms
/// band). Measured with `now_ms()`, the same clock as the rest of the hook.
pub const DOUBLE_SPACE_WINDOW_MS: u64 = 400;

/// Pure chord test: `previous_ms == 0` means no armed first press, and a
/// timestamp in the future (clock skew) never completes a chord.
fn double_space_chord(previous_ms: u64, now_ms: u64) -> bool {
    previous_ms != 0
        && now_ms >= previous_ms
        && now_ms - previous_ms <= DOUBLE_SPACE_WINDOW_MS
}

/// What a physical Space DOWN does while ink is not active (issue #96).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InkSpacePress {
    /// Swallow the Space and open ink at the cursor.
    Activate,
    /// First half of a `double_space` chord: the press passes through to the
    /// host (no hijack) but its timestamp is remembered.
    Arm,
    /// Plain pass-through; never arm the double-space latch.
    PassThrough,
}

/// Pure policy + timing decision for a Space press while no ink is active.
/// The foreground-editable guard is checked first and is absolute: inside an
/// editor every Space is a pass-through and no double-space chord can arm.
fn ink_space_trigger_decision(
    mode: InkTriggerMode,
    alt_down: bool,
    editable: bool,
    previous_ms: u64,
    now_ms: u64,
) -> InkSpacePress {
    if editable {
        return InkSpacePress::PassThrough;
    }
    match mode {
        InkTriggerMode::Off => InkSpacePress::PassThrough,
        InkTriggerMode::SpaceOnNonEditable => InkSpacePress::Activate,
        InkTriggerMode::AltSpace => {
            if alt_down {
                InkSpacePress::Activate
            } else {
                InkSpacePress::PassThrough
            }
        }
        InkTriggerMode::DoubleSpace => {
            if double_space_chord(previous_ms, now_ms) {
                InkSpacePress::Activate
            } else {
                InkSpacePress::Arm
            }
        }
    }
}

/// Timestamp latch for the `double_space` chord (issue #96). One process
/// static is owned by the hook thread; tests construct local instances to stay
/// deterministic. All updates are lock-free.
struct DoubleSpaceLatch {
    first_ms: AtomicU64,
}

impl DoubleSpaceLatch {
    const fn new() -> Self {
        Self {
            first_ms: AtomicU64::new(0),
        }
    }

    /// Feed one Space-down timestamp through the pure decision and update the
    /// latch: arm on the first press, consume the chord on activation, and
    /// drop any stale first press when the foreground is editable.
    fn observe(
        &self,
        mode: InkTriggerMode,
        alt_down: bool,
        editable: bool,
        now_ms: u64,
    ) -> InkSpacePress {
        let previous = self.first_ms.load(Ordering::Acquire);
        let decision = ink_space_trigger_decision(mode, alt_down, editable, previous, now_ms);
        match decision {
            InkSpacePress::Activate => self.first_ms.store(0, Ordering::Release),
            InkSpacePress::Arm => self.first_ms.store(now_ms, Ordering::Release),
            InkSpacePress::PassThrough => {
                if editable {
                    self.first_ms.store(0, Ordering::Release);
                }
            }
        }
        decision
    }

    fn reset(&self) {
        self.first_ms.store(0, Ordering::Release);
    }
}

static DOUBLE_SPACE_LATCH: DoubleSpaceLatch = DoubleSpaceLatch::new();

/// Outcome for a physical `WM_MOUSEMOVE` while an L1 pointer claim may be live.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum L1MouseMove {
    /// L1 owns the pointer (capture and/or a live drag claim) and the physical
    /// left button is still down: renew the TTL, forward the move and swallow.
    Capture,
    /// A claim survived but the physical button is already up — the UP was
    /// lost. Clear capture/drag/swallow and fall through to the normal path.
    SelfHeal,
    /// No L1 claim: ordinary hover forwarding plus physical preemption.
    Normal,
}

/// Pure move classifier for the low-level mouse hook (issue #91/#96).
///
/// The old `(capture_l1 && left_button_down()) || drag_active()` predicate let
/// the 5 s drag TTL keep renewing itself after a lost `WM_LBUTTONUP`: the
/// physical button was up, but `drag_active()` was still true, so the
/// self-heal branch was unreachable and every move was swallowed forever.
/// Capture now requires a still-held physical button; any claim observed with
/// the button up self-heals instead of renewing. A live drag claim alone also
/// captures while the button is down (same contract as the old code), and
/// `capture_l1` intentionally outlives the drag TTL for a long idle hold.
fn classify_l1_mouse_move(
    capture_l1: bool,
    drag_active: bool,
    left_button_down: bool,
) -> L1MouseMove {
    if !capture_l1 && !drag_active {
        L1MouseMove::Normal
    } else if left_button_down {
        L1MouseMove::Capture
    } else {
        L1MouseMove::SelfHeal
    }
}

/// Hook-thread hover state for L1 hit-region move forwarding (issue #83).
static L1_HOVER_INSIDE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// Drag capture state (issue #91 gap 2): after an LBUTTONDOWN inside an L1 hit
/// region, every move is forwarded AND swallowed until the up — slider/node
/// drags must not leak into the document underneath even when the cursor races
/// outside the control. The TTL'd claim + pointer capture live in `claims`.

type PhysicalInputCancelCallback = Arc<dyn Fn() + Send + Sync>;
static PHYSICAL_INPUT_CANCEL_CALLBACK: Mutex<Option<PhysicalInputCancelCallback>> =
    Mutex::new(None);

/// Registers a daemon-local synchronous cancellation hook. This is intentionally separate
/// from the NDJSON event queue: visible ephemeral ink must disappear immediately, not after
/// the runtime's next observe poll.
pub fn set_physical_input_cancel_callback(callback: PhysicalInputCancelCallback) {
    if let Ok(mut slot) = PHYSICAL_INPUT_CANCEL_CALLBACK.lock() {
        *slot = Some(callback);
    }
}

/// #374 P-3: physical-input hook for the DComp awakening wave. Unlike the Esc-only
/// ink cancel callback above, any real input family (mouse/key/esc/target_invalid)
/// is an `input.nack` and must dissolve the wave on the next composed frame. The
/// callee is non-blocking and should cheaply self-gate on `awakening_wave_active()`.
type PhysicalInputNackCallback = Arc<dyn Fn() + Send + Sync>;
static PHYSICAL_INPUT_NACK_CALLBACK: Mutex<Option<PhysicalInputNackCallback>> = Mutex::new(None);

pub fn set_physical_input_nack_callback(callback: PhysicalInputNackCallback) {
    if let Ok(mut slot) = PHYSICAL_INPUT_NACK_CALLBACK.lock() {
        *slot = Some(callback);
    }
}

/// Monotonic count of physical input events observed by the hooks (own injections
/// filtered). Humanized injection loops sample this before starting and abort
/// mid-flight the moment it advances — physical input instantly wins (issue: user
/// interference must interrupt in-flight bezier moves).
#[cfg(windows)]
pub fn physical_input_seq() -> u64 {
    INPUT_EVENT_SEQ.load(Ordering::Relaxed)
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Last physical input timestamp (ms since epoch), 0 when none was observed.
pub fn last_physical_input_ms() -> u64 {
    LAST_PHYSICAL_INPUT_MS.load(Ordering::Relaxed)
}

/// Issue #114 Phase 2: controlled Tier 3 foreground fallback quiet-window policy.
pub const INPUT_GAP_DEFAULT_QUIET_MS: u64 = 800;
pub const INPUT_GAP_DEFAULT_MAX_WAIT_MS: u64 = 3000;
pub const INPUT_GAP_MAX_WAIT_MS: u64 = 10_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputGapOutcome {
    Ready,
    UserActive,
    Timeout,
}

impl InputGapOutcome {
    pub fn wire(self) -> &'static str {
        match self {
            Self::Ready => "READY",
            Self::UserActive => "USER_ACTIVE",
            Self::Timeout => "TIMEOUT",
        }
    }
}

/// Pure quiet-window decision used before a controlled foreground fallback.
///
/// READY: the physical-input sequence did not advance and the last physical
/// input is at least quiet_for_ms old (or none has ever been observed).
/// USER_ACTIVE: new physical input arrived during the wait, or the user typed /
/// moved recently and the wait budget is not exhausted.
/// TIMEOUT: the wait budget (max_wait_ms) was exhausted without reaching a quiet gap.
pub fn decide_input_gap(
    sequence_at_start: u64,
    sequence_now: u64,
    last_input_ms: u64,
    now_ms: u64,
    quiet_for_ms: u64,
    max_wait_ms: u64,
    waited_ms: u64,
) -> InputGapOutcome {
    if sequence_now != sequence_at_start {
        return InputGapOutcome::UserActive;
    }
    let quiet_for = if last_input_ms == 0 {
        u64::MAX
    } else {
        now_ms.saturating_sub(last_input_ms)
    };
    if quiet_for >= quiet_for_ms {
        return InputGapOutcome::Ready;
    }
    if waited_ms >= max_wait_ms {
        return InputGapOutcome::Timeout;
    }
    InputGapOutcome::UserActive
}

#[cfg(windows)]
fn note_physical_input(kind: &str, reason: &str) {
    let now = now_ms();
    // The sequence is the act-preemption witness and must advance for every physical input,
    // even when the user-visible event queue is coalesced below.
    let seq = INPUT_EVENT_SEQ.fetch_add(1, Ordering::Relaxed) + 1;
    if matches!(kind, "mouse" | "key" | "esc") {
        LAST_PHYSICAL_INPUT_MS.store(now, Ordering::Relaxed);
    }
    // #374 P-3: any physical input.nack dissolves an active DComp awakening wave.
    // try_lock keeps the global hook path non-blocking; the callback itself only
    // wakes the overlay thread when a wave is active.
    let nack_callback = PHYSICAL_INPUT_NACK_CALLBACK
        .try_lock()
        .ok()
        .and_then(|slot| slot.clone());
    if let Some(callback) = nack_callback {
        callback();
    }
    // Low-level hook callbacks must never block on a contended mutex: a stalled hook
    // freezes input system-wide. try_lock keeps the hook path non-blocking; in the
    // (extremely rare) contended case the callback fires on the next event instead.
    // Visual-stream cancellation is Esc-only (issue #70): mouse motion/wheel/buttons still
    // advance the act-preemption sequence above, but invoking the ephemeral-ink cancel
    // callback on mere cursor movement kills passive streaming diagrams mid-draw.
    if kind == "esc" {
        let callback = PHYSICAL_INPUT_CANCEL_CALLBACK
            .try_lock()
            .ok()
            .and_then(|slot| slot.clone());
        if let Some(callback) = callback {
            callback();
        }
    }

    let throttle_ms = if kind == "mouse" { 250 } else { 100 };
    let last_slot = if kind == "mouse" {
        &LAST_MOUSE_NACK_MS
    } else {
        &LAST_KEY_NACK_MS
    };
    let last = last_slot.load(Ordering::Relaxed);
    if now.saturating_sub(last) < throttle_ms {
        return;
    }
    last_slot.store(now, Ordering::Relaxed);
    let event = InputNackEvent {
        seq,
        ts_ms: now,
        kind: kind.to_string(),
        reason: reason.to_string(),
    };
    if let Some(tx) = event_sender_nonblocking() {
        if tx.send(event).is_ok() {
            // Event-driven observe (issue #98/#112): wake METHOD_OBSERVE instead of
            // letting it poll. The wakeup is lock-free on the hook side.
            crate::ipc::notify_observe_event();
        }
    }
}

#[cfg(windows)]
pub fn note_target_invalid(reason: &str) {
    note_physical_input("target_invalid", reason);
}

/// Debug-build-only verification channel (zero-intrusion testing red line): feeds a
/// synthetic input event into the exact preemption path the low-level hook uses,
/// without moving the physical cursor or touching real input. Tests exercise the same
/// cancel/nack/sequence logic while the user's mouse and focus stay untouched.
#[cfg(all(windows, debug_assertions))]
pub fn debug_simulate_physical_input(kind: &str) -> Result<(), String> {
    let (kind, reason) = match kind {
        "mousemove" => ("mouse", "physical_mouse_move"),
        "button" | "wheel" => ("mouse", "physical_mouse_button_or_wheel"),
        "esc" => ("esc", "physical_escape_key"),
        "key" => ("key", "physical_keyboard_input"),
        other => return Err(format!("unknown simulated input kind: {other}")),
    };
    note_physical_input(kind, reason);
    Ok(())
}

#[cfg(all(windows, not(debug_assertions)))]
pub fn debug_simulate_physical_input(_kind: &str) -> Result<(), String> {
    Err("debugSimulateInput is unavailable in release builds".to_string())
}

#[cfg(not(windows))]
pub fn debug_simulate_physical_input(_kind: &str) -> Result<(), String> {
    Err("debugSimulateInput requires Windows".to_string())
}

#[cfg(windows)]
fn event_sender_nonblocking() -> Option<mpsc::Sender<InputNackEvent>> {
    EVENT_TX.try_lock().ok().and_then(|slot| slot.clone())
}

pub struct InputPreemptionMonitor {
    events: Mutex<Receiver<InputNackEvent>>,
}

impl InputPreemptionMonitor {
    #[cfg(windows)]
    pub fn start() -> Result<Self, String> {
        let (tx, rx) = mpsc::channel();
        {
            let mut slot = EVENT_TX
                .lock()
                .map_err(|_| "input preemption sender slot poisoned".to_string())?;
            *slot = Some(tx);
        }
        // Warm the one-time hook-path caches and the background UIA focus watcher
        // BEFORE any hook can fire (issue #98/#125): the env trigger lookup and the
        // first UIA probe must never happen inside the global low-level hook.
        let _ = ink_trigger_mode();
        // ADR-2b: resolve the emergency LL-hook kill-switch once at start so no
        // hook callback ever touches the environment.
        let _ = ll_hook_swallow_disabled();
        // Round66: reset the latency watchdog and warm the QPC frequency/clock
        // OnceLock before any hook callback can reach the zero-allocation guard.
        LL_HOOK_LATENCY_WATCHDOG.reset();
        let _ = crate::protocol::qpc_freq_hz();
        let _ = crate::capture_stream::query_performance_counter_tick();
        crate::spatial_ink::start_focus_watcher();
        // Hooks are process-global; spawn_hook_thread keeps exactly one live thread
        // and respawns if a previous one already exited.
        spawn_hook_thread()?;
        Ok(Self {
            events: Mutex::new(rx),
        })
    }

    /// Stops event delivery for this monitor instance, unhooks the low-level hooks
    /// and WAITS for the hook thread to exit (issue #125) so an in-process restart
    /// can install hooks again without racing the dying thread.
    pub fn shutdown(&self) {
        #[cfg(windows)]
        {
            if let Ok(mut slot) = EVENT_TX.lock() {
                *slot = None;
            }
            let taken = HOOK_THREAD
                .lock()
                .ok()
                .and_then(|mut slot| slot.take());
            if let Some(thread) = taken {
                // The thread publishes its queue id only after force-creating its
                // message queue; wait for that (or exit) before posting WM_QUIT so the
                // quit message cannot be lost on a non-existent queue.
                let deadline =
                    std::time::Instant::now() + std::time::Duration::from_secs(2);
                while ACTIVE_HOOK_GENERATION.load(Ordering::SeqCst) != thread.generation
                    && !thread.join.is_finished()
                    && std::time::Instant::now() < deadline
                {
                    std::thread::sleep(std::time::Duration::from_millis(1));
                }
                let ready =
                    ACTIVE_HOOK_GENERATION.load(Ordering::SeqCst) == thread.generation;
                if ready {
                    // Without WM_QUIT the thread parks in GetMessageW forever and
                    // UnhookWindowsHookEx never runs (issue #65).
                    let tid = HOOK_THREAD_ID.load(Ordering::SeqCst);
                    if tid != 0 {
                        unsafe {
                            use windows::Win32::UI::WindowsAndMessaging::{
                                PostThreadMessageW, WM_QUIT,
                            };
                            use windows::Win32::Foundation::{LPARAM, WPARAM};
                            let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
                        }
                    }
                }
                if ready || thread.join.is_finished() {
                    // Wait for UnhookWindowsHookEx + handle cleanup to finish.
                    let _ = thread.join.join();
                } else {
                    // Never became ready within the bound: detach instead of hanging
                    // the daemon shutdown path.
                    tracing::warn!(
                        "input hook thread did not become ready before shutdown; detaching"
                    );
                }
            }
        }
    }

    /// True while the low-level hook thread has its hooks installed (diagnostics).
    pub fn hooks_installed(&self) -> bool {
        #[cfg(windows)]
        {
            MOUSE_HOOK_HANDLE.load(Ordering::SeqCst) != 0
                && KEYBOARD_HOOK_HANDLE.load(Ordering::SeqCst) != 0
        }
        #[cfg(not(windows))]
        {
            false
        }
    }

    #[cfg(not(windows))]
    pub fn start() -> Result<Self, String> {
        let (_tx, rx) = mpsc::channel();
        Ok(Self {
            events: Mutex::new(rx),
        })
    }

    pub fn sequence(&self) -> u64 {
        INPUT_EVENT_SEQ.load(Ordering::Relaxed)
    }

    /// Wait up to max_wait_ms for a quiet_for_ms physical-input gap. Returns
    /// immediately on new physical input (USER_ACTIVE) or once quiet (READY).
    pub fn wait_for_input_gap(&self, quiet_for_ms: u64, max_wait_ms: u64) -> InputGapOutcome {
        let max_wait_ms = max_wait_ms.min(INPUT_GAP_MAX_WAIT_MS);
        let baseline = self.sequence();
        let started = std::time::Instant::now();
        loop {
            let waited_ms = started.elapsed().as_millis() as u64;
            let outcome = decide_input_gap(
                baseline,
                self.sequence(),
                last_physical_input_ms(),
                now_ms(),
                quiet_for_ms,
                max_wait_ms,
                waited_ms,
            );
            if outcome != InputGapOutcome::UserActive || waited_ms >= max_wait_ms {
                return outcome;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    pub fn drain(&self) -> Vec<InputNackEvent> {
        let Ok(rx) = self.events.lock() else {
            return Vec::new();
        };
        let mut out = Vec::new();
        while let Ok(event) = rx.try_recv() {
            out.push(event);
        }
        out
    }
}

/// Live hook thread handle + its generation (issue #125): shutdown takes the
/// handle and joins it, so a restart never races an old thread that has not yet
/// unhooked/cleared HOOK_THREAD_ID.
#[cfg(windows)]
struct HookThread {
    generation: u64,
    join: std::thread::JoinHandle<()>,
}

#[cfg(windows)]
static HOOK_THREAD: Mutex<Option<HookThread>> = Mutex::new(None);
#[cfg(windows)]
static HOOK_GENERATION: AtomicU64 = AtomicU64::new(0);
#[cfg(windows)]
static ACTIVE_HOOK_GENERATION: AtomicU64 = AtomicU64::new(0);

#[cfg(windows)]
fn spawn_hook_thread() -> Result<(), String> {
    let mut slot = HOOK_THREAD
        .lock()
        .map_err(|_| "input hook thread slot poisoned".to_string())?;
    if let Some(existing) = slot.as_ref() {
        if !existing.join.is_finished() {
            return Ok(());
        }
    }
    let generation = HOOK_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let join = std::thread::Builder::new()
        .name("newtype-input-hooks".into())
        .spawn(move || unsafe { hook_thread_main(generation) })
        .map_err(|err| format!("failed to spawn input hook thread: {err}"))?;
    *slot = Some(HookThread { generation, join });
    Ok(())
}

#[cfg(windows)]
unsafe fn hook_thread_main(generation: u64) {
    use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_CONTROL, VK_ESCAPE, VK_LBUTTON, VK_LWIN, VK_MENU, VK_RWIN,
        VK_SHIFT, VK_SPACE,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, GetMessageW, PeekMessageW, SetWindowsHookExW,
        TranslateMessage, KBDLLHOOKSTRUCT, LLKHF_INJECTED, LLMHF_INJECTED, MSG, MSLLHOOKSTRUCT,
        PM_NOREMOVE, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDOWN,
        WM_LBUTTONUP, WM_MBUTTONDOWN, WM_MOUSEMOVE, WM_MOUSEWHEEL, WM_MOUSEHWHEEL, WM_RBUTTONDOWN, WM_SYSKEYDOWN,
        WM_SYSKEYUP,
    };

    const VK_SPACE_CODE: u32 = VK_SPACE.0 as u32;
    const VK_ESCAPE_CODE: u32 = VK_ESCAPE.0 as u32;
    const VK_MENU_CODE: i32 = VK_MENU.0 as i32;

    fn async_key_down(vk: i32) -> bool {
        unsafe { (GetAsyncKeyState(vk) as u16 & 0x8000) != 0 }
    }

    fn left_button_down() -> bool {
        async_key_down(VK_LBUTTON.0 as i32)
    }

    unsafe extern "system" fn mouse_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        // ADR-2b kill-switch: force every physical event through untouched.
        if code >= 0 && ll_hook_force_pass_through(ll_hook_swallow_disabled(), false) {
            return CallNextHookEx(None, code, wparam, lparam);
        }
        if code >= 0 {
            // Latency watchdog: once armed, never swallow until the short window expires.
            let latency_guard = LlHookLatencyGuard::enter();
            if ll_hook_force_pass_through(false, latency_guard.force_pass_through()) {
                return CallNextHookEx(None, code, wparam, lparam);
            }
            let hook = &*(lparam.0 as *const MSLLHOOKSTRUCT);
            let message = wparam.0 as u32;
            // Precise self-injection filtering: events carrying the daemon's own
            // dwExtraInfo tag are always synthetic-ours regardless of flag quirks.
            let is_self_injected = hook.dwExtraInfo == NEWTYPE_INJECTED_TAG;
            // Driver-injected events arrive flag-clean like real hardware; the
            // per-DEVICE booking tells our own injections apart (issue #111/#125).
            // Mouse strokes only consume the mouse gate and expire within microseconds.
            let driver_ours = !is_self_injected
                && hook.flags & LLMHF_INJECTED == 0
                && DRIVER_MOUSE_GATE.consume();
            if !is_self_injected && !driver_ours && hook.flags & LLMHF_INJECTED == 0 {
                match message {
                    WM_MOUSEMOVE => {
                        // Drag capture FIRST (issue #111): forward the move exactly
                        // once and swallow it, skipping note_physical_input and the
                        // hover forward — otherwise the page received a duplicate
                        // WM_MOUSEMOVE and the act preemption path saw phantom input.
                        let capture_l1 =
                            crate::claims::pointer_captured().is_l1_webview();
                        let drag_active = crate::claims::drag_active();
                        match classify_l1_mouse_move(
                            capture_l1,
                            drag_active,
                            left_button_down(),
                        ) {
                            L1MouseMove::Capture => {
                                // ADR-2b fail-open: a claim may consume physical
                                // moves only while the WebView2 host is live. If the
                                // host went away, fall through to the normal
                                // pass-through path instead of swallowing. (Pointer
                                // capture/drag deliberately span beyond the origin
                                // hit region — issue #91 semantics preserved.)
                                if crate::webview2_layer::is_live() {
                                    // Sliding renewal (issue #125): a long drag never
                                    // hits the TTL while it is moving. Capture requires
                                    // the physical button to still be down.
                                    crate::claims::renew_drag();
                                    crate::webview2_layer::queue_mouse_forward(
                                        512, hook.pt.x, hook.pt.y,
                                    );
                                    return LRESULT(1);
                                }
                            }
                            L1MouseMove::SelfHeal => {
                                // L1 still owns a claim but the physical button is
                                // already up: WM_LBUTTONUP was lost. Clear it
                                // immediately — do not renew — and handle this move
                                // through the normal physical path below.
                                crate::claims::clear_pointer_capture();
                                crate::claims::clear_drag();
                                crate::claims::clear_swallow();
                            }
                            L1MouseMove::Normal => {}
                        }
                        note_physical_input("mouse", "physical_mouse_move");
                        // L1 hover forwarding (issue #83 upgrade A): cursor moves over a
                        // hosted component are relayed into the WebView so crosshair/glow
                        // tracking works — the event itself is NEVER swallowed (the
                        // underlying app still sees the move; zero behavioral change).
                        // A leave is synthesized once on region exit so the page can
                        // clear hover state; tracking stays lock-free on the hook path.
                        let inside = crate::webview2_layer::hit_test(hook.pt.x, hook.pt.y);
                        let was_inside = L1_HOVER_INSIDE.swap(inside, Ordering::Relaxed);
                        if inside || was_inside {
                            crate::webview2_layer::queue_mouse_forward(512, hook.pt.x, hook.pt.y);
                        }
                    }
                    WM_MOUSEWHEEL => {
                        // Wheel over an L1 component scrolls the component (issue #84):
                        // forward + swallow, same contract as clicks — zero focus
                        // change and the app beneath does not double-scroll. Outside
                        // regions it is genuine physical input and preempts as before.
                        let delta = (hook.mouseData >> 16) as i16 as i32;
                        if l1_hit_swallow_allowed(hook.pt.x, hook.pt.y) {
                            crate::webview2_layer::queue_mouse_forward_wheel(
                                522, delta, hook.pt.x, hook.pt.y,
                            );
                            return LRESULT(1);
                        }
                        note_physical_input("mouse", "physical_mouse_button_or_wheel");
                        // Generic non-ScrollPattern host fallback (issue #342 A2):
                        // accumulate only when an anchored overlay is visible on the
                        // window under the pointer; no-op after one atomic load otherwise.
                        if crate::mousewheel_anchor::record_mouse_wheel_event(
                            hook.pt.x,
                            hook.pt.y,
                            crate::mousewheel_anchor::WheelAxis::Vertical,
                            delta,
                        ) {
                            crate::overlay::request_repaint();
                        }
                    }
                    WM_MOUSEHWHEEL => {
                        // The physical horizontal wheel is never swallowed by an L1
                        // component; feed the same Model-Bound only anchor path.
                        let delta = (hook.mouseData >> 16) as i16 as i32;
                        note_physical_input("mouse", "physical_mouse_button_or_wheel");
                        if crate::mousewheel_anchor::record_mouse_wheel_event(
                            hook.pt.x,
                            hook.pt.y,
                            crate::mousewheel_anchor::WheelAxis::Horizontal,
                            delta,
                        ) {
                            crate::overlay::request_repaint();
                        }
                    }
                    WM_LBUTTONDOWN => {
                        // L1 hit-region routing (issue #81 upgrade A): physical clicks
                        // inside an interactive L1 component are swallowed and replayed
                        // into the WebView through SendMouseInput — zero focus change,
                        // zero cursor motion, and the underlying app never sees them.
                        // The swallow target records that this DOWN belongs to L1 so
                        // only its paired UP is replayed as 514 (issue #111).
                        if l1_hit_swallow_allowed(hook.pt.x, hook.pt.y) {
                            crate::webview2_layer::queue_mouse_forward(513, hook.pt.x, hook.pt.y);
                            crate::claims::note_swallow_target(SwallowTarget::L1WebView);
                            crate::claims::note_pointer_capture(SwallowTarget::L1WebView);
                            crate::claims::note_drag();
                            crate::overlay::request_repaint();
                            return LRESULT(1);
                        }
                        // Interactive-card routing (issue #72): when a click lands on a
                        // quiz option the overlay consumes the down/up pair — otherwise
                        // the same click would punch through to the PDF/browser beneath
                        // and trigger link jumps or text-selection damage. Focus is still
                        // never stolen: the window is WS_EX_NOACTIVATE, so swallowing the
                        // input cannot activate anything. Fully non-blocking try_lock
                        // handling — a contended registry must never stall the global hook.
                        if crate::overlay::quiz_try_handle_click(hook.pt.x, hook.pt.y) {
                            crate::overlay::request_repaint();
                            crate::claims::note_swallow_target(SwallowTarget::L0Quiz);
                            crate::claims::note_pointer_capture(SwallowTarget::L0Quiz);
                            return LRESULT(1);
                        }
                        // Genuine physical left down: drop any stale capture left by a
                        // lost UP so this click's UP cannot be mispaired with it.
                        crate::claims::clear_pointer_capture();
                        crate::claims::clear_drag();
                        crate::claims::clear_swallow();
                        note_physical_input("mouse", "physical_mouse_button_or_wheel");
                    }
                    WM_LBUTTONUP => {
                        // Pair the swallowed DOWN exactly once (issue #125): the
                        // pointer capture survives idle holds beyond the TTL, and the
                        // TTL'd swallow target covers the normal case. Only an
                        // L1 WebView click replays 514; an L0 quiz click stays local
                        // (issue #111 — forwarding 514 injected an orphan button-up).
                        let drag_was_active = crate::claims::drag_active();
                        let captured = crate::claims::take_pointer_capture();
                        let claimed = crate::claims::take_swallow_target();
                        crate::claims::clear_drag();
                        let target = if captured != SwallowTarget::None {
                            captured
                        } else if claimed != SwallowTarget::None {
                            claimed
                        } else if drag_was_active {
                            SwallowTarget::L1WebView
                        } else {
                            SwallowTarget::None
                        };
                        match target {
                            // ADR-2b fail-open: the paired UP is swallowed only
                            // while the host is still live; a dead host must not hold
                            // the physical button state hostage.
                            SwallowTarget::L1WebView if crate::webview2_layer::is_live() => {
                                crate::webview2_layer::queue_mouse_forward(
                                    514, hook.pt.x, hook.pt.y,
                                );
                                return LRESULT(1);
                            }
                            SwallowTarget::L0Quiz => return LRESULT(1),
                            SwallowTarget::None | SwallowTarget::L1WebView => {}
                        }
                        note_physical_input("mouse", "physical_mouse_button_or_wheel");
                    }
                    WM_RBUTTONDOWN | WM_MBUTTONDOWN => {
                        note_physical_input("mouse", "physical_mouse_button_or_wheel");
                    }
                    _ => {}
                }
            }
        }
        CallNextHookEx(None, code, wparam, lparam)
    }

    unsafe extern "system" fn keyboard_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        // Round94: one atomic enabled load per callback; default-off leaves the legacy
        // keyboard hook byte-for-byte behavior intact even when an ambient session exists.
        let ambient_runtime = crate::ambient_typing::runtime();
        let ambient_enabled = ambient_runtime.ambient_typing_enabled();
        // ADR-2b kill-switch: force every physical event through untouched.
        if code >= 0 && ll_hook_force_pass_through(ll_hook_swallow_disabled(), false) {
            if ambient_enabled {
                let _ = ambient_runtime.fail_open_reset();
            }
            return CallNextHookEx(None, code, wparam, lparam);
        }
        if code >= 0 {
            // Latency watchdog: once armed, never swallow until the short window expires.
            let latency_guard = LlHookLatencyGuard::enter();
            if ll_hook_force_pass_through(false, latency_guard.force_pass_through()) {
                if ambient_enabled {
                    let _ = ambient_runtime.fail_open_reset();
                }
                return CallNextHookEx(None, code, wparam, lparam);
            }
            let hook = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
            let message = wparam.0 as u32;
            let vk = hook.vkCode;
            // Same precise self-injection filter as the mouse hook: synthetic keys
            // carrying the daemon tag must never be misread as physical preemption.
            let is_self_injected = hook.dwExtraInfo == NEWTYPE_INJECTED_TAG;
            let is_key_message = matches!(
                message,
                WM_KEYDOWN | WM_KEYUP | WM_SYSKEYDOWN | WM_SYSKEYUP
            );
            // Keyboard strokes only consume the keyboard gate, and only for key
            // events (issue #111/#125): a mouse stroke can never swallow a key and
            // an expired booking can never swallow real input.
            let driver_ours = !is_self_injected
                && !hook.flags.contains(LLKHF_INJECTED)
                && is_key_message
                && DRIVER_KEY_GATE.consume();
            // Round94: explicit default-off ambient typing gate in the low-level hook.
            // Only a physical key-down on an armed non-IME blank-desktop focus can
            // reach the gate; every fail-open outcome returns CallNextHookEx below.
            if ambient_enabled && is_key_message {
                let ambient_is_key_down = matches!(message, WM_KEYDOWN | WM_SYSKEYDOWN);
                let ambient_injected = is_self_injected
                    || driver_ours
                    || hook.flags.contains(LLKHF_INJECTED);
                let ambient_ink_active = crate::spatial_ink::ink_active();
                let ambient_modifiers = if ambient_is_key_down
                    && !ambient_injected
                    && !ambient_ink_active
                    && ambient_runtime.ambient_typing_armed()
                {
                    crate::ambient_typing::AmbientTypingModifiers {
                        ctrl: async_key_down(VK_CONTROL.0 as i32),
                        alt: async_key_down(VK_MENU_CODE),
                        win: async_key_down(VK_LWIN.0 as i32)
                            || async_key_down(VK_RWIN.0 as i32),
                        shift: async_key_down(VK_SHIFT.0 as i32),
                    }
                } else {
                    crate::ambient_typing::AmbientTypingModifiers::default()
                };
                match ambient_typing_hook_route(
                    ambient_runtime,
                    ambient_enabled,
                    vk,
                    ambient_is_key_down,
                    ambient_injected,
                    ambient_ink_active,
                    ambient_modifiers,
                    now_ms(),
                ) {
                    AmbientTypingHookRoute::SwallowAmbient => {
                        SWALLOWED_KEYS.mark(vk);
                        return LRESULT(1);
                    }
                    AmbientTypingHookRoute::PassThroughAmbient => {
                        // Armed blank-desktop gate refused this key: zero swallow,
                        // bypass legacy space/Esc hijacks, immediately go next hook.
                        if vk == VK_ESCAPE_CODE {
                            note_physical_input("esc", "physical_escape_key");
                        } else {
                            note_physical_input("key", "physical_keyboard_input");
                        }
                        return CallNextHookEx(None, code, wparam, lparam);
                    }
                    AmbientTypingHookRoute::Legacy => {}
                }
            }
            if !is_self_injected && !driver_ours && !hook.flags.contains(LLKHF_INJECTED) {
                match message {
                    WM_KEYDOWN | WM_SYSKEYDOWN => {
                        // Spatial ink typing (issue #96): when ink is active every
                        // keystroke routes into the page editor — swallowed so the host
                        // underneath never sees them. Enter/Esc are handled inside the
                        // page (submit / undo); the daemon forwards faithfully, including
                        // UP events via the pairing bitmap below (issue #98).
                        if crate::spatial_ink::ink_active() {
                            if crate::tsf_focus_proxy::is_active() {
                                // Real Win32 EDIT focus-proxy owns Microsoft Pinyin
                                // input via the OS keyboard pipeline: pass this key
                                // through instead of swallowing/queueing it for TSF
                                // TestKeyDown. The hidden EDIT becomes foreground only
                                // for the composing session and is restored on commit,
                                // Esc, or focus loss.
                                if vk == VK_ESCAPE_CODE {
                                    crate::tsf_focus_proxy::note_escape_passed();
                                }
                                crate::tsf_focus_proxy::note_key_passthrough(vk, true);
                                crate::overlay::request_repaint();
                                let _ = std::thread::spawn(|| {
                                    std::thread::sleep(std::time::Duration::from_millis(35));
                                    crate::overlay::request_repaint();
                                });
                                return CallNextHookEx(None, code, wparam, lparam);
                            }
                            // The keyboard already belongs to the editor: any key
                            // invalidates a half-armed double-space attempt.
                            DOUBLE_SPACE_LATCH.reset();
                            if vk == VK_SPACE_CODE
                                && ink_trigger_allows(
                                    ink_trigger_mode(),
                                    async_key_down(VK_MENU_CODE),
                                )
                            {
                                // Multi-point continuation (issue #98): a Space pressed
                                // after the pointer moved away from the newest anchor
                                // opens another anchor — unless the foreground has
                                // become a text editor (never hijack it).
                                if let Some((x, y)) = cursor_position() {
                                    if crate::spatial_ink::ink_should_open_anchor(x, y)
                                        && !crate::spatial_ink::foreground_is_text_editable()
                                    {
                                        crate::spatial_ink::ink_activate_at(x, y);
                                        SWALLOWED_KEYS.mark(vk);
                                        return LRESULT(1);
                                    }
                                }
                            }
                            crate::spatial_ink::ink_forward_key(vk, true);
                            SWALLOWED_KEYS.mark(vk);
                            return LRESULT(1);
                        }
                        // Space guard (issue #96/#98): a spacebar press with no
                        // editable foreground opens ink at the cursor under the
                        // configured policy — consumed so it never reaches the
                        // desktop/PDF. Policy/timing are pure helpers with a small
                        // timestamp latch; the env is cached in a OnceLock at startup
                        // (no std::env::var per keystroke), and VK_SPACE is
                        // short-circuited before any generic preemption bookkeeping.
                        if vk == VK_SPACE_CODE {
                            let decision = DOUBLE_SPACE_LATCH.observe(
                                ink_trigger_mode(),
                                async_key_down(VK_MENU_CODE),
                                crate::spatial_ink::foreground_is_text_editable(),
                                now_ms(),
                            );
                            if decision == InkSpacePress::Activate {
                                if let Some((x, y)) = cursor_position() {
                                    crate::spatial_ink::ink_activate_at(x, y);
                                    SWALLOWED_KEYS.mark(vk);
                                    return LRESULT(1);
                                }
                            }
                            // Arm/PassThrough fall through as genuine physical
                            // input: the first press of a double-space chord is
                            // never hijacked, even though its time was recorded.
                        }
                        if vk == VK_ESCAPE_CODE {
                            // Esc over an L1 component (issue #84/#98): the user is
                            // dismissing a card popup/hint, not cancelling the streaming
                            // layer — forward the constant key payload through the
                            // zero-allocation channel and swallow the key so the host
                            // underneath never sees it.
                            let over_l1 = cursor_position()
                                .map(|(x, y)| l1_hit_swallow_allowed(x, y))
                                .unwrap_or(false);
                            if over_l1 {
                                crate::webview2_layer::queue_static_json_classified(ESC_FORWARD_JSON, false);
                                SWALLOWED_KEYS.mark(vk);
                                return LRESULT(1);
                            }
                            note_physical_input("esc", "physical_escape_key");
                        } else {
                            // Genuine physical input that preempts automation.
                            note_physical_input("key", "physical_keyboard_input");
                        }
                    }
                    WM_KEYUP | WM_SYSKEYUP => {
                        if SWALLOWED_KEYS.take(vk) {
                            // Release of a key we swallowed on DOWN (issue #98/#111):
                            // swallow the UP as well, and keep the ink page's modifier
                            // state accurate while ink still owns the keyboard.
                            if crate::spatial_ink::ink_active()
                                && !crate::tsf_focus_proxy::is_active()
                            {
                                crate::spatial_ink::ink_forward_key(vk, false);
                            }
                            return LRESULT(1);
                        }
                        // Not a key we intercepted: pass through without a nack.
                    }
                    _ => {}
                }
            }
        }
        CallNextHookEx(None, code, wparam, lparam)
    }

    // Create this thread's message queue BEFORE publishing HOOK_THREAD_ID so
    // shutdown's PostThreadMessageW(WM_QUIT) always lands on a live queue (and
    // never blocks a later unhook/restart).
    let mut queue_probe = MSG::default();
    let _ = PeekMessageW(&mut queue_probe, None, 0, 0, PM_NOREMOVE);
    unsafe {
        HOOK_THREAD_ID.store(
            windows::Win32::System::Threading::GetCurrentThreadId(),
            Ordering::SeqCst,
        );
        ACTIVE_HOOK_GENERATION.store(generation, Ordering::SeqCst);
        let mouse_hook = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), None, 0);
        let keyboard_hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_proc), None, 0);
        if mouse_hook.is_err() || keyboard_hook.is_err() {
            // Half-success rollback (issue #70): release whichever hook did install —
            // an orphaned low-level mouse hook keeps firing into a process that can no
            // longer service it — and reset the thread state so a later restart is possible.
            use windows::Win32::UI::WindowsAndMessaging::UnhookWindowsHookEx;
            if let Ok(hook) = &mouse_hook {
                let _ = UnhookWindowsHookEx(*hook);
            }
            if let Ok(hook) = &keyboard_hook {
                let _ = UnhookWindowsHookEx(*hook);
            }
            HOOK_THREAD_ID.store(0, Ordering::SeqCst);
            ACTIVE_HOOK_GENERATION.store(0, Ordering::SeqCst);
            tracing::warn!("failed to install low-level input preemption hooks");
            return;
        }
        // Retain the handles so shutdown actually unhooks: orphaned low-level hooks keep
        // firing into a dying process otherwise (issue #65 P1 zombie-hook audit item).
        MOUSE_HOOK_HANDLE.store(mouse_hook.as_ref().map(|h| h.0 as usize).unwrap_or(0), Ordering::SeqCst);
        KEYBOARD_HOOK_HANDLE.store(keyboard_hook.as_ref().map(|h| h.0 as usize).unwrap_or(0), Ordering::SeqCst);
        let mut message = MSG::default();
        while GetMessageW(&mut message, None, 0, 0).0 > 0 {
            let _ = TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        use windows::Win32::UI::WindowsAndMessaging::UnhookWindowsHookEx;
        if let Ok(hook) = mouse_hook {
            let _ = UnhookWindowsHookEx(hook);
        }
        if let Ok(hook) = keyboard_hook {
            let _ = UnhookWindowsHookEx(hook);
        }
        MOUSE_HOOK_HANDLE.store(0, Ordering::SeqCst);
        KEYBOARD_HOOK_HANDLE.store(0, Ordering::SeqCst);
        HOOK_THREAD_ID.store(0, Ordering::SeqCst);
        ACTIVE_HOOK_GENERATION.store(0, Ordering::SeqCst);
    }
}

/// Injects an absolute mouse move with the daemon's self-injection tag in `dwExtraInfo`,
/// so the preemption hooks can tell it apart from physical input exactly.
#[cfg(windows)]
pub fn inject_mouse_move_tagged(x: i32, y: i32) -> Result<(), String> {
    // CUA backend ladder (issue: system-level input): Interception driver events are
    // indistinguishable from hardware — preferred whenever the filter driver is
    // installed; tagged SendInput remains the fallback.
    if crate::input_backends::interception_available() {
        if let Err(e) = crate::input_backends::interception_mouse_move_humanized(x, y) {
            tracing::warn!("interception mouse move failed, falling back to SendInput: {e}");
        } else {
            return Ok(());
        }
    }
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_MOVE,
        MOUSEEVENTF_VIRTUALDESK, MOUSEINPUT,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN};
    unsafe {
        let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        if vw <= 0 || vh <= 0 {
            return Err("virtual screen metrics unavailable".into());
        }
        let norm_x = ((x - vx) as i64 * 65535 / (vw - 1).max(1) as i64) as i32;
        let norm_y = ((y - vy) as i64 * 65535 / (vh - 1).max(1) as i64) as i32;
        let input = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: norm_x,
                    dy: norm_y,
                    mouseData: 0,
                    dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                    time: 0,
                    dwExtraInfo: NEWTYPE_INJECTED_TAG,
                },
            },
        };
        let sent = SendInput(&[input], std::mem::size_of::<INPUT>() as i32);
        if sent != 1 {
            return Err(format!("SendInput injected {sent}/1 mouse moves"));
        }
    }
    Ok(())
}


/// Tagged mouse click injection (issue #78): enigo's raw SendInput carries no
/// dwExtraInfo marker, so daemon-driven clicks were indistinguishable from physical
/// user input and self-triggered input.nack preemption. Every injected event must carry
/// NEWTYPE_INJECTED_TAG so the LL hooks filter it out.
#[cfg(windows)]
pub fn inject_mouse_click_tagged(button: &str) -> Result<(), String> {
    if crate::input_backends::interception_available() {
        if let Err(e) = crate::input_backends::interception_click(button) {
            tracing::warn!("interception click failed, falling back to SendInput: {e}");
        } else {
            return Ok(());
        }
    }
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
        MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
        MOUSEINPUT,
    };
    let (down, up) = match button {
        "left" => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        other => return Err(format!("unsupported mouse button: {other}")),
    };
    let make = |flags| INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: NEWTYPE_INJECTED_TAG,
            },
        },
    };
    unsafe {
        let inputs = [make(down), make(up)];
        let sent = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
        if sent != 2 {
            return Err(format!("SendInput injected {sent}/2 click events"));
        }
    }
    Ok(())
}

/// Wheel scroll injection — Interception driver first, tagged SendInput fallback.
#[cfg(windows)]
pub fn inject_scroll_tagged(delta_y: i32, delta_x: i32) -> Result<(), String> {
    if crate::input_backends::interception_available() {
        if let Err(e) = crate::input_backends::interception_scroll(delta_y, delta_x) {
            tracing::warn!("interception scroll failed, falling back to SendInput: {e}");
        } else {
            return Ok(());
        }
    }
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_WHEEL, MOUSEINPUT,
    };
    let mut inputs = Vec::new();
    if delta_y != 0 {
        inputs.push(INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: 0,
                    dy: 0,
                    mouseData: delta_y as u32,
                    dwFlags: MOUSEEVENTF_WHEEL,
                    time: 0,
                    dwExtraInfo: NEWTYPE_INJECTED_TAG,
                },
            },
        });
    }
    if delta_x != 0 {
        inputs.push(INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: 0,
                    dy: 0,
                    mouseData: delta_x as u32,
                    dwFlags: MOUSEEVENTF_HWHEEL,
                    time: 0,
                    dwExtraInfo: NEWTYPE_INJECTED_TAG,
                },
            },
        });
    }
    if inputs.is_empty() {
        return Ok(());
    }
    unsafe {
        let sent = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
        if sent as usize != inputs.len() {
            return Err(format!("SendInput injected {sent}/{} scroll events", inputs.len()));
        }
    }
    Ok(())
}

/// Single key press/release by scan code — Interception driver first, tagged SendInput
/// fallback. Used by keyboard.press chords.
#[cfg(windows)]
pub fn inject_key_scancode_tagged(scan: u16, e0: bool, up: bool) -> Result<(), String> {
    if crate::input_backends::interception_available() {
        if let Err(e) = crate::input_backends::interception_key(scan, e0, up) {
            tracing::warn!("interception key failed, falling back to SendInput: {e}");
        } else {
            return Ok(());
        }
    }
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY,
        KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE,
    };
    let mut flags = KEYEVENTF_SCANCODE;
    if up {
        flags |= KEYEVENTF_KEYUP;
    }
    if e0 {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    let input = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: windows::Win32::UI::Input::KeyboardAndMouse::VIRTUAL_KEY(0),
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: NEWTYPE_INJECTED_TAG,
            },
        },
    };
    unsafe {
        let sent = SendInput(&[input], std::mem::size_of::<INPUT>() as i32);
        if sent != 1 {
            return Err(format!("SendInput injected {sent}/1 key events"));
        }
    }
    Ok(())
}

/// Split-phase button injection for drags: press without release. Interception driver
/// first, tagged SendInput fallback.
#[cfg(windows)]
pub fn inject_mouse_button_tagged(button: &str, down: bool) -> Result<(), String> {
    if crate::input_backends::interception_available() {
        let result = crate::input_backends::interception_button(button, down);
        if let Err(e) = result {
            tracing::warn!("interception button failed, falling back to SendInput: {e}");
        } else {
            return Ok(());
        }
    }
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
        MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
        MOUSEINPUT,
    };
    let flags = match (button, down) {
        ("left", true) => MOUSEEVENTF_LEFTDOWN,
        ("left", false) => MOUSEEVENTF_LEFTUP,
        ("right", true) => MOUSEEVENTF_RIGHTDOWN,
        ("right", false) => MOUSEEVENTF_RIGHTUP,
        ("middle", true) => MOUSEEVENTF_MIDDLEDOWN,
        ("middle", false) => MOUSEEVENTF_MIDDLEUP,
        (other, _) => return Err(format!("unsupported mouse button: {other}")),
    };
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: NEWTYPE_INJECTED_TAG,
            },
        },
    };
    unsafe {
        let sent = SendInput(&[input], std::mem::size_of::<INPUT>() as i32);
        if sent != 1 {
            return Err(format!("SendInput injected {sent}/1 button events"));
        }
    }
    Ok(())
}

/// Tagged Unicode text injection (issue #78): same self-preemption rationale as clicks.
/// Uses KEYEVENTF_UNICODE so arbitrary text (including CJK) injects without layout mapping.
/// Mixed CJK/ASCII text is injected as ordered contiguous segments (issue #111): the
/// old "all ASCII first, leftover later" split reordered "中abc" into "abc中".
#[cfg(windows)]
pub fn inject_text_tagged(text: &str) -> Result<(), String> {
    if text.is_empty() {
        return Ok(());
    }
    // Driver-level ASCII typing is the hardware-level preferred path; only when the
    // Interception backend is actually available do we segment around it.
    if crate::input_backends::interception_available() {
        return inject_text_segmented(text);
    }
    inject_text_unicode_tagged(text)
}

/// Characters the Interception backend can type (hardware scan codes): ASCII with a
/// current-layout VK and scan code. Everything else (CJK, unmappable symbols) must go
/// through KEYEVENTF_UNICODE.
#[cfg(windows)]
fn driver_typable_ascii(ch: char) -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        MapVirtualKeyW, VkKeyScanW, MAPVK_VK_TO_VSC,
    };
    if !ch.is_ascii() {
        return false;
    }
    let packed: i16 = unsafe { VkKeyScanW(ch as u16) };
    if packed < 0 {
        return false;
    }
    let vk = (packed & 0xff) as u16;
    let scan = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) } as u16;
    scan != 0
}

/// Ordered segmented injection (issue #111): maximal runs of driver-typable ASCII are
/// typed at hardware level, every other run goes through tagged Unicode SendInput, in
/// the original order. Preemption mid-run aborts the WHOLE remaining injection instead
/// of continuing out of order.
#[cfg(windows)]
fn inject_text_segmented(text: &str) -> Result<(), String> {
    let all: Vec<char> = text.chars().collect();
    let mut index = 0usize;
    while index < all.len() {
        let typable = driver_typable_ascii(all[index]);
        let start = index;
        while index < all.len() && driver_typable_ascii(all[index]) == typable {
            index += 1;
        }
        let segment: String = all[start..index].iter().collect();
        if typable {
            match crate::input_backends::interception_text_ascii(&segment) {
                Ok(injected) => {
                    if injected < segment.chars().count() {
                        // Physical input intervened (or the backend bailed): stop
                        // cleanly so nothing is reordered or double-injected.
                        return Ok(());
                    }
                }
                Err(err) => {
                    // Backend failed before pressing any character: fall back for the
                    // whole segment (order preserved), then continue with the rest.
                    tracing::warn!("interception text failed, falling back to SendInput: {err}");
                    inject_text_unicode_tagged(&segment)?;
                }
            }
        } else {
            inject_text_unicode_tagged(&segment)?;
        }
    }
    Ok(())
}

/// Tagged KEYEVENTF_UNICODE injection in preemptible chunks (issue #101/#111): each
/// chunk is sent as one SendInput batch; physical input intervening between chunks
/// aborts the remaining text.
#[cfg(windows)]
fn inject_text_unicode_tagged(text: &str) -> Result<(), String> {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE,
    };
    let baseline = physical_input_seq();
    let chars: Vec<char> = text.chars().collect();
    for chunk in chars.chunks(64) {
        if physical_input_seq() != baseline {
            return Ok(());
        }
        let chunk_text: String = chunk.iter().collect();
        let mut inputs: Vec<INPUT> = Vec::with_capacity(chunk_text.len() * 4);
        for unit in chunk_text.encode_utf16() {
            for flags in [KEYEVENTF_UNICODE, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP] {
                inputs.push(INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: windows::Win32::UI::Input::KeyboardAndMouse::VIRTUAL_KEY(0),
                            wScan: unit,
                            dwFlags: flags,
                            time: 0,
                            dwExtraInfo: NEWTYPE_INJECTED_TAG,
                        },
                    },
                });
            }
        }
        if inputs.is_empty() {
            continue;
        }
        unsafe {
            let sent = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
            if sent as usize != inputs.len() {
                return Err(format!("SendInput injected {sent}/{} key events", inputs.len()));
            }
        }
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn inject_mouse_click_tagged(_button: &str) -> Result<(), String> {
    Err("mouse click injection requires Windows".into())
}

#[cfg(not(windows))]
pub fn inject_text_tagged(_text: &str) -> Result<(), String> {
    Err("text injection requires Windows".into())
}


/// Current physical cursor position in virtual-desktop coordinates.
#[cfg(windows)]
pub fn cursor_position() -> Option<(i32, i32)> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    unsafe {
        let mut pt = POINT::default();
        if GetCursorPos(&mut pt).is_ok() {
            Some((pt.x, pt.y))
        } else {
            None
        }
    }
}

#[cfg(not(windows))]
pub fn cursor_position() -> Option<(i32, i32)> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    fn wait_for_hooks(monitor: &InputPreemptionMonitor) -> bool {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while !monitor.hooks_installed() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        monitor.hooks_installed()
    }

    #[test]
    fn monitor_reports_monotonic_sequence() {
        let _guard = crate::claims::test_guard();
        let monitor = InputPreemptionMonitor::start().unwrap();
        assert_eq!(monitor.sequence(), INPUT_EVENT_SEQ.load(Ordering::Relaxed));
        assert!(monitor.drain().is_empty());
        monitor.shutdown();
        #[cfg(windows)]
        assert_eq!(HOOK_THREAD_ID.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn input_gap_ready_when_idle_or_quiet() {
        assert_eq!(
            decide_input_gap(5, 5, 0, 10_000, 800, 3000, 0),
            InputGapOutcome::Ready,
            "no physical input ever observed is ready"
        );
        assert_eq!(decide_input_gap(5, 5, 1_000, 1_800, 800, 3000, 0), InputGapOutcome::Ready);
        assert_eq!(decide_input_gap(5, 5, 1_000, 2_500, 800, 3000, 0), InputGapOutcome::Ready);
        assert_eq!(
            decide_input_gap(5, 5, 1_000, 1_799, 800, 3000, 0),
            InputGapOutcome::UserActive,
            "quiet window boundary is inclusive on the quiet side"
        );
    }

    #[test]
    fn input_gap_user_active_and_timeout_semantics() {
        assert_eq!(
            decide_input_gap(5, 6, 1_000, 1_100, 800, 3000, 0),
            InputGapOutcome::UserActive,
            "new physical input during the wait preempts immediately"
        );
        assert_eq!(decide_input_gap(5, 5, 1_000, 1_100, 800, 3000, 500), InputGapOutcome::UserActive);
        assert_eq!(decide_input_gap(5, 5, 1_000, 1_100, 800, 3000, 3000), InputGapOutcome::Timeout);
        assert_eq!(decide_input_gap(5, 5, 1_000, 1_100, 800, 3000, 2999), InputGapOutcome::UserActive);
        assert_eq!(decide_input_gap(0, 0, 2_000, 1_000, 800, 3000, 0), InputGapOutcome::UserActive);
        assert_eq!(InputGapOutcome::Ready.wire(), "READY");
        assert_eq!(InputGapOutcome::UserActive.wire(), "USER_ACTIVE");
        assert_eq!(InputGapOutcome::Timeout.wire(), "TIMEOUT");
    }

    #[cfg(windows)]
    #[test]
    fn shutdown_joins_hook_thread_and_allows_restart() {
        let _guard = crate::claims::test_guard();
        let first = InputPreemptionMonitor::start().unwrap();
        assert!(wait_for_hooks(&first), "hooks must install on start");
        first.shutdown();
        assert_eq!(
            HOOK_THREAD_ID.load(Ordering::SeqCst),
            0,
            "shutdown must wait for the hook thread to exit (issue #125)"
        );
        assert_eq!(ACTIVE_HOOK_GENERATION.load(Ordering::SeqCst), 0);
        // In-process restart: a fresh start must be able to install hooks again.
        let second = InputPreemptionMonitor::start().unwrap();
        assert!(wait_for_hooks(&second), "restart must reinstall hooks");
        second.shutdown();
        assert_eq!(HOOK_THREAD_ID.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn driver_gates_are_per_device_and_expire() {
        let gate = DriverInjectionGate::new();
        gate.note_at(2, 1_000_000);
        assert!(gate.consume_at(1_050_000));
        assert!(gate.consume_at(1_050_001));
        assert!(!gate.consume_at(1_050_002), "exactly the booked count is consumed");
        // A booking whose event never arrived expires; real input passes through.
        gate.note_at(1, 2_000_000);
        assert!(!gate.consume_at(2_000_000 + DRIVER_INJECTION_TTL_US + 1));
        assert!(!gate.consume_at(2_000_000 + DRIVER_INJECTION_TTL_US + 2));
        assert!(!gate.consume_at(0), "no booking at all never matches");
    }

    #[test]
    fn driver_bookings_do_not_cross_consume() {
        let mouse = DriverInjectionGate::new();
        let keyboard = DriverInjectionGate::new();
        mouse.note_at(1, 10_000);
        assert!(
            !keyboard.consume_at(10_001),
            "a mouse stroke must never be consumed by the keyboard gate (issue #111)"
        );
        assert!(mouse.consume_at(10_001));
        keyboard.note_at(1, 20_000);
        assert!(!mouse.consume_at(20_001));
        assert!(keyboard.consume_at(20_001));
    }

    #[test]
    fn key_swallow_bitmap_pairs_exactly() {
        let map = KeySwallowMap::new();
        map.mark(0x41);
        map.mark(0x20);
        assert!(map.take(0x41));
        assert!(!map.take(0x41), "a key release is consumed only once");
        assert!(map.take(0x20));
        assert!(!map.take(0x10), "a key we never swallowed is not consumed");
        map.mark(300); // out of range: ignored, never panics
        assert!(!map.take(300));
        map.mark(0x41);
        map.clear();
        assert!(!map.take(0x41), "disconnect reset drops stale pairs");
    }

    #[test]
    fn ink_trigger_policy_resolution() {
        assert_eq!(resolve_ink_trigger("off"), InkTriggerMode::Off);
        assert_eq!(resolve_ink_trigger("OFF"), InkTriggerMode::Off);
        assert_eq!(resolve_ink_trigger("disabled"), InkTriggerMode::Off);
        assert_eq!(resolve_ink_trigger("alt_space"), InkTriggerMode::AltSpace);
        assert_eq!(resolve_ink_trigger("Alt-Space"), InkTriggerMode::AltSpace);
        assert_eq!(resolve_ink_trigger("space"), InkTriggerMode::SpaceOnNonEditable);
        assert_eq!(resolve_ink_trigger("space_on_non_editable"), InkTriggerMode::SpaceOnNonEditable);
        assert_eq!(resolve_ink_trigger("double_space"), InkTriggerMode::DoubleSpace);
        assert_eq!(resolve_ink_trigger("double-space"), InkTriggerMode::DoubleSpace);
        assert_eq!(resolve_ink_trigger(""), InkTriggerMode::SpaceOnNonEditable);
        assert_eq!(resolve_ink_trigger("garbage"), InkTriggerMode::SpaceOnNonEditable);
        assert_eq!(InkTriggerMode::SpaceOnNonEditable.wire(), "space_on_non_editable");
        assert_eq!(InkTriggerMode::DoubleSpace.wire(), "double_space");
        assert_eq!(InkTriggerMode::AltSpace.wire(), "alt_space");
        assert_eq!(InkTriggerMode::Off.wire(), "off");
        assert!(!ink_trigger_allows(InkTriggerMode::Off, true));
        assert!(ink_trigger_allows(InkTriggerMode::SpaceOnNonEditable, false));
        assert!(!ink_trigger_allows(InkTriggerMode::AltSpace, false));
        assert!(ink_trigger_allows(InkTriggerMode::AltSpace, true));
        assert!(ink_trigger_allows(InkTriggerMode::DoubleSpace, false));
    }

    #[test]
    fn ink_submit_key_policy_resolution() {
        assert_eq!(resolve_ink_submit("ctrl_enter"), InkSubmitKey::CtrlEnter);
        assert_eq!(resolve_ink_submit("Ctrl+Enter"), InkSubmitKey::CtrlEnter);
        assert_eq!(resolve_ink_submit("control_enter"), InkSubmitKey::CtrlEnter);
        assert_eq!(resolve_ink_submit("ctrl-return"), InkSubmitKey::CtrlEnter);
        assert_eq!(resolve_ink_submit("enter"), InkSubmitKey::Enter);
        assert_eq!(resolve_ink_submit("Return"), InkSubmitKey::Enter);
        assert_eq!(resolve_ink_submit(""), InkSubmitKey::Enter);
        assert_eq!(resolve_ink_submit("garbage"), InkSubmitKey::Enter);
        assert_eq!(InkSubmitKey::Enter.wire(), "enter");
        assert_eq!(InkSubmitKey::CtrlEnter.wire(), "ctrl_enter");
    }

    #[test]
    fn double_space_requires_a_second_press_inside_the_window() {
        let mode = InkTriggerMode::DoubleSpace;
        let first = 1_000;
        // First press: remembered but passed through to the host.
        assert_eq!(
            ink_space_trigger_decision(mode, false, false, 0, first),
            InkSpacePress::Arm
        );
        // Second press inside the window: swallowed and activates ink.
        assert_eq!(
            ink_space_trigger_decision(mode, false, false, first, first + 1),
            InkSpacePress::Activate
        );
        assert_eq!(
            ink_space_trigger_decision(
                mode,
                false,
                false,
                first,
                first + DOUBLE_SPACE_WINDOW_MS
            ),
            InkSpacePress::Activate,
            "the window boundary is inclusive"
        );
        // A slow second press is just a new first press (passes through).
        assert_eq!(
            ink_space_trigger_decision(
                mode,
                false,
                false,
                first,
                first + DOUBLE_SPACE_WINDOW_MS + 1
            ),
            InkSpacePress::Arm
        );
        // Clock skew never completes a chord.
        assert_eq!(
            ink_space_trigger_decision(mode, false, false, first + 10, first),
            InkSpacePress::Arm
        );
    }

    #[test]
    fn ink_space_policy_keeps_editable_guard_and_alt_semantics() {
        for mode in [
            InkTriggerMode::SpaceOnNonEditable,
            InkTriggerMode::DoubleSpace,
            InkTriggerMode::AltSpace,
            InkTriggerMode::Off,
        ] {
            assert_eq!(
                ink_space_trigger_decision(mode, true, true, 0, 1_000),
                InkSpacePress::PassThrough,
                "editable foreground always passes through ({mode:?})"
            );
            assert_eq!(
                ink_space_trigger_decision(mode, false, true, 1_000, 1_100),
                InkSpacePress::PassThrough,
                "editable foreground never arms double-space ({mode:?})"
            );
        }
        assert_eq!(
            ink_space_trigger_decision(
                InkTriggerMode::SpaceOnNonEditable,
                false,
                false,
                0,
                1_000
            ),
            InkSpacePress::Activate
        );
        assert_eq!(
            ink_space_trigger_decision(
                InkTriggerMode::AltSpace,
                false,
                false,
                0,
                1_000
            ),
            InkSpacePress::PassThrough
        );
        assert_eq!(
            ink_space_trigger_decision(InkTriggerMode::AltSpace, true, false, 0, 1_000),
            InkSpacePress::Activate
        );
        assert_eq!(
            ink_space_trigger_decision(InkTriggerMode::Off, true, false, 0, 1_000),
            InkSpacePress::PassThrough
        );
    }

    #[test]
    fn double_space_latch_consumes_the_chord_and_resets_on_editable() {
        let latch = DoubleSpaceLatch::new();
        let mode = InkTriggerMode::DoubleSpace;
        assert_eq!(latch.observe(mode, false, false, 10_000), InkSpacePress::Arm);
        assert_eq!(
            latch.observe(mode, false, false, 10_120),
            InkSpacePress::Activate
        );
        // Consumed: a third press starts a fresh attempt instead of activating
        // again off the same chord.
        assert_eq!(latch.observe(mode, false, false, 10_200), InkSpacePress::Arm);
        // A press after the window is only a new first press.
        assert_eq!(latch.observe(mode, false, false, 11_000), InkSpacePress::Arm);
        // Editable foreground passes through and clears the armed first press.
        assert_eq!(
            latch.observe(mode, false, true, 11_100),
            InkSpacePress::PassThrough
        );
        assert_eq!(latch.observe(mode, false, false, 11_150), InkSpacePress::Arm);
    }

    fn component_frame_region() -> crate::claims::HitRegionClaim {
        crate::claims::HitRegionClaim {
            x: 100,
            y: 100,
            width: 800,
            height: 600,
            owner: "test-frame",
        }
    }

    fn nested_control_region() -> crate::claims::HitRegionClaim {
        crate::claims::HitRegionClaim {
            x: 220,
            y: 220,
            width: 80,
            height: 24,
            owner: "test-control",
        }
    }

    /// Mirrors the WM_LBUTTONDOWN hit branch: only a hit inside a reported
    /// region records an L1 swallow target, pointer capture and drag claim.
    fn note_l1_down_at(x: i32, y: i32) -> bool {
        if !crate::claims::hit_test(x, y) {
            return false;
        }
        crate::claims::note_swallow_target(SwallowTarget::L1WebView);
        crate::claims::note_pointer_capture(SwallowTarget::L1WebView);
        crate::claims::note_drag();
        true
    }

    fn apply_self_heal() {
        crate::claims::clear_pointer_capture();
        crate::claims::clear_drag();
        crate::claims::clear_swallow();
    }

    #[test]
    fn component_frame_and_live_surface_control_share_the_capture_path() {
        let _guard = crate::claims::test_guard();
        let mut observed = Vec::new();
        for (label, with_nested_control, down, off_region) in [
            ("component_frame", false, (110, 110), (1400, 900)),
            ("live_surface_nested_control", true, (240, 232), (1400, 900)),
        ] {
            crate::claims::debug_reset();
            let mut regions = vec![component_frame_region()];
            if with_nested_control {
                regions.push(nested_control_region());
            }
            crate::claims::replace_hit_regions(regions);
            assert!(
                crate::claims::hit_test(down.0, down.1),
                "{label}: DOWN must land in a reported region"
            );
            assert!(note_l1_down_at(down.0, down.1));
            assert!(
                crate::claims::pointer_captured().is_l1_webview(),
                "{label}: L1 capture must be armed"
            );
            assert!(
                crate::claims::drag_active(),
                "{label}: drag claim must be armed"
            );
            assert!(
                !crate::claims::hit_test(off_region.0, off_region.1),
                "{label}: the follow-up move is outside every hit region"
            );

            // The pointer claim — not hit_test — decides capture: both a large
            // component_frame and a nested live-surface control take this path.
            let decision = classify_l1_mouse_move(
                crate::claims::pointer_captured().is_l1_webview(),
                crate::claims::drag_active(),
                true,
            );
            assert_eq!(
                decision,
                L1MouseMove::Capture,
                "{label}: off-region move stays captured while button down"
            );
            observed.push(decision);
        }
        assert_eq!(
            observed[0], observed[1],
            "component_frame and nested live-surface control must classify identically"
        );
        crate::claims::clear_hit_regions();
        crate::claims::debug_reset();
    }

    #[test]
    fn high_speed_move_outside_hit_region_stays_captured_while_button_down() {
        let _guard = crate::claims::test_guard();
        crate::claims::debug_reset();
        crate::claims::replace_hit_regions(vec![nested_control_region()]);
        assert!(note_l1_down_at(240, 232));
        for (x, y) in [(3_000, -400), (-1_000, 5_000), (240, 232)] {
            let inside = crate::claims::hit_test(x, y);
            if (x, y) == (240, 232) {
                assert!(inside);
            } else {
                assert!(!inside, "move ({x}, {y}) must be outside the reported region");
            }
            let decision = classify_l1_mouse_move(
                crate::claims::pointer_captured().is_l1_webview(),
                crate::claims::drag_active(),
                true,
            );
            assert_eq!(decision, L1MouseMove::Capture);
            crate::claims::renew_drag();
            assert!(crate::claims::drag_active());
            assert!(crate::claims::swallow_pending());
        }
        assert!(crate::claims::pointer_captured().is_l1_webview());
        crate::claims::clear_hit_regions();
        crate::claims::debug_reset();
    }

    #[test]
    fn l1_mouse_move_classifier_covers_claim_button_matrix() {
        assert_eq!(classify_l1_mouse_move(false, false, true), L1MouseMove::Normal);
        assert_eq!(classify_l1_mouse_move(false, false, false), L1MouseMove::Normal);
        assert_eq!(classify_l1_mouse_move(true, false, true), L1MouseMove::Capture);
        assert_eq!(classify_l1_mouse_move(false, true, true), L1MouseMove::Capture);
        assert_eq!(classify_l1_mouse_move(true, true, true), L1MouseMove::Capture);
        assert_eq!(classify_l1_mouse_move(true, false, false), L1MouseMove::SelfHeal);
        assert_eq!(classify_l1_mouse_move(false, true, false), L1MouseMove::SelfHeal);
        assert_eq!(classify_l1_mouse_move(true, true, false), L1MouseMove::SelfHeal);
    }

    #[test]
    fn lost_up_self_heals_instead_of_swallowing_moves_forever() {
        let _guard = crate::claims::test_guard();
        crate::claims::debug_reset();
        crate::claims::replace_hit_regions(vec![component_frame_region()]);
        assert!(note_l1_down_at(150, 150));

        // Regression: WM_LBUTTONUP was lost, so the physical button is up while
        // drag_active() is still true (its 5 s TTL has time left). The old
        // `|| drag_active()` branch renewed and swallowed forever.
        assert!(crate::claims::drag_active());
        let decision = classify_l1_mouse_move(
            crate::claims::pointer_captured().is_l1_webview(),
            crate::claims::drag_active(),
            false,
        );
        assert_eq!(decision, L1MouseMove::SelfHeal);
        assert!(
            crate::claims::drag_active(),
            "precondition: the drag TTL is still live at the lost-UP moment"
        );
        assert!(
            crate::claims::swallow_pending(),
            "precondition: the paired swallow survived too"
        );

        // The hook clears all three claims without renewing, then handles the
        // move through the ordinary physical-input path.
        apply_self_heal();
        assert_eq!(crate::claims::pointer_captured(), SwallowTarget::None);
        assert!(!crate::claims::drag_active());
        assert_eq!(crate::claims::load().drag_since_ms, 0);
        assert!(!crate::claims::swallow_pending());
        assert_eq!(
            classify_l1_mouse_move(
                crate::claims::pointer_captured().is_l1_webview(),
                crate::claims::drag_active(),
                false,
            ),
            L1MouseMove::Normal,
            "after self-heal the next move is normal physical input"
        );
        crate::claims::clear_hit_regions();
        crate::claims::debug_reset();
    }

    #[test]
    fn drag_ttl_expiry_keeps_long_holds_but_self_heals_after_button_up() {
        let _guard = crate::claims::test_guard();
        crate::claims::debug_reset();
        crate::claims::replace_hit_regions(vec![nested_control_region()]);
        assert!(note_l1_down_at(240, 232));

        // An idle hold beyond the 5 s drag TTL still has pointer capture
        // (deliberately TTL-independent): the next move with the button down
        // remains captured and slides the drag TTL forward again.
        crate::claims::debug_backdate_drag(crate::claims::DRAG_TTL_MS + 1);
        assert!(!crate::claims::drag_active(), "drag TTL must expire while idle");
        assert!(crate::claims::pointer_captured().is_l1_webview());
        assert_eq!(
            classify_l1_mouse_move(
                crate::claims::pointer_captured().is_l1_webview(),
                crate::claims::drag_active(),
                true,
            ),
            L1MouseMove::Capture
        );
        crate::claims::renew_drag();
        assert!(crate::claims::drag_active(), "a captured move must revive the drag TTL");

        // Let the TTL lapse again with the button up: the persistent capture
        // still self-heals even though drag_active() is false by then.
        crate::claims::debug_backdate_drag(crate::claims::DRAG_TTL_MS + 1);
        assert!(!crate::claims::drag_active());
        assert_eq!(
            classify_l1_mouse_move(
                crate::claims::pointer_captured().is_l1_webview(),
                crate::claims::drag_active(),
                false,
            ),
            L1MouseMove::SelfHeal
        );
        apply_self_heal();
        assert_eq!(crate::claims::pointer_captured(), SwallowTarget::None);

        // Once only an expired drag claim is left (no pointer capture), there
        // is no L1 claim at all: the move is ordinary physical input.
        crate::claims::debug_reset();
        crate::claims::note_drag();
        assert!(crate::claims::drag_active());
        crate::claims::debug_backdate_drag(crate::claims::DRAG_TTL_MS + 1);
        assert!(!crate::claims::drag_active());
        assert_eq!(
            classify_l1_mouse_move(false, crate::claims::drag_active(), true),
            L1MouseMove::Normal
        );
        crate::claims::clear_hit_regions();
        crate::claims::debug_reset();
    }

    #[test]
    fn reset_interaction_capture_state_clears_hit_regions() {
        let _guard = crate::claims::test_guard();
        crate::claims::debug_reset();
        crate::claims::replace_hit_regions(vec![component_frame_region()]);
        assert!(crate::claims::hit_test(150, 150));
        reset_interaction_capture_state();
        assert!(
            !crate::claims::hit_test(150, 150),
            "disconnect reset must drop stale hit regions (ADR-2b)"
        );
        assert!(crate::claims::load().hit_regions.is_empty());
        crate::claims::debug_reset();
    }

    #[test]
    fn l1_hit_swallow_requires_live_host_and_valid_region() {
        assert!(!decide_l1_hit_swallow(false, true, false), "not live: fail open");
        assert!(!decide_l1_hit_swallow(true, false, false), "outside every region: pass through");
        assert!(!decide_l1_hit_swallow(true, true, true), "kill-switch: fail open");
        assert!(decide_l1_hit_swallow(true, true, false), "live + valid hit may swallow");
    }

    #[cfg(windows)]
    #[test]
    fn l1_hit_swallow_fails_open_when_webview2_is_not_live_or_killed() {
        let _guard = crate::claims::test_guard();
        struct SeamReset;
        impl Drop for SeamReset {
            fn drop(&mut self) {
                crate::webview2_layer::debug_set_live(None);
                debug_set_ll_hook_swallow_disabled(false);
            }
        }
        let _seam = SeamReset;
        crate::claims::debug_reset();
        crate::claims::replace_hit_regions(vec![component_frame_region()]);

        // Residual region covers the point, but the host is not live: fail open.
        crate::webview2_layer::debug_set_live(Some(false));
        assert!(crate::claims::hit_test(150, 150));
        assert!(!l1_hit_swallow_allowed(150, 150), "not live: pass through");

        // Live host + valid region: the ordinary swallow path stays intact.
        crate::webview2_layer::debug_set_live(Some(true));
        assert!(l1_hit_swallow_allowed(150, 150), "live + valid region may swallow");
        assert!(
            !l1_hit_swallow_allowed(2_000, 2_000),
            "outside every region must pass through"
        );

        // Kill-switch forces fail-open even when live and inside a region.
        debug_set_ll_hook_swallow_disabled(true);
        assert!(ll_hook_swallow_disabled());
        assert!(!l1_hit_swallow_allowed(150, 150), "kill-switch forces pass-through");

        crate::claims::clear_hit_regions();
        crate::claims::debug_reset();
    }

    #[test]
    fn ll_hook_watchdog_fast_and_boundary_callbacks_never_backoff() {
        let watchdog = LlHookLatencyWatchdog::new();
        assert_eq!(watchdog.record_callback_ms(0, 10), LlHookLatencyAction::Normal);
        // Compare strictly: exactly 50ms is at the boundary, not over it.
        assert_eq!(watchdog.record_callback_ms(50, 20), LlHookLatencyAction::Normal);
        for i in 0..64 {
            assert_eq!(
                watchdog.record_callback_ms(49, 100 + i),
                LlHookLatencyAction::Normal,
                "fast callback {i} must never arm a backoff"
            );
        }
        let snapshot = watchdog.snapshot(10_000);
        assert_eq!(snapshot.last_ms, 49);
        assert_eq!(snapshot.max_ms, 50);
        assert_eq!(snapshot.slow_callbacks, 0);
        assert_eq!(snapshot.consecutive_slow, 0);
        assert_eq!(snapshot.backoff_entries, 0);
        assert_eq!(snapshot.backoff_until_ms, 0);
        assert!(!snapshot.force_pass_through);
        assert!(!watchdog.is_backoff_active_ms(10_000));
    }

    #[test]
    fn ll_hook_watchdog_single_glitch_is_a_warning_but_consecutive_slow_arms_backoff() {
        let watchdog = LlHookLatencyWatchdog::new();
        // One >50ms glitch: counted, no pass-through yet.
        assert_eq!(watchdog.record_callback_ms(51, 100), LlHookLatencyAction::Slow);
        assert_eq!(watchdog.snapshot(101).consecutive_slow, 1);
        assert_eq!(watchdog.snapshot(101).slow_callbacks, 1);
        assert_eq!(watchdog.snapshot(101).backoff_entries, 0);
        assert!(!watchdog.is_backoff_active_ms(101));
        // A normal callback resets the streak; another single glitch is not two in a row.
        assert_eq!(watchdog.record_callback_ms(10, 110), LlHookLatencyAction::Normal);
        assert_eq!(watchdog.snapshot(111).consecutive_slow, 0);
        assert_eq!(watchdog.record_callback_ms(60, 120), LlHookLatencyAction::Slow);
        assert!(!watchdog.is_backoff_active_ms(120));

        assert_eq!(watchdog.record_callback_ms(60, 130), LlHookLatencyAction::Slow);
        assert_eq!(watchdog.record_callback_ms(60, 140), LlHookLatencyAction::Backoff);
        let armed = watchdog.snapshot(141);
        assert_eq!(armed.consecutive_slow, 0);
        assert_eq!(armed.backoff_entries, 1);
        assert_eq!(armed.backoff_until_ms, 1_140);
        assert!(armed.force_pass_through);
        assert!(watchdog.is_backoff_active_ms(1_139));
        assert!(!watchdog.is_backoff_active_ms(1_140), "window ends at its deadline");
        assert_eq!(watchdog.snapshot(1_140).backoff_until_ms, 0);

        // After expiry the streak starts fresh: one slow callback does not instantly re-arm.
        assert_eq!(watchdog.record_callback_ms(5, 1_141), LlHookLatencyAction::Normal);
        assert_eq!(watchdog.record_callback_ms(60, 1_142), LlHookLatencyAction::Slow);
        assert!(!watchdog.is_backoff_active_ms(1_143));
        assert_eq!(watchdog.snapshot(1_143).consecutive_slow, 1);
        assert_eq!(watchdog.snapshot(1_143).backoff_entries, 1);
    }

    #[test]
    fn ll_hook_watchdog_single_severe_stall_arms_then_expires_and_can_rearm() {
        let watchdog = LlHookLatencyWatchdog::new();
        // Exactly 250ms is only a slow warning; the single severe threshold is strict.
        assert_eq!(watchdog.record_callback_ms(250, 100), LlHookLatencyAction::Slow);
        assert!(!watchdog.is_backoff_active_ms(101));

        let watchdog = LlHookLatencyWatchdog::new();
        assert_eq!(watchdog.record_callback_ms(251, 200), LlHookLatencyAction::Backoff);
        let armed = watchdog.snapshot(200);
        assert_eq!(armed.backoff_entries, 1);
        assert_eq!(armed.backoff_until_ms, 1_200);
        assert!(watchdog.is_backoff_active_ms(200));
        assert!(watchdog.is_backoff_active_ms(1_199));
        assert!(!watchdog.is_backoff_active_ms(1_200));
        assert_eq!(watchdog.snapshot(1_200).backoff_until_ms, 0);
        assert_eq!(watchdog.snapshot(1_200).consecutive_slow, 0);

        assert_eq!(watchdog.record_callback_ms(5, 1_201), LlHookLatencyAction::Normal);
        assert_eq!(watchdog.record_callback_ms(251, 1_500), LlHookLatencyAction::Backoff);
        assert_eq!(watchdog.snapshot(1_500).backoff_entries, 2);
        assert_eq!(watchdog.snapshot(1_500).backoff_until_ms, 2_500);
    }

    #[test]
    fn ll_hook_watchdog_kill_switch_is_highest_priority_fail_open() {
        let watchdog = LlHookLatencyWatchdog::new();
        assert_eq!(watchdog.record_callback_ms(300, 100), LlHookLatencyAction::Backoff);
        assert!(watchdog.is_backoff_active_ms(101));

        debug_set_ll_hook_swallow_disabled(true);
        assert!(ll_hook_swallow_disabled(), "kill-switch must remain visible");
        // Same truth table used by the procs: kill-switch first; watchdog backoff is ORed.
        assert!(ll_hook_force_pass_through(true, false));
        assert!(ll_hook_force_pass_through(true, true));
        assert!(ll_hook_force_pass_through(false, true));
        assert!(!ll_hook_force_pass_through(false, false));
        debug_set_ll_hook_swallow_disabled(false);
        assert!(ll_hook_force_pass_through(false, watchdog.is_backoff_active_ms(101)));
    }

    #[test]
    fn ll_hook_watchdog_qpc_conversion_uses_integral_ticks() {
        assert_eq!(qpc_ticks_to_us_with_frequency(10_000_000, 10_000_000), 1_000_000);
        assert_eq!(qpc_ticks_to_us_with_frequency(50_000, 10_000_000), 5_000);
        assert_eq!(qpc_ticks_to_us_with_frequency(1, 10_000_000), 0);
        assert_eq!(qpc_ticks_to_us_with_frequency(100, 0), 0);
        assert!(qpc_ticks_to_us_with_frequency(u64::MAX, 10_000_000) >= u64::MAX / 1_000);
    }
}


#[cfg(all(test, windows))]
mod ambient_typing_hook_tests {
    use super::*;
    use crate::ambient_typing::{AmbientTypingFocus, AmbientTypingModifiers, AmbientTypingRuntime};

    const KEY_A: u32 = 0x41;

    fn armed_runtime() -> AmbientTypingRuntime {
        reset_ambient_hook_clock_for_test();
        let runtime = AmbientTypingRuntime::new();
        runtime.set_enabled(true);
        runtime.set_focus(Some(AmbientTypingFocus::blank_desktop(4242)));
        assert!(runtime.ambient_typing_armed());
        runtime
    }

    fn route_at(
        runtime: &AmbientTypingRuntime,
        enabled: bool,
        vk: u32,
        down: bool,
        injected: bool,
        ink_active: bool,
        modifiers: AmbientTypingModifiers,
        now_ms: u64,
    ) -> AmbientTypingHookRoute {
        ambient_typing_hook_route(runtime, enabled, vk, down, injected, ink_active, modifiers, now_ms)
    }

    fn route(
        runtime: &AmbientTypingRuntime,
        enabled: bool,
        vk: u32,
        down: bool,
        injected: bool,
        ink_active: bool,
        modifiers: AmbientTypingModifiers,
    ) -> AmbientTypingHookRoute {
        route_at(runtime, enabled, vk, down, injected, ink_active, modifiers, 1_000)
    }

    #[test]
    fn ambient_hook_default_disabled_is_legacy_zero_change() {
        reset_ambient_hook_clock_for_test();
        let runtime = AmbientTypingRuntime::new();
        assert!(!runtime.ambient_typing_enabled());
        let decision = route(&runtime, false, KEY_A, true, false, false, Default::default());
        assert_eq!(decision, AmbientTypingHookRoute::Legacy, "disabled hook path must be existing behavior");
        assert_eq!(runtime.buffered_chars(), 0);
        assert!(!runtime.capturing());
        // Even when an explicit enabled flag is passed, runtime_enabled=false is the
        // short-circuit: the gate must not inspect/mutate state.
        runtime.set_enabled(true);
        runtime.set_focus(Some(AmbientTypingFocus::blank_desktop(1)));
        assert!(route(&runtime, true, KEY_A, true, false, false, Default::default()) == AmbientTypingHookRoute::SwallowAmbient);
        let held = runtime.buffered_chars();
        assert!(held > 0);
        let skipped = route(&runtime, false, 0x42, true, false, false, Default::default());
        assert_eq!(skipped, AmbientTypingHookRoute::Legacy);
        assert_eq!(runtime.buffered_chars(), held, "runtime_enabled=false must not mutate state");
    }

    #[test]
    fn ambient_hook_blank_desktop_physical_printable_swallows_and_captures() {
        let runtime = armed_runtime();
        let decision = route(&runtime, true, KEY_A, true, false, false, Default::default());
        assert_eq!(decision, AmbientTypingHookRoute::SwallowAmbient);
        assert!(runtime.capturing());
        assert_eq!(runtime.buffered_chars(), 1);
        // Key-up route is always legacy: paired SWALLOWED_KEYS logic handles it.
        let up = route(&runtime, true, KEY_A, false, false, false, Default::default());
        assert_eq!(up, AmbientTypingHookRoute::Legacy);
        assert_eq!(runtime.buffered_chars(), 1);
    }

    #[test]
    fn ambient_hook_shortcut_ime_injected_ink_and_edge_focus_are_zero_swallow_and_reset() {
        let runtime = armed_runtime();
        assert_eq!(route(&runtime, true, KEY_A, true, false, false, Default::default()), AmbientTypingHookRoute::SwallowAmbient);
        // Ctrl/Alt/Win shortcut flag: PassThroughAmbient => caller directly CallNextHookEx.
        let shortcut = route(&runtime, true, KEY_A, true, false, false, AmbientTypingModifiers { ctrl: true, ..Default::default() });
        assert_eq!(shortcut, AmbientTypingHookRoute::PassThroughAmbient);
        assert_ne!(shortcut, AmbientTypingHookRoute::SwallowAmbient);
        assert_eq!(runtime.buffered_chars(), 0);
        for modifiers in [
            AmbientTypingModifiers { alt: true, ..Default::default() },
            AmbientTypingModifiers { win: true, ..Default::default() },
        ] {
            assert_eq!(route(&runtime, true, KEY_A, true, false, false, Default::default()), AmbientTypingHookRoute::SwallowAmbient);
            assert_eq!(route(&runtime, true, KEY_A, true, false, false, modifiers), AmbientTypingHookRoute::PassThroughAmbient);
            assert_eq!(runtime.buffered_chars(), 0);
        }
        // Injected/synthetic is legacy path (existing code handles it), but buffer resets.
        assert_eq!(route(&runtime, true, KEY_A, true, false, false, Default::default()), AmbientTypingHookRoute::SwallowAmbient);
        assert_eq!(route(&runtime, true, KEY_A, true, true, false, Default::default()), AmbientTypingHookRoute::Legacy);
        assert_eq!(runtime.buffered_chars(), 0);
        // Spatial ink owns the keyboard: legacy path and ambient buffer reset.
        assert_eq!(route(&runtime, true, KEY_A, true, false, false, Default::default()), AmbientTypingHookRoute::SwallowAmbient);
        assert_eq!(route(&runtime, true, KEY_A, true, false, true, Default::default()), AmbientTypingHookRoute::Legacy);
        assert_eq!(runtime.buffered_chars(), 0);
        // IME composition state: legacy path, fail open, buffer reset.
        assert_eq!(route(&runtime, true, KEY_A, true, false, false, Default::default()), AmbientTypingHookRoute::SwallowAmbient);
        runtime.set_ime_composition(true);
        assert_eq!(route(&runtime, true, KEY_A, true, false, false, Default::default()), AmbientTypingHookRoute::Legacy);
        assert_eq!(runtime.buffered_chars(), 0);
        runtime.set_ime_composition(false);
        // Editable/secure/window/unknown/missing focus: legacy, zero swallow, reset.
        for kind in [
            crate::ambient_typing::AmbientTypingFocusKind::Editable,
            crate::ambient_typing::AmbientTypingFocusKind::SecureInput,
            crate::ambient_typing::AmbientTypingFocusKind::Window,
            crate::ambient_typing::AmbientTypingFocusKind::Unknown,
        ] {
            runtime.set_focus(Some(AmbientTypingFocus { kind, focus_key: Some(1), ime_composing: false }));
            assert_eq!(route(&runtime, true, KEY_A, true, false, false, Default::default()), AmbientTypingHookRoute::Legacy);
            assert_eq!(runtime.buffered_chars(), 0);
        }
        runtime.set_focus(None);
        assert_eq!(route(&runtime, true, KEY_A, true, false, false, Default::default()), AmbientTypingHookRoute::Legacy);
    }

    #[test]
    fn ambient_hook_escape_unsupported_and_keyup_are_never_ambient_swallow() {
        let runtime = armed_runtime();
        assert_eq!(route(&runtime, true, KEY_A, true, false, false, Default::default()), AmbientTypingHookRoute::SwallowAmbient);
        // Escape / Tab while armed: PassThroughAmbient, not SwallowAmbient (zero swallow).
        assert_eq!(route(&runtime, true, 0x1B, true, false, false, Default::default()), AmbientTypingHookRoute::PassThroughAmbient);
        assert_eq!(runtime.buffered_chars(), 0);
        assert_eq!(route(&runtime, true, KEY_A, true, false, false, Default::default()), AmbientTypingHookRoute::SwallowAmbient);
        assert_eq!(route(&runtime, true, 0x09, true, false, false, Default::default()), AmbientTypingHookRoute::PassThroughAmbient);
        assert_eq!(runtime.buffered_chars(), 0);
        // Key-up events are always Legacy and cannot swallow an ambient-buffered key.
        assert_eq!(route(&runtime, true, KEY_A, true, false, false, Default::default()), AmbientTypingHookRoute::SwallowAmbient);
        assert_eq!(route(&runtime, true, KEY_A, false, false, false, Default::default()), AmbientTypingHookRoute::Legacy);
        assert_eq!(runtime.buffered_chars(), 1);
    }

    #[test]
    fn round99_vk_process_key_resets_and_passes_through_never_swallows() {
        const VK_PROCESS: u32 = 0xE5;
        let runtime = armed_runtime();
        assert_eq!(route_at(&runtime, true, KEY_A, true, false, false, Default::default(), 1_000), AmbientTypingHookRoute::SwallowAmbient);
        assert_eq!(runtime.buffered_chars(), 1);
        let process = route_at(&runtime, true, VK_PROCESS, true, false, false, Default::default(), 1_001);
        assert_eq!(process, AmbientTypingHookRoute::PassThroughAmbient);
        assert_ne!(process, AmbientTypingHookRoute::SwallowAmbient);
        assert_eq!(runtime.buffered_chars(), 0);
        assert!(!runtime.capturing());
        // Even with an empty buffer (nothing to reset) it must never swallow.
        let empty = armed_runtime();
        assert_eq!(route_at(&empty, true, VK_PROCESS, true, false, false, Default::default(), 1_000), AmbientTypingHookRoute::PassThroughAmbient);
        assert_eq!(empty.buffered_chars(), 0);
        // Held Ctrl keeps it on the shortcut fail-open path, still not swallowed.
        assert_eq!(route_at(&empty, true, KEY_A, true, false, false, Default::default(), 1_001), AmbientTypingHookRoute::SwallowAmbient);
        assert_eq!(route_at(&empty, true, VK_PROCESS, true, false, false, AmbientTypingModifiers { ctrl: true, ..Default::default() }, 1_002), AmbientTypingHookRoute::PassThroughAmbient);
        assert_eq!(empty.buffered_chars(), 0);
    }

    #[test]
    fn round99_clock_rollback_fails_open_and_never_swallows_the_rollback_key() {
        let runtime = armed_runtime();
        assert_eq!(route_at(&runtime, true, KEY_A, true, false, false, Default::default(), 5_000), AmbientTypingHookRoute::SwallowAmbient);
        assert_eq!(runtime.buffered_chars(), 1);
        let rollback = route_at(&runtime, true, KEY_A, true, false, false, Default::default(), 4_999);
        assert_eq!(rollback, AmbientTypingHookRoute::PassThroughAmbient);
        assert_ne!(rollback, AmbientTypingHookRoute::SwallowAmbient);
        assert_eq!(runtime.buffered_chars(), 0);
        assert!(!runtime.capturing());
        // After the rollback key reset state, a new key on the new clock baseline
        // starts a fresh session rather than swallowing the stale buffer.
        assert_eq!(route_at(&runtime, true, KEY_A, true, false, false, Default::default(), 4_999), AmbientTypingHookRoute::SwallowAmbient);
        assert_eq!(runtime.buffered_chars(), 1);
    }

    #[test]
    fn round99_u64_max_clock_boundary_fails_open_without_panic_or_swallow() {
        let runtime = armed_runtime();
        let max = route_at(&runtime, true, KEY_A, true, false, false, Default::default(), u64::MAX);
        assert_eq!(max, AmbientTypingHookRoute::PassThroughAmbient);
        assert_eq!(runtime.buffered_chars(), 0);
        assert!(!runtime.capturing());
        // MAX must not poison the stored baseline: a normal reading after it is valid.
        assert_eq!(route_at(&runtime, true, KEY_A, true, false, false, Default::default(), 1_000), AmbientTypingHookRoute::SwallowAmbient);
        assert_eq!(runtime.buffered_chars(), 1);
        // It also fails open/reset while a buffered session already exists.
        let buffered = armed_runtime();
        assert_eq!(route_at(&buffered, true, KEY_A, true, false, false, Default::default(), 7_000), AmbientTypingHookRoute::SwallowAmbient);
        assert_eq!(route_at(&buffered, true, KEY_A, true, false, false, Default::default(), u64::MAX), AmbientTypingHookRoute::PassThroughAmbient);
        assert_eq!(buffered.buffered_chars(), 0);
        assert!(!buffered.capturing());
        assert_eq!(route_at(&buffered, true, KEY_A, true, false, false, Default::default(), 7_001), AmbientTypingHookRoute::SwallowAmbient);
    }

    #[test]
    fn round99_ink_active_and_rapid_enable_toggle_edges_never_stale_swallow() {
        let runtime = armed_runtime();
        assert_eq!(route_at(&runtime, true, KEY_A, true, false, false, Default::default(), 1_000), AmbientTypingHookRoute::SwallowAmbient);
        assert_eq!(runtime.buffered_chars(), 1);
        // While ink owns the keyboard the ambient gate yields to the legacy path
        // and clears its buffer; it never returns SwallowAmbient.
        assert_eq!(route_at(&runtime, true, KEY_A, true, false, true, Default::default(), 1_001), AmbientTypingHookRoute::Legacy);
        assert_eq!(runtime.buffered_chars(), 0);
        assert_eq!(route_at(&runtime, true, KEY_A, true, false, true, Default::default(), 1_002), AmbientTypingHookRoute::Legacy);
        assert_eq!(runtime.buffered_chars(), 0);
        // Once ink ends, ambient may start only a fresh session (never the stale buffer).
        assert_eq!(route_at(&runtime, true, KEY_A, true, false, false, Default::default(), 1_003), AmbientTypingHookRoute::SwallowAmbient);
        assert_eq!(runtime.buffered_chars(), 1);

        runtime.set_enabled(false);
        // A stale caller-enabled=true must still fail open because the runtime is off.
        assert_eq!(route_at(&runtime, true, KEY_A, true, false, false, Default::default(), 1_004), AmbientTypingHookRoute::Legacy);
        assert_eq!(runtime.buffered_chars(), 0);
        runtime.set_enabled(true);
        // Re-enable clears focus; no fresh focus summary => not armed => no ambient swallow.
        assert_eq!(route_at(&runtime, true, KEY_A, true, false, false, Default::default(), 1_005), AmbientTypingHookRoute::Legacy);
        assert_eq!(runtime.buffered_chars(), 0);
        runtime.set_focus(Some(AmbientTypingFocus::blank_desktop(4242)));
        assert_eq!(route_at(&runtime, true, KEY_A, true, false, false, Default::default(), 1_006), AmbientTypingHookRoute::SwallowAmbient);
        assert_eq!(runtime.buffered_chars(), 1);

        // A stale enabled=false short-circuit must not mutate the armed runtime/buffer.
        assert_eq!(route_at(&runtime, false, KEY_A, true, false, false, Default::default(), 1_007), AmbientTypingHookRoute::Legacy);
        assert_eq!(runtime.buffered_chars(), 1);
        assert_eq!(route_at(&runtime, true, KEY_A, true, false, false, Default::default(), 1_008), AmbientTypingHookRoute::SwallowAmbient);
        assert_eq!(runtime.buffered_chars(), 2);

        // Rapid false/true toggles without feeding fresh focus never regain a stale
        // capture: each path is Legacy/pass-through until explicit focus is fed again.
        let mut now = 1_009u64;
        for _ in 0..3 {
            runtime.set_enabled(false);
            assert_eq!(route_at(&runtime, true, KEY_A, true, false, false, Default::default(), now), AmbientTypingHookRoute::Legacy);
            now += 1;
            assert_eq!(runtime.buffered_chars(), 0);
            runtime.set_enabled(true);
            assert_eq!(route_at(&runtime, true, KEY_A, true, false, false, Default::default(), now), AmbientTypingHookRoute::Legacy);
            now += 1;
            assert_eq!(runtime.buffered_chars(), 0);
            runtime.set_focus(Some(AmbientTypingFocus::blank_desktop(4242)));
            assert_eq!(route_at(&runtime, true, KEY_A, true, false, false, Default::default(), now), AmbientTypingHookRoute::SwallowAmbient);
            now += 1;
            assert_eq!(runtime.buffered_chars(), 1);
        }
    }

    #[test]
    fn round99_stuck_shortcut_modifiers_and_release_never_stale_swallow() {
        let runtime = armed_runtime();
        let mut now = 2_000u64;
        let cases = [
            (AmbientTypingModifiers { ctrl: true, ..Default::default() }, 0x11u32),
            (AmbientTypingModifiers { alt: true, ..Default::default() }, 0x12),
            (AmbientTypingModifiers { win: true, ..Default::default() }, 0x5B),
            (AmbientTypingModifiers { ctrl: true, alt: true, win: true, shift: false }, 0x11),
        ];
        for (modifiers, modifier_vk) in cases {
            assert_eq!(route_at(&runtime, true, KEY_A, true, false, false, Default::default(), now), AmbientTypingHookRoute::SwallowAmbient);
            now += 1;
            assert_eq!(route_at(&runtime, true, KEY_A, true, false, false, modifiers, now), AmbientTypingHookRoute::PassThroughAmbient);
            now += 1;
            assert_eq!(runtime.buffered_chars(), 0);
            // Stuck modifier: repeated normal keys still fail open and reset.
            assert_eq!(route_at(&runtime, true, 0x42, true, false, false, modifiers, now), AmbientTypingHookRoute::PassThroughAmbient);
            now += 1;
            assert_eq!(runtime.buffered_chars(), 0);
            // The modifier VK's own key-down is itself a shortcut modifier class.
            assert_eq!(route_at(&runtime, true, modifier_vk, true, false, false, Default::default(), now), AmbientTypingHookRoute::PassThroughAmbient);
            now += 1;
            assert_eq!(runtime.buffered_chars(), 0);
            // Release is a key-up: Legacy, never an ambient swallow.
            assert_eq!(route_at(&runtime, true, modifier_vk, false, false, false, Default::default(), now), AmbientTypingHookRoute::Legacy);
            now += 1;
            assert_eq!(runtime.buffered_chars(), 0);
            // After the shortcut is released a fresh printable starts a clean run.
            assert_eq!(route_at(&runtime, true, KEY_A, true, false, false, Default::default(), now), AmbientTypingHookRoute::SwallowAmbient);
            now += 1;
            assert_eq!(runtime.buffered_chars(), 1);
        }
    }
}

#[cfg(not(windows))]
pub fn inject_mouse_move_tagged(_x: i32, _y: i32) -> Result<(), String> {
    Err("tagged mouse injection is only available on Windows".into())
}
