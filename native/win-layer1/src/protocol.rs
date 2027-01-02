use crate::ai::AsrWordEvent;
use crate::ambient_typing::AmbientTypingFocusKind;
use crate::ai_service::{AiStatus, SegmentationMaskRle};
use crate::document_text::PdfBackendStatus;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use serde_json::{Map, Value};

// ---- Round103: strict finite-float and rectangle deserialization guards ----
//
// JSON has no NaN/Infinity literals, but serde_json's default f32 path accepts a
// finite f64 that narrows to +-infinity (for example 1e39), and programmatic
// serde deserializers can hand us non-finite floats directly. Every protocol
// float field therefore goes through these helpers. Missing/wrong-type fields
// already fail via derive; these only add the finite check and never change
// the serialized wire shape.

fn deserialize_finite_f32<'de, D>(deserializer: D) -> Result<f32, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = f32::deserialize(deserializer)?;
    if value.is_finite() {
        Ok(value)
    } else {
        Err(serde::de::Error::custom("non-finite f32 is not allowed"))
    }
}

fn deserialize_optional_finite_f32<'de, D>(deserializer: D) -> Result<Option<f32>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    match Option::<f32>::deserialize(deserializer)? {
        Some(value) if !value.is_finite() => {
            Err(serde::de::Error::custom("non-finite f32 is not allowed"))
        }
        other => Ok(other),
    }
}

fn deserialize_finite_f64<'de, D>(deserializer: D) -> Result<f64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = f64::deserialize(deserializer)?;
    if value.is_finite() {
        Ok(value)
    } else {
        Err(serde::de::Error::custom("non-finite f64 is not allowed"))
    }
}

fn deserialize_optional_finite_f64<'de, D>(deserializer: D) -> Result<Option<f64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    match Option::<f64>::deserialize(deserializer)? {
        Some(value) if !value.is_finite() => {
            Err(serde::de::Error::custom("non-finite f64 is not allowed"))
        }
        other => Ok(other),
    }
}

fn deserialize_finite_f64_vec<'de, D>(deserializer: D) -> Result<Vec<f64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let values = Vec::<f64>::deserialize(deserializer)?;
    if values.iter().all(|value| value.is_finite()) {
        Ok(values)
    } else {
        Err(serde::de::Error::custom("non-finite f64 value is not allowed"))
    }
}

fn deserialize_optional_finite_f64_pair<'de, D>(
    deserializer: D,
) -> Result<Option<[f64; 2]>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    match Option::<[f64; 2]>::deserialize(deserializer)? {
        Some(pair) if !pair.iter().all(|value| value.is_finite()) => {
            Err(serde::de::Error::custom("non-finite f64 pair is not allowed"))
        }
        other => Ok(other),
    }
}

/// Integer rectangle bounds: width/height are non-negative and both right/bottom
/// edges must fit in i32. Coordinates may be negative (multi-monitor virtual
/// desktop), zero-sized legacy sentinels stay valid, and checked i64 arithmetic
/// guarantees the downstream `x + width` paths can never overflow.
fn validate_rect_geometry(x: i32, y: i32, width: i32, height: i32) -> Result<(), &'static str> {
    if width < 0 || height < 0 {
        return Err("rectangle width/height must be non-negative");
    }
    let right = i64::from(x) + i64::from(width);
    let bottom = i64::from(y) + i64::from(height);
    if right > i64::from(i32::MAX) || bottom > i64::from(i32::MAX) {
        return Err("rectangle right/bottom edge overflows i32");
    }
    Ok(())
}

#[derive(Deserialize)]
struct RectWire {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

#[derive(Deserialize)]
struct AnchoredRectWire {
    #[serde(deserialize_with = "deserialize_finite_f32")]
    x: f32,
    #[serde(deserialize_with = "deserialize_finite_f32")]
    y: f32,
    #[serde(deserialize_with = "deserialize_finite_f32")]
    width: f32,
    #[serde(deserialize_with = "deserialize_finite_f32")]
    height: f32,
}

/// Anchored (float) rectangle: all dimensions are finite, width/height are
/// non-negative and the resolved physical extent must remain within i32's
/// coordinate range. Normalized anchors use 0..1 fractions (which this accepts);
/// partially off-screen pixels keep working because negative x/y is allowed.
fn validate_anchored_rect(rect: &AnchoredRect) -> Result<(), &'static str> {
    if !rect.x.is_finite()
        || !rect.y.is_finite()
        || !rect.width.is_finite()
        || !rect.height.is_finite()
    {
        return Err("anchor rectangle contains a non-finite value");
    }
    if rect.width < 0.0 || rect.height < 0.0 {
        return Err("anchor rectangle width/height must be non-negative");
    }
    // Use f64 for the range check: (i32::MAX as f32) rounds up to 2^31, so a
    // float comparison would wrongly accept an extent one past the integer edge.
    let right = f64::from(rect.x) + f64::from(rect.width);
    let bottom = f64::from(rect.y) + f64::from(rect.height);
    let min = f64::from(i32::MIN);
    let max = f64::from(i32::MAX);
    for extent in [
        f64::from(rect.x),
        f64::from(rect.y),
        f64::from(rect.width),
        f64::from(rect.height),
        right,
        bottom,
    ] {
        if !extent.is_finite() || extent < min || extent > max {
            return Err("anchor rectangle extent is outside the i32 coordinate range");
        }
    }
    Ok(())
}

impl<'de> Deserialize<'de> for Rect {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let wire = RectWire::deserialize(deserializer)?;
        validate_rect_geometry(wire.x, wire.y, wire.width, wire.height)
            .map_err(serde::de::Error::custom)?;
        Ok(Self {
            x: wire.x,
            y: wire.y,
            width: wire.width,
            height: wire.height,
        })
    }
}

impl<'de> Deserialize<'de> for AnchoredRect {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let wire = AnchoredRectWire::deserialize(deserializer)?;
        let rect = Self {
            x: wire.x,
            y: wire.y,
            width: wire.width,
            height: wire.height,
        };
        validate_anchored_rect(&rect).map_err(serde::de::Error::custom)?;
        Ok(rect)
    }
}

pub const METHOD_OBSERVE: &str = "layer1.observe";
pub const METHOD_PAINT: &str = "layer1.paint";
pub const METHOD_ACT_PREPARE: &str = "layer1.act.prepare";
pub const METHOD_ACT_PREVIEW: &str = "layer1.act.preview";
pub const METHOD_ACT_COMMIT: &str = "layer1.act.commit";
pub const METHOD_ACT_ROLLBACK: &str = "layer1.act.rollback";
pub const METHOD_SHUTDOWN: &str = "layer1.shutdown";
pub const METHOD_AI_STATUS: &str = "layer1.ai.status";
pub const METHOD_AI_SEGMENT: &str = "layer1.ai.segment";
pub const METHOD_AI_DETECT_ELEMENTS: &str = "layer1.ai.detectElements";
pub const METHOD_CAPTURE_ROI: &str = "layer1.capture.roi";
pub const METHOD_AI_SEGMENT_SHARED: &str = "layer1.ai.segmentShared";
pub const METHOD_WINDOW_INFO: &str = "layer1.windowInfo";
pub const METHOD_CHILD_SESSION_BACKEND_STATUS: &str = "layer1.childSession.backendStatus";
pub const METHOD_CHILD_SESSION_REQUEST_LAUNCH: &str = "layer1.childSession.requestLaunch";
pub const METHOD_CHILD_SESSION_STOP: &str = "layer1.childSession.stop";
/// Round94: runtime control plane for the default-off ambient typing gate.
pub const METHOD_AMBIENT_TYPING_STATUS: &str = "layer1.ambientTyping.status";
pub const METHOD_AMBIENT_TYPING_SET_ENABLED: &str = "layer1.ambientTyping.setEnabled";
pub const METHOD_AMBIENT_TYPING_SET_FOCUS: &str = "layer1.ambientTyping.setFocus";
/// Live capture-visible overlay toggle (WDA_NONE vs WDA_EXCLUDEFROMCAPTURE).
pub const METHOD_OVERLAY_CAPTURE_VISIBLE_STATUS: &str = "layer1.overlayCaptureVisible.status";
pub const METHOD_OVERLAY_CAPTURE_VISIBLE_SET_ENABLED: &str = "layer1.overlayCaptureVisible.setEnabled";
/// #374 P-3: controlled DComp awakening-wave trigger / input.nack dissolve / status.
/// Action-based (`trigger` | `dissolve` | `status`); no new MCP primitive.
pub const METHOD_OVERLAY_AWAKENING: &str = "layer1.overlay.awakening";
/// Scenario B: native L3/L4 hook-driver preflight + local quantized NMT fast path.
pub const METHOD_SCENARIO_B_STATUS: &str = "layer1.scenarioB.status";
pub const METHOD_SCENARIO_B_HOOK_DRIVER_PREFLIGHT: &str = "layer1.scenarioB.hookDriver.preflight";
pub const METHOD_SCENARIO_B_TRANSLATE: &str = "layer1.scenarioB.translate";


pub const PIPE_NAME: &str = r"\\.\pipe\newtype-layer1-v2";
/// #126 one-release compatibility alias: the renamed daemon still accepts old runtime clients.
pub const LEGACY_PIPE_NAME: &str = r"\\.\pipe\inframe-layer1-v2";

/// Cached Windows `QueryPerformanceFrequency` (ticks per second).
///
/// The frequency is a process-wide invariant, so a single `OnceLock` caches the
/// one OS read; the observe/publish hot paths never call the OS again. A failed
/// or non-positive reading is cached as `0` (callers treat that as unavailable).
pub fn qpc_freq_hz() -> u64 {
    static CACHED: std::sync::OnceLock<u64> = std::sync::OnceLock::new();
    *CACHED.get_or_init(read_qpc_freq_hz)
}

#[cfg(windows)]
fn read_qpc_freq_hz() -> u64 {
    let mut frequency: i64 = 0;
    let ok = unsafe {
        windows::Win32::System::Performance::QueryPerformanceFrequency(&mut frequency).is_ok()
    };
    if ok && frequency > 0 {
        frequency as u64
    } else {
        0
    }
}

#[cfg(not(windows))]
fn read_qpc_freq_hz() -> u64 {
    0
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RpcRequest {
    pub jsonrpc: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<u64>,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

/// The only JSON-RPC protocol version this control pipe speaks.
pub const JSONRPC_PROTOCOL_VERSION: &str = "2.0";

/// Round103: protocol-level envelope contract shared by tests and any future
/// caller that wants to validate a decoded `RpcRequest` before dispatch. The live
/// NDJSON loop uses the equivalent validation in `ipc.rs` and returns a structured
/// -32600 error; this helper only classifies the two hard requirements.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RpcEnvelopeViolation {
    UnsupportedJsonRpcVersion,
    MissingId,
}

impl RpcRequest {
    pub fn new(id: u64, method: impl Into<String>, params: Value) -> Self {
        Self {
            jsonrpc: JSONRPC_PROTOCOL_VERSION.into(),
            id: Some(id),
            method: method.into(),
            params,
        }
    }

    pub fn envelope_violation(&self) -> Option<RpcEnvelopeViolation> {
        if self.jsonrpc != JSONRPC_PROTOCOL_VERSION {
            Some(RpcEnvelopeViolation::UnsupportedJsonRpcVersion)
        } else if self.id.is_none() {
            Some(RpcEnvelopeViolation::MissingId)
        } else {
            None
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RpcResponse {
    pub jsonrpc: String,
    pub id: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
    /// Pre-serialized JSON for `result` (see [`RpcResponse::ok_raw`]). It is
    /// emitted on the wire as `result` in place of the `Value`-backed field. The
    /// attribute keeps derived `Deserialize` from expecting a `raw_result` key.
    #[serde(skip)]
    pub raw_result: Option<Box<RawValue>>,
}

/// Hand-written so a raw `result` fragment is written straight into the JSON-RPC
/// envelope instead of round-tripping through a `serde_json::Value` tree. Field
/// order and the omission of absent `result`/`error` fields match the old derived
/// serialization exactly (`jsonrpc`, `id`, `result`, `error`).
impl Serialize for RpcResponse {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        use serde::ser::SerializeStruct;
        let mut state = serializer.serialize_struct("RpcResponse", 4)?;
        state.serialize_field("jsonrpc", &self.jsonrpc)?;
        state.serialize_field("id", &self.id)?;
        match (&self.raw_result, &self.result) {
            (Some(raw), _) => state.serialize_field("result", raw)?,
            (None, Some(result)) => state.serialize_field("result", result)?,
            (None, None) => {}
        }
        if let Some(error) = &self.error {
            state.serialize_field("error", error)?;
        }
        state.end()
    }
}

/// Wire-level equality: a raw `result` compares by its parsed JSON value with a
/// `Value`-backed `result`, so `ok_raw` and the equivalent `ok` response match.
impl PartialEq for RpcResponse {
    fn eq(&self, other: &Self) -> bool {
        self.jsonrpc == other.jsonrpc
            && self.id == other.id
            && self.error == other.error
            && self.result_payload() == other.result_payload()
    }
}

impl RpcResponse {
    /// JSON payload of `result`: the raw fragment when present, else the `Value`.
    fn result_payload(&self) -> Option<Value> {
        match (&self.raw_result, &self.result) {
            (Some(raw), _) => serde_json::from_str(raw.get()).ok(),
            (None, Some(result)) => Some(result.clone()),
            (None, None) => None,
        }
    }

    pub fn ok(id: u64, result: Value) -> Self {
        Self {
            jsonrpc: "2.0".into(),
            id,
            result: Some(result),
            error: None,
            raw_result: None,
        }
    }

    /// Successful response with a pre-serialized `result` JSON fragment. The
    /// fragment is written verbatim into the envelope by `encode_response`; no
    /// `Value` tree is built and the result is not serialized a second time.
    pub fn ok_raw(id: u64, raw: Box<RawValue>) -> Self {
        Self {
            jsonrpc: "2.0".into(),
            id,
            result: None,
            error: None,
            raw_result: Some(raw),
        }
    }

    /// Serialize `result` exactly once, directly to JSON text, and keep that
    /// text as the raw `result` fragment for the response envelope. This is the
    /// single-pass path used by `layer1.observe`.
    ///
    /// Serialization failure falls back to the legacy `ok(id, Value::Null)`
    /// shape, matching the old `to_value(result).unwrap_or(Value::Null)`.
    pub fn ok_serialized<T: Serialize + ?Sized>(id: u64, result: &T) -> Self {
        match serde_json::to_string(result).and_then(RawValue::from_string) {
            Ok(raw) => Self::ok_raw(id, raw),
            Err(_) => Self::ok(id, Value::Null),
        }
    }

    pub fn err(id: u64, code: i64, message: impl Into<String>) -> Self {
        Self {
            jsonrpc: "2.0".into(),
            id,
            result: None,
            error: Some(RpcError {
                code,
                message: message.into(),
                data: None,
            }),
            raw_result: None,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AnchoredRect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum AnchorCoordinateSpace {
    #[default]
    ClientPixels,
    ClientNormalized,
}

/// Parse an optional locale string without rejecting the whole paint when a
/// producer sends a non-string value: invalid candidates fail open to None.
fn deserialize_optional_locale<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(raw.and_then(|value| value.as_str().map(str::to_owned)))
}

/// Lightweight optional locale parameters carried in runtime `semantics.parameters`.
/// Unknown parameters (complexity, hover evidence, font stacks, ...) are ignored
/// by serde; only the four documented locale keys are retained.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct PaintSemanticsParameters {
    #[serde(default, deserialize_with = "deserialize_optional_locale")]
    pub target_locale: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_locale")]
    pub remap_locale: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_locale")]
    pub locale: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_locale")]
    pub lang: Option<String>,
}

/// Optional paint semantic metadata used by L0 locale font selection. Additive
/// and bounded: existing role/parameters payloads remain valid and unknown keys
/// are ignored during decode.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct PaintSemantics {
    #[serde(default)]
    pub parameters: PaintSemanticsParameters,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OverlayStyle {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background_rgb: Option<[u8; 3]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_rgb: Option<[u8; 3]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent_rgb: Option<[u8; 3]>,
    /// Optional patch opacity (0..1) for the premultiplied-alpha compositor. Defaults to
    /// fully opaque shape edges; translucent surfaces (e.g. soft glints) set this lower.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
    pub opacity: Option<f32>,
    /// Explicit background mask corner radius (physical px). `0` is a valid
    /// sharp corner; omitted keeps the legacy adaptive 8..24px defaults.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
    pub border_radius: Option<f32>,
    /// Inner text inset on each side of a painted card (physical px).
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
    pub padding: Option<f32>,
    /// Line height as a multiple of the resolved font size.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
    pub line_height: Option<f32>,
    /// Additional glyph advance spacing in DIPs (can be negative).
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
    pub letter_spacing: Option<f32>,
    /// Card border stroke width in physical px; omitted/0 draws no border.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
    pub border_width: Option<f32>,
    /// Only `justify` changes alignment today; absent/other values keep leading.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_align: Option<String>,
    /// Optional style-level locale fallback when `semantics.parameters` omits one.
    #[serde(default, deserialize_with = "deserialize_optional_locale", skip_serializing_if = "Option::is_none")]
    pub locale: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_locale", skip_serializing_if = "Option::is_none")]
    pub lang: Option<String>,
}

/// Thin callout leader endpoint. Anchored patches interpret this in the same host-client
/// coordinate space as the anchor; unanchored patches use absolute physical screen pixels.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct LeaderPoint {
    #[serde(deserialize_with = "deserialize_finite_f32")]
    pub x: f32,
    #[serde(deserialize_with = "deserialize_finite_f32")]
    pub y: f32,
}

/// Binds an overlay patch to a host window surface. `rect` is interpreted in the
/// host client coordinate space; normalized coordinates are scaled by the live
/// client size every time the host moves or resizes. The optional
/// `documentKey` (issue #323) scopes the anchor to one tab/document, so a tab
/// switch on the same HWND hides the old document's overlays and restores them
/// only when that document is active again; legacy producers omit it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PaintAnchor {
    pub hwnd: isize,
    pub rect: AnchoredRect,
    #[serde(default)]
    pub coordinate_space: AnchorCoordinateSpace,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
    pub scroll_x_ratio: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
    pub scroll_y_ratio: Option<f32>,
    /// Optional document fingerprint of the tab/document active when the
    /// anchor was created. Absent keeps the legacy window-scoped behaviour.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document_key: Option<String>,
}

// ---- #374 P-1a: LivingNode 7-field cross-substrate contract ----
//
// Mirrored in TypeScript: `runtime/src/living-node.ts`.
// Does NOT add any MCP primitive (control plane remains strictly 4 tools).

/// Maximum frame epoch aligned with `capture_stream::GENERATION_EPOCH_MAX`
/// (`(1u64 << 48) - 1 = 281_474_976_710_655`), fitting losslessly in a JS safe integer.
pub const LIVING_NODE_MAX_EPOCH: u64 = (1u64 << 48) - 1;

/// Structured rejection code emitted when a node write references a stale epoch or tile hash.
pub const E_STALE_NODE: &str = "E_STALE_NODE";

const NORM_RECT_EDGE_EPSILON: f64 = 1e-5;

fn deserialize_living_node_epoch<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = u64::deserialize(deserializer)?;
    if value <= LIVING_NODE_MAX_EPOCH {
        Ok(value)
    } else {
        Err(serde::de::Error::custom(
            "living node epoch exceeds 48-bit JS safe integer limit",
        ))
    }
}

fn deserialize_living_node_tier<'de, D>(deserializer: D) -> Result<u8, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = u8::deserialize(deserializer)?;
    if value <= 2 {
        Ok(value)
    } else {
        Err(serde::de::Error::custom("living node tier must be 0, 1, or 2"))
    }
}

fn deserialize_stale_node_code<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = String::deserialize(deserializer)?;
    if value == E_STALE_NODE {
        Ok(value)
    } else {
        Err(serde::de::Error::custom("stale node error code must be E_STALE_NODE"))
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Substrate {
    Dom,
    Pdf,
    Uia,
    Dwrite,
    Ocr,
    Pixel,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Writability {
    Native,
    Overlay,
    Readonly,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum OpacityReason {
    Drm,
    Protected,
    Sandboxed,
}

/// Client-area normalized rectangle in `[0.0, 1.0]` (excluding DWM shadow and
/// title bar, computed via `GetClientRect` + `ClientToScreen`).
#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NormRect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_px: Option<f32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NormRectWire {
    #[serde(deserialize_with = "deserialize_finite_f32")]
    x: f32,
    #[serde(deserialize_with = "deserialize_finite_f32")]
    y: f32,
    #[serde(deserialize_with = "deserialize_finite_f32")]
    w: f32,
    #[serde(deserialize_with = "deserialize_finite_f32")]
    h: f32,
    #[serde(default, deserialize_with = "deserialize_optional_finite_f32")]
    baseline: Option<f32>,
    #[serde(default, deserialize_with = "deserialize_optional_finite_f32")]
    font_px: Option<f32>,
}

fn validate_norm_rect(rect: &NormRect) -> Result<(), &'static str> {
    for value in [rect.x, rect.y, rect.w, rect.h] {
        if !value.is_finite() {
            return Err("normRect contains a non-finite value");
        }
        if !(0.0..=1.0).contains(&value) {
            return Err("normRect coordinate must be within [0.0, 1.0]");
        }
    }
    if f64::from(rect.x) + f64::from(rect.w) > 1.0 + NORM_RECT_EDGE_EPSILON {
        return Err("normRect x + w exceeds 1.0");
    }
    if f64::from(rect.y) + f64::from(rect.h) > 1.0 + NORM_RECT_EDGE_EPSILON {
        return Err("normRect y + h exceeds 1.0");
    }
    if let Some(baseline) = rect.baseline {
        if !baseline.is_finite() || baseline < 0.0 {
            return Err("normRect.baseline must be finite and non-negative");
        }
    }
    if let Some(font_px) = rect.font_px {
        if !font_px.is_finite() || font_px <= 0.0 {
            return Err("normRect.fontPx must be finite and positive");
        }
    }
    Ok(())
}

impl<'de> Deserialize<'de> for NormRect {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let wire = NormRectWire::deserialize(deserializer)?;
        let rect = Self {
            x: if wire.x == 0.0 { 0.0 } else { wire.x },
            y: if wire.y == 0.0 { 0.0 } else { wire.y },
            w: if wire.w == 0.0 { 0.0 } else { wire.w },
            h: if wire.h == 0.0 { 0.0 } else { wire.h },
            baseline: wire.baseline.map(|v| if v == 0.0 { 0.0 } else { v }),
            font_px: wire.font_px,
        };
        validate_norm_rect(&rect).map_err(serde::de::Error::custom)?;
        Ok(rect)
    }
}

impl NormRect {
    /// Convert normalized client-area coordinates to rounded physical pixels
    /// using edge rounding to avoid 1px seams/blur at fractional DPI (e.g. 125%).
    pub fn to_physical_rect(self, client_width: f64, client_height: f64) -> Result<Rect, &'static str> {
        validate_norm_rect(&self)?;
        if !client_width.is_finite() || !client_height.is_finite() || client_width <= 0.0 || client_height <= 0.0 {
            return Err("client area dimensions must be finite and positive");
        }
        let left = (f64::from(self.x) * client_width).round();
        let top = (f64::from(self.y) * client_height).round();
        let right = ((f64::from(self.x) + f64::from(self.w)) * client_width).round();
        let bottom = ((f64::from(self.y) + f64::from(self.h)) * client_height).round();
        if left < f64::from(i32::MIN)
            || top < f64::from(i32::MIN)
            || right > f64::from(i32::MAX)
            || bottom > f64::from(i32::MAX)
        {
            return Err("physical rect exceeds i32 coordinate range");
        }
        let x = left as i32;
        let y = top as i32;
        let width = (right - left).max(0.0) as i32;
        let height = (bottom - top).max(0.0) as i32;
        Ok(Rect { x, y, width, height })
    }

    /// Convert a physical client-area pixel rect into normalized `[0.0, 1.0]` coordinates.
    pub fn from_physical_rect(rect: Rect, client_width: f64, client_height: f64) -> Result<Self, &'static str> {
        if !client_width.is_finite() || !client_height.is_finite() || client_width <= 0.0 || client_height <= 0.0 {
            return Err("client area dimensions must be finite and positive");
        }
        if rect.x < 0 || rect.y < 0 || rect.width < 0 || rect.height < 0 {
            return Err("physical rect components must be non-negative");
        }
        let rx = f64::from(rect.x);
        let ry = f64::from(rect.y);
        let rw = f64::from(rect.width);
        let rh = f64::from(rect.height);
        if rx + rw > client_width || ry + rh > client_height {
            return Err("physical rect exceeds client area dimensions");
        }
        let norm = Self {
            x: (rx / client_width) as f32,
            y: (ry / client_height) as f32,
            w: (rw / client_width) as f32,
            h: (rh / client_height) as f32,
            baseline: None,
            font_px: None,
        };
        validate_norm_rect(&norm)?;
        Ok(norm)
    }
}

/// W3C Web Annotation Data Model selector subset for durable re-anchoring.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PinnedSpan {
    pub quote_exact: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suffix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_offset: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_offset: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_index: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub norm_fallback: Option<NormRect>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PinnedSpanWire {
    quote_exact: String,
    #[serde(default)]
    prefix: Option<String>,
    #[serde(default)]
    suffix: Option<String>,
    #[serde(default)]
    start_offset: Option<u64>,
    #[serde(default)]
    end_offset: Option<u64>,
    #[serde(default)]
    page_index: Option<u32>,
    #[serde(default)]
    norm_fallback: Option<NormRect>,
}

impl<'de> Deserialize<'de> for PinnedSpan {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let wire = PinnedSpanWire::deserialize(deserializer)?;
        if wire.quote_exact.is_empty() {
            return Err(serde::de::Error::custom("pinnedSpan.quoteExact must be non-empty"));
        }
        if let (Some(start), Some(end)) = (wire.start_offset, wire.end_offset) {
            if end < start {
                return Err(serde::de::Error::custom("pinnedSpan.endOffset must be >= startOffset"));
            }
        }
        Ok(Self {
            quote_exact: wire.quote_exact,
            prefix: wire.prefix,
            suffix: wire.suffix,
            start_offset: wire.start_offset,
            end_offset: wire.end_offset,
            page_index: wire.page_index,
            norm_fallback: wire.norm_fallback,
        })
    }
}

/// Rust mirror of TS `LivingNodeWire` (`runtime/src/living-node.ts`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LivingNodeWire {
    pub node_id: String,
    #[serde(deserialize_with = "deserialize_living_node_epoch")]
    pub epoch: u64,
    pub substrate: Substrate,
    pub norm_rect: NormRect,
    pub anchor: PaintAnchor,
    pub writable: Writability,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pinned_spans: Vec<PinnedSpan>,
    #[serde(deserialize_with = "deserialize_living_node_tier")]
    pub tier: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opacity: Option<OpacityReason>,
}

/// Optimistic concurrency guard carried by `paint` / `act` writes targeting a node.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NodeTargetRef {
    pub node_id: String,
    #[serde(deserialize_with = "deserialize_living_node_epoch")]
    pub expected_epoch: u64,
}

/// Structured `E_STALE_NODE` error payload returned when `expectedEpoch` is stale.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StaleNodeErrorPayload {
    #[serde(deserialize_with = "deserialize_stale_node_code")]
    pub code: String,
    pub node_id: String,
    #[serde(deserialize_with = "deserialize_living_node_epoch")]
    pub expected_epoch: u64,
    #[serde(deserialize_with = "deserialize_living_node_epoch")]
    pub current_epoch: u64,
    pub latest_rev: u64,
}

impl StaleNodeErrorPayload {
    pub fn new(node_id: impl Into<String>, expected_epoch: u64, current_epoch: u64, latest_rev: u64) -> Self {
        Self {
            code: E_STALE_NODE.to_owned(),
            node_id: node_id.into(),
            expected_epoch,
            current_epoch,
            latest_rev,
        }
    }
}

/// #374 P-1b: reject writes targeting a stale epoch or changed tile hash.
/// Never silently applies old coordinates.
pub fn check_node_target_freshness(
    target: &NodeTargetRef,
    current_epoch: u64,
    tile_hash_changed: bool,
    latest_rev: u64,
) -> Result<(), StaleNodeErrorPayload> {
    if target.expected_epoch < current_epoch || tile_hash_changed {
        return Err(StaleNodeErrorPayload::new(
            target.node_id.clone(),
            target.expected_epoch,
            current_epoch,
            latest_rev,
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "op", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum PaintOperation {
    Upsert {
        id: String,
        rect: Rect,
        kind: OverlayPatchKind,
        #[serde(default)]
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        z_index: Option<i32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ttl_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        created_at: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        anchor: Option<PaintAnchor>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        style: Option<OverlayStyle>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        leader_to: Option<LeaderPoint>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        quiz: Option<QuizPayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        diagram: Option<DiagramPayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        quiz_deck: Option<QuizDeckPayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        chart: Option<ChartPayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        table: Option<TablePayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        figure: Option<FigurePayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        live_surface: Option<LiveSurfacePayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        surface_mode: Option<SurfaceMode>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
        opacity: Option<f32>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
        font_size: Option<f32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        font_weight: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        font_italic: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        font_family: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        semantics: Option<PaintSemantics>,
        /// #374 P-1b: optimistic concurrency guard rejecting stale node epochs with `E_STALE_NODE`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target: Option<NodeTargetRef>,
    },
    Begin {
        stream_id: String,
        rect: Rect,
        kind: OverlayPatchKind,
        #[serde(default)]
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        z_index: Option<i32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ttl_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        anchor: Option<PaintAnchor>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        style: Option<OverlayStyle>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        leader_to: Option<LeaderPoint>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        quiz: Option<QuizPayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        diagram: Option<DiagramPayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        quiz_deck: Option<QuizDeckPayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        chart: Option<ChartPayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        table: Option<TablePayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        figure: Option<FigurePayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        live_surface: Option<LiveSurfacePayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        surface_mode: Option<SurfaceMode>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
        opacity: Option<f32>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
        font_size: Option<f32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        font_weight: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        font_italic: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        font_family: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        semantics: Option<PaintSemantics>,
    },
    Delta {
        stream_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rect: Option<Rect>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kind: Option<OverlayPatchKind>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        content: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        content_delta: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        z_index: Option<i32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        anchor: Option<PaintAnchor>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        style: Option<OverlayStyle>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        leader_to: Option<LeaderPoint>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        quiz: Option<QuizPayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        diagram: Option<DiagramPayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        quiz_deck: Option<QuizDeckPayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        chart: Option<ChartPayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        table: Option<TablePayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        figure: Option<FigurePayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        live_surface: Option<LiveSurfacePayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        surface_mode: Option<SurfaceMode>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
        opacity: Option<f32>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
        font_size: Option<f32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        font_weight: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        font_italic: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        font_family: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        semantics: Option<PaintSemantics>,
    },
    Ready {
        stream_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rect: Option<Rect>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kind: Option<OverlayPatchKind>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        content: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        content_delta: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        z_index: Option<i32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ttl_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        anchor: Option<PaintAnchor>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        style: Option<OverlayStyle>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        leader_to: Option<LeaderPoint>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        quiz: Option<QuizPayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        diagram: Option<DiagramPayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        quiz_deck: Option<QuizDeckPayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        chart: Option<ChartPayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        table: Option<TablePayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        figure: Option<FigurePayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        live_surface: Option<LiveSurfacePayload>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        surface_mode: Option<SurfaceMode>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
        opacity: Option<f32>,
        #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
        font_size: Option<f32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        font_weight: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        font_italic: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        font_family: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        semantics: Option<PaintSemantics>,
    },
    Cancelled {
        stream_id: String,
    },
    Remove {
        id: String,
    },
    ClearAll,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum OverlayPatchKind {
    Text,
    Callout,
    Outline,
    ImagePatch,
    /// L0 immediate local attention glint; intentionally cheap to rasterize and normally short-lived.
    Glint,
    /// Interactive quiz card (issue #70): native D2D rendering with passive click hit-testing.
    Quiz,
    /// Rich vector diagram (svg/mermaid/katex/html_fragment). v1 renders content as text;
    /// true vector rendering arrives with the WebView2 composition layer (issue #68).
    Diagram,
    /// Direct standalone L1 KaTeX math block (no diagram wrapper required).
    Math,
    /// Explicit KaTeX alias for standalone math blocks.
    Katex,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuizOption {
    pub id: String,
    pub label: String,
}

/// Interactive quiz payload for kind=quiz (issue #70): the daemon renders it as a native
/// D2D card and hit-tests clicks through the passive LL mouse hook — zero focus loss,
/// answers flow back through `ui_events` on the observe channel.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuizPayload {
    pub question: String,
    pub options: Vec<QuizOption>,
    #[serde(default)]
    pub multi_select: Option<bool>,
    #[serde(default)]
    pub instant_feedback: Option<bool>,
    #[serde(default)]
    pub correct_ids: Option<Vec<String>>,
    #[serde(default)]
    pub hint: Option<String>,
    #[serde(default)]
    pub explanation: Option<String>,
}

/// Rich vector diagram payload (issue #70). v1 renders `svg` content through the pure-Rust
/// resvg rasterizer composited via the existing image pipeline — no JS runtime needed.
/// mermaid/katex/html_fragment stream into the WebView2 composition layer when it lands.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiagramPayload {
    pub format: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_delta: Option<String>,
}

/// Multi-question quiz deck (issue #73): sequential interactive questioning rendered by
/// the L1 host page with per-question timing and keyboard navigation. `current_index`
/// tracks deck progress so agent-driven advancement and user navigation stay consistent.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuizDeckPayload {
    pub questions: Vec<QuizPayload>,
    #[serde(default)]
    pub current_index: Option<u32>,
}

/// Interactive chart (issue #73): bar/line series rendered by the L1 host page with
/// hover values and click-to-zoom semantics flowing back through uiEvents.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChartPayload {
    /// "bar" | "line"
    pub chart_type: String,
    pub series: Vec<ChartSeries>,
    #[serde(default)]
    pub x_label: Option<String>,
    #[serde(default)]
    pub y_label: Option<String>,
    #[serde(default)]
    pub x_categories: Option<Vec<String>>,
    #[serde(default)]
    pub source_label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChartSeries {
    pub label: String,
    /// Numeric values in x order; categories come from `x_categories` when present.
    #[serde(deserialize_with = "deserialize_finite_f64_vec")]
    pub values: Vec<f64>,
}

/// Operable table (issue #73): column headers + row data, sortable/filterable in the L1
/// host page; row click/select interactions flow back through uiEvents.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TablePayload {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<String>>,
    #[serde(default)]
    pub sortable: Option<bool>,
    #[serde(default)]
    pub editable: Option<bool>,
}

/// Figure with caption (issue #73): vector/bitmap figure content plus typeset caption,
/// positioned by the same anchor machinery as every other patch.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FigurePayload {
    /// svg / png-reference by image payload name / mermaid / katex
    pub format: String,
    pub content: String,
    #[serde(default)]
    pub caption: Option<String>,
    #[serde(default)]
    pub optical_blend: Option<bool>,
}

/// One slider control of a Live Surface (issue #91): the host page recomputes the
/// parametric curve locally at display refresh from these controls — no LLM round trip.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveSurfaceSlider {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f64")]
    pub min: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f64")]
    pub max: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f64")]
    pub step: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f64")]
    pub value: Option<f64>,
}

/// One draggable node of a Live Surface (issue #91).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveSurfaceNode {
    pub id: String,
    #[serde(deserialize_with = "deserialize_finite_f64")]
    pub x: f64,
    #[serde(deserialize_with = "deserialize_finite_f64")]
    pub y: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// Live Surface payload (issue #91): parametric curve + sliders / draggable nodes
/// rendered and recomputed locally by the L1 host page. All fields are optional so a
/// minimal `{ expression }` surface is valid; `xRange` is a two-element `[min, max]`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct LiveSurfacePayload {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sliders: Vec<LiveSurfaceSlider>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expression: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f64_pair")]
    pub x_range: Option<[f64; 2]>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub nodes: Vec<LiveSurfaceNode>,
    /// Persisted live/original toggle state (issue #91): the page remounts
    /// dissolved when true; `None` keeps the live default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dissolved: Option<bool>,
}

/// How a paint surface blends with the host content underneath (issue #99).
/// `margin` keeps the default glass surface; `replace_in_place` erases the dead pixels
/// underneath with a paper-matched opaque backdrop + feathered edges.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SurfaceMode {
    Margin,
    ReplaceInPlace,
}

/// UI interaction event produced by interactive overlay content (quiz answers, dismissals).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UiEvent {
    pub card_id: String,
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    /// Structured payload for rich interactions (issue #96 spatialInkPrompt anchors,
    /// live-surface state). Additive — legacy card events simply omit it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<serde_json::Value>,
    pub ts_ms: u64,
}

/// Decoded BGRA pixels backing an `image_patch` overlay. Bytes are transported out-of-band
/// through shared memory; this payload is intentionally never serialized into NDJSON.
#[derive(Debug, Clone, PartialEq)]
pub struct ImagePayload {
    pub width: u32,
    pub height: u32,
    /// Shared immutable BGRA pixels (issue #107/#127): cloning a patch for overlay
    /// commands/dispatch is O(1) instead of copying megabytes per frame.
    pub bgra: std::sync::Arc<[u8]>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OverlayPatch {
    pub id: String,
    pub rect: Rect,
    pub kind: OverlayPatchKind,
    pub content: String,
    #[serde(default)]
    pub z_index: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<u64>,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<PaintAnchor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style: Option<OverlayStyle>,
    /// Top-level patch opacity (issue #127): overrides legacy `style.opacity` when
    /// present and is clamped to 0..=1 by the renderer.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
    pub opacity: Option<f32>,
    /// Optional per-patch font size in DIPs (96-DPI px). Unset (or a
    /// non-finite/non-positive value) keeps the shared 13.0px default.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
    pub font_size: Option<f32>,
    /// Optional DirectWrite font weight (400 normal, 700 bold). Unset keeps 400.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_weight: Option<u32>,
    /// Optional italic toggle. Unset keeps upright (normal style).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_italic: Option<bool>,
    /// Optional font family name. Unset keeps Segoe UI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_family: Option<String>,
    /// Optional locale metadata carried from paint `semantics.parameters` for
    /// the L0 DirectWrite locale/font stack (missing/invalid -> default en-US).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub semantics: Option<PaintSemantics>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leader_to: Option<LeaderPoint>,
    #[serde(skip)]
    pub image_pixels: Option<ImagePayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quiz: Option<QuizPayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagram: Option<DiagramPayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quiz_deck: Option<QuizDeckPayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chart: Option<ChartPayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table: Option<TablePayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub figure: Option<FigurePayload>,
    /// Option ids the user has selected through passive click hit-testing; rendering
    /// highlights them. Daemon-owned, never round-tripped through paint operations.
    #[serde(default, skip_serializing)]
    pub quiz_selected: Vec<String>,
    /// True only while a streaming paint operation is mutable; physical input removes these
    /// patches synchronously in the daemon before the runtime's next poll.
    #[serde(default, skip_serializing)]
    pub ephemeral: bool,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
pub struct DirtyRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl<'de> Deserialize<'de> for DirtyRect {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let wire = RectWire::deserialize(deserializer)?;
        validate_rect_geometry(wire.x, wire.y, wire.width, wire.height)
            .map_err(serde::de::Error::custom)?;
        Ok(Self {
            x: wire.x,
            y: wire.y,
            width: wire.width,
            height: wire.height,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CaptureFrameMeta {
    pub frame_seq: u64,
    pub timestamp_qpc_us: u64,
    pub width: u32,
    pub height: u32,
    pub dirty_rects: Vec<DirtyRect>,
    /// Optional five-stage QPC ticks (grab -> copy -> encode -> diff -> publish)
    /// captured alongside this frame. Legacy producers omit both QPC fields.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qpc_ticks: Option<[u64; 5]>,
    /// `QueryPerformanceFrequency` in Hz for converting `qpc_ticks` to spans.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qpc_freq_hz: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct OcrWord {
    pub text: String,
    pub rect: Rect,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UiaNode {
    pub name: String,
    pub automation_id: String,
    pub class_name: String,
    pub control_type: String,
    pub process_id: u32,
    #[serde(default)]
    pub native_window_handle: isize,
    #[serde(default)]
    pub runtime_id: Vec<i32>,
    pub rect: Rect,
    pub enabled: bool,
    pub offscreen: bool,
    /// True when the element reports UIA IsPassword. Protected content is never read:
    /// the runtime must treat the subtree as opaque secrets and may only use geometry.
    #[serde(default)]
    pub hard_protected: bool,
    pub children: Vec<UiaNode>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VisualSampleRequest {
    pub rect: Rect,
    #[serde(default = "default_visual_margin")]
    pub margin_px: i32,
}

const fn default_visual_margin() -> i32 {
    48
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VisualSample {
    pub rect: Rect,
    pub margin_px: i32,
    pub background_rgb: [u8; 3],
    pub margin_rgb: [u8; 3],
    /// Mean absolute luminance spread inside the target rect, 0..255.
    #[serde(deserialize_with = "deserialize_finite_f32")]
    pub contrast: f32,
    /// Fraction of surrounding margin pixels close to the dominant margin color.
    #[serde(deserialize_with = "deserialize_finite_f32")]
    pub margin_whitespace_ratio: f32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WindowInfoRequest {
    pub hwnd: isize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WindowInfo {
    pub hwnd: isize,
    pub title: String,
    pub class_name: String,
    pub process_id: u32,
    pub client_x: i32,
    pub client_y: i32,
    pub client_width: i32,
    pub client_height: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document_uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document_hash: Option<String>,
    /// Opaque document-scoped anchor key: the same live identity used to reconcile
    /// PaintAnchor.documentKey (hash when available, otherwise the resolved URI).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
    pub scroll_x_ratio: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
    pub scroll_y_ratio: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
    pub scroll_x_view_percent: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
    pub scroll_y_view_percent: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ObserveRequest {
    #[serde(default = "default_true")]
    pub include_uia: bool,
    #[serde(default = "default_true")]
    pub include_ocr: bool,
    #[serde(default = "default_true")]
    pub include_capture_meta: bool,
    #[serde(default = "default_uia_depth")]
    pub uia_depth: usize,
    #[serde(default = "default_uia_nodes")]
    pub max_uia_nodes: usize,
    #[serde(default)]
    pub visual_samples: Vec<VisualSampleRequest>,
    /// Optional screen-space region of interest. OCR/UIA results are short-circuited
    /// to this ROI so deictic requests avoid full-screen scans whenever possible.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roi: Option<Rect>,
    /// Optional long-poll window used by the runtime reflex loop. The daemon returns as
    /// soon as a voice/hotkey trigger is pending instead of adding a fixed polling quantum.
    #[serde(default)]
    pub wait_events_ms: u64,
    /// Issue #114 Phase 2: return a minimal UIA diff against this daemon's previous
    /// showDiff read (same shape: depth/max nodes/ROI) instead of the full tree when
    /// it is small enough. The first read always returns the full tree.
    #[serde(default)]
    pub show_diff: bool,
    /// Maximum number of node-level change notifications accepted in a UIA diff.
    /// The default is 50; `0` forces any changed snapshot to fall back to full.
    #[serde(default = "default_max_diff_notifications")]
    pub max_diff_notifications: usize,
}

impl Default for ObserveRequest {
    fn default() -> Self {
        Self {
            include_uia: true,
            include_ocr: true,
            include_capture_meta: true,
            uia_depth: default_uia_depth(),
            max_uia_nodes: default_uia_nodes(),
            visual_samples: Vec::new(),
            roi: None,
            wait_events_ms: 0,
            show_diff: false,
            max_diff_notifications: default_max_diff_notifications(),
        }
    }
}

const fn default_true() -> bool {
    true
}
const fn default_max_diff_notifications() -> usize {
    50
}
const fn default_uia_depth() -> usize {
    4
}
const fn default_uia_nodes() -> usize {
    512
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyEvent {
    pub key: String,
    pub pressed: bool,
    pub ts_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InputNackEvent {
    pub seq: u64,
    pub ts_ms: u64,
    /// Physical input family which preempted automation: mouse, key, esc, or target_invalid.
    pub kind: String,
    pub reason: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PointerSample {
    pub x: i32,
    pub y: i32,
    pub ts_ms: u64,
    #[serde(default)]
    pub left_down: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TextSelectionInfo {
    pub text: String,
    /// Screen-space bounding rectangles per UIA text range `[x, y, w, h]` —
    /// direct geometry for margin anchoring without OCR fuzzy matching
    /// (issue #75 upgrade B).
    #[serde(default)]
    pub rects: Vec<(i32, i32, i32, i32)>,
    pub ts_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ObserveResult {
    pub ts_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture: Option<CaptureFrameMeta>,
    #[serde(default)]
    pub ocr_words: Vec<OcrWord>,
    #[serde(default)]
    pub uia: Vec<UiaNode>,
    /// Present only for a successful `showDiff` delta: `uia` is then empty and
    /// this carries node-level changes against the previous UIA snapshot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uia_diff: Option<UiaDiff>,
    /// True when this observe used the showDiff-capable native path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff_supported: Option<bool>,
    /// True when showDiff could not return a delta (first read, too many
    /// notifications, or the diff is not smaller than the full tree) and `uia`
    /// carries the full current tree instead.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff_fallback: Option<bool>,
    /// Serialized diff bytes divided by serialized full-tree bytes (0.0..=1.0).
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
    pub diff_occupation: Option<f32>,
    #[serde(default)]
    pub hotkey_events: Vec<HotkeyEvent>,
    #[serde(default)]
    pub visual_samples: Vec<VisualSample>,
    #[serde(default)]
    pub asr_word_events: Vec<AsrWordEvent>,
    #[serde(default)]
    pub input_nacks: Vec<InputNackEvent>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ui_events: Vec<UiEvent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_status: Option<AiStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreground_window: Option<WindowInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pointer: Option<PointerSample>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_selection: Option<TextSelectionInfo>,
    /// Short-lived (30s) WindowInputMonitor signals collected since the previous
    /// observe: only `{hwnd, reason}` pairs for the targeted window.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub external_window_activity: Vec<ExternalWindowActivity>,
    /// Metadata-only capture-stream events drained since the previous observe
    /// (#156): ROI / text / geometry frames, incremental diff events and
    /// sequence-gap padding. Absent unless events were pending, and never
    /// carries bitmap bytes: a frame only names its opaque numeric `payloadRef`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub stream_events: Vec<crate::capture_stream::CaptureStreamEvent>,
    /// Optional five-stage QPC ticks (grab -> copy -> encode -> diff -> publish)
    /// for this observe round; TS converts them with `qpc_freq_hz`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qpc_ticks: Option<[u64; 5]>,
    /// `QueryPerformanceFrequency` in Hz; omitted when unavailable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qpc_freq_hz: Option<u64>,
    /// Lock-free input pipeline health (ADR-13): only attached when an outbox or
    /// mouse-forward drop is non-zero; a healthy observe stays byte-identical.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_health: Option<InputHealth>,
    /// #132 PDF backend degradation (optional, degraded-only): attached only
    /// when an auto/pdfium choice actually fell back to lopdf. Healthy observe
    /// remains byte-identical and MCP's normal response surface is unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pdf_backend: Option<PdfBackendStatus>,
    /// Round50 ADR-2a / #374 P-5 host TSF diagnostics: always attached to
    /// `layer1.observe`. Inactive/disabled/unavailable hosts report
    /// `routing_active=false` plus an honest `unavailable_reason`; never fabricated healthy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tsf_host: Option<SpatialInkImeStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SpatialInkImeStatus {
    pub routing_active: bool,
    pub candidate_visible: bool,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub candidate_seen: u64,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub commit_seen: u64,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub queue_drops: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
    /// Optional non-fatal key-sink advice degradation (healthy omits it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_sink_degraded_reason: Option<String>,
    /// True only after a real TSF TIP has reported a key consumed via
    /// `ITfKeystrokeMgr::TestKeyDown`/`TestKeyUp` (`eaten=TRUE`). Until then the
    /// TS gate keeps the fail-open `micro_input_bar` fallback active.
    #[serde(default, skip_serializing_if = "is_false")]
    pub key_consumed: bool,
}

impl SpatialInkImeStatus {
    /// Honest non-Windows fallback for the same diagnostic contract: the TSF
    /// host is unsupported there, so routing stays false with a real reason.
    #[cfg(not(windows))]
    pub fn unsupported_platform() -> Self {
        Self {
            routing_active: false,
            candidate_visible: false,
            candidate_seen: 0,
            commit_seen: 0,
            queue_drops: 0,
            unavailable_reason: Some("unsupported: native TSF host is Windows-only".into()),
            key_sink_degraded_reason: None,
            key_consumed: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct InputHealth {
    /// Hook-safe outbox messages dropped under contention/capacity or by the
    /// explicit fallback-off rollback switch.
    pub outbox_drops: u64,
    /// Mouse-forward hook events dropped under queue-lock contention (ADR-2b).
    pub mouse_forward_drops: u64,
    /// Critical messages rescued by the lock-free fallback stack (not drops).
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub critical_fallback_enqueues: u64,
}

fn is_zero_u64(value: &u64) -> bool {
    *value == 0
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// A single node-level change in a `showDiff` UIA delta. `path` is the
/// dot-separated child-index path from the top-level window list (for example
/// `0.2.1`). For `changed`, `fields` lists only the differing scalar fields;
/// for `added`/`removed`, `node` is the compact record without `children`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UiaNodeChange {
    pub path: String,
    pub kind: UiaChangeKind,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fields: Vec<UiaFieldChange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<Value>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum UiaChangeKind {
    Added,
    Removed,
    Changed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UiaFieldChange {
    pub field: String,
    pub before: Value,
    pub after: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UiaDiff {
    pub changes: Vec<UiaNodeChange>,
    pub change_count: usize,
    pub full_bytes: usize,
    pub diff_bytes: usize,
}

/// Compact 30s WindowInputMonitor observation. `reason` is a stable short token
/// such as `foreground_changed`, `foreground_lost`, `physical_input`,
/// `pointer_entered`, or `window_closed`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalWindowActivity {
    pub hwnd: isize,
    pub reason: String,
}



#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiSegmentRequest {
    #[serde(deserialize_with = "deserialize_finite_f32")]
    pub x: f32,
    #[serde(deserialize_with = "deserialize_finite_f32")]
    pub y: f32,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_optional_finite_f32")]
    pub threshold: Option<f32>,
    /// Optional 512x512-style local ROI. The returned mask keeps ROI-local pixels
    /// plus an origin offset; no full-screen image is serialized over JSON.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roi: Option<Rect>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiSegmentResult {
    pub mask: SegmentationMaskRle,
    /// Vector halo contours (issue #89 P2): Marching Squares extraction over the
    /// mask — smooth screen-space polygons the overlay/host page can render as a
    /// crisp vector halo instead of a blocky raster mask.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub contours: Vec<crate::marching_squares::MaskContour>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct AiDetectElementsRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roi: Option<Rect>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CaptureRoiRequest {
    pub roi: Rect,
    /// Optional capture backend override; currently only "gdi" is recognized.
    #[serde(default)]
    pub renderer: Option<String>,
    /// Optional source window handle for this ROI (absent = unknown / 0). It is
    /// passed through to the shared-memory metadata tail and capture stream.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_hwnd: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CaptureRoiResult {
    pub shared: crate::shared_memory::SharedMemoryDescriptor,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiSegmentSharedResult {
    pub shared: crate::shared_memory::SharedMemoryDescriptor,
    #[serde(deserialize_with = "deserialize_finite_f32")]
    pub predicted_iou: f32,
    pub foreground_pixels: u32,
    /// Screen-space bounds derived inside the daemon, so control-plane clients can use
    /// the result without deserializing or copying the mask bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<Rect>,
    /// Vector halo contours (issue #89 P2) — same extraction as AiSegmentResult.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub contours: Vec<crate::marching_squares::MaskContour>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiDetectElementsResult {
    pub elements: Vec<crate::ai::DesktopElement>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ActionOp {
    pub id: String,
    pub kind: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_kind: Option<String>,
    #[serde(default)]
    pub irreversible: bool,
    #[serde(default)]
    pub payload: Map<String, Value>,
    /// #374 P-1b: optimistic concurrency guard rejecting stale node epochs with `E_STALE_NODE`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<NodeTargetRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ActPrepareRequest {
    pub action: ActionOp,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ActTokenRequest {
    pub token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ActPrepareResult {
    pub token: String,
}


/// Wire snapshot returned by `layer1.ambientTyping.status` and by the setter RPCs.
/// `focusKind` is null before any focus summary has been fed; `armed` is true only
/// when enable is true, focus is a non-IME blank desktop and shortcut gates allow it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AmbientTypingStatus {
    pub enabled: bool,
    pub armed: bool,
    pub focus_kind: Option<AmbientTypingFocusKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focus_key: Option<u64>,
    pub ime_composing: bool,
    pub capturing: bool,
    pub buffered_chars: u32,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_payload_clone_shares_pixels_via_arc() {
        let payload = ImagePayload {
            width: 2,
            height: 2,
            bgra: vec![0u8; 16].into(),
        };
        let cloned = payload.clone();
        assert!(std::sync::Arc::ptr_eq(&payload.bgra, &cloned.bgra));
        assert_eq!(cloned.bgra.len(), 16);
    }

    #[test]
    fn capture_roi_request_source_hwnd_is_optional_camel_case() {
        let with_hwnd: CaptureRoiRequest = serde_json::from_value(serde_json::json!({
            "roi": {"x": 1, "y": 2, "width": 3, "height": 4},
            "sourceHwnd": 12345
        }))
        .unwrap();
        assert_eq!(with_hwnd.source_hwnd, Some(12345));
        let out = serde_json::to_value(&with_hwnd).unwrap();
        assert_eq!(out["sourceHwnd"], 12345);
        assert!(out.get("source_hwnd").is_none(), "wire key is camelCase sourceHwnd");

        // Old requests without the additive field still deserialize (None) and
        // the absent value stays omitted when re-serialized.
        let legacy: CaptureRoiRequest = serde_json::from_value(serde_json::json!({
            "roi": {"x": 1, "y": 2, "width": 3, "height": 4}
        }))
        .unwrap();
        assert_eq!(legacy.source_hwnd, None);
        let legacy_out = serde_json::to_value(&legacy).unwrap();
        assert!(legacy_out.get("sourceHwnd").is_none());
        assert_eq!(legacy, serde_json::from_value(legacy_out).unwrap());

        // A snake_case key is not the wire spelling: it is ignored as unknown.
        let snake: CaptureRoiRequest = serde_json::from_value(serde_json::json!({
            "roi": {"x": 1, "y": 2, "width": 3, "height": 4},
            "source_hwnd": 12345
        }))
        .unwrap();
        assert_eq!(snake.source_hwnd, None);
    }

    #[test]
    fn paint_operation_matches_runtime_wire_shape() {
        let op = PaintOperation::Upsert {
            id: "p".into(),
            rect: Rect {
                x: 1,
                y: 2,
                width: 3,
                height: 4,
            },
            kind: OverlayPatchKind::Outline,
            content: "x".into(),
            z_index: None,
            ttl_ms: None,
            created_at: None,
            anchor: None,
            style: None,
            leader_to: None,
            quiz: None,
            diagram: None,
            quiz_deck: None,
            chart: None,
            table: None,
            figure: None,
            live_surface: None,
            surface_mode: None,
            opacity: None,
            font_size: None,
            font_weight: None,
            font_italic: None,
            font_family: None,
            semantics: None,
            target: None,
        };
        let json = serde_json::to_value(&op).unwrap();
        assert_eq!(json["op"], "upsert");
        assert_eq!(json["kind"], "outline");
        let camel = PaintOperation::Upsert {
            id: "p".into(),
            rect: Rect {
                x: 1,
                y: 2,
                width: 3,
                height: 4,
            },
            kind: OverlayPatchKind::Outline,
            content: "x".into(),
            z_index: Some(1),
            ttl_ms: Some(2),
            created_at: Some(3),
            anchor: None,
            style: None,
            leader_to: Some(LeaderPoint { x: 5.0, y: 6.0 }),
            quiz: None,
            diagram: None,
            quiz_deck: None,
            chart: None,
            table: None,
            figure: None,
            live_surface: None,
            surface_mode: None,
            opacity: None,
            font_size: None,
            font_weight: None,
            font_italic: None,
            font_family: None,
            semantics: None,
            target: None,
        };
        let camel_json = serde_json::to_value(&camel).unwrap();
        assert_eq!(camel_json["zIndex"], 1);
        assert_eq!(camel_json["ttlMs"], 2);
        assert_eq!(camel_json["createdAt"], 3);
        assert_eq!(camel_json["leaderTo"]["x"], 5.0);
        let roundtrip: PaintOperation = serde_json::from_value(json).unwrap();
        assert_eq!(roundtrip, op);
        let mut runtime_only = serde_json::to_value(&camel).unwrap();
        runtime_only["semantics"] = serde_json::json!({"role":"portal","interaction":"inspect"});
        runtime_only["kind"] = serde_json::json!("glint");
        let parsed: PaintOperation = serde_json::from_value(runtime_only).unwrap();
        assert!(matches!(
            parsed,
            PaintOperation::Upsert {
                kind: OverlayPatchKind::Glint,
                ..
            }
        ));
    }

    #[test]
    fn paint_operation_font_style_fields_roundtrip_camel_case() {
        let case = serde_json::json!({
            "op": "upsert", "id": "f", "rect": {"x": 0, "y": 0, "width": 10, "height": 10},
            "kind": "text", "content": "hi", "fontSize": 18.5, "fontWeight": 700,
            "fontItalic": true, "fontFamily": "Consolas"
        });
        let op: PaintOperation = serde_json::from_value(case).unwrap();
        let out = serde_json::to_value(&op).unwrap();
        assert_eq!(out["fontSize"], 18.5);
        assert_eq!(out["fontWeight"], 700);
        assert_eq!(out["fontItalic"], true);
        assert_eq!(out["fontFamily"], "Consolas");
        assert!(out.get("font_size").is_none(), "snake_case must never reach the wire");
        assert_eq!(op, serde_json::from_value(out).unwrap());

        // Legacy ops omit the font fields entirely and still deserialize.
        let legacy: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "p", "rect": {"x": 0, "y": 0, "width": 1, "height": 1},
            "kind": "text", "content": "hi"
        }))
        .unwrap();
        let legacy_json = serde_json::to_value(&legacy).unwrap();
        for field in ["fontSize", "fontWeight", "fontItalic", "fontFamily"] {
            assert!(legacy_json.get(field).is_none(), "default font fields stay absent: {field}");
        }
    }

    #[test]
    fn paint_semantics_decodes_locale_parameters_lightweight_and_lossy() {
        let op: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "p",
            "rect": {"x": 0, "y": 0, "width": 10, "height": 10},
            "kind": "text", "content": "hi",
            "semantics": {
                "role": "hint", "sourceHostKey": "hwnd:7",
                "parameters": {
                    "targetLocale": "ja-JP", "remapLocale": "zh-CN",
                    "locale": "zh-TW", "lang": "en-US",
                    "phase": "ready", "complexity": 0.5
                }
            }
        }))
        .unwrap();
        match op {
            PaintOperation::Upsert { semantics: Some(semantics), .. } => {
                assert_eq!(semantics.parameters.target_locale.as_deref(), Some("ja-JP"));
                assert_eq!(semantics.parameters.remap_locale.as_deref(), Some("zh-CN"));
                assert_eq!(semantics.parameters.locale.as_deref(), Some("zh-TW"));
                assert_eq!(semantics.parameters.lang.as_deref(), Some("en-US"));
            }
            other => panic!("expected upsert with semantics, got {other:?}"),
        }
        // Non-string locale fields are ignored instead of rejecting the paint op;
        // unrelated semantics keys are ignored by serde.
        let lossy: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "p",
            "rect": {"x": 0, "y": 0, "width": 10, "height": 10},
            "kind": "text", "content": "hi",
            "semantics": {"parameters": {
                "targetLocale": 42, "remapLocale": ["zh-CN"], "locale": null,
                "lang": "ja_JP", "unrelated": {"nested": true}
            }}
        }))
        .unwrap();
        match lossy {
            PaintOperation::Upsert { semantics: Some(semantics), .. } => {
                assert_eq!(semantics.parameters.target_locale, None);
                assert_eq!(semantics.parameters.remap_locale, None);
                assert_eq!(semantics.parameters.locale, None);
                assert_eq!(semantics.parameters.lang.as_deref(), Some("ja_JP"));
            }
            other => panic!("expected upsert with semantics, got {other:?}"),
        }
        // Legacy payloads omit semantics and keep serializing without the field.
        let legacy: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "p",
            "rect": {"x": 0, "y": 0, "width": 10, "height": 10},
            "kind": "text", "content": "hi"
        }))
        .unwrap();
        let out = serde_json::to_value(&legacy).unwrap();
        assert!(out.get("semantics").is_none());
    }
    #[test]
    fn overlay_patch_font_style_fields_roundtrip_and_default_absent() {
        let patch: OverlayPatch = serde_json::from_value(serde_json::json!({
            "id": "t", "rect": {"x": 0, "y": 0, "width": 10, "height": 10},
            "kind": "text", "content": "hi", "fontSize": 18.5, "fontWeight": 700,
            "fontItalic": true, "fontFamily": "Consolas"
        }))
        .unwrap();
        assert_eq!(patch.font_size, Some(18.5));
        assert_eq!(patch.font_weight, Some(700));
        assert_eq!(patch.font_italic, Some(true));
        assert_eq!(patch.font_family.as_deref(), Some("Consolas"));
        let out = serde_json::to_value(&patch).unwrap();
        assert_eq!(out["fontSize"], 18.5);
        assert_eq!(out["fontFamily"], "Consolas");
        assert_eq!(patch, serde_json::from_value(out).unwrap());

        let plain: OverlayPatch = serde_json::from_value(serde_json::json!({
            "id": "t", "rect": {"x": 0, "y": 0, "width": 10, "height": 10},
            "kind": "text", "content": "hi"
        }))
        .unwrap();
        assert_eq!(plain.font_size, None);
        assert_eq!(plain.font_weight, None);
        assert_eq!(plain.font_italic, None);
        assert_eq!(plain.font_family, None);
        let plain_json = serde_json::to_value(&plain).unwrap();
        for field in ["fontSize", "fontWeight", "fontItalic", "fontFamily"] {
            assert!(plain_json.get(field).is_none());
        }
    }

    #[test]
    fn streaming_paint_operation_matches_runtime_wire_shape() {
        let parsed: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "delta", "streamId": "s", "contentDelta": "abc"
        }))
        .unwrap();
        assert!(matches!(parsed, PaintOperation::Delta { ref stream_id, .. } if stream_id == "s"));
        let ready: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "ready", "streamId": "s", "ttlMs": 100
        }))
        .unwrap();
        assert!(matches!(
            ready,
            PaintOperation::Ready {
                ttl_ms: Some(100),
                ..
            }
        ));
    }

    #[test]
    fn live_surface_surface_mode_and_opacity_roundtrip_on_every_paint_variant() {
        let live_surface = serde_json::json!({
            "expression": "a * sin(b * x)",
            "xRange": [-6.28, 6.28],
            "sliders": [
                {"id": "a", "label": "Amplitude", "min": 0.1, "max": 5.0, "step": 0.1, "value": 1.0},
                {"id": "b"}
            ],
            "nodes": [{"id": "n0", "x": 1.5, "y": -0.5, "label": "peak"}]
        });
        let cases = vec![
            serde_json::json!({"op": "upsert", "id": "ls", "rect": {"x":0,"y":0,"width":320,"height":200}, "kind": "diagram", "content": ""}),
            serde_json::json!({"op": "begin", "streamId": "ls", "rect": {"x":0,"y":0,"width":320,"height":200}, "kind": "diagram", "content": ""}),
            serde_json::json!({"op": "delta", "streamId": "ls"}),
            serde_json::json!({"op": "ready", "streamId": "ls"}),
        ];
        for mut case in cases {
            let op = case["op"].as_str().unwrap().to_string();
            case["liveSurface"] = live_surface.clone();
            case["surfaceMode"] = serde_json::json!("replace_in_place");
            case["opacity"] = serde_json::json!(0.82);
            let parsed: PaintOperation = serde_json::from_value(case.clone()).unwrap();
            let serialized = serde_json::to_value(&parsed).unwrap();
            assert_eq!(
                serialized["liveSurface"], live_surface,
                "{op}: liveSurface must round-trip under its camelCase wire name"
            );
            assert_eq!(
                serialized["surfaceMode"], "replace_in_place",
                "{op}: surfaceMode must round-trip under its camelCase wire name"
            );
            let opacity = serialized["opacity"].as_f64().unwrap();
            assert!((opacity - 0.82).abs() < 1e-6, "{op}: opacity must round-trip");
            // The Rust snake_case field names must never leak onto the wire.
            assert!(serialized.get("live_surface").is_none());
            assert!(serialized.get("surface_mode").is_none());
            let again: PaintOperation = serde_json::from_value(serialized).unwrap();
            assert_eq!(again, parsed);
            match parsed {
                PaintOperation::Upsert { live_surface: Some(spec), surface_mode: Some(SurfaceMode::ReplaceInPlace), opacity: Some(opacity), .. }
                | PaintOperation::Begin { live_surface: Some(spec), surface_mode: Some(SurfaceMode::ReplaceInPlace), opacity: Some(opacity), .. }
                | PaintOperation::Delta { live_surface: Some(spec), surface_mode: Some(SurfaceMode::ReplaceInPlace), opacity: Some(opacity), .. }
                | PaintOperation::Ready { live_surface: Some(spec), surface_mode: Some(SurfaceMode::ReplaceInPlace), opacity: Some(opacity), .. } => {
                    assert_eq!(spec.expression.as_deref(), Some("a * sin(b * x)"));
                    assert_eq!(spec.x_range, Some([-6.28, 6.28]));
                    assert_eq!(spec.sliders.len(), 2);
                    assert_eq!(spec.sliders[0].label.as_deref(), Some("Amplitude"));
                    assert_eq!(spec.sliders[1].value, None);
                    assert_eq!(spec.nodes.len(), 1);
                    assert_eq!(spec.nodes[0].label.as_deref(), Some("peak"));
                    assert!((opacity - 0.82).abs() < 1e-6);
                }
                other => panic!("unexpected shape for {op}: {other:?}"),
            }
        }
        // Legacy payloads without the new fields still parse and omit them on the wire.
        let legacy: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "p", "rect": {"x":0,"y":0,"width":1,"height":1}, "kind": "text", "content": "hi"
        }))
        .unwrap();
        let legacy_json = serde_json::to_value(&legacy).unwrap();
        assert!(legacy_json.get("liveSurface").is_none());
        assert!(legacy_json.get("surfaceMode").is_none());
        assert!(legacy_json.get("opacity").is_none());
        // Unknown surface modes are rejected by strict deserialization.
        let bad = serde_json::from_value::<PaintOperation>(serde_json::json!({
            "op": "upsert", "id": "p", "rect": {"x":0,"y":0,"width":1,"height":1}, "kind": "text", "content": "hi", "surfaceMode": "bogus"
        }));
        assert!(bad.is_err());
    }

    #[test]
    fn rpc_response_omits_error_on_success() {
        let response = RpcResponse::ok(7, serde_json::json!({"ok": true}));
        let text = serde_json::to_string(&response).unwrap();
        assert!(!text.contains("error"));
        assert!(text.contains("\"id\":7"));
    }

    #[test]
    fn rpc_ok_raw_envelope_matches_legacy_observe_value() {
        let mut result = crate::sense::empty_observe(5);
        result.qpc_ticks = Some([100, 101, 102, 103, 104]);
        result.qpc_freq_hz = Some(10_000_000);
        let result_text = serde_json::to_string(&result).unwrap();

        // Legacy two-pass path: ObserveResult -> Value -> envelope text.
        let legacy = RpcResponse::ok(7, serde_json::to_value(&result).unwrap());
        let legacy_text = serde_json::to_string(&legacy).unwrap();
        // New path: ObserveResult -> raw JSON text -> envelope text.
        let raw = RawValue::from_string(result_text.clone()).unwrap();
        let raw_response = RpcResponse::ok_raw(7, raw);
        let raw_text = serde_json::to_string(&raw_response).unwrap();

        let legacy_json: Value = serde_json::from_str(&legacy_text).unwrap();
        let raw_json: Value = serde_json::from_str(&raw_text).unwrap();
        assert_eq!(raw_json, legacy_json);
        assert_eq!(raw_json.as_object().unwrap().len(), 3);
        assert_eq!(raw_json["jsonrpc"], "2.0");
        assert_eq!(raw_json["id"], 7);
        assert!(raw_json.get("error").is_none());
        // The ObserveResult fragment is embedded byte-for-byte (same key order as
        // Serialize), proving the result was not rebuilt from a sorted Value map.
        assert!(raw_text.contains(&format!(r#""result":{result_text}"#)));
        assert!(raw_response.result.is_none(), "ok_raw must not build a Value");
        assert!(raw_response.raw_result.is_some());
        assert_eq!(raw_response, legacy, "PartialEq compares result payloads");
        assert_eq!(raw_response.clone(), raw_response);

        // The helper used by layer1.observe lands on the same wire bytes.
        let helper = RpcResponse::ok_serialized(7, &result);
        assert_eq!(helper, raw_response);
        assert_eq!(serde_json::to_string(&helper).unwrap(), raw_text);

        // Deserializing the raw envelope yields the same result Value as before;
        // re-encoding it goes through the legacy Value field.
        let parsed: RpcResponse = serde_json::from_str(&raw_text).unwrap();
        assert_eq!(parsed.result, legacy.result);
        assert!(parsed.raw_result.is_none());
        assert_eq!(serde_json::to_string(&parsed).unwrap(), legacy_text);
    }

    #[test]
    fn rpc_error_and_value_response_envelopes_are_unchanged() {
        let err = RpcResponse::err(5, -32010, "boom");
        assert_eq!(
            serde_json::to_string(&err).unwrap(),
            r#"{"jsonrpc":"2.0","id":5,"error":{"code":-32010,"message":"boom"}}"#
        );
        let with_data = RpcResponse {
            jsonrpc: "2.0".into(),
            id: 6,
            result: None,
            error: Some(RpcError {
                code: -32014,
                message: "input.nack".into(),
                data: Some(serde_json::json!({"kind":"target_invalid"})),
            }),
            raw_result: None,
        };
        assert_eq!(
            serde_json::to_string(&with_data).unwrap(),
            r#"{"jsonrpc":"2.0","id":6,"error":{"code":-32014,"message":"input.nack","data":{"kind":"target_invalid"}}}"#
        );
        let parsed: RpcResponse =
            serde_json::from_str(&serde_json::to_string(&err).unwrap()).unwrap();
        assert!(parsed.result.is_none());
        assert!(parsed.raw_result.is_none());
        assert_eq!(parsed.error.unwrap().code, -32010);
    }

    #[test]
    fn rpc_ok_serialized_falls_back_to_null_result_on_error() {
        struct AlwaysFails;
        impl Serialize for AlwaysFails {
            fn serialize<S>(&self, _serializer: S) -> Result<S::Ok, S::Error>
            where
                S: serde::Serializer,
            {
                Err(serde::ser::Error::custom("intentional r37 fallback test"))
            }
        }
        let response = RpcResponse::ok_serialized(9, &AlwaysFails);
        assert!(response.raw_result.is_none());
        assert_eq!(response.result, Some(Value::Null));
        assert_eq!(
            serde_json::to_string(&response).unwrap(),
            r#"{"jsonrpc":"2.0","id":9,"result":null}"#
        );
        assert_eq!(response, RpcResponse::ok(9, Value::Null));
    }

    #[test]
    fn rpc_ok_serialized_writes_the_result_once_without_a_value_tree() {
        use std::cell::Cell;
        thread_local! {
            static SERIALIZE_CALLS: Cell<usize> = Cell::new(0);
        }
        struct OrderedResult;
        impl Serialize for OrderedResult {
            fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
            where
                S: serde::Serializer,
            {
                SERIALIZE_CALLS.with(|calls| calls.set(calls.get() + 1));
                use serde::ser::SerializeStruct;
                let mut state = serializer.serialize_struct("OrderedResult", 2)?;
                state.serialize_field("zeta", &1u8)?;
                state.serialize_field("alpha", &2u8)?;
                state.end()
            }
        }

        // Going through Value sorts the map keys alphabetically...
        SERIALIZE_CALLS.with(|calls| calls.set(0));
        let via_value =
            serde_json::to_string(&serde_json::to_value(&OrderedResult).unwrap()).unwrap();
        assert_eq!(via_value, r#"{"alpha":2,"zeta":1}"#);

        // ...while ok_serialized keeps Serialize's own order and calls Serialize once.
        SERIALIZE_CALLS.with(|calls| calls.set(0));
        let response = RpcResponse::ok_serialized(11, &OrderedResult);
        assert_eq!(SERIALIZE_CALLS.with(|calls| calls.get()), 1);
        assert!(response.result.is_none(), "raw path stores no Value tree");
        let encoded = serde_json::to_string(&response).unwrap();
        assert_eq!(
            encoded,
            r#"{"jsonrpc":"2.0","id":11,"result":{"zeta":1,"alpha":2}}"#
        );
        assert_eq!(
            SERIALIZE_CALLS.with(|calls| calls.get()),
            1,
            "encode_response must not serialize the result again"
        );
        // Clone plus a second encode still never re-runs the result's Serialize.
        let clone = response.clone();
        assert_eq!(serde_json::to_string(&clone).unwrap(), encoded);
        assert_eq!(SERIALIZE_CALLS.with(|calls| calls.get()), 1);
    }

    fn capture_meta(ticks: Option<[u64; 5]>, freq: Option<u64>) -> CaptureFrameMeta {
        CaptureFrameMeta {
            frame_seq: 3,
            timestamp_qpc_us: 44,
            width: 8,
            height: 6,
            dirty_rects: vec![],
            qpc_ticks: ticks,
            qpc_freq_hz: freq,
        }
    }

    #[test]
    fn capture_frame_meta_qpc_fields_roundtrip_and_omit_when_absent() {
        let legacy = capture_meta(None, None);
        let legacy_json = serde_json::to_value(&legacy).unwrap();
        assert!(legacy_json.get("qpcTicks").is_none());
        assert!(legacy_json.get("qpcFreqHz").is_none());
        let legacy_wire = serde_json::json!({
            "frameSeq": 3, "timestampQpcUs": 44, "width": 8, "height": 6, "dirtyRects": []
        });
        let parsed: CaptureFrameMeta = serde_json::from_value(legacy_wire).unwrap();
        assert_eq!(parsed, legacy);

        let with_qpc = capture_meta(Some([10, 11, 12, 13, 14]), Some(10_000_000));
        let json = serde_json::to_value(&with_qpc).unwrap();
        assert_eq!(json["qpcTicks"], serde_json::json!([10, 11, 12, 13, 14]));
        assert_eq!(json["qpcFreqHz"], 10_000_000u64);
        assert!(json.get("qpc_ticks").is_none());
        assert_eq!(
            serde_json::from_value::<CaptureFrameMeta>(json).unwrap(),
            with_qpc
        );
        // The optional fields are independent: one present, one absent.
        let ticks_only =
            serde_json::to_value(capture_meta(Some([1, 1, 2, 3, 5]), None)).unwrap();
        assert!(ticks_only.get("qpcTicks").is_some());
        assert!(ticks_only.get("qpcFreqHz").is_none());
    }

    #[test]
    fn observe_result_qpc_fields_are_camel_case_and_legacy_compatible() {
        let mut result = crate::sense::empty_observe(5);
        let legacy_json = serde_json::to_value(&result).unwrap();
        assert!(legacy_json.get("qpcTicks").is_none());
        assert!(legacy_json.get("qpcFreqHz").is_none());
        let parsed: ObserveResult = serde_json::from_value(legacy_json).unwrap();
        assert_eq!(parsed, result);

        result.qpc_ticks = Some([100, 101, 102, 103, 104]);
        result.qpc_freq_hz = Some(10_000_000);
        let json = serde_json::to_value(&result).unwrap();
        assert_eq!(
            json["qpcTicks"],
            serde_json::json!([100, 101, 102, 103, 104])
        );
        assert_eq!(json["qpcFreqHz"], 10_000_000u64);
        assert!(json.get("qpc_ticks").is_none());
        assert_eq!(serde_json::from_value::<ObserveResult>(json).unwrap(), result);
    }

    #[test]
    fn qpc_freq_hz_is_cached_and_positive_on_windows() {
        let first = qpc_freq_hz();
        let second = qpc_freq_hz();
        assert_eq!(first, second, "the frequency must be cached");
        #[cfg(windows)]
        assert!(first > 0, "QueryPerformanceFrequency must work on Windows");
        #[cfg(not(windows))]
        assert_eq!(first, 0);
    }

    #[test]
    fn round103_rect_rejects_negative_dimensions_and_i32_overflow() {
        let zero: Rect = serde_json::from_value(serde_json::json!({"x": -200, "y": -100, "width": 0, "height": 0})).unwrap();
        assert_eq!((zero.x, zero.y), (-200, -100));
        let extreme_min: Rect = serde_json::from_value(serde_json::json!({
            "x": -2_147_483_648_i64, "y": -2_147_483_648_i64, "width": 10, "height": 20
        })).unwrap();
        assert_eq!(extreme_min.width, 10);
        assert!(serde_json::from_value::<Rect>(serde_json::json!({"x": 2_147_483_640_i64, "y": 2_147_483_640_i64, "width": 7, "height": 7})).is_ok());

        let bad_rects = [
            serde_json::json!({"x": 0, "y": 0, "width": -1, "height": 1}),
            serde_json::json!({"x": 0, "y": 0, "width": 1, "height": -1}),
            serde_json::json!({"x": 0, "y": 0, "width": -2_147_483_648_i64, "height": 1}),
            serde_json::json!({"x": 2_147_483_647_i64, "y": 0, "width": 1, "height": 1}),
            serde_json::json!({"x": 0, "y": 2_147_483_647_i64, "width": 1, "height": 1}),
            serde_json::json!({"x": 0, "y": 0, "width": 1.5, "height": 1}),
            serde_json::json!({"x": 0, "y": 0, "width": "1", "height": 1}),
            serde_json::json!({"x": 0, "y": 0, "width": 1}),
        ];
        for bad in &bad_rects { assert!(serde_json::from_value::<Rect>(bad.clone()).is_err(), "{bad}"); }
        // Negative width/height / overflow must also fail when nested in real requests.
        assert!(serde_json::from_value::<PaintOperation>(serde_json::json!({
            "op": "upsert", "id": "r", "kind": "text", "content": "x",
            "rect": {"x": 0, "y": 0, "width": -1, "height": 1}
        })).is_err());
        assert!(serde_json::from_value::<CaptureRoiRequest>(serde_json::json!({
            "roi": {"x": 0, "y": 0, "width": 1, "height": -1}
        })).is_err());
        assert!(serde_json::from_value::<ObserveRequest>(serde_json::json!({
            "roi": {"x": 2_147_483_647_i64, "y": 0, "width": 1, "height": 1}
        })).is_err());
        assert!(serde_json::from_value::<ObserveRequest>(serde_json::json!({
            "visualSamples": [{"rect": {"x": 0, "y": 0, "width": -5, "height": 5}, "marginPx": 2}]
        })).is_err());
        assert!(serde_json::from_value::<DirtyRect>(serde_json::json!({
            "x": 0, "y": 0, "width": 5, "height": -1
        })).is_err());
        assert!(serde_json::from_value::<DirtyRect>(serde_json::json!({
            "x": 0, "y": 0, "width": 5, "height": 1.5
        })).is_err());
        assert!(serde_json::from_value::<CaptureRoiRequest>(serde_json::json!({})).is_err());
        assert!(serde_json::from_value::<CaptureRoiRequest>(serde_json::json!({"roi": null})).is_err());
    }

    #[test]
    fn round103_anchored_rect_requires_finite_nonnegative_bounded_values() {
        let ok: AnchoredRect = serde_json::from_value(serde_json::json!({
            "x": 0.25, "y": 0.5, "width": 0.25, "height": 0.25
        })).unwrap();
        assert_eq!(ok.width, 0.25);
        let px: AnchoredRect = serde_json::from_value(serde_json::json!({
            "x": -100.0, "y": -50.0, "width": 300.0, "height": 200.0
        })).unwrap();
        assert_eq!((px.x, px.y), (-100.0, -50.0));
        for bad in [
            serde_json::json!({"x": 0.0, "y": 0.0, "width": -0.1, "height": 1.0}),
            serde_json::json!({"x": 0.0, "y": 0.0, "width": 1.0, "height": -0.1}),
            serde_json::json!({"x": 1e39, "y": 0.0, "width": 1.0, "height": 1.0}),
            serde_json::json!({"x": 0.0, "y": 0.0, "width": 1e39, "height": 1.0}),
            serde_json::json!({"x": 1e30, "y": 0.0, "width": 1.0, "height": 1.0}),
            serde_json::json!({"x": 0.0, "y": 0.0, "width": 1e30, "height": 1.0}),
            serde_json::json!({"x": 1.0, "y": 0.0, "width": 2_147_483_647.0, "height": 1.0}),
            serde_json::json!({"x": -2_147_483_648.0, "y": 0.0, "width": 3.0e9, "height": 1.0}),
        ] {
            assert!(serde_json::from_value::<AnchoredRect>(bad.clone()).is_err(), "{bad}");
        }
        // Valid anchor parses through PaintOperation; negative/overflow anchor rect rejects.
        let valid_op = serde_json::json!({
            "op": "upsert", "id": "a", "kind": "text", "content": "x",
            "rect": {"x": 0, "y": 0, "width": 10, "height": 10},
            "anchor": {"hwnd": 7, "coordinateSpace": "clientNormalized",
                "rect": {"x": 0.25, "y": 0.25, "width": 0.5, "height": 0.5}, "scrollXRatio": 0.1}
        });
        assert!(serde_json::from_value::<PaintOperation>(valid_op.clone()).is_ok());
        let mut bad_op = valid_op.clone();
        bad_op["anchor"]["rect"]["width"] = serde_json::json!(1e39);
        assert!(serde_json::from_value::<PaintOperation>(bad_op).is_err());
        let mut bad_group = valid_op;
        bad_group["anchor"]["coordinateSpace"] = serde_json::json!("screenPixels");
        assert!(serde_json::from_value::<PaintOperation>(bad_group).is_err());
    }

    #[test]
    fn round103_nonfinite_floats_rejected_and_finite_roundtrip_unchanged() {
        let base = serde_json::json!({
            "op": "upsert", "id": "f", "kind": "text", "content": "hi",
            "rect": {"x": 0, "y": 0, "width": 10, "height": 10}, "opacity": 0.5, "fontSize": 18.5
        });
        let valid: PaintOperation = serde_json::from_value(base.clone()).unwrap();
        assert_eq!(serde_json::from_value::<PaintOperation>(serde_json::to_value(&valid).unwrap()).unwrap(), valid);
        let mut with_style = base.clone();
        with_style["style"] = serde_json::json!({"opacity": 0.75});
        assert!(serde_json::from_value::<PaintOperation>(with_style).is_ok());

        let mut top_opacity = base.clone();
        top_opacity["opacity"] = serde_json::json!(1e39);
        assert!(serde_json::from_value::<PaintOperation>(top_opacity).is_err(), "top opacity f32 overflow");
        let mut font_size = base.clone();
        font_size["fontSize"] = serde_json::json!(1e39);
        assert!(serde_json::from_value::<PaintOperation>(font_size).is_err(), "fontSize f32 overflow");
        let mut style_opacity = base.clone();
        style_opacity["style"] = serde_json::json!({"opacity": 1e39});
        assert!(serde_json::from_value::<PaintOperation>(style_opacity).is_err(), "style opacity f32 overflow");
        let mut leader = base.clone();
        leader["leaderTo"] = serde_json::json!({"x": 1e39, "y": 0.0});
        assert!(serde_json::from_value::<PaintOperation>(leader).is_err(), "leader x f32 overflow");
        let mut live_node = base.clone();
        live_node["liveSurface"] = serde_json::json!({"nodes": [{"id": "n", "x": "NaN", "y": 0.0}]});
        assert!(serde_json::from_value::<PaintOperation>(live_node).is_err(), "live node wrong type");
        assert!(serde_json::from_value::<ChartSeries>(serde_json::json!({"label": "s", "values": [1e39]})).is_ok());
        assert!(serde_json::from_str::<ChartSeries>(r#"{"label":"s","values":[1e309]}"#).is_err());
        // Required f32 fields and f64 helper reject programmatic non-finite inputs too.
        assert!(serde_json::from_value::<AiSegmentRequest>(serde_json::json!({"x": 1e39, "y": 2.0})).is_err());
        assert!(serde_json::from_value::<AiSegmentRequest>(serde_json::json!({"x": 1.0, "y": 2.0, "threshold": 1e39})).is_err());
        use serde::de::value::{Error as ValueError, F64Deserializer};
        assert!(deserialize_finite_f32(F64Deserializer::<ValueError>::new(f64::NAN)).is_err());
        assert!(deserialize_finite_f32(F64Deserializer::<ValueError>::new(f64::INFINITY)).is_err());
        assert!(deserialize_finite_f64(F64Deserializer::<ValueError>::new(f64::NEG_INFINITY)).is_err());
        assert!(deserialize_finite_f64(F64Deserializer::<ValueError>::new(f64::NAN)).is_err());
        // Valid finite values survive the added validators (including values the renderer clamps).
        let mut huge_finite = base.clone(); huge_finite["opacity"] = serde_json::json!(2.0);
        assert!(serde_json::from_value::<PaintOperation>(huge_finite).is_ok());
    }

    #[test]
    fn round103_missing_required_fields_and_invalid_enum_tags_fail_closed() {
        let base = serde_json::json!({
            "op": "upsert", "id": "p", "kind": "text", "content": "x",
            "rect": {"x": 0, "y": 0, "width": 1, "height": 1}
        });
        fn missing_field(mut v: Value, field: &str) -> Value {
            v.as_object_mut().unwrap().remove(field);
            v
        }
        for field in ["op", "id", "kind", "rect"] {
            let missing = missing_field(base.clone(), field);
            assert!(serde_json::from_value::<PaintOperation>(missing).is_err(), "missing {field}");
        }
        // content is now optional (defaults empty); diagram.content/math sources can stand alone.
        let no_content = missing_field(base.clone(), "content");
        assert!(serde_json::from_value::<PaintOperation>(no_content).is_ok());
        for kind in ["math", "katex"] {
            let math = serde_json::json!({
                "op": "upsert", "id": "m", "kind": kind,
                "rect": {"x": 0, "y": 0, "width": 1, "height": 1}
            });
            let op: PaintOperation = serde_json::from_value(math).unwrap();
            assert!(matches!(op, PaintOperation::Upsert { kind: OverlayPatchKind::Math | OverlayPatchKind::Katex, .. }));
        }
        let diagram = serde_json::json!({
            "op": "upsert", "id": "d", "kind": "diagram",
            "rect": {"x": 0, "y": 0, "width": 1, "height": 1},
            "diagram": {"format": "katex", "content": "x^2"}
        });
        assert!(serde_json::from_value::<PaintOperation>(diagram).is_ok());
        let mut bad_op = base.clone(); bad_op["op"] = serde_json::json!("replace_everything");
        assert!(serde_json::from_value::<PaintOperation>(bad_op).is_err());
        let mut bad_kind = base.clone(); bad_kind["kind"] = serde_json::json!("not_a_kind");
        assert!(serde_json::from_value::<PaintOperation>(bad_kind).is_err());
        let mut bad_mode = base.clone(); bad_mode["surfaceMode"] = serde_json::json!("bogus");
        assert!(serde_json::from_value::<PaintOperation>(bad_mode).is_err());
        let mut bad_null = base.clone(); bad_null["opacity"] = serde_json::json!("NaN");
        assert!(serde_json::from_value::<PaintOperation>(bad_null).is_err());
        // Missing / wrong-typed enum payloads deep in events are rejected by serde without panic.
        assert!(serde_json::from_value::<ObserveResult>(serde_json::json!({
            "tsMs": 1, "ocrWords": [], "uia": [], "uiaDiff": {"changes": [{"path": "0", "kind": "exploded", "fields": []}], "changeCount": 1, "fullBytes": 1, "diffBytes": 1}
        })).is_err());
    }

    #[test]
    fn round103_rpc_envelope_version_and_mcp_four_primitive_contract() {
        assert_eq!(JSONRPC_PROTOCOL_VERSION, "2.0");
        let valid = RpcRequest::new(7, METHOD_OBSERVE, serde_json::json!({}));
        assert_eq!(valid.envelope_violation(), None);
        let mut wrong_version = valid.clone();
        wrong_version.jsonrpc = "1.0".into();
        assert_eq!(wrong_version.envelope_violation(), Some(RpcEnvelopeViolation::UnsupportedJsonRpcVersion));
        let mut missing_id = valid;
        missing_id.id = None;
        assert_eq!(missing_id.envelope_violation(), Some(RpcEnvelopeViolation::MissingId));
        let decoded_wrong: RpcRequest = serde_json::from_value(serde_json::json!({
            "jsonrpc": "1.0", "id": 8, "method": "layer1.observe", "params": {}
        })).unwrap();
        assert_eq!(decoded_wrong.envelope_violation(), Some(RpcEnvelopeViolation::UnsupportedJsonRpcVersion));
        let decoded_missing: RpcRequest = serde_json::from_value(serde_json::json!({
            "jsonrpc": "2.0", "method": "layer1.observe"
        })).unwrap();
        assert_eq!(decoded_missing.envelope_violation(), Some(RpcEnvelopeViolation::MissingId));
        assert!(serde_json::from_value::<RpcRequest>(serde_json::json!({"id": 1, "method": "x"})).is_err());

        const MCP_SOURCE: &str = include_str!("../../../runtime/src/mcp-transport.ts");
        let marker = "export const UNIVERSAL_MCP_TOOL_NAMES = [";
        let start = MCP_SOURCE.find(marker).expect("UNIVERSAL_MCP_TOOL_NAMES declaration") + marker.len();
        let end = MCP_SOURCE[start..].find("] as const;").expect("UNIVERSAL_MCP_TOOL_NAMES terminator") + start;
        let names: Vec<&str> = MCP_SOURCE[start..end].lines().filter_map(|line| {
            let line = line.trim();
            let line = line.strip_prefix('\'')?;
            line.strip_suffix("',")
        }).collect();
        assert_eq!(names, vec!["newtype.observe", "newtype.paint", "newtype.act", "newtype.recall"]);
        assert_eq!(names.len(), 4);
        let short: Vec<&str> = names.iter().map(|name| name.strip_prefix("newtype.").unwrap()).collect();
        assert_eq!(short, vec!["observe", "paint", "act", "recall"]);
    }

    #[test]
    fn living_node_contract_round_trips_and_enforces_epoch_and_norm_rect_guards() {
        // Must match capture_stream::GENERATION_EPOCH_MAX (48-bit JS safe integer).
        assert_eq!(LIVING_NODE_MAX_EPOCH, crate::capture_stream::GENERATION_EPOCH_MAX);
        assert_eq!(LIVING_NODE_MAX_EPOCH, 281_474_976_710_655);

        let sample = serde_json::json!({
            "nodeId": "uia:4242:btn-save",
            "epoch": 42,
            "substrate": "uia",
            "normRect": { "x": 0.125, "y": 0.25, "w": 0.5, "h": 0.125, "baseline": 0.02, "fontPx": 14.0 },
            "anchor": {
                "hwnd": 4242,
                "rect": { "x": 0.125, "y": 0.25, "width": 0.5, "height": 0.125 },
                "coordinateSpace": "clientNormalized",
                "scrollXRatio": 0.0,
                "scrollYRatio": 0.25,
                "documentKey": "doc:readme.md"
            },
            "writable": "overlay",
            "pinnedSpans": [{
                "quoteExact": "Screen Awakening",
                "prefix": "implement ",
                "suffix": " contract",
                "startOffset": 10,
                "endOffset": 26,
                "pageIndex": 0,
                "normFallback": { "x": 0.1, "y": 0.2, "w": 0.3, "h": 0.05 }
            }],
            "tier": 1,
            "opacity": "sandboxed"
        });
        let decoded: LivingNodeWire = serde_json::from_value(sample.clone()).expect("valid LivingNodeWire");
        let reencoded = serde_json::to_value(&decoded).expect("serialize LivingNodeWire");
        let redecoded: LivingNodeWire = serde_json::from_value(reencoded.clone()).expect("round-trip LivingNodeWire");
        assert_eq!(decoded, redecoded);
        assert_eq!(reencoded["nodeId"], "uia:4242:btn-save");
        assert_eq!(reencoded["epoch"], 42);
        assert_eq!(reencoded["substrate"], "uia");
        assert_eq!(reencoded["writable"], "overlay");
        assert_eq!(reencoded["tier"], 1);
        assert_eq!(reencoded["opacity"], "sandboxed");

        // Omitted optional fields stay absent when empty/None.
        let minimal_json = serde_json::json!({
            "nodeId": "ocr:1:line-0",
            "epoch": LIVING_NODE_MAX_EPOCH,
            "substrate": "ocr",
            "normRect": { "x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0 },
            "anchor": { "hwnd": 1, "rect": { "x": 0.0, "y": 0.0, "width": 2560.0, "height": 1600.0 } },
            "writable": "readonly",
            "tier": 0
        });
        let minimal: LivingNodeWire = serde_json::from_value(minimal_json).unwrap();
        let minimal_out = serde_json::to_value(&minimal).unwrap();
        assert!(minimal_out.get("pinnedSpans").is_none());
        assert!(minimal_out.get("opacity").is_none());

        // 2560x1600 @ 125% DPI physical pixel edge rounding (zero seam across adjacent thirds).
        let t1 = NormRect { x: 0.0, y: 0.0, w: 1.0 / 3.0, h: 0.5, baseline: None, font_px: None }
            .to_physical_rect(2560.0, 1600.0).unwrap();
        let t2 = NormRect { x: 1.0 / 3.0, y: 0.0, w: 1.0 / 3.0, h: 0.5, baseline: None, font_px: None }
            .to_physical_rect(2560.0, 1600.0).unwrap();
        let t3 = NormRect { x: 2.0 / 3.0, y: 0.0, w: 1.0 / 3.0, h: 0.5, baseline: None, font_px: None }
            .to_physical_rect(2560.0, 1600.0).unwrap();
        assert_eq!(t1.x + t1.width, t2.x);
        assert_eq!(t2.x + t2.width, t3.x);
        assert_eq!(t3.x + t3.width, 2560);
        let phys = Rect { x: 320, y: 200, width: 640, height: 400 };
        let norm = NormRect::from_physical_rect(phys, 2560.0, 1600.0).unwrap();
        assert_eq!(norm.to_physical_rect(2560.0, 1600.0).unwrap(), phys);

        // Reject NaN/Infinity-narrowed floats (1e39 -> inf in f32), OOB coords, bad enums/epochs/tiers.
        for bad_rect in [
            serde_json::json!({ "x": 1e39, "y": 0.0, "w": 0.1, "h": 0.1 }),
            serde_json::json!({ "x": -0.01, "y": 0.0, "w": 0.1, "h": 0.1 }),
            serde_json::json!({ "x": 0.6, "y": 0.0, "w": 0.5, "h": 0.1 }),
            serde_json::json!({ "x": 0.0, "y": 0.0, "w": 0.1, "h": 0.1, "baseline": -1.0 }),
            serde_json::json!({ "x": 0.0, "y": 0.0, "w": 0.1, "h": 0.1, "fontPx": 0.0 }),
            serde_json::json!({ "x": 0.0, "y": 0.0, "w": 0.1, "h": 0.1, "fontPx": 1e39 }),
        ] {
            assert!(serde_json::from_value::<NormRect>(bad_rect).is_err());
        }
        assert!(serde_json::from_value::<NormRect>(serde_json::json!({
            "x": "NaN", "y": 0.0, "w": 0.1, "h": 0.1
        })).is_err());
        assert!(NormRect { x: f32::NAN, y: 0.0, w: 0.1, h: 0.1, baseline: None, font_px: None }
            .to_physical_rect(2560.0, 1600.0).is_err());
        assert!(NormRect { x: f32::INFINITY, y: 0.0, w: 0.1, h: 0.1, baseline: None, font_px: None }
            .to_physical_rect(2560.0, 1600.0).is_err());

        let mut bad_epoch = sample.clone();
        bad_epoch["epoch"] = serde_json::json!(LIVING_NODE_MAX_EPOCH + 1);
        assert!(serde_json::from_value::<LivingNodeWire>(bad_epoch).is_err());

        let mut bad_tier = sample.clone();
        bad_tier["tier"] = serde_json::json!(3);
        assert!(serde_json::from_value::<LivingNodeWire>(bad_tier).is_err());

        assert!(serde_json::from_value::<PinnedSpan>(serde_json::json!({ "quoteExact": "" })).is_err());
        assert!(serde_json::from_value::<PinnedSpan>(serde_json::json!({
            "quoteExact": "abc", "startOffset": 10, "endOffset": 5
        })).is_err());

        // NodeTargetRef & StaleNodeErrorPayload.
        let target: NodeTargetRef = serde_json::from_value(serde_json::json!({
            "nodeId": "uia:4242:btn-save",
            "expectedEpoch": 42
        })).unwrap();
        assert_eq!(target.expected_epoch, 42);
        assert!(serde_json::from_value::<NodeTargetRef>(serde_json::json!({
            "nodeId": "uia:4242:btn-save",
            "expectedEpoch": LIVING_NODE_MAX_EPOCH + 1
        })).is_err());

        let stale = StaleNodeErrorPayload::new("uia:4242:btn-save", 3, 5, 12);
        let stale_json = serde_json::to_value(&stale).unwrap();
        assert_eq!(stale_json["code"], E_STALE_NODE);
        let stale_rt: StaleNodeErrorPayload = serde_json::from_value(stale_json).unwrap();
        assert_eq!(stale_rt, stale);
        assert!(serde_json::from_value::<StaleNodeErrorPayload>(serde_json::json!({
            "code": "OTHER",
            "nodeId": "n",
            "expectedEpoch": 1,
            "currentEpoch": 2,
            "latestRev": 3
        })).is_err());

        // #374 P-1b: check_node_target_freshness rejects stale epoch or changed tile hash.
        assert!(check_node_target_freshness(&target, 42, false, 7).is_ok());
        assert!(check_node_target_freshness(&target, 41, false, 7).is_ok());
        let stale_epoch_err = check_node_target_freshness(&target, 43, false, 7).unwrap_err();
        assert_eq!(stale_epoch_err.code, E_STALE_NODE);
        assert_eq!(stale_epoch_err.expected_epoch, 42);
        assert_eq!(stale_epoch_err.current_epoch, 43);
        assert_eq!(stale_epoch_err.latest_rev, 7);
        let stale_tile_err = check_node_target_freshness(&target, 42, true, 8).unwrap_err();
        assert_eq!(stale_tile_err.code, E_STALE_NODE);
        assert_eq!(stale_tile_err.latest_rev, 8);
    }
}
