use crate::ai::AsrWordEvent;
use crate::ai_service::{AiStatus, SegmentationMaskRle};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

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

pub const PIPE_NAME: &str = r"\\.\pipe\inframe-layer1-v2";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RpcRequest {
    pub jsonrpc: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<u64>,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

impl RpcRequest {
    pub fn new(id: u64, method: impl Into<String>, params: Value) -> Self {
        Self {
            jsonrpc: "2.0".into(),
            id: Some(id),
            method: method.into(),
            params,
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RpcResponse {
    pub jsonrpc: String,
    pub id: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

impl RpcResponse {
    pub fn ok(id: u64, result: Value) -> Self {
        Self {
            jsonrpc: "2.0".into(),
            id,
            result: Some(result),
            error: None,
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
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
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

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opacity: Option<f32>,
}

/// Thin callout leader endpoint. Anchored patches interpret this in the same host-client
/// coordinate space as the anchor; unanchored patches use absolute physical screen pixels.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct LeaderPoint {
    pub x: f32,
    pub y: f32,
}

/// Binds an overlay patch to a host window surface. `rect` is interpreted in the
/// host client coordinate space; normalized coordinates are scaled by the live
/// client size every time the host moves or resizes.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PaintAnchor {
    pub hwnd: isize,
    pub rect: AnchoredRect,
    #[serde(default)]
    pub coordinate_space: AnchorCoordinateSpace,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scroll_x_ratio: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scroll_y_ratio: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "op", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum PaintOperation {
    Upsert {
        id: String,
        rect: Rect,
        kind: OverlayPatchKind,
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
    },
    Begin {
        stream_id: String,
        rect: Rect,
        kind: OverlayPatchKind,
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
    pub bgra: Vec<u8>,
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

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct DirtyRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CaptureFrameMeta {
    pub frame_seq: u64,
    pub timestamp_qpc_us: u64,
    pub width: u32,
    pub height: u32,
    pub dirty_rects: Vec<DirtyRect>,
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
    pub contrast: f32,
    /// Fraction of surrounding margin pixels close to the dominant margin color.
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scroll_x_ratio: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scroll_y_ratio: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scroll_x_view_percent: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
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
        }
    }
}

const fn default_true() -> bool {
    true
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
}


#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiSegmentRequest {
    pub x: f32,
    pub y: f32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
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

#[cfg(test)]
mod tests {
    use super::*;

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
    fn rpc_response_omits_error_on_success() {
        let response = RpcResponse::ok(7, serde_json::json!({"ok": true}));
        let text = serde_json::to_string(&response).unwrap();
        assert!(!text.contains("error"));
        assert!(text.contains("\"id\":7"));
    }
}
