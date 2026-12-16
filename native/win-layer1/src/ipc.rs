//! NDJSON-over-stdio IPC server (`win-layer1` ↔ `@inframe/runtime` `NativeLayer1Client`).
//!
//! # Protocol
//! One JSON object per line, UTF-8, `\n` terminated, over the daemon's stdin/stdout
//! (stderr is reserved for human diagnostics). Requests and responses are correlated by
//! the caller-supplied `id` (number or string), echoed verbatim.
//!
//! Request:  `{ "id": <number|string>, "method": "<name>", "params": { ... } }` (`params` optional)
//! Response: `{ "id": <same>, "ok": true,  "result": { ... } }`
//!           `{ "id": <same>, "ok": false, "error": { "code": "<UPPER_SNAKE>", "message": "..." } }`
//! A line that is not valid JSON / not a request object yields `id: null`, `ok: false`,
//! `error.code = "BAD_REQUEST"` and the connection stays open.
//!
//! ## Methods
//! | method | params | result |
//! |---|---|---|
//! | `init` | `{ capabilities?: { overlay?, capture?, uia?, hotkey?, ocr?, input?, actions? }, overlay?: { excludeFromCapture?, visible?, bounds? } }` | `{ version, protocol, pid, osBuild, initializedAtMs, overlay: OverlayInfo \| null, capabilities, qpc: { counter, frequency } }` |
//! | `overlay/apply` | `{ ops: PaintOp[] }` (`upsert`/`remove`/`clear_all`) | `{ applied, activeCount }` |
//! | `overlay/bounds` | `{}` | `OverlayInfo` |
//! | `overlay/control` | `ControlRequest` (`info`,`show`,`hide`,`move`,`resize`,`set_bounds`,`recreate`,`reapply_affinity`,`focus_borrow`,`focus_release`,`focus_key`) | `OverlayInfo` |
//! | `sense/snapshot` | `{ mode?: "primary"\|"monitor"\|"window", monitorIndex?, hwnd?, includePixels?, timeoutMs? }` | `{ frame: FrameMeta, mode, pixelsBase64?, pixelsEncoding? }` |
//! | `sense/uia` | `{ maxDepth?, maxNodes?, rootHwnd? }` | `UiaSnapshot` (`{ candidates, nodesVisited, truncated, limits, backend }`) |
//! | `sense/ocr` | `{ rect?, mode?, monitorIndex?, hwnd?, timeoutMs? }` | `OcrOutput` (`{ words, lines, language?, backend, sourceRect }`) |
//! | `hotkey/register` | `{ hotkeys: [{ id?, key, modifiers?, repeat? }] }` | `{ registered: [{ id, hotkeyId, key, modifiers }] }` |
//! | `hotkey/poll` | `{}` | `{ events: [{ hotkeyId, id?, state: "pressed"\|"released" }] }` |
//! | `act/execute` | `{ action: ActionOp, preview?, permissionMode?, confirmed? }` | `ActionResult` (`{ id, kind, state, summary, undoAvailable, previewed }`) |
//! | `act/rollback` | `{ id? }` (omitted → LIFO rollback of everything) | `{ rolledBack: string[], count, skipped? }` |
//! | `input/poll` | `{}` | `{ signals: [{ type: "physical_pointer_takeover", dx, dy } \| { type: "double_esc_panic_stop", intervalMs }] }` |
//! | `ai/status` | `{}` | `{ backend: "directml"\|"stub", onnxDirectmlCompiled, deviceId, modelCount, models: [ModelSpec], loadedModels, gazeStreamActive, asrSessionActive }` |
//! | `ai/load-model` | `{ modelId, modelPath }` | `{ modelId, loadedModels }` |
//! | `ai/gaze` | `{ frame: { width, height, format?, stride?, dataBase64 }, tsMs? }` | `{ tsMs, sample: ExternalGazeSample \| null, lastTsMs }` |
//! | `ai/segment` | `{ frame, points: [{ x, y, foreground? }] }` | `SegmentationResult` (`sourceWidth`, `areaPx`, `boxPx`, `maskRle`, ...) |
//! | `ai/elements` | `{ sourceWidth, sourceHeight, detections: [{ box: [x1,y1,x2,y2], confidence, kind?, label, text? }] }` | `{ count, elements: SceneCandidate[] }` |
//! | `ai/asr/start` | `{ vocab: string[], speechRmsThreshold? }` | `{ active: true }` |
//! | `ai/asr/push` | `{ pcmBase64, flush? }` | `{ events, bindableWords, isSpeaking }` |
//! | `anchor/snapshot` | `{ hwnd, policy?: "on_foreground"\|"follow_surface" }` | `{ foregroundHwnd, windowCount, target: SurfaceVisibility, policy }` (P3 Z-order visible region) |
//! | `anchor/watch` | `{ enable?: boolean }` | `{ watching: boolean }` — `SetWinEventHook` foreground/minimize/location watcher |
//! | `anchor/poll` | `{}` | `{ events: [{ kind, hwnd }] }` — drains WinEvent callbacks |
//! | `shutdown` | `{}` | `{ stopped: true }` — daemon exits after replying |
//! | `status` | `{}` | `{ initialized, overlay, capabilities, qpc }` (diagnostics) |
//!
//! `PaintOp` (identical to `runtime/src/types.ts`): `{ "op": "upsert", "id", "rect": {x,y,width,height},
//! "kind": "text"|"callout"|"outline"|"image_patch", "content", "zIndex"?, "ttlMs"?, "createdAt"? }`,
//! `{ "op": "remove", "id" }`, `{ "op": "clear_all" }`. Rect coordinates are physical pixels.
//! `ActionOp` (identical to runtime): `{ id, kind, summary, targetKind?, irreversible?, payload? }`.

use crate::act::{ActionEngine, ActionOp, ActError, ExecuteOptions, PermissionMode, RollbackReport};
use crate::ai::AiError;
use crate::anchor::{capture_snapshot, snapshot_json, VisibilityPolicy, WinEventWatcher};
use crate::ai_service::{
    AiService, AsrPushParams, AsrStartParams, ElementsParams, GazeParams, LoadModelParams,
    SegmentParams,
};
use crate::input::{InputMonitor, SignalRecord};
use crate::overlay::{ApplyReport, ControlRequest, OverlayConfig, OverlayController, OverlayError, OverlayInfo, PaintOp, Rect};
use crate::sense::{
    self, CaptureManager, CaptureMode, HotkeyRegistry, HotkeyRegistration, HotkeySpec, SceneCandidate, SenseError,
    UiaLimits,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const PROTOCOL_VERSION: &str = "inframe-win-layer1/1";
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
pub struct Request {
    #[serde(default)]
    pub id: Value,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IpcError {
    pub code: String,
    pub message: String,
}

impl IpcError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.to_string(), message: message.into() }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Response {
    pub id: Value,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<IpcError>,
}

impl Response {
    pub fn ok(id: Value, result: Value) -> Self {
        Self { id, ok: true, result: Some(result), error: None }
    }
    pub fn err(id: Value, error: IpcError) -> Self {
        Self { id, ok: false, result: None, error: Some(error) }
    }
}

impl From<OverlayError> for IpcError {
    fn from(e: OverlayError) -> Self {
        let code = match &e {
            OverlayError::CaptureExclusionUnsupported(_) => "CAPTURE_EXCLUSION_UNSUPPORTED",
            OverlayError::InvalidOp(_) => "INVALID_PAINT_OP",
            OverlayError::Platform(_) => "PLATFORM_ERROR",
            OverlayError::Win32(_) => "OVERLAY_WIN32_ERROR",
            OverlayError::NotRunning => "OVERLAY_NOT_RUNNING",
        };
        IpcError::new(code, e.to_string())
    }
}

impl From<SenseError> for IpcError {
    fn from(e: SenseError) -> Self {
        IpcError { code: e.code, message: e.message }
    }
}

impl From<ActError> for IpcError {
    fn from(e: ActError) -> Self {
        IpcError { code: e.code, message: e.message }
    }
}

impl From<AiError> for IpcError {
    fn from(e: AiError) -> Self {
        IpcError { code: e.code().to_ascii_uppercase(), message: e.to_string() }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CapabilityFlags {
    pub overlay: Option<bool>,
    pub capture: Option<bool>,
    pub uia: Option<bool>,
    pub hotkey: Option<bool>,
    pub ocr: Option<bool>,
    pub input: Option<bool>,
    pub actions: Option<bool>,
    pub ai: Option<bool>,
}

impl CapabilityFlags {
    fn on(v: Option<bool>) -> bool {
        v.unwrap_or(true)
    }
    pub fn overlay(&self) -> bool {
        Self::on(self.overlay)
    }
    pub fn capture(&self) -> bool {
        Self::on(self.capture)
    }
    pub fn uia(&self) -> bool {
        Self::on(self.uia)
    }
    pub fn hotkey(&self) -> bool {
        Self::on(self.hotkey)
    }
    pub fn ocr(&self) -> bool {
        Self::on(self.ocr)
    }
    pub fn input(&self) -> bool {
        Self::on(self.input)
    }
    pub fn actions(&self) -> bool {
        Self::on(self.actions)
    }
    pub fn ai(&self) -> bool {
        Self::on(self.ai)
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OverlayInitParams {
    pub exclude_from_capture: Option<bool>,
    pub visible: Option<bool>,
    pub bounds: Option<Rect>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InitParams {
    pub capabilities: CapabilityFlags,
    pub overlay: Option<OverlayInitParams>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SnapshotParams {
    pub mode: Option<String>,
    pub monitor_index: Option<usize>,
    pub hwnd: Option<i64>,
    pub include_pixels: Option<bool>,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UiaParams {
    pub max_depth: Option<u32>,
    pub max_nodes: Option<usize>,
    pub root_hwnd: Option<i64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OcrParams {
    pub rect: Option<Rect>,
    pub mode: Option<String>,
    pub monitor_index: Option<usize>,
    pub hwnd: Option<i64>,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HotkeyRegisterParams {
    pub hotkeys: Vec<HotkeySpec>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActExecuteParams {
    pub action: ActionOp,
    #[serde(default)]
    pub preview: bool,
    #[serde(default)]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default)]
    pub confirmed: Option<bool>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ActRollbackParams {
    pub id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityReport {
    pub overlay: bool,
    pub capture: bool,
    pub uia: bool,
    pub hotkey: bool,
    pub ocr: bool,
    pub input: bool,
    pub actions: bool,
    pub ai: bool,
    pub ai_backend: String,
    pub input_hook_active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_hook_error: Option<String>,
    pub uia_feature_compiled: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QpcHandshake {
    pub counter: i64,
    pub frequency: i64,
}

// ---------------------------------------------------------------------------
// Daemon
// ---------------------------------------------------------------------------

struct Enabled {
    overlay: bool,
    capture: bool,
    uia: bool,
    hotkey: bool,
    ocr: bool,
    input: bool,
    actions: bool,
    ai: bool,
}

impl Default for Enabled {
    fn default() -> Self {
        Self { overlay: true, capture: true, uia: true, hotkey: true, ocr: true, input: true, actions: true, ai: true }
    }
}

pub struct Daemon {
    initialized: bool,
    initialized_at_ms: u64,
    enabled: Enabled,
    overlay: Option<OverlayController>,
    capture: CaptureManager,
    hotkeys: HotkeyRegistry,
    input: Option<InputMonitor>,
    actions: ActionEngine,
    ai: AiService,
    anchor_events: WinEventWatcher,
    os_build: u32,
}

impl Default for Daemon {
    fn default() -> Self {
        Self::new()
    }
}

impl Daemon {
    pub fn new() -> Self {
        Self {
            initialized: false,
            initialized_at_ms: 0,
            enabled: Enabled::default(),
            overlay: None,
            capture: CaptureManager::new(),
            hotkeys: HotkeyRegistry::new(),
            input: None,
            actions: ActionEngine::new(),
            ai: AiService::default(),
            anchor_events: WinEventWatcher::new(),
            os_build: crate::host::os_build_number(),
        }
    }

    /// Handles one NDJSON line. Returns `(response_line, should_exit)`; blank lines yield `None`.
    pub fn handle_line(&mut self, line: &str) -> (Option<String>, bool) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return (None, false);
        }
        let req: Request = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(e) => {
                let resp = Response::err(Value::Null, IpcError::new("BAD_REQUEST", format!("malformed request JSON: {e}")));
                return (serialize_response(&resp), false);
            }
        };
        let id = if req.id.is_null() { Value::Null } else { req.id.clone() };
        if id.is_null() {
            let resp = Response::err(Value::Null, IpcError::new("BAD_REQUEST", "request is missing 'id'"));
            return (serialize_response(&resp), false);
        }
        let (resp, exit) = self.dispatch(&id, &req.method, req.params);
        (serialize_response(&resp), exit)
    }

    /// Handles a parsed request; returns the response and whether the daemon should exit.
    pub fn dispatch(&mut self, id: &Value, method: &str, params: Value) -> (Response, bool) {
        if method == "shutdown" {
            let res = self.shutdown();
            let resp = match res {
                Ok(v) => Response::ok(id.clone(), v),
                Err(e) => Response::err(id.clone(), e),
            };
            return (resp, true);
        }
        match self.dispatch_inner(method, params) {
            Ok(result) => (Response::ok(id.clone(), result), false),
            Err(e) => (Response::err(id.clone(), e), false),
        }
    }

    fn parse<T: for<'de> Deserialize<'de>>(params: Value) -> Result<T, IpcError> {
        let params = if params.is_null() { json!({}) } else { params };
        serde_json::from_value(params).map_err(|e| IpcError::new("INVALID_PARAMS", e.to_string()))
    }

    fn require_init(&self) -> Result<(), IpcError> {
        if self.initialized {
            Ok(())
        } else {
            Err(IpcError::new("NOT_INITIALIZED", "call `init` before using this method"))
        }
    }

    fn resolve_capture_mode(p: &SnapshotParams) -> Result<CaptureMode, IpcError> {
        if let Some(h) = p.hwnd {
            return Ok(CaptureMode::Window(h as isize));
        }
        let mode = p.mode.as_deref().unwrap_or(if p.monitor_index.is_some() { "monitor" } else { "primary" });
        match mode {
            "primary" | "monitor:primary" => Ok(CaptureMode::PrimaryMonitor),
            "monitor" => Ok(CaptureMode::Monitor(p.monitor_index.unwrap_or(0))),
            "window" => Err(IpcError::new("INVALID_PARAMS", "mode 'window' requires 'hwnd'")),
            other => Err(IpcError::new("INVALID_PARAMS", format!("unknown capture mode '{other}'"))),
        }
    }

    fn capability_report(&self) -> CapabilityReport {
        let uia_compiled = cfg!(all(windows, feature = "uia"));
        CapabilityReport {
            overlay: self.overlay.is_some(),
            capture: self.enabled.capture,
            uia: self.enabled.uia && uia_compiled,
            hotkey: self.enabled.hotkey && self.hotkeys.available(),
            ocr: self.enabled.ocr && cfg!(windows),
            input: self.enabled.input,
            actions: self.enabled.actions,
            ai: self.enabled.ai,
            ai_backend: self.ai.backend().to_string(),
            input_hook_active: self.input.as_ref().map(|i| i.is_active()).unwrap_or(false),
            input_hook_error: self.input.as_ref().and_then(|i| if i.is_active() { None } else { i.start_error() }),
            uia_feature_compiled: uia_compiled,
        }
    }

    fn init_result(&self) -> Result<Value, IpcError> {
        let overlay: Option<OverlayInfo> = match &self.overlay {
            Some(o) => Some(o.info()?),
            None => None,
        };
        let qpc = crate::host::qpc_handshake();
        Ok(json!({
            "version": VERSION,
            "protocol": PROTOCOL_VERSION,
            "pid": std::process::id(),
            "osBuild": self.os_build,
            "initializedAtMs": self.initialized_at_ms,
            "overlay": overlay,
            "capabilities": self.capability_report(),
            "qpc": { "counter": qpc.counter, "frequency": qpc.frequency },
        }))
    }

    fn init(&mut self, p: InitParams) -> Result<Value, IpcError> {
        if self.initialized {
            return self.init_result();
        }
        let caps = &p.capabilities;
        self.enabled = Enabled {
            overlay: caps.overlay(),
            capture: caps.capture(),
            uia: caps.uia(),
            hotkey: caps.hotkey(),
            ocr: caps.ocr(),
            input: caps.input(),
            actions: caps.actions(),
            ai: caps.ai(),
        };
        if self.enabled.overlay {
            let op = p.overlay.unwrap_or_default();
            let cfg = OverlayConfig {
                exclude_from_capture: op.exclude_from_capture.unwrap_or(true),
                visible: op.visible.unwrap_or(true),
                bounds: op.bounds,
            };
            // Fail-closed: if the overlay cannot be created with capture exclusion we do not
            // silently continue without it.
            let controller = OverlayController::start(cfg).map_err(IpcError::from)?;
            self.overlay = Some(controller);
        }
        if self.enabled.input {
            self.input = Some(InputMonitor::start());
        }
        self.initialized_at_ms = crate::overlay::monotonic_ms();
        self.initialized = true;
        self.init_result()
    }

    fn shutdown(&mut self) -> Result<Value, IpcError> {
        self.anchor_events.stop();
        self.capture.stop();
        if let Some(mut i) = self.input.take() {
            i.stop();
        }
        if let Some(mut o) = self.overlay.take() {
            o.shutdown();
        }
        self.initialized = false;
        Ok(json!({ "stopped": true }))
    }

    fn overlay_ref(&self) -> Result<&OverlayController, IpcError> {
        self.overlay.as_ref().ok_or_else(|| IpcError::new("OVERLAY_DISABLED", "overlay capability is not enabled"))
    }

    fn dispatch_inner(&mut self, method: &str, params: Value) -> Result<Value, IpcError> {
        if method == "init" {
            let p: InitParams = Self::parse(params)?;
            return self.init(p);
        }
        if method == "status" {
            let qpc = crate::host::qpc_handshake();
            return Ok(json!({
                "initialized": self.initialized,
                "osBuild": self.os_build,
                "version": VERSION,
                "protocol": PROTOCOL_VERSION,
                "capabilities": self.capability_report(),
                "overlay": match &self.overlay { Some(o) => Some(o.info()?), None => None },
                "qpc": { "counter": qpc.counter, "frequency": qpc.frequency },
            }));
        }
        self.require_init()?;
        match method {
            "overlay/apply" => {
                #[derive(Deserialize)]
                struct P {
                    ops: Vec<PaintOp>,
                }
                let overlay = self.overlay_ref()?;
                let p: P = Self::parse(params)?;
                let report: ApplyReport = overlay.apply(&p.ops)?;
                Ok(serde_json::to_value(report).map_err(|e| IpcError::new("INTERNAL_ERROR", e.to_string()))?)
            }
            "overlay/bounds" => {
                let info = self.overlay_ref()?.info()?;
                Ok(serde_json::to_value(info).map_err(|e| IpcError::new("INTERNAL_ERROR", e.to_string()))?)
            }
            "overlay/control" => {
                let overlay = self.overlay_ref()?;
                let req: ControlRequest = Self::parse(params)?;
                let info = overlay.control(req)?;
                Ok(serde_json::to_value(info).map_err(|e| IpcError::new("INTERNAL_ERROR", e.to_string()))?)
            }
            "sense/snapshot" => {
                if !self.enabled.capture {
                    return Err(IpcError::new("CAPTURE_DISABLED", "capture capability is not enabled"));
                }
                let p: SnapshotParams = Self::parse(params)?;
                let mode = Self::resolve_capture_mode(&p)?;
                let include_pixels = p.include_pixels.unwrap_or(false);
                let timeout = p.timeout_ms.unwrap_or(3000).min(30_000);
                let frame = self.capture.frame(mode, timeout)?;
                let mut out = json!({
                    "frame": frame.meta,
                    "mode": mode.label(),
                });
                if include_pixels {
                    if frame.pixels.len() > 32 * 1024 * 1024 {
                        return Err(IpcError::new(
                            "FRAME_TOO_LARGE",
                            format!("frame has {} bytes; inline pixels are capped at 32 MiB", frame.pixels.len()),
                        ));
                    }
                    out["pixelsBase64"] = Value::String(sense::base64_encode(&frame.pixels));
                    out["pixelsEncoding"] = Value::String("base64".into());
                }
                Ok(out)
            }
            "sense/uia" => {
                if !self.enabled.uia {
                    return Err(IpcError::new("UIA_DISABLED", "uia capability is not enabled"));
                }
                let p: UiaParams = Self::parse(params)?;
                let limits = UiaLimits {
                    max_depth: p.max_depth.unwrap_or(UiaLimits::default().max_depth),
                    max_nodes: p.max_nodes.unwrap_or(UiaLimits::default().max_nodes),
                };
                let snap = sense::collect_uia(limits, p.root_hwnd)?;
                Ok(serde_json::to_value(snap).map_err(|e| IpcError::new("INTERNAL_ERROR", e.to_string()))?)
            }
            "sense/ocr" => {
                if !self.enabled.ocr {
                    return Err(IpcError::new("OCR_DISABLED", "ocr capability is not enabled"));
                }
                if !self.enabled.capture {
                    return Err(IpcError::new("CAPTURE_DISABLED", "ocr needs capture to obtain a frame"));
                }
                let p: OcrParams = Self::parse(params)?;
                let sp = SnapshotParams {
                    mode: p.mode,
                    monitor_index: p.monitor_index,
                    hwnd: p.hwnd,
                    include_pixels: None,
                    timeout_ms: p.timeout_ms,
                };
                let mode = Self::resolve_capture_mode(&sp)?;
                let timeout = p.timeout_ms.unwrap_or(3000).min(30_000);
                let frame = self.capture.frame(mode, timeout)?;
                let out = sense::ocr_bgra(&frame.pixels, frame.meta.width as i32, frame.meta.height as i32, p.rect)?;
                Ok(serde_json::to_value(out).map_err(|e| IpcError::new("INTERNAL_ERROR", e.to_string()))?)
            }
            "hotkey/register" => {
                if !self.enabled.hotkey {
                    return Err(IpcError::new("HOTKEY_DISABLED", "hotkey capability is not enabled"));
                }
                let p: HotkeyRegisterParams = Self::parse(params)?;
                let registered: Vec<HotkeyRegistration> = self.hotkeys.register(&p.hotkeys)?;
                Ok(json!({ "registered": registered }))
            }
            "hotkey/poll" => {
                if !self.enabled.hotkey {
                    return Err(IpcError::new("HOTKEY_DISABLED", "hotkey capability is not enabled"));
                }
                let events = self.hotkeys.poll();
                Ok(json!({ "events": events }))
            }
            "act/execute" => {
                if !self.enabled.actions {
                    return Err(IpcError::new("ACTIONS_DISABLED", "actions capability is not enabled"));
                }
                let p: ActExecuteParams = Self::parse(params)?;
                let opts = ExecuteOptions { preview: p.preview, permission_mode: p.permission_mode, confirmed: p.confirmed };
                let result = self.actions.execute(p.action, &opts)?;
                Ok(serde_json::to_value(result).map_err(|e| IpcError::new("INTERNAL_ERROR", e.to_string()))?)
            }
            "act/rollback" => {
                if !self.enabled.actions {
                    return Err(IpcError::new("ACTIONS_DISABLED", "actions capability is not enabled"));
                }
                let p: ActRollbackParams = Self::parse(params)?;
                let report: RollbackReport = self.actions.rollback(p.id.as_deref())?;
                Ok(serde_json::to_value(report).map_err(|e| IpcError::new("INTERNAL_ERROR", e.to_string()))?)
            }
            "input/poll" => {
                let monitor = self
                    .input
                    .as_ref()
                    .ok_or_else(|| IpcError::new("INPUT_HOOK_UNAVAILABLE", "input monitoring is not enabled"))?;
                let signals: Vec<SignalRecord> = monitor.poll().map_err(|(c, m)| IpcError::new(&c, m))?;
                Ok(json!({ "signals": signals }))
            }
            "ai/status" => {
                if !self.enabled.ai {
                    return Err(IpcError::new("AI_DISABLED", "ai capability is not enabled"));
                }
                Ok(self.ai.status())
            }
            "ai/load-model" => {
                if !self.enabled.ai {
                    return Err(IpcError::new("AI_DISABLED", "ai capability is not enabled"));
                }
                let p: LoadModelParams = Self::parse(params)?;
                Ok(self.ai.load_model(p)?)
            }
            "ai/gaze" => {
                if !self.enabled.ai {
                    return Err(IpcError::new("AI_DISABLED", "ai capability is not enabled"));
                }
                let p: GazeParams = Self::parse(params)?;
                Ok(self.ai.gaze(p)?)
            }
            "ai/segment" => {
                if !self.enabled.ai {
                    return Err(IpcError::new("AI_DISABLED", "ai capability is not enabled"));
                }
                let p: SegmentParams = Self::parse(params)?;
                Ok(self.ai.segment(p)?)
            }
            "ai/elements" => {
                if !self.enabled.ai {
                    return Err(IpcError::new("AI_DISABLED", "ai capability is not enabled"));
                }
                let p: ElementsParams = Self::parse(params)?;
                Ok(self.ai.elements(p)?)
            }
            "ai/asr/start" => {
                if !self.enabled.ai {
                    return Err(IpcError::new("AI_DISABLED", "ai capability is not enabled"));
                }
                let p: AsrStartParams = Self::parse(params)?;
                Ok(self.ai.asr_start(p)?)
            }
            "ai/asr/push" => {
                if !self.enabled.ai {
                    return Err(IpcError::new("AI_DISABLED", "ai capability is not enabled"));
                }
                let p: AsrPushParams = Self::parse(params)?;
                Ok(self.ai.asr_push(p)?)
            }
            "anchor/snapshot" => {
                #[derive(Deserialize)]
                struct P {
                    hwnd: i64,
                    #[serde(default)]
                    policy: Option<String>,
                }
                let p: P = Self::parse(params)?;
                let policy = match p.policy.as_deref() {
                    None | Some("on_foreground") => VisibilityPolicy::OnForeground,
                    Some("follow_surface") => VisibilityPolicy::FollowSurface,
                    Some(other) => return Err(IpcError::new("INVALID_PARAMS", format!("unknown anchor policy '{other}'"))),
                };
                let snapshot = capture_snapshot().map_err(|e| IpcError::new("ANCHOR_UNAVAILABLE", e))?;
                Ok(snapshot_json(&snapshot, p.hwnd, policy))
            }
            "anchor/watch" => {
                #[derive(Deserialize)]
                struct P {
                    #[serde(default)]
                    enable: Option<bool>,
                }
                let p: P = Self::parse(params)?;
                if p.enable.unwrap_or(true) {
                    self.anchor_events.start().map_err(|e| IpcError::new("ANCHOR_UNAVAILABLE", e))?;
                } else {
                    self.anchor_events.stop();
                }
                Ok(json!({ "watching": self.anchor_events.is_running() }))
            }
            "anchor/poll" => Ok(json!({ "events": self.anchor_events.drain() })),
            other => Err(IpcError::new("METHOD_NOT_FOUND", format!("unknown method '{other}'"))),
        }
    }
}

fn serialize_response(resp: &Response) -> Option<String> {
    serde_json::to_string(resp).ok()
}

// Re-exported for the main loop / tests.
pub fn parse_request_line(line: &str) -> Result<Request, IpcError> {
    serde_json::from_str(line).map_err(|e| IpcError::new("BAD_REQUEST", e.to_string()))
}

#[allow(dead_code)]
pub fn candidate_ids(snap: &sense::UiaSnapshot) -> Vec<&str> {
    snap.candidates.iter().map(|c: &SceneCandidate| c.id.as_str()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn malformed_json_is_bad_request_with_null_id() {
        let mut d = Daemon::new();
        let (line, exit) = d.handle_line("{not json");
        assert!(!exit);
        let v: Value = serde_json::from_str(&line.unwrap()).unwrap();
        assert_eq!(v["ok"], false);
        assert!(v["id"].is_null());
        assert_eq!(v["error"]["code"], "BAD_REQUEST");
        assert!(v["result"].is_null());
    }

    #[test]
    fn anchor_methods_are_wired_into_ipc() {
        let mut d = Daemon::new();
        let (l, _) = d.handle_line(
            r#"{"id":1,"method":"init","params":{"capabilities":{"overlay":false,"capture":false,"uia":false,"hotkey":false,"input":false,"actions":false,"ai":false}}}"#,
        );
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["ok"], true, "{v}");

        let (l, _) = d.handle_line(r#"{"id":2,"method":"anchor/watch","params":{"enable":false}}"#);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["result"]["watching"], false, "{v}");

        let (l, _) = d.handle_line(r#"{"id":3,"method":"anchor/poll","params":{}}"#);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert!(v["result"]["events"].as_array().unwrap().is_empty(), "{v}");

        let (l, _) = d.handle_line(r#"{"id":4,"method":"anchor/snapshot","params":{"hwnd":1,"policy":"bogus"}}"#);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["error"]["code"], "INVALID_PARAMS", "{v}");

        if let Ok(snapshot) = crate::anchor::capture_snapshot() {
            let hwnd = snapshot.foreground_hwnd;
            let req = format!(r#"{{"id":5,"method":"anchor/snapshot","params":{{"hwnd":{hwnd}}}}}"#);
            let (l, _) = d.handle_line(&req);
            let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
            assert_eq!(v["ok"], true, "{v}");
            assert_eq!(v["result"]["foregroundHwnd"], hwnd);
            assert_eq!(v["result"]["target"]["foreground"], true);
            assert_eq!(v["result"]["policy"], "on_foreground");
        } else {
            let (l, _) = d.handle_line(r#"{"id":5,"method":"anchor/snapshot","params":{"hwnd":1}}"#);
            let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
            assert_eq!(v["error"]["code"], "ANCHOR_UNAVAILABLE", "{v}");
        }
    }

    #[test]
    fn blank_lines_are_ignored() {
        let mut d = Daemon::new();
        assert_eq!(d.handle_line("   \r\n"), (None, false));
    }

    #[test]
    fn missing_id_and_missing_method_are_rejected() {
        let mut d = Daemon::new();
        let (l, _) = d.handle_line(r#"{"method":"status"}"#);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["error"]["code"], "BAD_REQUEST");
        let (l, _) = d.handle_line(r#"{"id":5}"#);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["error"]["code"], "BAD_REQUEST");
        assert_eq!(v["id"], Value::Null);
    }

    #[test]
    fn unknown_method_and_not_initialized() {
        let mut d = Daemon::new();
        let (l, exit) = d.handle_line(r#"{"id":"a","method":"overlay/bounds","params":{}}"#);
        assert!(!exit);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["id"], "a");
        assert_eq!(v["ok"], false);
        assert_eq!(v["error"]["code"], "NOT_INITIALIZED");
        let (l, _) = d.handle_line(r#"{"id":2,"method":"status","params":{}}"#);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["result"]["initialized"], false);
        assert_eq!(v["id"], 2);
        // status works before init and reports build/QPC diagnostics
        assert!(v["result"]["osBuild"].is_number());
        assert!(v["result"]["qpc"]["frequency"].as_i64().unwrap() > 0);
    }

    #[test]
    fn init_without_overlay_and_capability_gating() {
        let mut d = Daemon::new();
        let (l, _) = d.handle_line(
            r#"{"id":1,"method":"init","params":{"capabilities":{"overlay":false,"input":false,"hotkey":false,"actions":false}}}"#,
        );
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["ok"], true, "{v}");
        assert!(v["result"]["overlay"].is_null());
        assert_eq!(v["result"]["protocol"], PROTOCOL_VERSION);
        assert_eq!(v["result"]["capabilities"]["overlay"], false);
        assert!(v["result"]["qpc"]["counter"].as_i64().unwrap() != 0);
        assert_eq!(v["result"]["osBuild"].is_number(), true);
        // overlay is disabled → typed error
        let (l, _) = d.handle_line(r#"{"id":2,"method":"overlay/bounds","params":{}}"#);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["error"]["code"], "OVERLAY_DISABLED");
        // actions disabled → typed error
        let (l, _) =
            d.handle_line(r#"{"id":3,"method":"act/execute","params":{"action":{"id":"a","kind":"x","summary":"s"}}}"#);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["error"]["code"], "ACTIONS_DISABLED");
        // input disabled
        let (l, _) = d.handle_line(r#"{"id":4,"method":"input/poll","params":{}}"#);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["error"]["code"], "INPUT_HOOK_UNAVAILABLE");
        // hotkey disabled
        let (l, _) = d.handle_line(r#"{"id":5,"method":"hotkey/poll","params":{}}"#);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["error"]["code"], "HOTKEY_DISABLED");
    }

    #[test]
    fn unicode_ids_are_echoed_and_shutdown_exits() {
        let mut d = Daemon::new();
        let (l, _) = d.handle_line(r#"{"id":"trace-42","method":"status","params":{}}"#);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["id"], "trace-42");
        let (l, exit) = d.handle_line(r#"{"id":99,"method":"shutdown","params":{}}"#);
        assert!(exit);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["result"]["stopped"], true);
        assert_eq!(v["id"], 99);
    }

    #[test]
    fn invalid_params_map_to_invalid_params() {
        let mut d = Daemon::new();
        let (l, _) = d.handle_line(r#"{"id":1,"method":"init","params":{"capabilities":{"overlay":false,"input":false}}}"#);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["ok"], true);
        let (l, _) = d.handle_line(r#"{"id":2,"method":"overlay/apply","params":{"ops":"nope"}}"#);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        // overlay disabled takes precedence over param shape
        assert_eq!(v["error"]["code"], "OVERLAY_DISABLED");
        let (l, _) = d.handle_line(r#"{"id":3,"method":"sense/snapshot","params":{"mode":"window"}}"#);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["error"]["code"], "INVALID_PARAMS");
        let (l, _) = d.handle_line(r#"{"id":4,"method":"sense/uia","params":{"maxDepth":"x"}}"#);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["error"]["code"], "INVALID_PARAMS");
    }

    #[test]
    fn sense_uia_without_feature_fails_closed() {
        if cfg!(all(windows, feature = "uia")) {
            return;
        }
        let mut d = Daemon::new();
        let (l, _) = d.handle_line(r#"{"id":1,"method":"init","params":{"capabilities":{"overlay":false,"input":false}}}"#);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["ok"], true);
        let (l, _) = d.handle_line(r#"{"id":2,"method":"sense/uia","params":{}}"#);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["error"]["code"], "UIA_DISABLED");
    }

    #[test]
    fn ai_methods_are_wired_into_ipc() {
        let mut d = Daemon::new();
        let (l, _) = d.handle_line(
            r#"{"id":1,"method":"init","params":{"capabilities":{"overlay":false,"input":false,"hotkey":false,"actions":false}}}"#,
        );
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["result"]["capabilities"]["ai"], true);
        assert_eq!(
            v["result"]["capabilities"]["aiBackend"],
            if cfg!(feature = "onnx-directml") { "directml" } else { "stub" }
        );

        let (l, _) = d.handle_line(r#"{"id":2,"method":"ai/status","params":{}}"#);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["result"]["modelCount"], 5);
        assert_eq!(v["result"]["onnxDirectmlCompiled"], cfg!(feature = "onnx-directml"));

        // ai/elements is pure CPU post-processing and needs no model weights.
        let (l, _) = d.handle_line(
            r#"{"id":3,"method":"ai/elements","params":{"sourceWidth":200,"sourceHeight":100,"detections":[{"box":[10,20,60,50],"confidence":0.9,"kind":"button","label":"Send","text":"Send"}]}}"#,
        );
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["result"]["count"], 1);
        assert_eq!(v["result"]["elements"][0]["id"], "elem-0001");
        assert_eq!(v["result"]["elements"][0]["label"], "Send");

        // Malformed frame data maps to typed AI errors, not panics.
        let (l, _) = d.handle_line(
            r#"{"id":4,"method":"ai/gaze","params":{"frame":{"width":8,"height":8,"format":"rgb8","dataBase64":"!!"}}}"#,
        );
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["error"]["code"], "INVALID_INPUT", "{v}");

        let rgba = sense::base64_encode(&vec![128u8; 8 * 8 * 3]);
        let gaze_req = format!(
            r#"{{"id":5,"method":"ai/gaze","params":{{"frame":{{"width":8,"height":8,"format":"rgb8","dataBase64":"{rgba}"}},"tsMs":1}}}}"#
        );
        let (l, _) = d.handle_line(&gaze_req);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["ok"], false, "{v}");
        assert!(
            ["BACKEND_UNAVAILABLE", "MODEL_NOT_FOUND", "BACKEND_ERROR"].contains(&v["error"]["code"].as_str().unwrap()),
            "unexpected code: {v}"
        );

        // ASR session lifecycle: silence produces no events and never touches the model.
        let (l, _) = d.handle_line(r#"{"id":6,"method":"ai/asr/start","params":{"vocab":["hello","world"]}}"#);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["result"]["active"], true, "{v}");
        let silence = sense::base64_encode(&vec![0u8; 640]);
        let push_req = format!(r#"{{"id":7,"method":"ai/asr/push","params":{{"pcmBase64":"{silence}"}}}}"#);
        let (l, _) = d.handle_line(&push_req);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["result"]["events"].as_array().unwrap().len(), 0);
        assert_eq!(v["result"]["isSpeaking"], false);
    }

    #[test]
    fn ai_capability_can_be_disabled() {
        let mut d = Daemon::new();
        let (l, _) = d.handle_line(
            r#"{"id":1,"method":"init","params":{"capabilities":{"overlay":false,"input":false,"hotkey":false,"actions":false,"ai":false}}}"#,
        );
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["result"]["capabilities"]["ai"], false);
        let (l, _) = d.handle_line(r#"{"id":2,"method":"ai/status","params":{}}"#);
        let v: Value = serde_json::from_str(&l.unwrap()).unwrap();
        assert_eq!(v["error"]["code"], "AI_DISABLED");
    }
}
