//! T0 Perception Tile Field & T2b Classic CV Connected-Components Contour Extractor
//! (Refs #374, Refs #373).
//!
//! Hardware baseline: `2560x1600 @ 125%` CPU-only (`LAPTOP-4K2AE18B`).
//! - Tile size: `64x64` physical px -> `40x25 = 1000` tiles at `2560x1600`.
//! - Default sampling: `1/4` linear downsample (every 4px) -> `16x16 = 256 px/tile`
//!   (1/16 area). `1/2` linear downsample (`32x32 = 1024 px/tile`) is NOT default.
//! - Memory budget: 16-byte aligned `TileMeta` (`1000 x 16 B = 16 KB`) plus a
//!   single reusable `StagingFrameBuffer` slot (`2560x1600x4 = 16.4 MB`, zero
//!   per-frame reallocation once sized).
//! - Timing split: WGC GPU->CPU staging readback duration (`staging_readback_us`)
//!   is explicitly tracked separately from CPU tile stats/hash (`cpu_stats_hash_us`).
//! - All unmeasured hardware latencies remain marked "待实测" until benchmarked on
//!   live WGC frames.

use std::time::Instant;

use crate::ai_service::SegmentationMaskRle;
use crate::marching_squares::{extract_contours, MaskContour};
use crate::window_capture::{clip_dirty_rects, checked_capture_frame_bytes, DirtyRect};

/// Edge length of one T0 tile in physical pixels.
pub const TILE_SIZE: u32 = 64;
/// Default linear downsample stride (`1/4` linear = `16x16 = 256 px/tile`).
pub const TILE_SAMPLE_STRIDE: u32 = 4;
/// Number of sampled pixels per tile at default `1/4` linear stride (`16 * 16`).
pub const TILE_SAMPLE_COUNT: usize = ((TILE_SIZE / TILE_SAMPLE_STRIDE) * (TILE_SIZE / TILE_SAMPLE_STRIDE)) as usize;

/// Tile dirty-ratio threshold (percent) triggering scroll/video throttling.
pub const SCROLL_DIRTY_PERCENT_THRESHOLD: u64 = 30;
/// Consecutive high-dirty frames required before engaging `10 Hz` throttle.
pub const SCROLL_STREAK_THRESHOLD: u32 = 3;
/// Minimum interval between full T0 updates while scroll/video throttled (`10 Hz`).
pub const THROTTLED_MIN_INTERVAL_MS: u64 = 100;
/// Consecutive changed frames without UIA focus change before flagging `TILE_FLAG_CHANGING`.
pub const CHANGING_STREAK_THRESHOLD: u8 = 2;

/// Tile flag: content hash changed on the most recent update.
pub const TILE_FLAG_DIRTY: u8 = 1 << 0;
/// Tile flag: changed >= 2 consecutive frames with no corresponding UIA focus change.
pub const TILE_FLAG_CHANGING: u8 = 1 << 1;

/// T0 background texture classification for fast routing into T2b / T2c / backdrop fill.
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TileKind {
    Flat = 0,
    Gradient = 1,
    Texture = 2,
    Photo = 3,
    Unknown = 4,
}

/// 16-byte aligned per-tile metadata (`1000` tiles at `2560x1600` = `16,000` bytes).
#[repr(C, align(16))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TileMeta {
    /// Fast 64-bit hash of the tile's `1/4` linearly downsampled luma/BGRA samples.
    pub hash: u64,
    /// Mean luminance (`0..=255`).
    pub mean_luma: u8,
    /// Approximate luminance spread (`max - min`, proxy for IQR/variance at T0).
    pub luma_spread: u8,
    /// Coarse T0 classification (`TileKind as u8`).
    pub kind: u8,
    /// Bitmask of `TILE_FLAG_*`.
    pub flags: u8,
    /// Consecutive frames this tile changed without UIA focus change (saturating).
    pub change_streak: u8,
    pub _reserved: [u8; 3],
}

impl Default for TileMeta {
    fn default() -> Self {
        Self {
            hash: 0,
            mean_luma: 0,
            luma_spread: 0,
            kind: TileKind::Unknown as u8,
            flags: 0,
            change_streak: 0,
            _reserved: [0; 3],
        }
    }
}

impl TileMeta {
    #[inline]
    pub fn is_dirty(self) -> bool {
        (self.flags & TILE_FLAG_DIRTY) != 0
    }

    #[inline]
    pub fn is_changing(self) -> bool {
        (self.flags & TILE_FLAG_CHANGING) != 0
    }

    #[inline]
    pub fn tile_kind(self) -> TileKind {
        match self.kind {
            0 => TileKind::Flat,
            1 => TileKind::Gradient,
            2 => TileKind::Texture,
            3 => TileKind::Photo,
            _ => TileKind::Unknown,
        }
    }
}

/// Explicitly separated timing breakdown for a single T0 frame update.
/// GPU->CPU staging readback is NEVER folded into CPU stats/hash timing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct TileUpdateTimings {
    /// WGC GPU->CPU staging texture copy duration in microseconds.
    pub staging_readback_us: u64,
    /// CPU `1/4` downsample stats + 64-bit tile hashing duration in microseconds.
    pub cpu_stats_hash_us: u64,
    /// Number of tiles evaluated on this frame.
    pub tiles_visited: u32,
    /// Number of tiles whose sample hash changed.
    pub tiles_dirty: u32,
    /// True when scroll/video throttle is active (`10 Hz`, skip T2).
    pub throttled_10hz: bool,
    /// True when callers should skip T2 segmentation for this frame.
    pub skip_t2: bool,
}

/// Single-slot reusable CPU staging frame buffer (`2560x1600x4 = 16,384,000` bytes).
/// Avoids per-frame allocation on the hot capture path.
pub struct StagingFrameBuffer {
    buf: Vec<u8>,
    width: u32,
    height: u32,
}

impl StagingFrameBuffer {
    pub fn new() -> Self {
        Self {
            buf: Vec::new(),
            width: 0,
            height: 0,
        }
    }

    /// Resize the reusable single slot only when frame dimensions grow beyond capacity.
    /// Returns `None` if `width * height * 4` is zero or exceeds `MAX_CAPTURE_FRAME_BYTES`.
    pub fn ensure_size(&mut self, width: u32, height: u32) -> Option<&mut [u8]> {
        let needed = checked_capture_frame_bytes(width, height)?;
        if self.buf.len() != needed {
            self.buf.resize(needed, 0);
        }
        self.width = width;
        self.height = height;
        Some(&mut self.buf[..needed])
    }

    pub fn as_slice(&self) -> &[u8] {
        &self.buf
    }

    pub fn dimensions(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    pub fn capacity_bytes(&self) -> usize {
        self.buf.capacity()
    }

    pub fn ptr(&self) -> *const u8 {
        self.buf.as_ptr()
    }
}

impl Default for StagingFrameBuffer {
    fn default() -> Self {
        Self::new()
    }
}

/// Zero-dependency 64-bit avalanche hash (Wyhash/XXH3-style mixing) for downsampled
/// tile samples. Note: swapping in SIMD `xxhash-rust::xxh3::xxh3_64` is deferred
/// until approved as a Cargo dependency in `deny.toml`.
#[inline]
pub fn tile_hash64(samples: &[u32]) -> u64 {
    const P1: u64 = 0x9E37_79B1_85EB_CA87;
    const P2: u64 = 0xC2B2_AE3D_27D4_EB4F;
    const P3: u64 = 0x1656_67B1_9E37_79F9;
    let mut acc = P1 ^ (samples.len() as u64).wrapping_mul(P2);
    for &px in samples {
        acc ^= u64::from(px).wrapping_mul(P2);
        acc = acc.rotate_left(31).wrapping_mul(P3);
    }
    acc ^= acc >> 33;
    acc = acc.wrapping_mul(P2);
    acc ^= acc >> 29;
    acc = acc.wrapping_mul(P3);
    acc ^= acc >> 32;
    acc
}

/// Integer BT.601 luminance approximation for a BGRA pixel.
#[inline]
fn bgra_luma(b: u8, g: u8, r: u8) -> u8 {
    ((u32::from(r) * 77 + u32::from(g) * 150 + u32::from(b) * 29) >> 8) as u8
}

/// Coarse T0 classification from `1/4` downsampled luminance spread and edge density.
#[inline]
fn classify_tile_kind(spread: u8, high_diff_edges: u32, edge_count: u32) -> TileKind {
    if spread <= 8 {
        TileKind::Flat
    } else if spread <= 48 && edge_count > 0 && high_diff_edges * 10 <= edge_count {
        TileKind::Gradient
    } else if high_diff_edges * 3 >= edge_count.max(1) {
        TileKind::Photo
    } else {
        TileKind::Texture
    }
}

/// T0 `64x64` perception tile field covering 100% of a frame (ceiling division).
pub struct TileField {
    width: u32,
    height: u32,
    cols: u32,
    rows: u32,
    tiles: Vec<TileMeta>,
    high_dirty_streak: u32,
    throttled_10hz: bool,
    last_update_ms: Option<u64>,
    sample_scratch: Vec<u32>,
}

impl TileField {
    pub fn new(width: u32, height: u32) -> Self {
        let cols = if width == 0 { 0 } else { width.div_ceil(TILE_SIZE) };
        let rows = if height == 0 { 0 } else { height.div_ceil(TILE_SIZE) };
        let count = (cols as usize).saturating_mul(rows as usize);
        Self {
            width,
            height,
            cols,
            rows,
            tiles: vec![TileMeta::default(); count],
            high_dirty_streak: 0,
            throttled_10hz: false,
            last_update_ms: None,
            sample_scratch: Vec::with_capacity(TILE_SAMPLE_COUNT),
        }
    }

    pub fn resize(&mut self, width: u32, height: u32) {
        if self.width == width && self.height == height {
            return;
        }
        *self = Self::new(width, height);
    }

    pub fn dimensions(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    pub fn grid_dims(&self) -> (u32, u32) {
        (self.cols, self.rows)
    }

    pub fn tiles(&self) -> &[TileMeta] {
        &self.tiles
    }

    pub fn is_throttled_10hz(&self) -> bool {
        self.throttled_10hz
    }

    pub fn high_dirty_streak(&self) -> u32 {
        self.high_dirty_streak
    }

    /// Update only tiles intersecting `dirty_rects` (or all tiles when `dirty_rects` is empty).
    ///
    /// - `staging_readback_us`: measured duration of the preceding WGC staging copy,
    ///   passed explicitly so readback and CPU tile compute never get conflated.
    /// - `uia_focus_changed`: whether UIA reported a focus change for this frame;
    ///   tiles changing `>= 2` consecutive frames without focus change are flagged `changing`.
    /// - `now_ms`: monotonic timestamp for enforcing `10 Hz` throttle during scrolling/video.
    pub fn update_bgra_frame(
        &mut self,
        bgra: &[u8],
        stride_bytes: usize,
        dirty_rects: &[DirtyRect],
        staging_readback_us: u64,
        uia_focus_changed: bool,
        now_ms: u64,
    ) -> TileUpdateTimings {
        if self.width == 0 || self.height == 0 || self.tiles.is_empty() {
            return TileUpdateTimings {
                staging_readback_us,
                ..TileUpdateTimings::default()
            };
        }
        let min_stride = (self.width as usize).saturating_mul(4);
        if stride_bytes < min_stride || bgra.len() < stride_bytes.saturating_mul(self.height as usize) {
            return TileUpdateTimings {
                staging_readback_us,
                ..TileUpdateTimings::default()
            };
        }

        // Honor 10 Hz throttle rate limit while scrolling / video playback is active.
        if self.throttled_10hz {
            if let Some(prev_ms) = self.last_update_ms {
                if now_ms.saturating_sub(prev_ms) < THROTTLED_MIN_INTERVAL_MS {
                    return TileUpdateTimings {
                        staging_readback_us,
                        throttled_10hz: true,
                        skip_t2: true,
                        ..TileUpdateTimings::default()
                    };
                }
            }
        }
        self.last_update_ms = Some(now_ms);

        let cpu_start = Instant::now();
        // Reset per-frame dirty bit before re-evaluating affected tiles.
        for tile in &mut self.tiles {
            tile.flags &= !TILE_FLAG_DIRTY;
        }

        // Determine tile indices to visit: either union of clipped dirty rects or full grid.
        let mut visit_mask = vec![false; self.tiles.len()];
        if dirty_rects.is_empty() {
            visit_mask.fill(true);
        } else {
            for clip in clip_dirty_rects(self.width, self.height, dirty_rects) {
                let c0 = clip.x / TILE_SIZE;
                let c1 = (clip.x + clip.width - 1) / TILE_SIZE;
                let r0 = clip.y / TILE_SIZE;
                let r1 = (clip.y + clip.height - 1) / TILE_SIZE;
                for r in r0..=r1.min(self.rows.saturating_sub(1)) {
                    for c in c0..=c1.min(self.cols.saturating_sub(1)) {
                        visit_mask[(r * self.cols + c) as usize] = true;
                    }
                }
            }
        }

        let mut visited: u32 = 0;
        let mut dirty_count: u32 = 0;

        for row in 0..self.rows {
            let y0 = row * TILE_SIZE;
            let y1 = (y0 + TILE_SIZE).min(self.height);
            for col in 0..self.cols {
                let idx = (row * self.cols + col) as usize;
                if !visit_mask[idx] {
                    continue;
                }
                visited += 1;
                let x0 = col * TILE_SIZE;
                let x1 = (x0 + TILE_SIZE).min(self.width);

                self.sample_scratch.clear();
                let mut sum_luma: u32 = 0;
                let mut min_luma: u8 = 255;
                let mut max_luma: u8 = 0;
                let mut prev_luma: Option<u8> = None;
                let mut edge_count: u32 = 0;
                let mut high_diff_edges: u32 = 0;

                // 1/4 linear downsample (every 4px in x and y -> 16x16 = 256 px on full 64x64 tile).
                let mut y = y0;
                while y < y1 {
                    let row_base = (y as usize) * stride_bytes;
                    let mut x = x0;
                    while x < x1 {
                        let px_off = row_base + (x as usize) * 4;
                        let b = bgra[px_off];
                        let g = bgra[px_off + 1];
                        let r = bgra[px_off + 2];
                        let a = bgra[px_off + 3];
                        let packed = u32::from_le_bytes([b, g, r, a]);
                        self.sample_scratch.push(packed);

                        let luma = bgra_luma(b, g, r);
                        sum_luma += u32::from(luma);
                        if luma < min_luma {
                            min_luma = luma;
                        }
                        if luma > max_luma {
                            max_luma = luma;
                        }
                        if let Some(pl) = prev_luma {
                            edge_count += 1;
                            if luma.abs_diff(pl) > 24 {
                                high_diff_edges += 1;
                            }
                        }
                        prev_luma = Some(luma);
                        x += TILE_SAMPLE_STRIDE;
                    }
                    prev_luma = None;
                    y += TILE_SAMPLE_STRIDE;
                }

                let sample_n = self.sample_scratch.len().max(1) as u32;
                let mean_luma = (sum_luma / sample_n) as u8;
                let spread = max_luma.saturating_sub(min_luma);
                let hash = tile_hash64(&self.sample_scratch);
                let kind = classify_tile_kind(spread, high_diff_edges, edge_count);

                let tile = &mut self.tiles[idx];
                let changed = tile.hash != hash;
                tile.hash = hash;
                tile.mean_luma = mean_luma;
                tile.luma_spread = spread;
                tile.kind = kind as u8;
                if changed {
                    dirty_count += 1;
                    tile.flags |= TILE_FLAG_DIRTY;
                    if uia_focus_changed {
                        tile.change_streak = 0;
                        tile.flags &= !TILE_FLAG_CHANGING;
                    } else {
                        tile.change_streak = tile.change_streak.saturating_add(1);
                        if tile.change_streak >= CHANGING_STREAK_THRESHOLD {
                            tile.flags |= TILE_FLAG_CHANGING;
                        }
                    }
                } else {
                    tile.change_streak = 0;
                    tile.flags &= !TILE_FLAG_CHANGING;
                }
            }
        }

        // Scroll / video throttle: >30% dirty tiles for >3 consecutive frames -> 10 Hz + skip T2.
        let total = self.tiles.len() as u64;
        let is_high_dirty = (u64::from(dirty_count) * 100) > (total * SCROLL_DIRTY_PERCENT_THRESHOLD);
        if is_high_dirty {
            self.high_dirty_streak = self.high_dirty_streak.saturating_add(1);
        } else {
            self.high_dirty_streak = 0;
            self.throttled_10hz = false;
        }
        if self.high_dirty_streak > SCROLL_STREAK_THRESHOLD {
            self.throttled_10hz = true;
        }

        let cpu_stats_hash_us = cpu_start.elapsed().as_micros() as u64;
        TileUpdateTimings {
            staging_readback_us,
            cpu_stats_hash_us,
            tiles_visited: visited,
            tiles_dirty: dirty_count,
            throttled_10hz: self.throttled_10hz,
            skip_t2: self.throttled_10hz,
        }
    }
}

/// Configuration for T2b classic CV connected-component extraction on flat/gradient ROIs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct T2bConfig {
    /// Per-channel absolute delta from ROI border median background to count as foreground.
    pub color_diff_threshold: u8,
    /// Minimum connected-component area in pixels (filters out ClearType single-char fragments).
    pub min_component_area_px: usize,
}

impl Default for T2bConfig {
    fn default() -> Self {
        Self {
            color_diff_threshold: 20,
            min_component_area_px: 64,
        }
    }
}

/// Result of T2b classic CV segmentation for a flat/gradient ROI.
#[derive(Debug, Clone, PartialEq)]
pub struct T2bSegmentResult {
    pub bg_rgb: [u8; 3],
    pub retained_components: usize,
    pub skipped_fragments: usize,
    pub contours: Vec<MaskContour>,
}

fn median_u8(mut values: Vec<u8>) -> u8 {
    if values.is_empty() {
        return 0;
    }
    values.sort_unstable();
    values[values.len() / 2]
}

/// T2b classic CV pipeline: border-median background diff -> 4-connected components ->
/// area filter (skips ClearType single-char fragments) -> RLE -> `marching_squares::extract_contours`.
pub fn extract_t2b_contours_bgra(
    bgra: &[u8],
    width: u32,
    height: u32,
    stride_bytes: usize,
    cfg: T2bConfig,
) -> Option<T2bSegmentResult> {
    if width == 0 || height == 0 {
        return None;
    }
    let w = width as usize;
    let h = height as usize;
    if stride_bytes < w.saturating_mul(4) || bgra.len() < stride_bytes.saturating_mul(h) {
        return None;
    }

    // Estimate background color from outer 1px border median (robust to foreground touching edge).
    let mut rs = Vec::with_capacity(2 * (w + h));
    let mut gs = Vec::with_capacity(2 * (w + h));
    let mut bs = Vec::with_capacity(2 * (w + h));
    for x in 0..w {
        for y in [0usize, h - 1] {
            let off = y * stride_bytes + x * 4;
            bs.push(bgra[off]);
            gs.push(bgra[off + 1]);
            rs.push(bgra[off + 2]);
        }
    }
    for y in 1..h.saturating_sub(1) {
        for x in [0usize, w - 1] {
            let off = y * stride_bytes + x * 4;
            bs.push(bgra[off]);
            gs.push(bgra[off + 1]);
            rs.push(bgra[off + 2]);
        }
    }
    let bg_r = median_u8(rs);
    let bg_g = median_u8(gs);
    let bg_b = median_u8(bs);

    let total = w * h;
    let mut fg = vec![false; total];
    let thr = cfg.color_diff_threshold;
    for y in 0..h {
        let row_off = y * stride_bytes;
        for x in 0..w {
            let off = row_off + x * 4;
            let db = bgra[off].abs_diff(bg_b);
            let dg = bgra[off + 1].abs_diff(bg_g);
            let dr = bgra[off + 2].abs_diff(bg_r);
            if dr.max(dg).max(db) > thr {
                fg[y * w + x] = true;
            }
        }
    }

    // 4-connected components BFS, retaining only blobs >= min_component_area_px.
    let mut visited = vec![false; total];
    let mut filtered = vec![false; total];
    let mut queue = Vec::new();
    let mut comp = Vec::new();
    let mut retained_components = 0usize;
    let mut skipped_fragments = 0usize;

    for start in 0..total {
        if !fg[start] || visited[start] {
            continue;
        }
        queue.clear();
        comp.clear();
        visited[start] = true;
        queue.push(start);
        while let Some(cur) = queue.pop() {
            comp.push(cur);
            let cx = cur % w;
            let cy = cur / w;
            if cx > 0 && fg[cur - 1] && !visited[cur - 1] {
                visited[cur - 1] = true;
                queue.push(cur - 1);
            }
            if cx + 1 < w && fg[cur + 1] && !visited[cur + 1] {
                visited[cur + 1] = true;
                queue.push(cur + 1);
            }
            if cy > 0 && fg[cur - w] && !visited[cur - w] {
                visited[cur - w] = true;
                queue.push(cur - w);
            }
            if cy + 1 < h && fg[cur + w] && !visited[cur + w] {
                visited[cur + w] = true;
                queue.push(cur + w);
            }
        }
        if comp.len() >= cfg.min_component_area_px {
            retained_components += 1;
            for &idx in &comp {
                filtered[idx] = true;
            }
        } else {
            skipped_fragments += 1;
        }
    }

    if retained_components == 0 {
        return Some(T2bSegmentResult {
            bg_rgb: [bg_r, bg_g, bg_b],
            retained_components: 0,
            skipped_fragments,
            contours: Vec::new(),
        });
    }

    // Encode filtered binary mask as RLE (starting with a background run).
    let mut counts = Vec::new();
    let mut current = false;
    let mut run: u32 = 0;
    for &px in &filtered {
        if px == current {
            run += 1;
        } else {
            counts.push(run);
            current = px;
            run = 1;
        }
    }
    counts.push(run);

    let foreground_pixels = filtered.iter().filter(|&&v| v).count() as u32;
    let rle = SegmentationMaskRle {
        width,
        height,
        origin_x: 0,
        origin_y: 0,
        counts,
        threshold: 0.5,
        predicted_iou: 1.0,
        foreground_pixels,
    };
    let contours = extract_contours(&rle);
    Some(T2bSegmentResult {
        bg_rgb: [bg_r, bg_g, bg_b],
        retained_components,
        skipped_fragments,
        contours,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tile_meta_is_16_bytes_aligned_and_covers_100_percent_of_2560x1600() {
        assert_eq!(std::mem::size_of::<TileMeta>(), 16);
        assert_eq!(std::mem::align_of::<TileMeta>(), 16);
        assert_eq!(TILE_SAMPLE_COUNT, 256); // 16x16 at 1/4 linear stride

        let field = TileField::new(2560, 1600);
        assert_eq!(field.grid_dims(), (40, 25));
        assert_eq!(field.tiles().len(), 1000);
        assert_eq!(field.tiles().len() * std::mem::size_of::<TileMeta>(), 16_000);

        // Non-multiple-of-64 dimensions still cover 100% of pixels via ceiling division.
        let odd = TileField::new(1366, 768);
        let (cols, rows) = odd.grid_dims();
        assert!(cols * TILE_SIZE >= 1366 && (cols - 1) * TILE_SIZE < 1366);
        assert!(rows * TILE_SIZE >= 768 && (rows - 1) * TILE_SIZE < 768);
        assert_eq!(odd.tiles().len(), (cols * rows) as usize);
    }

    #[test]
    fn staging_buffer_reuses_single_slot_and_splits_readback_from_cpu_timing() {
        let mut pool = StagingFrameBuffer::new();
        let w = 256u32;
        let h = 128u32;
        let ptr1 = {
            let slice = pool.ensure_size(w, h).unwrap();
            slice.fill(120);
            slice.as_ptr()
        };
        let ptr2 = {
            let slice = pool.ensure_size(w, h).unwrap();
            slice.as_ptr()
        };
        assert_eq!(ptr1, ptr2, "single-slot staging buffer must reuse memory");
        assert_eq!(pool.ptr(), ptr1);

        let mut field = TileField::new(w, h);
        let timings = field.update_bgra_frame(pool.as_slice(), (w * 4) as usize, &[], 4200, false, 1000);
        assert_eq!(timings.staging_readback_us, 4200);
        assert_eq!(timings.tiles_visited, 8); // 4x2 tiles
        assert_eq!(timings.tiles_dirty, 8);
        assert!(!timings.throttled_10hz);
        assert_eq!(field.tiles()[0].tile_kind(), TileKind::Flat);

        // Verify 1/4 linear stride sampled 256 pixels for a full 64x64 tile.
        assert_eq!(field.sample_scratch.len(), TILE_SAMPLE_COUNT);
    }

    #[test]
    fn scroll_throttle_engages_after_high_dirty_streak_and_changing_flags_without_uia() {
        let w = 256u32;
        let h = 128u32; // 8 tiles
        let stride = (w * 4) as usize;
        let mut frame = vec![0u8; stride * h as usize];
        let mut field = TileField::new(w, h);

        // 4 consecutive frames with >30% dirty tiles and no UIA focus change.
        for i in 1..=4u8 {
            frame.fill(i.wrapping_mul(37));
            let t = field.update_bgra_frame(&frame, stride, &[], 100, false, u64::from(i) * 16);
            if i == 2 {
                assert!(field.tiles()[0].is_changing(), "2 consecutive changes without UIA -> changing");
            }
            if i == 4 {
                assert!(t.throttled_10hz, ">30% dirty for >3 frames engages 10 Hz throttle");
                assert!(t.skip_t2);
            }
        }

        // Calling before 100ms elapsed honors 10 Hz rate limit and skips work.
        frame.fill(250);
        let skipped = field.update_bgra_frame(&frame, stride, &[], 50, false, 90);
        assert_eq!(skipped.tiles_visited, 0);
        assert!(skipped.throttled_10hz);
        assert!(skipped.skip_t2);

        // Static frame past 100ms clears throttle and changing flag.
        let t_ok = field.update_bgra_frame(&frame, stride, &[], 0, false, 200);
        assert_eq!(t_ok.tiles_visited, 8);
        let t_quiet = field.update_bgra_frame(&frame, stride, &[], 0, false, 400);
        assert_eq!(t_quiet.tiles_dirty, 0);
        assert!(!t_quiet.throttled_10hz);
        assert!(!field.tiles()[0].is_changing());
    }

    #[test]
    fn t2b_connected_components_filters_cleartype_fragments_and_extracts_contour() {
        let w = 64u32;
        let h = 64u32;
        let stride = (w * 4) as usize;
        // Flat light background (RGB 245,245,245).
        let mut bgra = vec![245u8; stride * h as usize];
        for px in bgra.chunks_exact_mut(4) {
            px[3] = 255;
        }
        // Tiny 3x3 ClearType-like noise blob (area 9 < 64) -> must be skipped.
        for y in 4..7 {
            for x in 4..7 {
                let off = y * stride + x * 4;
                bgra[off] = 20;
                bgra[off + 1] = 20;
                bgra[off + 2] = 20;
            }
        }
        // Larger 20x20 foreground object (area 400 >= 64) -> retained and contoured.
        for y in 20..40 {
            for x in 20..40 {
                let off = y * stride + x * 4;
                bgra[off] = 10;
                bgra[off + 1] = 80;
                bgra[off + 2] = 200;
            }
        }

        let res = extract_t2b_contours_bgra(&bgra, w, h, stride, T2bConfig::default()).unwrap();
        assert_eq!(res.bg_rgb, [245, 245, 245]);
        assert_eq!(res.skipped_fragments, 1);
        assert_eq!(res.retained_components, 1);
        assert!(!res.contours.is_empty());
        assert!(res.contours[0].area_pixels >= 300);
    }
}
