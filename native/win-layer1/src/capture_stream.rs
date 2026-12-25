//! Universal capture stream metadata + incremental diff-event contract (#156).
//!
//! One low-latency, metadata-only envelope for every capture shape the layer
//! produces: pixel ROIs, recognised text, and vector geometry. Capture
//! backends keep owning their buffers and hand over an opaque `payload_ref`;
//! this module never copies payload bytes. The envelope carries the source
//! identity (hwnd + capture kind), a monotonic frame sequence, five QPC
//! timestamps for the pipeline stages (grab -> copy -> encode -> diff ->
//! publish), byte counts / flags, and references to incremental diff patches.
//!
//! Validation is split into pure functions ([validate_qpc_ticks],
//! [validate_frame], [validate_transition]) so any producer can use the same
//! rules without the state machine. [CaptureStreamState] adds the transition
//! behaviour shared by all scenarios: sequence-gap padding, automatic diff
//! events for a frame's `diff_refs`, and a bounded pending queue that
//! coalesces adjacent events instead of growing without bound.
//!
//! There is deliberately no app-specific logic here.

use std::collections::VecDeque;
use std::fmt;

use serde::{Deserialize, Serialize};

/// Number of QPC stage timestamps stored in `CaptureStreamFrame::qpc_ticks`.
pub const CAPTURE_STAGE_COUNT: usize = 5;

/// QPC tick index: the frame was obtained from the capture backend.
pub const CAPTURE_STAGE_GRAB: usize = 0;
/// QPC tick index: pixels / text / geometry were copied or referenced.
pub const CAPTURE_STAGE_COPY: usize = 1;
/// QPC tick index: the payload was encoded (or encoded lazily for zero-copy).
pub const CAPTURE_STAGE_ENCODE: usize = 2;
/// QPC tick index: the incremental diff was computed.
pub const CAPTURE_STAGE_DIFF: usize = 3;
/// QPC tick index: the frame / event was published to consumers.
pub const CAPTURE_STAGE_PUBLISH: usize = 4;

/// Names of the five QPC stages, in tick order.
pub const CAPTURE_STAGE_NAMES: [&str; CAPTURE_STAGE_COUNT] =
    ["grab", "copy", "encode", "diff", "publish"];

/// Screen-space rectangle in physical pixels (same shape as the IPC `Rect`).
/// Width and height are positive; the origin may be negative on multi-monitor
/// desktops.
pub type CaptureRect = crate::protocol::Rect;

/// What a capture frame's payload contains.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CaptureKind {
    /// Pixel region ("ROI") capture, typically a BGRA bitmap.
    Roi,
    /// Recognised text (OCR lines / words).
    Text,
    /// Vector geometry (boxes, paths, shapes).
    Geometry,
}

/// Stable identity of a capture source: the window handle plus what its
/// frames carry. `hwnd == 0` denotes a global / virtual-desktop source.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureSourceHandle {
    pub hwnd: isize,
    pub kind: CaptureKind,
}

impl CaptureSourceHandle {
    pub const fn new(hwnd: isize, kind: CaptureKind) -> Self {
        Self { hwnd, kind }
    }
}

/// Bit flags carried by a [CaptureStreamFrame].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct CaptureFrameFlags(pub u32);

impl CaptureFrameFlags {
    pub const NONE: Self = Self(0);
    /// Complete baseline for this source: consumers may drop older state.
    pub const KEYFRAME: Self = Self(1 << 0);
    /// No fresh payload this frame (the backend's skip path). `bytes` must be
    /// zero and `diff_refs` must be empty.
    pub const SKIPPED: Self = Self(1 << 1);
    /// The payload covers only `CaptureStreamFrame::roi`, not the whole source.
    pub const PARTIAL: Self = Self(1 << 2);

    pub const fn bits(self) -> u32 {
        self.0
    }

    pub const fn is_empty(self) -> bool {
        self.0 == 0
    }

    pub const fn contains(self, other: Self) -> bool {
        self.0 & other.0 == other.0
    }

    pub const fn union(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }
}

impl std::ops::BitOr for CaptureFrameFlags {
    type Output = Self;

    fn bitor(self, rhs: Self) -> Self::Output {
        self.union(rhs)
    }
}

/// Reference to one changed screen-space rectangle produced for a frame.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureDiffRef {
    /// Frame that produced this changed rectangle (matches the owning frame).
    pub frame_seq: u64,
    /// Changed region in physical screen pixels.
    pub rect: CaptureRect,
    /// Encoded patch bytes attributable to this rectangle (0 if unknown).
    #[serde(default)]
    pub bytes: u32,
}

/// Metadata for one captured frame of any kind. It never owns the payload:
/// `payload_ref` is an opaque backend token (shared-memory slot, pooled frame
/// id, geometry-table generation) that the producer resolves without a copy.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureStreamFrame {
    /// Monotonic frame number. Gaps are accounted for by
    /// [CaptureStreamEvent::Padding].
    pub frame_seq: u64,
    /// Window handle plus capture kind.
    pub source: CaptureSourceHandle,
    /// QPC ticks for grab, copy, encode, diff, publish - nondecreasing.
    pub qpc_ticks: [u64; CAPTURE_STAGE_COUNT],
    /// Backend payload size in bytes (0 on a skipped frame).
    pub bytes: u32,
    pub flags: CaptureFrameFlags,
    /// Incremental diff rectangles; the state machine emits a diff event for
    /// them when present.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub diff_refs: Vec<CaptureDiffRef>,
    /// Region of the screen this frame covers, when the backend knows it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roi: Option<CaptureRect>,
    /// Opaque backend token for the zero-copy payload; never dereferenced here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload_ref: Option<u64>,
}

impl CaptureStreamFrame {
    pub fn is_skipped(&self) -> bool {
        self.flags.contains(CaptureFrameFlags::SKIPPED)
    }

    pub fn is_keyframe(&self) -> bool {
        self.flags.contains(CaptureFrameFlags::KEYFRAME)
    }

    /// The incremental diff event described by this frame, when it has refs
    /// and is not a skipped frame.
    pub fn diff_event(&self) -> Option<CaptureDiffEvent> {
        if self.is_skipped() || self.diff_refs.is_empty() {
            return None;
        }
        Some(CaptureDiffEvent {
            frame_seq: self.frame_seq,
            source: self.source,
            diff_refs: self.diff_refs.clone(),
            bytes: self
                .diff_refs
                .iter()
                .fold(0u32, |total, diff_ref| total.saturating_add(diff_ref.bytes)),
        })
    }
}

/// Incremental changed rectangles for one frame.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureDiffEvent {
    pub frame_seq: u64,
    pub source: CaptureSourceHandle,
    pub diff_refs: Vec<CaptureDiffRef>,
    /// Total encoded patch bytes referenced by `diff_refs`.
    pub bytes: u32,
}

/// Sequence-gap padding for skipped or missing frame numbers.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureStreamPadding {
    /// Last observed frame sequence before the gap.
    pub after_seq: u64,
    /// Next frame sequence that follows the gap.
    pub next_seq: u64,
}

impl CaptureStreamPadding {
    /// Number of frame numbers missing between `after_seq` and `next_seq`.
    pub fn missing_frames(&self) -> u64 {
        self.next_seq
            .saturating_sub(self.after_seq)
            .saturating_sub(1)
    }
}

/// Unified stream event envelope.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CaptureStreamEvent {
    /// A metadata envelope for a captured frame of any kind.
    Frame(CaptureStreamFrame),
    /// Incremental changed rectangles for a frame.
    Diff(CaptureDiffEvent),
    /// Padding for missing frame numbers so consumers can advance cursors.
    Padding(CaptureStreamPadding),
}

impl CaptureStreamEvent {
    /// Frame sequence this event belongs to. Padding reports the next frame.
    pub fn frame_seq(&self) -> u64 {
        match self {
            Self::Frame(frame) => frame.frame_seq,
            Self::Diff(diff) => diff.frame_seq,
            Self::Padding(padding) => padding.next_seq,
        }
    }

    pub fn is_padding(&self) -> bool {
        matches!(self, Self::Padding(_))
    }
}

/// Why a frame or diff event cannot enter the stream.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CaptureStreamError {
    /// Stage `stage` reported a QPC tick earlier than the previous stage.
    QpcRegressed {
        stage: usize,
        previous: u64,
        current: u64,
    },
    /// A frame's grab tick happened before the previous frame's publish tick.
    QpcWentBackwards { previous_publish: u64, grab: u64 },
    /// Frame sequence numbers must strictly increase.
    SequenceNotAdvancing { last_seq: u64, frame_seq: u64 },
    /// A diff ref names a different frame than its owning frame.
    DiffRefFrameMismatch { frame_seq: u64, ref_seq: u64 },
    /// A diff rectangle has a non-positive width or height.
    DiffRefEmptyRect,
    /// A frame ROI has a non-positive width or height.
    EmptyRoi,
    /// A skipped frame must not carry bytes or diff refs.
    SkippedFrameHasPayload,
    /// A skipped frame cannot also be a keyframe.
    SkippedFrameIsKeyframe,
    /// A diff event arrived before the first frame.
    DiffWithoutFrame,
    /// A diff event names a different frame than the most recent frame.
    DiffFrameMismatch { frame_seq: u64, diff_seq: u64 },
    /// A diff event carries no diff refs.
    EmptyDiff,
}

impl fmt::Display for CaptureStreamError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::QpcRegressed {
                stage,
                previous,
                current,
            } => write!(
                f,
                "capture QPC regressed at stage {} ({}): {} -> {}",
                stage,
                CAPTURE_STAGE_NAMES.get(*stage).copied().unwrap_or("unknown"),
                previous,
                current
            ),
            Self::QpcWentBackwards {
                previous_publish,
                grab,
            } => write!(
                f,
                "capture QPC grabbed at {} before the previous publish tick {}",
                grab, previous_publish
            ),
            Self::SequenceNotAdvancing { last_seq, frame_seq } => write!(
                f,
                "capture frame sequence did not advance: last {} next {}",
                last_seq, frame_seq
            ),
            Self::DiffRefFrameMismatch { frame_seq, ref_seq } => write!(
                f,
                "capture diff ref frame {} does not match frame {}",
                ref_seq, frame_seq
            ),
            Self::DiffRefEmptyRect => write!(f, "capture diff ref rectangle is empty"),
            Self::EmptyRoi => write!(f, "capture frame ROI is empty"),
            Self::SkippedFrameHasPayload => {
                write!(f, "skipped capture frame must not carry bytes or diff refs")
            }
            Self::SkippedFrameIsKeyframe => {
                write!(f, "skipped capture frame cannot be a keyframe")
            }
            Self::DiffWithoutFrame => write!(f, "capture diff event arrived without a frame"),
            Self::DiffFrameMismatch { frame_seq, diff_seq } => write!(
                f,
                "capture diff frame {} does not match latest frame {}",
                diff_seq, frame_seq
            ),
            Self::EmptyDiff => write!(f, "capture diff event carries no refs"),
        }
    }
}

impl std::error::Error for CaptureStreamError {}

fn rect_is_valid(rect: &CaptureRect) -> bool {
    rect.width > 0 && rect.height > 0
}

/// Validate the five QPC stage ticks: every stage must be >= the previous one
/// (equal ticks are allowed for fast stages).
pub fn validate_qpc_ticks(
    ticks: &[u64; CAPTURE_STAGE_COUNT],
) -> Result<(), CaptureStreamError> {
    let mut previous = ticks[0];
    for (stage, &current) in ticks.iter().enumerate().skip(1) {
        if current < previous {
            return Err(CaptureStreamError::QpcRegressed {
                stage,
                previous,
                current,
            });
        }
        previous = current;
    }
    Ok(())
}

/// Validate everything a single frame can be checked for without history.
pub fn validate_frame(frame: &CaptureStreamFrame) -> Result<(), CaptureStreamError> {
    validate_qpc_ticks(&frame.qpc_ticks)?;
    if frame.flags.contains(CaptureFrameFlags::SKIPPED) {
        if frame.flags.contains(CaptureFrameFlags::KEYFRAME) {
            return Err(CaptureStreamError::SkippedFrameIsKeyframe);
        }
        if frame.bytes != 0 || !frame.diff_refs.is_empty() {
            return Err(CaptureStreamError::SkippedFrameHasPayload);
        }
    }
    if let Some(roi) = &frame.roi {
        if !rect_is_valid(roi) {
            return Err(CaptureStreamError::EmptyRoi);
        }
    }
    for diff_ref in &frame.diff_refs {
        if diff_ref.frame_seq != frame.frame_seq {
            return Err(CaptureStreamError::DiffRefFrameMismatch {
                frame_seq: frame.frame_seq,
                ref_seq: diff_ref.frame_seq,
            });
        }
        if !rect_is_valid(&diff_ref.rect) {
            return Err(CaptureStreamError::DiffRefEmptyRect);
        }
    }
    Ok(())
}

/// Validate two consecutive frames: strict sequence increase, no QPC
/// regression across frames, and a valid successor frame.
pub fn validate_transition(
    previous: &CaptureStreamFrame,
    next: &CaptureStreamFrame,
) -> Result<(), CaptureStreamError> {
    validate_frame(next)?;
    if next.frame_seq <= previous.frame_seq {
        return Err(CaptureStreamError::SequenceNotAdvancing {
            last_seq: previous.frame_seq,
            frame_seq: next.frame_seq,
        });
    }
    let previous_publish = previous.qpc_ticks[CAPTURE_STAGE_PUBLISH];
    let grab = next.qpc_ticks[CAPTURE_STAGE_GRAB];
    if grab < previous_publish {
        return Err(CaptureStreamError::QpcWentBackwards {
            previous_publish,
            grab,
        });
    }
    Ok(())
}

/// Reader for one raw clock tick: `QueryPerformanceCounter` on Windows.
pub type QpcTickReader = fn() -> u64;

/// Read one tick from the real Windows `QueryPerformanceCounter`.
///
/// A failed or negative reading (or one that went backwards on a skewed core)
/// is clamped to the highest tick seen so far, so this reader alone is
/// monotonic non-decreasing across threads and frames. On non-Windows hosts a
/// process-monotonic elapsed-nanosecond counter keeps the module compilable.
#[cfg(windows)]
pub fn query_performance_counter_tick() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static LAST: AtomicU64 = AtomicU64::new(0);
    let mut counter = 0i64;
    let read_ok = unsafe {
        windows::Win32::System::Performance::QueryPerformanceCounter(&mut counter).is_ok()
    };
    if !read_ok || counter < 0 {
        return LAST.load(Ordering::Relaxed);
    }
    let raw = counter as u64;
    // `fetch_max` returns the previous maximum: the clamped tick is the larger
    // of that and the current raw reading.
    LAST.fetch_max(raw, Ordering::Relaxed).max(raw)
}

/// Non-Windows stand-in for [`query_performance_counter_tick`]: elapsed
/// nanoseconds since first use, clamped monotonic. Windows always uses QPC.
#[cfg(not(windows))]
pub fn query_performance_counter_tick() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::OnceLock;
    use std::time::Instant;
    static START: OnceLock<Instant> = OnceLock::new();
    static LAST: AtomicU64 = AtomicU64::new(0);
    let elapsed = START.get_or_init(Instant::now).elapsed().as_nanos();
    let raw = elapsed.min(u64::MAX as u128) as u64;
    LAST.fetch_max(raw, Ordering::Relaxed).max(raw)
}

/// Sample all five stages from an injected tick reader (the pure test seam),
/// clamping any regression. The returned ticks are always non-decreasing.
pub fn sample_qpc_stages_with<F: FnMut() -> u64>(
    mut read_tick: F,
) -> [u64; CAPTURE_STAGE_COUNT] {
    let mut ticks = [0u64; CAPTURE_STAGE_COUNT];
    let mut previous = 0u64;
    for slot in ticks.iter_mut() {
        previous = previous.max(read_tick());
        *slot = previous;
    }
    ticks
}

/// Sample all five stages from the real QPC clock (grab -> copy -> encode ->
/// diff -> publish). Readings are non-decreasing even if QPC repeats a tick.
pub fn sample_qpc_stages() -> [u64; CAPTURE_STAGE_COUNT] {
    sample_qpc_stages_with(query_performance_counter_tick)
}

/// Incremental five-stage QPC sampler used by production capture paths.
///
/// [`CaptureQpcSampler::start`] records the `grab` tick; each call to
/// [`CaptureQpcSampler::advance`] records the next stage (`copy`, `encode`,
/// `diff`, `publish`). Ticks are clamped to the previous stage so a clock
/// anomaly can never make [`validate_qpc_ticks`] reject the sample.
pub struct CaptureQpcSampler {
    read_tick: QpcTickReader,
    ticks: [u64; CAPTURE_STAGE_COUNT],
    next_stage: usize,
    last: u64,
}

impl CaptureQpcSampler {
    /// Start sampling at the `grab` stage using the real Windows QPC.
    pub fn start() -> Self {
        Self::start_with(query_performance_counter_tick)
    }

    /// Start sampling with an injected tick reader (production uses QPC).
    pub fn start_with(read_tick: QpcTickReader) -> Self {
        let mut sampler = Self {
            read_tick,
            ticks: [0; CAPTURE_STAGE_COUNT],
            next_stage: 0,
            last: 0,
        };
        sampler.advance();
        sampler
    }

    /// Record the next stage's tick, clamped to be >= the previous stage.
    /// Returns `None` once all five stages have been recorded.
    pub fn advance(&mut self) -> Option<u64> {
        if self.next_stage >= CAPTURE_STAGE_COUNT {
            return None;
        }
        let tick = (self.read_tick)().max(self.last);
        self.last = tick;
        self.ticks[self.next_stage] = tick;
        self.next_stage += 1;
        Some(tick)
    }

    /// Number of stage ticks recorded so far (0..=5).
    pub fn stages_recorded(&self) -> usize {
        self.next_stage
    }

    /// Tick of the most recently recorded stage (0 before `grab`).
    pub fn last_tick(&self) -> u64 {
        self.last
    }

    /// Fill any unrecorded stages with the last tick and return all five.
    pub fn finish(mut self) -> [u64; CAPTURE_STAGE_COUNT] {
        while self.next_stage < CAPTURE_STAGE_COUNT {
            self.advance();
        }
        self.ticks
    }
}

/// Transition state + bounded pending queue for one capture stream.
pub struct CaptureStreamState {
    pending: VecDeque<CaptureStreamEvent>,
    pending_limit: usize,
    last_frame: Option<CaptureStreamFrame>,
    dropped_events: u64,
    coalesced_events: u64,
}

impl CaptureStreamState {
    /// Create a state whose pending queue holds at most `pending_limit` events
    /// (values below 1 are clamped to 1).
    pub fn new(pending_limit: usize) -> Self {
        Self {
            pending: VecDeque::new(),
            pending_limit: pending_limit.max(1),
            last_frame: None,
            dropped_events: 0,
            coalesced_events: 0,
        }
    }

    pub fn pending_limit(&self) -> usize {
        self.pending_limit
    }

    pub fn pending_len(&self) -> usize {
        self.pending.len()
    }

    pub fn is_empty(&self) -> bool {
        self.pending.is_empty()
    }

    pub fn last_frame(&self) -> Option<&CaptureStreamFrame> {
        self.last_frame.as_ref()
    }

    /// Next strictly increasing frame sequence for a producer: 1 before any
    /// frame was accepted, otherwise the last frame's sequence + 1.
    pub fn next_frame_seq(&self) -> u64 {
        self.last_frame
            .as_ref()
            .map(|frame| frame.frame_seq.saturating_add(1))
            .unwrap_or(1)
    }

    /// Events evicted because the pending queue was full.
    pub fn dropped_events(&self) -> u64 {
        self.dropped_events
    }

    /// Events merged into an adjacent pending event.
    pub fn coalesced_events(&self) -> u64 {
        self.coalesced_events
    }

    /// Borrow the pending events oldest-first.
    pub fn pending(&self) -> impl Iterator<Item = &CaptureStreamEvent> {
        self.pending.iter()
    }

    /// Remove and return the oldest pending event.
    pub fn pop(&mut self) -> Option<CaptureStreamEvent> {
        self.pending.pop_front()
    }

    /// Take all pending events oldest-first.
    pub fn drain(&mut self) -> Vec<CaptureStreamEvent> {
        self.pending.drain(..).collect()
    }

    /// Forget sequence history and pending events. Counters stay monotonic.
    pub fn reset(&mut self) {
        self.pending.clear();
        self.last_frame = None;
    }

    /// Accept a frame: validate it against the previous frame, pad any
    /// sequence gap, queue the frame, and queue its diff event (if any).
    pub fn accept_frame(&mut self, frame: CaptureStreamFrame) -> Result<(), CaptureStreamError> {
        match &self.last_frame {
            Some(previous) => validate_transition(previous, &frame)?,
            None => validate_frame(&frame)?,
        }
        if let Some(previous) = &self.last_frame {
            if frame.frame_seq > previous.frame_seq.saturating_add(1) {
                self.enqueue(CaptureStreamEvent::Padding(CaptureStreamPadding {
                    after_seq: previous.frame_seq,
                    next_seq: frame.frame_seq,
                }));
            }
        }
        let diff = frame.diff_event();
        self.last_frame = Some(frame.clone());
        self.enqueue(CaptureStreamEvent::Frame(frame));
        if let Some(diff) = diff {
            self.enqueue(CaptureStreamEvent::Diff(diff));
        }
        Ok(())
    }

    /// Emit an extra incremental diff event for the most recently accepted
    /// frame. Adjacent diff events for the same frame coalesce in the queue.
    pub fn accept_diff(&mut self, diff: CaptureDiffEvent) -> Result<(), CaptureStreamError> {
        let Some(last) = self.last_frame.as_ref() else {
            return Err(CaptureStreamError::DiffWithoutFrame);
        };
        if diff.frame_seq != last.frame_seq {
            return Err(CaptureStreamError::DiffFrameMismatch {
                frame_seq: last.frame_seq,
                diff_seq: diff.frame_seq,
            });
        }
        if diff.diff_refs.is_empty() {
            return Err(CaptureStreamError::EmptyDiff);
        }
        for diff_ref in &diff.diff_refs {
            if diff_ref.frame_seq != diff.frame_seq {
                return Err(CaptureStreamError::DiffRefFrameMismatch {
                    frame_seq: diff.frame_seq,
                    ref_seq: diff_ref.frame_seq,
                });
            }
            if !rect_is_valid(&diff_ref.rect) {
                return Err(CaptureStreamError::DiffRefEmptyRect);
            }
        }
        self.enqueue(CaptureStreamEvent::Diff(diff));
        Ok(())
    }

    fn enqueue(&mut self, event: CaptureStreamEvent) {
        // Coalesce adjacent incremental diffs for the same frame (multiple
        // invalidation batches collapse into one event).
        if let CaptureStreamEvent::Diff(diff) = &event {
            if let Some(CaptureStreamEvent::Diff(previous)) = self.pending.back_mut() {
                if previous.frame_seq == diff.frame_seq && previous.source == diff.source {
                    previous.diff_refs.extend_from_slice(&diff.diff_refs);
                    previous.bytes = previous.bytes.saturating_add(diff.bytes);
                    self.coalesced_events += 1;
                    return;
                }
            }
        }
        // Coalesce adjacent padding runs.
        if let CaptureStreamEvent::Padding(padding) = &event {
            if let Some(CaptureStreamEvent::Padding(previous)) = self.pending.back_mut() {
                if previous.next_seq == padding.after_seq
                    && previous.after_seq < padding.next_seq
                {
                    previous.next_seq = padding.next_seq;
                    self.coalesced_events += 1;
                    return;
                }
            }
        }
        // Bounded queue: evict the oldest event. The consumer can infer the
        // gap from the sequence numbers and the dropped_events counter.
        while self.pending.len() >= self.pending_limit {
            self.pending.pop_front();
            self.dropped_events += 1;
        }
        self.pending.push_back(event);
    }
}

/// Record one ROI capture frame into `state` and return the metadata envelope
/// that was accepted. The backend already published the zero-copy payload
/// (shared-memory mapping); this helper never copies or owns pixel bytes.
///
/// `payload_ref` is the frame's own strictly increasing `frame_seq`: an opaque
/// token the consumer pairs with the `shared` descriptor returned by the same
/// capture response to resolve the payload without a copy.
///
/// QPC ticks below the previous frame's publish tick are clamped so an
/// anomalous clock cannot make the transition fail. Every ROI frame is a
/// `PARTIAL` keyframe envelope and carries no diff refs.
#[allow(clippy::too_many_arguments)]
pub fn accept_roi_capture(
    state: &mut CaptureStreamState,
    source_hwnd: isize,
    mut qpc_ticks: [u64; CAPTURE_STAGE_COUNT],
    origin_x: i32,
    origin_y: i32,
    width: u32,
    height: u32,
    payload_bytes: usize,
) -> Result<CaptureStreamFrame, CaptureStreamError> {
    if let Some(previous) = state.last_frame() {
        let floor = previous.qpc_ticks[CAPTURE_STAGE_PUBLISH];
        for tick in &mut qpc_ticks {
            *tick = (*tick).max(floor);
        }
    }
    let frame_seq = state.next_frame_seq();
    let frame = CaptureStreamFrame {
        frame_seq,
        source: CaptureSourceHandle::new(source_hwnd, CaptureKind::Roi),
        qpc_ticks,
        bytes: payload_bytes.min(u32::MAX as usize) as u32,
        flags: CaptureFrameFlags::KEYFRAME | CaptureFrameFlags::PARTIAL,
        diff_refs: Vec::new(),
        roi: Some(CaptureRect {
            x: origin_x,
            y: origin_y,
            width: width.min(i32::MAX as u32) as i32,
            height: height.min(i32::MAX as u32) as i32,
        }),
        payload_ref: Some(frame_seq),
    };
    state.accept_frame(frame.clone())?;
    Ok(frame)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: i32, y: i32, width: i32, height: i32) -> CaptureRect {
        CaptureRect {
            x,
            y,
            width,
            height,
        }
    }

    fn ticks(grab: u64) -> [u64; CAPTURE_STAGE_COUNT] {
        [grab, grab + 1, grab + 2, grab + 3, grab + 4]
    }

    fn frame(seq: u64, grab: u64) -> CaptureStreamFrame {
        CaptureStreamFrame {
            frame_seq: seq,
            source: CaptureSourceHandle::new(0x1234, CaptureKind::Roi),
            qpc_ticks: ticks(grab),
            bytes: 4096,
            flags: CaptureFrameFlags::NONE,
            diff_refs: Vec::new(),
            roi: Some(rect(0, 0, 64, 48)),
            payload_ref: Some(seq),
        }
    }

    fn diff_ref(seq: u64, x: i32, bytes: u32) -> CaptureDiffRef {
        CaptureDiffRef {
            frame_seq: seq,
            rect: rect(x, 0, 8, 8),
            bytes,
        }
    }

    fn diff(seq: u64, refs: Vec<CaptureDiffRef>) -> CaptureDiffEvent {
        CaptureDiffEvent {
            frame_seq: seq,
            source: CaptureSourceHandle::new(0x1234, CaptureKind::Roi),
            bytes: refs
                .iter()
                .fold(0u32, |total, r| total.saturating_add(r.bytes)),
            diff_refs: refs,
        }
    }

    #[test]
    fn qpc_stage_ticks_are_non_decreasing() {
        assert!(validate_qpc_ticks(&ticks(100)).is_ok());
        // Equal ticks are fine: fast stages can land on the same QPC reading.
        assert!(validate_qpc_ticks(&[7, 7, 7, 7, 7]).is_ok());
        assert_eq!(
            validate_qpc_ticks(&[10, 11, 12, 11, 13]),
            Err(CaptureStreamError::QpcRegressed {
                stage: CAPTURE_STAGE_DIFF,
                previous: 12,
                current: 11,
            })
        );
        assert_eq!(
            validate_qpc_ticks(&[10, 9, 10, 11, 12]),
            Err(CaptureStreamError::QpcRegressed {
                stage: CAPTURE_STAGE_COPY,
                previous: 10,
                current: 9,
            })
        );
    }

    #[test]
    fn every_capture_kind_uses_the_same_envelope() {
        for kind in [CaptureKind::Roi, CaptureKind::Text, CaptureKind::Geometry] {
            let mut f = frame(1, 100);
            f.source = CaptureSourceHandle::new(42, kind);
            assert!(validate_frame(&f).is_ok(), "{kind:?}");
        }
    }

    #[test]
    fn skipped_frames_must_be_empty_and_not_keyframes() {
        let mut skipped = frame(2, 200);
        skipped.flags = CaptureFrameFlags::SKIPPED;
        skipped.bytes = 0;
        assert!(validate_frame(&skipped).is_ok());
        assert!(skipped.is_skipped());
        assert_eq!(skipped.diff_event(), None);

        let mut with_bytes = skipped.clone();
        with_bytes.bytes = 1;
        assert_eq!(
            validate_frame(&with_bytes),
            Err(CaptureStreamError::SkippedFrameHasPayload)
        );

        let mut both_flags = skipped.clone();
        both_flags.flags = CaptureFrameFlags::SKIPPED | CaptureFrameFlags::KEYFRAME;
        assert_eq!(
            validate_frame(&both_flags),
            Err(CaptureStreamError::SkippedFrameIsKeyframe)
        );

        let mut with_refs = skipped;
        with_refs.diff_refs = vec![diff_ref(2, 0, 4)];
        assert_eq!(
            validate_frame(&with_refs),
            Err(CaptureStreamError::SkippedFrameHasPayload)
        );
    }

    #[test]
    fn frame_validation_rejects_empty_rois_and_bad_diff_refs() {
        let mut bad_roi = frame(1, 100);
        bad_roi.roi = Some(rect(0, 0, 0, 48));
        assert_eq!(validate_frame(&bad_roi), Err(CaptureStreamError::EmptyRoi));

        let mut wrong_ref_seq = frame(1, 100);
        wrong_ref_seq.diff_refs = vec![diff_ref(2, 0, 4)];
        assert_eq!(
            validate_frame(&wrong_ref_seq),
            Err(CaptureStreamError::DiffRefFrameMismatch {
                frame_seq: 1,
                ref_seq: 2,
            })
        );

        let mut empty_ref = frame(1, 100);
        empty_ref.diff_refs = vec![CaptureDiffRef {
            frame_seq: 1,
            rect: rect(0, 0, 8, 0),
            bytes: 4,
        }];
        assert_eq!(
            validate_frame(&empty_ref),
            Err(CaptureStreamError::DiffRefEmptyRect)
        );
    }

    #[test]
    fn transition_requires_strict_sequence_and_qpc_continuity() {
        let previous = frame(4, 100);
        assert!(validate_transition(&previous, &frame(5, 200)).is_ok());
        // A sequence gap is legal; padding is the state machine's job.
        assert!(validate_transition(&previous, &frame(9, 200)).is_ok());

        assert_eq!(
            validate_transition(&previous, &frame(4, 200)),
            Err(CaptureStreamError::SequenceNotAdvancing {
                last_seq: 4,
                frame_seq: 4,
            })
        );
        assert_eq!(
            validate_transition(&previous, &frame(3, 200)),
            Err(CaptureStreamError::SequenceNotAdvancing {
                last_seq: 4,
                frame_seq: 3,
            })
        );
        // previous publish tick is 104, so a grab at 90 went backwards.
        assert_eq!(
            validate_transition(&previous, &frame(5, 90)),
            Err(CaptureStreamError::QpcWentBackwards {
                previous_publish: 104,
                grab: 90,
            })
        );
        // grab == previous publish is nondecreasing and therefore allowed.
        assert!(validate_transition(&previous, &frame(5, 104)).is_ok());
    }

    #[test]
    fn state_accepts_first_frame_without_padding() {
        let mut state = CaptureStreamState::new(8);
        state.accept_frame(frame(1, 100)).unwrap();
        assert_eq!(state.pending_len(), 1);
        assert_eq!(state.last_frame().unwrap().frame_seq, 1);
        let events = state.drain();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0], CaptureStreamEvent::Frame(frame(1, 100)));
        assert!(state.is_empty());
        assert!(state.last_frame().is_some());
    }

    #[test]
    fn frame_diff_refs_emit_one_diff_event() {
        let mut state = CaptureStreamState::new(8);
        let mut f = frame(1, 100);
        f.diff_refs = vec![diff_ref(1, 0, 10), diff_ref(1, 20, 30)];
        state.accept_frame(f.clone()).unwrap();
        let events = state.drain();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0], CaptureStreamEvent::Frame(f.clone()));
        let expected = diff(1, vec![diff_ref(1, 0, 10), diff_ref(1, 20, 30)]);
        assert_eq!(events[1], CaptureStreamEvent::Diff(expected));
        assert_eq!(events[1].frame_seq(), 1);
    }

    #[test]
    fn sequence_gaps_become_padding_events() {
        let mut state = CaptureStreamState::new(8);
        state.accept_frame(frame(1, 100)).unwrap();
        state.accept_frame(frame(4, 200)).unwrap();
        let events = state.drain();
        assert_eq!(events.len(), 3);
        assert_eq!(events[0].frame_seq(), 1);
        assert_eq!(
            events[1],
            CaptureStreamEvent::Padding(CaptureStreamPadding {
                after_seq: 1,
                next_seq: 4,
            })
        );
        assert_eq!(events[1].frame_seq(), 4);
        assert!(events[1].is_padding());
        let CaptureStreamEvent::Padding(padding) = events[1] else {
            unreachable!();
        };
        assert_eq!(padding.missing_frames(), 2);
        assert_eq!(events[2].frame_seq(), 4);
    }

    #[test]
    fn skipped_frame_advances_sequence_without_diff_event() {
        let mut state = CaptureStreamState::new(8);
        state.accept_frame(frame(1, 100)).unwrap();
        let mut skipped = frame(2, 200);
        skipped.flags = CaptureFrameFlags::SKIPPED;
        skipped.bytes = 0;
        skipped.diff_refs.clear();
        state.accept_frame(skipped.clone()).unwrap();
        let events = state.drain();
        assert_eq!(events.len(), 2);
        assert_eq!(events[1], CaptureStreamEvent::Frame(skipped));
        assert_eq!(state.last_frame().unwrap().frame_seq, 2);
    }

    #[test]
    fn invalid_frame_leaves_state_untouched() {
        let mut state = CaptureStreamState::new(8);
        state.accept_frame(frame(1, 100)).unwrap();
        state.drain();

        // Duplicate sequence rejects without mutating state.
        assert_eq!(
            state.accept_frame(frame(1, 200)),
            Err(CaptureStreamError::SequenceNotAdvancing {
                last_seq: 1,
                frame_seq: 1,
            })
        );
        assert!(state.is_empty());
        assert_eq!(state.last_frame().unwrap().frame_seq, 1);

        // QPC regression across frames also rejects atomically.
        assert_eq!(
            state.accept_frame(frame(2, 90)),
            Err(CaptureStreamError::QpcWentBackwards {
                previous_publish: 104,
                grab: 90,
            })
        );
        assert!(state.is_empty());
        assert_eq!(state.last_frame().unwrap().frame_seq, 1);

        // A valid successor is still accepted afterwards.
        state.accept_frame(frame(2, 200)).unwrap();
        assert_eq!(state.drain().len(), 1);
        assert_eq!(state.last_frame().unwrap().frame_seq, 2);
    }

    #[test]
    fn bounded_pending_queue_evicts_oldest_and_counts_drops() {
        let mut state = CaptureStreamState::new(3);
        for seq in 1..=4 {
            state.accept_frame(frame(seq, seq * 100)).unwrap();
        }
        assert_eq!(state.pending_limit(), 3);
        assert_eq!(state.pending_len(), 3);
        assert_eq!(state.dropped_events(), 1);
        let seqs: Vec<u64> = state.pending().map(CaptureStreamEvent::frame_seq).collect();
        assert_eq!(seqs, vec![2, 3, 4]);
        let events = state.drain();
        assert_eq!(events.len(), 3);
        assert_eq!(events[0].frame_seq(), 2);
        assert_eq!(state.dropped_events(), 1);
    }

    #[test]
    fn zero_pending_limit_is_clamped_to_one() {
        let mut state = CaptureStreamState::new(0);
        assert_eq!(state.pending_limit(), 1);
        state.accept_frame(frame(1, 100)).unwrap();
        assert_eq!(state.pending_len(), 1);
    }

    #[test]
    fn adjacent_diff_batches_for_the_same_frame_coalesce() {
        let mut state = CaptureStreamState::new(8);
        state.accept_frame(frame(1, 100)).unwrap();
        state.accept_frame(frame(2, 200)).unwrap();
        state.drain();

        state.accept_diff(diff(2, vec![diff_ref(2, 0, 10)])).unwrap();
        state.accept_diff(diff(2, vec![diff_ref(2, 20, 30)])).unwrap();
        assert_eq!(state.coalesced_events(), 1);
        let events = state.drain();
        assert_eq!(events.len(), 1);
        let CaptureStreamEvent::Diff(merged) = &events[0] else {
            panic!("expected a coalesced diff event");
        };
        assert_eq!(merged.diff_refs.len(), 2);
        assert_eq!(merged.bytes, 40);
    }

    #[test]
    fn accept_diff_validates_sequence_and_refs() {
        let mut state = CaptureStreamState::new(8);
        assert_eq!(
            state.accept_diff(diff(1, vec![diff_ref(1, 0, 4)])),
            Err(CaptureStreamError::DiffWithoutFrame)
        );

        state.accept_frame(frame(3, 100)).unwrap();
        state.drain();
        assert_eq!(
            state.accept_diff(diff(2, vec![diff_ref(2, 0, 4)])),
            Err(CaptureStreamError::DiffFrameMismatch {
                frame_seq: 3,
                diff_seq: 2,
            })
        );
        assert_eq!(
            state.accept_diff(diff(3, Vec::new())),
            Err(CaptureStreamError::EmptyDiff)
        );
        assert_eq!(
            state.accept_diff(diff(3, vec![diff_ref(9, 0, 4)])),
            Err(CaptureStreamError::DiffRefFrameMismatch {
                frame_seq: 3,
                ref_seq: 9,
            })
        );
        assert!(state.is_empty());
    }

    #[test]
    fn adjacent_padding_runs_coalesce() {
        let mut state = CaptureStreamState::new(8);
        state.enqueue(CaptureStreamEvent::Padding(CaptureStreamPadding {
            after_seq: 1,
            next_seq: 4,
        }));
        state.enqueue(CaptureStreamEvent::Padding(CaptureStreamPadding {
            after_seq: 4,
            next_seq: 9,
        }));
        assert_eq!(state.coalesced_events(), 1);
        let events = state.drain();
        assert_eq!(events.len(), 1);
        assert_eq!(
            events[0],
            CaptureStreamEvent::Padding(CaptureStreamPadding {
                after_seq: 1,
                next_seq: 9,
            })
        );
    }

    #[test]
    fn reset_drops_history_and_pending_events() {
        let mut state = CaptureStreamState::new(8);
        state.accept_frame(frame(1, 100)).unwrap();
        assert_eq!(state.pending_len(), 1);
        state.reset();
        assert!(state.is_empty());
        assert!(state.last_frame().is_none());
        // Without history, a much later sequence needs no padding.
        state.accept_frame(frame(10, 500)).unwrap();
        let events = state.drain();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].frame_seq(), 10);
    }

    #[test]
    fn capture_kind_may_change_between_frames_of_one_stream() {
        let mut state = CaptureStreamState::new(8);
        let mut f = frame(1, 100);
        f.source = CaptureSourceHandle::new(7, CaptureKind::Roi);
        state.accept_frame(f).unwrap();
        let mut f = frame(2, 200);
        f.source = CaptureSourceHandle::new(7, CaptureKind::Text);
        f.bytes = 128;
        state.accept_frame(f).unwrap();
        let mut f = frame(3, 300);
        f.source = CaptureSourceHandle::new(7, CaptureKind::Geometry);
        f.bytes = 64;
        state.accept_frame(f).unwrap();
        assert_eq!(state.drain().len(), 3);
    }

    #[test]
    fn serde_round_trip_uses_the_camel_case_contract() {
        let mut f = frame(5, 500);
        f.flags = CaptureFrameFlags::KEYFRAME | CaptureFrameFlags::PARTIAL;
        f.diff_refs = vec![diff_ref(5, 12, 9)];
        let value = serde_json::to_value(&f).unwrap();
        assert_eq!(value["frameSeq"], 5);
        assert_eq!(
            value["qpcTicks"].as_array().unwrap().len(),
            CAPTURE_STAGE_COUNT
        );
        assert_eq!(value["source"]["kind"], "roi");
        assert_eq!(value["diffRefs"][0]["rect"]["width"], 8);
        assert_eq!(value["payloadRef"], 5);
        let round_tripped: CaptureStreamFrame = serde_json::from_value(value).unwrap();
        assert_eq!(round_tripped, f);

        let event = CaptureStreamEvent::Diff(f.diff_event().unwrap());
        let event_value = serde_json::to_value(&event).unwrap();
        let round_tripped_event: CaptureStreamEvent =
            serde_json::from_value(event_value).unwrap();
        assert_eq!(round_tripped_event, event);
    }

    #[test]
    fn injected_qpc_sampler_clamps_clock_anomalies() {
        let scripted = [500u64, 420, 420, 610, 590];
        let mut index = 0usize;
        let ticks = sample_qpc_stages_with(|| {
            let tick = scripted[index];
            index += 1;
            tick
        });
        assert_eq!(ticks, [500, 500, 500, 610, 610]);
        assert!(validate_qpc_ticks(&ticks).is_ok());

        // A completely flat clock is still a valid non-decreasing sample.
        let ticks = sample_qpc_stages_with(|| 7);
        assert_eq!(ticks, [7; CAPTURE_STAGE_COUNT]);
    }

    thread_local! {
        static SCRIPTED_QPC_TICKS: std::cell::RefCell<VecDeque<u64>> =
            std::cell::RefCell::new(VecDeque::new());
    }

    fn scripted_qpc_tick() -> u64 {
        SCRIPTED_QPC_TICKS.with(|ticks| ticks.borrow_mut().pop_front().unwrap_or(0))
    }

    #[test]
    fn incremental_qpc_sampler_records_five_clamped_stages() {
        SCRIPTED_QPC_TICKS.with(|ticks| {
            ticks.borrow_mut().extend([100u64, 90, 95, 200, 199]);
        });
        let mut sampler = CaptureQpcSampler::start_with(scripted_qpc_tick);
        assert_eq!(sampler.stages_recorded(), 1);
        assert_eq!(sampler.last_tick(), 100);
        assert_eq!(sampler.advance(), Some(100)); // copy clamps 90
        assert_eq!(sampler.advance(), Some(100)); // encode clamps 95
        assert_eq!(sampler.advance(), Some(200)); // diff
        assert_eq!(sampler.advance(), Some(200)); // publish clamps 199
        assert_eq!(sampler.advance(), None);
        assert_eq!(sampler.stages_recorded(), CAPTURE_STAGE_COUNT);
        let ticks = sampler.finish();
        assert_eq!(ticks, [100, 100, 100, 200, 200]);
        assert!(validate_qpc_ticks(&ticks).is_ok());
    }

    #[test]
    fn finish_fills_unrecorded_stages_without_regressing() {
        SCRIPTED_QPC_TICKS.with(|ticks| ticks.borrow_mut().extend([42u64, 43, 44]));
        let mut sampler = CaptureQpcSampler::start_with(scripted_qpc_tick);
        let _ = sampler.advance();
        let _ = sampler.advance();
        assert_eq!(sampler.stages_recorded(), 3);
        // The exhausted reader yields 0; the sampler clamps to the last tick.
        assert_eq!(sampler.finish(), [42, 43, 44, 44, 44]);
    }

    #[cfg(windows)]
    #[test]
    fn real_qpc_five_stage_sample_is_non_decreasing() {
        let ticks = sample_qpc_stages();
        assert!(validate_qpc_ticks(&ticks).is_ok(), "{ticks:?}");
        assert!(ticks[0] > 0, "QPC must return a real non-zero tick: {ticks:?}");

        let mut sampler = CaptureQpcSampler::start();
        assert_eq!(sampler.stages_recorded(), 1);
        for _ in 0..4 {
            assert!(sampler.advance().is_some());
        }
        assert!(sampler.advance().is_none());
        let ticks = sampler.finish();
        assert!(validate_qpc_ticks(&ticks).is_ok(), "{ticks:?}");
        assert!(ticks[0] > 0);
    }

    #[test]
    fn accept_roi_capture_advances_state_with_zero_copy_payload_ref() {
        let mut state = CaptureStreamState::new(16);
        let ticks = [1_000u64, 1_100, 1_200, 1_300, 1_400];
        let first =
            accept_roi_capture(&mut state, 0, ticks, 10, 20, 64, 48, 64 * 48 * 4).unwrap();
        assert_eq!(first.frame_seq, 1);
        assert_eq!(first.payload_ref, Some(1));
        assert_eq!(first.bytes, 64 * 48 * 4);
        assert_eq!(first.qpc_ticks, ticks);
        assert_eq!(first.source, CaptureSourceHandle::new(0, CaptureKind::Roi));
        assert!(first.flags.contains(CaptureFrameFlags::PARTIAL));
        assert!(first.flags.contains(CaptureFrameFlags::KEYFRAME));
        assert_eq!(first.roi, Some(rect(10, 20, 64, 48)));
        assert!(first.diff_refs.is_empty());

        // A second capture advances both the frame sequence and the payload token.
        let ticks2 = [2_000u64, 2_100, 2_200, 2_300, 2_400];
        let second =
            accept_roi_capture(&mut state, 0, ticks2, 10, 20, 64, 48, 1).unwrap();
        assert_eq!(second.frame_seq, 2);
        assert_eq!(second.payload_ref, Some(2));
        assert_eq!(second.qpc_ticks, ticks2);
        let seqs: Vec<u64> = state.pending().map(CaptureStreamEvent::frame_seq).collect();
        assert_eq!(seqs, vec![1, 2]);
        assert_eq!(state.last_frame().unwrap().frame_seq, 2);

        // An anomalous clock going backwards across frames is clamped to the
        // previous publish tick rather than rejected.
        let third =
            accept_roi_capture(&mut state, 0, [10, 11, 12, 13, 14], 0, 0, 8, 8, 1).unwrap();
        assert_eq!(third.frame_seq, 3);
        assert!(third
            .qpc_ticks
            .iter()
            .all(|&tick| tick >= ticks2[CAPTURE_STAGE_PUBLISH]));
        assert!(validate_frame(&third).is_ok());
        assert_eq!(third.payload_ref, Some(3));
    }
}
