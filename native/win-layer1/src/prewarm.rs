//! Issue #37 §1: daemon-side local eye-dwell ROI prewarm.
//!
//! The runtime's `SpeculativePrewarmer` decides *when* to warm (`>150ms` dwell);
//! this module provides the local work it performs on Windows with zero API
//! calls and zero tokens:
//! - `FrameRing`: bounded ring of recent WGC frames identified by an FNV-1a
//!   content signature, so repeated dwell on an unchanged screen reuses the
//!   previous warm instead of re-running OCR/UIA.
//! - `warm_roi`: clamps the 512x512 ROI, samples the paper/window background
//!   colour, reads UIA candidates intersecting the ROI and runs
//!   `Windows.Media.Ocr` on the cropped pixels.
//!
//! OCR/UIA failures are reported per field (`ocrError` / empty lists) so a
//! missing language pack never turns a prewarm into a hard failure.

use crate::overlay::Rect;
use crate::sense::{self, CaptureMode, CapturedFrame, SceneCandidate};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::time::Instant;

/// Default ROI edge in physical pixels (issue #37 §1: 512x512).
pub const DEFAULT_ROI_SIZE: i32 = 512;
/// Number of recent frames retained for reuse detection.
pub const DEFAULT_RING_CAPACITY: usize = 3;
/// Local prewarm budget from the roadmap (UIA `<5ms` tier).
pub const PREWARM_BUDGET_MS: u64 = 50;

pub fn fnv1a64_init() -> u64 {
    0xcbf2_9ce4_8422_2325
}

pub fn fnv1a64_update(mut hash: u64, bytes: &[u8]) -> u64 {
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Content signature of a frame: depends on dimensions and every pixel byte.
pub fn frame_hash(pixels: &[u8], width: u32, height: u32) -> u64 {
    let mut hash = fnv1a64_init();
    hash = fnv1a64_update(hash, &width.to_le_bytes());
    hash = fnv1a64_update(hash, &height.to_le_bytes());
    fnv1a64_update(hash, pixels)
}

fn hash_hex(hash: u64) -> String {
    format!("{hash:016x}")
}

/// Content signature of a clamped ROI only, so changes elsewhere on the
/// screen (taskbar clock, other windows) do not invalidate a warm result.
pub fn roi_hash(pixels: &[u8], width: u32, height: u32, roi: Rect) -> u64 {
    let r = clamp_roi(roi, width as i32, height as i32);
    let mut hash = fnv1a64_init();
    hash = fnv1a64_update(hash, &(r.width as u32).to_le_bytes());
    hash = fnv1a64_update(hash, &(r.height as u32).to_le_bytes());
    if r.width <= 0 || r.height <= 0 {
        return hash;
    }
    let row_bytes = width as usize * 4;
    for y in r.y..r.y + r.height {
        let start = y as usize * row_bytes + r.x as usize * 4;
        let len = r.width as usize * 4;
        if start + len <= pixels.len() {
            hash = fnv1a64_update(hash, &pixels[start..start + len]);
        }
    }
    hash
}

/// Clamps `roi` to the frame; returns a zero-sized rect when there is no overlap.
pub fn clamp_roi(roi: Rect, frame_w: i32, frame_h: i32) -> Rect {
    let x0 = roi.x.max(0).min(frame_w.max(0));
    let y0 = roi.y.max(0).min(frame_h.max(0));
    let x1 = roi.x.saturating_add(roi.width).max(x0).min(frame_w.max(0));
    let y1 = roi.y.saturating_add(roi.height).max(y0).min(frame_h.max(0));
    Rect { x: x0, y: y0, width: (x1 - x0).max(0), height: (y1 - y0).max(0) }
}

/// ROI of at most `size` square pixels centred on `(cx, cy)`, clamped to the frame.
pub fn centered_roi(frame_w: i32, frame_h: i32, cx: f32, cy: f32, size: i32) -> Rect {
    if frame_w <= 0 || frame_h <= 0 {
        return Rect { x: 0, y: 0, width: 0, height: 0 };
    }
    let size = size.max(1).min(frame_w).min(frame_h);
    let x = ((cx - size as f32 / 2.0).round() as i32).clamp(0, frame_w - size);
    let y = ((cy - size as f32 / 2.0).round() as i32).clamp(0, frame_h - size);
    Rect { x, y, width: size, height: size }
}

/// Mean RGB of the clamped ROI, sampled with a stride so 4K ROIs stay cheap.
pub fn sample_background(pixels: &[u8], width: u32, height: u32, roi: Rect) -> [u8; 3] {
    let w = width as i32;
    let h = height as i32;
    let r = clamp_roi(roi, w, h);
    if r.width <= 0 || r.height <= 0 {
        return [0, 0, 0];
    }
    let stride_px = 1 + (r.width * r.height / 4096).max(0) / 4096 * 4;
    let mut sums = [0u64; 3];
    let mut count = 0u64;
    let row_bytes = width as usize * 4;
    let mut y = r.y;
    while y < r.y + r.height {
        let mut x = r.x;
        while x < r.x + r.width {
            let idx = y as usize * row_bytes + x as usize * 4;
            if idx + 3 < pixels.len() {
                sums[0] += pixels[idx + 2] as u64; // R
                sums[1] += pixels[idx + 1] as u64; // G
                sums[2] += pixels[idx] as u64; // B
                count += 1;
            }
            x += stride_px;
        }
        y += stride_px;
    }
    if count == 0 {
        return [0, 0, 0];
    }
    let half = count / 2;
    [
        ((sums[0] + half) / count) as u8,
        ((sums[1] + half) / count) as u8,
        ((sums[2] + half) / count) as u8,
    ]
}

/// True when the two rects overlap with positive area.
pub fn rects_overlap(a: Rect, b: Rect) -> bool {
    a.x < b.x.saturating_add(b.width)
        && b.x < a.x.saturating_add(a.width)
        && a.y < b.y.saturating_add(b.height)
        && b.y < a.y.saturating_add(a.height)
}

/// UIA candidate labels/texts inside `roi`, de-duplicated in traversal order.
pub fn filter_uia_texts(candidates: &[SceneCandidate], roi: Rect) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for candidate in candidates {
        if !rects_overlap(candidate.r#box, roi) {
            continue;
        }
        // A candidate that carries a `text` field is judged by it: whitespace-only
        // text means there is nothing readable here, so the label is not used as fallback.
        let text = match candidate.text.as_deref() {
            Some(t) => {
                let t = t.trim();
                (!t.is_empty()).then_some(t)
            }
            None => {
                let label = candidate.label.trim();
                (!label.is_empty()).then_some(label)
            }
        };
        if let Some(text) = text {
            if !out.iter().any(|existing| existing == text) {
                out.push(text.to_string());
            }
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RingEntry {
    pub frame_seq: u64,
    pub hash: String,
    pub width: u32,
    pub height: u32,
    pub pushed_at_ms: u64,
}

/// Bounded ring of recent frame signatures (default 3 entries).
#[derive(Debug, Clone)]
pub struct FrameRing {
    capacity: usize,
    entries: VecDeque<RingEntry>,
    reuse_count: u64,
}

impl Default for FrameRing {
    fn default() -> Self {
        Self::new(DEFAULT_RING_CAPACITY)
    }
}

impl FrameRing {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            entries: VecDeque::new(),
            reuse_count: 0,
        }
    }

    /// Records a frame. Returns `(entry, reused)` where `reused` is true when
    /// the signature equals the most recent entry (nothing new to warm).
    pub fn push(&mut self, frame: &CapturedFrame, now_ms: u64) -> (RingEntry, bool) {
        let width = frame.meta.width;
        let height = frame.meta.height;
        let hash = hash_hex(frame_hash(&frame.pixels, width, height));
        if let Some(last) = self.entries.back_mut() {
            if last.hash == hash && last.width == width && last.height == height {
                last.pushed_at_ms = now_ms;
                last.frame_seq = frame.meta.frame_seq;
                self.reuse_count += 1;
                return (last.clone(), true);
            }
        }
        let entry = RingEntry {
            frame_seq: frame.meta.frame_seq,
            hash,
            width,
            height,
            pushed_at_ms: now_ms,
        };
        while self.entries.len() >= self.capacity {
            self.entries.pop_front();
        }
        self.entries.push_back(entry.clone());
        (entry, false)
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    pub fn latest(&self) -> Option<&RingEntry> {
        self.entries.back()
    }

    pub fn entries(&self) -> &VecDeque<RingEntry> {
        &self.entries
    }

    pub fn reuse_count(&self) -> u64 {
        self.reuse_count
    }

    pub fn latest_age_ms(&self, now_ms: u64) -> Option<u64> {
        self.latest().map(|e| now_ms.saturating_sub(e.pushed_at_ms))
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WarmRoiOptions {
    /// Skip `Windows.Media.Ocr` (UIA + background only).
    #[serde(default = "default_true")]
    pub include_ocr: bool,
    #[serde(default = "default_max_lines")]
    pub max_ocr_lines: usize,
}

fn default_true() -> bool {
    true
}

fn default_max_lines() -> usize {
    64
}

impl Default for WarmRoiOptions {
    fn default() -> Self {
        Self { include_ocr: true, max_ocr_lines: default_max_lines() }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoiPreheat {
    pub roi: Rect,
    pub uia: Vec<String>,
    pub ocr: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ocr_error: Option<String>,
    /// Sampled background colour as `[r, g, b]`.
    pub background: [u8; 3],
    pub frame_seq: u64,
    pub frame_hash: String,
    /// `true` when the frame signature matched the previous entry in the ring.
    pub reused_frame: bool,
    /// `true` when the result came from a previous warm of the same frame + ROI
    /// (OCR/UIA were skipped entirely).
    pub from_cache: bool,
    pub ring_size: usize,
    pub elapsed_ms: u64,
    pub budget_ms: u64,
    pub within_budget: bool,
}

/// Key for reusing a warm result: identical frame signature, clamped ROI and
/// OCR options. A cache hit skips UIA, OCR and background sampling.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PreheatKey {
    hash: String,
    roi: Rect,
    include_ocr: bool,
    max_ocr_lines: usize,
}

impl PreheatKey {
    fn new(hash: &str, roi: Rect, options: &WarmRoiOptions) -> Self {
        Self {
            hash: hash.to_string(),
            roi,
            include_ocr: options.include_ocr,
            max_ocr_lines: options.max_ocr_lines,
        }
    }
}

/// Last-warm cache with hit/miss counters, so repeated dwell on an unchanged
/// screen does not re-run `Windows.Media.Ocr` or UIA traversal.
#[derive(Debug, Clone, Default)]
pub struct PrewarmCache {
    key: Option<PreheatKey>,
    value: Option<RoiPreheat>,
    hits: u64,
    misses: u64,
}

impl PrewarmCache {
    pub fn lookup(&mut self, hash: &str, roi: Rect, options: &WarmRoiOptions) -> Option<RoiPreheat> {
        let want = PreheatKey::new(hash, roi, options);
        if self.key.as_ref() == Some(&want) {
            if let Some(value) = &self.value {
                self.hits += 1;
                return Some(value.clone());
            }
        }
        self.misses += 1;
        None
    }

    pub fn store(&mut self, hash: &str, roi: Rect, options: &WarmRoiOptions, value: &RoiPreheat) {
        self.key = Some(PreheatKey::new(hash, roi, options));
        self.value = Some(value.clone());
    }

    pub fn hits(&self) -> u64 {
        self.hits
    }

    pub fn misses(&self) -> u64 {
        self.misses
    }

    pub fn is_empty(&self) -> bool {
        self.value.is_none()
    }

    pub fn clear(&mut self) {
        self.key = None;
        self.value = None;
        self.hits = 0;
        self.misses = 0;
    }
}

/// Daemon-owned prewarm state: frame signature ring + steady-state cache.
#[derive(Debug, Clone, Default)]
pub struct PrewarmState {
    ring: FrameRing,
    cache: PrewarmCache,
}

impl PrewarmState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn ring(&self) -> &FrameRing {
        &self.ring
    }

    pub fn cache(&self) -> &PrewarmCache {
        &self.cache
    }

    pub fn cache_mut(&mut self) -> &mut PrewarmCache {
        &mut self.cache
    }

    pub fn reset(&mut self) {
        self.ring = FrameRing::default();
        self.cache.clear();
    }

    /// Warms `roi` against an already captured frame. The cache key is the
    /// clamped ROI's pixel hash plus OCR options, so an unchanged region reuses
    /// the previous UIA/OCR result without calling `uia` at all.
    pub fn prewarm_frame(
        &mut self,
        frame: &CapturedFrame,
        roi: Rect,
        options: &WarmRoiOptions,
        now_ms: u64,
        uia: impl FnOnce() -> Vec<String>,
    ) -> RoiPreheat {
        let started = Instant::now();
        let frame_w = frame.meta.width as i32;
        let frame_h = frame.meta.height as i32;
        let clamped = clamp_roi(roi, frame_w, frame_h);
        let roi_key = hash_hex(roi_hash(&frame.pixels, frame.meta.width, frame.meta.height, clamped));

        if let Some(mut cached) = self.cache.lookup(&roi_key, clamped, options) {
            let (entry, _) = self.ring.push(frame, now_ms);
            let elapsed_ms = started.elapsed().as_millis() as u64;
            cached.roi = clamped;
            cached.frame_seq = entry.frame_seq;
            cached.frame_hash = entry.hash;
            cached.reused_frame = true;
            cached.from_cache = true;
            cached.ring_size = self.ring.len();
            cached.elapsed_ms = elapsed_ms;
            cached.within_budget = elapsed_ms <= PREWARM_BUDGET_MS;
            return cached;
        }

        let uia_texts = uia();
        let mut out = warm_roi(frame, clamped, &uia_texts, &mut self.ring, now_ms, options);
        out.from_cache = false;
        self.cache.store(&roi_key, clamped, options, &out);
        out
    }

    /// Captures the primary monitor and runs the local prewarm for `roi` (or a
    /// square around `center`). Reuses the previous warm when the ROI pixels
    /// and OCR options are unchanged.
    pub fn prewarm_live(
        &mut self,
        capture: &mut sense::CaptureManager,
        roi: Option<Rect>,
        center: Option<(f32, f32)>,
        size: Option<i32>,
        uia_enabled: bool,
        ocr_enabled: bool,
        timeout_ms: u64,
    ) -> Result<RoiPreheat, sense::SenseError> {
        let started = Instant::now();
        let frame: CapturedFrame = capture.frame(CaptureMode::PrimaryMonitor, timeout_ms)?;
        let frame_w = frame.meta.width as i32;
        let frame_h = frame.meta.height as i32;
        let requested = resolve_live_roi(frame_w, frame_h, roi, center, size);
        let now_ms = crate::overlay::monotonic_ms();
        let options = WarmRoiOptions { include_ocr: ocr_enabled, ..WarmRoiOptions::default() };
        let mut out = self.prewarm_frame(&frame, requested, &options, now_ms, || {
            if uia_enabled { collect_uia_for_roi(requested) } else { Vec::new() }
        });
        out.elapsed_ms = started.elapsed().as_millis() as u64;
        out.within_budget = out.elapsed_ms <= PREWARM_BUDGET_MS;
        Ok(out)
    }
}

fn resolve_live_roi(
    frame_w: i32,
    frame_h: i32,
    roi: Option<Rect>,
    center: Option<(f32, f32)>,
    size: Option<i32>,
) -> Rect {
    match roi {
        Some(rect) => clamp_roi(rect, frame_w, frame_h),
        None => {
            let (cx, cy) = center.unwrap_or((frame_w as f32 / 2.0, frame_h as f32 / 2.0));
            centered_roi(frame_w, frame_h, cx, cy, size.unwrap_or(DEFAULT_ROI_SIZE))
        }
    }
}

fn collect_uia_for_roi(roi: Rect) -> Vec<String> {
    match sense::collect_uia(sense::UiaLimits::default(), None) {
        Ok(snap) => filter_uia_texts(&snap.candidates, roi),
        Err(_) => Vec::new(),
    }
}

/// Local prewarm of `roi` against the latest captured frame. No network, no API.
pub fn warm_roi(
    frame: &CapturedFrame,
    roi: Rect,
    uia_texts: &[String],
    ring: &mut FrameRing,
    now_ms: u64,
    options: &WarmRoiOptions,
) -> RoiPreheat {
    let started = Instant::now();
    let frame_w = frame.meta.width as i32;
    let frame_h = frame.meta.height as i32;
    let clamped = clamp_roi(roi, frame_w, frame_h);
    let (entry, reused) = ring.push(frame, now_ms);
    let background = sample_background(&frame.pixels, frame.meta.width, frame.meta.height, clamped);

    let mut ocr = Vec::new();
    let mut ocr_error = None;
    if options.include_ocr {
        if clamped.width <= 0 || clamped.height <= 0 {
            ocr_error = Some("ROI_OUTSIDE_FRAME".to_string());
        } else {
            match sense::ocr_bgra(&frame.pixels, frame_w, frame_h, Some(clamped)) {
                Ok(out) => {
                    for line in out.lines.into_iter().take(options.max_ocr_lines.max(1)) {
                        let text = line.text.trim().to_string();
                        if !text.is_empty() {
                            ocr.push(text);
                        }
                    }
                }
                Err(err) => ocr_error = Some(err.code.clone()),
            }
        }
    }

    let elapsed_ms = started.elapsed().as_millis() as u64;
    RoiPreheat {
        roi: clamped,
        uia: uia_texts.to_vec(),
        ocr,
        ocr_error,
        background,
        frame_seq: entry.frame_seq,
        frame_hash: entry.hash,
        reused_frame: reused,
        from_cache: false,
        ring_size: ring.len(),
        elapsed_ms,
        budget_ms: PREWARM_BUDGET_MS,
        within_budget: elapsed_ms <= PREWARM_BUDGET_MS,
    }
}

/// Captures the primary monitor once and runs the full local prewarm for `roi`
/// (or a `DEFAULT_ROI_SIZE` square around `(cx, cy)`, or the frame centre).
/// Stateless helper; the daemon uses `PrewarmState::prewarm_live` for caching.
pub fn prewarm_live(
    capture: &mut sense::CaptureManager,
    roi: Option<Rect>,
    center: Option<(f32, f32)>,
    size: Option<i32>,
    uia_enabled: bool,
    ocr_enabled: bool,
    ring: &mut FrameRing,
    timeout_ms: u64,
) -> Result<RoiPreheat, sense::SenseError> {
    let frame: CapturedFrame = capture.frame(CaptureMode::PrimaryMonitor, timeout_ms)?;
    let frame_w = frame.meta.width as i32;
    let frame_h = frame.meta.height as i32;
    let roi = resolve_live_roi(frame_w, frame_h, roi, center, size);

    let uia_texts = if uia_enabled { collect_uia_for_roi(roi) } else { Vec::new() };

    let options = WarmRoiOptions { include_ocr: ocr_enabled, ..WarmRoiOptions::default() };
    let now_ms = crate::overlay::monotonic_ms();
    Ok(warm_roi(&frame, roi, &uia_texts, ring, now_ms, &options))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sense::FrameMeta;

    fn frame(width: u32, height: u32, bgra: [u8; 4], seq: u64) -> CapturedFrame {
        let pixels = bgra
            .iter()
            .copied()
            .cycle()
            .take(width as usize * height as usize * 4)
            .collect::<Vec<u8>>();
        CapturedFrame {
            meta: FrameMeta {
                frame_seq: seq,
                timestamp_qpc_us: 0,
                width,
                height,
                stride: width * 4,
                pixel_format: "bgra8".into(),
                backend: "test".into(),
                dirty_rects: Vec::new(),
                dirty_region_source: "none_reported".into(),
                bytes: pixels.len(),
            },
            pixels,
        }
    }

    fn candidate(label: &str, text: Option<&str>, x: i32, y: i32, w: i32, h: i32) -> SceneCandidate {
        SceneCandidate {
            id: format!("c-{label}"),
            kind: "text".into(),
            label: label.into(),
            r#box: Rect { x, y, width: w, height: h },
            text: text.map(str::to_string),
            prior: None,
            hard_protected: false,
            actionable: true,
            depth: 1,
            automation_id: None,
            class_name: None,
            process_id: None,
            enabled: true,
        }
    }

    #[test]
    fn frame_hash_is_deterministic_and_pixel_sensitive() {
        let a = frame_hash(&[1, 2, 3, 4], 1, 1);
        assert_eq!(a, frame_hash(&[1, 2, 3, 4], 1, 1));
        assert_ne!(a, frame_hash(&[1, 2, 3, 5], 1, 1));
        assert_ne!(frame_hash(&[0; 16], 2, 2), frame_hash(&[0; 16], 4, 1));
        assert_eq!(hash_hex(0), "0000000000000000");
    }

    #[test]
    fn centered_and_clamped_roi_stay_inside_the_frame() {
        assert_eq!(centered_roi(1920, 1080, 960.0, 540.0, 512), Rect { x: 704, y: 284, width: 512, height: 512 });
        assert_eq!(centered_roi(1920, 1080, 0.0, 0.0, 512), Rect { x: 0, y: 0, width: 512, height: 512 });
        // ROI is square: on a 300x200 screen the 512 request shrinks to 200x200, centred.
        assert_eq!(centered_roi(300, 200, 150.0, 100.0, 512), Rect { x: 50, y: 0, width: 200, height: 200 });
        assert_eq!(centered_roi(0, 0, 1.0, 1.0, 512), Rect { x: 0, y: 0, width: 0, height: 0 });
        assert_eq!(
            clamp_roi(Rect { x: -10, y: 50, width: 100, height: 100 }, 64, 64),
            Rect { x: 0, y: 50, width: 64, height: 14 }
        );
        assert_eq!(clamp_roi(Rect { x: 500, y: 500, width: 10, height: 10 }, 64, 64).width, 0);
    }

    #[test]
    fn background_sampling_returns_rgb_from_bgra_pixels() {
        // BGRA = (30, 40, 50, 255) → RGB [50, 40, 30]
        let f = frame(8, 8, [30, 40, 50, 255], 1);
        assert_eq!(sample_background(&f.pixels, 8, 8, Rect { x: 0, y: 0, width: 8, height: 8 }), [50, 40, 30]);
        // Half-R ROI averages one white half and one black half.
        let mut pixels = vec![0u8; 4 * 4 * 4];
        for y in 0..4 {
            for x in 2..4 {
                let i = (y * 4 + x) * 4;
                pixels[i..i + 4].copy_from_slice(&[255, 255, 255, 255]);
            }
        }
        let bg = sample_background(&pixels, 4, 4, Rect { x: 0, y: 0, width: 4, height: 4 });
        assert_eq!(bg, [128, 128, 128]);
        assert_eq!(sample_background(&pixels, 4, 4, Rect { x: 10, y: 10, width: 4, height: 4 }), [0, 0, 0]);
    }

    #[test]
    fn frame_ring_is_bounded_and_counts_reused_frames() {
        let mut ring = FrameRing::new(2);
        let a = frame(2, 2, [1, 2, 3, 4], 1);
        let b = frame(2, 2, [5, 6, 7, 8], 2);
        let c = frame(2, 2, [9, 10, 11, 12], 3);

        let (_, reused) = ring.push(&a, 100);
        assert!(!reused);
        let (entry, reused) = ring.push(&a, 150);
        assert!(reused, "identical consecutive frame is a ring reuse");
        assert_eq!(entry.pushed_at_ms, 150);
        assert_eq!(ring.len(), 1);
        assert_eq!(ring.reuse_count(), 1);
        assert_eq!(ring.latest_age_ms(160), Some(10));

        ring.push(&b, 200);
        ring.push(&c, 300);
        assert_eq!(ring.len(), 2);
        let hashes: Vec<&str> = ring.entries().iter().map(|e| e.hash.as_str()).collect();
        assert_eq!(hashes[0], hash_hex(frame_hash(&b.pixels, 2, 2)));
        assert_eq!(hashes[1], hash_hex(frame_hash(&c.pixels, 2, 2)));
        assert_eq!(ring.latest().unwrap().frame_seq, 3);
    }

    #[test]
    fn uia_texts_are_filtered_to_the_roi_and_deduplicated() {
        let candidates = vec![
            candidate("Button", Some("Open"), 100, 100, 40, 20),
            candidate("Label", Some("Open"), 110, 110, 40, 20),
            candidate("Static", None, 120, 120, 10, 10),
            candidate("Far", Some("Outside"), 900, 900, 10, 10),
            candidate("Empty", Some("   "), 100, 100, 10, 10),
        ];
        let roi = Rect { x: 0, y: 0, width: 512, height: 512 };
        assert_eq!(filter_uia_texts(&candidates, roi), vec!["Open".to_string(), "Static".to_string()]);
        let narrow = Rect { x: 0, y: 0, width: 50, height: 50 };
        assert!(filter_uia_texts(&candidates, narrow).is_empty());
    }

    #[test]
    fn warm_roi_reports_background_uia_and_reuse_without_ocr() {
        let mut ring = FrameRing::default();
        let f = frame(32, 32, [30, 40, 50, 255], 7);
        let roi = Rect { x: 0, y: 0, width: 16, height: 16 };
        let uia = vec!["Open".to_string()];
        let opts = WarmRoiOptions { include_ocr: false, max_ocr_lines: 8 };

        let first = warm_roi(&f, roi, &uia, &mut ring, 1000, &opts);
        assert_eq!(first.roi, roi);
        assert_eq!(first.background, [50, 40, 30]);
        assert_eq!(first.uia, vec!["Open".to_string()]);
        assert!(first.ocr.is_empty());
        assert!(first.ocr_error.is_none());
        assert!(!first.reused_frame);
        assert_eq!(first.frame_seq, 7);
        assert_eq!(first.ring_size, 1);
        assert!(first.within_budget);

        let second = warm_roi(&f, roi, &uia, &mut ring, 1100, &opts);
        assert!(second.reused_frame);
        assert_eq!(ring.reuse_count(), 1);
        assert_eq!(second.frame_hash, first.frame_hash);
    }

    #[test]
    fn warm_roi_outside_frame_reports_ocr_roi_error() {
        let mut ring = FrameRing::default();
        let f = frame(16, 16, [10, 20, 30, 255], 1);
        let out = warm_roi(
            &f,
            Rect { x: 100, y: 100, width: 16, height: 16 },
            &[],
            &mut ring,
            0,
            &WarmRoiOptions::default(),
        );
        assert_eq!(out.roi.width, 0);
        assert_eq!(out.ocr_error.as_deref(), Some("ROI_OUTSIDE_FRAME"));
        assert!(out.ocr.is_empty());
    }

    #[test]
    fn prewarm_cache_hits_only_on_same_frame_roi_and_options() {
        let f = frame(32, 32, [30, 40, 50, 255], 7);
        let roi = Rect { x: 0, y: 0, width: 16, height: 16 };
        let mut ring = FrameRing::default();
        let opts = WarmRoiOptions { include_ocr: false, max_ocr_lines: 8 };
        let warm = warm_roi(&f, roi, &["Open".to_string()], &mut ring, 1000, &opts);
        let hash = warm.frame_hash.clone();

        let mut cache = PrewarmCache::default();
        assert!(cache.is_empty());
        assert_eq!(cache.hits(), 0);
        assert!(cache.lookup(&hash, roi, &opts).is_none(), "empty cache misses");
        assert_eq!(cache.misses(), 1);
        cache.store(&hash, roi, &opts, &warm);
        assert!(!cache.is_empty());

        let hit = cache.lookup(&hash, roi, &opts).expect("identical warm is cached");
        assert_eq!(hit.frame_hash, hash);
        assert_eq!(hit.uia, vec!["Open".to_string()]);
        assert_eq!(cache.hits(), 1);
        assert_eq!(cache.misses(), 1);

        // A different frame signature misses.
        assert!(cache.lookup("deadbeef", roi, &opts).is_none());
        // A different ROI on the same frame misses.
        assert!(cache.lookup(&hash, Rect { x: 16, y: 16, width: 16, height: 16 }, &opts).is_none());
        // Turning OCR on changes the key and misses.
        let with_ocr = WarmRoiOptions { include_ocr: true, max_ocr_lines: 8 };
        assert!(cache.lookup(&hash, roi, &with_ocr).is_none());
        assert_eq!(cache.misses(), 4);
        cache.clear();
        assert!(cache.is_empty());
    }

    #[test]
    fn prewarm_state_reuses_cached_roi_without_invoking_uia() {
        let f = frame(32, 32, [30, 40, 50, 255], 1);
        let roi = Rect { x: 0, y: 0, width: 16, height: 16 };
        let opts = WarmRoiOptions { include_ocr: false, max_ocr_lines: 8 };
        let mut state = PrewarmState::default();
        let mut uia_calls = 0;

        let first = state.prewarm_frame(&f, roi, &opts, 100, || {
            uia_calls += 1;
            vec!["Open".to_string()]
        });
        assert!(!first.from_cache);
        assert_eq!(uia_calls, 1);

        // Identical ROI pixels reuse the result: UIA closure is not called.
        let second = state.prewarm_frame(&f, roi, &opts, 200, || {
            uia_calls += 1;
            vec!["Changed".to_string()]
        });
        assert!(second.from_cache);
        assert!(second.reused_frame);
        assert_eq!(uia_calls, 1);
        assert_eq!(second.uia, vec!["Open".to_string()]);
        assert_eq!(state.cache().hits(), 1);

        // Changing a pixel inside the ROI invalidates the cache.
        let mut inside = f.clone();
        inside.pixels[0] = 99;
        let third = state.prewarm_frame(&inside, roi, &opts, 300, || {
            uia_calls += 1;
            vec!["New".to_string()]
        });
        assert!(!third.from_cache);
        assert_eq!(uia_calls, 2);
        assert_eq!(third.uia, vec!["New".to_string()]);

        // Changing a pixel outside the ROI (bottom-right) keeps the cache.
        let mut outside = inside.clone();
        let last = outside.pixels.len() - 4;
        outside.pixels[last] = 7;
        let fourth = state.prewarm_frame(&outside, roi, &opts, 400, || {
            uia_calls += 1;
            vec!["ShouldNotRun".to_string()]
        });
        assert!(fourth.from_cache);
        assert_eq!(uia_calls, 2);
        assert_eq!(fourth.uia, vec!["New".to_string()]);
        assert_eq!(roi_hash(&inside.pixels, 32, 32, roi), roi_hash(&outside.pixels, 32, 32, roi));
        assert_ne!(roi_hash(&f.pixels, 32, 32, roi), roi_hash(&inside.pixels, 32, 32, roi));
    }

    #[test]
    #[ignore = "captures the live primary monitor and runs Windows.Media.Ocr + UIA on the centre ROI"]
    fn live_prewarm_center_roi() {
        let mut capture = sense::CaptureManager::new();
        let mut ring = FrameRing::default();
        let result = prewarm_live(&mut capture, None, None, Some(512), true, true, &mut ring, 3000).unwrap();
        println!(
            "roi={:?} ocr_lines={} ocr_error={:?} uia={} background={:?} elapsed_ms={} hash={}",
            result.roi,
            result.ocr.len(),
            result.ocr_error,
            result.uia.len(),
            result.background,
            result.elapsed_ms,
            result.frame_hash
        );
        assert_eq!(result.ring_size, 1);
        assert!(result.roi.width > 0 && result.roi.height > 0);
        capture.stop();
    }

    #[test]
    #[ignore = "captures the live primary monitor twice to prove steady-state cache reuse"]
    fn live_prewarm_steady_state_cache() {
        let mut capture = sense::CaptureManager::new();
        let mut state = PrewarmState::new();
        let first = state.prewarm_live(&mut capture, None, None, Some(512), true, true, 3000).unwrap();
        println!("call0 ms={} hash={} cache={}", first.elapsed_ms, first.frame_hash, first.from_cache);
        let mut second = None;
        for i in 1..=5 {
            let out = state.prewarm_live(&mut capture, None, None, Some(512), true, true, 3000).unwrap();
            println!("call{i} ms={} hash={} cache={}", out.elapsed_ms, out.frame_hash, out.from_cache);
            if out.from_cache {
                second = Some(out);
                break;
            }
        }
        let second = second.expect("unchanged screen should hit the steady-state cache");
        println!(
            "first_ms={} cached_ms={} hits={} misses={} hash={}",
            first.elapsed_ms,
            second.elapsed_ms,
            state.cache().hits(),
            state.cache().misses(),
            second.frame_hash
        );
        assert!(!first.from_cache);
        assert!(second.from_cache);
        assert!(second.reused_frame);
        assert_eq!(second.roi, first.roi);
        assert_eq!(second.uia, first.uia);
        assert_eq!(second.ocr, first.ocr);
        assert_eq!(second.background, first.background);
        assert!(state.cache().hits() >= 1);
        capture.stop();
    }
}
