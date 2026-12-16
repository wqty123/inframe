//! Sensing subsystem: WGC screen capture, UIA control tree, global hotkeys, OS OCR.
//!
//! Every subsystem degrades **fail-closed** with a typed [`SenseError`] carrying a
//! machine-readable `code`; nothing here panics across IPC.
//!
//! - **Capture** (`windows-capture` 2.x / WGC): a free-threaded capture session stores the
//!   latest BGRA frame + *honest* frame metadata (real WGC dirty regions when the OS reports
//!   them, otherwise an empty list flagged `dirtyRegionSource: "none_reported"` — no invented
//!   tiles).
//! - **UIA** (`uiautomation`, cargo feature `uia`): enumerates the desktop root's children
//!   (top-level windows) and descendants with depth/node caps into runtime
//!   `SceneCandidate`-shaped records. Password fields are flagged `hardProtected` and their
//!   value is never read.
//! - **Hotkeys** (`global-hotkey`): reserved trigger registration + event drain.
//! - **OCR** (`Windows.Media.Ocr` via WinRT): BGRA crop → `SoftwareBitmap` → `OcrEngine`
//!   → lines/words with bounding boxes.
//!
//! Pure helpers (BGRA crop, base64, hotkey parsing, kind normalisation, candidate shaping)
//! compile and are unit-tested on every platform.

use crate::overlay::Rect;
use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------------------
// Typed errors
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SenseError {
    pub code: String,
    pub message: String,
}

impl SenseError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.to_string(), message: message.into() }
    }
}

impl std::fmt::Display for SenseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for SenseError {}

// ---------------------------------------------------------------------------
// Frame metadata (shared, serialisable)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct DirtyRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameMeta {
    pub frame_seq: u64,
    /// Capture-engine timestamp (`Direct3D11CaptureFrame.SystemRelativeTime`) in microseconds,
    /// or `0` when the OS did not provide one.
    pub timestamp_qpc_us: u64,
    pub width: u32,
    pub height: u32,
    /// Tightly packed output stride (`width * 4`).
    pub stride: u32,
    pub pixel_format: String,
    pub backend: String,
    pub dirty_rects: Vec<DirtyRect>,
    /// `"wgc_dirty_regions"` when the engine reported regions, `"none_reported"` otherwise.
    pub dirty_region_source: String,
    pub bytes: usize,
}

/// In-memory captured frame (latest only; never grows unbounded).
#[derive(Debug, Clone)]
pub struct CapturedFrame {
    pub meta: FrameMeta,
    /// Tightly packed BGRA8 pixels, `width * height * 4` bytes.
    pub pixels: Vec<u8>,
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Minimal standard base64 encoder (no external dependency).
pub fn base64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64[((n >> 18) & 63) as usize] as char);
        out.push(B64[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { B64[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64[(n & 63) as usize] as char } else { '=' });
    }
    out
}

/// A pixel rectangle clipped out of a tightly packed BGRA frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BgraCrop {
    pub pixels: Vec<u8>,
    pub width: i32,
    pub height: i32,
    /// Clipped source rectangle in frame coordinates.
    pub source: Rect,
}

/// Crops `rect` (frame-relative physical pixels) out of a tightly packed BGRA8 buffer.
/// `None` means the whole frame. Out-of-bounds rects are clipped; empty intersections fail.
pub fn crop_bgra(pixels: &[u8], width: i32, height: i32, rect: Option<Rect>) -> Result<BgraCrop, SenseError> {
    if width <= 0 || height <= 0 {
        return Err(SenseError::new("INVALID_FRAME", format!("invalid frame size {width}x{height}")));
    }
    let need = (width as usize) * (height as usize) * 4;
    if pixels.len() < need {
        return Err(SenseError::new(
            "INVALID_FRAME",
            format!("frame buffer too small: {} < {need}", pixels.len()),
        ));
    }
    let full = Rect { x: 0, y: 0, width, height };
    let r = rect.unwrap_or(full);
    if r.width <= 0 || r.height <= 0 {
        return Err(SenseError::new("INVALID_RECT", format!("empty rect {}x{}", r.width, r.height)));
    }
    let x0 = r.x.max(0);
    let y0 = r.y.max(0);
    let x1 = (r.x as i64 + r.width as i64).min(width as i64) as i32;
    let y1 = (r.y as i64 + r.height as i64).min(height as i64) as i32;
    if x1 <= x0 || y1 <= y0 {
        return Err(SenseError::new("INVALID_RECT", "rect does not intersect the frame"));
    }
    let cw = x1 - x0;
    let ch = y1 - y0;
    let mut out = vec![0u8; cw as usize * ch as usize * 4];
    let row = cw as usize * 4;
    for y in 0..ch {
        let src_off = ((y0 + y) as usize * width as usize + x0 as usize) * 4;
        let dst_off = y as usize * row;
        out[dst_off..dst_off + row].copy_from_slice(&pixels[src_off..src_off + row]);
    }
    Ok(BgraCrop { pixels: out, width: cw, height: ch, source: Rect { x: x0, y: y0, width: cw, height: ch } })
}

// ---------------------------------------------------------------------------
// UIA model + pure shaping helpers
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiaLimits {
    pub max_depth: u32,
    pub max_nodes: usize,
}

impl Default for UiaLimits {
    fn default() -> Self {
        Self { max_depth: 8, max_nodes: 400 }
    }
}

impl UiaLimits {
    pub fn clamped(self) -> Self {
        Self { max_depth: self.max_depth.clamp(0, 16), max_nodes: self.max_nodes.clamp(1, 4000) }
    }
}

/// Runtime `SceneCandidate`-shaped record plus safety metadata.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneCandidate {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub r#box: Rect,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prior: Option<f64>,
    /// `true` for password / protected fields: the runtime executor must refuse writes.
    pub hard_protected: bool,
    /// `false` for protected or disabled elements; only actionable candidates are safe targets.
    pub actionable: bool,
    pub depth: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub automation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub class_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub process_id: Option<u32>,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiaSnapshot {
    pub candidates: Vec<SceneCandidate>,
    pub nodes_visited: usize,
    pub truncated: bool,
    pub limits: UiaLimits,
    pub backend: String,
}

/// `"ListItem"` → `"list_item"`, `"Edit"` → `"edit"`.
pub fn normalize_kind(control_type_debug: &str) -> String {
    let mut out = String::new();
    for (i, ch) in control_type_debug.chars().enumerate() {
        if ch.is_uppercase() {
            if i > 0 {
                out.push('_');
            }
            out.extend(ch.to_lowercase());
        } else {
            out.push(ch);
        }
    }
    out
}

/// Raw element attributes extracted from a UIA element before shaping.
#[derive(Debug, Clone, Default)]
pub struct RawElement {
    pub control_type: String,
    pub name: String,
    pub value: Option<String>,
    pub automation_id: Option<String>,
    pub class_name: Option<String>,
    pub process_id: Option<u32>,
    pub rect: Rect,
    pub is_password: bool,
    pub enabled: bool,
    pub depth: u32,
    pub seq: u64,
}

/// Pure shaping rules: kind normalisation, hard-protection flagging, label fallback and
/// value suppression for protected fields.
pub fn shape_candidate(raw: &RawElement) -> SceneCandidate {
    let kind = normalize_kind(&raw.control_type);
    let hard_protected = raw.is_password || kind == "password_field";
    let value = raw.value.as_deref().map(str::trim).filter(|v| !v.is_empty());
    let name = raw.name.trim();
    let label = if !name.is_empty() {
        name.to_string()
    } else if !hard_protected {
        value.map(str::to_string).unwrap_or_else(|| raw.automation_id.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| kind.clone()))
    } else {
        raw.automation_id.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| kind.clone())
    };
    let (text, actionable) = if hard_protected {
        // Never surface the value of a protected field.
        (None, false)
    } else {
        let editable = matches!(kind.as_str(), "edit" | "document" | "combo_box" | "spinner");
        (if editable { value.map(str::to_string) } else { None }, raw.enabled)
    };
    let id_bits = raw
        .automation_id
        .as_deref()
        .filter(|s| !s.is_empty())
        .or(raw.class_name.as_deref().filter(|s| !s.is_empty()))
        .unwrap_or("-");
    SceneCandidate {
        id: format!("uia:{}:{id_bits}", raw.seq),
        kind,
        label,
        r#box: raw.rect,
        text,
        prior: None,
        hard_protected,
        actionable,
        depth: raw.depth,
        automation_id: raw.automation_id.clone().filter(|s| !s.is_empty()),
        class_name: raw.class_name.clone().filter(|s| !s.is_empty()),
        process_id: raw.process_id,
        enabled: raw.enabled,
    }
}

// --- real UIA backend (cargo feature `uia`) --------------------------------

#[cfg(all(windows, feature = "uia"))]
mod uia_backend {
    use super::*;
    use uiautomation::patterns::UIValuePattern;
    use uiautomation::types::Handle;
    use uiautomation::{UIAutomation, UIElement, UITreeWalker};

    fn describe(el: &UIElement, depth: u32, seq: u64) -> RawElement {
        let ct = el.get_control_type().map(|c| format!("{c:?}")).unwrap_or_else(|_| "Custom".into());
        let is_password = el.is_password().unwrap_or(false);
        let name = el.get_name().unwrap_or_default();
        let value = if is_password {
            None
        } else {
            el.get_pattern::<UIValuePattern>().ok().and_then(|p| p.get_value().ok())
        };
        let rect = el
            .get_bounding_rectangle()
            .map(|r| Rect { x: r.get_left(), y: r.get_top(), width: r.get_width(), height: r.get_height() })
            .unwrap_or(Rect { x: 0, y: 0, width: 0, height: 0 });
        RawElement {
            control_type: ct,
            name,
            value,
            automation_id: el.get_automation_id().ok(),
            class_name: el.get_classname().ok(),
            process_id: el.get_process_id().ok(),
            rect,
            is_password,
            enabled: el.is_enabled().unwrap_or(true),
            depth,
            seq,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn walk(
        walker: &UITreeWalker,
        el: &UIElement,
        depth: u32,
        limits: UiaLimits,
        seq: &mut u64,
        visited: &mut usize,
        truncated: &mut bool,
        out: &mut Vec<SceneCandidate>,
    ) {
        if depth > limits.max_depth {
            *truncated = true;
            return;
        }
        if *visited >= limits.max_nodes {
            *truncated = true;
            return;
        }
        *visited += 1;
        *seq += 1;
        out.push(shape_candidate(&describe(el, depth, *seq)));
        if depth == limits.max_depth {
            if walker.get_first_child(el).is_ok() {
                *truncated = true;
            }
            return;
        }
        let mut child = match walker.get_first_child(el) {
            Ok(c) => c,
            Err(_) => return,
        };
        loop {
            if *visited >= limits.max_nodes {
                *truncated = true;
                return;
            }
            walk(walker, &child, depth + 1, limits, seq, visited, truncated, out);
            match walker.get_next_sibling(&child) {
                Ok(next) => child = next,
                Err(_) => break,
            }
        }
    }

    pub fn collect(limits: UiaLimits, root_hwnd: Option<i64>) -> Result<UiaSnapshot, SenseError> {
        let limits = limits.clamped();
        let automation = UIAutomation::new().map_err(|e| SenseError::new("UIA_UNAVAILABLE", format!("init UIA: {e}")))?;
        let root: UIElement = match root_hwnd {
            Some(h) => automation
                .element_from_handle(Handle::from(h as isize))
                .map_err(|e| SenseError::new("UIA_ELEMENT_NOT_FOUND", format!("hwnd {h}: {e}")))?,
            None => automation
                .get_root_element()
                .map_err(|e| SenseError::new("UIA_UNAVAILABLE", format!("desktop root: {e}")))?,
        };
        let walker = automation
            .get_control_view_walker()
            .map_err(|e| SenseError::new("UIA_UNAVAILABLE", format!("control view walker: {e}")))?;
        let mut out = Vec::new();
        let mut seq = 0u64;
        let mut visited = 0usize;
        let mut truncated = false;
        walk(&walker, &root, 0, limits, &mut seq, &mut visited, &mut truncated, &mut out);
        Ok(UiaSnapshot { candidates: out, nodes_visited: visited, truncated, limits, backend: "uiautomation".into() })
    }
}

/// Enumerates the UIA control tree (top-level windows + descendants) into candidates.
pub fn collect_uia(limits: UiaLimits, root_hwnd: Option<i64>) -> Result<UiaSnapshot, SenseError> {
    #[cfg(all(windows, feature = "uia"))]
    {
        uia_backend::collect(limits, root_hwnd)
    }
    #[cfg(not(all(windows, feature = "uia")))]
    {
        let _ = (limits, root_hwnd);
        Err(SenseError::new(
            "UIA_DISABLED",
            "UIA sensing unavailable: rebuild with `--features uia` on Windows",
        ))
    }
}

// ---------------------------------------------------------------------------
// Hotkeys (global-hotkey)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotkeySpec {
    #[serde(default)]
    pub id: Option<String>,
    pub key: String,
    #[serde(default)]
    pub modifiers: Vec<String>,
    #[serde(default)]
    pub repeat: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyRegistration {
    pub id: String,
    pub hotkey_id: u32,
    pub key: String,
    pub modifiers: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyEvent {
    pub hotkey_id: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// `"pressed"` or `"released"`.
    pub state: String,
}

/// Normalises a friendly key name into a `keyboard-types` `Code` name.
pub fn normalize_key_name(key: &str) -> Result<String, SenseError> {
    let k = key.trim();
    if k.is_empty() {
        return Err(SenseError::new("HOTKEY_INVALID", "empty key"));
    }
    let lower = k.to_ascii_lowercase();
    let named = match lower.as_str() {
        "esc" | "escape" => Some("Escape"),
        "enter" | "return" => Some("Enter"),
        "space" | "spacebar" => Some("Space"),
        "tab" => Some("Tab"),
        "backspace" => Some("Backspace"),
        "delete" | "del" => Some("Delete"),
        "insert" | "ins" => Some("Insert"),
        "home" => Some("Home"),
        "end" => Some("End"),
        "pageup" | "pgup" => Some("PageUp"),
        "pagedown" | "pgdn" => Some("PageDown"),
        "up" | "arrowup" | "uparrow" => Some("ArrowUp"),
        "down" | "arrowdown" | "downarrow" => Some("ArrowDown"),
        "left" | "arrowleft" | "leftarrow" => Some("ArrowLeft"),
        "right" | "arrowright" | "rightarrow" => Some("ArrowRight"),
        "printscreen" | "prtsc" => Some("PrintScreen"),
        "pause" => Some("Pause"),
        "capslock" => Some("CapsLock"),
        _ => None,
    };
    if let Some(n) = named {
        return Ok(n.to_string());
    }
    if k.chars().count() == 1 {
        let c = k.chars().next().unwrap();
        if c.is_ascii_alphabetic() {
            return Ok(format!("Key{}", c.to_ascii_uppercase()));
        }
        if c.is_ascii_digit() {
            return Ok(format!("Digit{c}"));
        }
    }
    if let Some(rest) = lower.strip_prefix('f') {
        if let Ok(n) = rest.parse::<u8>() {
            if (1..=35).contains(&n) {
                let _ = k;
                return Ok(format!("F{n}"));
            }
        }
    }
    // Already in keyboard-types canonical form (e.g. "KeyA", "Numpad0")?
    let canonical = match k {
        "NumpadAdd" | "NumpadSubtract" | "NumpadMultiply" | "NumpadDivide" | "NumpadDecimal" | "NumpadEnter" | "NumpadComma" => k,
        _ => {
            return Err(SenseError::new("HOTKEY_INVALID", format!("unsupported key name '{key}'")));
        }
    };
    Ok(canonical.to_string())
}

pub fn parse_code(key: &str) -> Result<global_hotkey::hotkey::Code, SenseError> {
    let name = normalize_key_name(key)?;
    name.parse::<global_hotkey::hotkey::Code>()
        .map_err(|_| SenseError::new("HOTKEY_INVALID", format!("unsupported key name '{key}'")))
}

pub fn parse_modifiers(modifiers: &[String]) -> Result<global_hotkey::hotkey::Modifiers, SenseError> {
    let mut m = global_hotkey::hotkey::Modifiers::empty();
    for raw in modifiers {
        let lower = raw.trim().to_ascii_lowercase();
        let bit = match lower.as_str() {
            "ctrl" | "control" | "ctl" => global_hotkey::hotkey::Modifiers::CONTROL,
            "alt" | "option" => global_hotkey::hotkey::Modifiers::ALT,
            "shift" => global_hotkey::hotkey::Modifiers::SHIFT,
            "super" | "win" | "windows" | "meta" | "cmd" | "command" => global_hotkey::hotkey::Modifiers::META,
            "" => continue,
            other => {
                return Err(SenseError::new("HOTKEY_INVALID", format!("unsupported modifier '{other}'")));
            }
        };
        m |= bit;
    }
    Ok(m)
}

pub fn canonical_modifiers(m: global_hotkey::hotkey::Modifiers) -> Vec<String> {
    let mut v = Vec::new();
    for (bit, name) in [
        (global_hotkey::hotkey::Modifiers::CONTROL, "ctrl"),
        (global_hotkey::hotkey::Modifiers::ALT, "alt"),
        (global_hotkey::hotkey::Modifiers::SHIFT, "shift"),
        (global_hotkey::hotkey::Modifiers::META, "super"),
    ] {
        if m.contains(bit) {
            v.push(name.to_string());
        }
    }
    v
}

/// Registry of reserved trigger hotkeys backed by `global-hotkey`.
pub struct HotkeyRegistry {
    manager: Option<global_hotkey::GlobalHotKeyManager>,
    id_to_name: std::collections::HashMap<u32, String>,
    registered: Vec<HotkeyRegistration>,
}

impl Default for HotkeyRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl HotkeyRegistry {
    pub fn new() -> Self {
        let manager = global_hotkey::GlobalHotKeyManager::new().ok();
        Self { manager, id_to_name: Default::default(), registered: Vec::new() }
    }

    pub fn available(&self) -> bool {
        self.manager.is_some()
    }

    pub fn register(&mut self, specs: &[HotkeySpec]) -> Result<Vec<HotkeyRegistration>, SenseError> {
        let manager = self
            .manager
            .as_ref()
            .ok_or_else(|| SenseError::new("HOTKEY_UNAVAILABLE", "global hotkey manager could not be created"))?;
        // Validate everything before registering anything (all-or-nothing).
        let mut parsed = Vec::with_capacity(specs.len());
        for (i, spec) in specs.iter().enumerate() {
            let code = parse_code(&spec.key)?;
            let mods = parse_modifiers(&spec.modifiers)?;
            let id = spec.id.clone().unwrap_or_else(|| format!("hotkey-{i}"));
            if self.id_to_name.values().any(|n| n == &id) || parsed.iter().any(|(p, _, _): &(String, _, _)| p == &id) {
                return Err(SenseError::new("HOTKEY_INVALID", format!("duplicate hotkey id '{id}'")));
            }
            parsed.push((id, code, mods));
        }
        let mut done: Vec<HotkeyRegistration> = Vec::new();
        for (id, code, mods) in parsed {
            let mods_opt = if mods.is_empty() { None } else { Some(mods) };
            let hk = global_hotkey::hotkey::HotKey::new_with_repeat(mods_opt, code, specs_repeat(specs, &id));
            if let Err(e) = manager.register(hk) {
                // Roll back partial registration.
                for r in &done {
                    if let (Some(c), Ok(m)) = (parse_code(&r.key).ok(), parse_modifiers(&r.modifiers)) {
                        let mo = if m.is_empty() { None } else { Some(m) };
                        let _ = manager.unregister(global_hotkey::hotkey::HotKey::new(mo, c));
                    }
                }
                return Err(SenseError::new("HOTKEY_REGISTER_FAILED", format!("register '{id}': {e}")));
            }
            let hotkey_id = hk.id();
            self.id_to_name.insert(hotkey_id, id.clone());
            let reg = HotkeyRegistration {
                id,
                hotkey_id,
                key: format!("{code:?}"),
                modifiers: canonical_modifiers(mods),
            };
            done.push(reg.clone());
            self.registered.push(reg);
        }
        Ok(done)
    }

    pub fn registrations(&self) -> &[HotkeyRegistration] {
        &self.registered
    }

    /// Non-blocking drain of pressed/released events received since the last poll.
    pub fn poll(&self) -> Vec<HotkeyEvent> {
        let mut out = Vec::new();
        for ev in global_hotkey::GlobalHotKeyEvent::receiver().try_iter() {
            let state = match ev.state {
                global_hotkey::HotKeyState::Pressed => "pressed",
                global_hotkey::HotKeyState::Released => "released",
            };
            out.push(HotkeyEvent {
                hotkey_id: ev.id,
                id: self.id_to_name.get(&ev.id).cloned(),
                state: state.to_string(),
            });
        }
        out
    }
}

fn specs_repeat(specs: &[HotkeySpec], id: &str) -> bool {
    specs
        .iter()
        .enumerate()
        .find(|(i, s)| s.id.clone().unwrap_or_else(|| format!("hotkey-{i}")) == id)
        .map(|(_, s)| s.repeat)
        .unwrap_or(false)
}

// ---------------------------------------------------------------------------
// OCR (Windows.Media.Ocr)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrWord {
    pub text: String,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub line_index: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrLine {
    pub text: String,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub line_index: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrOutput {
    pub words: Vec<OcrWord>,
    pub lines: Vec<OcrLine>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    pub backend: String,
    /// Frame-relative rectangle (physical pixels) that was actually recognised.
    pub source_rect: Rect,
}

/// Recognises text in a tightly packed BGRA frame region via `Windows.Media.Ocr`.
/// Coordinates in the output are relative to the **frame** origin.
pub fn ocr_bgra(pixels: &[u8], width: i32, height: i32, rect: Option<Rect>) -> Result<OcrOutput, SenseError> {
    let crop = crop_bgra(pixels, width, height, rect)?;
    #[cfg(windows)]
    {
        winrt_ocr(crop)
    }
    #[cfg(not(windows))]
    {
        let _ = crop;
        Err(SenseError::new("OCR_UNAVAILABLE", "Windows.Media.Ocr requires Windows"))
    }
}

#[cfg(windows)]
fn winrt_ocr(crop: BgraCrop) -> Result<OcrOutput, SenseError> {
    use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Security::Cryptography::CryptographicBuffer;

    let engine = OcrEngine::TryCreateFromUserProfileLanguages()
        .map_err(|e| SenseError::new("OCR_UNAVAILABLE", format!("no OCR language pack installed: {e}")))?;
    let max_dim = OcrEngine::MaxImageDimension().unwrap_or(4096) as i32;
    if crop.width > max_dim || crop.height > max_dim {
        return Err(SenseError::new(
            "OCR_IMAGE_TOO_LARGE",
            format!("crop {}x{} exceeds OcrEngine::MaxImageDimension {max_dim}", crop.width, crop.height),
        ));
    }
    let buffer = CryptographicBuffer::CreateFromByteArray(&crop.pixels)
        .map_err(|e| SenseError::new("OCR_FAILED", format!("CreateFromByteArray: {e}")))?;
    let bitmap = SoftwareBitmap::CreateCopyFromBuffer(&buffer, BitmapPixelFormat::Bgra8, crop.width, crop.height)
        .map_err(|e| SenseError::new("OCR_FAILED", format!("SoftwareBitmap::CreateCopyFromBuffer: {e}")))?;
    let result = engine
        .RecognizeAsync(&bitmap)
        .and_then(|op| op.get())
        .map_err(|e| SenseError::new("OCR_FAILED", format!("RecognizeAsync: {e}")))?;
    let lines_vec = result.Lines().map_err(|e| SenseError::new("OCR_FAILED", format!("Lines: {e}")))?;
    let ox = crop.source.x as f32;
    let oy = crop.source.y as f32;
    let mut words = Vec::new();
    let mut lines = Vec::new();
    for (li, line) in lines_vec.into_iter().enumerate() {
        let text = line.Text().map(|h| h.to_string()).unwrap_or_default();
        let mut lx0 = f32::MAX;
        let mut ly0 = f32::MAX;
        let mut lx1 = f32::MIN;
        let mut ly1 = f32::MIN;
        if let Ok(ws) = line.Words() {
            for w in ws.into_iter() {
                let wt = w.Text().map(|h| h.to_string()).unwrap_or_default();
                let r = w.BoundingRect().unwrap_or(windows::Foundation::Rect { X: 0.0, Y: 0.0, Width: 0.0, Height: 0.0 });
                let (x, y) = (ox + r.X, oy + r.Y);
                lx0 = lx0.min(x);
                ly0 = ly0.min(y);
                lx1 = lx1.max(x + r.Width);
                ly1 = ly1.max(y + r.Height);
                words.push(OcrWord { text: wt, x, y, width: r.Width, height: r.Height, line_index: li });
            }
        }
        let (x, y, width, height) = if lx0 <= lx1 && ly0 <= ly1 {
            (lx0, ly0, lx1 - lx0, ly1 - ly0)
        } else {
            (ox, oy, crop.source.width as f32, crop.source.height as f32)
        };
        lines.push(OcrLine { text, x, y, width, height, line_index: li });
    }
    let language = engine.RecognizerLanguage().and_then(|l| l.LanguageTag()).map(|h| h.to_string()).ok();
    Ok(OcrOutput { words, lines, language, backend: "Windows.Media.Ocr".into(), source_rect: crop.source })
}

// ---------------------------------------------------------------------------
// WGC capture (windows-capture 2.x)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureMode {
    PrimaryMonitor,
    Monitor(usize),
    Window(isize),
}

impl CaptureMode {
    pub fn label(&self) -> String {
        match self {
            CaptureMode::PrimaryMonitor => "monitor:primary".into(),
            CaptureMode::Monitor(i) => format!("monitor:{i}"),
            CaptureMode::Window(h) => format!("window:{h}"),
        }
    }
}

#[cfg(windows)]
mod capture_backend {
    use super::*;
    use std::sync::mpsc;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use windows_capture::capture::{
        CaptureControl, Context, GraphicsCaptureApiHandler,
    };
    use windows_capture::frame::Frame;
    use windows_capture::graphics_capture_api::InternalCaptureControl;
    use windows_capture::monitor::Monitor;
    use windows_capture::settings::{
        ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings, MinimumUpdateIntervalSettings,
        SecondaryWindowSettings, Settings,
    };
    use windows_capture::window::Window;

    type HandlerError = Box<dyn std::error::Error + Send + Sync>;

    struct Sink {
        seq: u64,
        latest: Option<CapturedFrame>,
        closed: bool,
        last_error: Option<String>,
    }

    struct CaptureFlags {
        sink: Arc<Mutex<Sink>>,
    }

    struct WgcHandler {
        sink: Arc<Mutex<Sink>>,
    }

    impl GraphicsCaptureApiHandler for WgcHandler {
        type Flags = CaptureFlags;
        type Error = HandlerError;

        fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
            Ok(Self { sink: ctx.flags.sink })
        }

        fn on_frame_arrived(&mut self, frame: &mut Frame, _control: InternalCaptureControl) -> Result<(), Self::Error> {
            let width = frame.width();
            let height = frame.height();
            // Honest dirty-region metadata: whatever WGC reports, or none.
            let dirty: Vec<DirtyRect> = frame
                .dirty_regions()
                .map(|regions| {
                    regions
                        .into_iter()
                        .filter(|r| r.width > 0 && r.height > 0)
                        .map(|r| {
                            let x = r.x.max(0) as u32;
                            let y = r.y.max(0) as u32;
                            let w = (r.width as u32).min(width.saturating_sub(x));
                            let h = (r.height as u32).min(height.saturating_sub(y));
                            DirtyRect { x, y, width: w, height: h }
                        })
                        .filter(|r| r.width > 0 && r.height > 0)
                        .collect()
                })
                .unwrap_or_default();
            let ts_us = frame.timestamp().map(|t| (t.Duration.max(0) / 10) as u64).unwrap_or(0);
            let buffer = frame.buffer()?;
            let mut scratch: Vec<u8> = Vec::new();
            let pixels: Vec<u8> = buffer.as_nopadding_buffer(&mut scratch).to_vec();
            let mut sink = self.sink.lock().unwrap();
            sink.seq += 1;
            let seq = sink.seq;
            let n = pixels.len();
            sink.latest = Some(CapturedFrame {
                meta: FrameMeta {
                    frame_seq: seq,
                    timestamp_qpc_us: ts_us,
                    width,
                    height,
                    stride: width * 4,
                    pixel_format: "bgra8".into(),
                    backend: "windows-capture/wgc".into(),
                    dirty_rects: dirty.clone(),
                    dirty_region_source: if dirty.is_empty() { "none_reported".into() } else { "wgc_dirty_regions".into() },
                    bytes: n,
                },
                pixels,
            });
            Ok(())
        }

        fn on_closed(&mut self) -> Result<(), Self::Error> {
            let mut sink = self.sink.lock().unwrap();
            sink.closed = true;
            if sink.last_error.is_none() {
                sink.last_error = Some("capture item closed by the OS".into());
            }
            Ok(())
        }
    }

    pub struct CaptureBackend {
        sink: Arc<Mutex<Sink>>,
        control: Option<CaptureControl<WgcHandler, HandlerError>>,
        mode: Option<CaptureMode>,
    }

    impl CaptureBackend {
        pub fn new() -> Self {
            Self {
                sink: Arc::new(Mutex::new(Sink { seq: 0, latest: None, closed: false, last_error: None })),
                control: None,
                mode: None,
            }
        }

        pub fn active_mode(&self) -> Option<CaptureMode> {
            self.mode
        }

        pub fn stop(&mut self) {
            if let Some(c) = self.control.take() {
                let _ = c.stop();
            }
            self.mode = None;
        }

        fn start(&mut self, mode: CaptureMode) -> Result<(), SenseError> {
            self.stop();
            {
                let mut sink = self.sink.lock().unwrap();
                sink.seq = 0;
                sink.latest = None;
                sink.closed = false;
                sink.last_error = None;
            }
            let flags = CaptureFlags { sink: self.sink.clone() };
            let (cursor, border, secondary, interval, dirty, fmt) = (
                CursorCaptureSettings::WithoutCursor,
                DrawBorderSettings::WithoutBorder,
                SecondaryWindowSettings::Default,
                MinimumUpdateIntervalSettings::Default,
                DirtyRegionSettings::Default,
                ColorFormat::Bgra8,
            );
            let control = match mode {
                CaptureMode::PrimaryMonitor | CaptureMode::Monitor(_) => {
                    let monitor = match mode {
                        CaptureMode::PrimaryMonitor => Monitor::primary(),
                        CaptureMode::Monitor(i) => Monitor::from_index(i),
                        _ => unreachable!(),
                    }
                    .map_err(|e| SenseError::new("CAPTURE_UNAVAILABLE", format!("monitor lookup: {e}")))?;
                    let settings = Settings::new(monitor, cursor, border, secondary, interval, dirty, fmt, flags);
                    WgcHandler::start_free_threaded(settings)
                }
                CaptureMode::Window(hwnd) => {
                    let window = Window::from_raw_hwnd(hwnd as *mut std::ffi::c_void);
                    if !window.is_valid() {
                        return Err(SenseError::new("CAPTURE_UNAVAILABLE", format!("window handle {hwnd} is not valid")));
                    }
                    let settings = Settings::new(window, cursor, border, secondary, interval, dirty, fmt, flags);
                    WgcHandler::start_free_threaded(settings)
                }
            }
            .map_err(|e| SenseError::new("CAPTURE_UNAVAILABLE", format!("start capture: {e}")))?;
            self.control = Some(control);
            self.mode = Some(mode);
            self.wait_first_frame(Duration::from_millis(2500))
        }

        fn wait_first_frame(&mut self, timeout: Duration) -> Result<(), SenseError> {
            let start = Instant::now();
            loop {
                {
                    let sink = self.sink.lock().unwrap();
                    if sink.latest.is_some() {
                        return Ok(());
                    }
                    if sink.closed {
                        let msg = sink.last_error.clone().unwrap_or_else(|| "capture closed".into());
                        return Err(SenseError::new("CAPTURE_CLOSED", msg));
                    }
                }
                if let Some(c) = &self.control {
                    if c.is_finished() {
                        // Thread finished before a frame arrived; check the sink once more.
                        let sink = self.sink.lock().unwrap();
                        if sink.latest.is_some() {
                            return Ok(());
                        }
                        return Err(SenseError::new(
                            "CAPTURE_FAILED",
                            sink.last_error.clone().unwrap_or_else(|| "capture thread exited without producing a frame".into()),
                        ));
                    }
                }
                if start.elapsed() >= timeout {
                    return Err(SenseError::new("CAPTURE_TIMEOUT", "timed out waiting for the first WGC frame"));
                }
                std::thread::sleep(Duration::from_millis(8));
            }
        }

        /// Returns the latest frame, starting (or switching) the capture session if needed.
        pub fn frame(&mut self, mode: CaptureMode, timeout_ms: u64) -> Result<CapturedFrame, SenseError> {
            let need_start = self.mode != Some(mode) || self.control.is_none();
            if need_start {
                self.start(mode)?;
            } else {
                // Session might have been closed by the OS; surface a typed error rather than hanging.
                let (closed, has_latest) = {
                    let s = self.sink.lock().unwrap();
                    (s.closed, s.latest.is_some())
                };
                if closed {
                    self.start(mode)?;
                } else if !has_latest {
                    self.wait_first_frame(Duration::from_millis(timeout_ms))?;
                }
            }
            let latest = self.sink.lock().unwrap().latest.clone();
            latest.ok_or_else(|| SenseError::new("CAPTURE_FAILED", "capture produced no frame"))
        }

        pub fn latest(&self) -> Option<CapturedFrame> {
            self.sink.lock().unwrap().latest.clone()
        }
    }

    impl Default for CaptureBackend {
        fn default() -> Self {
            Self::new()
        }
    }

    // Keep `mpsc` import meaningful for future async signalling.
    #[allow(dead_code)]
    fn _unused(_: mpsc::Sender<()>) {}
}

#[cfg(windows)]
pub use capture_backend::CaptureBackend;

/// High-level capture manager used by the IPC layer.
pub struct CaptureManager {
    #[cfg(windows)]
    backend: capture_backend::CaptureBackend,
    #[cfg(not(windows))]
    _priv: (),
}

impl Default for CaptureManager {
    fn default() -> Self {
        Self::new()
    }
}

impl CaptureManager {
    pub fn new() -> Self {
        #[cfg(windows)]
        {
            Self { backend: capture_backend::CaptureBackend::new() }
        }
        #[cfg(not(windows))]
        {
            Self { _priv: () }
        }
    }

    /// Captures (or returns the latest) frame for `mode`.
    pub fn frame(&mut self, mode: CaptureMode, timeout_ms: u64) -> Result<CapturedFrame, SenseError> {
        #[cfg(windows)]
        {
            self.backend.frame(mode, timeout_ms)
        }
        #[cfg(not(windows))]
        {
            let _ = (mode, timeout_ms);
            Err(SenseError::new("CAPTURE_UNAVAILABLE", "WGC capture requires Windows"))
        }
    }

    pub fn latest(&self) -> Option<CapturedFrame> {
        #[cfg(windows)]
        {
            self.backend.latest()
        }
        #[cfg(not(windows))]
        {
            None
        }
    }

    pub fn stop(&mut self) {
        #[cfg(windows)]
        {
            self.backend.stop();
        }
    }
}

// ---------------------------------------------------------------------------
// Tests (pure logic, any platform)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn crop_bgra_full_and_sub_rect() {
        // 2x2 BGRA frame: each pixel distinct
        let px: Vec<u8> = (0u8..16).collect();
        let full = crop_bgra(&px, 2, 2, None).unwrap();
        assert_eq!(full.pixels, px);
        assert_eq!(full.source, Rect { x: 0, y: 0, width: 2, height: 2 });
        // bottom-right pixel only
        let c = crop_bgra(&px, 2, 2, Some(Rect { x: 1, y: 1, width: 1, height: 1 })).unwrap();
        assert_eq!(c.pixels, vec![12, 13, 14, 15]);
        // single row
        let c = crop_bgra(&px, 2, 2, Some(Rect { x: 0, y: 1, width: 2, height: 1 })).unwrap();
        assert_eq!(c.pixels, vec![8, 9, 10, 11, 12, 13, 14, 15]);
    }

    #[test]
    fn crop_bgra_clips_and_rejects_bad_input() {
        let px = vec![0u8; 2 * 2 * 4];
        let c = crop_bgra(&px, 2, 2, Some(Rect { x: 1, y: 1, width: 10, height: 10 })).unwrap();
        assert_eq!(c.width, 1);
        assert_eq!(c.height, 1);
        assert_eq!(c.source, Rect { x: 1, y: 1, width: 1, height: 1 });
        assert_eq!(crop_bgra(&px, 2, 2, Some(Rect { x: 5, y: 5, width: 1, height: 1 })).unwrap_err().code, "INVALID_RECT");
        assert_eq!(crop_bgra(&px, 2, 2, Some(Rect { x: 0, y: 0, width: 0, height: 1 })).unwrap_err().code, "INVALID_RECT");
        assert_eq!(crop_bgra(&px[..10], 2, 2, None).unwrap_err().code, "INVALID_FRAME");
        assert_eq!(crop_bgra(&px, 0, 2, None).unwrap_err().code, "INVALID_FRAME");
    }

    #[test]
    fn kind_normalisation() {
        assert_eq!(normalize_kind("Edit"), "edit");
        assert_eq!(normalize_kind("ListItem"), "list_item");
        assert_eq!(normalize_kind("Window"), "window");
        assert_eq!(normalize_kind("Custom"), "custom");
        assert_eq!(normalize_kind("Button"), "button");
    }

    fn raw(ct: &str) -> RawElement {
        RawElement {
            control_type: ct.into(),
            name: "  ".into(),
            value: Some("hello".into()),
            automation_id: Some("auto1".into()),
            class_name: Some("Edit".into()),
            process_id: Some(42),
            rect: Rect { x: 1, y: 2, width: 30, height: 20 },
            is_password: false,
            enabled: true,
            depth: 3,
            seq: 7,
        }
    }

    #[test]
    fn candidate_shaping_plain_edit() {
        let c = shape_candidate(&raw("Edit"));
        assert_eq!(c.id, "uia:7:auto1");
        assert_eq!(c.kind, "edit");
        assert_eq!(c.label, "hello");
        assert_eq!(c.text.as_deref(), Some("hello"));
        assert!(!c.hard_protected);
        assert!(c.actionable);
        assert_eq!(c.r#box, Rect { x: 1, y: 2, width: 30, height: 20 });
    }

    #[test]
    fn candidate_shaping_password_is_hard_protected_and_value_suppressed() {
        let mut r = raw("Edit");
        r.is_password = true;
        r.name = "Password".into();
        let c = shape_candidate(&r);
        assert!(c.hard_protected);
        assert!(!c.actionable);
        assert!(c.text.is_none(), "protected value must never leak into candidates");
        assert_eq!(c.label, "Password");
        let json = serde_json::to_string(&c).unwrap();
        assert!(!json.contains("hello"));
    }

    #[test]
    fn candidate_json_is_runtime_scene_candidate_shaped() {
        let c = shape_candidate(&raw("Button"));
        let v: serde_json::Value = serde_json::to_value(&c).unwrap();
        assert!(v.get("id").is_some());
        assert!(v.get("kind").is_some());
        assert!(v.get("label").is_some());
        let b = v.get("box").unwrap();
        for k in ["x", "y", "width", "height"] {
            assert!(b.get(k).is_some(), "box.{k} missing");
        }
        assert_eq!(v.get("hardProtected").unwrap(), &serde_json::Value::Bool(false));
        // Non-editable kinds carry no text field.
        assert!(v.get("text").is_none());
    }

    #[test]
    fn uia_limits_clamp() {
        let l = UiaLimits { max_depth: 99, max_nodes: 0 }.clamped();
        assert_eq!(l.max_depth, 16);
        assert_eq!(l.max_nodes, 1);
        let d = UiaLimits::default();
        assert_eq!((d.max_depth, d.max_nodes), (8, 400));
    }

    #[test]
    fn hotkey_parsing() {
        use global_hotkey::hotkey::{Code, Modifiers};
        assert_eq!(parse_code("a").unwrap(), Code::KeyA);
        assert_eq!(parse_code("Z").unwrap(), Code::KeyZ);
        assert_eq!(parse_code("7").unwrap(), Code::Digit7);
        assert_eq!(parse_code("esc").unwrap(), Code::Escape);
        assert_eq!(parse_code("Enter").unwrap(), Code::Enter);
        assert_eq!(parse_code("space").unwrap(), Code::Space);
        assert_eq!(parse_code("F9").unwrap(), Code::F9);
        assert_eq!(parse_code("f24").unwrap(), Code::F24);
        assert!(parse_code("nope-key").is_err());
        assert_eq!(parse_code("").unwrap_err().code, "HOTKEY_INVALID");
        assert!(parse_code("f36").is_err());
        let m = parse_modifiers(&["Ctrl".into(), "ALT".into(), "win".into()]).unwrap();
        assert!(m.contains(Modifiers::CONTROL) && m.contains(Modifiers::ALT) && m.contains(Modifiers::META));
        assert!(!m.contains(Modifiers::SHIFT));
        assert_eq!(canonical_modifiers(m), vec!["ctrl", "alt", "super"]);
        assert!(parse_modifiers(&["hyper".into()]).is_err());
        assert!(parse_modifiers(&[]).unwrap().is_empty());
    }

    #[test]
    fn hotkey_spec_serde() {
        let spec: HotkeySpec = serde_json::from_str(r#"{"id":"trigger","key":"space","modifiers":["ctrl","alt"]}"#).unwrap();
        assert_eq!(spec.id.as_deref(), Some("trigger"));
        assert!(!spec.repeat);
        let ev = HotkeyEvent { hotkey_id: 3, id: Some("trigger".into()), state: "pressed".into() };
        let v = serde_json::to_value(&ev).unwrap();
        assert_eq!(v["hotkeyId"], 3);
        assert_eq!(v["state"], "pressed");
    }

    #[test]
    fn sense_error_serde() {
        let e = SenseError::new("CAPTURE_TIMEOUT", "x");
        let v = serde_json::to_value(&e).unwrap();
        assert_eq!(v["code"], "CAPTURE_TIMEOUT");
        assert_eq!(v["message"], "x");
    }
}
