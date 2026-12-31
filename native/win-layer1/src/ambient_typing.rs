//! Native admission guard for the #237 blank-desktop ambient typing launcher.
//!
//! The TypeScript `ambient-desktop-launcher.ts` state machine decides what a
//! captured printable key means. This module is the native Rust-side
//! admissibility and zero-swallow safety gate that must run BEFORE any
//! keyboard capture is allowed:
//!
//! - capture is eligible only when the caller explicitly enables
//!   `ambient_typing_enabled`, the foreground focus is known to be the
//!   `blank_desktop` (never an editable/secure/window/unknown target), and no
//!   IME composition is active;
//! - Ctrl/Alt/Win shortcuts, Escape, unsupported/unknown keys, injected input,
//!   missing focus, focus switches, IME composition, invalid state and idle
//!   expiry all FAIL OPEN: the caller must pass the event through with
//!   `CallNextHookEx` immediately and the local capture buffer is reset before
//!   returning;
//! - the only keys that can ever be marked for capture are ordinary printable
//!   keys on that explicit blank-desktop path (plus the launcher's Backspace
//!   edit and Enter commit keys while a buffer exists).
//!
//! The gate is a plain, allocation-free value: callers only read/write it from
//! the hook path, with no locks, blocking calls, COM, I/O, timers or network.
//! It stores only a bounded character count; the actual text buffer stays in the
//! runtime's launcher state machine.

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicU8, Ordering};

/// Default character cap aligned with TS `AMBIENT_DESKTOP_TYPING_DEFAULT_MAX_CHARS`.
pub const AMBIENT_TYPING_DEFAULT_MAX_BUFFER_CHARS: u32 = 256;
/// Default idle timeout aligned with TS `AMBIENT_DESKTOP_TYPING_DEFAULT_IDLE_MS`.
pub const AMBIENT_TYPING_DEFAULT_IDLE_MS: u64 = 2_000;

/// Windows virtual-key constant used for the IME process key.
const VK_PROCESS_KEY: u32 = 0xE5;

/// Focus classification aligned with the TS `AmbientDesktopFocusKind` union.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AmbientTypingFocusKind {
    BlankDesktop,
    Editable,
    SecureInput,
    Window,
    Unknown,
}

impl AmbientTypingFocusKind {
    /// The canonical TS contract tag for this focus kind.
    pub const fn as_ts_kind(self) -> &'static str {
        match self {
            Self::BlankDesktop => "blank_desktop",
            Self::Editable => "editable",
            Self::SecureInput => "secure_input",
            Self::Window => "window",
            Self::Unknown => "unknown",
        }
    }

    /// Parse the canonical TS focus tag; unknown or malformed tags are `None`
    /// (callers must treat those as unknown and fail open).
    pub fn from_ts_kind(tag: &str) -> Option<Self> {
        match tag {
            "blank_desktop" => Some(Self::BlankDesktop),
            "editable" => Some(Self::Editable),
            "secure_input" => Some(Self::SecureInput),
            "window" => Some(Self::Window),
            "unknown" => Some(Self::Unknown),
            _ => None,
        }
    }
}

/// One foreground-focus observation. `focus_key` is an opaque identity (for
/// example an HWND value) used only to notice a switch between two blank-desktop
/// observations; `ime_composing` mirrors the TS focus field.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AmbientTypingFocus {
    pub kind: AmbientTypingFocusKind,
    pub focus_key: Option<u64>,
    pub ime_composing: bool,
}

impl AmbientTypingFocus {
    pub const fn blank_desktop(focus_key: u64) -> Self {
        Self { kind: AmbientTypingFocusKind::BlankDesktop, focus_key: Some(focus_key), ime_composing: false }
    }

    pub const fn unknown() -> Self {
        Self { kind: AmbientTypingFocusKind::Unknown, focus_key: None, ime_composing: false }
    }
}

/// Reset reasons aligned with the TS `AmbientTypingResetReason` union plus
/// the native-only `Disabled` reason used when the explicit gate is turned off.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AmbientTypingResetReason {
    Committed,
    Escape,
    IdleTimeout,
    FocusChange,
    EditableFocus,
    SecureInput,
    ImeComposition,
    Shortcut,
    UnsupportedKey,
    InvalidInput,
    Disabled,
}

impl AmbientTypingResetReason {
    /// Lower-case slug matching the TS reset reason spelling.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Committed => "committed",
            Self::Escape => "escape",
            Self::IdleTimeout => "idle-timeout",
            Self::FocusChange => "focus-change",
            Self::EditableFocus => "editable-focus",
            Self::SecureInput => "secure-input",
            Self::ImeComposition => "ime-composition",
            Self::Shortcut => "shortcut",
            Self::UnsupportedKey => "unsupported-key",
            Self::InvalidInput => "invalid-input",
            Self::Disabled => "disabled",
        }
    }
}

/// Route for one low-level keyboard event. `PassThrough` means the hook MUST
/// immediately return `CallNextHookEx` without swallowing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AmbientTypingRoute {
    Capture,
    PassThrough,
}

/// Deterministic result of feeding one observation to the gate. It is a plain
/// copy value and never allocates. `committed_chars` is the text-buffer length
/// handed to the TS launcher only for an admitted Enter commit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AmbientTypingOutcome {
    pub route: AmbientTypingRoute,
    pub reset_reason: Option<AmbientTypingResetReason>,
    pub truncated: bool,
    pub committed_chars: u32,
    pub buffered_chars: u32,
}

impl AmbientTypingOutcome {
    /// True only for the explicit blank-desktop path on an admissible key.
    pub const fn swallow(&self) -> bool {
        matches!(self.route, AmbientTypingRoute::Capture)
    }

    /// True for every unsafe/unknown/failed-open outcome. The hook caller must
    /// call `CallNextHookEx` and perform no swallowing.
    pub const fn call_next_hook_ex(&self) -> bool {
        !self.swallow()
    }
}

/// Modifier state for one key event. `win` is the TS `metaKey` equivalent.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct AmbientTypingModifiers {
    pub ctrl: bool,
    pub alt: bool,
    pub win: bool,
    pub shift: bool,
}

impl AmbientTypingModifiers {
    /// Ctrl/Alt/Win (either modifier key or flag) always means shortcut: fail open.
    pub const fn is_shortcut(&self) -> bool {
        self.ctrl || self.alt || self.win
    }
}

/// One keyboard observation as posed to this gate. Callers fill `injected` from
/// LLKHF_INJECTED / dwExtraInfo classification and `modifiers` from their
/// current physical modifier state; no input is captured from this struct.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AmbientTypingKeyEvent {
    /// Windows virtual key code.
    pub vk: u32,
    /// True for WM_KEYDOWN/WM_SYSKEYDOWN; key-up events never capture.
    pub is_key_down: bool,
    pub modifiers: AmbientTypingModifiers,
    /// Injected/synthetic input is never ambient physical typing.
    pub injected: bool,
    /// Per-key IME composition flag (TS AmbientTypingKeyEvent.imeComposing).
    pub ime_composing: bool,
}

impl AmbientTypingKeyEvent {
    /// Plain physical key-down with no modifiers and no IME/injection flags.
    pub const fn key_down(vk: u32) -> Self {
        Self {
            vk,
            is_key_down: true,
            modifiers: AmbientTypingModifiers { ctrl: false, alt: false, win: false, shift: false },
            injected: false,
            ime_composing: false,
        }
    }

    pub const fn key_up(vk: u32) -> Self {
        Self { is_key_down: false, ..Self::key_down(vk) }
    }
}

/// Classification of a virtual key for the ambient typing gate.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AmbientTypingKeyClass {
    Printable,
    Enter,
    Backspace,
    Escape,
    /// Harmless typography modifier keys (Shift/CapsLock): pass through, keep buffer.
    TypingModifier,
    /// Ctrl/Alt/Win modifier keys themselves: shortcut, fail open and reset.
    ShortcutModifier,
    Other,
}

/// Classify a Windows virtual-key code. Numpad/navigation/function/toggle keys,
/// `VK_PROCESSKEY` and all unknown codes fall into `Other` (never captured).
pub const fn classify_ambient_typing_key(vk: u32) -> AmbientTypingKeyClass {
    match vk {
        0x08 => AmbientTypingKeyClass::Backspace,
        0x0D => AmbientTypingKeyClass::Enter,
        0x1B => AmbientTypingKeyClass::Escape,
        // Shift, LShift, RShift, CapsLock
        0x10 | 0xA0 | 0xA1 | 0x14 => AmbientTypingKeyClass::TypingModifier,
        // Ctrl, Alt, LCtrl, RCtrl, LAlt, RAlt, LWin, RWin
        0x11 | 0x12 | 0xA2 | 0xA3 | 0xA4 | 0xA5 | 0x5B | 0x5C => {
            AmbientTypingKeyClass::ShortcutModifier
        }
        // Space, main-row digits, ASCII letters, US/OEM punctuation keys.
        0x20 | 0x30..=0x39 | 0x41..=0x5A | 0xBA..=0xC0 | 0xDB..=0xDF | 0xE2 => {
            AmbientTypingKeyClass::Printable
        }
        _ => AmbientTypingKeyClass::Other,
    }
}

/// Strict fail-closed eligibility predicate (enabled + blank desktop + no IME).
pub const fn ambient_typing_admissible(
    ambient_typing_enabled: bool,
    focus: Option<AmbientTypingFocus>,
    ime_composing: bool,
) -> bool {
    if !ambient_typing_enabled || ime_composing {
        return false;
    }
    match focus {
        Some(focus) => matches!(focus.kind, AmbientTypingFocusKind::BlankDesktop) && !focus.ime_composing,
        None => false,
    }
}

/// Allocation-free admission gate and local capture-buffer state.
///
/// Only callers that have an explicit `ambient_typing_enabled = true` setting
/// plus fresh foreground-focus/IME observations should ask it about key events.
/// Every non-admissible path returns `PassThrough` with a reset and zero swallow.
#[derive(Clone, Debug)]
pub struct AmbientTypingGate {
    ambient_typing_enabled: bool,
    focus: Option<AmbientTypingFocus>,
    ime_composing: bool,
    capturing: bool,
    buffered_chars: u32,
    last_activity_ms: u64,
    max_buffer_chars: u32,
    idle_timeout_ms: u64,
}

impl AmbientTypingGate {
    /// Create a gate with default limits. Disabled unless the caller passes true.
    pub const fn new(ambient_typing_enabled: bool) -> Self {
        Self {
            ambient_typing_enabled,
            focus: None,
            ime_composing: false,
            capturing: false,
            buffered_chars: 0,
            last_activity_ms: 0,
            max_buffer_chars: AMBIENT_TYPING_DEFAULT_MAX_BUFFER_CHARS,
            idle_timeout_ms: AMBIENT_TYPING_DEFAULT_IDLE_MS,
        }
    }

    /// Create a gate with explicit positive limits (zero limits are clamped to 1).
    pub const fn with_limits(
        ambient_typing_enabled: bool,
        max_buffer_chars: u32,
        idle_timeout_ms: u64,
    ) -> Self {
        Self {
            ambient_typing_enabled,
            focus: None,
            ime_composing: false,
            capturing: false,
            buffered_chars: 0,
            last_activity_ms: 0,
            max_buffer_chars: if max_buffer_chars == 0 { 1 } else { max_buffer_chars },
            idle_timeout_ms: if idle_timeout_ms == 0 { 1 } else { idle_timeout_ms },
        }
    }

    pub const fn ambient_typing_enabled(&self) -> bool {
        self.ambient_typing_enabled
    }

    pub const fn focus(&self) -> Option<AmbientTypingFocus> {
        self.focus
    }

    pub const fn ime_composing(&self) -> bool {
        self.ime_composing
    }

    pub const fn capturing(&self) -> bool {
        self.capturing
    }

    pub const fn buffered_chars(&self) -> u32 {
        self.buffered_chars
    }

    pub const fn max_buffer_chars(&self) -> u32 {
        self.max_buffer_chars
    }

    pub const fn idle_timeout_ms(&self) -> u64 {
        self.idle_timeout_ms
    }

    const fn pass_through(&self, reset_reason: Option<AmbientTypingResetReason>) -> AmbientTypingOutcome {
        AmbientTypingOutcome {
            route: AmbientTypingRoute::PassThrough,
            reset_reason,
            truncated: false,
            committed_chars: 0,
            buffered_chars: self.buffered_chars,
        }
    }

    const fn capture(
        &self,
        committed_chars: u32,
        truncated: bool,
        reset_reason: Option<AmbientTypingResetReason>,
    ) -> AmbientTypingOutcome {
        AmbientTypingOutcome {
            route: AmbientTypingRoute::Capture,
            reset_reason,
            truncated,
            committed_chars,
            buffered_chars: self.buffered_chars,
        }
    }

    fn reset_session(&mut self, reason: AmbientTypingResetReason) -> Option<AmbientTypingResetReason> {
        let was_active = self.capturing || self.buffered_chars > 0;
        self.capturing = false;
        self.buffered_chars = 0;
        self.last_activity_ms = 0;
        if was_active { Some(reason) } else { None }
    }

    fn expire_idle(&mut self, now_ms: u64) -> Option<AmbientTypingResetReason> {
        if self.capturing && now_ms.saturating_sub(self.last_activity_ms) >= self.idle_timeout_ms {
            self.reset_session(AmbientTypingResetReason::IdleTimeout)
        } else {
            None
        }
    }

    /// Strict current eligibility (same predicate as `ambient_typing_admissible`).
    pub const fn is_admissible(&self) -> bool {
        ambient_typing_admissible(self.ambient_typing_enabled, self.focus, self.ime_composing)
    }

    /// Explicit enable toggle. Disabling resets any buffer (fail-open). Enabling
    /// requires fresh focus information, so stale pre-enable focus cannot admit.
    pub fn set_enabled(&mut self, enabled: bool) -> AmbientTypingOutcome {
        if enabled == self.ambient_typing_enabled {
            return self.pass_through(None);
        }
        self.ambient_typing_enabled = enabled;
        self.focus = None;
        self.ime_composing = false;
        let reason = self.reset_session(AmbientTypingResetReason::Disabled);
        self.pass_through(reason)
    }

    /// Update the foreground focus observation. Non-blank/unknown/IME/switch
    /// resets the capture buffer; return is always a zero-swallow pass-through.
    pub fn set_focus(&mut self, focus: Option<AmbientTypingFocus>) -> AmbientTypingOutcome {
        let previous = self.focus;
        self.focus = focus;
        self.ime_composing = focus.map(|f| f.ime_composing).unwrap_or(false);
        let reason = match focus {
            Some(f) if f.ime_composing => Some(AmbientTypingResetReason::ImeComposition),
            Some(f) => match f.kind {
                AmbientTypingFocusKind::BlankDesktop => {
                    let same_blank = matches!(previous, Some(p) if p.kind == AmbientTypingFocusKind::BlankDesktop
                        && p.focus_key == f.focus_key
                        && p.focus_key.is_some());
                    if same_blank { None } else { Some(AmbientTypingResetReason::FocusChange) }
                }
                AmbientTypingFocusKind::Editable => Some(AmbientTypingResetReason::EditableFocus),
                AmbientTypingFocusKind::SecureInput => Some(AmbientTypingResetReason::SecureInput),
                AmbientTypingFocusKind::Window | AmbientTypingFocusKind::Unknown => {
                    Some(AmbientTypingResetReason::FocusChange)
                }
            },
            None => Some(AmbientTypingResetReason::FocusChange),
        };
        let reset = reason.and_then(|why| self.reset_session(why));
        self.pass_through(reset)
    }

    /// Update IME composition state; an active composition always resets and
    /// passes the key through.
    pub fn set_ime_composition(&mut self, active: bool) -> AmbientTypingOutcome {
        self.ime_composing = active;
        let reason = if active { self.reset_session(AmbientTypingResetReason::ImeComposition) } else { None };
        self.pass_through(reason)
    }

    /// Periodic idle expiry hook; returns pass-through and resets once idle.
    pub fn expire(&mut self, now_ms: u64) -> AmbientTypingOutcome {
        let reason = self.expire_idle(now_ms);
        self.pass_through(reason)
    }

    /// Deliberate fail-open reset (for a kill-switch or hook watchdog): always
    /// returns PassThrough and clears the local capture buffer immediately.
    pub fn fail_open_reset(&mut self) -> AmbientTypingOutcome {
        let reason = self.reset_session(AmbientTypingResetReason::InvalidInput);
        self.pass_through(reason)
    }

    /// Feed one key observation. Returns PassThrough for every unsafe, unknown,
    /// shortcut, IME, injection, focus-ineligible or boundary-invalid path; those
    /// paths also immediately reset the local buffer. Only ordinary printable
    /// keys on an explicitly enabled blank desktop (plus Backspace edit / Enter
    /// commit when a buffer exists) may return Capture.
    pub fn on_key(&mut self, event: AmbientTypingKeyEvent, now_ms: u64) -> AmbientTypingOutcome {
        let prior = self.expire_idle(now_ms);
        if !self.ambient_typing_enabled {
            let reset = self.reset_session(AmbientTypingResetReason::Disabled).or(prior);
            return self.pass_through(reset);
        }
        if !event.is_key_down {
            // Key-up never captures and never mutates the buffered session.
            return self.pass_through(prior);
        }
        if event.injected {
            let reset = self.reset_session(AmbientTypingResetReason::InvalidInput).or(prior);
            return self.pass_through(reset);
        }
        if event.ime_composing {
            self.ime_composing = true;
        }
        if self.ime_composing {
            let reset = self.reset_session(AmbientTypingResetReason::ImeComposition).or(prior);
            return self.pass_through(reset);
        }
        if !self.is_focus_eligible() {
            let reason = match self.focus.map(|f| f.kind) {
                Some(AmbientTypingFocusKind::Editable) => AmbientTypingResetReason::EditableFocus,
                Some(AmbientTypingFocusKind::SecureInput) => AmbientTypingResetReason::SecureInput,
                _ => AmbientTypingResetReason::FocusChange,
            };
            let reset = self.reset_session(reason).or(prior);
            return self.pass_through(reset);
        }
        if event.modifiers.is_shortcut() {
            let reset = self.reset_session(AmbientTypingResetReason::Shortcut).or(prior);
            return self.pass_through(reset);
        }
        match classify_ambient_typing_key(event.vk) {
            AmbientTypingKeyClass::Escape => {
                let reset = self.reset_session(AmbientTypingResetReason::Escape).or(prior);
                self.pass_through(reset)
            }
            AmbientTypingKeyClass::Enter => {
                if self.capturing && self.buffered_chars > 0 {
                    let committed = self.buffered_chars;
                    self.buffered_chars = 0;
                    self.capturing = false;
                    self.last_activity_ms = 0;
                    self.capture(committed, false, Some(AmbientTypingResetReason::Committed))
                } else {
                    self.pass_through(prior)
                }
            }
            AmbientTypingKeyClass::Backspace => {
                if self.capturing && self.buffered_chars > 0 {
                    self.buffered_chars -= 1;
                    if self.buffered_chars == 0 {
                        self.capturing = false;
                    }
                    self.last_activity_ms = now_ms;
                    self.capture(0, false, prior)
                } else {
                    self.pass_through(prior)
                }
            }
            AmbientTypingKeyClass::TypingModifier => self.pass_through(prior),
            AmbientTypingKeyClass::ShortcutModifier => {
                let reset = self.reset_session(AmbientTypingResetReason::Shortcut).or(prior);
                self.pass_through(reset)
            }
            AmbientTypingKeyClass::Printable => {
                if !self.capturing {
                    self.capturing = true;
                }
                let truncated = self.buffered_chars >= self.max_buffer_chars;
                if !truncated {
                    self.buffered_chars = self.buffered_chars.saturating_add(1);
                }
                self.last_activity_ms = now_ms;
                self.capture(0, truncated, prior)
            }
            AmbientTypingKeyClass::Other => {
                let reason = if event.vk == VK_PROCESS_KEY {
                    AmbientTypingResetReason::ImeComposition
                } else {
                    AmbientTypingResetReason::UnsupportedKey
                };
                let reset = self.reset_session(reason).or(prior);
                self.pass_through(reset)
            }
        }
    }

    const fn is_focus_eligible(&self) -> bool {
        match self.focus {
            Some(f) => matches!(f.kind, AmbientTypingFocusKind::BlankDesktop) && !f.ime_composing,
            None => false,
        }
    }
}


// ---- Round94: lock-free runtime control-plane state -----------------------

const FOCUS_CODE_NONE: u8 = 0;
const FOCUS_CODE_BLANK: u8 = 1;
const FOCUS_CODE_EDITABLE: u8 = 2;
const FOCUS_CODE_SECURE: u8 = 3;
const FOCUS_CODE_WINDOW: u8 = 4;
const FOCUS_CODE_UNKNOWN: u8 = 5;

/// Explicit native startup config env. Absent/false/anything-else means the
/// gate stays disabled; `NEWTYPE_AMBIENT_TYPING_ENABLED=1|true|yes|on` opts in.
pub const AMBIENT_TYPING_ENABLED_ENV: &str = "NEWTYPE_AMBIENT_TYPING_ENABLED";

/// IPC request body for `layer1.ambientTyping.setEnabled`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AmbientTypingSetEnabledRequest {
    pub enabled: bool,
}

/// IPC focus-summary feed for `layer1.ambientTyping.setFocus`. Mirrors the TS
/// `AmbientDesktopFocus` shape (`kind`, optional `focusKey`, `imeComposing`).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AmbientTypingFocusSummary {
    pub kind: AmbientTypingFocusKind,
    #[serde(default)]
    pub focus_key: Option<u64>,
    #[serde(default)]
    pub ime_composing: bool,
}

impl AmbientTypingFocusSummary {
    pub const fn to_focus(&self) -> AmbientTypingFocus {
        AmbientTypingFocus {
            kind: self.kind,
            focus_key: self.focus_key,
            ime_composing: self.ime_composing,
        }
    }
}

const fn focus_code(kind: AmbientTypingFocusKind) -> u8 {
    match kind {
        AmbientTypingFocusKind::BlankDesktop => FOCUS_CODE_BLANK,
        AmbientTypingFocusKind::Editable => FOCUS_CODE_EDITABLE,
        AmbientTypingFocusKind::SecureInput => FOCUS_CODE_SECURE,
        AmbientTypingFocusKind::Window => FOCUS_CODE_WINDOW,
        AmbientTypingFocusKind::Unknown => FOCUS_CODE_UNKNOWN,
    }
}

const fn focus_kind_from_code(code: u8) -> Option<AmbientTypingFocusKind> {
    match code {
        FOCUS_CODE_BLANK => Some(AmbientTypingFocusKind::BlankDesktop),
        FOCUS_CODE_EDITABLE => Some(AmbientTypingFocusKind::Editable),
        FOCUS_CODE_SECURE => Some(AmbientTypingFocusKind::SecureInput),
        FOCUS_CODE_WINDOW => Some(AmbientTypingFocusKind::Window),
        FOCUS_CODE_UNKNOWN => Some(AmbientTypingFocusKind::Unknown),
        _ => None,
    }
}

/// Parse the explicit `NEWTYPE_AMBIENT_TYPING_ENABLED` value. Only an explicit
/// truthy setting opts in; absent, empty or anything else fails closed to false.
pub fn parse_ambient_typing_enabled_env(raw: Option<&str>) -> bool {
    match raw.map(str::trim) {
        Some(value) if value.eq_ignore_ascii_case("1")
            || value.eq_ignore_ascii_case("true")
            || value.eq_ignore_ascii_case("yes")
            || value.eq_ignore_ascii_case("on") => true,
        _ => false,
    }
}

/// Process-wide lock-free gate state used by the IPC control plane and the
/// low-level keyboard hook. All fields are atomics: reads/writes from the hook
/// path are allocation-free, lock-free and never block.
pub struct AmbientTypingRuntime {
    enabled: AtomicBool,
    focus_kind: AtomicU8,
    focus_key_present: AtomicBool,
    focus_key: AtomicU64,
    ime_composing: AtomicBool,
    capturing: AtomicBool,
    buffered_chars: AtomicU32,
    last_activity_ms: AtomicU64,
}

impl AmbientTypingRuntime {
    pub const fn new() -> Self {
        Self {
            enabled: AtomicBool::new(false),
            focus_kind: AtomicU8::new(FOCUS_CODE_NONE),
            focus_key_present: AtomicBool::new(false),
            focus_key: AtomicU64::new(0),
            ime_composing: AtomicBool::new(false),
            capturing: AtomicBool::new(false),
            buffered_chars: AtomicU32::new(0),
            last_activity_ms: AtomicU64::new(0),
        }
    }

    #[inline]
    pub fn ambient_typing_enabled(&self) -> bool {
        self.enabled.load(Ordering::Acquire)
    }

    /// True only when enabled AND the latest focus summary is a non-IME
    /// blank desktop. This is the single fast predicate the hook uses.
    #[inline]
    pub fn ambient_typing_armed(&self) -> bool {
        self.enabled.load(Ordering::Acquire)
            && self.focus_kind.load(Ordering::Acquire) == FOCUS_CODE_BLANK
            && !self.ime_composing.load(Ordering::Acquire)
    }

    pub fn ime_composing(&self) -> bool {
        self.ime_composing.load(Ordering::Acquire)
    }

    pub fn capturing(&self) -> bool {
        self.capturing.load(Ordering::Acquire)
    }

    pub fn buffered_chars(&self) -> u32 {
        self.buffered_chars.load(Ordering::Acquire)
    }

    pub fn focus(&self) -> Option<AmbientTypingFocus> {
        let kind = focus_kind_from_code(self.focus_kind.load(Ordering::Acquire))?;
        let focus_key = if self.focus_key_present.load(Ordering::Acquire) {
            Some(self.focus_key.load(Ordering::Acquire))
        } else {
            None
        };
        Some(AmbientTypingFocus { kind, focus_key, ime_composing: self.ime_composing() })
    }

    /// Snapshot for `layer1.ambientTyping.status`.
    pub fn status(&self) -> crate::protocol::AmbientTypingStatus {
        crate::protocol::AmbientTypingStatus {
            enabled: self.ambient_typing_enabled(),
            armed: self.ambient_typing_armed(),
            focus_kind: focus_kind_from_code(self.focus_kind.load(Ordering::Acquire)),
            focus_key: if self.focus_key_present.load(Ordering::Acquire) {
                Some(self.focus_key.load(Ordering::Acquire))
            } else {
                None
            },
            ime_composing: self.ime_composing(),
            capturing: self.capturing(),
            buffered_chars: self.buffered_chars(),
        }
    }

    fn clear_focus(&self) {
        self.focus_kind.store(FOCUS_CODE_NONE, Ordering::SeqCst);
        self.focus_key_present.store(false, Ordering::SeqCst);
        self.focus_key.store(0, Ordering::SeqCst);
    }

    fn pass_through_outcome(&self, reset_reason: Option<AmbientTypingResetReason>) -> AmbientTypingOutcome {
        AmbientTypingOutcome {
            route: AmbientTypingRoute::PassThrough,
            reset_reason,
            truncated: false,
            committed_chars: 0,
            buffered_chars: self.buffered_chars.load(Ordering::SeqCst),
        }
    }

    fn capture_outcome(
        &self,
        committed_chars: u32,
        truncated: bool,
        reset_reason: Option<AmbientTypingResetReason>,
    ) -> AmbientTypingOutcome {
        AmbientTypingOutcome {
            route: AmbientTypingRoute::Capture,
            reset_reason,
            truncated,
            committed_chars,
            buffered_chars: self.buffered_chars.load(Ordering::SeqCst),
        }
    }

    fn reset_session(&self, reason: AmbientTypingResetReason) -> Option<AmbientTypingResetReason> {
        let was_capturing = self.capturing.swap(false, Ordering::AcqRel);
        let buffered = self.buffered_chars.swap(0, Ordering::AcqRel);
        self.last_activity_ms.store(0, Ordering::Release);
        if was_capturing || buffered > 0 { Some(reason) } else { None }
    }

    fn expire_idle(&self, now_ms: u64) -> Option<AmbientTypingResetReason> {
        if self.capturing.load(Ordering::Acquire) {
            let last = self.last_activity_ms.load(Ordering::Acquire);
            if now_ms.saturating_sub(last) >= AMBIENT_TYPING_DEFAULT_IDLE_MS {
                return self.reset_session(AmbientTypingResetReason::IdleTimeout);
            }
        }
        None
    }

    /// Run selected startup config; always clears focus and buffer, so env
    /// opt-in still needs a fresh focus summary before any key is admitted.
    fn reset_configuration(&self, enabled: bool) {
        self.enabled.store(enabled, Ordering::SeqCst);
        self.clear_focus();
        self.ime_composing.store(false, Ordering::SeqCst);
        let _ = self.reset_session(AmbientTypingResetReason::Disabled);
    }

    /// Toggle at runtime without restarting. Disabling resets the buffer; any
    /// transition clears stale focus so execution requires fresh feed data.
    pub fn set_enabled(&self, enabled: bool) -> AmbientTypingOutcome {
        if self.enabled.load(Ordering::SeqCst) == enabled {
            return self.pass_through_outcome(None);
        }
        self.enabled.store(enabled, Ordering::SeqCst);
        self.clear_focus();
        self.ime_composing.store(false, Ordering::SeqCst);
        let reason = self.reset_session(AmbientTypingResetReason::Disabled);
        self.pass_through_outcome(reason)
    }

    /// Feed foreground focus summary. Non-blank/unknown/IME/switch resets buffer.
    pub fn set_focus(&self, focus: Option<AmbientTypingFocus>) -> AmbientTypingOutcome {
        let previous_kind = self.focus_kind.load(Ordering::SeqCst);
        let previous_key = self.focus_key.load(Ordering::SeqCst);
        let previous_has_key = self.focus_key_present.load(Ordering::SeqCst);
        let new_kind = focus.map(|f| f.kind);
        let new_key = focus.and_then(|f| f.focus_key);
        let new_ime = focus.map(|f| f.ime_composing).unwrap_or(false);
        match new_kind {
            Some(kind) => {
                self.focus_kind.store(focus_code(kind), Ordering::SeqCst);
                self.focus_key.store(new_key.unwrap_or(0), Ordering::SeqCst);
                self.focus_key_present.store(new_key.is_some(), Ordering::SeqCst);
            }
            None => self.clear_focus(),
        }
        self.ime_composing.store(new_ime, Ordering::SeqCst);
        let reason = match new_kind {
            Some(_) if new_ime => Some(AmbientTypingResetReason::ImeComposition),
            Some(AmbientTypingFocusKind::BlankDesktop) => {
                let same_blank = previous_kind == FOCUS_CODE_BLANK
                    && previous_has_key
                    && new_key.is_some()
                    && previous_key == new_key.unwrap_or(u64::MAX);
                if same_blank { None } else { Some(AmbientTypingResetReason::FocusChange) }
            }
            Some(AmbientTypingFocusKind::Editable) => Some(AmbientTypingResetReason::EditableFocus),
            Some(AmbientTypingFocusKind::SecureInput) => Some(AmbientTypingResetReason::SecureInput),
            Some(AmbientTypingFocusKind::Window) | Some(AmbientTypingFocusKind::Unknown) => {
                Some(AmbientTypingResetReason::FocusChange)
            }
            None => Some(AmbientTypingResetReason::FocusChange),
        };
        let reset = reason.and_then(|why| self.reset_session(why));
        self.pass_through_outcome(reset)
    }

    pub fn set_ime_composition(&self, active: bool) -> AmbientTypingOutcome {
        self.ime_composing.store(active, Ordering::SeqCst);
        let reason = if active {
            self.reset_session(AmbientTypingResetReason::ImeComposition)
        } else {
            None
        };
        self.pass_through_outcome(reason)
    }

    pub fn expire(&self, now_ms: u64) -> AmbientTypingOutcome {
        let reason = self.expire_idle(now_ms);
        self.pass_through_outcome(reason)
    }

    /// Deliberate fail-open reset for forced pass-through (watchdog/kill-switch).
    pub fn fail_open_reset(&self) -> AmbientTypingOutcome {
        let reason = self.reset_session(AmbientTypingResetReason::InvalidInput);
        self.pass_through_outcome(reason)
    }

    /// Malformed config/RPC fail-closed: disable, forget focus, clear buffer.
    pub fn fail_closed_configuration(&self) -> AmbientTypingOutcome {
        self.enabled.store(false, Ordering::SeqCst);
        self.clear_focus();
        self.ime_composing.store(false, Ordering::SeqCst);
        let reason = self.reset_session(AmbientTypingResetReason::InvalidInput);
        self.pass_through_outcome(reason)
    }

    /// Lock-free hook-decision path. Mirrors `AmbientTypingGate::on_key`; all
    /// unsafe paths return PassThrough and reset the buffered session immediately.
    pub fn handle_key(&self, event: AmbientTypingKeyEvent, now_ms: u64) -> AmbientTypingOutcome {
        let prior = self.expire_idle(now_ms);
        if !self.enabled.load(Ordering::Acquire) {
            let reset = self.reset_session(AmbientTypingResetReason::Disabled).or(prior);
            return self.pass_through_outcome(reset);
        }
        if !event.is_key_down {
            return self.pass_through_outcome(prior);
        }
        if event.injected {
            let reset = self.reset_session(AmbientTypingResetReason::InvalidInput).or(prior);
            return self.pass_through_outcome(reset);
        }
        if event.ime_composing {
            self.ime_composing.store(true, Ordering::SeqCst);
        }
        if self.ime_composing.load(Ordering::Acquire) {
            let reset = self.reset_session(AmbientTypingResetReason::ImeComposition).or(prior);
            return self.pass_through_outcome(reset);
        }
        let focus_code_now = self.focus_kind.load(Ordering::Acquire);
        if focus_code_now != FOCUS_CODE_BLANK {
            let reason = match focus_code_now {
                FOCUS_CODE_EDITABLE => AmbientTypingResetReason::EditableFocus,
                FOCUS_CODE_SECURE => AmbientTypingResetReason::SecureInput,
                _ => AmbientTypingResetReason::FocusChange,
            };
            let reset = self.reset_session(reason).or(prior);
            return self.pass_through_outcome(reset);
        }
        if event.modifiers.is_shortcut() {
            let reset = self.reset_session(AmbientTypingResetReason::Shortcut).or(prior);
            return self.pass_through_outcome(reset);
        }
        match classify_ambient_typing_key(event.vk) {
            AmbientTypingKeyClass::Escape => {
                let reset = self.reset_session(AmbientTypingResetReason::Escape).or(prior);
                self.pass_through_outcome(reset)
            }
            AmbientTypingKeyClass::Enter => {
                let capturing = self.capturing.load(Ordering::Acquire);
                let buffered = self.buffered_chars.load(Ordering::Acquire);
                if capturing && buffered > 0 {
                    self.capturing.store(false, Ordering::SeqCst);
                    self.buffered_chars.store(0, Ordering::SeqCst);
                    self.last_activity_ms.store(0, Ordering::SeqCst);
                    self.capture_outcome(buffered, false, Some(AmbientTypingResetReason::Committed))
                } else {
                    self.pass_through_outcome(prior)
                }
            }
            AmbientTypingKeyClass::Backspace => {
                let capturing = self.capturing.load(Ordering::Acquire);
                let buffered = self.buffered_chars.load(Ordering::Acquire);
                if capturing && buffered > 0 {
                    let next = buffered - 1;
                    self.buffered_chars.store(next, Ordering::SeqCst);
                    if next == 0 {
                        self.capturing.store(false, Ordering::SeqCst);
                    }
                    self.last_activity_ms.store(now_ms, Ordering::SeqCst);
                    self.capture_outcome(0, false, prior)
                } else {
                    self.pass_through_outcome(prior)
                }
            }
            AmbientTypingKeyClass::TypingModifier => self.pass_through_outcome(prior),
            AmbientTypingKeyClass::ShortcutModifier => {
                let reset = self.reset_session(AmbientTypingResetReason::Shortcut).or(prior);
                self.pass_through_outcome(reset)
            }
            AmbientTypingKeyClass::Printable => {
                self.capturing.store(true, Ordering::SeqCst);
                let buffered = self.buffered_chars.load(Ordering::Acquire);
                let truncated = buffered >= AMBIENT_TYPING_DEFAULT_MAX_BUFFER_CHARS;
                if !truncated {
                    self.buffered_chars.store(buffered.saturating_add(1), Ordering::SeqCst);
                }
                self.last_activity_ms.store(now_ms, Ordering::SeqCst);
                self.capture_outcome(0, truncated, prior)
            }
            AmbientTypingKeyClass::Other => {
                let reason = if event.vk == VK_PROCESS_KEY {
                    AmbientTypingResetReason::ImeComposition
                } else {
                    AmbientTypingResetReason::UnsupportedKey
                };
                let reset = self.reset_session(reason).or(prior);
                self.pass_through_outcome(reset)
            }
        }
    }
}

impl Default for AmbientTypingRuntime {
    fn default() -> Self { Self::new() }
}

static GLOBAL_AMBIENT_TYPING_RUNTIME: AmbientTypingRuntime = AmbientTypingRuntime::new();

/// Process-wide control-plane state shared by IPC handlers and the WH_KEYBOARD_LL hook.
pub fn runtime() -> &'static AmbientTypingRuntime {
    &GLOBAL_AMBIENT_TYPING_RUNTIME
}

/// Read the startup env exactly once at daemon start and reset runtime state.
/// Returns the parsed explicit enable flag. Default (unset/anything else) is false.
pub fn initialize_runtime_from_env() -> bool {
    let raw = std::env::var(AMBIENT_TYPING_ENABLED_ENV).ok();
    let enabled = parse_ambient_typing_enabled_env(raw.as_deref());
    runtime().reset_configuration(enabled);
    enabled
}



// ---- Round97: pure desktop focus signal classifier -------------------------

/// Longest class name accepted by `normalize_ambient_focus_window_class` (bytes).
pub const AMBIENT_FOCUS_MAX_CLASS_NAME_BYTES: usize = 256;

/// Normalized window-class identifier used by the pure ambient-focus classifier.
/// Names are handled case-insensitively; truncations/unknown/empty/control-bearing
/// strings normalize to `Unknown` so they can never satisfy the blank-desktop gate.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AmbientFocusWindowClass {
    Unknown,
    Progman,
    WorkerW,
    ShellDllDefView,
    SysListView32,
    Edit,
    RichEdit,
    TextBox,
    UwpTextInput,
    WebViewTextInput,
    OtherWindow,
}

impl AmbientFocusWindowClass {
    /// True for the explicit desktop-shell chain classes.
    pub const fn is_blank_shell_class(self) -> bool {
        matches!(self, Self::Progman | Self::WorkerW | Self::ShellDllDefView | Self::SysListView32)
    }

    /// True when the class itself denotes an editable/text-input surface.
    pub const fn is_text_input_class(self) -> bool {
        matches!(self, Self::Edit | Self::RichEdit | Self::TextBox | Self::UwpTextInput | Self::WebViewTextInput)
    }
}

impl Default for AmbientFocusWindowClass {
    fn default() -> Self { Self::Unknown }
}

fn starts_with_ascii_ignore_case(value: &str, prefix: &[u8]) -> bool {
    value.len() >= prefix.len() && value.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix)
}

/// Normalize a raw Win32 class name into a zero-allocation identifier. Trims
/// whitespace, rejects empty/overlong/control-bearing strings, is case-insensitive
/// and only accepts exact known names (RichEdit* accepts the versioned prefix).
/// Unrecognized or truncated names fail closed to `Unknown`, never `Edit`/`Progman`.
pub fn normalize_ambient_focus_window_class(raw: &str) -> AmbientFocusWindowClass {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > AMBIENT_FOCUS_MAX_CLASS_NAME_BYTES
        || trimmed.chars().any(|ch| ch.is_control())
    {
        return AmbientFocusWindowClass::Unknown;
    }
    if trimmed.eq_ignore_ascii_case("Progman") {
        return AmbientFocusWindowClass::Progman;
    }
    if trimmed.eq_ignore_ascii_case("WorkerW") {
        return AmbientFocusWindowClass::WorkerW;
    }
    if trimmed.eq_ignore_ascii_case("SHELLDLL_DefView") {
        return AmbientFocusWindowClass::ShellDllDefView;
    }
    if trimmed.eq_ignore_ascii_case("SysListView32") {
        return AmbientFocusWindowClass::SysListView32;
    }
    if trimmed.eq_ignore_ascii_case("Edit") {
        return AmbientFocusWindowClass::Edit;
    }
    if starts_with_ascii_ignore_case(trimmed, b"RichEdit") {
        return AmbientFocusWindowClass::RichEdit;
    }
    if trimmed.eq_ignore_ascii_case("TextBox") {
        return AmbientFocusWindowClass::TextBox;
    }
    if trimmed.eq_ignore_ascii_case("Windows.UI.Core.CoreWindow") {
        return AmbientFocusWindowClass::UwpTextInput;
    }
    if trimmed.eq_ignore_ascii_case("Chrome_WidgetWin_0")
        || trimmed.eq_ignore_ascii_case("Chrome_WidgetWin_1")
        || trimmed.eq_ignore_ascii_case("Chrome_RenderWidgetHostHWND")
        || trimmed.eq_ignore_ascii_case("EdgeWebView")
    {
        return AmbientFocusWindowClass::WebViewTextInput;
    }
    // A small explicit ordinary-window allowlist proves the Window branch without
    // turning arbitrary unknown strings into a positive Window classification.
    if trimmed.eq_ignore_ascii_case("Notepad")
        || trimmed.eq_ignore_ascii_case("ApplicationFrameWindow")
        || trimmed.eq_ignore_ascii_case("Shell_TrayWnd")
        || trimmed.eq_ignore_ascii_case("#32770")
    {
        return AmbientFocusWindowClass::OtherWindow;
    }
    AmbientFocusWindowClass::Unknown
}

/// Pure focus/security/IME signals gathered by the caller (no Win32 I/O here).
/// All fields are Copy scalars/enums; no strings, heap, locks or calls are needed
/// by `classify_ambient_focus_kind`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AmbientFocusSignals {
    /// Normalized class of the focus window itself.
    pub window_class: AmbientFocusWindowClass,
    /// Normalized class of its parent/container (Unknown when absent).
    pub parent_class: AmbientFocusWindowClass,
    /// Window style includes ES_PASSWORD (password edit).
    pub es_password: bool,
    /// Secure/credential/UAC/other secure-input signal detected.
    pub secure_input: bool,
    /// Focused control is an editable control (Edit/RichEdit*/TextBox/...).
    pub editable_control: bool,
    /// Focused surface is a UWP/WebView text-input surface.
    pub uwp_or_webview_text_input: bool,
    /// Explicitly confirmed blank desktop shell: Progman/WorkerW +
    /// SHELLDLL_DefView/SysListView32 topology, with no selected editable child.
    pub blank_desktop_shell: bool,
    /// A selected/focused editable child exists inside the shell window.
    pub selected_editable_child: bool,
    /// IME composition is currently active.
    pub ime_composing: bool,
}

impl Default for AmbientFocusSignals {
    fn default() -> Self {
        Self {
            window_class: AmbientFocusWindowClass::Unknown,
            parent_class: AmbientFocusWindowClass::Unknown,
            es_password: false,
            secure_input: false,
            editable_control: false,
            uwp_or_webview_text_input: false,
            blank_desktop_shell: false,
            selected_editable_child: false,
            ime_composing: false,
        }
    }
}

impl AmbientFocusSignals {
    /// Constructor for an explicitly confirmed blank shell pair; all safety flags
    /// default false, caller must still leave them false to classify BlankDesktop.
    pub const fn blank_shell(
        window_class: AmbientFocusWindowClass,
        parent_class: AmbientFocusWindowClass,
    ) -> Self {
        Self {
            window_class,
            parent_class,
            es_password: false,
            secure_input: false,
            editable_control: false,
            uwp_or_webview_text_input: false,
            blank_desktop_shell: true,
            selected_editable_child: false,
            ime_composing: false,
        }
    }
}

/// Pure fail-closed focus classifier. Only an explicitly confirmed blank-desktop
/// shell (recognized shell class chain + `blank_desktop_shell` + no selected
/// editable child) with no secure/ES_PASSWORD, no editable/UWP/WebView text input
/// and no IME composition may return `BlankDesktop`. Everything absent, unknown,
/// truncated or ambiguous returns a non-blank kind; secure input has highest
/// priority, then editable/text-input signals, and IME-only/non-blank shell/unknown
/// returns Unknown.
pub fn classify_ambient_focus_kind(signals: &AmbientFocusSignals) -> AmbientTypingFocusKind {
    if signals.secure_input || signals.es_password {
        return AmbientTypingFocusKind::SecureInput;
    }
    let class_is_text = signals.window_class.is_text_input_class()
        || signals.parent_class.is_text_input_class();
    if signals.editable_control
        || signals.uwp_or_webview_text_input
        || signals.selected_editable_child
        || class_is_text
    {
        return AmbientTypingFocusKind::Editable;
    }
    if signals.ime_composing {
        return AmbientTypingFocusKind::Unknown;
    }
    let shell_class = signals.window_class.is_blank_shell_class();
    let compatible_parent = matches!(
        signals.parent_class,
        AmbientFocusWindowClass::Unknown
            | AmbientFocusWindowClass::Progman
            | AmbientFocusWindowClass::WorkerW
            | AmbientFocusWindowClass::ShellDllDefView
            | AmbientFocusWindowClass::SysListView32
    );
    if signals.blank_desktop_shell && shell_class && compatible_parent {
        return AmbientTypingFocusKind::BlankDesktop;
    }
    match signals.window_class {
        AmbientFocusWindowClass::Unknown => AmbientTypingFocusKind::Unknown,
        _ => AmbientTypingFocusKind::Window,
    }
}

impl AmbientTypingRuntime {
    /// Feed raw pure focus signals into the live runtime. Reuses the existing
    /// `set_focus` transition exactly; the IPC wire shape is unchanged. Normalizes
    /// class identifiers into the focus kind, passes `ime_composing` through and
    /// keeps the optional focus-key identity for switch detection.
    pub fn set_focus_from_signals(
        &self,
        signals: &AmbientFocusSignals,
        focus_key: Option<u64>,
    ) -> AmbientTypingOutcome {
        let kind = classify_ambient_focus_kind(signals);
        self.set_focus(Some(AmbientTypingFocus {
            kind,
            focus_key,
            ime_composing: signals.ime_composing,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LETTER_A: u32 = 0x41;
    const LETTER_B: u32 = 0x42;
    const DIGIT_1: u32 = 0x31;
    const SPACE: u32 = 0x20;
    const OEM_PERIOD: u32 = 0xBE;
    const ENTER: u32 = 0x0D;
    const BACKSPACE: u32 = 0x08;
    const ESCAPE: u32 = 0x1B;
    const TAB: u32 = 0x09;
    const LEFT_ARROW: u32 = 0x25;
    const F1: u32 = 0x70;
    const VK_CONTROL: u32 = 0x11;
    const VK_ALT: u32 = 0x12;
    const VK_LWIN: u32 = 0x5B;
    const VK_SHIFT: u32 = 0x10;
    const VK_CAPITAL: u32 = 0x14;

    fn enabled_blank() -> AmbientTypingGate {
        let mut gate = AmbientTypingGate::new(true);
        let update = gate.set_focus(Some(AmbientTypingFocus::blank_desktop(11)));
        assert!(!update.swallow());
        gate
    }

    fn type_text(gate: &mut AmbientTypingGate, now: u64) {
        let out = gate.on_key(AmbientTypingKeyEvent::key_down(LETTER_A), now);
        assert!(out.swallow());
        let out = gate.on_key(AmbientTypingKeyEvent {
            vk: DIGIT_1, is_key_down: true,
            modifiers: AmbientTypingModifiers { shift: true, ..Default::default() },
            injected: false, ime_composing: false,
        }, now);
        assert!(out.swallow());
    }

    #[test]
    fn disabled_explicit_gate_is_zero_swallow_and_resets() {
        let mut gate = AmbientTypingGate::new(false);
        gate.set_focus(Some(AmbientTypingFocus::blank_desktop(1)));
        assert!(!gate.is_admissible());
        for vk in [LETTER_A, DIGIT_1, SPACE, OEM_PERIOD, ENTER, BACKSPACE] {
            let out = gate.on_key(AmbientTypingKeyEvent::key_down(vk), 10);
            assert!(!out.swallow());
            assert!(out.call_next_hook_ex());
            assert_eq!(out.route, AmbientTypingRoute::PassThrough);
            assert_eq!(gate.buffered_chars(), 0);
            assert!(!gate.capturing());
        }
    }

    #[test]
    fn only_blank_desktop_without_ime_is_admissible() {
        for kind in [AmbientTypingFocusKind::Editable, AmbientTypingFocusKind::SecureInput,
            AmbientTypingFocusKind::Window, AmbientTypingFocusKind::Unknown] {
            for enabled in [true, false] {
                let focus = AmbientTypingFocus { kind, focus_key: Some(7), ime_composing: false };
                assert!(!ambient_typing_admissible(enabled, Some(focus), false));
                assert!(!ambient_typing_admissible(enabled, None, false));
            }
        }
        let blank = AmbientTypingFocus::blank_desktop(7);
        assert!(ambient_typing_admissible(true, Some(blank), false));
        assert!(!ambient_typing_admissible(false, Some(blank), false));
        assert!(!ambient_typing_admissible(true, Some(blank), true));
        assert!(!ambient_typing_admissible(true, Some(AmbientTypingFocus { ime_composing: true, ..blank }), false));
        assert_eq!(AmbientTypingFocusKind::from_ts_kind("blank_desktop"), Some(AmbientTypingFocusKind::BlankDesktop));
        assert_eq!(AmbientTypingFocusKind::from_ts_kind("secure_input"), Some(AmbientTypingFocusKind::SecureInput));
        assert_eq!(AmbientTypingFocusKind::from_ts_kind("bogus"), None);
    }

    #[test]
    fn blank_desktop_captures_only_printable_keys_until_enter_commit() {
        let mut gate = enabled_blank();
        assert!(gate.is_admissible());
        type_text(&mut gate, 100);
        assert_eq!(gate.buffered_chars(), 2);
        assert!(gate.capturing());
        let space = gate.on_key(AmbientTypingKeyEvent::key_down(SPACE), 110);
        assert!(space.swallow());
        let punct = gate.on_key(AmbientTypingKeyEvent::key_down(OEM_PERIOD), 120);
        assert!(punct.swallow());
        assert_eq!(gate.buffered_chars(), 4);
        let commit = gate.on_key(AmbientTypingKeyEvent::key_down(ENTER), 130);
        assert!(commit.swallow());
        assert_eq!(commit.committed_chars, 4);
        assert_eq!(commit.reset_reason, Some(AmbientTypingResetReason::Committed));
        assert_eq!(commit.buffered_chars, 0);
        assert!(!gate.capturing());
        // Enter with no active capture and Backspace with empty buffer pass through.
        for vk in [ENTER, BACKSPACE] {
            let out = gate.on_key(AmbientTypingKeyEvent::key_down(vk), 140);
            assert!(!out.swallow());
            assert!(out.call_next_hook_ex());
        }
    }

    #[test]
    fn backspace_edits_captured_buffer_and_empty_buffer_passes_through() {
        let mut gate = enabled_blank();
        type_text(&mut gate, 1);
        let edit = gate.on_key(AmbientTypingKeyEvent::key_down(BACKSPACE), 2);
        assert!(edit.swallow());
        assert_eq!(gate.buffered_chars(), 1);
        let edit = gate.on_key(AmbientTypingKeyEvent::key_down(BACKSPACE), 3);
        assert!(edit.swallow());
        assert_eq!(gate.buffered_chars(), 0);
        assert!(!gate.capturing());
        let empty = gate.on_key(AmbientTypingKeyEvent::key_down(BACKSPACE), 4);
        assert!(!empty.swallow());
        assert!(empty.call_next_hook_ex());
    }

    #[test]
    fn editable_secure_window_and_unknown_focus_fail_open_and_reset_buffer() {
        let cases = [
            (AmbientTypingFocusKind::Editable, AmbientTypingResetReason::EditableFocus),
            (AmbientTypingFocusKind::SecureInput, AmbientTypingResetReason::SecureInput),
            (AmbientTypingFocusKind::Window, AmbientTypingResetReason::FocusChange),
            (AmbientTypingFocusKind::Unknown, AmbientTypingResetReason::FocusChange),
        ];
        for (kind, expected) in cases {
            let mut gate = enabled_blank();
            type_text(&mut gate, 1);
            let focus = AmbientTypingFocus { kind, focus_key: Some(2), ime_composing: false };
            let update = gate.set_focus(Some(focus));
            assert!(!update.swallow());
            assert_eq!(update.reset_reason, Some(expected));
            assert_eq!(gate.buffered_chars(), 0);
            assert!(!gate.capturing());
            let out = gate.on_key(AmbientTypingKeyEvent::key_down(LETTER_A), 2);
            assert!(!out.swallow());
            assert!(out.call_next_hook_ex());
            assert_eq!(gate.buffered_chars(), 0);
        }
        // Missing focus is unknown and never admits.
        let mut gate = enabled_blank();
        type_text(&mut gate, 1);
        let update = gate.set_focus(None);
        assert_eq!(update.reset_reason, Some(AmbientTypingResetReason::FocusChange));
        let out = gate.on_key(AmbientTypingKeyEvent::key_down(LETTER_A), 2);
        assert!(!out.swallow());
    }

    #[test]
    fn focus_switch_between_blank_targets_resets_but_same_target_preserves() {
        let mut gate = enabled_blank();
        type_text(&mut gate, 1);
        let same = gate.set_focus(Some(AmbientTypingFocus {
            kind: AmbientTypingFocusKind::BlankDesktop, focus_key: Some(11), ime_composing: false,
        }));
        assert_eq!(same.reset_reason, None);
        assert_eq!(gate.buffered_chars(), 2);
        let switched = gate.set_focus(Some(AmbientTypingFocus::blank_desktop(12)));
        assert_eq!(switched.reset_reason, Some(AmbientTypingResetReason::FocusChange));
        assert_eq!(gate.buffered_chars(), 0);
        // A blank observation with no stable focus key is not considered same.
        let mut gate = enabled_blank();
        type_text(&mut gate, 1);
        let unknown_key = gate.set_focus(Some(AmbientTypingFocus {
            kind: AmbientTypingFocusKind::BlankDesktop, focus_key: None, ime_composing: false,
        }));
        assert_eq!(unknown_key.reset_reason, Some(AmbientTypingResetReason::FocusChange));
    }

    #[test]
    fn ime_composition_focus_or_key_flag_resets_and_blocks_capture() {
        let mut gate = enabled_blank();
        type_text(&mut gate, 1);
        let active = gate.set_ime_composition(true);
        assert!(!active.swallow());
        assert_eq!(active.reset_reason, Some(AmbientTypingResetReason::ImeComposition));
        assert!(gate.ime_composing());
        for vk in [LETTER_A, DIGIT_1, SPACE] {
            let out = gate.on_key(AmbientTypingKeyEvent::key_down(vk), 2);
            assert!(!out.swallow());
            assert_eq!(gate.buffered_chars(), 0);
        }
        let off = gate.set_ime_composition(false);
        assert!(!off.swallow());
        assert!(!gate.ime_composing());
        assert!(gate.on_key(AmbientTypingKeyEvent::key_down(LETTER_A), 3).swallow());
        // Per-key IME flag behaves like active composition and resets immediately.
        let mut with_flag = AmbientTypingKeyEvent::key_down(LETTER_B);
        with_flag.ime_composing = true;
        let out = gate.on_key(with_flag, 4);
        assert!(!out.swallow());
        assert_eq!(out.reset_reason, Some(AmbientTypingResetReason::ImeComposition));
        assert_eq!(gate.buffered_chars(), 0);
        // Focus with ime_composing resets and blocks.
        let mut gate = enabled_blank();
        type_text(&mut gate, 1);
        let focus = gate.set_focus(Some(AmbientTypingFocus { ime_composing: true, ..AmbientTypingFocus::blank_desktop(11) }));
        assert_eq!(focus.reset_reason, Some(AmbientTypingResetReason::ImeComposition));
        assert!(!gate.on_key(AmbientTypingKeyEvent::key_down(LETTER_A), 2).swallow());
    }

    #[test]
    fn ctrl_alt_win_shortcuts_pass_through_and_reset_while_shift_typing_is_allowed() {
        for modifiers in [
            AmbientTypingModifiers { ctrl: true, ..Default::default() },
            AmbientTypingModifiers { alt: true, ..Default::default() },
            AmbientTypingModifiers { win: true, ..Default::default() },
            AmbientTypingModifiers { ctrl: true, alt: true, ..Default::default() },
        ] {
            let mut gate = enabled_blank();
            type_text(&mut gate, 1);
            let out = gate.on_key(AmbientTypingKeyEvent {
                vk: LETTER_A, is_key_down: true, modifiers, injected: false, ime_composing: false,
            }, 2);
            assert!(!out.swallow(), "shortcut must never swallow");
            assert!(out.call_next_hook_ex());
            assert_eq!(out.reset_reason, Some(AmbientTypingResetReason::Shortcut));
            assert_eq!(gate.buffered_chars(), 0);
            assert!(!gate.capturing());
        }
        // Shortcut modifier keys themselves also fail open and reset.
        for vk in [VK_CONTROL, VK_ALT, VK_LWIN] {
            let mut gate = enabled_blank();
            type_text(&mut gate, 1);
            let out = gate.on_key(AmbientTypingKeyEvent::key_down(vk), 2);
            assert!(!out.swallow());
            assert_eq!(out.reset_reason, Some(AmbientTypingResetReason::Shortcut));
            assert_eq!(gate.buffered_chars(), 0);
        }
        // Shift/CapsLock are harmless typography modifiers; uppercase input captures.
        let mut gate = enabled_blank();
        type_text(&mut gate, 1);
        let shift_down = gate.on_key(AmbientTypingKeyEvent::key_down(VK_SHIFT), 2);
        assert!(!shift_down.swallow());
        assert_eq!(gate.buffered_chars(), 2);
        let caps = gate.on_key(AmbientTypingKeyEvent::key_down(VK_CAPITAL), 3);
        assert!(!caps.swallow());
        assert_eq!(gate.buffered_chars(), 2);
        let uppercase = gate.on_key(AmbientTypingKeyEvent {
            vk: LETTER_A, is_key_down: true,
            modifiers: AmbientTypingModifiers { shift: true, ..Default::default() },
            injected: false, ime_composing: false,
        }, 4);
        assert!(uppercase.swallow());
        assert_eq!(gate.buffered_chars(), 3);
    }

    #[test]
    fn escape_unsupported_and_unknown_keys_are_zero_swallow_and_reset() {
        for vk in [ESCAPE, TAB, LEFT_ARROW, F1, VK_PROCESS_KEY, 0xE6, 0xFF, 0] {
            let mut gate = enabled_blank();
            type_text(&mut gate, 1);
            let out = gate.on_key(AmbientTypingKeyEvent::key_down(vk), 2);
            assert!(!out.swallow(), "vk {vk:#x} must not swallow");
            assert!(out.call_next_hook_ex());
            assert_eq!(gate.buffered_chars(), 0);
            assert!(!gate.capturing());
        }
        let mut gate = enabled_blank();
        type_text(&mut gate, 1);
        let esc = gate.on_key(AmbientTypingKeyEvent::key_down(ESCAPE), 2);
        assert_eq!(esc.reset_reason, Some(AmbientTypingResetReason::Escape));
        type_text(&mut gate, 3);
        let tab = gate.on_key(AmbientTypingKeyEvent::key_down(TAB), 4);
        assert_eq!(tab.reset_reason, Some(AmbientTypingResetReason::UnsupportedKey));
        // Escape on an already idle gate is pass-through, no reset reason.
        let idle_escape = gate.on_key(AmbientTypingKeyEvent::key_down(ESCAPE), 5);
        assert!(!idle_escape.swallow());
        assert_eq!(idle_escape.reset_reason, None);
    }

    #[test]
    fn injected_and_key_up_events_never_capture() {
        let mut gate = enabled_blank();
        type_text(&mut gate, 1);
        let injected = gate.on_key(AmbientTypingKeyEvent {
            vk: LETTER_A, is_key_down: true, modifiers: Default::default(),
            injected: true, ime_composing: false,
        }, 2);
        assert!(!injected.swallow());
        assert_eq!(injected.reset_reason, Some(AmbientTypingResetReason::InvalidInput));
        assert_eq!(gate.buffered_chars(), 0);
        // Key-up never captures, never mutates and never resets a buffered session.
        let mut gate = enabled_blank();
        type_text(&mut gate, 1);
        let up = gate.on_key(AmbientTypingKeyEvent::key_up(LETTER_A), 2);
        assert!(!up.swallow());
        assert!(up.call_next_hook_ex());
        assert_eq!(up.reset_reason, None);
        assert_eq!(gate.buffered_chars(), 2);
    }

    #[test]
    fn buffer_bound_truncates_without_swallow_regression() {
        let mut gate = AmbientTypingGate::with_limits(true, 1, 2000);
        gate.set_focus(Some(AmbientTypingFocus::blank_desktop(1)));
        let first = gate.on_key(AmbientTypingKeyEvent::key_down(LETTER_A), 1);
        assert!(first.swallow());
        assert!(!first.truncated);
        let second = gate.on_key(AmbientTypingKeyEvent::key_down(LETTER_B), 2);
        assert!(second.swallow());
        assert!(second.truncated);
        assert_eq!(gate.buffered_chars(), 1);
        // With a zero limit the constructor clamps to 1, never producing a
        // silent unbounded buffer or a panic.
        let mut one = AmbientTypingGate::with_limits(true, 0, 0);
        one.set_focus(Some(AmbientTypingFocus::blank_desktop(1)));
        assert_eq!(one.max_buffer_chars(), 1);
        assert_eq!(one.idle_timeout_ms(), 1);
        assert!(one.on_key(AmbientTypingKeyEvent::key_down(LETTER_A), 0).swallow());
        assert_eq!(one.buffered_chars(), 1);
    }

    #[test]
    fn idle_timeout_resets_local_buffer_on_boundary() {
        let mut gate = AmbientTypingGate::new(true);
        gate.set_focus(Some(AmbientTypingFocus::blank_desktop(1)));
        assert!(gate.on_key(AmbientTypingKeyEvent::key_down(LETTER_A), 1_000).swallow());
        let before = gate.on_key(AmbientTypingKeyEvent::key_up(LETTER_A), 2_999);
        assert_eq!(before.reset_reason, None);
        assert_eq!(gate.buffered_chars(), 1);
        // exactly at threshold: expire resets; the next key may start a new run
        let after = gate.on_key(AmbientTypingKeyEvent::key_down(LETTER_B), 3_000);
        assert!(after.swallow(), "a fresh printable key may start a new session after expiry");
        assert_eq!(after.reset_reason, Some(AmbientTypingResetReason::IdleTimeout));
        assert_eq!(gate.buffered_chars(), 1);
        // a backwards clock never opens the idle gate
        let mut gate = enabled_blank();
        type_text(&mut gate, 1_000);
        let backwards = gate.expire(500);
        assert_eq!(backwards.reset_reason, None);
        assert_eq!(gate.buffered_chars(), 2);
    }

    #[test]
    fn enable_disable_resets_buffer_and_requires_fresh_focus() {
        let mut gate = AmbientTypingGate::new(true);
        gate.set_focus(Some(AmbientTypingFocus::blank_desktop(1)));
        assert!(gate.on_key(AmbientTypingKeyEvent::key_down(LETTER_A), 1).swallow());
        let off = gate.set_enabled(false);
        assert_eq!(off.reset_reason, Some(AmbientTypingResetReason::Disabled));
        assert!(!off.swallow());
        assert_eq!(gate.buffered_chars(), 0);
        assert!(gate.focus().is_none());
        assert!(!gate.on_key(AmbientTypingKeyEvent::key_down(LETTER_A), 2).swallow());
        let on = gate.set_enabled(true);
        assert!(!on.swallow());
        assert!(!gate.is_admissible());
        assert!(!gate.on_key(AmbientTypingKeyEvent::key_down(LETTER_A), 3).swallow());
        gate.set_focus(Some(AmbientTypingFocus::blank_desktop(2)));
        assert!(gate.on_key(AmbientTypingKeyEvent::key_down(LETTER_A), 4).swallow());
        let reset = gate.fail_open_reset();
        assert!(!reset.swallow());
        assert!(reset.call_next_hook_ex());
        assert_eq!(reset.reset_reason, Some(AmbientTypingResetReason::InvalidInput));
        assert_eq!(gate.buffered_chars(), 0);
    }

    #[test]
    fn vk_classification_allowlist_is_explicit_and_fail_closed() {
        for vk in [LETTER_A, LETTER_B, DIGIT_1, SPACE, OEM_PERIOD, 0x5A, 0x39, 0xBA, 0xDE] {
            assert_eq!(classify_ambient_typing_key(vk), AmbientTypingKeyClass::Printable, "{vk:#x}");
        }
        assert_eq!(classify_ambient_typing_key(ENTER), AmbientTypingKeyClass::Enter);
        assert_eq!(classify_ambient_typing_key(BACKSPACE), AmbientTypingKeyClass::Backspace);
        assert_eq!(classify_ambient_typing_key(ESCAPE), AmbientTypingKeyClass::Escape);
        assert_eq!(classify_ambient_typing_key(VK_SHIFT), AmbientTypingKeyClass::TypingModifier);
        assert_eq!(classify_ambient_typing_key(VK_CAPITAL), AmbientTypingKeyClass::TypingModifier);
        for vk in [VK_CONTROL, VK_ALT, VK_LWIN, 0xA3, 0xA5, 0x5C] {
            assert_eq!(classify_ambient_typing_key(vk), AmbientTypingKeyClass::ShortcutModifier);
        }
        for vk in [TAB, LEFT_ARROW, F1, 0x60, 0x6A, VK_PROCESS_KEY, 0xE6, 0x5D, 0x90, 0] {
            assert_ne!(classify_ambient_typing_key(vk), AmbientTypingKeyClass::Printable, "{vk:#x}");
            assert!(matches!(classify_ambient_typing_key(vk), AmbientTypingKeyClass::Other));
        }
    }
}

#[cfg(test)]
mod runtime_tests {
    use super::*;

    const A: u32 = 0x41;
    const TAB: u32 = 0x09;
    const ESC: u32 = 0x1B;

    fn enabled_blank_runtime() -> AmbientTypingRuntime {
        let runtime = AmbientTypingRuntime::new();
        let _ = runtime.set_enabled(true);
        let update = runtime.set_focus(Some(AmbientTypingFocus::blank_desktop(9)));
        assert!(!update.swallow());
        assert!(runtime.ambient_typing_armed());
        runtime
    }

    #[test]
    fn runtime_default_disabled_is_zero_swallow_and_toggle_clears_stale_focus() {
        let runtime = AmbientTypingRuntime::new();
        let s = runtime.status();
        assert!(!s.enabled && !s.armed && s.buffered_chars == 0);
        let out = runtime.handle_key(AmbientTypingKeyEvent::key_down(A), 1);
        assert!(!out.swallow());
        assert!(out.call_next_hook_ex());
        assert_eq!(runtime.buffered_chars(), 0);

        let on = runtime.set_enabled(true);
        assert!(!on.swallow());
        assert_eq!(on.reset_reason, None);
        assert!(!runtime.ambient_typing_armed(), "enabled alone must not arm");
        assert!(!runtime.handle_key(AmbientTypingKeyEvent::key_down(A), 2).swallow());
        runtime.set_focus(Some(AmbientTypingFocus::blank_desktop(9)));
        assert!(runtime.handle_key(AmbientTypingKeyEvent::key_down(A), 3).swallow());
        assert_eq!(runtime.buffered_chars(), 1);
        let off = runtime.set_enabled(false);
        assert_eq!(off.reset_reason, Some(AmbientTypingResetReason::Disabled));
        assert!(!off.swallow());
        assert_eq!(runtime.buffered_chars(), 0);
        assert!(!runtime.capturing());
        assert!(runtime.focus().is_none());
        assert!(!runtime.ambient_typing_armed());
        assert!(!runtime.handle_key(AmbientTypingKeyEvent::key_down(A), 4).swallow());
        // re-enable requires a fresh focus summary
        runtime.set_enabled(true);
        assert!(!runtime.ambient_typing_armed());
        runtime.set_focus(Some(AmbientTypingFocus::blank_desktop(10)));
        assert!(runtime.ambient_typing_armed());
    }

    #[test]
    fn runtime_shortcuts_ime_injected_and_unsupported_keys_fail_open_and_reset() {
        let runtime = enabled_blank_runtime();
        assert!(runtime.handle_key(AmbientTypingKeyEvent::key_down(A), 1).swallow());
        let shortcut = runtime.handle_key(AmbientTypingKeyEvent {
            vk: A, is_key_down: true,
            modifiers: AmbientTypingModifiers { ctrl: true, ..Default::default() },
            injected: false, ime_composing: false,
        }, 2);
        assert!(!shortcut.swallow());
        assert!(shortcut.call_next_hook_ex());
        assert_eq!(shortcut.reset_reason, Some(AmbientTypingResetReason::Shortcut));
        assert_eq!(runtime.buffered_chars(), 0);
        assert!(runtime.ambient_typing_armed(), "shortcut is not a permanent focus change");

        assert!(runtime.handle_key(AmbientTypingKeyEvent::key_down(A), 3).swallow());
        let ime_event = AmbientTypingKeyEvent { ime_composing: true, ..AmbientTypingKeyEvent::key_down(A) };
        let ime = runtime.handle_key(ime_event, 4);
        assert!(!ime.swallow());
        assert_eq!(ime.reset_reason, Some(AmbientTypingResetReason::ImeComposition));
        assert!(runtime.ime_composing());
        assert!(!runtime.ambient_typing_armed());
        assert_eq!(runtime.buffered_chars(), 0);
        assert!(!runtime.handle_key(AmbientTypingKeyEvent::key_down(A), 5).swallow());
        runtime.set_ime_composition(false);
        assert!(runtime.ambient_typing_armed());
        assert!(runtime.handle_key(AmbientTypingKeyEvent::key_down(A), 6).swallow());

        let injected = runtime.handle_key(AmbientTypingKeyEvent {
            injected: true, ..AmbientTypingKeyEvent::key_down(A)
        }, 7);
        assert!(!injected.swallow());
        assert_eq!(injected.reset_reason, Some(AmbientTypingResetReason::InvalidInput));
        assert_eq!(runtime.buffered_chars(), 0);

        assert!(runtime.handle_key(AmbientTypingKeyEvent::key_down(A), 8).swallow());
        let tab = runtime.handle_key(AmbientTypingKeyEvent::key_down(TAB), 9);
        assert!(!tab.swallow());
        assert_eq!(tab.reset_reason, Some(AmbientTypingResetReason::UnsupportedKey));
        assert_eq!(runtime.buffered_chars(), 0);
        assert!(runtime.handle_key(AmbientTypingKeyEvent::key_down(A), 10).swallow());
        let esc = runtime.handle_key(AmbientTypingKeyEvent::key_down(ESC), 11);
        assert!(!esc.swallow());
        assert_eq!(esc.reset_reason, Some(AmbientTypingResetReason::Escape));
        assert_eq!(runtime.buffered_chars(), 0);

        assert!(runtime.handle_key(AmbientTypingKeyEvent::key_down(A), 12).swallow());
        let watchdog_reset = runtime.fail_open_reset();
        assert!(!watchdog_reset.swallow());
        assert_eq!(runtime.buffered_chars(), 0);
        assert_eq!(runtime.capturing(), false);
    }

    #[test]
    fn runtime_focus_summary_changes_and_ime_state_drive_arm_predicate() {
        let runtime = enabled_blank_runtime();
        assert!(runtime.handle_key(AmbientTypingKeyEvent::key_down(A), 1).swallow());
        let same = runtime.set_focus(Some(AmbientTypingFocus::blank_desktop(9)));
        assert_eq!(same.reset_reason, None);
        assert_eq!(runtime.buffered_chars(), 1);
        let switched = runtime.set_focus(Some(AmbientTypingFocus::blank_desktop(10)));
        assert_eq!(switched.reset_reason, Some(AmbientTypingResetReason::FocusChange));
        assert_eq!(runtime.buffered_chars(), 0);
        assert_eq!(runtime.focus().and_then(|f| f.focus_key), Some(10));
        let ime = runtime.set_ime_composition(true);
        assert_eq!(ime.reset_reason, None, "idle session has nothing to reset");
        assert!(!runtime.ambient_typing_armed());
        runtime.set_ime_composition(false);
        assert!(runtime.ambient_typing_armed());
        for kind in [AmbientTypingFocusKind::Editable, AmbientTypingFocusKind::SecureInput,
            AmbientTypingFocusKind::Window, AmbientTypingFocusKind::Unknown] {
            runtime.set_focus(Some(AmbientTypingFocus::blank_desktop(10)));
            assert!(runtime.handle_key(AmbientTypingKeyEvent::key_down(A), 2).swallow());
            let focus = AmbientTypingFocus { kind, focus_key: Some(3), ime_composing: false };
            let update = runtime.set_focus(Some(focus));
            assert!(!update.swallow());
            assert!(update.reset_reason.is_some());
            assert!(!runtime.ambient_typing_armed());
            assert_eq!(runtime.buffered_chars(), 0);
            assert!(!runtime.handle_key(AmbientTypingKeyEvent::key_down(A), 3).swallow());
        }
        let cleared = runtime.set_focus(None);
        assert_eq!(cleared.reset_reason, None);
        assert_eq!(runtime.focus(), None);
        assert!(!runtime.ambient_typing_armed());
    }

    #[test]
    fn runtime_idle_expiry_resets_and_malformed_config_fails_closed() {
        let runtime = enabled_blank_runtime();
        assert!(runtime.handle_key(AmbientTypingKeyEvent::key_down(A), 1_000).swallow());
        let still = runtime.expire(2_999);
        assert_eq!(still.reset_reason, None);
        assert_eq!(runtime.buffered_chars(), 1);
        let expired = runtime.expire(3_000);
        assert_eq!(expired.reset_reason, Some(AmbientTypingResetReason::IdleTimeout));
        assert_eq!(runtime.buffered_chars(), 0);
        assert!(!runtime.capturing());
        let backwards = runtime.expire(0);
        assert_eq!(backwards.reset_reason, None);
        let failed = runtime.fail_closed_configuration();
        assert!(!failed.swallow());
        let s = runtime.status();
        assert!(!s.enabled && !s.armed && s.focus_kind.is_none() && s.buffered_chars == 0);
        assert!(!parse_ambient_typing_enabled_env(None));
        assert!(!parse_ambient_typing_enabled_env(Some("0")));
        assert!(parse_ambient_typing_enabled_env(Some("yes")));
        assert!(parse_ambient_typing_enabled_env(Some("ON")));
    }
}

#[cfg(test)]
mod focus_classifier_tests {
    use super::*;

    const KEY_A: u32 = 0x41;

    fn class(raw: &str) -> AmbientFocusWindowClass {
        normalize_ambient_focus_window_class(raw)
    }

    fn blank(window: &str, parent: &str) -> AmbientFocusSignals {
        AmbientFocusSignals::blank_shell(class(window), class(parent))
    }

    #[test]
    fn window_class_normalization_accepts_known_names_and_rejects_truncated_unknown() {
        assert_eq!(class("Progman"), AmbientFocusWindowClass::Progman);
        assert_eq!(class("workerW"), AmbientFocusWindowClass::WorkerW);
        assert_eq!(class("SHELLDLL_DefView"), AmbientFocusWindowClass::ShellDllDefView);
        assert_eq!(class("SysListView32"), AmbientFocusWindowClass::SysListView32);
        assert_eq!(class("Edit"), AmbientFocusWindowClass::Edit);
        assert_eq!(class("RichEdit20W"), AmbientFocusWindowClass::RichEdit);
        assert_eq!(class("richedit50w"), AmbientFocusWindowClass::RichEdit);
        assert_eq!(class("RichEditD2DPT"), AmbientFocusWindowClass::RichEdit);
        assert_eq!(class("TextBox"), AmbientFocusWindowClass::TextBox);
        assert_eq!(class("Windows.UI.Core.CoreWindow"), AmbientFocusWindowClass::UwpTextInput);
        assert_eq!(class("Chrome_WidgetWin_1"), AmbientFocusWindowClass::WebViewTextInput);
        assert_eq!(class("Chrome_RenderWidgetHostHWND"), AmbientFocusWindowClass::WebViewTextInput);
        assert_eq!(class("Notepad"), AmbientFocusWindowClass::OtherWindow);
        assert_eq!(class(" ApplicationFrameWindow "), AmbientFocusWindowClass::OtherWindow);

        for raw in [
            "", "   ", "Progma", "Worker", "SHELLDLL_DefVie", "SysListView3",
            "Edi", "RichEdi", "TextBo", "UnknownClass", "Prog\u{0}man", "Notepad\u{7}",
        ] {
            assert_eq!(class(raw), AmbientFocusWindowClass::Unknown, "{raw:?}");
        }
        let long = "A".repeat(AMBIENT_FOCUS_MAX_CLASS_NAME_BYTES + 1);
        assert_eq!(class(&long), AmbientFocusWindowClass::Unknown);
        assert_eq!(class(&"A".repeat(AMBIENT_FOCUS_MAX_CLASS_NAME_BYTES)), AmbientFocusWindowClass::Unknown);
        assert_eq!(AmbientFocusWindowClass::default(), AmbientFocusWindowClass::Unknown);
    }

    #[test]
    fn progman_workerw_shellview_and_syslistview_positive_blank_shell_cases() {
        let cases = [
            ("Progman", ""),
            ("Progman", "Unknown"),
            ("WorkerW", ""),
            ("WorkerW", "Progman"),
            ("SHELLDLL_DefView", "Progman"),
            ("SHELLDLL_DefView", "WorkerW"),
            ("SysListView32", "SHELLDLL_DefView"),
        ];
        for (window, parent) in cases {
            let signals = blank(window, parent);
            assert_eq!(signals.blank_desktop_shell, true);
            assert!(!signals.es_password && !signals.secure_input);
            assert!(!signals.editable_control && !signals.uwp_or_webview_text_input);
            assert!(!signals.selected_editable_child && !signals.ime_composing);
            assert_eq!(
                classify_ambient_focus_kind(&signals),
                AmbientTypingFocusKind::BlankDesktop,
                "{window} / {parent}"
            );
        }
        // The normalized identifiers are enough to re-identify each shell class.
        assert!(class("Progman").is_blank_shell_class());
        assert!(class("WorkerW").is_blank_shell_class());
        assert!(class("SHELLDLL_DefView").is_blank_shell_class());
        assert!(class("SysListView32").is_blank_shell_class());
    }

    #[test]
    fn editable_controls_uwp_webview_and_selected_child_never_blank_desktop() {
        for window in [
            "Edit", "RichEdit20W", "RichEdit50W", "RichEditD2DPT", "TextBox",
            "Windows.UI.Core.CoreWindow", "Chrome_WidgetWin_1", "Chrome_RenderWidgetHostHWND",
        ] {
            let signals = blank(window, "");
            assert_eq!(signals.blank_desktop_shell, true);
            assert_eq!(class(window).is_text_input_class(), true);
            assert_eq!(
                classify_ambient_focus_kind(&signals),
                AmbientTypingFocusKind::Editable,
                "{window}"
            );
        }
        let base = blank("Progman", "");
        let editable_flag = AmbientFocusSignals { editable_control: true, ..base };
        assert_eq!(classify_ambient_focus_kind(&editable_flag), AmbientTypingFocusKind::Editable);
        let uwp_flag = AmbientFocusSignals { uwp_or_webview_text_input: true, ..base };
        assert_eq!(classify_ambient_focus_kind(&uwp_flag), AmbientTypingFocusKind::Editable);
        let selected_child = AmbientFocusSignals { selected_editable_child: true, ..base };
        assert_eq!(classify_ambient_focus_kind(&selected_child), AmbientTypingFocusKind::Editable);
        // A non-shell parent class (e.g. Edit) must not be silently ignored.
        let edit_parent = AmbientFocusSignals::blank_shell(
            AmbientFocusWindowClass::Progman, AmbientFocusWindowClass::Edit,
        );
        assert_eq!(classify_ambient_focus_kind(&edit_parent), AmbientTypingFocusKind::Editable);
    }

    #[test]
    fn es_password_secure_input_and_ime_composition_block_blank_desktop() {
        let base = blank("Progman", "");
        let es_password = AmbientFocusSignals { es_password: true, ..base };
        assert_eq!(classify_ambient_focus_kind(&es_password), AmbientTypingFocusKind::SecureInput);
        let secure = AmbientFocusSignals { secure_input: true, ..base };
        assert_eq!(classify_ambient_focus_kind(&secure), AmbientTypingFocusKind::SecureInput);
        let secure_and_editable = AmbientFocusSignals {
            secure_input: true, editable_control: true, ..base
        };
        assert_eq!(
            classify_ambient_focus_kind(&secure_and_editable),
            AmbientTypingFocusKind::SecureInput,
            "secure input has priority over editable classification"
        );
        let ime = AmbientFocusSignals { ime_composing: true, ..base };
        assert_ne!(classify_ambient_focus_kind(&ime), AmbientTypingFocusKind::BlankDesktop);
        assert_eq!(classify_ambient_focus_kind(&ime), AmbientTypingFocusKind::Unknown);
        let ime_editable = AmbientFocusSignals {
            ime_composing: true, editable_control: true, ..base
        };
        assert_eq!(classify_ambient_focus_kind(&ime_editable), AmbientTypingFocusKind::Editable);
    }

    #[test]
    fn missing_unknown_truncated_non_shell_and_unconfirmed_shells_fail_closed() {
        assert_eq!(classify_ambient_focus_kind(&AmbientFocusSignals::default()), AmbientTypingFocusKind::Unknown);
        for raw in ["", "Progma", "SHELLDLL_DefVie", "SysListView3", "Edi", "RichEdi", "TextBo", "Nope"] {
            let signals = blank(raw, "");
            assert_eq!(signals.window_class, AmbientFocusWindowClass::Unknown);
            assert_eq!(
                classify_ambient_focus_kind(&signals),
                AmbientTypingFocusKind::Unknown,
                "truncated/unknown class {raw:?} must fail closed"
            );
            assert_ne!(classify_ambient_focus_kind(&signals), AmbientTypingFocusKind::BlankDesktop);
        }
        // Known ordinary application window => Window (non-blank).
        let ordinary = AmbientFocusSignals { window_class: AmbientFocusWindowClass::OtherWindow, ..Default::default() };
        assert_eq!(classify_ambient_focus_kind(&ordinary), AmbientTypingFocusKind::Window);
        let notepad = AmbientFocusSignals { window_class: class("Notepad"), ..Default::default() };
        assert_eq!(classify_ambient_focus_kind(&notepad), AmbientTypingFocusKind::Window);
        // Known shell class without explicit blank confirmation is not enough.
        let unconfirmed = AmbientFocusSignals {
            window_class: AmbientFocusWindowClass::Progman, ..Default::default()
        };
        assert_eq!(classify_ambient_focus_kind(&unconfirmed), AmbientTypingFocusKind::Window);
        // Incompatible parent class for a claimed blank shell fails closed to Window.
        let bad_parent = AmbientFocusSignals::blank_shell(
            AmbientFocusWindowClass::Progman, AmbientFocusWindowClass::OtherWindow,
        );
        assert_eq!(classify_ambient_focus_kind(&bad_parent), AmbientTypingFocusKind::Window);
        // Claimed blank shell with an unrecognized window class never becomes BlankDesktop.
        let unknown_blank = AmbientFocusSignals::blank_shell(
            AmbientFocusWindowClass::Unknown, AmbientFocusWindowClass::Progman,
        );
        assert_eq!(classify_ambient_focus_kind(&unknown_blank), AmbientTypingFocusKind::Unknown);
    }

    #[test]
    fn runtime_set_focus_from_signals_reuses_set_focus_and_preserves_fail_closed_state() {
        let runtime = AmbientTypingRuntime::new();
        runtime.set_enabled(true);
        let update = runtime.set_focus_from_signals(&blank("Progman", ""), Some(55));
        assert_eq!(update.route, AmbientTypingRoute::PassThrough);
        assert_eq!(runtime.status().focus_kind, Some(AmbientTypingFocusKind::BlankDesktop));
        assert!(runtime.ambient_typing_armed());
        assert!(runtime.handle_key(AmbientTypingKeyEvent::key_down(KEY_A), 10).swallow());
        assert_eq!(runtime.buffered_chars(), 1);

        // Edit control signal: classified Editable, buffer reset by set_focus.
        let editable = runtime.set_focus_from_signals(&blank("Edit", ""), Some(55));
        assert_eq!(editable.reset_reason, Some(AmbientTypingResetReason::EditableFocus));
        assert_eq!(runtime.status().focus_kind, Some(AmbientTypingFocusKind::Editable));
        assert!(!runtime.ambient_typing_armed());
        assert_eq!(runtime.buffered_chars(), 0);
        assert!(!runtime.handle_key(AmbientTypingKeyEvent::key_down(KEY_A), 11).swallow());

        // Secure/ES_PASSWORD signal: SecureInput, buffer reset and no arm.
        runtime.set_focus_from_signals(&blank("SHELLDLL_DefView", "Progman"), Some(55));
        assert!(runtime.handle_key(AmbientTypingKeyEvent::key_down(KEY_A), 12).swallow());
        let secure = runtime.set_focus_from_signals(&AmbientFocusSignals {
            es_password: true, ..blank("Progman", "")
            }, Some(55));
        assert_eq!(secure.reset_reason, Some(AmbientTypingResetReason::SecureInput));
        assert_eq!(runtime.status().focus_kind, Some(AmbientTypingFocusKind::SecureInput));
        assert!(!runtime.ambient_typing_armed());
        assert_eq!(runtime.buffered_chars(), 0);

        // IME composing signal: classifier returns Unknown (non-blank), runtime ime=true.
        runtime.set_focus_from_signals(&blank("Progman", ""), Some(55));
        assert!(runtime.handle_key(AmbientTypingKeyEvent::key_down(KEY_A), 13).swallow());
        let ime = runtime.set_focus_from_signals(&AmbientFocusSignals {
            ime_composing: true, ..blank("WorkerW", "")
            }, Some(55));
        assert_eq!(ime.reset_reason, Some(AmbientTypingResetReason::ImeComposition));
        assert_eq!(runtime.status().focus_kind, Some(AmbientTypingFocusKind::Unknown));
        assert!(runtime.ime_composing());
        assert!(!runtime.ambient_typing_armed());
        assert_eq!(runtime.buffered_chars(), 0);
        assert!(!runtime.handle_key(AmbientTypingKeyEvent::key_down(KEY_A), 14).swallow());

        // Missing/unknown signals never arm.
        runtime.set_focus_from_signals(&AmbientFocusSignals::default(), None);
        assert_eq!(runtime.status().focus_kind, Some(AmbientTypingFocusKind::Unknown));
        assert!(!runtime.ambient_typing_armed());
    }
}
