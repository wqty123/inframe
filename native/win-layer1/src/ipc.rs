use crate::ai::{SegmentationMaskLowRes, TightBbox};
use crate::ai_service::AiService;
use crate::capture_stream::{
    accept_geometry_capture, accept_roi_capture, accept_text_capture, CaptureQpcSampler,
    CaptureStreamEvent, CaptureStreamFrame, CaptureStreamState, CAPTURE_STAGE_COUNT,
};
#[cfg(windows)]
use crate::protocol::{
    ActPrepareResult, ActionOp, METHOD_ACT_COMMIT, METHOD_ACT_PREPARE, METHOD_ACT_PREVIEW,
    METHOD_ACT_ROLLBACK,
};
use crate::protocol::{
    AiDetectElementsRequest, AiDetectElementsResult, AiSegmentRequest, AiSegmentResult,
    AiSegmentSharedResult, CaptureRoiRequest,
    CaptureRoiResult, ImagePayload, InputHealth, ObserveRequest, OcrWord, PaintOperation, PointerSample,
    RpcRequest, RpcResponse, UiaChangeKind, UiaNode, WindowInfo, WindowInfoRequest,
    ObserveResult, METHOD_AI_DETECT_ELEMENTS,
    METHOD_AI_SEGMENT, METHOD_AI_SEGMENT_SHARED, METHOD_AI_STATUS,
    METHOD_CAPTURE_ROI, METHOD_OBSERVE, METHOD_PAINT, METHOD_SHUTDOWN, METHOD_WINDOW_INFO,
    METHOD_CHILD_SESSION_BACKEND_STATUS, METHOD_CHILD_SESSION_REQUEST_LAUNCH, METHOD_CHILD_SESSION_STOP,
    AmbientTypingStatus, METHOD_AMBIENT_TYPING_STATUS, METHOD_AMBIENT_TYPING_SET_ENABLED,
    METHOD_AMBIENT_TYPING_SET_FOCUS, METHOD_OVERLAY_CAPTURE_VISIBLE_STATUS,
    METHOD_OVERLAY_CAPTURE_VISIBLE_SET_ENABLED,
    METHOD_SCENARIO_B_HOOK_DRIVER_PREFLIGHT, METHOD_SCENARIO_B_STATUS, METHOD_SCENARIO_B_TRANSLATE,
    METHOD_OVERLAY_AWAKENING,
};
use crate::shared_memory::SharedMemoryFrameMetadata;
use crate::child_session_backend::{BackendGateError, ChildSessionLaunchOptIn, LaunchGateCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(windows)]
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Maximum bytes accepted for one NDJSON request line (issue #112). `BufReader::lines()`
/// grows a line until newline with no bound: a client (or corrupted stream) that never
/// sends `\n` could allocate until the daemon OOMs. Oversized lines are rejected and the
/// connection is dropped with the partial buffer freed.
const MAX_IPC_LINE_BYTES: usize = 4 * 1024 * 1024;

/// Internal PDF source vector stream RPC (PR #392 follow-up, Refs #374).
const DOCUMENT_VECTORS_METHOD: &str = "layer1.documentVectors";

/// Pending-event capacity for the metadata-only ROI capture stream (#156).
const CAPTURE_STREAM_PENDING_LIMIT: usize = 256;
/// Upper bound on events returned by one `layer1.captureStream.poll` call.
const CAPTURE_STREAM_POLL_MAX_EVENTS: usize = 256;

/// Promptness bound for the `observe` long-poll wait when a producer does not signal the
/// wakeup bus. Producers that call [`notify_observe_event`] wake the waiter immediately.
const OBSERVE_EVENT_FALLBACK_WAIT: Duration = Duration::from_millis(10);

/// Low bits of the shared-memory header tail `kindAndFlags` field for the three
/// production IPC publish paths. Each path owns one bit; higher bits stay 0.
const SHM_KIND_WINDOW_CAPTURE: u32 = 1 << 0;
const SHM_KIND_SAM_MASK: u32 = 1 << 1;
const SHM_KIND_CAPTURE_ROI: u32 = 1 << 2;
const SHM_KIND_BACKDROP_PATCH: u32 = 1 << 3;

/// Production shared-memory publish for IPC capture payloads: a live QPC tick
/// sampled at publication, the source window handle when known (0 otherwise),
/// and the path's kind bit go into the header tail `[40..60)`. The reserved
/// `[60..64)` word is always zero (written by the broker's metadata encoder).
#[allow(clippy::too_many_arguments)]
fn publish_shared_frame(
    broker: &crate::shared_memory::SharedMemoryBroker,
    prefix: &str,
    format: &str,
    width: u32,
    height: u32,
    origin_x: i32,
    origin_y: i32,
    frame_seq: u64,
    payload: &[u8],
    source_hwnd: u64,
    kind_and_flags: u32,
) -> Result<crate::shared_memory::SharedMemoryDescriptor, String> {
    let metadata = SharedMemoryFrameMetadata {
        qpc_tick: crate::capture_stream::query_performance_counter_tick(),
        source_hwnd,
        kind_and_flags,
    };
    broker.publish_with_metadata(
        prefix,
        format,
        width,
        height,
        origin_x,
        origin_y,
        frame_seq,
        payload,
        metadata,
    )
}

/// #374 P-4 clean-backdrop runtime entry. Consumes a captured ROI descriptor,
/// runs the real `bg_sampler::synthesize_clean_backdrop` on its BGRA pixels, and
/// publishes the synthesized patch (when one exists) for the runtime peel paint.
fn synthesize_backdrop_response(
    id: u64,
    params: &Value,
    shared_memory: &crate::shared_memory::SharedMemoryBroker,
) -> RpcResponse {
    let Some(image_value) = params.get("image").cloned() else {
        return RpcResponse::err(id, -32602, "layer1.backdrop.synthesize requires an image shared-memory descriptor");
    };
    let descriptor: crate::shared_memory::SharedMemoryDescriptor = match serde_json::from_value(image_value) {
        Ok(descriptor) => descriptor,
        Err(err) => return RpcResponse::err(id, -32602, format!("invalid backdrop source image descriptor: {err}")),
    };
    let payload = match decode_paint_image_payload(params, shared_memory) {
        Ok(Some(payload)) => payload,
        Ok(None) => return RpcResponse::err(id, -32602, "layer1.backdrop.synthesize requires image pixels"),
        Err(err) => return RpcResponse::err(id, -32602, err),
    };
    let bbox: crate::protocol::Rect = match params.get("bbox").cloned().map(serde_json::from_value).transpose() {
        Ok(Some(bbox)) => bbox,
        _ => return RpcResponse::err(id, -32602, "layer1.backdrop.synthesize requires bbox {x,y,width,height}"),
    };
    if bbox.width <= 0 || bbox.height <= 0 {
        return RpcResponse::err(id, -32602, "layer1.backdrop.synthesize bbox must be non-empty");
    }
    let (bx, by) = (bbox.x, bbox.y);
    let (bw, bh) = (bbox.width as u32, bbox.height as u32);
    if bx < 0 || by < 0
        || (bx as u64).saturating_add(u64::from(bw)) > u64::from(payload.width)
        || (by as u64).saturating_add(u64::from(bh)) > u64::from(payload.height)
    {
        return RpcResponse::err(id, -32602, "layer1.backdrop.synthesize bbox lies outside the captured ROI");
    }
    let texture_tile = params.get("textureTile").and_then(Value::as_bool).unwrap_or(false);
    let result = match crate::bg_sampler::synthesize_clean_backdrop(
        &payload.bgra,
        payload.width,
        payload.height,
        payload.width as usize * 4,
        (bx as u32, by as u32, bw, bh),
        texture_tile,
    ) {
        Some(result) => result,
        None => return RpcResponse::err(id, -32602, "layer1.backdrop.synthesize rejected the bbox/frame geometry"),
    };
    let mut body = serde_json::json!({
        "method": result.method.as_str(),
        "width": result.width,
        "height": result.height,
        "rmse255": result.rmse_255,
        "inlierRate": result.inlier_rate,
        "autocorrPeak": result.autocorr_peak,
        "elapsedUs": result.elapsed_us,
    });
    if let Some((px, py)) = result.period_px {
        body["periodPx"] = serde_json::json!([px, py]);
    }
    if !result.patch_bgra.is_empty() {
        let origin_x = descriptor.origin_x.saturating_add(bx);
        let origin_y = descriptor.origin_y.saturating_add(by);
        let published = publish_shared_frame(
            shared_memory,
            "roi",
            "bgra8",
            result.width,
            result.height,
            origin_x,
            origin_y,
            descriptor.frame_seq,
            &result.patch_bgra,
            0,
            SHM_KIND_BACKDROP_PATCH,
        );
        match published {
            Ok(shared) => { body["shared"] = serde_json::to_value(shared).unwrap_or(Value::Null); }
            Err(err) => return RpcResponse::err(id, -32030, err),
        }
    }
    RpcResponse::ok(id, body)
}

/// Fill the optional QPC observation fields after the five-stage sampler has
/// finished: always the tick tuple on the result, plus the cached frequency (and
/// the same pair on `capture` metadata when present) only when it is usable.
/// Absent/zero values stay omitted on the wire.
fn attach_observe_qpc_metadata(result: &mut ObserveResult, ticks: [u64; CAPTURE_STAGE_COUNT]) {
    result.qpc_ticks = Some(ticks);
    let freq = crate::protocol::qpc_freq_hz();
    let freq = (freq > 0).then_some(freq);
    result.qpc_freq_hz = freq;
    if let Some(capture) = result.capture.as_mut() {
        capture.qpc_ticks = Some(ticks);
        capture.qpc_freq_hz = freq;
    }
}

/// ADR-13: surface atomically-maintained input drop/fallback counters only when a
/// drop is non-zero. Two relaxed atomic loads on every observe; healthy results
/// keep the exact pre-ADR-13 wire shape. Tests may seed the counters directly.
fn input_health_snapshot(
    outbox_drops: u64,
    mouse_forward_drops: u64,
    critical_fallback_enqueues: u64,
) -> Option<InputHealth> {
    if outbox_drops == 0 && mouse_forward_drops == 0 {
        return None;
    }
    Some(InputHealth {
        outbox_drops,
        mouse_forward_drops,
        critical_fallback_enqueues,
    })
}

fn attach_observe_input_health(result: &mut ObserveResult) {
    if let Some(health) = input_health_snapshot(
        crate::webview2_layer::outbox_drop_count(),
        crate::webview2_layer::mouse_forward_drop_count(),
        crate::webview2_layer::critical_fallback_count(),
    ) {
        result.input_health = Some(health);
    }
}

/// #132: degraded-only PDF backend status. Does not initialize the PDF probe;
/// an uninitialized or healthy selection contributes no field (zero token cost).
fn attach_observe_pdf_backend(result: &mut ObserveResult) {
    if let Some(status) = crate::document_text::observe_pdf_backend_status() {
        result.pdf_backend = Some(status);
    }
}

/// Round50 ADR-2a / #374 P-5: always attach the zero-focus TSF host diagnostic
/// contract to observe so TS's micro-input gate sees real native state. The
/// snapshot itself is honest about disabled/inactive/failed hosts.
#[cfg(windows)]
fn attach_observe_tsf_host(result: &mut ObserveResult) {
    result.tsf_host = crate::tsf_host::host_status_snapshot();
}

#[cfg(not(windows))]
fn attach_observe_tsf_host(result: &mut ObserveResult) {
    result.tsf_host = Some(crate::protocol::SpatialInkImeStatus::unsupported_platform());
}

/// Event-driven wakeup for long-polling `layer1.observe` calls (issues #98/#112).
///
/// `observe(waitEventsMs)` used to poll every 1ms and only watched ASR/hotkeys — it could
/// not notice `ui_events` or `input_nacks` arriving, and burned a wakeup per millisecond
/// per waiting caller. Producers call [`notify_observe_event`], which bumps an atomic
/// epoch and wakes all waiters on a condition variable. `notify_observe_event` never
/// blocks (no mutex acquisition), so it is safe from the low-level input hook thread.
struct ObserveEventBus {
    epoch: AtomicU64,
    wake: std::sync::Condvar,
    wait_lock: Mutex<()>,
}

impl ObserveEventBus {
    const fn new() -> Self {
        Self {
            epoch: AtomicU64::new(0),
            wake: std::sync::Condvar::new(),
            wait_lock: Mutex::new(()),
        }
    }

    fn notify(&self) {
        self.epoch.fetch_add(1, Ordering::Release);
        // `notify_all` may be called without holding the mutex and never blocks.
        self.wake.notify_all();
    }

    fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::Acquire)
    }

    fn wait_timeout(&self, observed: u64, timeout: Duration) -> u64 {
        if self.epoch() != observed {
            return self.epoch();
        }
        let guard = match self.wait_lock.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        // Re-check under the mutex so a notify that raced the first load is not lost.
        if self.epoch() != observed {
            return self.epoch();
        }
        let (guard, _) = match self.wake.wait_timeout(guard, timeout) {
            Ok(result) => result,
            Err(poisoned) => poisoned.into_inner(),
        };
        drop(guard);
        self.epoch()
    }
}

static OBSERVE_EVENT_BUS: ObserveEventBus = ObserveEventBus::new();

/// Wakes every in-flight `layer1.observe(waitEventsMs)` long-poll. Non-blocking and safe
/// to call from any thread, including the low-level input hook thread.
pub(crate) fn notify_observe_event() {
    OBSERVE_EVENT_BUS.notify();
}

fn observe_event_epoch() -> u64 {
    OBSERVE_EVENT_BUS.epoch()
}

fn observe_event_wait(observed: u64, timeout: Duration) -> u64 {
    OBSERVE_EVENT_BUS.wait_timeout(observed, timeout)
}

pub fn decode_rle_mask8(mask: &crate::ai_service::SegmentationMaskRle) -> Vec<u8> {
    let total = (mask.width as usize).saturating_mul(mask.height as usize);
    if total == 0 {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(total);
    let mut foreground = false;
    for count in &mask.counts {
        if out.len() >= total {
            break;
        }
        let value = if foreground { 1u8 } else { 0u8 };
        // Clamp to the declared geometry: a corrupt run list must never allocate past
        // width*height (issue #112).
        let remaining = total - out.len();
        let run = (*count as usize).min(remaining);
        out.extend(std::iter::repeat_n(value, run));
        foreground = !foreground;
    }
    out.resize(total, 0);
    out
}

pub fn rle_mask_bounds(
    mask: &crate::ai_service::SegmentationMaskRle,
) -> Option<crate::protocol::Rect> {
    // O(runs) bounds (issue #112): the old code walked every foreground *pixel*, which
    // is O(width*height) for a full-frame mask. A run spans at most two partial rows,
    // so its bounding box follows directly from its start/end linear indices.
    let width = mask.width as usize;
    let total = width.checked_mul(mask.height as usize)?;
    if width == 0 || total == 0 {
        return None;
    }
    let mut index = 0usize;
    let mut foreground = false;
    // (min_x, min_y, max_x, max_y) in mask-local pixels.
    let mut bounds: Option<(usize, usize, usize, usize)> = None;
    for count in &mask.counts {
        if index >= total {
            break;
        }
        let run_len = (*count as usize).min(total - index);
        if foreground && run_len > 0 {
            let last = index + run_len - 1;
            let start_row = index / width;
            let end_row = last / width;
            let (run_min_x, run_max_x) = if start_row == end_row {
                (index % width, last % width)
            } else {
                (0, width - 1)
            };
            bounds = Some(match bounds {
                None => (run_min_x, start_row, run_max_x, end_row),
                Some((min_x, min_y, max_x, max_y)) => (
                    min_x.min(run_min_x),
                    min_y.min(start_row),
                    max_x.max(run_max_x),
                    max_y.max(end_row),
                ),
            });
        }
        index = index.saturating_add(run_len);
        foreground = !foreground;
    }
    let (min_x, min_y, max_x, max_y) = bounds?;
    Some(crate::protocol::Rect {
        x: mask.origin_x.saturating_add(min_x as i32),
        y: mask.origin_y.saturating_add(min_y as i32),
        width: (max_x - min_x + 1).min(i32::MAX as usize) as i32,
        height: (max_y - min_y + 1).min(i32::MAX as usize) as i32,
    })
}

/// Optional additive request flags for `layer1.ai.segment` /
/// `layer1.ai.segmentShared` (issue #149 Proposal 25). `AiSegmentRequest` in
/// protocol.rs is left untouched so old clients and servers stay wire compatible.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SegmentRequestWire {
    #[serde(flatten)]
    segment: AiSegmentRequest,
    #[serde(default)]
    contours_only: Option<bool>,
    #[serde(default)]
    include_full_mask: Option<bool>,
    /// Optional source window handle for the captured mask (absent = unknown).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_hwnd: Option<u64>,
}

impl SegmentRequestWire {
    fn mode(&self) -> Result<SegmentResponseMode, String> {
        SegmentResponseMode::from_flags(self.contours_only, self.include_full_mask)
    }
}

/// Which result payload a segmentation RPC should produce.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SegmentResponseMode {
    /// Legacy contract: full-resolution RLE mask (+ contours), unchanged.
    FullMask,
    /// Issue #149 fast path: low-res contours/tightBbox, no full mask.
    ContoursOnly,
}

impl SegmentResponseMode {
    /// Old clients send neither flag -> `FullMask`. The optional flags are aliases:
    /// `contoursOnly: true` or `includeFullMask: false` opts into the low-res fast
    /// path. Contradictory flag pairs are rejected instead of silently picking one.
    fn from_flags(
        contours_only: Option<bool>,
        include_full_mask: Option<bool>,
    ) -> Result<Self, String> {
        match (contours_only, include_full_mask) {
            (Some(true), Some(true)) => Err(
                "contoursOnly=true conflicts with includeFullMask=true".to_string(),
            ),
            (Some(false), Some(false)) => Err(
                "contoursOnly=false conflicts with includeFullMask=false".to_string(),
            ),
            (Some(true), _) | (_, Some(false)) => Ok(Self::ContoursOnly),
            _ => Ok(Self::FullMask),
        }
    }
}

/// Wire shape of the contour-only fast-path response (issue #149 Proposal 25).
/// `contours` is the same `MaskContour` contract as the legacy path (`points`,
/// `areaPixels`, optional `svgPath`) but extracted in low-res mask space and
/// projected back to absolute screen pixels. `tightBbox` is the normalized
/// low-res foreground bbox; `bounds` is that bbox as a conservative absolute
/// screen-space `Rect`. There is deliberately no `mask`/`shared` member: the
/// whole point of the mode is to skip the 33.2 MB full-resolution upsample.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ContoursOnlySegmentResult {
    contours: Vec<crate::marching_squares::MaskContour>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tight_bbox: Option<TightBbox>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bounds: Option<crate::protocol::Rect>,
    predicted_iou: f32,
    /// Low-resolution (256x256) foreground pixel count at `threshold`.
    foreground_pixels: u32,
    threshold: f32,
    low_res_width: u32,
    low_res_height: u32,
    original_width: u32,
    original_height: u32,
    origin_x: i32,
    origin_y: i32,
}

fn contours_only_segment_result(mask: &SegmentationMaskLowRes) -> ContoursOnlySegmentResult {
    ContoursOnlySegmentResult {
        contours: mask.screen_contours(),
        tight_bbox: mask.tight_bbox,
        bounds: crate::ai_service::low_res_tight_screen_bounds(mask),
        predicted_iou: mask.predicted_iou,
        foreground_pixels: crate::ai_service::low_res_foreground_pixels(mask),
        threshold: mask.threshold,
        low_res_width: mask.width,
        low_res_height: mask.height,
        original_width: mask.original_width,
        original_height: mask.original_height,
        origin_x: mask.origin_x,
        origin_y: mask.origin_y,
    }
}

/// Legacy full-mask responses keep `mask`/`shared` exactly as before; the new
/// optional `tightBbox` is additive and omitted when the mask has no foreground.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AiSegmentResultWire {
    #[serde(flatten)]
    legacy: AiSegmentResult,
    #[serde(skip_serializing_if = "Option::is_none")]
    tight_bbox: Option<TightBbox>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AiSegmentSharedResultWire {
    #[serde(flatten)]
    legacy: AiSegmentSharedResult,
    #[serde(skip_serializing_if = "Option::is_none")]
    tight_bbox: Option<TightBbox>,
}

/// Normalized tight foreground bbox of a full-resolution RLE mask in its own
/// frame-local `[0,1]` coordinates (same `TightBbox` convention as the low-res
/// fast path). `rle_mask_bounds` returns absolute screen pixels, so the ROI
/// origin is subtracted before normalizing.
fn rle_mask_tight_bbox(mask: &crate::ai_service::SegmentationMaskRle) -> Option<TightBbox> {
    let bounds = rle_mask_bounds(mask)?;
    if mask.width == 0 || mask.height == 0 {
        return None;
    }
    let local_x = bounds.x.saturating_sub(mask.origin_x);
    let local_y = bounds.y.saturating_sub(mask.origin_y);
    Some(TightBbox {
        min_x: local_x as f32 / mask.width as f32,
        min_y: local_y as f32 / mask.height as f32,
        max_x: (local_x as i64 + bounds.width as i64) as f32 / mask.width as f32,
        max_y: (local_y as i64 + bounds.height as i64) as f32 / mask.height as f32,
    })
}

pub struct Layer1Daemon {
    pub overlay: crate::overlay::OverlayHandle,
    pub sense: crate::sense::SenseHandle,
    pub ai: std::sync::Arc<AiService>,
    pub shared_memory: crate::shared_memory::SharedMemoryBroker,
    /// Metadata-only ROI capture stream (#156): every `layer1.capture.roi` frame
    /// advances this state with five QPC stage ticks and a zero-copy payload ref.
    capture_stream: Mutex<CaptureStreamState>,
    /// Digest of the OCR word list last announced as a Text capture-stream frame.
    last_ocr_digest: Mutex<Option<u64>>,
    /// Digest of the UIA geometry last announced as a Geometry capture-stream frame.
    last_uia_digest: Mutex<Option<u64>>,
    pub input_preemption: crate::input_preemption::InputPreemptionMonitor,
    #[cfg(windows)]
    pub actions: crate::act::ActionExecutor,
    #[cfg(windows)]
    prepared_input_sequences: Mutex<HashMap<String, PreparedInputState>>,
    /// Unique id handed to every accepted IPC connection (issue #97/#98). Prepared
    /// actions and interaction state are owned per connection so one client's
    /// disconnect can never tear down another client's in-flight state.
    #[cfg(windows)]
    next_client_id: AtomicU64,
    /// Active pipe `client_id`s that have claimed L1/act interaction state (Refs #373).
    /// Disconnect cleanup resets global drag/ink/hit-region capture only when the last
    /// owning control client disconnects — never when an unowned/read-only connection
    /// closes or while a sibling control client remains connected.
    #[cfg(windows)]
    interaction_owners: InteractionOwners,
    last_emitted_pointer: Mutex<Option<(i32, i32, u64)>>,
    /// Issue #90 Round61: lazily owned real lifecycle + off-thread supervisor.
    /// It is created only by a child-session RPC; read-only observe never touches it.
    child_session: Mutex<Option<crate::child_session_runtime::ChildSessionRuntime>>,
}

/// Tracks pipe connections that own active L1/act interaction capture state (Refs #373).
#[derive(Debug, Default)]
struct InteractionOwners {
    owners: Mutex<std::collections::HashSet<u64>>,
}

impl InteractionOwners {
    fn new() -> Self {
        Self {
            owners: Mutex::new(std::collections::HashSet::new()),
        }
    }

    fn claim(&self, client_id: u64) {
        if client_id == 0 {
            return;
        }
        if let Ok(mut owners) = self.owners.lock() {
            owners.insert(client_id);
        }
    }

    /// Removes `client_id` and returns `true` iff `client_id` was an active owner and
    /// no other owning client remains connected. Read-only / unowned disconnects
    /// (`was_owner == false`) always return `false`, even when `owners` is empty.
    fn release_and_should_reset(&self, client_id: u64) -> bool {
        if client_id == 0 {
            return false;
        }
        if let Ok(mut owners) = self.owners.lock() {
            let was_owner = owners.remove(&client_id);
            was_owner && owners.is_empty()
        } else {
            false
        }
    }
}

#[cfg(windows)]
#[derive(Debug, Clone, Copy)]
struct PreparedInputState {
    /// `input_preemption::sequence()` sampled when the action was prepared; a later
    /// sequence means physical input preempted the prepared action before commit.
    baseline_sequence: u64,
    /// Connection that prepared the token (reclaimed when that connection drops).
    client_id: u64,
}

// ---- Single-slot latest-wins prewarm worker (issue #112) ----
//
// `layer1.ai.prewarm` used to spawn one OS thread per request and clone the whole
// full-screen BGRA frame each time — a fixation storm created dozens of threads all
// warming the encoder at once. One persistent worker now drains a single latest-wins
// slot: a newer request simply replaces an unstarted older one.
struct PrewarmJob {
    ai: Arc<AiService>,
    frame: crate::sense::FramePixels,
    roi: Option<crate::protocol::Rect>,
}

struct PrewarmSlot {
    latest: Mutex<Option<PrewarmJob>>,
    running: std::sync::atomic::AtomicBool,
}

static PREWARM_SLOT: std::sync::OnceLock<PrewarmSlot> = std::sync::OnceLock::new();

fn prewarm_slot() -> &'static PrewarmSlot {
    PREWARM_SLOT.get_or_init(|| PrewarmSlot {
        latest: Mutex::new(None),
        running: std::sync::atomic::AtomicBool::new(false),
    })
}

fn queue_prewarm_job(job: PrewarmJob) -> bool {
    use std::sync::atomic::Ordering as AtomicOrdering;
    let slot = prewarm_slot();
    let Ok(mut latest) = slot.latest.lock() else {
        return false;
    };
    *latest = Some(job);
    drop(latest);
    if slot
        .running
        .compare_exchange(false, true, AtomicOrdering::AcqRel, AtomicOrdering::Acquire)
        .is_err()
    {
        // An existing worker will pick the newly published slot on its next iteration.
        return true;
    }
    let spawned = std::thread::Builder::new()
        .name("newtype-prewarm".into())
        .spawn(|| prewarm_worker(slot));
    if spawned.is_err() {
        slot.running.store(false, AtomicOrdering::Release);
        return false;
    }
    true
}

fn prewarm_worker(slot: &'static PrewarmSlot) {
    use std::sync::atomic::Ordering as AtomicOrdering;
    loop {
        let job = slot.latest.lock().ok().and_then(|mut latest| latest.take());
        if let Some(job) = job {
            let _ = job.ai.prewarm_roi_bgra(
                job.frame.width,
                job.frame.height,
                &job.frame.bgra,
                job.roi,
            );
            continue;
        }
        slot.running.store(false, AtomicOrdering::Release);
        // Close the wakeup race: a request may have landed between `take()` and the
        // `running = false` store. Re-check and re-arm if so.
        let pending = slot.latest.lock().map(|latest| latest.is_some()).unwrap_or(false);
        if pending
            && slot
                .running
                .compare_exchange(false, true, AtomicOrdering::AcqRel, AtomicOrdering::Acquire)
                .is_ok()
        {
            continue;
        }
        break;
    }
}

/// Intersects `roi` with a desktop rectangle, returning `None` when nothing remains.
/// Pure helper so edge clipping is unit-testable without a live desktop.
pub(crate) fn clip_rect_to_bounds(
    roi: crate::protocol::Rect,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
) -> Option<crate::protocol::Rect> {
    if roi.width <= 0 || roi.height <= 0 || width <= 0 || height <= 0 {
        return None;
    }
    let left = roi.x.max(x);
    let top = roi.y.max(y);
    let right = roi.x.saturating_add(roi.width).min(x.saturating_add(width));
    let bottom = roi.y.saturating_add(roi.height).min(y.saturating_add(height));
    if right <= left || bottom <= top {
        return None;
    }
    Some(crate::protocol::Rect {
        x: left,
        y: top,
        width: right - left,
        height: bottom - top,
    })
}

/// Clips a capture ROI to the virtual desktop before selecting a capture backend
/// (issue #112): an ROI that merely touches the desktop edge used to produce a smaller
/// WGC frame, which was misread as a cross-monitor ROI and forced a BitBlt fallback.
#[cfg(windows)]
fn clip_roi_to_virtual_desktop(roi: crate::protocol::Rect) -> Option<crate::protocol::Rect> {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
        SM_YVIRTUALSCREEN,
    };
    unsafe {
        clip_rect_to_bounds(
            roi,
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        )
    }
}

#[cfg(not(windows))]
fn clip_roi_to_virtual_desktop(roi: crate::protocol::Rect) -> Option<crate::protocol::Rect> {
    Some(roi)
}

/// Read-only probe method names. Kept local so S4's protocol.rs work stays disjoint; the
/// names are part of the pipe wire contract documented in this dispatcher.
const METHOD_LAYER1_STATE: &str = "layer1.state";
const METHOD_LAYER1_HIT_REGIONS: &str = "layer1.hitRegions";

/// Whether a paint payload belongs on the L1 WebView2 host. Callouts are included so
/// their DOM cards get pointer-captured drag (B3); the native L0 raster fallback used to
/// make every callout un-draggable. Direct math/katex also bypass diagram wrappers.
fn l1_render_component_payload(params: &Value) -> bool {
    let direct_math = matches!(
        params.get("kind").and_then(Value::as_str),
        Some("math" | "katex")
    ) || params.get("math").is_some_and(|v| !v.is_null());
    let direct_callout = params.get("kind").and_then(Value::as_str) == Some("callout");
    direct_math
        || direct_callout
        || ["quiz", "diagram", "chart", "table", "figure", "quizDeck", "liveSurface", "live_surface"]
            .iter()
            .any(|key| params.get(*key).is_some_and(|v| !v.is_null()))
}

/// Forward rich component payloads (quiz/diagram/chart/table/figure/callout) to the L1 WebView2
/// host page as `{"kind":"render","component":...}` JSON (issue #79 upgrade B bridge).
/// The D2D native rendering path stays the fallback/primary until the host page reports
/// readiness; this is additive, lossless, and a no-op when no rich payload is present.
fn forward_l1_component(params: &Value) {
    let op_name = params.get("op").and_then(|v| v.as_str()).unwrap_or("");
    // Lifecycle operations must reach the host page too (issue #81): otherwise removed
    // or expired components linger on screen as ghost DOM forever.
    // The runtime wire terminus is spelled `cancelled` (streaming protocol) — accept
    // both spellings or stream teardown leaks ghost DOM in the host page.
    if op_name == "remove" || op_name == "clear_all" || op_name == "cancel" || op_name == "cancelled" {
        let envelope = serde_json::json!({
            "kind": "lifecycle",
            "op": if op_name == "cancelled" { "cancel" } else { op_name },
            "id": params.get("id").cloned().unwrap_or(serde_json::Value::Null),
            "streamId": params.get("streamId").cloned().unwrap_or(serde_json::Value::Null),
        });
        crate::webview2_layer::queue_json(envelope.to_string());
        // Keep the L1-owned registry in step (issue #83): remove drops one id,
        // clear_all/cancel release everything the host may still be showing.
        match op_name {
            "remove" => {
                if let Some(id) = params.get("id").and_then(|v| v.as_str()) {
                    crate::webview2_layer::l1_unregister(id);
                }
            }
            _ => crate::webview2_layer::l1_clear_owned(),
        }
        return;
    }
    if !l1_render_component_payload(params) {
        return;
    }
    if let Some(id) = params.get("id").and_then(|v| v.as_str()) {
        crate::webview2_layer::l1_register(id);
    }
    let envelope = serde_json::json!({
        "kind": "render",
        "component": params,
    });
    crate::webview2_layer::queue_json(envelope.to_string());
}

/// Strict parser for the capture-visibility toggle request; absent/wrong types fail closed.
fn parse_overlay_capture_visible_enabled(params: &Value) -> Result<bool, String> {
    params.get("enabled").and_then(Value::as_bool)
        .ok_or_else(|| "invalid layer1.overlayCaptureVisible.setEnabled params: enabled boolean required".to_string())
}

fn overlay_capture_visible_rpc_result(
    method: &str,
    params: &Value,
    overlay: &crate::overlay::OverlayHandle,
) -> Result<Value, String> {
    match method {
        METHOD_OVERLAY_CAPTURE_VISIBLE_STATUS => Ok(serde_json::json!({"enabled": crate::overlay::overlay_capture_visible()})),
        METHOD_OVERLAY_CAPTURE_VISIBLE_SET_ENABLED => {
            let enabled = parse_overlay_capture_visible_enabled(params)?;
            overlay.set_capture_visible(enabled)?;
            Ok(serde_json::json!({"enabled": enabled}))
        }
        other => Err(format!("unknown overlay captureVisible method: {other}")),
    }
}

/// #374 P-3: wire shape for the controlled `layer1.overlay.awakening` RPC.
/// Strict types + unknown-field rejection keeps malformed requests fail-closed.
#[cfg(windows)]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OverlayAwakeningWireParams {
    action: String,
    #[serde(default)]
    max_radius_px: Option<f64>,
    #[serde(default)]
    stagger_ms: Option<f64>,
    #[serde(default)]
    ring_duration_ms: Option<f64>,
    #[serde(default)]
    reason: Option<String>,
}

/// #374 P-3: validate the awakening RPC into a typed overlay-thread request.
/// Every wrong type/range and any unknown action returns Err before IPC touches
/// the overlay thread; defaults only fill omitted numeric knobs on `trigger`.
#[cfg(windows)]
fn overlay_awakening_request(
    params: &Value,
) -> Result<crate::overlay::AwakeningRequest, String> {
    use crate::overlay::AwakeningRequest;
    use crate::overlay_dcomp::{
        AWAKENING_DEFAULT_MAX_RADIUS_PX, AWAKENING_DEFAULT_RING_DURATION_S,
        AWAKENING_DEFAULT_RINGS, AWAKENING_DEFAULT_STAGGER_S, AWAKENING_WAVE_MAX_RADIUS_PX,
    };
    let wire: OverlayAwakeningWireParams = serde_json::from_value(params.clone())
        .map_err(|e| format!("invalid layer1.overlay.awakening params: {e}"))?;
    let bad = |detail: &str| format!("invalid layer1.overlay.awakening params: {detail}");
    match wire.action.as_str() {
        "trigger" => {
            if wire.reason.is_some() {
                return Err(bad("reason is only valid for dissolve"));
            }
            let max_radius = wire
                .max_radius_px
                .unwrap_or(f64::from(AWAKENING_DEFAULT_MAX_RADIUS_PX));
            if !max_radius.is_finite()
                || max_radius <= 0.0
                || max_radius > f64::from(AWAKENING_WAVE_MAX_RADIUS_PX)
            {
                return Err(bad("maxRadiusPx must be finite and in (0, maxWaveRadius]"));
            }
            let stagger_ms = wire
                .stagger_ms
                .unwrap_or(f64::from(AWAKENING_DEFAULT_STAGGER_S) * 1000.0);
            if !stagger_ms.is_finite() || stagger_ms <= 0.0 || stagger_ms > 2_000.0 {
                return Err(bad("staggerMs must be finite and in (0, 2000]"));
            }
            let ring_duration_ms = wire
                .ring_duration_ms
                .unwrap_or(f64::from(AWAKENING_DEFAULT_RING_DURATION_S) * 1000.0);
            if !ring_duration_ms.is_finite() || ring_duration_ms <= 0.0 || ring_duration_ms > 5_000.0 {
                return Err(bad("ringDurationMs must be finite and in (0, 5000]"));
            }
            let total_ms = (AWAKENING_DEFAULT_RINGS as f64 - 1.0) * stagger_ms + ring_duration_ms;
            if total_ms > 10_000.0 {
                return Err(bad("total awakening wave duration must not exceed 10000 ms"));
            }
            let max_radius_px = max_radius as f32;
            let stagger_s = (stagger_ms / 1000.0) as f32;
            let ring_duration_s = (ring_duration_ms / 1000.0) as f32;
            if !max_radius_px.is_finite()
                || max_radius_px <= 0.0
                || !stagger_s.is_finite()
                || stagger_s <= 0.0
                || !ring_duration_s.is_finite()
                || ring_duration_s <= 0.0
            {
                return Err(bad(
                    "numeric values must remain finite and positive after f32 conversion",
                ));
            }
            Ok(AwakeningRequest::Trigger { max_radius_px, stagger_s, ring_duration_s })
        }
        "dissolve" | "cancel" => {
            if wire.max_radius_px.is_some()
                || wire.stagger_ms.is_some()
                || wire.ring_duration_ms.is_some()
            {
                return Err(bad("numeric trigger fields are not valid for dissolve"));
            }
            let reason = wire.reason.unwrap_or_else(|| "rpc".to_string());
            if reason.is_empty() || reason.len() > 200 {
                return Err(bad("reason must be a non-empty string of at most 200 bytes"));
            }
            Ok(AwakeningRequest::Dissolve { reason })
        }
        "status" => {
            if wire.max_radius_px.is_some()
                || wire.stagger_ms.is_some()
                || wire.ring_duration_ms.is_some()
                || wire.reason.is_some()
            {
                return Err(bad("status takes no extra fields"));
            }
            Ok(AwakeningRequest::Status)
        }
        other => Err(bad(&format!("unknown action {other:?}"))),
    }
}

/// #374 P-3: structural JSON answer. The `texture` block makes the slimmed
/// one-sheet budget (512x512x4 = 1 MiB, hard budget 4 MiB) and the offset/scale
/// math direct outputs for smoke and unit verification.
#[cfg(windows)]
fn overlay_awakening_outcome_value(outcome: &crate::overlay::AwakeningOutcome) -> Value {
    let placements: Vec<Value> = outcome
        .placements
        .iter()
        .map(|p| {
            serde_json::json!({
                "ringIndex": p.ring_index,
                "scale": p.scale,
                "offsetX": p.offset_x,
                "offsetY": p.offset_y,
                "outerRadiusPx": p.outer_radius_px,
                "innerRadiusPx": p.inner_radius_px,
            })
        })
        .collect();
    serde_json::json!({
        "ok": true,
        "action": outcome.action,
        "changed": outcome.changed,
        "available": outcome.available,
        "active": outcome.active,
        "generation": outcome.generation,
        "ringCount": outcome.ring_count,
        "center": { "x": outcome.center_x, "y": outcome.center_y },
        "maxRadiusPx": outcome.max_radius_px,
        "durationMs": outcome.duration_ms,
        "texture": {
            "dimensionPx": outcome.texture_dim_px,
            "bytes": outcome.texture_bytes,
            "budgetBytes": outcome.texture_budget_bytes,
            "format": "premultipliedBGRA",
            "baseOuterRadiusPx": crate::overlay_dcomp::AWAKENING_RING_TEXTURE_OUTER_RADIUS_PX,
            "localCenterPx": crate::overlay_dcomp::AWAKENING_RING_TEXTURE_CENTER_PX,
            "innerRatio": crate::overlay_dcomp::AWAKENING_RING_INNER_RATIO,
        },
        "scaleRule": "offset=(center-localCenter)/scale; localCenter=256; scale=outer/baseOuter; DComp applies its scale transform after offset",
        "placements": placements,
    })
}

#[cfg(windows)]
fn overlay_awakening_rpc_result(
    params: &Value,
    overlay: &crate::overlay::OverlayHandle,
) -> Result<Value, String> {
    let request = overlay_awakening_request(params)?;
    let outcome = overlay.awakening(request)?;
    Ok(overlay_awakening_outcome_value(&outcome))
}
fn layer1_state_value(snapshot: &crate::overlay::OverlayStateSnapshot) -> Value {
    let components: Vec<Value> = snapshot.components.iter().map(|component| {
        let bounds = serde_json::json!({
            "x": component.bounds.x,
            "y": component.bounds.y,
            "width": component.bounds.width,
            "height": component.bounds.height,
        });
        serde_json::json!({
            "id": component.id,
            "kind": component.kind,
            "bounds": bounds,
            "rect": bounds,
            "physicalBounds": bounds,
            "l1Owned": component.l1_owned,
        })
    }).collect();
    let active_component_ids: Vec<&String> = snapshot.components.iter().map(|component| &component.id).collect();
    serde_json::json!({
        "activeComponentIds": active_component_ids,
        "components": components,
        "exStyle": snapshot.ex_style,
        "exStyleHex": format!("0x{:08x}", snapshot.ex_style),
        "captureVisible": snapshot.capture_visible,
        "overlayCaptureVisible": snapshot.capture_visible,
        "capture": {
            "visible": snapshot.capture_visible,
            "affinity": if snapshot.capture_visible { "none" } else { "excludeFromCapture" },
        },
    })
}

fn layer1_hit_regions_value(
    snapshot: &crate::overlay::OverlayStateSnapshot,
    claims: &crate::claims::ClaimSnapshot,
) -> Value {
    let regions: Vec<Value> = claims.hit_regions.iter().map(|region| {
        let center_x = region.x.saturating_add(region.width / 2);
        let center_y = region.y.saturating_add(region.height / 2);
        let component_id = snapshot.components.iter()
            .filter(|component| center_x >= component.bounds.x
                && center_x < component.bounds.x.saturating_add(component.bounds.width)
                && center_y >= component.bounds.y
                && center_y < component.bounds.y.saturating_add(component.bounds.height))
            .min_by_key(|component| component.bounds.width.saturating_mul(component.bounds.height))
            .map(|component| component.id.clone());
        let mut value = serde_json::json!({
            "x": region.x, "y": region.y, "width": region.width, "height": region.height,
            "owner": region.owner,
        });
        if let Some(component_id) = component_id {
            value["componentId"] = Value::String(component_id);
        }
        value
    }).collect();
    let mut value = layer1_state_value(snapshot);
    value["hitRegions"] = Value::Array(regions.clone());
    value["hitRegionCount"] = Value::from(regions.len());
    value["epoch"] = Value::from(claims.epoch);
    value
}

fn layer1_readonly_rpc_result(
    method: &str,
    overlay: &crate::overlay::OverlayHandle,
) -> Result<Value, String> {
    let snapshot = overlay.state_snapshot()?;
    if method == METHOD_LAYER1_HIT_REGIONS {
        let claims = crate::claims::load();
        Ok(layer1_hit_regions_value(&snapshot, &claims))
    } else {
        Ok(layer1_state_value(&snapshot))
    }
}

fn decode_paint_image_payload(
    params: &Value,
    broker: &crate::shared_memory::SharedMemoryBroker,
) -> Result<Option<ImagePayload>, String> {
    let Some(image_value) = params.get("image") else {
        return Ok(None);
    };
    let descriptor: crate::shared_memory::SharedMemoryDescriptor =
        serde_json::from_value(image_value.clone())
            .map_err(|err| format!("invalid paint image descriptor: {err}"))?;
    if descriptor.format != "bgra8" {
        return Err(format!(
            "unsupported paint image format {}; expected bgra8",
            descriptor.format
        ));
    }
    let Some(bytes) = broker.read(&descriptor.name)? else {
        return Err(format!(
            "paint image shared memory {} is no longer retained",
            descriptor.name
        ));
    };
    if bytes.len() != descriptor.size_bytes as usize
        || bytes.len() < crate::shared_memory::SHARED_MEMORY_HEADER_BYTES
    {
        return Err("paint image shared memory size mismatch".into());
    }
    let header = &bytes[..crate::shared_memory::SHARED_MEMORY_HEADER_BYTES];
    let magic = u32::from_le_bytes(header[0..4].try_into().expect("fixed header"));
    let version = u32::from_le_bytes(header[4..8].try_into().expect("fixed header"));
    if magic != crate::shared_memory::SHARED_MEMORY_MAGIC
        || version != crate::shared_memory::SHARED_MEMORY_VERSION
    {
        return Err("paint image shared memory header mismatch".into());
    }
    let width = u32::from_le_bytes(header[8..12].try_into().expect("fixed header"));
    let height = u32::from_le_bytes(header[12..16].try_into().expect("fixed header"));
    let payload_bytes = u32::from_le_bytes(header[24..28].try_into().expect("fixed header"));
    if width != descriptor.width || height != descriptor.height {
        return Err("paint image shared memory geometry mismatch".into());
    }
    let expected = width as usize * height as usize * 4;
    if expected != payload_bytes as usize
        || bytes.len() != crate::shared_memory::SHARED_MEMORY_HEADER_BYTES + expected
    {
        return Err("paint image bgra payload length mismatch".into());
    }
    Ok(Some(ImagePayload {
        width,
        height,
        bgra: bytes[crate::shared_memory::SHARED_MEMORY_HEADER_BYTES..]
            .to_vec()
            .into(),
    }))
}

#[cfg(windows)]
fn query_uia_scroll_state(hwnd_value: isize) -> Option<crate::scroll::ScrollState> {
    crate::scroll::scroll_state_async(hwnd_value)
}

#[cfg(windows)]
fn query_window_info(hwnd_value: isize, include_scroll_state: bool) -> Result<WindowInfo, String> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetClassNameW, GetClientRect, GetWindowTextLengthW, GetWindowTextW,
        GetWindowThreadProcessId, IsWindow,
    };

    if hwnd_value == 0 {
        return Err("hwnd must be non-zero".into());
    }
    let hwnd = HWND(hwnd_value as *mut core::ffi::c_void);
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() {
            return Err(format!("window {hwnd_value} is not valid"));
        }
        let title_len = GetWindowTextLengthW(hwnd).max(0) as usize;
        let mut title = vec![0_u16; title_len + 1];
        let copied = GetWindowTextW(hwnd, &mut title) as usize;
        title.truncate(copied);
        let mut class_name = vec![0_u16; 256];
        let class_len = GetClassNameW(hwnd, &mut class_name) as usize;
        class_name.truncate(class_len);
        let mut process_id = 0_u32;
        let _ = GetWindowThreadProcessId(hwnd, Some(&mut process_id));
        let mut client_rect = windows::Win32::Foundation::RECT::default();
        let mut client_origin = windows::Win32::Foundation::POINT { x: 0, y: 0 };
        let client_metrics = if GetClientRect(hwnd, &mut client_rect).is_ok() {
            let _ = windows::Win32::Graphics::Gdi::ClientToScreen(hwnd, &mut client_origin);
            (
                client_origin.x,
                client_origin.y,
                client_rect.right - client_rect.left,
                client_rect.bottom - client_rect.top,
            )
        } else {
            (0, 0, 0, 0)
        };
        let scroll = include_scroll_state
            .then(|| query_uia_scroll_state(hwnd_value))
            .flatten();
        let document = include_scroll_state
            .then(|| crate::document::document_identity_async(hwnd_value))
            .flatten();
        let document_key = document.as_ref().and_then(|identity| {
            identity.hash.clone().or_else(|| identity.uri.clone())
        });
        Ok(WindowInfo {
            hwnd: hwnd_value,
            title: String::from_utf16_lossy(&title),
            class_name: String::from_utf16_lossy(&class_name),
            process_id,
            client_x: client_metrics.0,
            client_y: client_metrics.1,
            client_width: client_metrics.2,
            client_height: client_metrics.3,
            document_uri: document.as_ref().and_then(|identity| identity.uri.clone()),
            document_hash: document.as_ref().and_then(|identity| identity.hash.clone()),
            document_key,
            scroll_x_ratio: scroll.and_then(|state| state.x_ratio),
            scroll_y_ratio: scroll.and_then(|state| state.y_ratio),
            scroll_x_view_percent: scroll.map(|state| state.x_view_percent),
            scroll_y_view_percent: scroll.map(|state| state.y_view_percent),
        })
    }
}

#[cfg(windows)]
fn query_pointer_sample() -> Option<PointerSample> {
    let mut point = windows::Win32::Foundation::POINT::default();
    unsafe { windows::Win32::UI::WindowsAndMessaging::GetCursorPos(&mut point) }.ok()?;
    if let Some((x, y)) = crate::debug_override::cursor_override() {
        point.x = x;
        point.y = y;
    }
    let left_down = unsafe {
        windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState(
            windows::Win32::UI::Input::KeyboardAndMouse::VK_LBUTTON.0 as i32,
        )
    } < 0;
    Some(PointerSample {
        x: point.x,
        y: point.y,
        ts_ms: crate::input_preemption::now_ms(),
        left_down,
    })
}

#[cfg(not(windows))]
fn query_pointer_sample() -> Option<PointerSample> {
    None
}

#[cfg(windows)]
fn query_foreground_window_info() -> Option<WindowInfo> {
    let foreground = if let Some(hwnd) = crate::debug_override::foreground_override() {
        windows::Win32::Foundation::HWND(hwnd as *mut core::ffi::c_void)
    } else {
        unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() }
    };
    if foreground.0.is_null() {
        None
    } else {
        query_window_info(foreground.0 as isize, true).ok()
    }
}

#[cfg(not(windows))]
fn query_foreground_window_info() -> Option<WindowInfo> {
    None
}

#[cfg(not(windows))]
fn query_window_info(
    _hwnd_value: isize,
    _include_scroll_state: bool,
) -> Result<WindowInfo, String> {
    Err("layer1.windowInfo is only available on Windows".into())
}

/// Shared-memory publish + capture-stream metadata acceptance for one ROI
/// capture, split from [`Layer1Daemon::publish_roi_response`] so the metadata
/// tail and capture-stream source handle can be unit-tested without a live daemon.
#[allow(clippy::too_many_arguments)]
fn publish_roi_response_with(
    shared_memory: &crate::shared_memory::SharedMemoryBroker,
    capture_stream: &Mutex<CaptureStreamState>,
    id: u64,
    width: u32,
    height: u32,
    origin_x: i32,
    origin_y: i32,
    frame_seq: u64,
    bgra: &[u8],
    mut qpc: CaptureQpcSampler,
    source_hwnd: u64,
) -> RpcResponse {
    match publish_shared_frame(
        shared_memory,
        "capture-roi",
        "bgra8",
        width,
        height,
        origin_x,
        origin_y,
        frame_seq,
        bgra,
        source_hwnd,
        SHM_KIND_CAPTURE_ROI,
    ) {
        Ok(shared) => {
            // encode stage: shared_memory.publish has written the payload and
            // seqlock header into the mapping the descriptor names.
            let _ = qpc.advance();
            // diff stage: the ROI payload is complete for `roi` (no incremental
            // changed rectangles), so this stage only records its QPC tick.
            let _ = qpc.advance();
            // publish stage: sampled just before the envelope is enqueued.
            let _ = qpc.advance();
            let ticks = qpc.finish();
            let mut state = capture_stream
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let capture_stream_frame = match accept_roi_capture(
                &mut state,
                source_hwnd as isize,
                ticks,
                origin_x,
                origin_y,
                width,
                height,
                bgra.len(),
            ) {
                Ok(frame) => Some(frame),
                Err(err) => {
                    tracing::warn!(
                        error = %err,
                        "layer1.capture.roi metadata was rejected by the capture stream"
                    );
                    None
                }
            };
            drop(state);
            // An accepted ROI frame enqueues metadata events: wake any
            // observe long-poll waiting on `streamEvents`.
            notify_observe_event();
            RpcResponse::ok_serialized(
                id,
                &CaptureRoiResponseWire {
                    legacy: CaptureRoiResult { shared },
                    capture_stream: capture_stream_frame.as_ref(),
                },
            )
        }
        Err(err) => RpcResponse::err(id, -32030, err),
    }
}

/// Publishes the legacy full-resolution SAM mask for `layer1.ai.segmentShared`.
/// A positive `source_hwnd` lands in the shared-memory metadata tail; `0`
/// (absent/invalid) is the unknown global source.
fn publish_sam_mask_response(
    id: u64,
    shared_memory: &crate::shared_memory::SharedMemoryBroker,
    mask: &crate::ai_service::SegmentationMaskRle,
    source_hwnd: u64,
) -> RpcResponse {
    let payload = decode_rle_mask8(mask);
    let tight_bbox = rle_mask_tight_bbox(mask);
    match publish_shared_frame(
        shared_memory,
        "sam-mask",
        "mask8",
        mask.width,
        mask.height,
        mask.origin_x,
        mask.origin_y,
        0,
        &payload,
        source_hwnd,
        SHM_KIND_SAM_MASK,
    ) {
        Ok(shared) => RpcResponse::ok_serialized(
            id,
            &AiSegmentSharedResultWire {
                tight_bbox,
                legacy: AiSegmentSharedResult {
                    shared,
                    predicted_iou: mask.predicted_iou,
                    foreground_pixels: mask.foreground_pixels,
                    bounds: rle_mask_bounds(mask),
                    contours: crate::marching_squares::extract_contours(mask),
                },
            },
        ),
        Err(err) => RpcResponse::err(id, -32030, err),
    }
}

fn child_session_launch_opt_in(params: &Value) -> ChildSessionLaunchOptIn {
    ChildSessionLaunchOptIn {
        child_session: params.get("childSession").and_then(Value::as_bool) == Some(true),
        accept_unverified_sku: params
            .get("acceptUnverifiedSku")
            .or_else(|| params.get("accept_unverified_sku"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
    }
}

fn child_session_gate_error_response(id: u64, error: BackendGateError) -> RpcResponse {
    let code = serde_json::to_value(error.code)
        .ok()
        .and_then(|value| value.as_str().map(ToOwned::to_owned))
        .unwrap_or_else(|| "launch_failed".to_string());
    let mut response = RpcResponse::err(id, -32080, format!("{code}: {}", error.message));
    if let Some(rpc_error) = response.error.as_mut() {
        rpc_error.data = Some(serde_json::json!({
            "code": code,
            "message": error.message,
            "route": "main_session_uia",
        }));
    }
    response
}

/// Round94: strict control-plane handler for the default-off ambient typing gate.
/// Used by the daemon RPC dispatcher and exercised directly by unit tests.
fn ambient_typing_rpc_result(
    method: &str,
    params: &Value,
    runtime: &crate::ambient_typing::AmbientTypingRuntime,
) -> Result<AmbientTypingStatus, String> {
    match method {
        METHOD_AMBIENT_TYPING_STATUS => Ok(runtime.status()),
        METHOD_AMBIENT_TYPING_SET_ENABLED => {
            match serde_json::from_value::<crate::ambient_typing::AmbientTypingSetEnabledRequest>(params.clone()) {
                Ok(request) => {
                    let _ = runtime.set_enabled(request.enabled);
                    Ok(runtime.status())
                }
                Err(err) => {
                    let _ = runtime.fail_closed_configuration();
                    Err(format!("invalid layer1.ambientTyping.setEnabled params: {err}"))
                }
            }
        }
        METHOD_AMBIENT_TYPING_SET_FOCUS => {
            match serde_json::from_value::<crate::ambient_typing::AmbientTypingFocusSummary>(params.clone()) {
                Ok(request) => {
                    let _ = runtime.set_focus(Some(request.to_focus()));
                    Ok(runtime.status())
                }
                Err(err) => {
                    let _ = runtime.fail_closed_configuration();
                    Err(format!("invalid layer1.ambientTyping.setFocus params: {err}"))
                }
            }
        }
        other => Err(format!("unknown ambient typing method: {other}")),
    }
}

impl Layer1Daemon {
    pub fn start() -> Result<Self, String> {
        // Round94: explicit opt-in env config (default false); IPC can toggle later.
        let _ = crate::ambient_typing::initialize_runtime_from_env();
        let overlay = crate::overlay::OverlayHandle::spawn()?;
        let sense = match crate::sense::SenseHandle::start() {
            Ok(sense) => sense,
            Err(err) => {
                let _ = overlay.shutdown();
                return Err(err);
            }
        };
        let input_preemption = match crate::input_preemption::InputPreemptionMonitor::start() {
            Ok(monitor) => monitor,
            Err(err) => {
                let _ = overlay.shutdown();
                return Err(err);
            }
        };
        #[cfg(windows)]
        {
            let overlay_sender = overlay.command_sender();
            let last_cancel_ms = Arc::new(AtomicU64::new(0));
            let awakening_sender = overlay_sender.clone();
            crate::input_preemption::set_physical_input_cancel_callback(Arc::new(move || {
                let now = crate::overlay::now_ms();
                let last = last_cancel_ms.load(Ordering::Relaxed);
                if now.saturating_sub(last) < 16 {
                    return;
                }
                last_cancel_ms.store(now, Ordering::Relaxed);
                let _ = overlay_sender.send(crate::overlay::OverlayCommand::CancelEphemeral);
            }));
            let last_awakening_nack_ms = Arc::new(AtomicU64::new(0));
            crate::input_preemption::set_physical_input_nack_callback(Arc::new(move || {
                // #374 P-3: only wake the overlay while a wave may be on screen;
                // otherwise this hook stays a cheap relaxed atomic read.
                if !crate::overlay::awakening_wave_active() {
                    return;
                }
                let now = crate::overlay::now_ms();
                let last = last_awakening_nack_ms.load(Ordering::Relaxed);
                if now.saturating_sub(last) < 8 {
                    return;
                }
                last_awakening_nack_ms.store(now, Ordering::Relaxed);
                awakening_sender.dissolve_awakening_async();
            }));
        }
        Ok(Self {
            overlay,
            sense,
            ai: std::sync::Arc::new(AiService::start_from_env()),
            shared_memory: crate::shared_memory::SharedMemoryBroker::new(),
            capture_stream: Mutex::new(CaptureStreamState::new(CAPTURE_STREAM_PENDING_LIMIT)),
            last_ocr_digest: Mutex::new(None),
            last_uia_digest: Mutex::new(None),
            input_preemption,
            #[cfg(windows)]
            actions: crate::act::ActionExecutor::new(),
            #[cfg(windows)]
            prepared_input_sequences: Mutex::new(HashMap::new()),
            #[cfg(windows)]
            next_client_id: AtomicU64::new(1),
            #[cfg(windows)]
            interaction_owners: InteractionOwners::new(),
            last_emitted_pointer: Mutex::new(None),
            child_session: Mutex::new(None),
        })
    }

    /// Lazily initialize the owned child-session lifecycle and run `f` under its lock.
    fn with_child_session_runtime<T>(
        &self,
        f: impl FnOnce(&mut crate::child_session_runtime::ChildSessionRuntime) -> T,
    ) -> Result<T, String> {
        let mut guard = self
            .child_session
            .lock()
            .map_err(|_| "child_session state lock poisoned".to_string())?;
        if guard.is_none() {
            *guard = Some(crate::child_session_runtime::ChildSessionRuntime::new()?);
        }
        let runtime = guard
            .as_mut()
            .ok_or_else(|| "child_session runtime unavailable".to_string())?;
        Ok(f(runtime))
    }

    /// Unconditional best-effort fail-closed teardown for daemon exit paths.
    fn shutdown_child_session(&self, reason: &str) {
        let mut guard = self
            .child_session
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(runtime) = guard.as_mut() {
            let _ = runtime.shutdown(reason);
        }
    }

    fn throttle_pointer_sample(&self, sample: PointerSample) -> Option<PointerSample> {
        let mut last = self.last_emitted_pointer.lock().ok()?;
        let should_emit = match *last {
            Some((last_x, last_y, last_ts)) => {
                sample.x != last_x
                    || sample.y != last_y
                    || sample.ts_ms.saturating_sub(last_ts) >= 200
            }
            None => true,
        };
        if should_emit {
            *last = Some((sample.x, sample.y, sample.ts_ms));
            Some(sample)
        } else {
            None
        }
    }

    /// True when metadata-only capture stream events are waiting for a consumer.
    fn has_pending_capture_stream_events(&self) -> bool {
        self.capture_stream
            .lock()
            .map(|state| !state.is_empty())
            .unwrap_or(false)
    }

    /// Handles one RPC for a direct (non-pipe) caller. Connectionless callers use
    /// client id 0, which is never recorded as the interaction owner.
    pub fn handle_rpc(
        &self,
        request: &RpcRequest,
        shutdown: &tokio::sync::watch::Sender<bool>,
    ) -> RpcResponse {
        self.handle_rpc_for_client(request, shutdown, 0)
    }

    /// Handles one RPC on behalf of the pipe connection identified by `client_id`
    /// (issue #97/#98): prepared tokens and interaction ownership are attributed to
    /// that connection so disconnect cleanup only reclaims this client's state.
    pub fn handle_rpc_for_client(
        &self,
        request: &RpcRequest,
        shutdown: &tokio::sync::watch::Sender<bool>,
        client_id: u64,
    ) -> RpcResponse {
        #[cfg(not(windows))]
        let _ = client_id;
        // Round101: fail closed before every method handler/side effect when the
        // envelope is not JSON-RPC 2.0 or has no numeric id. The pipe loop also
        // checks this before its special routes; direct callers get the same gate.
        if let Some(rejection) = request_envelope_rejection(request) {
            return rejection;
        }
        let id = request.id.unwrap_or(0);
        if matches!(
            request.method.as_str(),
            METHOD_OVERLAY_CAPTURE_VISIBLE_STATUS | METHOD_OVERLAY_CAPTURE_VISIBLE_SET_ENABLED
        ) {
            return match overlay_capture_visible_rpc_result(
                &request.method, &request.params, &self.overlay,
            ) {
                Ok(value) => RpcResponse::ok(id, value),
                Err(message) => RpcResponse::err(id, -32602, message),
            };
        }
        #[cfg(windows)]
        if request.method.as_str() == METHOD_OVERLAY_AWAKENING {
            // #374 P-3: controlled DComp awakening-wave entry; only the overlay
            // thread touches the DirectComposition pipeline, never this RPC thread.
            return match overlay_awakening_rpc_result(&request.params, &self.overlay) {
                Ok(value) => RpcResponse::ok(id, value),
                Err(message) => RpcResponse::err(id, -32602, message),
            };
        }
        if matches!(request.method.as_str(), METHOD_LAYER1_STATE | METHOD_LAYER1_HIT_REGIONS) {
            return match layer1_readonly_rpc_result(&request.method, &self.overlay) {
                Ok(value) => RpcResponse::ok(id, value),
                Err(message) => RpcResponse::err(id, -32603, message),
            };
        }
        if matches!(
            request.method.as_str(),
            METHOD_AMBIENT_TYPING_STATUS | METHOD_AMBIENT_TYPING_SET_ENABLED | METHOD_AMBIENT_TYPING_SET_FOCUS
        ) {
            return match ambient_typing_rpc_result(
                &request.method,
                &request.params,
                crate::ambient_typing::runtime(),
            ) {
                Ok(status) => RpcResponse::ok_serialized(id, &status),
                Err(message) => RpcResponse::err(id, -32602, message),
            };
        }

        if matches!(
            request.method.as_str(),
            METHOD_SCENARIO_B_STATUS | METHOD_SCENARIO_B_HOOK_DRIVER_PREFLIGHT | METHOD_SCENARIO_B_TRANSLATE
        ) {
            return match crate::scenario_b::dispatch_rpc(&request.method, &request.params) {
                Ok(value) => RpcResponse::ok(id, value),
                Err(error) => RpcResponse {
                    jsonrpc: "2.0".into(),
                    id,
                    result: None,
                    raw_result: None,
                    error: Some(crate::protocol::RpcError {
                        code: -32082,
                        message: error.message.clone(),
                        data: serde_json::to_value(&error).ok(),
                    }),
                },
            };
        }
        match request.method.as_str() {
            METHOD_OBSERVE => {
                match serde_json::from_value::<ObserveRequest>(request.params.clone()) {
                    Ok(params) => {
                        // Events observed while waiting are held here and merged into
                        // the final result so draining them never loses them.
                        let mut prefetched_ui_events: Vec<crate::protocol::UiEvent> = Vec::new();
                        let mut prefetched_input_nacks: Vec<crate::protocol::InputNackEvent> = Vec::new();
                        if params.wait_events_ms > 0 {
                            let started = std::time::Instant::now();
                            let budget =
                                std::time::Duration::from_millis(params.wait_events_ms.min(250));
                            let mut epoch = observe_event_epoch();
                            loop {
                                // Drain into locals every iteration: ui_events and
                                // input_nacks must end the long-poll too (they were
                                // previously ignored by the 1ms poll — issue #112).
                                prefetched_ui_events.extend(crate::overlay::drain_ui_events());
                                prefetched_input_nacks.extend(self.input_preemption.drain());
                                if !prefetched_ui_events.is_empty()
                                    || !prefetched_input_nacks.is_empty()
                                    || self.ai.status().buffered_asr_events > 0
                                    || self.sense.has_pending_hotkeys()
                                    || self.has_pending_capture_stream_events()
                                {
                                    break;
                                }
                                let Some(remaining) = budget.checked_sub(started.elapsed()) else {
                                    break;
                                };
                                if remaining.is_zero() {
                                    break;
                                }
                                // Event-driven wait (issues #98/#112): producers call
                                // notify_observe_event(); the short bounded timeout is a
                                // fallback for producers not yet wired to the bus.
                                epoch = observe_event_wait(
                                    epoch,
                                    remaining.min(OBSERVE_EVENT_FALLBACK_WAIT),
                                );
                            }
                        }
                        // Grab is recorded before the observe work; the remaining four
                        // stages are completed from the returned snapshot below.
                        let capture_qpc = CaptureQpcSampler::start();
                        match self.sense.observe(&params) {
                            Ok(mut result) => {
                                result.foreground_window = query_foreground_window_info();
                                result.pointer = query_pointer_sample()
                                    .and_then(|sample| self.throttle_pointer_sample(sample));
                                result.asr_word_events = self.ai.drain_asr_events();
                                result.input_nacks = prefetched_input_nacks;
                                result.input_nacks.extend(self.input_preemption.drain());
                                result.ui_events = prefetched_ui_events;
                                result.ui_events.extend(crate::overlay::drain_ui_events());
                                result.ai_status = Some(self.ai.status());
                                let capture_qpc_ticks = capture_qpc.finish();
                                attach_observe_qpc_metadata(&mut result, capture_qpc_ticks);
                attach_observe_input_health(&mut result);
                attach_observe_pdf_backend(&mut result);
                attach_observe_tsf_host(&mut result);
                                // Window-close cleanup: the WindowInputMonitor's
                                // `window_closed` activity is the daemon's window
                                // teardown signal for capture-stream source cursors.
                                // Forget every kind belonging to that hwnd (the global
                                // publish sequence is retained) so the per-source QPC
                                // map cannot grow with dead windows. Pending metadata
                                // envelopes ride along additively; an empty queue leaves
                                // `streamEvents` absent on the wire.
                                {
                                    let mut state = self
                                        .capture_stream
                                        .lock()
                                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                                    clear_capture_stream_for_window_activity(
                                        &mut state,
                                        &result.external_window_activity,
                                    );
                                    // Announce changed OCR / UIA snapshots as
                                    // metadata-only KEYFRAMEs before draining, so the
                                    // frames ride this same observe response. Identical
                                    // idle snapshots add no events (a 25 Hz observe must
                                    // not fill the 256-event cap).
                                    let mut last_ocr = self
                                        .last_ocr_digest
                                        .lock()
                                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                                    let mut last_uia = self
                                        .last_uia_digest
                                        .lock()
                                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                                    let _ = accept_observed_capture_frames(
                                        &mut state,
                                        &result,
                                        &mut last_ocr,
                                        &mut last_uia,
                                        capture_qpc_ticks,
                                        params.roi,
                                    );
                                    drop(last_ocr);
                                    drop(last_uia);
                                    result.stream_events = take_capture_stream_events(
                                        &mut state,
                                        CAPTURE_STREAM_POLL_MAX_EVENTS,
                                    );
                                }
                                // ADR-6a: serialize ObserveResult once, straight
                                // to the raw `result` fragment, instead of building
                                // an intermediate serde_json::Value tree.
                                RpcResponse::ok_serialized(id, &result)
                            }
                            Err(err) => RpcResponse::err(id, -32010, err),
                        }
                    }
                    Err(err) => RpcResponse::err(
                        id,
                        -32602,
                        format!("invalid layer1.observe params: {err}"),
                    ),
                }
            }
            #[cfg(debug_assertions)]
            "layer1.debugClick" => {
                // Validation-only escape hatch: the LL hook deliberately ignores injected
                // input, so automated harnesses cannot exercise quiz hit-testing through
                // synthetic clicks. This debug-build-only RPC drives the same hit-test
                // entry point the hook uses. Release builds do not expose it.
                let x = request.params.get("x").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                let y = request.params.get("y").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                crate::overlay::quiz_handle_click(x, y);
                RpcResponse::ok(id, serde_json::json!({"ok": true}))
            }
            "layer1.debugSetForegroundOverride" => {
                #[cfg(all(windows, debug_assertions))]
                {
                    let hwnd = request.params.get("hwnd").and_then(|v| v.as_i64()).map(|v| v as isize);
                    crate::debug_override::set_foreground_override(hwnd);
                    // Visibility clipping depends on the foreground window — repaint
                    // immediately or a static host leaves the override invisible (issue #80).
                    crate::overlay::request_repaint();
                    RpcResponse::ok(id, serde_json::json!({"ok": true}))
                }
                #[cfg(not(all(windows, debug_assertions)))]
                {
                    RpcResponse::err(id, -32042, "debugSetForegroundOverride is unavailable in release builds")
                }
            }
            "layer1.debugSetCursorOverride" => {
                #[cfg(all(windows, debug_assertions))]
                {
                    let x = request.params.get("x").and_then(|v| v.as_i64()).map(|v| v as i32);
                    let y = request.params.get("y").and_then(|v| v.as_i64()).map(|v| v as i32);
                    crate::debug_override::set_cursor_override(x.zip(y));
                    RpcResponse::ok(id, serde_json::json!({"ok": true}))
                }
                #[cfg(not(all(windows, debug_assertions)))]
                {
                    RpcResponse::err(id, -32041, "debugSetCursorOverride is unavailable in release builds")
                }
            }
            "layer1.debugSimulateInput" => {
                // Zero-intrusion validation channel (user red line): drives the same
                // preemption path as the low-level hook WITHOUT moving the physical
                // cursor or stealing focus. Debug builds only.
                let kind = request
                    .params
                    .get("kind")
                    .and_then(|v| v.as_str())
                    .unwrap_or("mousemove");
                match crate::input_preemption::debug_simulate_physical_input(kind) {
                    Ok(()) => RpcResponse::ok(id, serde_json::json!({"ok": true})),
                    Err(err) => RpcResponse::err(id, -32040, err),
                }
            }
            "layer1.debugHostMessage" => {
                // Debug-build-only host-page loopback test channel (issues #100/#117):
                // raw JSON injection into the L1 host page is compiled out of release
                // builds entirely — it must not be reachable from production IPC.
                // ink_activate must flow through the daemon-side activation path:
                // zero-chrome ink requires window-region reservations (SetWindowRgn
                // clips everything outside patch geometry), which only ink_activate_at
                // registers. Raw-queueing it would test a path that can never work.
                #[cfg(all(windows, debug_assertions))]
                {
                    let msg = request.params.get("message").cloned().unwrap_or(Value::Null);
                    if msg.get("kind").and_then(|k| k.as_str()) == Some("ink_activate") {
                        let x = msg.get("x").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                        let y = msg.get("y").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                        crate::spatial_ink::ink_activate_at(x, y);
                    } else {
                        crate::webview2_layer::queue_json(msg.to_string());
                    }
                    RpcResponse::ok(id, serde_json::json!({"ok": true}))
                }
                #[cfg(not(all(windows, debug_assertions)))]
                {
                    RpcResponse::err(
                        id,
                        -32043,
                        "debugHostMessage is unavailable in release builds",
                    )
                }
            }
            "layer1.documentText" => {
                // PDF text-layer direct read (issue #89 P2): exact text without OCR.
                // `path` may be omitted when `uri` is a document URI the daemon can
                // resolve locally.
                let path = request
                    .params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
                    .or_else(|| {
                        request
                            .params
                            .get("uri")
                            .and_then(|v| v.as_str())
                            .and_then(crate::document_text::local_pdf_path)
                    });
                let pages: Vec<u32> = request
                    .params
                    .get("pages")
                    .and_then(|v| v.as_array())
                    .map(|arr| arr.iter().filter_map(|v| v.as_u64().map(|n| n as u32)).collect())
                    .unwrap_or_default();
                match path {
                    Some(path) => {
                        match crate::document_text::pdf_text_result_cached(&path, &pages) {
                            Ok(result) => RpcResponse::ok_serialized(id, &result),
                            Err(err) => RpcResponse::err(id, -32050, err),
                        }
                    }
                    None => RpcResponse::err(
                        id,
                        -32602,
                        "layer1.documentText requires a local PDF path or resolvable document uri",
                    ),
                }
            }
            DOCUMENT_VECTORS_METHOD => {
                // PR #392 follow-up: expose pdfium page objects as the structured
                // PdfVectorPageSource consumed by the runtime PDF vector adapter.
                match parse_document_vectors_params(&request.params) {
                    Ok(params) => match crate::document_vectors::pdf_vector_page_source(
                        &params.path,
                        params.page_index,
                        params.limits,
                    ) {
                        Ok(result) => RpcResponse::ok_serialized(id, &result),
                        Err(err) => RpcResponse::err(id, -32050, err),
                    },
                    Err(err) => RpcResponse::err(id, -32602, err),
                }
            }
            METHOD_PAINT => {
                match serde_json::from_value::<PaintOperation>(request.params.clone()) {
                    Ok(op) => {
                        match decode_paint_image_payload(&request.params, &self.shared_memory)
                            .and_then(|image| self.overlay.apply_with_image(op, image))
                        {
                            Ok(()) => {
                                forward_l1_component(&request.params);
                                #[cfg(windows)]
                                self.claim_interaction_owner(client_id);
                                RpcResponse::ok(id, serde_json::json!({"ok": true}))
                            }
                            Err(err) => RpcResponse::err(id, -32011, err),
                        }
                    }
                    Err(err) => {
                        RpcResponse::err(id, -32602, format!("invalid layer1.paint params: {err}"))
                    }
                }
            }
            METHOD_WINDOW_INFO => {
                match serde_json::from_value::<WindowInfoRequest>(request.params.clone()) {
                    Ok(params) => match query_window_info(params.hwnd, true) {
                        Ok(info) => {
                            RpcResponse::ok_serialized(id, &info)
                        }
                        Err(err) => RpcResponse::err(id, -32015, err),
                    },
                    Err(err) => RpcResponse::err(
                        id,
                        -32602,
                        format!("invalid layer1.windowInfo params: {err}"),
                    ),
                }
            }
            #[cfg(windows)]
            METHOD_ACT_PREPARE => {
                match serde_json::from_value::<ActionOp>(request.params.clone()) {
                    Ok(op) => {
                        // Arm the 30s WindowInputMonitor for an explicit act target (issue #114 Phase 2).
                        if let Some(hwnd) = op.payload.get("targetHwnd").and_then(Value::as_i64) {
                            if hwnd > 0 {
                                self.sense.note_target_hwnd(hwnd as isize);
                            }
                        }
                        match self.actions.prepare(&op) {
                        Ok(token) => {
                            if let Ok(mut sequences) = self.prepared_input_sequences.lock() {
                                sequences.insert(
                                    token.clone(),
                                    PreparedInputState {
                                        baseline_sequence: self.input_preemption.sequence(),
                                        client_id,
                                    },
                                );
                            }
                            self.claim_interaction_owner(client_id);
                            RpcResponse::ok_serialized(id, &ActPrepareResult { token })
                        }
                        Err(err) => RpcResponse::err(id, -32012, err),
                        }
                    }
                    Err(err) => RpcResponse::err(
                        id,
                        -32602,
                        format!("invalid layer1.act.prepare params: {err}"),
                    ),
                }
            }
            #[cfg(windows)]
            METHOD_ACT_PREVIEW | METHOD_ACT_COMMIT | METHOD_ACT_ROLLBACK => {
                let token = request
                    .params
                    .get("token")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                if token.is_empty() {
                    return RpcResponse::err(id, -32602, "missing token");
                }
                let baseline = self
                    .prepared_input_sequences
                    .lock()
                    .ok()
                    .and_then(|sequences| sequences.get(&token).map(|state| state.baseline_sequence));
                let preempted = request.method.as_str() == METHOD_ACT_COMMIT
                    && baseline.is_some_and(|baseline| baseline != self.input_preemption.sequence());
                if preempted {
                    // Preempted actions are dead: drop the native prepared state and the
                    // bookkeeping entry so a later rollback/retry cannot leak either
                    // (issues #105/#112).
                    if let Ok(mut sequences) = self.prepared_input_sequences.lock() {
                        sequences.remove(&token);
                    }
                    self.actions.discard(&token);
                    return RpcResponse {
                        jsonrpc: "2.0".into(),
                        id,
                        result: None,
                        raw_result: None,
                        error: Some(crate::protocol::RpcError {
                            code: -32014,
                            message: "input.nack".into(),
                            data: Some(serde_json::json!({
                                "code": "USER_ACTIVE",
                                "kind": "physical_input",
                                "reason": "physical input preempted prepared action before commit"
                            })),
                        }),
                    };
                }
                let result = match request.method.as_str() {
                    METHOD_ACT_PREVIEW => self.actions.preview(&token),
                    METHOD_ACT_COMMIT => self.actions.commit(&token),
                    _ => self.actions.rollback(&token),
                };
                match result {
                    Ok(()) => {
                        if request.method.as_str() != METHOD_ACT_PREVIEW {
                            if let Ok(mut sequences) = self.prepared_input_sequences.lock() {
                                sequences.remove(&token);
                            }
                        }
                        RpcResponse::ok(id, serde_json::json!({"ok": true}))
                    }
                    Err(err) if err.contains(crate::act::WINDOW_CHANGED_CODE) => {
                        if request.method.as_str() != METHOD_ACT_PREVIEW {
                            if let Ok(mut sequences) = self.prepared_input_sequences.lock() {
                                sequences.remove(&token);
                            }
                        }
                        RpcResponse {
                            jsonrpc: "2.0".into(),
                            id,
                            result: None,
                            raw_result: None,
                            error: Some(crate::protocol::RpcError {
                                code: -32016,
                                message: "WINDOW_CHANGED".into(),
                                data: Some(serde_json::json!({
                                    "code": "WINDOW_CHANGED",
                                    "reason": err,
                                })),
                            }),
                        }
                    }
                    Err(err) if err.contains("input.nack") => RpcResponse {
                        jsonrpc: "2.0".into(),
                        id,
                        result: None,
                        raw_result: None,
                        error: Some(crate::protocol::RpcError {
                            code: -32014,
                            message: "input.nack".into(),
                            data: Some(serde_json::json!({
                                "kind": "target_invalid",
                                "reason": err,
                            })),
                        }),
                    },
                    Err(err) => {
                        // commit/rollback consume or discard the token; keep the
                        // bookkeeping map free of stale entries. Preview keeps it.
                        if request.method.as_str() != METHOD_ACT_PREVIEW {
                            if let Ok(mut sequences) = self.prepared_input_sequences.lock() {
                                sequences.remove(&token);
                            }
                        }
                        RpcResponse::err(id, -32013, err)
                    }
                }
            }
            METHOD_AI_STATUS => RpcResponse::ok_serialized(id, &self.ai.status()),
            METHOD_AI_DETECT_ELEMENTS => {
                let params = if request.params.is_null() || request.params == serde_json::json!({})
                {
                    Ok(AiDetectElementsRequest::default())
                } else {
                    serde_json::from_value::<AiDetectElementsRequest>(request.params.clone())
                };
                match params {
                    Ok(params) => match self.latest_screen_frame() {
                        Ok(Some(frame)) => match self.ai.detect_elements_roi_bgra(
                            frame.width,
                            frame.height,
                            frame.bgra.as_slice(),
                            params.roi,
                        ) {
                            Ok(elements) => RpcResponse::ok_serialized(
                                id,
                                &AiDetectElementsResult { elements },
                            ),
                            Err(err) => RpcResponse::err(id, -32021, err),
                        },
                        Ok(None) => {
                            RpcResponse::err(id, -32022, "no WGC screen frame is available yet")
                        }
                        Err(err) => RpcResponse::err(id, -32023, err),
                    },
                    Err(err) => RpcResponse::err(
                        id,
                        -32602,
                        format!("invalid layer1.ai.detectElements params: {err}"),
                    ),
                }
            }
            "layer1.ai.prewarm" => {
                // Gaze-prewarm (issue #89 P2): encoder pass runs at fixation time so
                // the actual segment request hits cache. Fire-and-forget semantics —
                // prewarm never errors the caller; a failure just means the later
                // segment pays full cost.
                let roi = request
                    .params
                    .get("roi")
                    .cloned()
                    .and_then(|v| serde_json::from_value::<crate::protocol::Rect>(v).ok());
                match self.latest_screen_frame() {
                    Ok(Some(frame)) => {
                        // Single-slot latest-wins worker (issue #112): no per-request
                        // thread storm and no unbounded queue of full-frame clones.
                        let queued = queue_prewarm_job(PrewarmJob {
                            ai: std::sync::Arc::clone(&self.ai),
                            frame,
                            roi,
                        });
                        RpcResponse::ok(
                            id,
                            serde_json::json!({"ok": true, "queued": queued}),
                        )
                    }
                    _ => RpcResponse::ok(id, serde_json::json!({"ok": true, "queued": false})),
                }
            }
            METHOD_AI_SEGMENT => {
                match serde_json::from_value::<SegmentRequestWire>(request.params.clone()) {
                    Ok(params) => match params.mode() {
                        Ok(SegmentResponseMode::ContoursOnly) => {
                            match self.latest_screen_frame() {
                                Ok(Some(frame)) => match self.ai.segment_point_low_res_roi_bgra(
                                    frame.width,
                                    frame.height,
                                    frame.bgra.as_slice(),
                                    params.segment.x,
                                    params.segment.y,
                                    params.segment.threshold,
                                    params.segment.roi,
                                ) {
                                    Ok(mask) => RpcResponse::ok_serialized(
                                        id,
                                        &contours_only_segment_result(&mask),
                                    ),
                                    Err(err) => RpcResponse::err(id, -32024, err),
                                },
                                Ok(None) => RpcResponse::err(
                                    id,
                                    -32022,
                                    "no WGC screen frame is available yet",
                                ),
                                Err(err) => RpcResponse::err(id, -32023, err),
                            }
                        }
                        Ok(SegmentResponseMode::FullMask) => match self.latest_screen_frame() {
                            Ok(Some(frame)) => match self.ai.segment_point_roi_bgra(
                                frame.width,
                                frame.height,
                                frame.bgra.as_slice(),
                                params.segment.x,
                                params.segment.y,
                                params.segment.threshold,
                                params.segment.roi,
                            ) {
                                Ok(mask) => {
                                    let contours = crate::marching_squares::extract_contours(&mask);
                                    RpcResponse::ok_serialized(
                                        id,
                                        &AiSegmentResultWire {
                                            tight_bbox: rle_mask_tight_bbox(&mask),
                                            legacy: AiSegmentResult { mask, contours },
                                        },
                                    )
                                }
                                Err(err) => RpcResponse::err(id, -32024, err),
                            },
                            Ok(None) => RpcResponse::err(
                                id,
                                -32022,
                                "no WGC screen frame is available yet",
                            ),
                            Err(err) => RpcResponse::err(id, -32023, err),
                        },
                        Err(err) => RpcResponse::err(
                            id,
                            -32602,
                            format!("invalid layer1.ai.segment params: {err}"),
                        ),
                    },
                    Err(err) => RpcResponse::err(
                        id,
                        -32602,
                        format!("invalid layer1.ai.segment params: {err}"),
                    ),
                }
            }
            METHOD_CAPTURE_ROI => {
                match serde_json::from_value::<CaptureRoiRequest>(request.params.clone()) {
                    Ok(params) => {
                        let source_hwnd = params.source_hwnd.unwrap_or(0);
                        // Clip to the virtual desktop first (issue #112): an ROI that
                        // touches or passes the desktop edge used to yield a smaller WGC
                        // frame, which was misread as a cross-monitor ROI and forced a
                        // BitBlt fallback even on single-screen setups.
                        let Some(roi) = clip_roi_to_virtual_desktop(params.roi) else {
                            return RpcResponse::err(
                                id,
                                -32602,
                                "layer1.capture.roi lies outside the virtual desktop",
                            );
                        };
                        // `renderer: "gdi"` forces the BitBlt path even where WGC covers the
                        // region: BitBlt reads the DWM-composited output (what the user actually
                        // sees, including WebView2 composition content that WGC cannot capture),
                        // which makes it the automated visual-verification channel for L1 cards.
                        let bitblt_response = |id: u64| -> RpcResponse {
                            // grab stage: sampled immediately before the BitBlt call.
                            let mut qpc = CaptureQpcSampler::start();
                            let captured = crate::bitblt_capture::bitblt_roi(
                                roi.x,
                                roi.y,
                                roi.width as u32,
                                roi.height as u32,
                            );
                            // copy stage: the backend has returned the ROI pixel buffer.
                            let _ = qpc.advance();
                            match captured {
                                Ok(frame) => self.publish_roi_response(
                                    id,
                                    frame.width,
                                    frame.height,
                                    roi.x,
                                    roi.y,
                                    0,
                                    &frame.bgra,
                                    qpc,
                                    source_hwnd,
                                ),
                                Err(err) => RpcResponse::err(id, -32023, err),
                            }
                        };
                        if params.renderer.as_deref() == Some("gdi") {
                            return bitblt_response(id);
                        }
                        // grab stage: sampled immediately before the WGC ROI lookup.
                        let mut qpc = CaptureQpcSampler::start();
                        match self.sense.latest_roi_frame(roi) {
                            // Multi-monitor gap (issue #75): the WGC session covers one
                            // monitor — ROIs outside it are a blind spot. BitBlt reads the
                            // composed virtual screen in the same physical-px space.
                            Ok(None) | Err(_) => bitblt_response(id),
                            // Cross-monitor ROI spanning (issue #75): virtual_to_frame clips
                            // silently — a size mismatch means part of the request lies
                            // outside the WGC monitor. BitBlt covers the whole virtual
                            // screen uniformly, so prefer it over a partial answer.
                            Ok(Some((frame, _, _)))
                                if frame.width != roi.width as u32
                                    || frame.height != roi.height as u32 =>
                            {
                                bitblt_response(id)
                            }
                            Ok(Some((frame, origin_x, origin_y))) => {
                                // copy stage: latest_roi_frame handed back the ROI pixels.
                                let _ = qpc.advance();
                                let frame_seq = self
                                    .sense
                                    .latest_capture_meta()
                                    .ok()
                                    .flatten()
                                    .map(|meta| meta.frame_seq)
                                    .unwrap_or(0);
                                self.publish_roi_response(
                                    id,
                                    frame.width,
                                    frame.height,
                                    origin_x,
                                    origin_y,
                                    frame_seq,
                                    &frame.bgra,
                                    qpc,
                                    source_hwnd,
                                )
                            }
                        }
                    }
                    Err(err) => RpcResponse::err(
                        id,
                        -32602,
                        format!("invalid layer1.capture.roi params: {err}"),
                    ),
                }
            }
            // #374 P-4 clean-backdrop synthesis over a captured ROI.
            "layer1.backdrop.synthesize" => {
                synthesize_backdrop_response(id, &request.params, &self.shared_memory)
            }
            // Read-only metadata poll for the ROI capture stream (#156). Drains at
            // most `maxEvents` pending Frame/Diff/Padding envelopes; no pixels move.
            "layer1.captureStream.poll" => {
                let limit = request
                    .params
                    .get("maxEvents")
                    .and_then(Value::as_u64)
                    .unwrap_or(64)
                    .clamp(1, CAPTURE_STREAM_POLL_MAX_EVENTS as u64)
                    as usize;
                let mut state = self
                    .capture_stream
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                poll_capture_stream_response(&mut state, limit, id)
            }
            "layer1.monitors" => {
                RpcResponse::ok_serialized(id, &crate::monitors::enumerate_monitors())
            }
            "layer1.inputSequence" => RpcResponse::ok(
                id,
                serde_json::json!({"sequence": self.input_preemption.sequence()}),
            ),
            "layer1.inputGap" => {
                // Issue #114 Phase 2: controlled Tier 3 foreground fallback gate.
                use crate::input_preemption::{
                    last_physical_input_ms, now_ms, InputGapOutcome, INPUT_GAP_DEFAULT_MAX_WAIT_MS,
                    INPUT_GAP_DEFAULT_QUIET_MS, INPUT_GAP_MAX_WAIT_MS,
                };
                let quiet_for_ms = request
                    .params
                    .get("quietForMs")
                    .and_then(Value::as_u64)
                    .unwrap_or(INPUT_GAP_DEFAULT_QUIET_MS);
                let requested_max_wait_ms = request
                    .params
                    .get("maxWaitMs")
                    .and_then(Value::as_u64)
                    .unwrap_or(INPUT_GAP_DEFAULT_MAX_WAIT_MS);
                let max_wait_ms = requested_max_wait_ms.min(INPUT_GAP_MAX_WAIT_MS);
                let started_ms = now_ms();
                let outcome = self
                    .input_preemption
                    .wait_for_input_gap(quiet_for_ms, max_wait_ms);
                let last_input_ms = last_physical_input_ms();
                let last_input_age_ms = if last_input_ms == 0 {
                    Value::Null
                } else {
                    serde_json::json!(now_ms().saturating_sub(last_input_ms))
                };
                RpcResponse::ok(
                    id,
                    serde_json::json!({
                        "status": outcome.wire(),
                        "ready": outcome == InputGapOutcome::Ready,
                        "quietForMs": quiet_for_ms,
                        "maxWaitMs": max_wait_ms,
                        "waitedMs": now_ms().saturating_sub(started_ms),
                        "sequence": self.input_preemption.sequence(),
                        "lastInputAgeMs": last_input_age_ms,
                    }),
                )
            }
            "layer1.childSession.enable" => {
                // Issue #90 Round61: no direct WTS bypass. Enabling is a lifecycle
                // opt-in operation; without an explicit childSession:true it is a
                // typed gate denial and the port is never called.
                let opt_in = child_session_launch_opt_in(&request.params);
                if !opt_in.child_session {
                    return child_session_gate_error_response(
                        id,
                        BackendGateError {
                            code: LaunchGateCode::OptInRequired,
                            message: "layer1.childSession.enable requires explicit params {childSession: true}; staying on main_session_uia".to_string(),
                        },
                    );
                }
                match self.with_child_session_runtime(|runtime| runtime.enable_with_opt_in(opt_in)) {
                    Ok(Ok(phase)) => match self.with_child_session_runtime(|runtime| runtime.status()) {
                        Ok(status) => RpcResponse::ok(id, serde_json::json!({
                            "ok": true,
                            "phase": phase,
                            "childSessionsEnabled": status.child_sessions_enabled,
                            "callSucceeded": true,
                            "notes": [],
                            "status": status,
                        })),
                        Err(err) => RpcResponse::err(id, -32000, err),
                    },
                    Ok(Err(error)) => child_session_gate_error_response(id, error),
                    Err(err) => RpcResponse::err(id, -32000, err),
                }
            }
            "layer1.childSession.probe" => {
                // Child Session environment self-check (issue #90 PoC DoD-1).
                RpcResponse::ok_serialized(
                    id,
                    &crate::child_session::probe_child_sessions(),
                )
            }
            METHOD_CHILD_SESSION_BACKEND_STATUS => {
                // Round47/61: when a lifecycle is owned it is authoritative. A read-only
                // status call before any child-session RPC must not lazily spawn a
                // supervisor/thread or turn a future stop into terminal Stopped.
                let guard = self
                    .child_session
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let status = match guard.as_ref() {
                    Some(runtime) => runtime.status(),
                    None => {
                        let probe = crate::child_session::probe_child_sessions();
                        crate::child_session_backend::ChildSessionBackendStatus::from_classification(
                            &probe.classification,
                        )
                    }
                };
                RpcResponse::ok_serialized(id, &status)
            }
            METHOD_CHILD_SESSION_REQUEST_LAUNCH => {
                // Internal opt-in launch. The lifecycle runs all gates before the
                // non-blocking host port and the off-thread supervisor wait for attach.
                let opt_in = child_session_launch_opt_in(&request.params);
                if !opt_in.child_session {
                    return child_session_gate_error_response(
                        id,
                        BackendGateError {
                            code: LaunchGateCode::OptInRequired,
                            message: "layer1.childSession.requestLaunch requires explicit params {childSession: true}; staying on main_session_uia".to_string(),
                        },
                    );
                }
                match self.with_child_session_runtime(|runtime| runtime.request_launch(opt_in)) {
                    Ok(Ok(())) => match self.with_child_session_runtime(|runtime| runtime.status()) {
                        Ok(status) => RpcResponse::ok(id, serde_json::json!({
                            "ok": true,
                            "phase": status.phase,
                            "status": status,
                        })),
                        Err(err) => RpcResponse::err(id, -32000, err),
                    },
                    Ok(Err(error)) => child_session_gate_error_response(id, error),
                    Err(err) => RpcResponse::err(id, -32000, err),
                }
            }
            METHOD_CHILD_SESSION_STOP => {
                // Explicit stop is always fail-closed and idempotent; it never
                // accepts attach evidence and never needs an opt-in payload. A stop
                // before lazy init does NOT create a runtime (that would poison the
                // first future launch by making the lifecycle terminal Stopped).
                let mut guard = self
                    .child_session
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Some(runtime) = guard.as_mut() {
                    let changed = runtime.shutdown("layer1.childSession.stop requested");
                    let status = runtime.status();
                    RpcResponse::ok(id, serde_json::json!({
                        "ok": true,
                        "changed": changed,
                        "status": status,
                    }))
                } else {
                    let probe = crate::child_session::probe_child_sessions();
                    let status = crate::child_session_backend::ChildSessionBackendStatus::from_classification(
                        &probe.classification,
                    );
                    RpcResponse::ok(id, serde_json::json!({
                        "ok": true,
                        "changed": false,
                        "status": status,
                    }))
                }
            }

            "layer1.capture.window" => {
                // Occlusion-immune per-window capture (issue #90 item 1): frames come
                // from the target window's own DWM surface — visible even when fully
                // covered on the main desktop. Zero focus theft, zero cursor theft.
                let hwnd = request
                    .params
                    .get("hwnd")
                    .and_then(|v| v.as_i64())
                    .map(|v| v as isize);
                match hwnd {
                    Some(hwnd) => {
                        #[cfg(windows)]
                        {
                            match crate::window_capture::latest_window_frame(hwnd) {
                                Ok(Some(frame)) => {
                                    match publish_shared_frame(
                                        &self.shared_memory,
                                        "window-capture",
                                        "bgra8",
                                        frame.width,
                                        frame.height,
                                        0,
                                        0,
                                        frame.frame_seq,
                                        frame.bgra.as_slice(),
                                        hwnd as usize as u64,
                                        SHM_KIND_WINDOW_CAPTURE,
                                    ) {
                                        Ok(shared) => RpcResponse::ok(
                                            id,
                                            serde_json::json!({
                                                "shared": shared,
                                                "capturedAtMs": frame.captured_at_ms,
                                            }),
                                        ),
                                        Err(err) => RpcResponse::err(id, -32031, err),
                                    }
                                }
                                Ok(None) => RpcResponse::err(
                                    id,
                                    -32032,
                                    "window capture started but no frame has arrived yet — retry shortly",
                                ),
                                Err(err) => RpcResponse::err(id, -32033, err),
                            }
                        }
                        #[cfg(not(windows))]
                        {
                            RpcResponse::err(id, -32033, "window capture requires Windows")
                        }
                    }
                    None => RpcResponse::err(id, -32602, "layer1.capture.window requires hwnd"),
                }
            }
            METHOD_AI_SEGMENT_SHARED => {
                match serde_json::from_value::<SegmentRequestWire>(request.params.clone()) {
                    Ok(params) => match params.mode() {
                        Ok(SegmentResponseMode::ContoursOnly) => {
                            match self.latest_screen_frame() {
                                Ok(Some(frame)) => match self.ai.segment_point_low_res_roi_bgra(
                                    frame.width,
                                    frame.height,
                                    frame.bgra.as_slice(),
                                    params.segment.x,
                                    params.segment.y,
                                    params.segment.threshold,
                                    params.segment.roi,
                                ) {
                                    Ok(mask) => RpcResponse::ok_serialized(
                                        id,
                                        &contours_only_segment_result(&mask),
                                    ),
                                    Err(err) => RpcResponse::err(id, -32024, err),
                                },
                                Ok(None) => RpcResponse::err(
                                    id,
                                    -32022,
                                    "no WGC screen frame is available yet",
                                ),
                                Err(err) => RpcResponse::err(id, -32023, err),
                            }
                        }
                        Ok(SegmentResponseMode::FullMask) => match self.latest_screen_frame() {
                            Ok(Some(frame)) => match self.ai.segment_point_roi_bgra(
                                frame.width,
                                frame.height,
                                frame.bgra.as_slice(),
                                params.segment.x,
                                params.segment.y,
                                params.segment.threshold,
                                params.segment.roi,
                            ) {
                                Ok(mask) => publish_sam_mask_response(
                                    id,
                                    &self.shared_memory,
                                    &mask,
                                    params.source_hwnd.unwrap_or(0),
                                ),
                                Err(err) => RpcResponse::err(id, -32024, err),
                            },
                            Ok(None) => RpcResponse::err(
                                id,
                                -32022,
                                "no WGC screen frame is available yet",
                            ),
                            Err(err) => RpcResponse::err(id, -32023, err),
                        },
                        Err(err) => RpcResponse::err(
                            id,
                            -32602,
                            format!("invalid layer1.ai.segmentShared params: {err}"),
                        ),
                    },
                    Err(err) => RpcResponse::err(
                        id,
                        -32602,
                        format!("invalid layer1.ai.segmentShared params: {err}"),
                    ),
                }
            }
            METHOD_SHUTDOWN => {
                // Issue #90 Round61: unconditional fail-closed teardown of an owned
                // child-session lifecycle, independent of whether shutdown was requested.
                self.shutdown_child_session("layer1 shutdown RPC");
                let _ = shutdown.send(true);
                RpcResponse::ok(id, serde_json::json!({"ok": true}))
            }
            method => method_not_found_response(id, method),
        }
    }

    fn latest_screen_frame(&self) -> Result<Option<crate::sense::FramePixels>, String> {
        self.sense.latest_frame()
    }

    /// Async RPC entry point used by the pipe loop for handlers that can await
    /// without holding an IPC worker: `layer1.documentText` and
    /// `layer1.documentVectors` offload PDF parsing/extraction to Tokio's blocking
    /// pool (issues #94/#104/#119, Refs #374) so a large PDF never stalls the
    /// control loop. Every other method falls back to the synchronous dispatcher.
    pub async fn handle_rpc_async_for_client(
        &self,
        request: &RpcRequest,
        shutdown: &tokio::sync::watch::Sender<bool>,
        client_id: u64,
    ) -> RpcResponse {
        if let Some(rejection) = request_envelope_rejection(request) {
            return rejection;
        }
        if request.method == "layer1.documentText" {
            return handle_document_text_async(request).await;
        }
        if request.method == DOCUMENT_VECTORS_METHOD {
            return handle_document_vectors_async(request).await;
        }
        self.handle_rpc_for_client(request, shutdown, client_id)
    }

    /// Publishes a captured ROI frame to shared memory, advances the metadata-only
    /// capture stream (#156), and wraps both in the RPC response shape shared by the
    /// WGC and BitBlt capture paths.
    ///
    /// `qpc` has already recorded `grab` and `copy`; the remaining `encode` (after
    /// the shared-memory publication), `diff` and `publish` stages are sampled here.
    /// A positive `source_hwnd` is recorded in the shared-memory tail and the
    /// capture-stream source handle; `0` means the source is unknown.
    #[allow(clippy::too_many_arguments)]
    fn publish_roi_response(
        &self,
        id: u64,
        width: u32,
        height: u32,
        origin_x: i32,
        origin_y: i32,
        frame_seq: u64,
        bgra: &[u8],
        qpc: CaptureQpcSampler,
        source_hwnd: u64,
    ) -> RpcResponse {
        publish_roi_response_with(
            &self.shared_memory,
            &self.capture_stream,
            id,
            width,
            height,
            origin_x,
            origin_y,
            frame_seq,
            bgra,
            qpc,
            source_hwnd,
        )
    }

    /// Records `client_id` as an active owner of L1/act interaction state.
    /// Connectionless callers (client id 0) never take ownership.
    #[cfg(windows)]
    fn claim_interaction_owner(&self, client_id: u64) {
        self.interaction_owners.claim(client_id);
    }

    /// Reclaims everything owned by a disconnected pipe connection (issue #97/#98,
    /// Refs #373): only that connection's prepared tokens are discarded from the
    /// executor, and global drag/ink/hit-region capture state is reset only when
    /// this connection was the LAST active interaction owner. Read-only/background
    /// connections (even when no owner is registered) and sibling control clients
    /// never trigger a spurious reset. Returns the number of prepared tokens reclaimed.
    #[cfg(windows)]
    fn release_client_session(&self, client_id: u64) -> usize {
        let mut released_tokens = Vec::new();
        if let Ok(mut sequences) = self.prepared_input_sequences.lock() {
            sequences.retain(|token, state| {
                if state.client_id == client_id {
                    released_tokens.push(token.clone());
                    false
                } else {
                    true
                }
            });
        }
        for token in &released_tokens {
            self.actions.discard(token);
        }
        if self.interaction_owners.release_and_should_reset(client_id) {
            crate::input_preemption::reset_interaction_capture_state();
            if crate::spatial_ink::ink_active() {
                crate::spatial_ink::ink_deactivate();
            }
        }
        released_tokens.len()
    }

    /// Best-effort shared teardown (issue #89 P0): when background threads still
    /// hold daemon references, Arc::try_unwrap fails — this signals every
    /// subsystem through &self so shutdown is never skipped entirely.
    pub fn shutdown_shared(&self) {
        self.shutdown_child_session("layer1 daemon shutdown");
        self.input_preemption.shutdown();
        self.ai.shutdown();
        self.sense.shutdown();
        self.overlay.signal_shutdown();
        #[cfg(windows)]
        crate::window_capture::shutdown_window_capture();
    }

    pub fn shutdown(self) {
        self.shutdown_child_session("layer1 daemon exit shutdown");
        self.input_preemption.shutdown();
        self.ai.shutdown();
        self.sense.shutdown();
        #[cfg(windows)]
        crate::window_capture::shutdown_window_capture();
        if let Err(err) = self.overlay.shutdown() {
            tracing::warn!(error = %err, "overlay shutdown failed");
        }
    }
}

/// Drains at most `limit` pending capture-stream events, oldest first, from the
/// shared metadata queue. Both `layer1.observe` (`streamEvents`) and
/// `layer1.captureStream.poll` consume this same queue; only Frame/Diff/Padding
/// envelopes move and pixel bytes never do.
fn take_capture_stream_events(
    state: &mut CaptureStreamState,
    limit: usize,
) -> Vec<CaptureStreamEvent> {
    let limit = limit.max(1);
    let mut events = Vec::with_capacity(limit.min(state.pending_len()));
    while events.len() < limit {
        match state.pop() {
            Some(event) => events.push(event),
            None => break,
        }
    }
    events
}

/// Applies the WindowInputMonitor `window_closed` activity carried by one
/// observe result to the capture-stream per-source QPC cursor map. Only the
/// closed hwnd's cursors (every capture kind) are removed; the global publish
/// sequence is retained by `clear_source_hwnd`. Returns the number removed.
fn clear_capture_stream_for_window_activity(
    state: &mut CaptureStreamState,
    activities: &[crate::protocol::ExternalWindowActivity],
) -> usize {
    activities
        .iter()
        .filter(|activity| activity.reason == crate::window_monitor::REASON_WINDOW_CLOSED)
        .map(|activity| state.clear_source_hwnd(activity.hwnd))
        .sum()
}

/// Lightweight content digest for one observe's OCR word list (text + rect of
/// every word, in order). `None` means the snapshot is empty: nothing to
/// announce as a Text capture-stream frame.
fn ocr_words_digest(words: &[OcrWord]) -> Option<u64> {
    use std::hash::{Hash, Hasher};
    if words.is_empty() {
        return None;
    }
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    "ocr-words".hash(&mut hasher);
    words.len().hash(&mut hasher);
    for word in words {
        word.text.hash(&mut hasher);
        word.rect.x.hash(&mut hasher);
        word.rect.y.hash(&mut hasher);
        word.rect.width.hash(&mut hasher);
        word.rect.height.hash(&mut hasher);
    }
    Some(hasher.finish())
}

/// Hash a `serde_json::Value` structurally so diff payloads can be digested
/// without allocating a serialized string.
fn hash_json_value<H: std::hash::Hasher>(value: &Value, hasher: &mut H) {
    use std::hash::Hash;
    match value {
        Value::Null => 0u8.hash(hasher),
        Value::Bool(flag) => {
            1u8.hash(hasher);
            flag.hash(hasher);
        }
        Value::Number(number) => {
            2u8.hash(hasher);
            number.to_string().hash(hasher);
        }
        Value::String(text) => {
            3u8.hash(hasher);
            text.hash(hasher);
        }
        Value::Array(items) => {
            4u8.hash(hasher);
            items.len().hash(hasher);
            for item in items {
                hash_json_value(item, hasher);
            }
        }
        Value::Object(map) => {
            5u8.hash(hasher);
            map.len().hash(hasher);
            for (key, nested) in map {
                key.hash(hasher);
                hash_json_value(nested, hasher);
            }
        }
    }
}

/// Hash the material fields of one UIA node (recursively) without serialising
/// the tree to JSON.
fn hash_uia_node<H: std::hash::Hasher>(node: &UiaNode, hasher: &mut H) {
    use std::hash::Hash;
    node.name.hash(hasher);
    node.automation_id.hash(hasher);
    node.class_name.hash(hasher);
    node.control_type.hash(hasher);
    node.process_id.hash(hasher);
    node.native_window_handle.hash(hasher);
    node.runtime_id.hash(hasher);
    node.rect.x.hash(hasher);
    node.rect.y.hash(hasher);
    node.rect.width.hash(hasher);
    node.rect.height.hash(hasher);
    node.enabled.hash(hasher);
    node.offscreen.hash(hasher);
    node.hard_protected.hash(hasher);
    node.children.len().hash(hasher);
    for child in &node.children {
        hash_uia_node(child, hasher);
    }
}

/// Lightweight geometry digest for one observe result. `None` means the
/// snapshot is empty, or a showDiff delta carries no node change.
///
/// `uiaDiff` is the preferred change signal: its node changes describe what
/// moved, and an empty delta is silence. A `diffFallback` read returns the full
/// tree in `uia`, whose material fields are hashed directly.
fn uia_geometry_digest(result: &ObserveResult) -> Option<u64> {
    use std::hash::{Hash, Hasher};
    if let Some(diff) = result.uia_diff.as_ref() {
        if diff.changes.is_empty() {
            return None;
        }
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        "uia-diff".hash(&mut hasher);
        diff.changes.len().hash(&mut hasher);
        for change in &diff.changes {
            change.path.hash(&mut hasher);
            match change.kind {
                UiaChangeKind::Added => 0u8.hash(&mut hasher),
                UiaChangeKind::Removed => 1u8.hash(&mut hasher),
                UiaChangeKind::Changed => 2u8.hash(&mut hasher),
            }
            change.fields.len().hash(&mut hasher);
            for field in &change.fields {
                field.field.hash(&mut hasher);
                hash_json_value(&field.before, &mut hasher);
                hash_json_value(&field.after, &mut hasher);
            }
            match &change.node {
                Some(node) => {
                    1u8.hash(&mut hasher);
                    hash_json_value(node, &mut hasher);
                }
                None => 0u8.hash(&mut hasher),
            }
        }
        return Some(hasher.finish());
    }
    if result.uia.is_empty() {
        return None;
    }
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    "uia-tree".hash(&mut hasher);
    result.uia.len().hash(&mut hasher);
    for node in &result.uia {
        hash_uia_node(node, &mut hasher);
    }
    Some(hasher.finish())
}

/// Announce one successful observe's OCR and UIA snapshots as metadata-only
/// Text / Geometry capture-stream frames.
///
/// Gating: a frame is queued only when the snapshot is non-empty and its digest
/// differs from the last announced one, so a 25 Hz idle observe with identical
/// OCR / UIA content adds zero events and cannot fill the 256-event cap. The
/// frames are queued before the caller drains `stream_events`, so they ride this
/// same observe response. Returns `(text_frame, geometry_frame)` accepted.
fn accept_observed_capture_frames(
    state: &mut CaptureStreamState,
    result: &ObserveResult,
    last_ocr_digest: &mut Option<u64>,
    last_uia_digest: &mut Option<u64>,
    qpc_ticks: [u64; CAPTURE_STAGE_COUNT],
    roi: Option<crate::protocol::Rect>,
) -> (bool, bool) {
    // Zero-size ROIs are not valid frame regions; omit them rather than failing
    // the whole metadata accept with EmptyRoi.
    let roi = roi.filter(|rect| rect.width > 0 && rect.height > 0);
    let mut emitted_text = false;
    if let Some(digest) = ocr_words_digest(&result.ocr_words) {
        if *last_ocr_digest != Some(digest) {
            match accept_text_capture(state, 0, qpc_ticks, roi) {
                Ok(_) => {
                    *last_ocr_digest = Some(digest);
                    emitted_text = true;
                }
                Err(err) => tracing::warn!(
                    error = %err,
                    "layer1.observe OCR capture metadata was rejected by the capture stream"
                ),
            }
        }
    }
    let mut emitted_geometry = false;
    if let Some(digest) = uia_geometry_digest(result) {
        if *last_uia_digest != Some(digest) {
            match accept_geometry_capture(state, 0, qpc_ticks, roi) {
                Ok(_) => {
                    *last_uia_digest = Some(digest);
                    emitted_geometry = true;
                }
                Err(err) => tracing::warn!(
                    error = %err,
                    "layer1.observe UIA capture metadata was rejected by the capture stream"
                ),
            }
        }
    }
    (emitted_text, emitted_geometry)
}

/// `layer1.captureStream.poll` wire shape, camelCase-aligned with the runtime
/// `NativeCaptureStreamPoll` contract. `lastFrame` is omitted (never `null`)
/// before the first frame so the optional TS field matches exactly.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CaptureStreamPollValue<'a> {
    events: Vec<CaptureStreamEvent>,
    pending: usize,
    pending_limit: usize,
    dropped_events: u64,
    coalesced_events: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_frame: Option<&'a CaptureStreamFrame>,
}

/// `layer1.capture.roi` wire shape: the legacy `shared` descriptor plus additive
/// capture-stream metadata when `accept_roi_capture` accepted the frame. Serialized
/// once from typed fields instead of rebuilding a `Value` map for the result.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CaptureRoiResponseWire<'a> {
    #[serde(flatten)]
    legacy: CaptureRoiResult,
    #[serde(skip_serializing_if = "Option::is_none")]
    capture_stream: Option<&'a CaptureStreamFrame>,
}

/// Drains at most `limit` pending metadata envelopes and wraps them in the
/// `layer1.captureStream.poll` response. Only Frame/Diff/Padding envelopes
/// are moved; pixel bytes stay in the shared mapping referenced (without a copy)
/// by each frame's `payload_ref`.
fn poll_capture_stream_response(
    state: &mut CaptureStreamState,
    limit: usize,
    id: u64,
) -> RpcResponse {
    let events = take_capture_stream_events(state, limit);
    RpcResponse::ok_serialized(
        id,
        &CaptureStreamPollValue {
            events,
            pending: state.pending_len(),
            pending_limit: state.pending_limit(),
            dropped_events: state.dropped_events(),
            coalesced_events: state.coalesced_events(),
            last_frame: state.last_frame(),
        },
    )
}

/// Test seam that decodes the poll response's `result` payload for field-level assertions.
#[cfg(test)]
fn poll_capture_stream_value(state: &mut CaptureStreamState, limit: usize) -> Value {
    let response = poll_capture_stream_response(state, limit, 0);
    let envelope: Value =
        serde_json::from_str(&encode_response(&response).expect("poll response encodes"))
            .expect("poll response is JSON");
    envelope.get("result").cloned().unwrap_or(Value::Null)
}

pub fn encode_response(response: &RpcResponse) -> Result<String, serde_json::Error> {
    serde_json::to_string(response)
}

pub fn parse_request(line: &str) -> Result<RpcRequest, serde_json::Error> {
    serde_json::from_str(line)
}

/// Round101: envelope validation that happens BEFORE any method dispatch or
/// side effect. Syntactic JSON is not enough: this control pipe correlates every
/// reply by numeric id and only speaks JSON-RPC 2.0. A missing id (a JSON-RPC
/// notification) or any other `jsonrpc` version must never reach a handler or
/// one of the dispatcher's special routes (trackProcess/act.commit/documentText).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RequestEnvelopeViolation {
    UnsupportedJsonRpcVersion,
    MissingId,
}

impl RequestEnvelopeViolation {
    const fn message(self) -> &'static str {
        match self {
            Self::UnsupportedJsonRpcVersion => {
                "invalid request: jsonrpc must be exactly \"2.0\""
            }
            Self::MissingId => {
                "invalid request: an explicit numeric id is required (notifications are not accepted on the control pipe)"
            }
        }
    }
}

fn request_envelope_violation(request: &RpcRequest) -> Option<RequestEnvelopeViolation> {
    if request.jsonrpc != "2.0" {
        Some(RequestEnvelopeViolation::UnsupportedJsonRpcVersion)
    } else if request.id.is_none() {
        Some(RequestEnvelopeViolation::MissingId)
    } else {
        None
    }
}

/// Structured JSON-RPC `Invalid Request` (-32600) rejection for an envelope that
/// failed validation. Valid requests return None without allocating. Error
/// responses use only fixed text and, when it was explicitly supplied, the
/// request's own id; no untrusted payload is reflected.
fn request_envelope_rejection(request: &RpcRequest) -> Option<RpcResponse> {
    let violation = request_envelope_violation(request)?;
    Some(RpcResponse::err(
        request.id.unwrap_or(0),
        -32600,
        violation.message(),
    ))
}

/// Round101: one structured error shape for unknown methods. Kept separate from
/// the big dispatch match so pure tests can prove the code/id without a daemon.
fn method_not_found_response(id: u64, method: &str) -> RpcResponse {
    RpcResponse::err(id, -32601, format!("method not found: {method}"))
}

/// Shared async implementation of `layer1.documentText`: resolves the local PDF path
/// from `path` or a document `uri`, then runs cached extraction on the blocking pool.
async fn handle_document_text_async(request: &RpcRequest) -> RpcResponse {
    let id = request.id.unwrap_or(0);
    let path = request
        .params
        .get("path")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .or_else(|| {
            request
                .params
                .get("uri")
                .and_then(|v| v.as_str())
                .and_then(crate::document_text::local_pdf_path)
        });
    let pages: Vec<u32> = request
        .params
        .get("pages")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_u64().map(|n| n as u32))
                .collect()
        })
        .unwrap_or_default();
    match path {
        Some(path) => match crate::document_text::pdf_text_result_cached_async(path, pages).await {
            Ok(result) => RpcResponse::ok_serialized(id, &result),
            Err(err) => RpcResponse::err(id, -32050, err),
        },
        None => RpcResponse::err(
            id,
            -32602,
            "layer1.documentText requires a local PDF path or resolvable document uri",
        ),
    }
}

#[derive(Debug)]
struct DocumentVectorsParams {
    path: String,
    page_index: u32,
    limits: crate::document_vectors::PdfVectorExtractionLimits,
}

fn parse_document_vectors_params(params: &Value) -> Result<DocumentVectorsParams, String> {
    let path = params
        .get("path")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            params
                .get("uri")
                .and_then(Value::as_str)
                .and_then(crate::document_text::local_pdf_path)
        })
        .ok_or_else(|| {
            "layer1.documentVectors requires a local PDF path or resolvable document uri".to_string()
        })?;
    let page_index = params
        .get("pageIndex")
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
        .ok_or_else(|| {
            "layer1.documentVectors requires a non-negative integer pageIndex".to_string()
        })?;
    let limits = crate::document_vectors::PdfVectorExtractionLimits {
        max_objects: parse_document_vector_budget(
            params,
            "maxObjects",
            crate::document_vectors::PDF_VECTOR_DEFAULT_MAX_OBJECTS,
        )?,
        max_segments: parse_document_vector_budget(
            params,
            "maxSegments",
            crate::document_vectors::PDF_VECTOR_DEFAULT_MAX_SEGMENTS,
        )?,
        max_text_chars: parse_document_vector_budget(
            params,
            "maxTextChars",
            crate::document_vectors::PDF_VECTOR_DEFAULT_MAX_TEXT_CHARS,
        )?,
    };
    Ok(DocumentVectorsParams { path, page_index, limits })
}

fn parse_document_vector_budget(params: &Value, field: &str, default: usize) -> Result<usize, String> {
    let Some(raw) = params.get(field) else {
        return Ok(default);
    };
    let value = raw.as_u64().ok_or_else(|| {
        format!("layer1.documentVectors {field} must be a non-negative integer")
    })?;
    if value > default as u64 {
        return Err(format!(
            "layer1.documentVectors {field} must not exceed the default budget ({default})"
        ));
    }
    Ok(value as usize)
}

/// Shared async implementation of `layer1.documentVectors`.  PDFium loads the
/// document, hashes its raw bytes and enumerates page objects on the blocking
/// pool; normalization and rendering remain in the runtime adapter.
async fn handle_document_vectors_async(request: &RpcRequest) -> RpcResponse {
    let id = request.id.unwrap_or(0);
    let params = match parse_document_vectors_params(&request.params) {
        Ok(params) => params,
        Err(err) => return RpcResponse::err(id, -32602, err),
    };
    match crate::document_vectors::pdf_vector_page_source_async(
        params.path,
        params.page_index,
        params.limits,
    )
    .await
    {
        Ok(result) => RpcResponse::ok_serialized(id, &result),
        Err(err) => RpcResponse::err(id, -32050, err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Decode a response through its actual wire envelope (including any raw
    /// result fragment) so assertions check bytes-visible JSON, not internal fields.
    fn response_wire_json(response: &RpcResponse) -> Value {
        serde_json::from_str(&encode_response(response).expect("response encodes"))
            .expect("response is JSON")
    }

    fn response_result_json(response: &RpcResponse) -> Value {
        response_wire_json(response)
            .get("result")
            .cloned()
            .expect("response has result")
    }

    #[test]
    fn newline_delimited_json_rpc_roundtrip() {
        let request = RpcRequest::new(3, METHOD_PAINT, serde_json::json!({"op":"clear_all"}));
        let line = serde_json::to_string(&request).unwrap();
        let decoded = parse_request(&line).unwrap();
        assert_eq!(decoded.method, METHOD_PAINT);
        let response = RpcResponse::ok(3, serde_json::json!({"ok":true}));
        assert!(encode_response(&response).unwrap().contains("\"ok\":true"));
    }

    #[test]
    fn round101_request_envelope_requires_jsonrpc_2_0_and_numeric_id_before_dispatch() {
        let valid = RpcRequest::new(19, METHOD_PAINT, serde_json::json!({"op": "clear_all"}));
        assert_eq!(request_envelope_violation(&valid), None);
        assert!(request_envelope_rejection(&valid).is_none());

        // Syntactically valid JSON without an id is a notification-shaped packet;
        // this control pipe requires an explicit numeric id and must reject it
        // before any dispatch (including act.commit/documentText/trackProcess).
        let missing_id = parse_request(
            r#"{"jsonrpc":"2.0","method":"layer1.paint","params":{"op":"clear_all"}}"#,
        ).unwrap();
        assert_eq!(missing_id.id, None);
        assert_eq!(request_envelope_violation(&missing_id), Some(RequestEnvelopeViolation::MissingId));
        let rejection = request_envelope_rejection(&missing_id).expect("missing id is rejected");
        let wire = response_wire_json(&rejection);
        assert_eq!(wire["id"], 0);
        assert_eq!(wire["error"]["code"], -32600);
        assert!(wire["error"]["message"].as_str().unwrap().contains("id"));
        assert!(wire.get("result").is_none());

        // JSON null id is deserialized as absent and is rejected the same way.
        let null_id = parse_request(
            r#"{"jsonrpc":"2.0","id":null,"method":"layer1.paint","params":{"op":"clear_all"}}"#,
        ).unwrap();
        assert_eq!(null_id.id, None);
        assert_eq!(request_envelope_violation(&null_id), Some(RequestEnvelopeViolation::MissingId));

        // Wrong jsonrpc versions and empty/other strings are invalid requests,
        // not a reason to dispatch a side-effectful method with a matching id.
        let mut wrong_version = valid.clone();
        wrong_version.jsonrpc = "1.0".into();
        assert_eq!(request_envelope_violation(&wrong_version), Some(RequestEnvelopeViolation::UnsupportedJsonRpcVersion));
        let rejection = request_envelope_rejection(&wrong_version).unwrap();
        let wire = response_wire_json(&rejection);
        assert_eq!(wire["id"], 19);
        assert_eq!(wire["error"]["code"], -32600);
        assert!(!wire["error"]["message"].as_str().unwrap().contains("1.0"));
        wrong_version.jsonrpc = String::new();
        assert_eq!(request_envelope_violation(&wrong_version), Some(RequestEnvelopeViolation::UnsupportedJsonRpcVersion));

        // The same envelope rejection applies before every early special branch:
        // a missing id / wrong version cannot reach trackProcess, act.commit,
        // documentText or the shutdown RPC side effects.
        for method in ["layer1.trackProcess", "layer1.act.commit", "layer1.documentText", DOCUMENT_VECTORS_METHOD, METHOD_SHUTDOWN] {
            let raw = format!("{{\"jsonrpc\":\"2.0\",\"method\":\"{method}\"}}");
            let request = parse_request(&raw).unwrap();
            assert!(request.id.is_none());
            let rejection = request_envelope_rejection(&request).expect("special method without id must be rejected");
            assert_eq!(rejection.error.expect("invalid request error").code, -32600);
            let wrong_version_request = RpcRequest { jsonrpc: "1.0".into(), id: Some(33), method: method.into(), params: serde_json::json!({}) };
            assert!(request_envelope_rejection(&wrong_version_request).is_some());
        }

        // Non-numeric/missing-type ids fail at JSON deserialization; both that and
        // the explicit envelope errors are structured non-result responses.
        assert!(parse_request(r#"{"jsonrpc":"2.0","id":"abc","method":"layer1.paint"}"#).is_err());
        assert!(parse_request(r#"{"jsonrpc":"2.0","id":false,"method":"layer1.paint"}"#).is_err());
        assert!(parse_request(r#"{"id":1,"method":"layer1.paint"}"#).is_err());
        assert!(parse_request(r#"{"jsonrpc":2.0,"id":1,"method":"layer1.paint"}"#).is_err());
    }

    #[test]
    fn round101_parse_errors_are_structured_and_do_not_echo_untrusted_payload() {
        let marker = "round101-secret-marker-do-not-reflect";
        let truncated = format!(
            "{{\"jsonrpc\":\"2.0\",\"id\":9,\"method\":\"layer1.paint\",\"params\":{{\"content\":\"{marker}\"}}"
        );
        let error = parse_request(&truncated).unwrap_err();
        let response = RpcResponse::err(0, -32700, format!("parse error: {error}"));
        let wire = response_wire_json(&response);
        assert_eq!(wire["id"], 0);
        assert_eq!(wire["error"]["code"], -32700);
        assert!(wire.get("result").is_none());
        let encoded = encode_response(&response).unwrap();
        assert!(!encoded.contains(marker), "parse diagnostics must not echo the raw payload");
        assert!(!encoded.contains("layer1.paint"));

        // An unescaped control byte inside a JSON string is rejected by the JSON
        // lexer; an escaped NUL remains an ordinary unknown method string (escaped
        // again on serialization), never a panic.
        let raw_control = format!("{{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"bad{}method\"}}", '\u{0001}');
        assert!(parse_request(&raw_control).is_err());
        let escaped_control = parse_request(
            r#"{"jsonrpc":"2.0","id":1,"method":"bad\u0000method"}"#,
        ).unwrap();
        assert!(escaped_control.method.contains('\u{0}'));
        let response = method_not_found_response(escaped_control.id.unwrap(), &escaped_control.method);
        let encoded = encode_response(&response).unwrap();
        assert!(encoded.contains("\\u0000"), "control chars are JSON-escaped on the wire");
        assert!(serde_json::from_str::<Value>(&encoded).is_ok());

        let unknown = method_not_found_response(77, "layer1.notARealMethod");
        let wire = response_wire_json(&unknown);
        assert_eq!(wire["id"], 77);
        assert_eq!(wire["error"]["code"], -32601);
        assert!(wire["error"]["message"].as_str().unwrap().contains("layer1.notARealMethod"));
        assert!(wire.get("result").is_none());
        assert!(wire.get("error").unwrap().get("data").is_none());
    }

    fn assert_ok_serialized_matches_legacy<T: Serialize + ?Sized>(
        id: u64,
        result: &T,
    ) -> Value {
        let legacy = RpcResponse::ok(id, serde_json::to_value(result).expect("legacy to_value"));
        let converted = RpcResponse::ok_serialized(id, result);
        assert!(converted.result.is_none(), "ok_serialized must not build a Value tree");
        assert!(converted.raw_result.is_some(), "ok_serialized must store the raw JSON");
        let legacy_json = response_wire_json(&legacy);
        let converted_json = response_wire_json(&converted);
        assert_eq!(converted_json, legacy_json);
        assert_eq!(converted, legacy, "semantic PartialEq must match the legacy response");
        assert_eq!(converted_json.as_object().expect("envelope object").len(), 3);
        assert_eq!(converted_json["jsonrpc"], "2.0");
        assert_eq!(converted_json["id"], id);
        assert!(converted_json.get("error").is_none());
        converted_json
    }

    #[test]
    fn ok_serialized_large_results_match_legacy_to_value_json() {
        let ai_status = crate::ai_service::AiStatus {
            onnx_loaded: true,
            asr_enabled: true,
            asr_running: false,
            vision_enabled: true,
            buffered_asr_events: 3,
            last_asr_ts_ms: Some(1234),
            last_onnx_error: Some("onnx error".into()),
            last_asr_error: None,
            last_vision_error: Some("vision error".into()),
            tsf_host: None,
        };
        assert_ok_serialized_matches_legacy(41, &ai_status);

        let document_text = crate::document_text::DocumentTextResult {
            path: "C:/docs/round40.pdf".into(),
            page_count: 3,
            pages: vec![1, 3],
            text: "hello\n世界".into(),
            text_layer_empty: false,
            tables: None,
        };
        assert_ok_serialized_matches_legacy(42, &document_text);
        let document_tables = crate::document_text::DocumentTextResult {
            path: "C:/docs/table.pdf".into(),
            page_count: 1,
            pages: vec![1],
            text: "Name Score\nAda 95".into(),
            text_layer_empty: false,
            tables: Some(vec![crate::document_text::DocumentTable {
                columns: vec!["Name".into(), "Score".into()],
                rows: vec![vec!["Ada".into(), "95".into()]],
                cell_rects: vec![vec![
                    crate::protocol::Rect { x: 20, y: 40, width: 100, height: 14 },
                    crate::protocol::Rect { x: 180, y: 40, width: 80, height: 14 },
                ]],
                bounds: crate::protocol::Rect { x: 20, y: 10, width: 240, height: 44 },
            }]),
        };
        let wire = assert_ok_serialized_matches_legacy(44, &document_tables);
        assert_eq!(wire["result"]["tables"][0]["columns"][0], "Name");
        assert_eq!(wire["result"]["tables"][0]["cellRects"][0][1]["x"], 180);

        let window = crate::protocol::WindowInfo {
            hwnd: 12345,
            title: "Round40".into(),
            class_name: "Notepad".into(),
            process_id: 4321,
            client_x: 10,
            client_y: 20,
            client_width: 800,
            client_height: 600,
            document_uri: Some("file:///C:/docs/round40.pdf".into()),
            document_hash: Some("abc123".into()),
            document_key: Some("abc123".into()),
            scroll_x_ratio: Some(0.25),
            scroll_y_ratio: Some(0.5),
            scroll_x_view_percent: Some(12.5),
            scroll_y_view_percent: Some(25.0),
        };
        let window_wire = assert_ok_serialized_matches_legacy(43, &window);
        assert_eq!(window_wire["result"]["documentKey"], "abc123");

        assert_ok_serialized_matches_legacy(
            44,
            &ActPrepareResult {
                token: "act-token".into(),
            },
        );

        // f32 fixtures use exactly representable values: single-pass Serialize emits
        // the shortest f32 roundtrip, whereas the legacy to_value path widened f32
        // through f64 (for example 0.9f32 became 0.8999999761581421).
        let detect = AiDetectElementsResult {
            elements: vec![crate::ai::DesktopElement {
                label: "button".into(),
                score: 0.5,
                x: 1.0,
                y: 2.0,
                width: 32.0,
                height: 40.0,
            }],
        };
        assert_ok_serialized_matches_legacy(45, &detect);

        let mut low_res = low_res_contour_mask();
        low_res.predicted_iou = 0.5;
        low_res.tight_bbox = None;
        low_res.contours.clear();
        assert_ok_serialized_matches_legacy(46, &contours_only_segment_result(&low_res));

        let mut full_mask = mask(8, 4, vec![3, 4, 20, 5]);
        full_mask.predicted_iou = 0.5;
        assert_ok_serialized_matches_legacy(
            47,
            &AiSegmentResultWire {
                tight_bbox: rle_mask_tight_bbox(&full_mask),
                legacy: AiSegmentResult {
                    mask: full_mask.clone(),
                    contours: vec![],
                },
            },
        );

        let shared = crate::shared_memory::SharedMemoryDescriptor {
            name: "Local\\newtype-round40-test".into(),
            size_bytes: 1234,
            header_bytes: 64,
            width: 8,
            height: 4,
            origin_x: 1,
            origin_y: 2,
            format: "bgra8".into(),
            frame_seq: 9,
        };
        assert_ok_serialized_matches_legacy(
            48,
            &AiSegmentSharedResultWire {
                tight_bbox: rle_mask_tight_bbox(&full_mask),
                legacy: AiSegmentSharedResult {
                    shared: shared.clone(),
                    predicted_iou: full_mask.predicted_iou,
                    foreground_pixels: full_mask.foreground_pixels,
                    bounds: rle_mask_bounds(&full_mask),
                    contours: vec![],
                },
            },
        );

        let monitors = crate::monitors::MonitorTopology {
            virtual_origin_x: -1920,
            virtual_origin_y: 0,
            virtual_width: 3840,
            virtual_height: 1080,
            monitors: vec![crate::monitors::MonitorInfo {
                x: -1920,
                y: 0,
                width: 1920,
                height: 1080,
                rc_work: crate::protocol::Rect {
                    x: -1920,
                    y: 0,
                    width: 1920,
                    height: 1040,
                },
                primary: true,
                dpi_x: 120,
                dpi_y: 120,
                scale: 1.25,
            }],
        };
        assert_ok_serialized_matches_legacy(49, &monitors);

        assert_ok_serialized_matches_legacy(
            50,
            &crate::child_session::ChildSessionEnableResult {
                child_sessions_enabled: false,
                call_succeeded: false,
                notes: vec!["round40".into()],
            },
        );
        assert_ok_serialized_matches_legacy(51, &crate::child_session::probe_child_sessions());

        let roi_wire = CaptureRoiResponseWire {
            legacy: CaptureRoiResult {
                shared: shared.clone(),
            },
            capture_stream: None,
        };
        assert_ok_serialized_matches_legacy(52, &roi_wire);
    }

    #[test]
    fn capture_roi_ok_serialized_matches_legacy_shared_plus_capture_stream_value() {
        let shared = crate::shared_memory::SharedMemoryDescriptor {
            name: "Local\\newtype-round40-capture".into(),
            size_bytes: 64 + 64 * 48 * 4,
            header_bytes: 64,
            width: 64,
            height: 48,
            origin_x: 10,
            origin_y: 20,
            format: "bgra8".into(),
            frame_seq: 7,
        };
        let mut state = CaptureStreamState::new(8);
        let frame = accept_roi_capture(
            &mut state,
            0,
            [1, 2, 3, 4, 5],
            10,
            20,
            64,
            48,
            64 * 48 * 4,
        )
        .unwrap();
        let wire = CaptureRoiResponseWire {
            legacy: CaptureRoiResult {
                shared: shared.clone(),
            },
            capture_stream: Some(&frame),
        };
        let converted = RpcResponse::ok_serialized(53, &wire);
        assert!(converted.result.is_none());
        assert!(converted.raw_result.is_some());

        let mut legacy_value = serde_json::to_value(CaptureRoiResult { shared }).unwrap();
        legacy_value["captureStream"] = serde_json::to_value(&frame).unwrap();
        let legacy = RpcResponse::ok(53, legacy_value);
        assert_eq!(response_wire_json(&converted), response_wire_json(&legacy));
        assert_eq!(response_result_json(&converted)["captureStream"]["frameSeq"], 1);
    }

    #[test]
    fn capture_stream_poll_ok_serialized_matches_legacy_to_value_json() {
        let mut converted_state = interleaved_capture_stream();
        let converted = poll_capture_stream_response(&mut converted_state, 8, 54);
        assert!(converted.result.is_none());
        assert!(converted.raw_result.is_some());

        let mut legacy_state = interleaved_capture_stream();
        let events = take_capture_stream_events(&mut legacy_state, 8);
        let legacy_value = serde_json::to_value(CaptureStreamPollValue {
            events,
            pending: legacy_state.pending_len(),
            pending_limit: legacy_state.pending_limit(),
            dropped_events: legacy_state.dropped_events(),
            coalesced_events: legacy_state.coalesced_events(),
            last_frame: legacy_state.last_frame(),
        })
        .unwrap();
        let legacy = RpcResponse::ok(54, legacy_value);
        assert_eq!(response_wire_json(&converted), response_wire_json(&legacy));
        assert_eq!(response_result_json(&converted)["events"].as_array().unwrap().len(), 6);
    }

    #[tokio::test]
    async fn document_text_async_error_branches_remain_unchanged() {
        let missing = std::env::temp_dir().join(format!(
            "newtype-round40-does-not-exist-{}.pdf",
            std::process::id()
        ));
        let request = RpcRequest::new(
            61,
            "layer1.documentText",
            serde_json::json!({"path": missing.to_string_lossy()}),
        );
        let response = handle_document_text_async(&request).await;
        assert_eq!(response.id, 61);
        assert!(response.result.is_none());
        assert!(response.raw_result.is_none());
        let err = response.error.expect("missing PDF error");
        assert_eq!(err.code, -32050);
        assert!(err.message.starts_with("pdf stat failed"), "message={}", err.message);

        let missing_params = RpcRequest::new(62, "layer1.documentText", serde_json::json!({}));
        let response = handle_document_text_async(&missing_params).await;
        assert_eq!(
            serde_json::to_string(&response).unwrap(),
            r#"{"jsonrpc":"2.0","id":62,"error":{"code":-32602,"message":"layer1.documentText requires a local PDF path or resolvable document uri"}}"#
        );
    }

    #[test]
    fn document_vectors_params_require_page_index_and_bound_budgets() {
        let parsed = parse_document_vectors_params(&serde_json::json!({
            "path": "C:/docs/paper.pdf",
            "pageIndex": 0,
            "maxObjects": 12,
            "maxSegments": 34,
            "maxTextChars": 56,
        }))
        .expect("valid vector params");
        assert_eq!(parsed.path, "C:/docs/paper.pdf");
        assert_eq!(parsed.page_index, 0);
        assert_eq!(parsed.limits.max_objects, 12);
        assert_eq!(parsed.limits.max_segments, 34);
        assert_eq!(parsed.limits.max_text_chars, 56);

        let parsed = parse_document_vectors_params(&serde_json::json!({
            "uri": "file:///C:/docs/a%20b.pdf#page=2",
            "pageIndex": 2
        }))
        .expect("file URI resolves; pageIndex is zero-based");
        assert_eq!(parsed.path, "C:/docs/a b.pdf");
        assert_eq!(parsed.page_index, 2);
        assert_eq!(parsed.limits.max_objects, crate::document_vectors::PDF_VECTOR_DEFAULT_MAX_OBJECTS);

        let missing_path = parse_document_vectors_params(&serde_json::json!({"pageIndex": 0}))
            .unwrap_err();
        assert!(missing_path.contains("local PDF path"), "{missing_path}");
        let missing_page = parse_document_vectors_params(&serde_json::json!({"path": "C:/docs/paper.pdf"}))
            .unwrap_err();
        assert!(missing_page.contains("pageIndex"), "{missing_page}");
        let negative_page = parse_document_vectors_params(&serde_json::json!({
            "path": "C:/docs/paper.pdf",
            "pageIndex": -1
        }))
        .unwrap_err();
        assert!(negative_page.contains("pageIndex"), "{negative_page}");
        let too_large = parse_document_vectors_params(&serde_json::json!({
            "path": "C:/docs/paper.pdf",
            "pageIndex": 0,
            "maxObjects": crate::document_vectors::PDF_VECTOR_DEFAULT_MAX_OBJECTS + 1
        }))
        .unwrap_err();
        assert!(too_large.contains("maxObjects"), "{too_large}");
        let non_integer = parse_document_vectors_params(&serde_json::json!({
            "path": "C:/docs/paper.pdf",
            "pageIndex": 0,
            "maxSegments": 1.5
        }))
        .unwrap_err();
        assert!(non_integer.contains("maxSegments"), "{non_integer}");
    }

    #[tokio::test]
    async fn document_vectors_async_errors_are_structured() {
        let missing_params = RpcRequest::new(71, DOCUMENT_VECTORS_METHOD, serde_json::json!({}));
        let response = handle_document_vectors_async(&missing_params).await;
        assert_eq!(response.id, 71);
        assert!(response.result.is_none());
        let err = response.error.expect("missing params error");
        assert_eq!(err.code, -32602);
        assert!(err.message.contains("local PDF path"), "message={}", err.message);

        let missing_page = RpcRequest::new(
            72,
            DOCUMENT_VECTORS_METHOD,
            serde_json::json!({"path": "C:/docs/paper.pdf"}),
        );
        let response = handle_document_vectors_async(&missing_page).await;
        let err = response.error.expect("pageIndex error");
        assert_eq!(err.code, -32602);
        assert!(err.message.contains("pageIndex"), "message={}", err.message);

        let missing = std::env::temp_dir().join(format!(
            "newtype-document-vectors-does-not-exist-{}.pdf",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&missing);
        let request = RpcRequest::new(
            73,
            DOCUMENT_VECTORS_METHOD,
            serde_json::json!({"path": missing.to_string_lossy(), "pageIndex": 0}),
        );
        let response = handle_document_vectors_async(&request).await;
        assert_eq!(response.id, 73);
        let err = response.error.expect("missing PDF error");
        assert_eq!(err.code, -32050);
        #[cfg(feature = "pdfium")]
        assert!(err.message.starts_with("pdf read failed:"), "message={}", err.message);
    }

    fn mask(width: u32, height: u32, counts: Vec<u32>) -> crate::ai_service::SegmentationMaskRle {
        crate::ai_service::SegmentationMaskRle {
            width,
            height,
            origin_x: -2,
            origin_y: 3,
            threshold: 0.5,
            predicted_iou: 0.9,
            counts,
            foreground_pixels: 0,
        }
    }

    #[test]
    fn rle_mask_bounds_is_run_based_and_handles_multi_row_runs() {
        // width 8, height 4: fg [3..7) on row 0 and fg [27..32) on row 3.
        let bounds = rle_mask_bounds(&mask(8, 4, vec![3, 4, 20, 5])).unwrap();
        assert_eq!((bounds.x, bounds.y, bounds.width, bounds.height), (1, 3, 5, 4));

        // A run crossing a row boundary spans the full row width: fg [0..10) covers
        // row 0 entirely and row 1 columns 0..1.
        let bounds = rle_mask_bounds(&mask(8, 4, vec![0, 10, 22])).unwrap();
        assert_eq!((bounds.x, bounds.y, bounds.width, bounds.height), (-2, 3, 8, 2));

        // Empty mask / zero width / all-background mask have no bounds.
        assert!(rle_mask_bounds(&mask(8, 4, vec![32])).is_none());
        assert!(rle_mask_bounds(&mask(0, 4, vec![4])).is_none());
        assert!(rle_mask_bounds(&mask(8, 4, vec![])).is_none());

        // Corrupt run counts are clamped to the declared geometry (no unbounded walk).
        let bounds = rle_mask_bounds(&mask(8, 4, vec![0, 4, 1_000_000])).unwrap();
        assert_eq!((bounds.x, bounds.y, bounds.width, bounds.height), (-2, 3, 4, 1));
        let bounds = rle_mask_bounds(&mask(8, 4, vec![0, 0, 3, 2])).unwrap();
        assert_eq!((bounds.x, bounds.y, bounds.width, bounds.height), (1, 3, 2, 1));
        assert!(rle_mask_bounds(&mask(u32::MAX, u32::MAX, vec![1])).is_none());
    }

    #[test]
    fn decode_rle_mask8_clamps_corrupt_counts_to_geometry() {
        let decoded = decode_rle_mask8(&mask(4, 2, vec![1, 2, 100, 4]));
        assert_eq!(decoded.len(), 8);
        // bg 1, fg 2, then the oversized bg run is clamped to the remaining 5 pixels;
        // the trailing run is ignored once the mask is full.
        assert_eq!(decoded, vec![0, 1, 1, 0, 0, 0, 0, 0]);
    }

    #[test]
    fn clip_rect_to_bounds_trims_edges_and_rejects_outside_rois() {
        use crate::protocol::Rect;
        let rect = |x, y, width, height| Rect { x, y, width, height };
        // Single-monitor edge overshoot: clipped to the desktop instead of falling back.
        assert_eq!(
            clip_rect_to_bounds(rect(-100, -50, 500, 300), 0, 0, 1920, 1080),
            Some(rect(0, 0, 400, 250))
        );
        assert_eq!(
            clip_rect_to_bounds(rect(1800, 1000, 500, 200), 0, 0, 1920, 1080),
            Some(rect(1800, 1000, 120, 80))
        );
        // Negative-origin secondary display.
        assert_eq!(
            clip_rect_to_bounds(rect(-2000, 10, 300, 100), -1920, 0, 1920, 1080),
            Some(rect(-1920, 10, 220, 100))
        );
        // Completely outside / degenerate requests are rejected.
        assert_eq!(clip_rect_to_bounds(rect(2000, 0, 100, 100), 0, 0, 1920, 1080), None);
        assert_eq!(clip_rect_to_bounds(rect(0, 0, 0, 10), 0, 0, 1920, 1080), None);
        assert_eq!(clip_rect_to_bounds(rect(0, 0, 10, 10), 0, 0, 0, 0), None);
        // Saturating arithmetic must not overflow on extreme coordinates.
        assert_eq!(
            clip_rect_to_bounds(rect(i32::MAX - 1, 0, 100, 10), 0, 0, 100, 100),
            None
        );
    }

    #[test]
    fn legacy_segment_params_still_select_the_full_mask_path() {
        let legacy: SegmentRequestWire = serde_json::from_value(serde_json::json!({
            "x": 12.5, "y": 34.5, "threshold": 0.25,
            "roi": { "x": 1, "y": 2, "width": 3, "height": 4 }
        }))
        .expect("legacy params parse");
        assert_eq!(legacy.mode(), Ok(SegmentResponseMode::FullMask));
        assert_eq!(legacy.segment.x, 12.5);
        assert_eq!(legacy.segment.roi.map(|r| (r.x, r.width)), Some((1, 3)));
        // AiSegmentRequest itself ignores additive flags, so either side can be
        // deployed independently.
        let old: AiSegmentRequest = serde_json::from_value(serde_json::json!({
            "x": 12.5, "y": 34.5, "contoursOnly": true, "includeFullMask": false
        }))
        .expect("old request parser accepts additive flags");
        assert_eq!((old.x, old.y), (12.5, 34.5));
    }

    #[test]
    fn segment_request_wire_source_hwnd_is_optional_camel_case_and_normalized() {
        let with_hwnd: SegmentRequestWire = serde_json::from_value(serde_json::json!({
            "x": 1.0, "y": 2.0, "threshold": 0.5, "sourceHwnd": 0x1234
        }))
        .unwrap();
        assert_eq!(with_hwnd.source_hwnd, Some(0x1234));
        assert_eq!(with_hwnd.mode(), Ok(SegmentResponseMode::FullMask));
        assert_eq!(with_hwnd.source_hwnd.unwrap_or(0), 0x1234);

        // Old requests without sourceHwnd still deserialize, defaulting to None.
        let legacy: SegmentRequestWire = serde_json::from_value(serde_json::json!({
            "x": 1.0, "y": 2.0
        }))
        .unwrap();
        assert_eq!(legacy.source_hwnd, None);
        assert_eq!(legacy.source_hwnd.unwrap_or(0), 0);

        // A snake_case key is not the wire spelling: it is ignored as unknown.
        let snake: SegmentRequestWire = serde_json::from_value(serde_json::json!({
            "x": 1.0, "y": 2.0, "source_hwnd": 0x1234
        }))
        .unwrap();
        assert_eq!(snake.source_hwnd, None);

        // 0/None keep the backward-compatible unknown-source fallback 0.
        assert_eq!(Some(0u64).unwrap_or(0), 0);
        assert_eq!(None::<u64>.unwrap_or(0), 0);
    }

    #[test]
    fn segment_response_mode_is_opt_in_and_rejects_conflicting_flags() {
        use SegmentResponseMode::{ContoursOnly, FullMask};
        assert_eq!(SegmentResponseMode::from_flags(None, None), Ok(FullMask));
        assert_eq!(SegmentResponseMode::from_flags(Some(false), None), Ok(FullMask));
        assert_eq!(SegmentResponseMode::from_flags(None, Some(true)), Ok(FullMask));
        assert_eq!(SegmentResponseMode::from_flags(Some(true), None), Ok(ContoursOnly));
        assert_eq!(SegmentResponseMode::from_flags(None, Some(false)), Ok(ContoursOnly));
        assert_eq!(SegmentResponseMode::from_flags(Some(true), Some(false)), Ok(ContoursOnly));
        assert!(SegmentResponseMode::from_flags(Some(true), Some(true)).is_err());
        assert!(SegmentResponseMode::from_flags(Some(false), Some(false)).is_err());
        // The same flags drive the wire request parser.
        let wire: SegmentRequestWire = serde_json::from_value(serde_json::json!({
            "x": 1.0, "y": 2.0, "contoursOnly": true
        }))
        .unwrap();
        assert_eq!(wire.mode(), Ok(ContoursOnly));
        let conflict: SegmentRequestWire = serde_json::from_value(serde_json::json!({
            "x": 1.0, "y": 2.0, "contoursOnly": true, "includeFullMask": true
        }))
        .unwrap();
        assert!(conflict.mode().is_err());
    }

    fn low_res_contour_mask() -> SegmentationMaskLowRes {
        use crate::ai::{NormalizedContour, TightBbox};
        SegmentationMaskLowRes {
            width: 256,
            height: 256,
            probabilities: vec![0.0, 0.9, 0.5, 0.49],
            predicted_iou: 0.91,
            threshold: 0.5,
            original_width: 1920,
            original_height: 1080,
            resized_width: 1024,
            resized_height: 576,
            origin_x: 10,
            origin_y: 20,
            tight_bbox: Some(TightBbox {
                min_x: 0.25,
                min_y: 0.125,
                max_x: 0.75,
                max_y: 0.875,
            }),
            contours: vec![NormalizedContour {
                points: vec![
                    0.25, 0.125, 0.75, 0.125, 0.75, 0.875, 0.25, 0.875, 0.25, 0.125,
                ],
                area_pixels: 24_576,
            }],
        }
    }

    #[test]
    fn contours_only_wire_has_tight_bbox_svg_path_and_no_mask_or_shared() {
        let mask = low_res_contour_mask();
        let json = serde_json::to_value(contours_only_segment_result(&mask)).unwrap();
        assert!(json.get("mask").is_none());
        assert!(json.get("shared").is_none());
        assert_eq!(json["tightBbox"]["minX"], 0.25);
        assert_eq!(json["tightBbox"]["minY"], 0.125);
        assert_eq!(json["tightBbox"]["maxX"], 0.75);
        assert_eq!(json["tightBbox"]["maxY"], 0.875);
        assert_eq!(
            json["bounds"],
            serde_json::json!({"x": 489, "y": 155, "width": 961, "height": 810})
        );
        let contour = &json["contours"][0];
        assert!(contour.get("areaPixels").and_then(Value::as_u64).unwrap() > 0);
        let svg = contour["svgPath"].as_str().expect("svgPath present");
        assert!(svg.starts_with('M') && svg.ends_with('Z'));
        // Every screen-space contour vertex stays inside the reported bounds.
        for point in contour["points"].as_array().unwrap().chunks_exact(2) {
            let x = point[0].as_f64().unwrap();
            let y = point[1].as_f64().unwrap();
            assert!(x >= 489.0 && x <= 1450.0, "x={x}");
            assert!(y >= 155.0 && y <= 965.0, "y={y}");
        }
        assert!((json["predictedIou"].as_f64().unwrap() - 0.91).abs() < 1e-6);
        assert_eq!(json["lowResWidth"], 256);
        assert_eq!(json["lowResHeight"], 256);
        assert_eq!(json["originX"], 10);
        assert_eq!(json["originY"], 20);
        assert_eq!(json["foregroundPixels"], 2);
        assert_eq!(json["threshold"], 0.5);

        let mut empty = low_res_contour_mask();
        empty.tight_bbox = None;
        empty.contours.clear();
        let json = serde_json::to_value(contours_only_segment_result(&empty)).unwrap();
        assert!(json.get("tightBbox").is_none());
        assert!(json.get("bounds").is_none());
        assert_eq!(json["contours"], serde_json::json!([]));
    }

    #[test]
    fn legacy_full_mask_wire_keeps_mask_and_adds_normalized_tight_bbox() {
        let json = serde_json::to_value(AiSegmentResultWire {
            tight_bbox: rle_mask_tight_bbox(&mask(8, 4, vec![3, 4, 20, 5])),
            legacy: AiSegmentResult {
                mask: mask(8, 4, vec![3, 4, 20, 5]),
                contours: vec![],
            },
        })
        .unwrap();
        assert!(json.get("mask").is_some());
        assert_eq!(json["mask"]["counts"], serde_json::json!([3, 4, 20, 5]));
        assert_eq!(json["tightBbox"]["minX"], 0.375);
        assert_eq!(json["tightBbox"]["minY"], 0.0);
        assert_eq!(json["tightBbox"]["maxX"], 1.0);
        assert_eq!(json["tightBbox"]["maxY"], 1.0);
        assert!(rle_mask_tight_bbox(&mask(8, 4, vec![32])).is_none());
    }

    #[test]
    fn capture_stream_poll_returns_frame_metadata_with_zero_copy_payload_ref() {
        let mut state = CaptureStreamState::new(8);
        let ticks = crate::capture_stream::sample_qpc_stages_with(|| 100);
        let frame =
            accept_roi_capture(&mut state, 0, ticks, 10, 20, 64, 48, 64 * 48 * 4).unwrap();
        assert_eq!(frame.frame_seq, 1);
        assert_eq!(frame.payload_ref, Some(1));
        assert_eq!(frame.bytes, 64 * 48 * 4);
        assert!(frame.qpc_ticks.windows(2).all(|pair| pair[0] <= pair[1]));

        let poll = poll_capture_stream_value(&mut state, 8);
        assert_eq!(poll["events"].as_array().unwrap().len(), 1);
        // CaptureStreamEvent is externally tagged: {"frame": {...}}.
        let event_frame = &poll["events"][0]["frame"];
        assert_eq!(event_frame["frameSeq"], 1);
        assert_eq!(event_frame["payloadRef"], 1);
        assert_eq!(event_frame["bytes"], 64 * 48 * 4);
        assert_eq!(event_frame["roi"]["width"], 64);
        assert_eq!(event_frame["qpcTicks"].as_array().unwrap().len(), 5);
        assert_eq!(poll["pending"], 0);
        assert_eq!(poll["droppedEvents"], 0);
        assert_eq!(poll["lastFrame"]["frameSeq"], 1);
        // Metadata only: no pixel payload is embedded in the envelope.
        assert!(event_frame.get("bgra").is_none());
        assert!(event_frame.get("pixels").is_none());

        // A second capture advances the stream state's frame sequence.
        let second = accept_roi_capture(
            &mut state,
            0,
            [200, 201, 202, 203, 204],
            10,
            20,
            64,
            48,
            64 * 48 * 4,
        )
        .unwrap();
        assert_eq!(second.frame_seq, 2);
        assert_eq!(second.payload_ref, Some(2));
        let poll = poll_capture_stream_value(&mut state, 1);
        assert_eq!(poll["events"].as_array().unwrap().len(), 1);
        assert_eq!(poll["events"][0]["frame"]["frameSeq"], 2);
        assert_eq!(poll["pending"], 0);

        // An empty poll is a stable no-op.
        let empty = poll_capture_stream_value(&mut state, 8);
        assert_eq!(empty["events"].as_array().unwrap().len(), 0);
        assert_eq!(empty["lastFrame"]["frameSeq"], 2);
    }

    #[test]
    fn capture_roi_response_embeds_capture_stream_metadata_additively() {
        let shared = crate::shared_memory::SharedMemoryDescriptor {
            name: "Local\\newtype-capture-roi-test".into(),
            size_bytes: 64 + 64 * 48 * 4,
            header_bytes: 64,
            width: 64,
            height: 48,
            origin_x: 10,
            origin_y: 20,
            format: "bgra8".into(),
            frame_seq: 7,
        };
        let mut value = serde_json::to_value(CaptureRoiResult { shared }).unwrap();
        let mut state = CaptureStreamState::new(8);
        let frame = accept_roi_capture(
            &mut state,
            0,
            [1, 2, 3, 4, 5],
            10,
            20,
            64,
            48,
            64 * 48 * 4,
        )
        .unwrap();
        value["captureStream"] = serde_json::to_value(&frame).unwrap();

        // The legacy `shared` descriptor is untouched and the metadata is additive.
        assert_eq!(value["shared"]["name"], "Local\\newtype-capture-roi-test");
        assert_eq!(value["shared"]["width"], 64);
        let stream = &value["captureStream"];
        assert_eq!(stream["frameSeq"], 1);
        assert_eq!(stream["payloadRef"], 1);
        assert_eq!(stream["source"]["kind"], "roi");
        assert_eq!(stream["qpcTicks"].as_array().unwrap().len(), 5);
        assert_eq!(stream["roi"]["x"], 10);
        assert_eq!(stream["roi"]["y"], 20);
        assert_eq!(stream["flags"], 5); // KEYFRAME | PARTIAL
    }

    fn stream_test_frame(
        seq: u64,
        grab: u64,
        hwnd: isize,
        kind: crate::capture_stream::CaptureKind,
    ) -> CaptureStreamFrame {
        use crate::capture_stream::{CaptureFrameFlags, CaptureSourceHandle};
        CaptureStreamFrame {
            frame_seq: seq,
            source: CaptureSourceHandle::new(hwnd, kind),
            qpc_ticks: [grab, grab + 1, grab + 2, grab + 3, grab + 4],
            bytes: 64,
            flags: CaptureFrameFlags::KEYFRAME,
            diff_refs: Vec::new(),
            roi: Some(crate::protocol::Rect {
                x: 0,
                y: 0,
                width: 64,
                height: 48,
            }),
            payload_ref: Some(seq),
        }
    }

    /// Mirrors the Round18 TS STREAM_EVENTS sample: ROI frame+diff, TEXT frame,
    /// sequence-gap padding, GEOMETRY frame and another ROI frame.
    fn interleaved_capture_stream() -> CaptureStreamState {
        use crate::capture_stream::{CaptureDiffRef, CaptureFrameFlags, CaptureKind};
        let mut state = CaptureStreamState::new(8);
        let mut roi = stream_test_frame(1, 100, 0x1234, CaptureKind::Roi);
        roi.bytes = 4096;
        roi.flags = CaptureFrameFlags::KEYFRAME | CaptureFrameFlags::PARTIAL;
        roi.diff_refs = vec![CaptureDiffRef {
            frame_seq: 1,
            rect: crate::protocol::Rect {
                x: 4,
                y: 4,
                width: 8,
                height: 8,
            },
            bytes: 64,
        }];
        state.accept_frame(roi).unwrap();

        let mut text = stream_test_frame(2, 110, 0x1234, CaptureKind::Text);
        text.bytes = 240;
        text.flags = CaptureFrameFlags::NONE;
        state.accept_frame(text).unwrap();

        let mut geometry = stream_test_frame(4, 120, 0x5678, CaptureKind::Geometry);
        geometry.bytes = 96;
        geometry.flags = CaptureFrameFlags::KEYFRAME;
        state.accept_frame(geometry).unwrap();

        let mut roi_again = stream_test_frame(5, 130, 0x1234, CaptureKind::Roi);
        roi_again.bytes = 4096;
        roi_again.flags = CaptureFrameFlags::KEYFRAME | CaptureFrameFlags::PARTIAL;
        state.accept_frame(roi_again).unwrap();
        state
    }

    fn assert_no_snake_case_wire_keys(value: &Value) {
        match value {
            Value::Object(map) => {
                for (key, nested) in map {
                    assert!(!key.contains('_'), "snake_case key leaked to wire: {key}");
                    assert_no_snake_case_wire_keys(nested);
                }
            }
            Value::Array(items) => {
                for item in items {
                    assert_no_snake_case_wire_keys(item);
                }
            }
            _ => {}
        }
    }

    #[test]
    fn capture_stream_poll_serializes_interleaved_kinds_in_ts_camel_case() {
        let mut state = interleaved_capture_stream();
        assert_eq!(state.pending_len(), 6);
        let poll = poll_capture_stream_value(&mut state, 8);

        let events = poll["events"].as_array().unwrap();
        assert_eq!(events.len(), 6);
        assert_eq!(
            events[0],
            serde_json::json!({
                "frame": {
                    "frameSeq": 1,
                    "source": {"hwnd": 0x1234, "kind": "roi"},
                    "qpcTicks": [100, 101, 102, 103, 104],
                    "bytes": 4096,
                    "flags": 5,
                    "diffRefs": [{"frameSeq": 1, "rect": {"x": 4, "y": 4, "width": 8, "height": 8}, "bytes": 64}],
                    "roi": {"x": 0, "y": 0, "width": 64, "height": 48},
                    "payloadRef": 1
                }
            })
        );
        assert_eq!(
            events[1],
            serde_json::json!({
                "diff": {
                    "frameSeq": 1,
                    "source": {"hwnd": 0x1234, "kind": "roi"},
                    "diffRefs": [{"frameSeq": 1, "rect": {"x": 4, "y": 4, "width": 8, "height": 8}, "bytes": 64}],
                    "bytes": 64
                }
            })
        );
        assert_eq!(events[2]["frame"]["source"]["kind"], "text");
        assert_eq!(events[2]["frame"]["payloadRef"], 2);
        assert_eq!(
            events[2]["frame"]["qpcTicks"],
            serde_json::json!([110, 111, 112, 113, 114])
        );
        assert_eq!(events[2]["frame"]["flags"], 0);
        assert_eq!(
            events[3],
            serde_json::json!({"padding": {"afterSeq": 2, "nextSeq": 4}})
        );
        assert_eq!(
            events[4]["frame"]["source"],
            serde_json::json!({"hwnd": 0x5678, "kind": "geometry"})
        );
        assert_eq!(events[4]["frame"]["flags"], 1);
        assert_eq!(events[5]["frame"]["source"]["kind"], "roi");

        // Round18 TS maps the same sequence to ['roi', '', 'text', '', 'geometry', 'roi'].
        let kinds: Vec<&str> = events
            .iter()
            .map(|event| event["frame"]["source"]["kind"].as_str().unwrap_or(""))
            .collect();
        assert_eq!(kinds, vec!["roi", "", "text", "", "geometry", "roi"]);

        // qpcTicks is always the fixed five-stage tuple and payloadRef a numeric token.
        for index in [0, 2, 4, 5] {
            assert_eq!(
                events[index]["frame"]["qpcTicks"].as_array().unwrap().len(),
                5
            );
            assert!(
                events[index]["frame"]["payloadRef"].is_u64(),
                "event {index} payloadRef must be numeric"
            );
            assert!(events[index]["frame"].get("bgra").is_none());
            assert!(events[index]["frame"].get("pixels").is_none());
        }
        assert_eq!(poll["pending"], 0);
        assert_eq!(poll["pendingLimit"], 8);
        assert_eq!(poll["droppedEvents"], 0);
        assert_eq!(poll["coalescedEvents"], 0);
        assert_eq!(poll["lastFrame"]["frameSeq"], 5);
        assert_no_snake_case_wire_keys(&poll);

        let empty = poll_capture_stream_value(&mut state, 8);
        assert_eq!(empty["events"].as_array().unwrap().len(), 0);
        assert_eq!(empty["lastFrame"]["frameSeq"], 5);

        // A virgin poll omits the optional TS lastFrame instead of sending null.
        let mut virgin = CaptureStreamState::new(4);
        let first_empty = poll_capture_stream_value(&mut virgin, 8);
        assert!(first_empty.get("lastFrame").is_none());
        assert_eq!(first_empty["events"], serde_json::json!([]));
        assert_no_snake_case_wire_keys(&first_empty);
    }

    #[test]
    fn observe_with_no_pending_stream_events_omits_stream_events() {
        let mut result = crate::sense::empty_observe(11);
        let json = serde_json::to_value(&result).unwrap();
        assert!(json.get("streamEvents").is_none());
        assert!(!json.to_string().contains("streamEvents"));

        // Draining an empty shared queue leaves the field absent too.
        let mut state = CaptureStreamState::new(8);
        result.stream_events =
            take_capture_stream_events(&mut state, CAPTURE_STREAM_POLL_MAX_EVENTS);
        assert!(result.stream_events.is_empty());
        let json = serde_json::to_value(&result).unwrap();
        assert!(json.get("streamEvents").is_none());

        // Legacy observe responses without the optional field still deserialize.
        let legacy: crate::protocol::ObserveResult = serde_json::from_value(json).unwrap();
        assert!(legacy.stream_events.is_empty());
    }

    #[test]
    fn observe_attaches_pending_interleaved_stream_events_and_drains_shared_queue() {
        let mut state = interleaved_capture_stream();
        let mut result = crate::sense::empty_observe(21);
        result.stream_events =
            take_capture_stream_events(&mut state, CAPTURE_STREAM_POLL_MAX_EVENTS);
        assert_eq!(result.stream_events.len(), 6);
        assert_eq!(state.pending_len(), 0);

        let json = serde_json::to_value(&result).unwrap();
        let events = json["streamEvents"].as_array().unwrap();
        assert_eq!(events.len(), 6);
        assert_eq!(events[0]["frame"]["frameSeq"], 1);
        assert_eq!(events[0]["frame"]["source"]["kind"], "roi");
        assert_eq!(events[0]["frame"]["payloadRef"], 1);
        assert_eq!(
            events[0]["frame"]["qpcTicks"],
            serde_json::json!([100, 101, 102, 103, 104])
        );
        assert_eq!(events[1]["diff"]["frameSeq"], 1);
        assert_eq!(events[2]["frame"]["source"]["kind"], "text");
        assert_eq!(
            events[3]["padding"],
            serde_json::json!({"afterSeq": 2, "nextSeq": 4})
        );
        assert_eq!(events[4]["frame"]["source"]["kind"], "geometry");
        assert_eq!(events[5]["frame"]["frameSeq"], 5);
        assert_no_snake_case_wire_keys(&json);
        for event in events {
            let frame = &event["frame"];
            assert!(frame.get("bgra").is_none());
            assert!(frame.get("pixels").is_none());
        }
        let round_trip: crate::protocol::ObserveResult =
            serde_json::from_value(json).unwrap();
        assert_eq!(round_trip, result);

        // The shared queue was consumed: a second observe omits the field and poll is empty.
        result.stream_events =
            take_capture_stream_events(&mut state, CAPTURE_STREAM_POLL_MAX_EVENTS);
        assert!(result.stream_events.is_empty());
        let json2 = serde_json::to_value(&result).unwrap();
        assert!(json2.get("streamEvents").is_none());
        assert_eq!(
            poll_capture_stream_value(&mut state, 8)["events"],
            serde_json::json!([])
        );
    }

    #[test]
    fn window_closed_activity_clears_only_that_hwnds_capture_stream_cursors() {
        use crate::capture_stream::CaptureKind;
        use crate::protocol::ExternalWindowActivity;

        let mut state = CaptureStreamState::new(16);
        state
            .accept_frame(stream_test_frame(1, 100, 0x1111, CaptureKind::Roi))
            .unwrap();
        state
            .accept_frame(stream_test_frame(2, 110, 0x1111, CaptureKind::Text))
            .unwrap();
        state
            .accept_frame(stream_test_frame(3, 120, 0x2222, CaptureKind::Geometry))
            .unwrap();
        assert_eq!(state.source_cursor_count(), 3);
        let publish_seq = state.publish_seq();

        let activities = vec![
            ExternalWindowActivity {
                hwnd: 0x1111,
                reason: "window_closed".into(),
            },
            ExternalWindowActivity {
                hwnd: 0x2222,
                reason: "foreground_changed".into(),
            },
            ExternalWindowActivity {
                hwnd: 0x3333,
                reason: "window_closed".into(),
            },
        ];
        assert_eq!(
            clear_capture_stream_for_window_activity(&mut state, &activities),
            2
        );
        assert_eq!(state.source_cursor_count(), 1);
        let closed_roi =
            crate::capture_stream::CaptureSourceHandle::new(0x1111, CaptureKind::Roi);
        let closed_text =
            crate::capture_stream::CaptureSourceHandle::new(0x1111, CaptureKind::Text);
        let open_geometry =
            crate::capture_stream::CaptureSourceHandle::new(0x2222, CaptureKind::Geometry);
        assert!(state.source_cursor(closed_roi).is_none());
        assert!(state.source_cursor(closed_text).is_none());
        assert!(state.source_cursor(open_geometry).is_some());
        assert_eq!(
            state.publish_seq(),
            publish_seq,
            "window cleanup keeps the global sequence"
        );

        // A fresh window reusing the closed hwnd may restart its QPC floor.
        state
            .accept_frame(stream_test_frame(4, 5, 0x1111, CaptureKind::Roi))
            .unwrap();
        assert_eq!(state.source_cursor_count(), 2);

        let close_rest = vec![ExternalWindowActivity {
            hwnd: 0x2222,
            reason: crate::window_monitor::REASON_WINDOW_CLOSED.into(),
        }];
        assert_eq!(
            clear_capture_stream_for_window_activity(&mut state, &close_rest),
            1
        );
        assert!(state.source_cursor(open_geometry).is_none());
    }

    fn ocr_gate_word(text: &str) -> crate::protocol::OcrWord {
        crate::protocol::OcrWord {
            text: text.to_string(),
            rect: crate::protocol::Rect {
                x: 4,
                y: 5,
                width: 60,
                height: 18,
            },
        }
    }

    fn uia_gate_node(name: &str) -> crate::protocol::UiaNode {
        crate::protocol::UiaNode {
            name: name.to_string(),
            automation_id: String::new(),
            class_name: "Button".into(),
            control_type: "Button".into(),
            process_id: 7,
            native_window_handle: 0x1234,
            runtime_id: Vec::new(),
            rect: crate::protocol::Rect {
                x: 1,
                y: 2,
                width: 30,
                height: 20,
            },
            enabled: true,
            offscreen: false,
            hard_protected: false,
            children: Vec::new(),
        }
    }

    #[test]
    fn observed_capture_frames_are_gated_to_non_empty_material_changes() {
        use crate::capture_stream::{CaptureFrameFlags, CaptureKind, CaptureSourceHandle};
        let mut state = CaptureStreamState::new(CAPTURE_STREAM_PENDING_LIMIT);
        let mut last_ocr: Option<u64> = None;
        let mut last_uia: Option<u64> = None;
        let mut snapshot = crate::sense::empty_observe(1);
        snapshot.ocr_words = vec![ocr_gate_word("hello")];
        snapshot.uia = vec![uia_gate_node("OK")];

        let (text, geometry) = accept_observed_capture_frames(
            &mut state,
            &snapshot,
            &mut last_ocr,
            &mut last_uia,
            [100, 101, 102, 103, 104],
            None,
        );
        assert!(
            text && geometry,
            "the first non-empty snapshot announces both kinds"
        );
        let events = state.drain();
        assert_eq!(events.len(), 2);
        let CaptureStreamEvent::Frame(text_frame) = &events[0] else {
            panic!("expected a text frame first");
        };
        assert_eq!(
            text_frame.source,
            CaptureSourceHandle::new(0, CaptureKind::Text)
        );
        assert_eq!(text_frame.flags, CaptureFrameFlags::KEYFRAME);
        assert_eq!(text_frame.bytes, 0);
        assert_eq!(text_frame.payload_ref, None);
        assert!(text_frame.diff_refs.is_empty());
        let CaptureStreamEvent::Frame(geometry_frame) = &events[1] else {
            panic!("expected a geometry frame second");
        };
        assert_eq!(
            geometry_frame.source,
            CaptureSourceHandle::new(0, CaptureKind::Geometry)
        );
        assert_eq!(geometry_frame.flags, CaptureFrameFlags::KEYFRAME);
        assert_eq!(geometry_frame.bytes, 0);
        assert_eq!(geometry_frame.payload_ref, None);

        // 300 identical idle observes (12 s at 25 Hz) add zero events and zero drops.
        for i in 0..300u64 {
            let start = 1_000 + i * 10;
            let (text, geometry) = accept_observed_capture_frames(
                &mut state,
                &snapshot,
                &mut last_ocr,
                &mut last_uia,
                [start, start + 1, start + 2, start + 3, start + 4],
                None,
            );
            assert!(!text && !geometry, "identical snapshot must stay silent");
            assert!(state.is_empty());
        }
        assert_eq!(state.dropped_events(), 0);

        // A material OCR change announces only the Text frame.
        snapshot.ocr_words[0].text = "world".into();
        let (text, geometry) = accept_observed_capture_frames(
            &mut state,
            &snapshot,
            &mut last_ocr,
            &mut last_uia,
            [10_000, 10_001, 10_002, 10_003, 10_004],
            None,
        );
        assert!(text);
        assert!(!geometry);
        assert_eq!(state.drain().len(), 1);

        // A material UIA change announces only the Geometry frame.
        snapshot.uia[0].name = "Cancel".into();
        let (text, geometry) = accept_observed_capture_frames(
            &mut state,
            &snapshot,
            &mut last_ocr,
            &mut last_uia,
            [11_000, 11_001, 11_002, 11_003, 11_004],
            None,
        );
        assert!(!text);
        assert!(geometry);
        assert_eq!(state.drain().len(), 1);

        // Empty snapshots never announce a frame, even after a non-empty one.
        snapshot.ocr_words.clear();
        snapshot.uia.clear();
        let (text, geometry) = accept_observed_capture_frames(
            &mut state,
            &snapshot,
            &mut last_ocr,
            &mut last_uia,
            [12_000, 12_001, 12_002, 12_003, 12_004],
            None,
        );
        assert!(!text && !geometry);
        assert!(state.is_empty());
    }

    #[test]
    fn uia_geometry_gating_prefers_the_show_diff_signal() {
        let mut state = CaptureStreamState::new(16);
        let mut last_ocr: Option<u64> = None;
        let mut last_uia: Option<u64> = None;
        let before = vec![uia_gate_node("alpha")];
        let after = vec![uia_gate_node("beta")];

        // First showDiff read: full tree (no previous snapshot yet).
        let mut full = crate::sense::empty_observe(2);
        full.diff_supported = Some(true);
        full.uia = before.clone();
        let (_, geometry) = accept_observed_capture_frames(
            &mut state,
            &full,
            &mut last_ocr,
            &mut last_uia,
            [100, 101, 102, 103, 104],
            None,
        );
        assert!(geometry, "the first full UIA tree announces Geometry");
        assert_eq!(state.drain().len(), 1);

        // showDiff delta with node changes announces Geometry.
        let mut delta = crate::sense::empty_observe(3);
        delta.diff_supported = Some(true);
        delta.diff_fallback = Some(false);
        delta.uia_diff = Some(crate::sense::diff_uia_snapshots(&before, &after, 50));
        let (_, geometry) = accept_observed_capture_frames(
            &mut state,
            &delta,
            &mut last_ocr,
            &mut last_uia,
            [200, 201, 202, 203, 204],
            None,
        );
        assert!(geometry, "a changed UIA delta announces Geometry");
        assert_eq!(state.drain().len(), 1);

        // The same delta repeated is not a new change.
        let (_, geometry) = accept_observed_capture_frames(
            &mut state,
            &delta,
            &mut last_ocr,
            &mut last_uia,
            [300, 301, 302, 303, 304],
            None,
        );
        assert!(!geometry);
        assert!(state.is_empty());

        // An empty showDiff delta (unchanged snapshot) is silence, repeatedly.
        delta.uia_diff = Some(crate::sense::diff_uia_snapshots(&after, &after, 50));
        for start in [400u64, 500] {
            let (_, geometry) = accept_observed_capture_frames(
                &mut state,
                &delta,
                &mut last_ocr,
                &mut last_uia,
                [start, start + 1, start + 2, start + 3, start + 4],
                None,
            );
            assert!(!geometry, "an empty diff delta must not announce Geometry");
            assert!(state.is_empty());
        }

        // A diff_fallback read returns the full tree, digested as tree content.
        let mut fallback = crate::sense::empty_observe(4);
        fallback.diff_supported = Some(true);
        fallback.diff_fallback = Some(true);
        fallback.uia = after.clone();
        let (_, geometry) = accept_observed_capture_frames(
            &mut state,
            &fallback,
            &mut last_ocr,
            &mut last_uia,
            [600, 601, 602, 603, 604],
            None,
        );
        assert!(geometry, "a fallback full tree announces Geometry");
        assert_eq!(state.drain().len(), 1);
        let (_, geometry) = accept_observed_capture_frames(
            &mut state,
            &fallback,
            &mut last_ocr,
            &mut last_uia,
            [700, 701, 702, 703, 704],
            None,
        );
        assert!(!geometry, "the unchanged fallback tree stays silent");
        assert!(state.is_empty());
    }

    #[test]
    fn observe_gated_frames_interleave_with_roi_frames_on_per_source_cursors() {
        let mut state = CaptureStreamState::new(32);
        accept_roi_capture(
            &mut state,
            0,
            [5000, 5001, 5002, 5003, 5004],
            0,
            0,
            16,
            16,
            1024,
        )
        .unwrap();
        let mut snapshot = crate::sense::empty_observe(5);
        snapshot.ocr_words = vec![ocr_gate_word("hi")];
        snapshot.uia = vec![uia_gate_node("Panel")];
        let mut last_ocr = None;
        let mut last_uia = None;
        // Text / Geometry cursors are empty: ticks far older than ROI's publish pass.
        let (text, geometry) = accept_observed_capture_frames(
            &mut state,
            &snapshot,
            &mut last_ocr,
            &mut last_uia,
            [100, 101, 102, 103, 104],
            None,
        );
        assert!(text && geometry);
        // Their next frame is clamped to their own publish tick (104), not ROI's 5004.
        snapshot.ocr_words[0].text = "bye".into();
        let roi = crate::protocol::Rect {
            x: 2,
            y: 3,
            width: 200,
            height: 100,
        };
        let (text, geometry) = accept_observed_capture_frames(
            &mut state,
            &snapshot,
            &mut last_ocr,
            &mut last_uia,
            [10, 11, 12, 13, 14],
            Some(roi),
        );
        assert!(text);
        assert!(!geometry);
        let last = state.last_frame().unwrap();
        assert_eq!(last.qpc_ticks, [104; CAPTURE_STAGE_COUNT]);
        assert_eq!(last.roi, Some(roi));
        assert_eq!(state.publish_seq(), Some(4));
    }

    #[cfg(windows)]
    #[test]
    fn ipc_shared_memory_publish_paths_write_real_metadata_tail() {
        use crate::shared_memory::{
            decode_shared_memory_frame_metadata, SharedMemoryBroker,
            SHARED_MEMORY_HEADER_BYTES,
        };
        let broker = SharedMemoryBroker::new();
        let payload = vec![9u8; 32];
        let cases: [(&str, &str, u64, u32); 3] = [
            ("window-capture", "bgra8", 0x1234_5678, SHM_KIND_WINDOW_CAPTURE),
            ("sam-mask", "mask8", 0, SHM_KIND_SAM_MASK),
            ("capture-roi", "bgra8", 0, SHM_KIND_CAPTURE_ROI),
        ];
        let mut kinds = std::collections::HashSet::new();
        for (prefix, format, hwnd, kind) in cases {
            let descriptor = publish_shared_frame(
                &broker, prefix, format, 2, 2, 0, 0, 7, &payload, hwnd, kind,
            )
            .expect("production shared-memory publish must succeed");
            let bytes = broker
                .read(&descriptor.name)
                .expect("read must not fail")
                .expect("mapping must remain retained");
            assert_eq!(bytes.len(), SHARED_MEMORY_HEADER_BYTES + payload.len());
            assert_eq!(&bytes[SHARED_MEMORY_HEADER_BYTES..], &payload[..]);

            let qpc_tick = u64::from_le_bytes(bytes[40..48].try_into().unwrap());
            let source_hwnd = u64::from_le_bytes(bytes[48..56].try_into().unwrap());
            let kind_and_flags = u32::from_le_bytes(bytes[56..60].try_into().unwrap());
            assert!(qpc_tick > 0, "{prefix}: qpcTick must be a real QPC sample");
            assert_eq!(source_hwnd, hwnd, "{prefix}: source hwnd");
            assert_eq!(kind_and_flags, kind, "{prefix}: kind bit");
            assert_ne!(kind_and_flags, 0, "{prefix}: nonzero kind");
            assert_eq!(
                bytes[60..64],
                [0u8; 4],
                "{prefix}: reserved tail word must be zero"
            );
            let decoded = decode_shared_memory_frame_metadata(&bytes).unwrap();
            assert_eq!(decoded.qpc_tick, qpc_tick);
            assert_eq!(decoded.source_hwnd, source_hwnd);
            assert_eq!(decoded.kind_and_flags, kind_and_flags);
            assert!(
                kinds.insert(kind_and_flags),
                "paths must carry distinct kind bits"
            );
            // Metadata is written inside an even seqlock window.
            let seq = u32::from_le_bytes(bytes[36..40].try_into().unwrap());
            assert_eq!(seq % 2, 0);
        }
        assert_eq!(kinds.len(), 3);
    }

    #[cfg(windows)]
    #[test]
    fn backdrop_synth_rpc_runs_real_bg_sampler_and_publishes_a_patch() {
        use crate::shared_memory::{decode_shared_memory_frame_metadata, SharedMemoryBroker};

        let broker = SharedMemoryBroker::new();
        let (w, h) = (64u32, 64u32);
        let mut bgra = vec![0u8; (w * h * 4) as usize];
        for px in bgra.chunks_exact_mut(4) {
            px[0] = 40;
            px[1] = 80;
            px[2] = 120;
            px[3] = 255;
        }
        let source = publish_shared_frame(&broker, "roi", "bgra8", w, h, 100, 200, 9, &bgra, 0, SHM_KIND_CAPTURE_ROI)
            .expect("source ROI publish");
        let params = serde_json::json!({
            "image": source,
            "bbox": { "x": 16, "y": 16, "width": 24, "height": 24 },
            "textureTile": false,
        });
        let response = synthesize_backdrop_response(901, &params, &broker);
        assert!(response.error.is_none(), "backdrop synth result should be ok: {response:?}");
        let value = response_result_json(&response);
        assert_eq!(value["method"], "solid_median");
        assert_eq!(value["width"], 24);
        assert_eq!(value["height"], 24);
        let name = value["shared"]["name"].as_str().expect("backdrop shared name");
        let shared = serde_json::from_value::<crate::shared_memory::SharedMemoryDescriptor>(value["shared"].clone())
            .expect("backdrop shared descriptor");
        assert_eq!((shared.origin_x, shared.origin_y), (116, 216));
        let bytes = broker.read(name).unwrap().expect("backdrop patch mapping retained");
        assert_eq!(bytes.len(), crate::shared_memory::SHARED_MEMORY_HEADER_BYTES + 24 * 24 * 4);
        let payload = &bytes[crate::shared_memory::SHARED_MEMORY_HEADER_BYTES..];
        assert_eq!(&payload[0..4], &[40, 80, 120, 255], "solid median BGRA pixel");
        assert_eq!(
            u32::from_le_bytes(bytes[crate::shared_memory::SHARED_MEMORY_KIND_AND_FLAGS_OFFSET..crate::shared_memory::SHARED_MEMORY_KIND_AND_FLAGS_OFFSET + 4]
                .try_into()
                .unwrap()),
            SHM_KIND_BACKDROP_PATCH,
        );
        assert_eq!(decode_shared_memory_frame_metadata(&bytes).unwrap().kind_and_flags, SHM_KIND_BACKDROP_PATCH);
    }

    #[cfg(windows)]
    #[test]
    fn backdrop_synth_rpc_ghost_omits_shared_and_rejects_out_of_roi_bbox() {
        use crate::shared_memory::SharedMemoryBroker;

        let broker = SharedMemoryBroker::new();
        let (w, h) = (16u32, 16u32);
        let mut checker = vec![0u8; (w * h * 4) as usize];
        for y in 0..h as usize {
            for x in 0..w as usize {
                let off = (y * w as usize + x) * 4;
                let v = if ((x / 2) + (y / 2)) % 2 == 0 { 0 } else { 255 };
                checker[off] = v;
                checker[off + 1] = v;
                checker[off + 2] = v;
                checker[off + 3] = 255;
            }
        }
        let source = publish_shared_frame(&broker, "roi", "bgra8", w, h, 0, 0, 3, &checker, 0, SHM_KIND_CAPTURE_ROI)
            .expect("checker ROI publish");
        let params = serde_json::json!({
            "image": source,
            "bbox": { "x": 4, "y": 4, "width": 8, "height": 8 },
            "textureTile": false,
        });
        let response = synthesize_backdrop_response(902, &params, &broker);
        assert!(response.error.is_none());
        let value = response_result_json(&response);
        assert_eq!(value["method"], "ghost_slot_fallback");
        assert!(value.get("shared").is_none(), "ghost fallback must not fake patch pixels");

        let bad = serde_json::json!({
            "image": source,
            "bbox": { "x": 12, "y": 12, "width": 8, "height": 8 },
            "textureTile": false,
        });
        let response = synthesize_backdrop_response(903, &bad, &broker);
        assert!(response.error.is_some(), "out-of-ROI bbox must be rejected");
    }


    #[cfg(windows)]
    #[test]
    fn capture_roi_publish_path_writes_source_hwnd_to_metadata_and_stream_source() {
        use crate::shared_memory::{decode_shared_memory_frame_metadata, SharedMemoryBroker};

        let broker = SharedMemoryBroker::new();
        let state = Mutex::new(CaptureStreamState::new(8));
        let bgra = vec![7u8; 8 * 4 * 4];

        let response = publish_roi_response_with(
            &broker,
            &state,
            42,
            8,
            4,
            10,
            20,
            17,
            &bgra,
            CaptureQpcSampler::start(),
            0x1234,
        );
        assert!(response.error.is_none(), "capture roi publish must succeed");
        let value = response_result_json(&response);
        let name = value["shared"]["name"]
            .as_str()
            .expect("shared descriptor name");
        let bytes = broker.read(name).unwrap().expect("mapping retained");
        assert_eq!(
            u64::from_le_bytes(bytes[48..56].try_into().unwrap()),
            0x1234,
            "source_hwnd must land in shared-memory tail [48..56)"
        );
        assert_eq!(
            u32::from_le_bytes(bytes[56..60].try_into().unwrap()),
            SHM_KIND_CAPTURE_ROI
        );
        assert_eq!(
            decode_shared_memory_frame_metadata(&bytes)
                .unwrap()
                .source_hwnd,
            0x1234
        );
        assert_eq!(
            value["captureStream"]["source"]["hwnd"], 0x1234,
            "accept_roi_capture must get the real source handle"
        );
        assert_eq!(value["captureStream"]["source"]["kind"], "roi");

        // Default unknown (0) stays 0 in both the metadata tail and the cursor.
        let response = publish_roi_response_with(
            &broker,
            &state,
            43,
            8,
            4,
            10,
            20,
            18,
            &bgra,
            CaptureQpcSampler::start(),
            0,
        );
        assert!(response.error.is_none());
        let value = response_result_json(&response);
        let name = value["shared"]["name"]
            .as_str()
            .expect("shared descriptor name");
        let bytes = broker.read(name).unwrap().expect("mapping retained");
        assert_eq!(u64::from_le_bytes(bytes[48..56].try_into().unwrap()), 0);
        assert_eq!(value["captureStream"]["source"]["hwnd"], 0);
    }

    #[cfg(windows)]
    #[test]
    fn sam_mask_publish_path_writes_source_hwnd_metadata_and_defaults_unknown_to_zero() {
        use crate::shared_memory::{decode_shared_memory_frame_metadata, SharedMemoryBroker};

        let broker = SharedMemoryBroker::new();
        let mask = mask(8, 4, vec![3, 4, 20, 5]);
        let response = publish_sam_mask_response(77, &broker, &mask, 0x4321);
        assert!(response.error.is_none(), "sam mask publish must succeed");
        let value = response_result_json(&response);
        let name = value["shared"]["name"]
            .as_str()
            .expect("shared descriptor name");
        let bytes = broker.read(name).unwrap().expect("mapping retained");
        assert_eq!(
            u64::from_le_bytes(bytes[48..56].try_into().unwrap()),
            0x4321,
            "source_hwnd must land in shared-memory tail [48..56)"
        );
        assert_eq!(
            u32::from_le_bytes(bytes[56..60].try_into().unwrap()),
            SHM_KIND_SAM_MASK
        );
        assert_eq!(
            decode_shared_memory_frame_metadata(&bytes)
                .unwrap()
                .source_hwnd,
            0x4321
        );

        // An absent sourceHwnd normalizes to unknown (0) in sam-mask metadata.
        let response = publish_sam_mask_response(78, &broker, &mask, None::<u64>.unwrap_or(0));
        assert!(response.error.is_none());
        let value = response_result_json(&response);
        let name = value["shared"]["name"]
            .as_str()
            .expect("shared descriptor name");
        let bytes = broker.read(name).unwrap().expect("mapping retained");
        assert_eq!(u64::from_le_bytes(bytes[48..56].try_into().unwrap()), 0);
        assert_eq!(
            u32::from_le_bytes(bytes[56..60].try_into().unwrap()),
            SHM_KIND_SAM_MASK
        );
    }

    #[test]
    fn observe_qpc_metadata_attaches_to_result_and_capture_meta() {
        let mut result = crate::sense::empty_observe(7);
        result.capture = Some(crate::protocol::CaptureFrameMeta {
            frame_seq: 3,
            timestamp_qpc_us: 99,
            width: 4,
            height: 5,
            dirty_rects: Vec::new(),
            qpc_ticks: None,
            qpc_freq_hz: None,
        });
        let ticks = [10, 11, 12, 13, 14];
        attach_observe_qpc_metadata(&mut result, ticks);
        assert_eq!(result.qpc_ticks, Some(ticks));
        let capture = result.capture.as_ref().unwrap();
        assert_eq!(capture.qpc_ticks, Some(ticks));
        let freq = crate::protocol::qpc_freq_hz();
        #[cfg(windows)]
        assert!(freq > 0, "the cached QueryPerformanceFrequency must be usable");
        if freq > 0 {
            assert_eq!(result.qpc_freq_hz, Some(freq));
            assert_eq!(capture.qpc_freq_hz, Some(freq));
        } else {
            assert_eq!(result.qpc_freq_hz, None);
            assert_eq!(capture.qpc_freq_hz, None);
        }
        let json = serde_json::to_value(&result).unwrap();
        assert_eq!(json["qpcTicks"], serde_json::json!([10, 11, 12, 13, 14]));
        assert_eq!(
            json["capture"]["qpcTicks"],
            serde_json::json!([10, 11, 12, 13, 14])
        );
        if freq > 0 {
            assert_eq!(json["qpcFreqHz"], freq);
            assert_eq!(json["capture"]["qpcFreqHz"], freq);
        } else {
            assert!(json.get("qpcFreqHz").is_none());
            assert!(json["capture"].get("qpcFreqHz").is_none());
        }
        // The legacy observe shape stays absent when the sampler never attached.
        let legacy = serde_json::to_value(crate::sense::empty_observe(7)).unwrap();
        assert!(legacy.get("qpcTicks").is_none());
        assert!(legacy.get("qpcFreqHz").is_none());
        // Same start/finish sequence as the observe handler, via the test seam.
        let mut sampled = crate::sense::empty_observe(8);
        let mut sampler = CaptureQpcSampler::start_with(scripted_capture_tick);
        let _ = sampler.advance();
        let sampled_ticks = sampler.finish();
        attach_observe_qpc_metadata(&mut sampled, sampled_ticks);
        assert!(sampled_ticks.windows(2).all(|pair| pair[0] <= pair[1]));
        assert_eq!(sampled.qpc_ticks, Some(sampled_ticks));
        assert_eq!(sampled.qpc_freq_hz, (freq > 0).then_some(freq));
    }

    fn scripted_capture_tick() -> u64 {
        42
    }

}

#[cfg(windows)]
mod platform {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::windows::named_pipe::ServerOptions;
    use tokio::sync::watch;

    pub async fn run_ipc_server(
        daemon: Arc<Layer1Daemon>,
        shutdown_tx: watch::Sender<bool>,
        shutdown_rx: watch::Receiver<bool>,
    ) -> Result<(), String> {
        // Instance pool: a single-instance acceptor makes every concurrent client race
        // ERROR_PIPE_BUSY in the window between connect and re-creation (test suites and
        // the MCP long-lived connection hit this constantly). Four independent accept
        // loops mean four simultaneous connects are served without client-side waiting.
        let mut acceptors = Vec::new();
        for (pool_size, pipe_name) in [
            (4usize, crate::protocol::PIPE_NAME),
            (2usize, crate::protocol::LEGACY_PIPE_NAME),
        ] {
            for _ in 0..pool_size {
                acceptors.push(tokio::spawn(accept_loop(
                    daemon.clone(),
                    shutdown_tx.clone(),
                    shutdown_rx.clone(),
                    pipe_name,
                )));
            }
        }
        for acceptor in acceptors {
            if let Err(err) = acceptor.await {
            tracing::error!(error = %err, "named pipe acceptor task panicked; pool capacity degraded");
        }
        }
        Ok(())
    }

    async fn accept_loop(
        daemon: Arc<Layer1Daemon>,
        shutdown_tx: watch::Sender<bool>,
        mut shutdown_rx: watch::Receiver<bool>,
        pipe_name: &'static str,
    ) -> Result<(), String> {
        loop {
            if *shutdown_rx.borrow() {
                return Ok(());
            }
            // Transient pipe creation/connect failures must never kill the listener:
            // a daemon whose pipe vanishes while the process stays alive is the worst
            // possible failure mode (observed on real hardware — process "Responding"
            // yet clients get ERROR_FILE_NOT_FOUND).
            let server = match create_restricted_pipe_server(pipe_name) {
                Ok(server) => server,
                Err(err) => {
                    tracing::warn!(error = %err, "named pipe creation failed; retrying");
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                    continue;
                }
            };
            tokio::select! {
                connected = server.connect() => {
                    if let Err(err) = connected {
                        tracing::warn!(error = %err, "named pipe connect failed; recreating");
                        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                        continue;
                    }
                    let daemon = daemon.clone();
                    let shutdown_tx = shutdown_tx.clone();
                    tokio::spawn(async move {
                        if let Err(err) = handle_pipe_client(server, daemon, shutdown_tx).await {
                            tracing::warn!(error = %err, "layer1 IPC client ended with error");
                        }
                    });
                }
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        return Ok(());
                    }
                }
            }
        }
    }

    /// Exact method name for child-process registration (matched on the parsed method,
    /// never on raw line substrings — issue #112).
    const TRACK_PROCESS_METHOD: &str = "layer1.trackProcess";

    /// Creates one named-pipe server instance with a DACL bound to the daemon's real
    /// process-token User SID and remote clients rejected (issue #112). Fail-closed:
    /// an SDDL conversion error aborts creation instead of falling back to the default
    /// named-pipe descriptor (which also grants access to Everyone/anonymous).
    fn create_restricted_pipe_server(
        pipe_name: &'static str,
    ) -> Result<tokio::net::windows::named_pipe::NamedPipeServer, String> {
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::LocalFree;
        use windows::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
        use windows::Win32::Security::SECURITY_ATTRIBUTES;
        let sddl = crate::shared_memory::current_user_sddl()?;
        let sddl_wide: Vec<u16> = format!("{sddl}\0").encode_utf16().collect();
        let mut sd = windows::Win32::Security::PSECURITY_DESCRIPTOR(std::ptr::null_mut());
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PCWSTR::from_raw(sddl_wide.as_ptr()),
                1, // SDDL_REVISION_1
                &mut sd,
                None,
            )
            .map_err(|err| format!("pipe DACL conversion failed: {err}"))?;
            struct SecurityDescriptorGuard(windows::Win32::Security::PSECURITY_DESCRIPTOR);
            impl Drop for SecurityDescriptorGuard {
                fn drop(&mut self) {
                    if !self.0 .0.is_null() {
                        unsafe {
                            let _ = LocalFree(Some(windows::Win32::Foundation::HLOCAL(self.0 .0)));
                        }
                    }
                }
            }
            let _sd_guard = SecurityDescriptorGuard(sd);
            let mut attrs = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: sd.0,
                bInheritHandle: false.into(),
            };
            let mut options = ServerOptions::new();
            options.reject_remote_clients(true);
            // SAFETY: `attrs` is a valid SECURITY_ATTRIBUTES whose descriptor stays alive
            // for the duration of this call (guarded above).
            options
                .create_with_security_attributes_raw(
                    pipe_name,
                    &mut attrs as *mut SECURITY_ATTRIBUTES as *mut core::ffi::c_void,
                )
                .map_err(|err| format!("CreateNamedPipeW failed: {err}"))
        }
    }

    enum BoundedLine {
        Line(String),
        Eof,
        TooLarge,
        InvalidUtf8,
    }

    /// Round101: fixed structured response for a frame that is not valid UTF-8.
    /// It carries no id and never reflects or logs the malformed bytes.
    fn invalid_utf8_frame_response() -> RpcResponse {
        RpcResponse::err(0, -32700, "parse error: IPC request frame is not valid UTF-8")
    }

    /// Reads one `\n`-terminated line with a hard byte cap (issue #112). Unlike
    /// `Lines::next_line`, an endless line can never grow the buffer past
    /// [`MAX_IPC_LINE_BYTES`]: once the cap would be exceeded the caller gets
    /// `TooLarge` and the partial buffer is dropped.
    async fn read_line_bounded<R>(reader: &mut R) -> std::io::Result<BoundedLine>
    where
        R: tokio::io::AsyncBufRead + Unpin,
    {
        let mut buf: Vec<u8> = Vec::new();
        loop {
            let available = reader.fill_buf().await?;
            if available.is_empty() {
                if buf.is_empty() {
                    return Ok(BoundedLine::Eof);
                }
                break;
            }
            if let Some(pos) = available.iter().position(|byte| *byte == b'\n') {
                if buf.len().saturating_add(pos) > MAX_IPC_LINE_BYTES {
                    return Ok(BoundedLine::TooLarge);
                }
                buf.extend_from_slice(&available[..pos]);
                reader.consume(pos + 1);
                break;
            }
            if buf.len().saturating_add(available.len()) > MAX_IPC_LINE_BYTES {
                return Ok(BoundedLine::TooLarge);
            }
            buf.extend_from_slice(available);
            let consumed = available.len();
            reader.consume(consumed);
        }
        if buf.last() == Some(&b'\r') {
            buf.pop();
        }
        match String::from_utf8(buf) {
            Ok(line) => Ok(BoundedLine::Line(line)),
            Err(_) => Ok(BoundedLine::InvalidUtf8),
        }
    }

    async fn write_response_line(
        write_half: &mut tokio::io::WriteHalf<tokio::net::windows::named_pipe::NamedPipeServer>,
        response: &RpcResponse,
        timeout: Duration,
    ) -> Result<(), String> {
        let mut encoded =
            encode_response(response).map_err(|err| format!("IPC encode failed: {err}"))?;
        encoded.push('\n');
        tokio::time::timeout(timeout, write_half.write_all(encoded.as_bytes()))
            .await
            .map_err(|_| "IPC write timed out; dropping frozen client".to_string())?
            .map_err(|err| format!("IPC write failed: {err}"))
    }

    fn track_process_response(
        request: &RpcRequest,
        child_job: Option<&crate::host::JobGuard>,
    ) -> RpcResponse {
        let id = request.id.unwrap_or(0);
        let pid = request
            .params
            .get("pid")
            .and_then(Value::as_u64)
            // Defense-in-depth (handoff item): reject malformed or suicidal
            // registrations before the u32 cast — pid 0 is not a process, a cast
            // truncation would job-assign an unrelated process, and registering
            // the daemon itself would make any client disconnect kill the daemon.
            .filter(|pid| {
                *pid != 0 && *pid <= u32::MAX as u64 && *pid as u32 != std::process::id()
            });
        let Some(pid) = pid else {
            return RpcResponse::err(id, -32602, "layer1.trackProcess requires a valid pid");
        };
        let result = child_job
            .ok_or_else(|| "child job unavailable".to_string())
            .and_then(|job| crate::host::assign_pid_to_job(job, pid as u32));
        match &result {
            Ok(()) => tracing::info!(pid, "child process joined connection-scoped job"),
            Err(err) => tracing::warn!(pid, error = %err, "trackProcess failed"),
        }
        RpcResponse::ok(id, serde_json::json!({ "tracked": result.is_ok() }))
    }

    async fn handle_pipe_client(
        pipe: tokio::net::windows::named_pipe::NamedPipeServer,
        daemon: Arc<Layer1Daemon>,
        shutdown_tx: watch::Sender<bool>,
    ) -> Result<(), String> {
        // Connection-scoped identity (issue #97/#98): prepared tokens, drag capture and
        // ink state are attributed to this client id, so its disconnect reclaims only
        // what it owns and never clears another client's state.
        let client_id = daemon.next_client_id.fetch_add(1, Ordering::Relaxed);
        // Child-process herding (issue #68): the client may register spawned helper
        // processes (eyetrax sidecar, calibration scripts) via layer1.trackProcess.
        // They join a kill-on-close job owned by this connection; when the client
        // disconnects — crash, restart, or clean exit — the kernel reaps them all
        // in the same instant. No polling, no powershell, no zombies.
        let child_job = crate::host::create_child_job().ok().map(Arc::new);
        // Graceful disconnect degradation (issue #97 / ADR-2b / Refs #373): any exit
        // path — client crash, write timeout, read error, panic-unwind through ? —
        // discards this connection's prepared tokens, and when this connection was the
        // LAST active interaction owner, invokes `reset_interaction_capture_state()`
        // (clearing transient drag/swallow/pointer capture, active spatial ink, and
        // stale ADR-2b hit regions so orphaned overlays never keep eating clicks).
        // Read-only/background pipe disconnects and non-final concurrent owners leave
        // live hit regions and capture state untouched; a reconnecting runtime re-syncs
        // L1 hit regions on reconnect.
        struct DisconnectCleanup {
            daemon: Arc<Layer1Daemon>,
            client_id: u64,
        }
        impl Drop for DisconnectCleanup {
            fn drop(&mut self) {
                let released = self.daemon.release_client_session(self.client_id);
                tracing::info!(
                    client_id = self.client_id,
                    prepared_tokens = released,
                    "IPC client disconnected — released connection-scoped tokens and input state"
                );
            }
        }
        let _disconnect_cleanup = DisconnectCleanup {
            daemon: Arc::clone(&daemon),
            client_id,
        };
        let (read_half, write_half) = tokio::io::split(pipe);
        // One serialized writer shared by synchronous replies and detached act.commit
        // completions, so concurrent responses can never interleave on the wire.
        let write_half = Arc::new(tokio::sync::Mutex::new(write_half));
        let mut lines = BufReader::new(read_half);
        loop {
            let line = match read_line_bounded(&mut lines)
                .await
                .map_err(|err| format!("IPC read failed: {err}"))?
            {
                BoundedLine::Eof => break,
                BoundedLine::TooLarge => {
                    // Reject and drop: the partial line buffer is freed with this scope
                    // and DisconnectCleanup reclaims the connection's resources.
                    let response = RpcResponse::err(
                        0,
                        -32700,
                        format!("IPC request line exceeds {MAX_IPC_LINE_BYTES} bytes"),
                    );
                    let mut writer = write_half.lock().await;
                    let _ = write_response_line(&mut writer, &response, Duration::from_secs(1)).await;
                    return Err(format!(
                        "IPC request line exceeded {MAX_IPC_LINE_BYTES} bytes; dropped client"
                    ));
                }
                BoundedLine::InvalidUtf8 => {
                    // Round101: report a structured parse error before dropping, using
                    // fixed text and no id (the invalid frame cannot provide one). Never
                    // echo the malformed bytes into the response or any log payload.
                    let response = invalid_utf8_frame_response();
                    let mut writer = write_half.lock().await;
                    let _ = write_response_line(&mut writer, &response, Duration::from_secs(1)).await;
                    return Err("IPC request line is not valid UTF-8; dropped client".into());
                }
                BoundedLine::Line(line) => line,
            };
            if line.trim().is_empty() {
                continue;
            }
            // Single JSON parse per request; the parsed method routes trackProcess
            // exactly (issues #98/#112 — the old raw-line substring check misrouted
            // requests whose payload happened to mention `layer1.trackProcess`).
            let parsed = tokio::task::spawn_blocking(move || parse_request(&line))
                .await
                .map_err(|err| format!("IPC parser join failed: {err}"))?;
            let response = match parsed {
                Ok(request) => {
                    if let Some(rejection) = request_envelope_rejection(&request) {
                        // Round101: reject a missing/non-numeric id or wrong jsonrpc
                        // version before TRACK_PROCESS/act.commit/documentText special
                        // routes or any other dispatch can run a side effect.
                        rejection
                    } else if request.method == TRACK_PROCESS_METHOD {
                        track_process_response(&request, child_job.as_deref())
                    } else if request.method == METHOD_ACT_COMMIT {
                        // Long text injection runs inside commit for seconds at a time.
                        // Detach it from this connection's read loop: later observe/paint/
                        // other requests are read and served while injection is in flight,
                        // preserving the Model-Bound Only zero-extra-latency redline (issue
                        // #101/#127). The JSON-RPC id routes the late reply on the shared
                        // serialized writer; clients already match responses by id.
                        let id = request.id.unwrap_or(0);
                        let daemon = Arc::clone(&daemon);
                        let shutdown_tx = shutdown_tx.clone();
                        let write_half = Arc::clone(&write_half);
                        tokio::spawn(async move {
                            let response = match tokio::task::spawn_blocking(move || {
                                daemon.handle_rpc_for_client(&request, &shutdown_tx, client_id)
                            })
                            .await
                            {
                                Ok(response) => response,
                                Err(err) => RpcResponse::err(
                                    id,
                                    -32603,
                                    format!("IPC worker join failed: {err}"),
                                ),
                            };
                            let mut writer = write_half.lock().await;
                            if let Err(err) =
                                write_response_line(&mut writer, &response, Duration::from_secs(5))
                                    .await
                            {
                                tracing::warn!(error = %err, "async act.commit response write failed");
                            }
                        });
                        continue;
                    } else if request.method == "layer1.documentText"
                        || request.method == DOCUMENT_VECTORS_METHOD
                    {
                        // Async handlers (issues #94/#104/#119, Refs #374): PDF parsing
                        // and vector extraction run on Tokio's blocking pool instead of
                        // occupying the IPC worker.
                        daemon
                            .handle_rpc_async_for_client(&request, &shutdown_tx, client_id)
                            .await
                    } else {
                        let daemon = daemon.clone();
                        let shutdown_tx = shutdown_tx.clone();
                        tokio::task::spawn_blocking(move || {
                            daemon.handle_rpc_for_client(&request, &shutdown_tx, client_id)
                        })
                        .await
                        .map_err(|err| format!("IPC worker join failed: {err}"))?
                    }
                }
                Err(err) => RpcResponse::err(0, -32700, format!("parse error: {err}")),
            };
            // A write that cannot complete within a few seconds means the client is
            // frozen or dead-but-not-closed (suspended process, jammed event loop).
            // Dropping the connection then is a feature, not a failure: it releases the
            // connection-scoped Job Object so the kernel reaps that client's helpers.
            {
                let mut writer = write_half.lock().await;
                write_response_line(&mut writer, &response, Duration::from_secs(5)).await?;
            }
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[tokio::test]
        async fn read_line_bounded_enforces_cap_and_handles_eof() {
            let data = b"{\"a\":1}\nsecond\r\n".as_slice();
            let mut reader = BufReader::new(data);
            match read_line_bounded(&mut reader).await.unwrap() {
                BoundedLine::Line(line) => assert_eq!(line, "{\"a\":1}"),
                _ => panic!("expected first line"),
            }
            match read_line_bounded(&mut reader).await.unwrap() {
                BoundedLine::Line(line) => assert_eq!(line, "second"),
                _ => panic!("expected second line without CR"),
            }
            assert!(matches!(
                read_line_bounded(&mut reader).await.unwrap(),
                BoundedLine::Eof
            ));

            // One byte past the cap without a newline -> rejected, buffer is bounded.
            let huge = vec![b'x'; MAX_IPC_LINE_BYTES + 1];
            let mut reader = BufReader::new(huge.as_slice());
            assert!(matches!(
                read_line_bounded(&mut reader).await.unwrap(),
                BoundedLine::TooLarge
            ));
            // Exactly at the cap followed by a newline is accepted.
            let mut exact = vec![b'y'; MAX_IPC_LINE_BYTES];
            exact.push(b'\n');
            let mut reader = BufReader::new(exact.as_slice());
            match read_line_bounded(&mut reader).await.unwrap() {
                BoundedLine::Line(line) => assert_eq!(line.len(), MAX_IPC_LINE_BYTES),
                _ => panic!("expected a line at exactly the cap"),
            }
            // Invalid UTF-8 is reported separately instead of being lossy-parsed.
            let invalid = [0xff_u8, 0xfe, b'\n'];
            let mut reader = BufReader::new(invalid.as_slice());
            assert!(matches!(
                read_line_bounded(&mut reader).await.unwrap(),
                BoundedLine::InvalidUtf8
            ));
        }

        #[tokio::test]
        async fn round101_bounded_reader_handles_blank_crlf_eof_truncated_json_and_invalid_utf8() {
            let data: &[u8] = b"\n\r\n  \t\n{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"x\"}";
            let mut reader = BufReader::new(data);
            for _ in 0..3 {
                match read_line_bounded(&mut reader).await.unwrap() {
                    BoundedLine::Line(line) => assert!(line.trim().is_empty()),
                    _ => panic!("expected a blank frame"),
                }
            }
            // EOF terminates a final unterminated line and returns it as a frame;
            // the next read is a clean Eof (no retained partial buffer).
            match read_line_bounded(&mut reader).await.unwrap() {
                BoundedLine::Line(line) => {
                    assert_eq!(line, "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"x\"}");
                    assert!(parse_request(&line).is_ok());
                }
                _ => panic!("expected final unterminated line before EOF"),
            }
            assert!(matches!(read_line_bounded(&mut reader).await.unwrap(), BoundedLine::Eof));

            // Truncated JSON at EOF is delivered to the parser, which rejects it as
            // a structured parse error rather than waiting forever or panicking.
            let mut reader = BufReader::new(&b"{\"jsonrpc\":\"2.0\""[..]);
            match read_line_bounded(&mut reader).await.unwrap() {
                BoundedLine::Line(line) => assert!(parse_request(&line).is_err()),
                _ => panic!("expected truncated final frame"),
            }
            assert!(matches!(read_line_bounded(&mut reader).await.unwrap(), BoundedLine::Eof));

            // Invalid UTF-8 is classified before String/JSON construction, both
            // terminated and as an unterminated final read; it must never panic.
            let terminated: &[u8] = &[b'{', 0xff, b'}', b'\n'];
            let mut reader = BufReader::new(terminated);
            assert!(matches!(read_line_bounded(&mut reader).await.unwrap(), BoundedLine::InvalidUtf8));
            let unterminated: &[u8] = &[0xc3];
            let mut reader = BufReader::new(unterminated);
            assert!(matches!(read_line_bounded(&mut reader).await.unwrap(), BoundedLine::InvalidUtf8));
            let mut empty = BufReader::new(&b""[..]);
            assert!(matches!(read_line_bounded(&mut empty).await.unwrap(), BoundedLine::Eof));

            // The invalid-UTF-8 path gets a fixed structured JSON-RPC parse error
            // with id 0 and never echoes the malformed bytes.
            let response = invalid_utf8_frame_response();
            let wire = serde_json::to_value(&response).unwrap();
            assert_eq!(wire["id"], 0);
            assert_eq!(wire["error"]["code"], -32700);
            assert!(wire["error"]["message"].as_str().unwrap().contains("UTF-8"));
            assert!(wire.get("result").is_none());
        }

        #[test]
        fn input_health_zero_is_omitted_and_nonzero_serializes_camel_case() {
            assert_eq!(input_health_snapshot(0, 0, 7), None, "fallback alone is not a drop");
            let mut healthy = crate::sense::empty_observe(42);
            assert!(serde_json::to_value(&healthy).unwrap().get("inputHealth").is_none());
            healthy.input_health = input_health_snapshot(2, 0, 1);
            let value = serde_json::to_value(&healthy).unwrap();
            assert_eq!(value["inputHealth"]["outboxDrops"], 2);
            assert_eq!(value["inputHealth"]["mouseForwardDrops"], 0);
            assert_eq!(value["inputHealth"]["criticalFallbackEnqueues"], 1);
            let roundtrip: ObserveResult = serde_json::from_value(value).unwrap();
            assert_eq!(roundtrip.input_health.as_ref().unwrap().outbox_drops, 2);
            let legacy: ObserveResult = serde_json::from_value(serde_json::json!({"tsMs": 1})).unwrap();
            assert_eq!(legacy.input_health, None, "older payloads remain valid");
            healthy.input_health = input_health_snapshot(1, 0, 0);
            let value = serde_json::to_value(&healthy).unwrap();
            assert!(value["inputHealth"].get("criticalFallbackEnqueues").is_none());
        }

        #[test]
        fn pdf_backend_status_is_optional_camel_case_and_legacy_payloads_stay_valid() {
            let mut healthy = crate::sense::empty_observe(42);
            assert!(
                serde_json::to_value(&healthy).unwrap().get("pdfBackend").is_none(),
                "a healthy observe must not carry pdfBackend"
            );
            healthy.pdf_backend = Some(crate::document_text::PdfBackendStatus {
                requested: "auto".to_string(),
                active: "lopdf".to_string(),
                loaded: false,
                reason: Some(format!(
                    "{}: pdfium library unavailable; using lopdf",
                    crate::document_text::PDF_BACKEND_UNAVAILABLE_CODE
                )),
            });
            let value = serde_json::to_value(&healthy).unwrap();
            assert_eq!(value["pdfBackend"]["requested"], "auto");
            assert_eq!(value["pdfBackend"]["active"], "lopdf");
            assert_eq!(value["pdfBackend"]["loaded"], false);
            assert!(value["pdfBackend"]["reason"]
                .as_str()
                .unwrap()
                .contains("pdf_backend_unavailable"));
            let roundtrip: ObserveResult = serde_json::from_value(value).unwrap();
            let status = roundtrip.pdf_backend.as_ref().unwrap();
            assert_eq!(status.requested, "auto");
            assert_eq!(status.active, "lopdf");
            assert!(status.is_degraded());
            let legacy: ObserveResult =
                serde_json::from_value(serde_json::json!({"tsMs": 1})).unwrap();
            assert_eq!(legacy.pdf_backend, None, "older payloads remain valid");
        }

        #[test]
        fn child_session_launch_opt_in_requires_explicit_bool() {
            let none = child_session_launch_opt_in(&serde_json::json!({}));
            assert!(!none.child_session);
            assert!(!none.accept_unverified_sku);
            let false_value = child_session_launch_opt_in(&serde_json::json!({"childSession": false}));
            assert!(!false_value.child_session);
            let yes = child_session_launch_opt_in(&serde_json::json!({"childSession": true}));
            assert!(yes.child_session);
            assert!(!yes.accept_unverified_sku);
            let sku = child_session_launch_opt_in(&serde_json::json!({"childSession": true, "acceptUnverifiedSku": true}));
            assert!(sku.accept_unverified_sku);
            let snake = child_session_launch_opt_in(&serde_json::json!({"childSession": true, "accept_unverified_sku": true}));
            assert!(snake.accept_unverified_sku);
        }

        #[test]
        fn child_session_gate_error_response_is_typed_and_routes_main_session_uia() {
            let response = child_session_gate_error_response(
                61,
                BackendGateError {
                    code: LaunchGateCode::TransportUnreachable,
                    message: "loopback listener unavailable".to_string(),
                },
            );
            assert_eq!(response.id, 61);
            let error = response.error.expect("gate denial must be a JSON-RPC error");
            assert_eq!(error.code, -32080);
            assert!(error.message.contains("transport_unreachable"));
            let data = error.data.expect("typed gate data");
            assert_eq!(data["code"], "transport_unreachable");
            assert_eq!(data["route"], "main_session_uia");
            assert_eq!(data["message"], "loopback listener unavailable");
        }
    }
}


#[cfg(test)]
mod ambient_typing_ipc_tests {
    use super::*;
    use crate::ambient_typing::{AmbientTypingFocusKind, AmbientTypingKeyEvent, AmbientTypingRuntime};

    const KEY_A: u32 = 0x41;

    fn status(runtime: &AmbientTypingRuntime) -> AmbientTypingStatus {
        ambient_typing_rpc_result(METHOD_AMBIENT_TYPING_STATUS, &serde_json::json!({}), runtime)
            .expect("status RPC")
    }

    fn set_enabled(runtime: &AmbientTypingRuntime, enabled: bool) -> Result<AmbientTypingStatus, String> {
        ambient_typing_rpc_result(
            METHOD_AMBIENT_TYPING_SET_ENABLED,
            &serde_json::json!({"enabled": enabled}),
            runtime,
        )
    }

    fn set_blank(runtime: &AmbientTypingRuntime, key: u64) -> Result<AmbientTypingStatus, String> {
        ambient_typing_rpc_result(
            METHOD_AMBIENT_TYPING_SET_FOCUS,
            &serde_json::json!({"kind": "blank_desktop", "focusKey": key}),
            runtime,
        )
    }

    #[test]
    fn ambient_typing_ipc_default_is_disabled_and_toggle_is_live_without_restart() {
        let runtime = AmbientTypingRuntime::new();
        let initial = status(&runtime);
        assert!(!initial.enabled);
        assert!(!initial.armed);
        assert_eq!(initial.focus_kind, None);
        assert_eq!(initial.buffered_chars, 0);
        // Default disabled: an ordinary printable key is zero-swallow and no buffer.
        let pass = runtime.handle_key(AmbientTypingKeyEvent::key_down(KEY_A), 1);
        assert!(!pass.swallow());
        assert!(pass.call_next_hook_ex());
        assert_eq!(runtime.buffered_chars(), 0);

        // Live IPC enable without restart; but no focus summary yet => not armed.
        let enabled = set_enabled(&runtime, true).expect("enable");
        assert!(enabled.enabled);
        assert!(!enabled.armed);
        assert!(!runtime.handle_key(AmbientTypingKeyEvent::key_down(KEY_A), 2).swallow());

        // Feed blank-desktop focus summary and capture one physical printable key.
        let focused = set_blank(&runtime, 77).expect("focus");
        assert!(focused.enabled && focused.armed);
        assert_eq!(focused.focus_kind, Some(AmbientTypingFocusKind::BlankDesktop));
        assert_eq!(focused.focus_key, Some(77));
        assert_eq!(focused.ime_composing, false);
        assert!(runtime.handle_key(AmbientTypingKeyEvent::key_down(KEY_A), 3).swallow());
        let captured = status(&runtime);
        assert!(captured.capturing);
        assert_eq!(captured.buffered_chars, 1);
        assert_eq!(captured.armed, true);
        let wire = serde_json::to_value(&captured).expect("status serializes");
        assert_eq!(wire["focusKind"], serde_json::json!("blank_desktop"));
        assert_eq!(wire["focusKey"], serde_json::json!(77));
        assert_eq!(wire["bufferedChars"], serde_json::json!(1));

        // Disable via IPC without restart: buffer clears and the next key fails open.
        let disabled = set_enabled(&runtime, false).expect("disable");
        assert!(!disabled.enabled);
        assert!(!disabled.armed);
        assert_eq!(disabled.focus_kind, None, "toggle clears stale focus");
        assert_eq!(disabled.buffered_chars, 0);
        assert!(!disabled.capturing);
        let after_disable = runtime.handle_key(AmbientTypingKeyEvent::key_down(KEY_A), 4);
        assert!(!after_disable.swallow());
        assert!(after_disable.call_next_hook_ex());

        // Re-enable requires fresh focus; no stale admission from before disable.
        let reenabled = set_enabled(&runtime, true).expect("re-enable");
        assert!(reenabled.enabled);
        assert!(!reenabled.armed);
        assert!(!runtime.handle_key(AmbientTypingKeyEvent::key_down(KEY_A), 5).swallow());
        assert!(set_blank(&runtime, 78).expect("fresh focus").armed);
        assert!(runtime.handle_key(AmbientTypingKeyEvent::key_down(KEY_A), 6).swallow());
    }

    #[test]
    fn ambient_typing_ipc_focus_summaries_fail_closed_on_unsafe_ime_and_bad_params() {
        let runtime = AmbientTypingRuntime::new();
        set_enabled(&runtime, true).unwrap();
        set_blank(&runtime, 1).unwrap();
        assert!(runtime.handle_key(AmbientTypingKeyEvent::key_down(KEY_A), 1).swallow());
        assert_eq!(runtime.buffered_chars(), 1);
        for (kind, expected) in [
            ("editable", AmbientTypingFocusKind::Editable),
            ("secure_input", AmbientTypingFocusKind::SecureInput),
            ("window", AmbientTypingFocusKind::Window),
            ("unknown", AmbientTypingFocusKind::Unknown),
        ] {
            let s = set_blank(&runtime, 1).unwrap();
            assert!(s.armed);
            assert!(runtime.handle_key(AmbientTypingKeyEvent::key_down(KEY_A), 2).swallow());
            let updated = ambient_typing_rpc_result(
                METHOD_AMBIENT_TYPING_SET_FOCUS,
                &serde_json::json!({"kind": kind, "focusKey": 2}),
                &runtime,
            )
            .unwrap();
            assert_eq!(updated.focus_kind, Some(expected));
            assert!(!updated.armed, "{kind} must fail closed");
            assert_eq!(updated.buffered_chars, 0, "{kind} resets buffer");
            assert!(!runtime.handle_key(AmbientTypingKeyEvent::key_down(KEY_A), 3).swallow());
        }
        // IME-composing focus is never armed; clearing it requires a fresh blank focus.
        set_blank(&runtime, 1).unwrap();
        let ime = ambient_typing_rpc_result(
            METHOD_AMBIENT_TYPING_SET_FOCUS,
            &serde_json::json!({"kind": "blank_desktop", "focusKey": 1, "imeComposing": true}),
            &runtime,
        )
        .unwrap();
        assert!(ime.ime_composing);
        assert!(!ime.armed);
        assert!(!runtime.handle_key(AmbientTypingKeyEvent::key_down(KEY_A), 4).swallow());
        let still_ime = ambient_typing_rpc_result(
            METHOD_AMBIENT_TYPING_SET_ENABLED,
            &serde_json::json!({"enabled": true}),
            &runtime,
        )
        .unwrap();
        assert!(!still_ime.armed, "same enable value must not clear IME state");

        // Malformed setFocus (unknown kind or wrong focusKey type) disables fail-closed.
        for bad in [
            serde_json::json!({"kind": "not_a_kind"}),
            serde_json::json!({"kind": "blank_desktop", "focusKey": "nope"}),
            serde_json::json!({}),
            serde_json::json!({"kind": "blank_desktop", "focusKey": -1}),
        ] {
            let rt = AmbientTypingRuntime::new();
            set_enabled(&rt, true).unwrap();
            set_blank(&rt, 5).unwrap();
            assert!(rt.handle_key(AmbientTypingKeyEvent::key_down(KEY_A), 1).swallow());
            let err = ambient_typing_rpc_result(METHOD_AMBIENT_TYPING_SET_FOCUS, &bad, &rt);
            assert!(err.is_err(), "malformed focus params must error: {bad}");
            let s = status(&rt);
            assert!(!s.enabled, "malformed focus RPC disables gate");
            assert!(!s.armed);
            assert_eq!(s.focus_kind, None);
            assert_eq!(s.buffered_chars, 0);
        }
        // Malformed setEnabled params also fail closed (not fail-open).
        let rt = AmbientTypingRuntime::new();
        set_enabled(&rt, true).unwrap();
        set_blank(&rt, 5).unwrap();
        let err = ambient_typing_rpc_result(
            METHOD_AMBIENT_TYPING_SET_ENABLED,
            &serde_json::json!({"enabled": "yes"}),
            &rt,
        );
        assert!(err.is_err());
        let s = status(&rt);
        assert!(!s.enabled && !s.armed && s.focus_kind.is_none());
    }

    #[test]
    fn ambient_typing_readonly_status_is_detached_from_global_control_plane() {
        let runtime = AmbientTypingRuntime::new();
        let s = status(&runtime);
        assert!(!s.enabled && !s.capturing && s.buffered_chars == 0);
        let json = serde_json::to_string(&s).unwrap();
        assert!(json.contains("\"enabled\":false"));
        // Explicitly verify method strings and default env parse never opt in silently.
        assert_eq!(METHOD_AMBIENT_TYPING_STATUS, "layer1.ambientTyping.status");
        assert_eq!(METHOD_AMBIENT_TYPING_SET_ENABLED, "layer1.ambientTyping.setEnabled");
        assert_eq!(METHOD_AMBIENT_TYPING_SET_FOCUS, "layer1.ambientTyping.setFocus");
        assert!(!crate::ambient_typing::parse_ambient_typing_enabled_env(None));
        assert!(!crate::ambient_typing::parse_ambient_typing_enabled_env(Some("")));
        assert!(!crate::ambient_typing::parse_ambient_typing_enabled_env(Some("false")));
        assert!(crate::ambient_typing::parse_ambient_typing_enabled_env(Some(" TRUE ")));
        assert!(crate::ambient_typing::parse_ambient_typing_enabled_env(Some("1")));
    }

    #[test]
    fn overlay_capture_visible_rpc_contract_is_strict_and_defaults_false() {
        assert_eq!(METHOD_OVERLAY_CAPTURE_VISIBLE_STATUS, "layer1.overlayCaptureVisible.status");
        assert_eq!(METHOD_OVERLAY_CAPTURE_VISIBLE_SET_ENABLED, "layer1.overlayCaptureVisible.setEnabled");
        assert_eq!(parse_overlay_capture_visible_enabled(&serde_json::json!({"enabled": true})), Ok(true));
        assert_eq!(parse_overlay_capture_visible_enabled(&serde_json::json!({"enabled": false})), Ok(false));
        assert!(parse_overlay_capture_visible_enabled(&serde_json::json!({})).is_err());
        assert!(parse_overlay_capture_visible_enabled(&serde_json::json!({"enabled": "true"})).is_err());
        assert!(!crate::overlay::overlay_capture_visible());
    }

    #[cfg(windows)]
    #[test]
    fn overlay_awakening_rpc_contract_is_explicit_and_reports_texture_budget() {
        use crate::overlay::{AwakeningOutcome, AwakeningRequest};
        assert_eq!(METHOD_OVERLAY_AWAKENING, "layer1.overlay.awakening");

        match overlay_awakening_request(&serde_json::json!({"action": "trigger"})).unwrap() {
            AwakeningRequest::Trigger { max_radius_px, stagger_s, ring_duration_s } => {
                assert!((max_radius_px - 1500.0).abs() < 1e-3);
                assert!((stagger_s - 0.045).abs() < 1e-5);
                assert!((ring_duration_s - 0.36).abs() < 1e-5);
            }
            other => panic!("expected trigger, got {other:?}"),
        }
        assert_eq!(
            overlay_awakening_request(&serde_json::json!({"action": "status"})).unwrap(),
            AwakeningRequest::Status
        );
        assert_eq!(
            overlay_awakening_request(&serde_json::json!({"action": "dissolve", "reason": "input.nack"})).unwrap(),
            AwakeningRequest::Dissolve { reason: "input.nack".to_string() }
        );
        assert_eq!(
            overlay_awakening_request(&serde_json::json!({"action": "cancel"})).unwrap(),
            AwakeningRequest::Dissolve { reason: "rpc".to_string() }
        );

        // Malformed types/ranges/unknown actions fail closed before the overlay thread.
        for bad in [
            serde_json::json!({}),
            serde_json::json!({"action": "boom"}),
            serde_json::json!({"action": "trigger", "maxRadiusPx": "1500"}),
            serde_json::json!({"action": "trigger", "maxRadiusPx": 0}),
            serde_json::json!({"action": "trigger", "maxRadiusPx": 4097}),
            serde_json::json!({"action": "trigger", "staggerMs": -1}),
            serde_json::json!({"action": "trigger", "ringDurationMs": 9000}),
            serde_json::json!({"action": "trigger", "staggerMs": 1e-45}),
            serde_json::json!({"action": "trigger", "ringDurationMs": 1e-45}),
            serde_json::json!({"action": "trigger", "reason": "input.nack"}),
            serde_json::json!({"action": "dissolve", "maxRadiusPx": 1500}),
            serde_json::json!({"action": "status", "reason": "x"}),
            serde_json::json!({"action": "status", "unexpected": true}),
        ] {
            assert!(overlay_awakening_request(&bad).is_err(), "must reject {bad}");
        }

        // Structural output: the one shared texture budget and the offset/scale math
        // are emitted as plain JSON, so smoke scripts need not trust comments.
        let plan = crate::overlay_dcomp::build_awakening_wave_plan(5, 1500.0, 0.045, 0.36).unwrap();
        let placements = crate::overlay_dcomp::build_awakening_ring_placements(&plan, 640.0, 360.0).unwrap();
        let outcome = AwakeningOutcome {
            action: "trigger".to_string(),
            changed: true,
            available: true,
            active: true,
            generation: 3,
            ring_count: placements.len(),
            center_x: 640.0,
            center_y: 360.0,
            max_radius_px: 1500.0,
            duration_ms: 540,
            texture_dim_px: crate::overlay_dcomp::AWAKENING_RING_TEXTURE_DIM_PX,
            texture_bytes: crate::overlay_dcomp::AWAKENING_RING_TEXTURE_BYTES,
            texture_budget_bytes: crate::overlay_dcomp::AWAKENING_RING_TEXTURE_BUDGET_BYTES,
            placements,
        };
        let value = overlay_awakening_outcome_value(&outcome);
        assert_eq!(value["texture"]["dimensionPx"], 512);
        assert_eq!(value["texture"]["bytes"], 1_048_576);
        assert_eq!(value["texture"]["budgetBytes"], 4 * 1024 * 1024);
        assert!(value["texture"]["bytes"].as_u64().unwrap() <= 4 * 1024 * 1024);
        assert!((value["texture"]["innerRatio"].as_f64().unwrap() - 0.72).abs() < 1e-6);
        assert_eq!(value["texture"]["localCenterPx"], 256.0);
        assert_eq!(value["ringCount"], 5);
        assert_eq!(value["placements"].as_array().unwrap().len(), 5);
        assert!(value["scaleRule"].as_str().unwrap().contains("offset=(center-localCenter)/scale"));
        // First placement is the innermost ring (outer 403.1 px); scale = outer/baseOuter.
        let first_scale = value["placements"][0]["scale"].as_f64().unwrap();
        let first_outer = value["placements"][0]["outerRadiusPx"].as_f64().unwrap();
        let base_outer = value["texture"]["baseOuterRadiusPx"].as_f64().unwrap();
        assert!((first_scale - first_outer / base_outer).abs() < 1e-6);
        let first_offset = value["placements"][0]["offsetX"].as_f64().unwrap();
        let expected_offset = (640.0 - 256.0) / first_scale;
        assert!((first_offset - expected_offset).abs() < 1e-3);
    }

    #[test]
    fn layer1_readonly_state_and_hit_regions_report_bounds_style_and_capture() {
        assert_eq!(METHOD_LAYER1_STATE, "layer1.state");
        assert_eq!(METHOD_LAYER1_HIT_REGIONS, "layer1.hitRegions");
        let snapshot = crate::overlay::OverlayStateSnapshot {
            components: vec![crate::overlay::OverlayStateComponent {
                id: "card-1".to_string(),
                kind: "callout".to_string(),
                bounds: crate::protocol::Rect { x: 100, y: 50, width: 200, height: 100 },
                l1_owned: true,
            }],
            ex_style: 0x0008_0020,
            capture_visible: true,
        };
        let state = layer1_state_value(&snapshot);
        assert_eq!(state["activeComponentIds"][0], "card-1");
        assert_eq!(state["components"][0]["bounds"]["x"], 100);
        assert_eq!(state["components"][0]["bounds"]["width"], 200);
        assert_eq!(state["components"][0]["l1Owned"], true);
        assert_eq!(state["exStyle"], 0x0008_0020);
        assert_eq!(state["captureVisible"], true);
        assert_eq!(state["capture"]["affinity"], "none");

        let claims = crate::claims::ClaimSnapshot {
            epoch: 7,
            hit_regions: vec![crate::claims::HitRegionClaim {
                x: 110, y: 60, width: 40, height: 30, owner: "runtime",
            }],
            ..Default::default()
        };
        let regions = layer1_hit_regions_value(&snapshot, &claims);
        assert_eq!(regions["epoch"], 7);
        assert_eq!(regions["hitRegionCount"], 1);
        assert_eq!(regions["hitRegions"][0]["x"], 110);
        assert_eq!(regions["hitRegions"][0]["width"], 40);
        assert_eq!(regions["hitRegions"][0]["owner"], "runtime");
        assert_eq!(regions["hitRegions"][0]["componentId"], "card-1");
        assert_eq!(regions["components"][0]["bounds"]["height"], 100);
    }

    #[test]
    fn callout_payloads_route_to_l1_but_plain_text_stays_l0() {
        assert!(l1_render_component_payload(&serde_json::json!({
            "kind": "callout", "content": "drag me"
        })));
        assert!(!l1_render_component_payload(&serde_json::json!({
            "kind": "text", "content": "plain"
        })));
    }

    #[test]
    fn interaction_owners_ignore_unowned_disconnects_and_reset_only_after_last_owner() {
        let tracker = InteractionOwners::new();
        tracker.claim(0);
        assert!(!tracker.release_and_should_reset(0));
        assert!(!tracker.release_and_should_reset(42));

        tracker.claim(1);
        assert!(!tracker.release_and_should_reset(99));

        tracker.claim(2);
        assert!(!tracker.release_and_should_reset(1));
        assert!(tracker.release_and_should_reset(2));
        assert!(!tracker.release_and_should_reset(2));
    }
    #[test]
    fn observe_and_ai_status_always_expose_the_same_tsf_host_contract() {
        let mut observed = crate::sense::empty_observe(123);
        attach_observe_tsf_host(&mut observed);
        let snapshot = observed
            .tsf_host
            .as_ref()
            .expect("native observe always attaches tsfHost");
        let wire = serde_json::to_value(&observed).unwrap();
        let tsf = wire
            .get("tsfHost")
            .and_then(Value::as_object)
            .expect("camelCase tsfHost at the observe top level");
        let allowed = [
            "routingActive",
            "candidateVisible",
            "candidateSeen",
            "commitSeen",
            "queueDrops",
            "unavailableReason",
            "keySinkDegradedReason",
        ];
        assert!(
            tsf.keys().all(|key| allowed.contains(&key.as_str())),
            "tsfHost must not add fields outside the TS strict contract: {tsf:?}"
        );
        assert_eq!(tsf["routingActive"].as_bool(), Some(snapshot.routing_active));
        assert_eq!(tsf["candidateVisible"].as_bool(), Some(snapshot.candidate_visible));
        if snapshot.routing_active {
            assert!(snapshot.unavailable_reason.is_none());
            assert!(tsf.get("unavailableReason").is_none());
        } else {
            assert!(
                tsf
                    .get("unavailableReason")
                    .and_then(Value::as_str)
                    .is_some_and(|reason| !reason.is_empty()),
                "a non-routing host must report an honest unavailable reason"
            );
        }

        let mut ai = crate::ai_service::AiStatus {
            tsf_host: Some(snapshot.clone()),
            ..Default::default()
        };
        let ai_wire = serde_json::to_value(&ai).unwrap();
        let ai_tsf = ai_wire
            .get("tsfHost")
            .and_then(Value::as_object)
            .expect("layer1.ai.status exposes tsfHost at its top level");
        assert_eq!(ai_tsf, tsf, "ai.status and observe share the tsfHost contract");

        ai.tsf_host = None;
        let bare = serde_json::to_value(&ai).unwrap();
        assert!(bare.get("tsfHost").is_none(), "older callers remain source/wire compatible");
    }
}

#[cfg(windows)]
pub use platform::run_ipc_server;

#[cfg(not(windows))]
pub async fn run_ipc_server(
    _daemon: Arc<Layer1Daemon>,
    _shutdown_tx: tokio::sync::watch::Sender<bool>,
    _shutdown_rx: tokio::sync::watch::Receiver<bool>,
) -> Result<(), String> {
    Err("win-layer1 IPC is only available on Windows named pipes".into())
}
