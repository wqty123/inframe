//! DirectComposition + DXGI flip-model swapchain + Direct2D device-context pipeline
//! (issue #67 P0-2 phase 2). Renders overlay patches GPU-side into a premultiplied
//! alpha swapchain that the DWM composits directly — no 66MB CPU-side full-screen
//! clear/copy, no UpdateLayeredWindow bitmap swap, VSync-aligned dirty-rect presents.

#![cfg(windows)]

use windows::core::Interface;
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, POINT, RECT, WAIT_ABANDONED, WAIT_OBJECT_0};
use windows::Win32::Graphics::Direct2D::Common::{
    D2D1_ALPHA_MODE_PREMULTIPLIED, D2D1_BORDER_MODE_SOFT, D2D1_COLOR_F,
    D2D1_COMPOSITE_MODE_SOURCE_OVER, D2D1_PIXEL_FORMAT,
};
use windows::Win32::Graphics::Direct2D::{
    D2D1CreateDeviceContext, D2D1_ELLIPSE, ID2D1Bitmap1, ID2D1DeviceContext, ID2D1Effect,
    ID2D1SolidColorBrush,
    CLSID_D2D1GaussianBlur, D2D1_BITMAP_PROPERTIES1,
    D2D1_DRAW_TEXT_OPTIONS_CLIP, D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT,
    D2D1_GAUSSIANBLUR_PROP_BORDER_MODE,
    D2D1_GAUSSIANBLUR_PROP_STANDARD_DEVIATION, D2D1_INTERPOLATION_MODE_LINEAR,
    D2D1_PROPERTY_TYPE_ENUM, D2D1_PROPERTY_TYPE_FLOAT, D2D1_ROUNDED_RECT,
};
use windows::Win32::Graphics::Direct2D::Common::{D2D_RECT_F, D2D_SIZE_U};
use windows::Win32::Graphics::DirectWrite::{DWriteCreateFactory, DWRITE_FACTORY_TYPE_SHARED};
use windows::Win32::System::Threading::WaitForSingleObjectEx;
use windows_numerics::Vector2;
use crate::protocol::{OverlayPatch, OverlayPatchKind};
use crate::text_format_cache::{dpi_key, TextFormatCache, TextStyleOverride};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11Texture2D, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
    D3D11_SDK_VERSION,
};
use windows::Win32::Graphics::DirectComposition::{
    DCompositionCreateDevice, DCompositionCreateDevice2, DCompositionCreateDevice3, IDCompositionAnimation, IDCompositionDevice,
    IDCompositionDevice2, IDCompositionDevice3, IDCompositionEffectGroup,
    IDCompositionGaussianBlurEffect, IDCompositionScaleTransform, IDCompositionSurface,
    IDCompositionTarget, IDCompositionTransform, IDCompositionVirtualSurface, IDCompositionVisual,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_ALPHA_MODE_PREMULTIPLIED, DXGI_FORMAT, DXGI_FORMAT_B8G8R8A8_UNORM,
    DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
    IDXGIDevice, IDXGIFactory2, IDXGISurface, IDXGISwapChain1, IDXGISwapChain2, DXGI_PRESENT,
    DXGI_PRESENT_PARAMETERS, DXGI_SCALING_STRETCH, DXGI_SWAP_CHAIN_DESC1,
    DXGI_SWAP_CHAIN_FLAG, DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT,
    DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL, DXGI_USAGE_RENDER_TARGET_OUTPUT,
};

/// Frames the waitable swapchain may queue before DXGI asks the caller to wait.
/// One in-flight frame keeps the overlay's latency at one composited frame.
const OVERLAY_FRAME_LATENCY: u32 = 1;
/// Hard ceiling accepted by `bounded_frame_latency`; an interactive overlay has
/// no reason to queue more than a handful of frames.
const MAX_FRAME_LATENCY: u32 = 4;
/// Bound for the waitable-object wait before Present: the overlay thread also
/// pumps input/WebView2 messages and must never block indefinitely on DWM.
const FRAME_LATENCY_WAIT_MS: u32 = 1;

/// Clamp `SetMaximumFrameLatency` into the sane range `1..=MAX_FRAME_LATENCY`.
fn bounded_frame_latency(requested: u32) -> u32 {
    requested.clamp(1, MAX_FRAME_LATENCY)
}

/// Flags passed to `ResizeBuffers`: DXGI refuses to add or remove the
/// frame-latency-waitable flag after creation, so it must mirror the chain.
fn resize_swapchain_flag(waitable: bool) -> DXGI_SWAP_CHAIN_FLAG {
    if waitable {
        DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT
    } else {
        DXGI_SWAP_CHAIN_FLAG(0)
    }
}

/// Explicit opt-in for the HDR (16-bit float) main swapchain (issue #129 P2).
/// The default stays B8G8R8A8_UNORM; only an affirmative value enables HDR.
const HDR_SWAPCHAIN_ENV: &str = "NEWTYPE_DCOMP_HDR";
/// Documented Direct2D Gaussian blur standard-deviation ceiling (DIPs).
/// The same D2D Gaussian kernel backs the DComp blur effect, so values outside
/// this range are rejected before they reach the COM property setter.
const MAX_GAUSSIAN_SIGMA: f32 = 250.0;

/// Parse the explicit HDR switch. Absent, malformed or non-affirmative values
/// keep the default SDR swapchain (B8G8R8A8_UNORM).
fn hdr_switch(raw: Option<&str>) -> bool {
    matches!(
        raw.map(str::trim),
        Some(v) if v.eq_ignore_ascii_case("1")
            || v.eq_ignore_ascii_case("true")
            || v.eq_ignore_ascii_case("on")
    )
}

/// Main swapchain format choice (issue #129 P2): SDR BGRA8 by default,
/// R16G16B16A16_FLOAT only when the explicit switch is on. The HDR attempt is
/// best-effort at creation time and falls back to SDR when the adapter rejects it.
fn main_swapchain_format(hdr: bool) -> DXGI_FORMAT {
    if hdr {
        DXGI_FORMAT_R16G16B16A16_FLOAT
    } else {
        DXGI_FORMAT_B8G8R8A8_UNORM
    }
}

/// Validate a Gaussian blur standard deviation before it reaches COM. Zero is
/// valid (the effect is disabled); negative, non-finite and out-of-range values
/// are rejected instead of leaking a failing HRESULT into the draw path.
fn gaussian_sigma(raw: f32) -> Option<f32> {
    (raw.is_finite() && (0.0..=MAX_GAUSSIAN_SIGMA).contains(&raw)).then_some(raw)
}

/// Compositor tier decision (issue #129): Device3 + CreateGaussianBlurEffect
/// when the runtime exposes them, otherwise the Device2 / D2D-glow fallback.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DcompBlurTier {
    Device3Effect,
    Device2Fallback,
}

fn dcomp_blur_tier(device3_available: bool) -> DcompBlurTier {
    if device3_available {
        DcompBlurTier::Device3Effect
    } else {
        DcompBlurTier::Device2Fallback
    }
}

// ---------------------------------------------------------------------------
// IDCompositionDevice2 virtual-surface tile tier (issue #129)
// ---------------------------------------------------------------------------

/// Edge length (px) of the logical tiles used to split a virtual surface.
/// DirectComposition allocates its own fixed-size tiles internally; modeling
/// the same grid lets us submit only the rectangles that changed and reason
/// about which pixels survive a `Trim`.
const VIRTUAL_SURFACE_TILE_EDGE: u32 = 512;
/// Largest edge accepted for one virtual surface. The virtual surface can
/// allocate a backing texture of this size, so bounding it caps offscreen VRAM.
const VIRTUAL_SURFACE_MAX_EDGE: u32 = 4096;
/// Upper bound on live tiles handled by one backend (VRAM + bookkeeping).
const VIRTUAL_SURFACE_MAX_TILES: usize = 64;

/// Pure tile bookkeeping for one virtual surface: which grid tiles exist,
/// which of them are dirty, and whether `Trim` invalidated their pixels.
/// Kept free of COM so it can be unit-tested on every machine.
#[derive(Debug, Clone, PartialEq, Eq)]
struct VirtualTileGrid {
    width: u32,
    height: u32,
    tile_edge: u32,
    columns: u32,
    rows: u32,
    dirty: Vec<bool>,
    trimmed: bool,
}

impl VirtualTileGrid {
    /// Builds the grid for a virtual surface of `width` x `height` pixels.
    /// Returns `None` for zero/oversized dimensions or a tile count over the
    /// hard budget (the caller must then keep the swapchain path).
    fn new(width: u32, height: u32) -> Option<Self> {
        Self::with_tile_edge(width, height, VIRTUAL_SURFACE_TILE_EDGE)
    }

    fn with_tile_edge(width: u32, height: u32, tile_edge: u32) -> Option<Self> {
        if width == 0 || height == 0 || tile_edge == 0 {
            return None;
        }
        if width > VIRTUAL_SURFACE_MAX_EDGE || height > VIRTUAL_SURFACE_MAX_EDGE {
            return None;
        }
        let columns = width.div_ceil(tile_edge);
        let rows = height.div_ceil(tile_edge);
        let count = columns as usize * rows as usize;
        if count == 0 || count > VIRTUAL_SURFACE_MAX_TILES {
            return None;
        }
        Some(Self {
            width,
            height,
            tile_edge,
            columns,
            rows,
            dirty: vec![true; count],
            trimmed: false,
        })
    }

    #[cfg(test)]
    fn tile_count(&self) -> usize {
        self.dirty.len()
    }

    #[cfg(test)]
    fn dirty_count(&self) -> usize {
        self.dirty.iter().filter(|dirty| **dirty).count()
    }

    fn tile_rect(&self, index: usize) -> Option<RECT> {
        if index >= self.dirty.len() {
            return None;
        }
        let column = index as u32 % self.columns;
        let row = index as u32 / self.columns;
        let left = column * self.tile_edge;
        let top = row * self.tile_edge;
        Some(RECT {
            left: left as i32,
            top: top as i32,
            right: (left + self.tile_edge).min(self.width) as i32,
            bottom: (top + self.tile_edge).min(self.height) as i32,
        })
    }

    /// Clamps `rect` to the surface bounds; empty rectangles return `None`.
    fn clamp_rect(&self, rect: RECT) -> Option<RECT> {
        let width = self.width as i32;
        let height = self.height as i32;
        let left = rect.left.clamp(0, width);
        let top = rect.top.clamp(0, height);
        let right = rect.right.clamp(0, width);
        let bottom = rect.bottom.clamp(0, height);
        (left < right && top < bottom).then_some(RECT { left, top, right, bottom })
    }

    /// Marks every tile intersecting `rect` dirty and returns how many tiles
    /// the rectangle touches (including tiles that were already dirty).
    fn mark_dirty(&mut self, rect: RECT) -> usize {
        let Some(rect) = self.clamp_rect(rect) else {
            return 0;
        };
        let first_column = rect.left as u32 / self.tile_edge;
        let last_column = (rect.right as u32 - 1) / self.tile_edge;
        let first_row = rect.top as u32 / self.tile_edge;
        let last_row = (rect.bottom as u32 - 1) / self.tile_edge;
        let mut touched = 0;
        for row in first_row..=last_row {
            for column in first_column..=last_column {
                if let Some(dirty) = self.dirty.get_mut((row * self.columns + column) as usize) {
                    *dirty = true;
                }
                touched += 1;
            }
        }
        touched
    }

    fn mark_all_dirty(&mut self) {
        self.dirty.fill(true);
    }

    /// Pops the dirty tile rectangles in row-major order and clears their flags.
    fn take_dirty_rects(&mut self) -> Vec<RECT> {
        let mut rects = Vec::new();
        for index in 0..self.dirty.len() {
            if self.dirty[index] {
                self.dirty[index] = false;
                if let Some(rect) = self.tile_rect(index) {
                    rects.push(rect);
                }
            }
        }
        rects
    }

    /// `IDCompositionVirtualSurface::Trim` releases the underlying tile
    /// allocations: the pixel contents are gone, so every tile is dirty again
    /// until it has been fully repainted.
    fn mark_trimmed(&mut self) {
        self.trimmed = true;
        self.mark_all_dirty();
    }

    fn clear_trimmed(&mut self) {
        self.trimmed = false;
    }

    #[cfg(test)]
    fn is_trimmed(&self) -> bool {
        self.trimmed
    }
}

/// ADR-14 shadow boundary: eligibility is a pure predicate; no COM or drawing
/// state is consulted. `stable_frames` counts consecutive frames with the same
/// content key (including the current frame).
pub const VIRTUAL_TILE_STABLE_FRAMES: u32 = 2;
/// Opt-in observability switch: absent/unknown values keep shadow mode off.
pub const DCOMP_VIRTUAL_TILES_ENV: &str = "NEWTYPE_DCOMP_VIRTUAL_TILES";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum VirtualTileShadowMode {
    #[default]
    Off,
    Shadow,
    /// Explicit opt-in execution gate (Round56): apply stable static route
    /// plans to the virtual-surface tier, fail-open on any error.
    Active,
}

impl VirtualTileShadowMode {
    pub fn from_env_value(raw: Option<&str>) -> Self {
        match raw.map(str::trim) {
            Some(value) if value.eq_ignore_ascii_case("shadow") => Self::Shadow,
            Some(value) if value.eq_ignore_ascii_case("active") => Self::Active,
            _ => Self::Off,
        }
    }

    pub fn is_shadow(self) -> bool {
        matches!(self, Self::Shadow)
    }

    pub fn is_active(self) -> bool {
        matches!(self, Self::Active)
    }

    pub fn is_off(self) -> bool {
        matches!(self, Self::Off)
    }

    /// Shadow and Active both observe the ADR-14 eligibility state; only
    /// Active is allowed to mutate the compositor (see overlay glue).
    pub fn is_enabled(self) -> bool {
        !self.is_off()
    }
}

/// Read the opt-in switch on demand (default off).
pub fn virtual_tile_shadow_mode() -> VirtualTileShadowMode {
    VirtualTileShadowMode::from_env_value(
        std::env::var(DCOMP_VIRTUAL_TILES_ENV).ok().as_deref(),
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum VirtualTileRejection {
    Ephemeral,
    L1Owned,
    RichOrGlint,
    Unstable,
    Size,
}

fn virtual_tile_has_rich_content(patch: &OverlayPatch) -> bool {
    matches!(patch.kind, OverlayPatchKind::Quiz | OverlayPatchKind::Diagram | OverlayPatchKind::Math | OverlayPatchKind::Katex)
        || patch.quiz.is_some()
        || patch.diagram.is_some()
        || patch.quiz_deck.is_some()
        || patch.chart.is_some()
        || patch.table.is_some()
        || patch.figure.is_some()
}

fn virtual_tile_size_valid(patch: &OverlayPatch) -> bool {
    let (Ok(width), Ok(height)) = (
        u32::try_from(patch.rect.width),
        u32::try_from(patch.rect.height),
    ) else {
        return false;
    };
    VirtualTileGrid::new(width, height).is_some()
}

fn virtual_tile_rejection(
    patch: &OverlayPatch,
    stable_frames: u32,
) -> Option<VirtualTileRejection> {
    if patch.ephemeral {
        Some(VirtualTileRejection::Ephemeral)
    } else if crate::webview2_layer::l1_owns_id(&patch.id) {
        Some(VirtualTileRejection::L1Owned)
    } else if patch.kind == OverlayPatchKind::Glint || virtual_tile_has_rich_content(patch) {
        Some(VirtualTileRejection::RichOrGlint)
    } else if stable_frames < VIRTUAL_TILE_STABLE_FRAMES {
        Some(VirtualTileRejection::Unstable)
    } else if !virtual_tile_size_valid(patch) {
        Some(VirtualTileRejection::Size)
    } else {
        None
    }
}

/// Pure ADR-14 eligibility for a future virtual-surface tile (shadow only).
/// Excludes streaming patches, L1-owned patches, glints and rich components,
/// requires at least two consecutive equal content-key frames, and accepts
/// only rectangles the existing virtual-tile grid can bound.
pub fn virtual_tile_candidate(patch: &OverlayPatch, stable_frames: u32) -> bool {
    virtual_tile_rejection(patch, stable_frames).is_none()
}

/// Cumulative shadow-only counters. None of these fields affects drawing.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct VirtualTileShadowCounters {
    pub frames: u64,
    pub patches_seen: u64,
    pub eligible: u64,
    pub rejected_ephemeral: u64,
    pub rejected_l1_owned: u64,
    pub rejected_rich_or_glint: u64,
    pub rejected_unstable: u64,
    pub rejected_size: u64,
}

/// Per-overlay-thread shadow bookkeeping. It never calls the virtual surface
/// backend; `observe_patch` only updates counters and stability state.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VirtualTileShadowTracker {
    keys: std::collections::HashMap<String, (u64, u32)>,
    counters: VirtualTileShadowCounters,
}

impl VirtualTileShadowTracker {
    pub fn counters(&self) -> &VirtualTileShadowCounters {
        &self.counters
    }

    pub fn stable_frames(&self, id: &str) -> u32 {
        self.keys.get(id).map(|(_, frames)| *frames).unwrap_or(0)
    }

    /// Must run once per DComp frame before observe_patch. Off is a true no-op.
    pub fn begin_frame(&mut self, mode: VirtualTileShadowMode) -> bool {
        if !mode.is_enabled() {
            return false;
        }
        self.counters.frames += 1;
        true
    }

    pub fn observe_patch(
        &mut self,
        patch: &OverlayPatch,
        content_key: u64,
        mode: VirtualTileShadowMode,
    ) -> bool {
        if !mode.is_enabled() {
            return false;
        }
        let stable_frames = match self.keys.get(&patch.id) {
            Some((key, frames)) if *key == content_key => frames.saturating_add(1),
            _ => 1,
        };
        self.keys.insert(patch.id.clone(), (content_key, stable_frames));
        self.counters.patches_seen += 1;
        match virtual_tile_rejection(patch, stable_frames) {
            None => {
                self.counters.eligible += 1;
                true
            }
            Some(reason) => {
                match reason {
                    VirtualTileRejection::Ephemeral => self.counters.rejected_ephemeral += 1,
                    VirtualTileRejection::L1Owned => self.counters.rejected_l1_owned += 1,
                    VirtualTileRejection::RichOrGlint => self.counters.rejected_rich_or_glint += 1,
                    VirtualTileRejection::Unstable => self.counters.rejected_unstable += 1,
                    VirtualTileRejection::Size => self.counters.rejected_size += 1,
                }
                false
            }
        }
    }

    pub fn end_frame(&mut self, patches: &[OverlayPatch]) {
        let live: std::collections::HashSet<&str> =
            patches.iter().map(|patch| patch.id.as_str()).collect();
        self.keys.retain(|id, _| live.contains(id.as_str()));
    }
}

/// Visibility/retention state of one virtual-surface tile.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum VirtualTileState {
    /// Surface is resident and may be painted (dirty flags say which tiles need it).
    Ready,
    /// Visual is hidden, but its surface pixels (VRAM) are still retained.
    Hidden,
    /// `Trim` released the offscreen pixels; every tile must be repainted
    /// before the surface is shown again.
    Trimmed,
}

#[derive(Debug, Clone)]
struct VirtualTileRecord {
    grid: VirtualTileGrid,
    state: VirtualTileState,
    generation: u64,
    last_used: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum VirtualTileEnsure {
    Created,
    Resized,
    Unchanged,
    Rejected,
}

/// Pure lifecycle registry behind the COM backend. It owns the per-tile grid,
/// visibility state, LRU clock and generation; the backend mirrors each record
/// with its `IDCompositionVirtualSurface` + visual pair.
#[derive(Debug, Clone, Default)]
struct VirtualTileRegistry {
    tiles: std::collections::HashMap<String, VirtualTileRecord>,
    clock: u64,
    next_generation: u64,
}

impl VirtualTileRegistry {
    fn bump_clock(&mut self) -> u64 {
        self.clock = self.clock.wrapping_add(1);
        self.clock
    }

    fn ensure(&mut self, id: &str, width: u32, height: u32) -> VirtualTileEnsure {
        let Some(grid) = VirtualTileGrid::new(width, height) else {
            return VirtualTileEnsure::Rejected;
        };
        let now = self.bump_clock();
        if let Some(record) = self.tiles.get_mut(id) {
            let same_size = record.grid.width == width && record.grid.height == height;
            record.last_used = now;
            if same_size {
                return VirtualTileEnsure::Unchanged;
            }
            self.next_generation = self.next_generation.wrapping_add(1);
            record.generation = self.next_generation;
            record.grid = grid;
            record.state = VirtualTileState::Ready;
            return VirtualTileEnsure::Resized;
        }
        self.next_generation = self.next_generation.wrapping_add(1);
        let generation = self.next_generation;
        self.tiles.insert(
            id.to_owned(),
            VirtualTileRecord {
                grid,
                state: VirtualTileState::Ready,
                generation,
                last_used: now,
            },
        );
        VirtualTileEnsure::Created
    }

    #[cfg(test)]
    fn contains(&self, id: &str) -> bool {
        self.tiles.contains_key(id)
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.tiles.len()
    }

    #[cfg(test)]
    fn state(&self, id: &str) -> Option<VirtualTileState> {
        self.tiles.get(id).map(|record| record.state)
    }

    #[cfg(test)]
    fn generation(&self, id: &str) -> Option<u64> {
        self.tiles.get(id).map(|record| record.generation)
    }

    fn size(&self, id: &str) -> Option<(u32, u32)> {
        self.tiles
            .get(id)
            .map(|record| (record.grid.width, record.grid.height))
    }

    fn touch(&mut self, id: &str) {
        let now = self.bump_clock();
        if let Some(record) = self.tiles.get_mut(id) {
            record.last_used = now;
        }
    }

    fn set_visible(&mut self, id: &str, visible: bool) -> bool {
        if !self.tiles.contains_key(id) {
            return false;
        }
        let now = self.bump_clock();
        if let Some(record) = self.tiles.get_mut(id) {
            if visible {
                // Re-showing a trimmed surface leaves its all-dirty grid in
                // place so the first frame repaints every tile; a hidden
                // surface still has intact pixels.
                record.state = VirtualTileState::Ready;
            } else if record.state == VirtualTileState::Ready {
                record.state = VirtualTileState::Hidden;
            }
            record.last_used = now;
        }
        true
    }

    /// Marks every currently hidden tile as trimmed (all tiles become dirty).
    /// Returns the ids in sorted order so callers/tests are deterministic.
    fn trim_hidden(&mut self) -> Vec<String> {
        let mut ids: Vec<String> = self
            .tiles
            .iter()
            .filter(|(_, record)| record.state == VirtualTileState::Hidden)
            .map(|(id, _)| id.clone())
            .collect();
        ids.sort();
        for id in &ids {
            if let Some(record) = self.tiles.get_mut(id) {
                record.state = VirtualTileState::Trimmed;
                record.grid.mark_trimmed();
            }
        }
        ids
    }

    /// Undoes a failed COM `Trim`: the pixels were not released, so the tile
    /// stays hidden and can be retried later.
    fn restore_hidden(&mut self, id: &str) {
        if let Some(record) = self.tiles.get_mut(id) {
            if record.state == VirtualTileState::Trimmed {
                record.state = VirtualTileState::Hidden;
            }
        }
    }

    fn pending_dirty_rects(&self, id: &str) -> Vec<RECT> {
        match self.tiles.get(id) {
            Some(record) => record.grid.clone().take_dirty_rects(),
            None => Vec::new(),
        }
    }

    fn mark_dirty(&mut self, id: &str, rect: RECT) -> usize {
        match self.tiles.get_mut(id) {
            Some(record) => record.grid.mark_dirty(rect),
            None => 0,
        }
    }

    /// Called after every pending tile rect was drawn successfully.
    fn mark_painted(&mut self, id: &str) -> bool {
        let now = self.bump_clock();
        let Some(record) = self.tiles.get_mut(id) else {
            return false;
        };
        let _ = record.grid.take_dirty_rects();
        record.grid.clear_trimmed();
        record.state = VirtualTileState::Ready;
        record.last_used = now;
        true
    }

    fn remove(&mut self, id: &str) -> bool {
        self.tiles.remove(id).is_some()
    }

    /// Drops every record not present in `keep`, returning the removed ids in
    /// sorted order (stale patches become reclaimable VRAM).
    fn remove_stale(&mut self, keep: &std::collections::HashSet<String>) -> Vec<String> {
        let mut stale: Vec<String> = self
            .tiles
            .keys()
            .filter(|id| !keep.contains(*id))
            .cloned()
            .collect();
        stale.sort();
        for id in &stale {
            self.tiles.remove(id);
        }
        stale
    }

    /// Evicts the least-recently-used non-ready tile (trimmed beats hidden;
    /// an actively painted Ready tile is never evicted). Returns its id.
    fn evict_one(&mut self) -> Option<String> {
        let victim = self
            .tiles
            .iter()
            .filter(|(_, record)| record.state != VirtualTileState::Ready)
            .min_by_key(|(_, record)| {
                (
                    match record.state {
                        VirtualTileState::Trimmed => 0u8,
                        VirtualTileState::Hidden => 1,
                        VirtualTileState::Ready => 2,
                    },
                    record.last_used,
                )
            })
            .map(|(id, _)| id.clone());
        if let Some(id) = &victim {
            self.tiles.remove(id);
        }
        victim
    }
}


/// One stable patch selected for the future virtual-surface production route.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VirtualTileRouteEntry {
    pub id: String,
    pub width: u32,
    pub height: u32,
    pub content_key: u64,
}

/// Pure frame operations prepared for overlay.rs glue. Nothing here mutates
/// the compositor; only the explicit Round56 Active gate may execute these
/// against VirtualSurfaceBackend. Shadow stays observational and Off is a
/// strict no-op; every failure of an active operation falls back to the
/// existing flip-swapchain path.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct VirtualTileRoutePlan {
    pub mode: VirtualTileShadowMode,
    pub ensure: Vec<VirtualTileRouteEntry>,
    pub update: Vec<VirtualTileRouteEntry>,
    pub restore: Vec<String>,
    pub hide: Vec<String>,
    pub retire: Vec<String>,
    pub passthrough: Vec<String>,
    pub trim_hidden: bool,
}

/// Stateful, COM-free route preparation helper. It consumes the existing
/// ADR-14 shadow eligibility (default off), never changes draw calls, and
/// prepares the minimal ensure/update/restore/hide/retire work for the
/// virtual-surface backend. off is a strict no-op. reject_tile lets the owner
/// fall back to a swapchain when a prepared COM ensure/update fails and retry
/// the candidate on a later shadow-stable frame.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VirtualTileRoutePlanner {
    shadow: VirtualTileShadowTracker,
    admitted: std::collections::BTreeMap<String, VirtualTileRouteEntry>,
    hidden: std::collections::BTreeSet<String>,
}

impl VirtualTileRoutePlanner {
    pub fn routed_len(&self) -> usize {
        self.admitted.len()
    }

    pub fn is_routed(&self, id: &str) -> bool {
        self.admitted.contains_key(id)
    }

    pub fn is_hidden(&self, id: &str) -> bool {
        self.hidden.contains(id)
    }

    pub fn shadow_counters(&self) -> &VirtualTileShadowCounters {
        self.shadow.counters()
    }

    /// The caller reports a failed backend ensure/update for id. The route is
    /// dropped so the caller may keep drawing it on the swapchain this frame;
    /// the next shadow-stable frame prepares ensure again. Returns true when id
    /// was admitted. Hidden bookkeeping is cleared too (no leaked side state).
    pub fn reject_tile(&mut self, id: &str) -> bool {
        self.hidden.remove(id);
        self.admitted.remove(id).is_some()
    }

    /// Prepare one frame. With virtual_tile_shadow_mode() default Off this is
    /// a pure no-op (default plan, zero state mutation). Only stable candidates
    /// through the existing ADR-14 gates may be ensured. If an admitted patch
    /// turns ineligible, its tile is hidden+eligible for Trim; when it becomes
    /// eligible again it is restored (and marked for an update). Missing ids
    /// are retired immediately so admitted state and backend handles never leak.
    pub fn prepare_frame(
        &mut self,
        mode: VirtualTileShadowMode,
        patches: &[OverlayPatch],
        content_keys: &std::collections::HashMap<String, u64>,
    ) -> VirtualTileRoutePlan {
        let mut plan = VirtualTileRoutePlan { mode, ..Default::default() };
        if !mode.is_enabled() {
            return plan;
        }
        self.shadow.begin_frame(mode);
        let live: std::collections::HashSet<&str> =
            patches.iter().map(|patch| patch.id.as_str()).collect();
        for patch in patches {
            let key = content_keys.get(&patch.id).copied().unwrap_or(0);
            let eligible = self.shadow.observe_patch(patch, key, mode);
            let width = u32::try_from(patch.rect.width).ok();
            let height = u32::try_from(patch.rect.height).ok();
            if let Some(previous) = self.admitted.get(&patch.id).cloned() {
                let same_size = width == Some(previous.width) && height == Some(previous.height);
                let structurally_allowed = virtual_tile_candidate(patch, u32::MAX);
                if structurally_allowed && same_size {
                    if self.hidden.remove(&patch.id) {
                        plan.restore.push(patch.id.clone());
                        // A restored Trimmed tile is fully dirty; refresh it even
                        // when the content key itself did not change.
                        plan.update.push(previous.clone());
                    }
                    if previous.content_key != key {
                        let entry = VirtualTileRouteEntry {
                            content_key: key,
                            ..previous.clone()
                        };
                        self.admitted.insert(patch.id.clone(), entry.clone());
                        plan.update.push(entry);
                    }
                } else {
                    // The patch is still live, but no longer qualifies. Keep the
                    // tile reserved-but-hidden so Trim can release its pixels and
                    // a later eligible frame can restore it without a leak.
                    if self.hidden.insert(patch.id.clone()) {
                        plan.hide.push(patch.id.clone());
                    }
                    plan.passthrough.push(patch.id.clone());
                }
            } else if eligible {
                let Some((width, height)) = width.zip(height) else {
                    plan.passthrough.push(patch.id.clone());
                    continue;
                };
                let entry = VirtualTileRouteEntry {
                    id: patch.id.clone(),
                    width,
                    height,
                    content_key: key,
                };
                self.admitted.insert(patch.id.clone(), entry.clone());
                plan.ensure.push(entry);
            } else {
                plan.passthrough.push(patch.id.clone());
            }
        }
        // Missing ids are retired, not hidden forever: their COM handles and
        // admitted bookkeeping both go away in the same frame (zero leak).
        let stale: Vec<String> = self
            .admitted
            .keys()
            .filter(|id| !live.contains(id.as_str()))
            .cloned()
            .collect();
        for id in stale {
            self.admitted.remove(&id);
            self.hidden.remove(&id);
            plan.retire.push(id);
        }
        plan.trim_hidden = !self.hidden.is_empty();
        self.shadow.end_frame(patches);
        plan
    }
}

/// Round56 cumulative Active-gate execution and fail-open counters. Only an
/// explicitly active frame mutates this state; Off and Shadow leave it default.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VirtualTileActiveCounters {
    pub frames: u64,
    pub routed_patches: u64,
    pub ensured: u64,
    pub updated: u64,
    pub restored: u64,
    pub hidden: u64,
    pub retired: u64,
    pub trimmed: u64,
    pub passthrough: u64,
    /// Fail-open decisions to the existing flip-swapchain path (unsupported
    /// plans and backend errors combined). Off/Shadow leave this zero.
    pub fallback: u64,
    pub fallback_unsupported: u64,
    pub fallback_backend_error: u64,
    /// Cleanup itself failed; the stale tile is withheld from both paths for
    /// one or more frames so a failed hide/retire cannot double-draw.
    pub fallback_blocked: u64,
}

/// Per-frame routing decision consumed by overlay.rs. A patch is in exactly
/// one of the two draw paths unless a failed cleanup forced a temporary
/// one-frame withhold (blocked) to guarantee no double draw.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VirtualTileActiveFrame {
    pub routed: Vec<String>,
    pub fallback: Vec<String>,
    pub blocked: Vec<String>,
}

impl VirtualTileActiveFrame {
    pub fn skips_swapchain(&self, id: &str) -> bool {
        self.routed.iter().any(|routed| routed == id) || self.blocked.iter().any(|blocked| blocked == id)
    }

    pub fn routes_virtual(&self, id: &str) -> bool {
        self.routed.iter().any(|routed| routed == id)
    }
}

/// Backend seam for the pure Active executor. Production implements this over
/// VirtualSurfaceBackend; tests supply a deterministic fake without COM.
pub trait VirtualTileActiveSink {
    /// Create the tile; no draw/offset side effect is implied. Returns false on
    /// any backend error and the executor must then fail-open.
    fn ensure_tile(&mut self, entry: &VirtualTileRouteEntry, patch: &OverlayPatch) -> bool;
    /// Redraw changed tile content (mark dirty + update). Called once after a
    /// successful ensure and once per deduplicated update entry.
    fn update_tile(&mut self, entry: &VirtualTileRouteEntry, patch: &OverlayPatch) -> bool;
    /// Move an already-routed tile to the current patch rect via SetOffset.
    fn position_tile(&mut self, entry: &VirtualTileRouteEntry, patch: &OverlayPatch) -> bool;
    fn set_tile_visible(&mut self, id: &str, visible: bool) -> bool;
    fn trim_hidden_tiles(&mut self) -> usize;
    fn retire_tile(&mut self, id: &str) -> bool;
    /// Observability for cleanup failure decisions: false means a failed
    /// retire left no stale visual, so swapchain fallback is safe.
    fn has_tile(&self, id: &str) -> bool;
}

/// True only for the first Active slice's static rect-local patch shapes.
/// Anchored/leader geometry needs translated/expanded surfaces and rich/glint
/// kinds are already excluded by ADR-14; both fail-open to flip swapchains.
fn virtual_tile_active_patch_supported(patch: &OverlayPatch) -> bool {
    patch.anchor.is_none()
        && patch.leader_to.is_none()
        && virtual_tile_candidate(patch, u32::MAX)
}

/// Stateful Round56 Active scheduler. It executes only an Active plan against a
/// sink; Shadow/Off plans return without touching state or sink (Shadow stays
/// observational). All backend-capability checks happen before any mutation,
/// then backend errors are cleaned up and reported as fail-open fallback.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VirtualTileActiveExecutor {
    counters: VirtualTileActiveCounters,
    pending_retire: std::collections::BTreeSet<String>,
}

impl VirtualTileActiveExecutor {
    pub fn counters(&self) -> &VirtualTileActiveCounters {
        &self.counters
    }

    pub fn pending_retire_len(&self) -> usize {
        self.pending_retire.len()
    }

    fn report_failure<S: VirtualTileActiveSink + ?Sized>(
        &mut self,
        planner: &mut VirtualTileRoutePlanner,
        sink: &mut S,
        id: &str,
        unsupported: bool,
        failed: &mut std::collections::BTreeSet<String>,
        blocked: &mut std::collections::BTreeSet<String>,
    ) {
        self.counters.fallback = self.counters.fallback.saturating_add(1);
        if unsupported {
            self.counters.fallback_unsupported = self.counters.fallback_unsupported.saturating_add(1);
        } else {
            self.counters.fallback_backend_error = self.counters.fallback_backend_error.saturating_add(1);
        }
        failed.insert(id.to_owned());
        planner.reject_tile(id);
        if sink.retire_tile(id) || !sink.has_tile(id) {
            return;
        }
        // The tile may still be visible, so drawing the swapchain too would be
        // double draw. Withhold it until a retry can retire the stale visual.
        self.pending_retire.insert(id.to_owned());
        blocked.insert(id.to_owned());
        self.counters.fallback_blocked = self.counters.fallback_blocked.saturating_add(1);
        tracing::warn!("virtual tile: active fallback blocked cleanly while retrying stale tile {id}");
    }

    pub fn execute_active_frame<S: VirtualTileActiveSink + ?Sized>(
        &mut self,
        planner: &mut VirtualTileRoutePlanner,
        plan: &VirtualTileRoutePlan,
        patches: &[OverlayPatch],
        sink: &mut S,
    ) -> VirtualTileActiveFrame {
        if !plan.mode.is_active() {
            return VirtualTileActiveFrame::default();
        }
        self.counters.frames = self.counters.frames.saturating_add(1);
        self.counters.passthrough = self.counters.passthrough.saturating_add(plan.passthrough.len() as u64);
        let by_id: std::collections::HashMap<&str, &OverlayPatch> =
            patches.iter().map(|patch| (patch.id.as_str(), patch)).collect();
        let mut failed = std::collections::BTreeSet::new();
        let mut blocked = std::collections::BTreeSet::new();

        // Retry stale cleanup first. While it remains unresolved, that id is
        // withheld from both draw paths so no stale visual can double-draw.
        if !self.pending_retire.is_empty() {
            let pending: Vec<String> = self.pending_retire.iter().cloned().collect();
            for id in pending {
                if sink.retire_tile(&id) {
                    self.pending_retire.remove(&id);
                    self.counters.retired = self.counters.retired.saturating_add(1);
                } else {
                    if planner.is_routed(&id) {
                        planner.reject_tile(&id);
                    }
                    failed.insert(id.clone());
                    blocked.insert(id);
                }
            }
        }

        for id in &plan.retire {
            if self.pending_retire.contains(id) {
                continue;
            }
            if sink.retire_tile(id) {
                self.counters.retired = self.counters.retired.saturating_add(1);
            } else {
                self.report_failure(planner, sink, id, false, &mut failed, &mut blocked);
            }
        }

        for id in &plan.restore {
            if failed.contains(id) {
                continue;
            }
            let Some(patch) = by_id.get(id.as_str()).copied() else {
                self.report_failure(planner, sink, id, true, &mut failed, &mut blocked);
                continue;
            };
            if !virtual_tile_active_patch_supported(patch) {
                self.report_failure(planner, sink, id, true, &mut failed, &mut blocked);
                continue;
            }
            if sink.set_tile_visible(id, true) {
                self.counters.restored = self.counters.restored.saturating_add(1);
            } else {
                self.report_failure(planner, sink, id, false, &mut failed, &mut blocked);
            }
        }

        for id in &plan.hide {
            if failed.contains(id) {
                continue;
            }
            let unsupported = by_id.get(id.as_str()).is_some_and(|patch| {
                !virtual_tile_active_patch_supported(patch)
                    && virtual_tile_rejection(patch, u32::MAX)
                        != Some(VirtualTileRejection::Ephemeral)
            });
            if sink.set_tile_visible(id, false) {
                self.counters.hidden = self.counters.hidden.saturating_add(1);
                if unsupported {
                    // A formerly routed patch became unsupported/ineligible and
                    // is now excluded from virtual drawing. Count the fail-open
                    // flip-path decision explicitly.
                    self.counters.fallback_unsupported = self.counters.fallback_unsupported.saturating_add(1);
                    self.counters.fallback = self.counters.fallback.saturating_add(1);
                    failed.insert(id.clone());
                }
            } else {
                self.report_failure(planner, sink, id, false, &mut failed, &mut blocked);
            }
        }

        for entry in &plan.ensure {
            if failed.contains(&entry.id) {
                continue;
            }
            let Some(patch) = by_id.get(entry.id.as_str()).copied() else {
                self.report_failure(planner, sink, &entry.id, true, &mut failed, &mut blocked);
                continue;
            };
            let width = u32::try_from(patch.rect.width).ok();
            let height = u32::try_from(patch.rect.height).ok();
            if !virtual_tile_active_patch_supported(patch)
                || width != Some(entry.width)
                || height != Some(entry.height)
            {
                self.report_failure(planner, sink, &entry.id, true, &mut failed, &mut blocked);
                continue;
            }
            if !sink.ensure_tile(entry, patch) {
                self.report_failure(planner, sink, &entry.id, false, &mut failed, &mut blocked);
                continue;
            }
            self.counters.ensured = self.counters.ensured.saturating_add(1);
            // A fresh virtual surface is blank: paint its initial content now.
            if sink.update_tile(entry, patch) {
                self.counters.updated = self.counters.updated.saturating_add(1);
            } else {
                self.report_failure(planner, sink, &entry.id, false, &mut failed, &mut blocked);
            }
        }

        // Restore can enqueue an update then a changed-content update for the
        // same id in one frame. Deduplicate by id, keeping the last (current)
        // content key so at most one virtual redraw happens per patch.
        let mut latest_updates: std::collections::BTreeMap<&str, &VirtualTileRouteEntry> =
            std::collections::BTreeMap::new();
        for entry in &plan.update {
            latest_updates.insert(entry.id.as_str(), entry);
        }
        for (id, entry) in latest_updates {
            if failed.contains(id) || planner.is_hidden(id) || !planner.is_routed(id) {
                continue;
            }
            let Some(patch) = by_id.get(id).copied() else {
                self.report_failure(planner, sink, id, true, &mut failed, &mut blocked);
                continue;
            };
            let width = u32::try_from(patch.rect.width).ok();
            let height = u32::try_from(patch.rect.height).ok();
            if !virtual_tile_active_patch_supported(patch)
                || width != Some(entry.width)
                || height != Some(entry.height)
            {
                self.report_failure(planner, sink, id, true, &mut failed, &mut blocked);
                continue;
            }
            if sink.update_tile(entry, patch) {
                self.counters.updated = self.counters.updated.saturating_add(1);
            } else {
                self.report_failure(planner, sink, id, false, &mut failed, &mut blocked);
            }
        }

        // Position every successfully admitted tile (including unchanged
        // ones) after mutations. This is a compositor SetOffset, no repaint.
        let admitted: Vec<(String, VirtualTileRouteEntry)> = planner
            .admitted
            .iter()
            .map(|(id, entry)| (id.clone(), entry.clone()))
            .collect();
        for (id, entry) in admitted {
            if failed.contains(&id) || blocked.contains(&id) || planner.is_hidden(&id) {
                continue;
            }
            let Some(patch) = by_id.get(id.as_str()).copied() else {
                self.report_failure(planner, sink, &id, true, &mut failed, &mut blocked);
                continue;
            };
            if !virtual_tile_active_patch_supported(patch) {
                self.report_failure(planner, sink, &id, true, &mut failed, &mut blocked);
                continue;
            }
            if !sink.position_tile(&entry, patch) {
                self.report_failure(planner, sink, &id, false, &mut failed, &mut blocked);
            }
        }

        if plan.trim_hidden {
            let trimmed = sink.trim_hidden_tiles();
            self.counters.trimmed = self.counters.trimmed.saturating_add(trimmed as u64);
        }

        let routed: Vec<String> = planner
            .admitted
            .keys()
            .filter(|id| !planner.is_hidden(id))
            .cloned()
            .collect();
        self.counters.routed_patches = self.counters.routed_patches.saturating_add(routed.len() as u64);
        let blocked_vec: Vec<String> = blocked.iter().cloned().collect();
        let fallback: Vec<String> = failed
            .iter()
            .filter(|id| !blocked.contains(*id))
            .cloned()
            .collect();
        VirtualTileActiveFrame { routed, fallback, blocked: blocked_vec }
    }
}

/// Production sink over the existing VirtualSurfaceBackend. Every operation
/// is a direct, fail-open boolean; the deferred device Commit() stays in
/// DcompPipeline::flush_commit via VirtualSurfaceBackend::commit_pending.
struct DcompVirtualTileSink<'a, F>
where
    F: FnMut(&str, &OverlayPatch, &ID2D1DeviceContext) -> bool,
{
    backend: &'a mut VirtualSurfaceBackend,
    origin_x: i32,
    origin_y: i32,
    draw_patch: F,
}

impl<'a, F> VirtualTileActiveSink for DcompVirtualTileSink<'a, F>
where
    F: FnMut(&str, &OverlayPatch, &ID2D1DeviceContext) -> bool,
{
    fn ensure_tile(&mut self, entry: &VirtualTileRouteEntry, _patch: &OverlayPatch) -> bool {
        self.backend.ensure_tile(&entry.id, entry.width, entry.height)
    }

    fn update_tile(&mut self, entry: &VirtualTileRouteEntry, patch: &OverlayPatch) -> bool {
        let full = RECT {
            left: 0,
            top: 0,
            right: entry.width as i32,
            bottom: entry.height as i32,
        };
        if self.backend.mark_tile_dirty(&entry.id, full) == 0 {
            return false;
        }
        let Self { backend, draw_patch, .. } = self;
        let mut draw_ok = true;
        let updated = backend.update_tile(&entry.id, |context| {
            if !draw_patch(&entry.id, patch, context) {
                draw_ok = false;
            }
        });
        updated && draw_ok
    }

    fn position_tile(&mut self, entry: &VirtualTileRouteEntry, patch: &OverlayPatch) -> bool {
        // The Active first slice accepts only rect-local, non-anchored and
        // leader-less patches, so patch.rect is the resolved overlay rect.
        self.backend.set_tile_offset(
            &entry.id,
            (patch.rect.x - self.origin_x) as f32,
            (patch.rect.y - self.origin_y) as f32,
        )
    }

    fn set_tile_visible(&mut self, id: &str, visible: bool) -> bool {
        self.backend.set_tile_visible(id, visible)
    }

    fn trim_hidden_tiles(&mut self) -> usize {
        self.backend.trim_hidden_tiles()
    }

    fn retire_tile(&mut self, id: &str) -> bool {
        self.backend.retire_tile(id)
    }

    fn has_tile(&self, id: &str) -> bool {
        self.backend.tile_size(id).is_some()
    }
}

/// Minimal D2D drawing facade for a virtual-tile update surface. It mirrors
/// the DcompPipeline primitives needed by the static (non-glint/non-rich)
/// Active candidates without touching the main swapchain's context or brush.
pub(crate) struct VirtualTileD2dPainter<'a> {
    context: &'a ID2D1DeviceContext,
    brush: ID2D1SolidColorBrush,
    text_formats: std::rc::Rc<TextFormatCache>,
    dpi: f32,
}

impl<'a> VirtualTileD2dPainter<'a> {
    pub(crate) fn new(
        context: &'a ID2D1DeviceContext,
        text_formats: std::rc::Rc<TextFormatCache>,
        dpi: f32,
    ) -> Option<Self> {
        let brush = unsafe {
            context
                .CreateSolidColorBrush(
                    &D2D1_COLOR_F { r: 1.0, g: 1.0, b: 1.0, a: 1.0 },
                    None,
                )
                .ok()?
        };
        Some(Self { context, brush, text_formats, dpi })
    }

    fn set_brush(&self, rgb: [u8; 3], alpha: f32) {
        unsafe {
            self.brush.SetColor(&D2D1_COLOR_F {
                r: rgb[0] as f32 / 255.0,
                g: rgb[1] as f32 / 255.0,
                b: rgb[2] as f32 / 255.0,
                a: alpha.clamp(0.0, 1.0),
            });
        }
    }

    pub(crate) fn line(&self, x0: f32, y0: f32, x1: f32, y1: f32, rgb: [u8; 3], alpha: f32, width: f32) {
        self.set_brush(rgb, alpha);
        unsafe {
            let _ = self.context.DrawLine(
                Vector2 { x: x0, y: y0 },
                Vector2 { x: x1, y: y1 },
                &self.brush,
                width,
                None,
            );
        }
    }

    pub(crate) fn frame(&self, rect: D2D_RECT_F, rgb: [u8; 3], alpha: f32, stroke: f32) {
        self.set_brush(rgb, alpha);
        unsafe {
            let _ = self.context.DrawRectangle(&rect, &self.brush, stroke, None);
        }
    }

    pub(crate) fn rounded_fill(&self, rect: D2D_RECT_F, radius: f32, rgb: [u8; 3], alpha: f32) {
        self.set_brush(rgb, alpha);
        let rounded = D2D1_ROUNDED_RECT { rect, radiusX: radius, radiusY: radius };
        unsafe {
            let _ = self.context.FillRoundedRectangle(&rounded, &self.brush);
        }
    }

    /// Locale-aware text draw: selects the locale-specific DirectWrite format
    /// bucket while preserving explicit font-family overrides from `style`.
    pub(crate) fn text_with_streaming_style_locale(
        &self,
        content: &str,
        rect: D2D_RECT_F,
        rgb: [u8; 3],
        alpha: f32,
        streaming: bool,
        style: TextStyleOverride<'_>,
        locale: Option<&str>,
    ) {
        if content.is_empty() {
            return;
        }
        let width = rect.right - rect.left;
        let height = rect.bottom - rect.top;
        if width <= 0.0 || height <= 0.0 {
            return;
        }
        self.set_brush(rgb, alpha);
        let key = self.text_formats.style_key_for_locale(dpi_key(self.dpi), style, locale);
        let Some(layout) = self.text_formats.layout(key, content, width, height, streaming) else {
            return;
        };
        unsafe {
            let _ = self.context.DrawTextLayout(
                Vector2 { x: rect.left, y: rect.top },
                &layout,
                &self.brush,
                D2D1_DRAW_TEXT_OPTIONS_CLIP | D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT,
            );
        }
    }

    pub(crate) fn image(
        &self,
        payload: &crate::protocol::ImagePayload,
        dest: D2D_RECT_F,
        opacity: f32,
    ) -> bool {
        if payload.width == 0 || payload.height == 0 {
            return false;
        }
        let expected = payload.width as usize * payload.height as usize * 4;
        if payload.bgra.len() < expected {
            return false;
        }
        unsafe {
            let props = D2D1_BITMAP_PROPERTIES1 {
                pixelFormat: D2D1_PIXEL_FORMAT {
                    format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
                },
                dpiX: 96.0,
                dpiY: 96.0,
                bitmapOptions: windows::Win32::Graphics::Direct2D::D2D1_BITMAP_OPTIONS_NONE,
                colorContext: std::mem::ManuallyDrop::new(None),
            };
            let size = D2D_SIZE_U { width: payload.width, height: payload.height };
            let bitmap = match self.context.CreateBitmap(
                size,
                Some(payload.bgra.as_ptr() as *const _),
                payload.width * 4,
                &props,
            ) {
                Ok(bitmap) => bitmap,
                Err(_) => return false,
            };
            let _ = self.context.DrawBitmap(
                &bitmap,
                Some(&dest),
                opacity.clamp(0.0, 1.0),
                windows::Win32::Graphics::Direct2D::D2D1_INTERPOLATION_MODE_LINEAR,
                None,
                None,
            );
            true
        }
    }

    /// Glints are never Active candidates (ADR-14); the trait still needs a
    /// safe failure result, which makes the frame fail-open if ever called.
    pub(crate) fn glow(
        &mut self,
        _rect: D2D_RECT_F,
        _radius: f32,
        _rgb: [u8; 3],
        _alpha: f32,
        _deviation: f32,
    ) -> bool {
        false
    }
}

/// One live virtual-surface tile: the DComp surface, its visual and the
/// registry mirror. Dropping the pair releases the COM references; removing
/// from the host tree is done explicitly by the backend.
struct VirtualSurfaceHandles {
    surface: IDCompositionVirtualSurface,
    visual: IDCompositionVisual,
    width: u32,
    height: u32,
}

/// Minimal concrete backend for `IDCompositionDevice2::CreateVirtualSurface`
/// (issue #129).
///
/// A low-frequency (static) overlay tile is represented by one virtual
/// surface plus one child visual of `host`. Pending tile rects are updated
/// with `IDCompositionSurface::BeginDraw` (requesting an `IDXGISurface` and
/// building a D2D context from it, so no D2D-association of the composition
/// device is required), and hidden tiles release their offscreen pixels with
/// `IDCompositionVirtualSurface::Trim`, forcing a full repaint on re-show.
/// High-frequency dynamic patches stay on the existing flip-model swapchains;
/// nothing here changes those, the main HDR swapchain, or waitable latency.
///
/// The backend only records `commit_pending`; the owning pipeline's deferred
/// end-of-frame `Commit()` flushes the shared device once (issue #102/#105).
pub struct VirtualSurfaceBackend {
    device2: IDCompositionDevice2,
    host: IDCompositionVisual,
    registry: VirtualTileRegistry,
    handles: std::collections::HashMap<String, VirtualSurfaceHandles>,
    commit_pending: bool,
}

impl VirtualSurfaceBackend {
    fn new(device2: IDCompositionDevice2, host: IDCompositionVisual) -> Self {
        Self {
            device2,
            host,
            registry: VirtualTileRegistry::default(),
            handles: std::collections::HashMap::new(),
            commit_pending: false,
        }
    }

    /// Number of virtual-surface tiles currently alive (resident + trimmed).
    pub fn tile_count(&self) -> usize {
        self.handles.len()
    }

    /// (width, height) of a live tile, or None when the id is unknown.
    pub fn tile_size(&self, id: &str) -> Option<(u32, u32)> {
        self.registry.size(id)
    }

    /// True when a visual/surface mutation awaits the deferred device commit.
    pub fn has_pending_commit(&self) -> bool {
        self.commit_pending
    }

    pub fn clear_pending_commit(&mut self) {
        self.commit_pending = false;
    }

    fn remove_handles(&mut self, id: &str) -> bool {
        match self.handles.remove(id) {
            Some(handle) => {
                unsafe {
                    let _ = self.host.RemoveVisual(&handle.visual);
                }
                true
            }
            None => false,
        }
    }

    /// Creates (or resizes in place) the virtual surface + visual for `id`.
    /// Returns false for invalid/oversized dimensions, a failed COM call, or a
    /// full pool with no evictable (hidden/trimmed) tile.
    pub fn ensure_tile(&mut self, id: &str, width: u32, height: u32) -> bool {
        if VirtualTileGrid::new(width, height).is_none() {
            return false;
        }
        if let Some(handle) = self.handles.get(id) {
            if handle.width == width && handle.height == height {
                self.registry.ensure(id, width, height);
                return true;
            }
        }
        if self.handles.contains_key(id) {
            let Some(handle) = self.handles.get(id) else {
                return false;
            };
            if unsafe { handle.surface.Resize(width, height) }.is_err() {
                tracing::warn!("virtual surface: Resize failed for tile {id}");
                return false;
            }
            if let Some(handle) = self.handles.get_mut(id) {
                handle.width = width;
                handle.height = height;
            }
            self.registry.ensure(id, width, height);
            self.commit_pending = true;
            return true;
        }
        if self.handles.len() >= VIRTUAL_SURFACE_MAX_TILES {
            let Some(victim) = self.registry.evict_one() else {
                return false;
            };
            self.remove_handles(&victim);
        }
        let surface = match unsafe {
            self.device2.CreateVirtualSurface(
                width,
                height,
                DXGI_FORMAT_B8G8R8A8_UNORM,
                DXGI_ALPHA_MODE_PREMULTIPLIED,
            )
        } {
            Ok(surface) => surface,
            Err(err) => {
                tracing::warn!("virtual surface: CreateVirtualSurface failed: {err}");
                return false;
            }
        };
        let visual: IDCompositionVisual = match unsafe { self.device2.CreateVisual() } {
            Ok(visual) => match visual.cast::<IDCompositionVisual>() {
                Ok(visual) => visual,
                Err(err) => {
                    tracing::warn!("virtual surface: CreateVisual cast failed: {err}");
                    return false;
                }
            },
            Err(err) => {
                tracing::warn!("virtual surface: CreateVisual failed: {err}");
                return false;
            }
        };
        let content: windows::core::IUnknown = match surface.cast() {
            Ok(content) => content,
            Err(err) => {
                tracing::warn!("virtual surface: surface content cast failed: {err}");
                return false;
            }
        };
        if let Err(err) = unsafe { visual.SetContent(&content) } {
            tracing::warn!("virtual surface: SetContent failed: {err}");
            return false;
        }
        if let Err(err) = unsafe { self.host.AddVisual(&visual, true, None) } {
            tracing::warn!("virtual surface: host AddVisual failed: {err}");
            return false;
        }
        self.handles.insert(
            id.to_owned(),
            VirtualSurfaceHandles { surface, visual, width, height },
        );
        self.registry.ensure(id, width, height);
        self.commit_pending = true;
        true
    }

    /// Shows/hides the tile visual. Hiding keeps the surface (and its pixels)
    /// alive; call `trim_hidden_tiles` to release VRAM afterwards.
    pub fn set_tile_visible(&mut self, id: &str, visible: bool) -> bool {
        let Some(handle) = self.handles.get(id) else {
            return false;
        };
        let result = if visible {
            match handle.surface.cast::<windows::core::IUnknown>() {
                Ok(content) => unsafe { handle.visual.SetContent(&content) },
                Err(err) => {
                    tracing::warn!("virtual surface: show SetContent cast failed: {err}");
                    return false;
                }
            }
        } else {
            unsafe { handle.visual.SetContent(None::<&windows::core::IUnknown>) }
        };
        if let Err(err) = result {
            tracing::warn!("virtual surface: SetContent visibility failed: {err}");
            return false;
        }
        self.registry.set_visible(id, visible);
        self.commit_pending = true;
        true
    }

    /// Compositor-side move (SetOffset only; no repaint, no present).
    pub fn set_tile_offset(&mut self, id: &str, x: f32, y: f32) -> bool {
        let Some(handle) = self.handles.get(id) else {
            return false;
        };
        unsafe {
            if handle.visual.SetOffsetX2(x).is_err() || handle.visual.SetOffsetY2(y).is_err() {
                return false;
            }
        }
        self.registry.touch(id);
        self.commit_pending = true;
        true
    }

    /// Marks the tile rectangles intersecting `rect` dirty for the next
    /// `update_tile` call. Returns the number of tiles touched.
    pub fn mark_tile_dirty(&mut self, id: &str, rect: RECT) -> usize {
        self.registry.mark_dirty(id, rect)
    }

    /// Redraws every dirty tile rect then records the surface update (the
    /// device Commit stays deferred to the pipeline's end-of-frame flush).
    ///
    /// `draw` is called once per dirty tile rectangle with a D2D device
    /// context whose transform maps tile-local pixels to the update surface;
    /// it must paint the full tile (the previous contents are undefined).
    pub fn update_tile<F>(&mut self, id: &str, mut draw: F) -> bool
    where
        F: FnMut(&ID2D1DeviceContext),
    {
        let Some(surface) = self.handles.get(id).map(|handle| handle.surface.clone()) else {
            return false;
        };
        let pending = self.registry.pending_dirty_rects(id);
        if pending.is_empty() {
            return true;
        }
        for rect in pending {
            if let Err(err) = unsafe { draw_virtual_surface_rect(&surface, &rect, &mut draw) } {
                tracing::warn!("virtual surface: tile {id} update failed: {err}");
                return false;
            }
        }
        self.registry.mark_painted(id);
        self.commit_pending = true;
        true
    }

    /// Releases offscreen pixels for every hidden tile via
    /// `IDCompositionVirtualSurface::Trim` (null rectangle list = keep no
    /// pixels). A trimmed tile becomes fully dirty so its next `update_tile`
    /// repaints every rect. Returns the number of tiles trimmed successfully.
    pub fn trim_hidden_tiles(&mut self) -> usize {
        let ids = self.registry.trim_hidden();
        let mut trimmed = 0;
        for id in ids {
            let Some(handle) = self.handles.get(&id) else {
                self.registry.restore_hidden(&id);
                continue;
            };
            match unsafe { handle.surface.Trim(None) } {
                Ok(()) => trimmed += 1,
                Err(err) => {
                    tracing::warn!("virtual surface: Trim failed for tile {id}: {err}");
                    self.registry.restore_hidden(&id);
                }
            }
        }
        if trimmed > 0 {
            self.commit_pending = true;
        }
        trimmed
    }

    /// Removes the tile and its visual from the composition tree.
    pub fn retire_tile(&mut self, id: &str) -> bool {
        let Some(handle) = self.handles.remove(id) else {
            return false;
        };
        unsafe {
            let _ = self.host.RemoveVisual(&handle.visual);
        }
        self.registry.remove(id);
        self.commit_pending = true;
        true
    }

    /// Drops tiles not in `keep` (stale patch ids), returning how many were
    /// retired. Mirrors `prune_patch_visuals` for the virtual-surface pool.
    pub fn retain_tiles(&mut self, keep: &std::collections::HashSet<String>) -> usize {
        let stale = self.registry.remove_stale(keep);
        for id in &stale {
            if let Some(handle) = self.handles.remove(id) {
                unsafe {
                    let _ = self.host.RemoveVisual(&handle.visual);
                }
            }
        }
        if !stale.is_empty() {
            self.commit_pending = true;
        }
        stale.len()
    }
}

/// Draws one dirty tile rect: `BeginDraw` hands back a DXGI surface for the
/// update region, we build a D2D context around it, translate tile-local
/// coordinates to the returned update offset, fully clear the region, invoke
/// `draw`, and always close the DComp update with `EndDraw`.
unsafe fn draw_virtual_surface_rect<F>(
    surface: &IDCompositionVirtualSurface,
    update: &RECT,
    draw: &mut F,
) -> windows::core::Result<()>
where
    F: FnMut(&ID2D1DeviceContext),
{
    let mut offset = POINT::default();
    let dxgi_surface: IDXGISurface =
        surface.BeginDraw(Some(update as *const RECT), &mut offset)?;
    let drawn = (|| -> windows::core::Result<()> {
        let context = D2D1CreateDeviceContext(&dxgi_surface, None)?;
        context.SetDpi(96.0, 96.0);
        context.SetTransform(&windows_numerics::Matrix3x2::translation(
            -(offset.x as f32),
            -(offset.y as f32),
        ));
        context.BeginDraw();
        context.Clear(Some(&D2D1_COLOR_F { r: 0.0, g: 0.0, b: 0.0, a: 0.0 }));
        draw(&context);
        context.EndDraw(None, None)?;
        Ok(())
    })();
    let ended = surface.EndDraw();
    drawn.and(ended)
}

/// Owns the waitable handle from `IDXGISwapChain2::GetFrameLatencyWaitableObject`.
/// The handle is not freed by releasing the swapchain: MSDN says to call
/// CloseHandle when done, so Drop closes it on every teardown/resize path.
struct FrameLatencyWaitable(HANDLE);

impl FrameLatencyWaitable {
    /// Bounded wait (never infinite) for the swapchain to accept another frame.
    fn wait_bounded(&self) -> bool {
        if self.0.is_invalid() {
            return false;
        }
        unsafe {
            let result = WaitForSingleObjectEx(self.0, FRAME_LATENCY_WAIT_MS, false);
            result == WAIT_OBJECT_0 || result == WAIT_ABANDONED
        }
    }
}

impl Drop for FrameLatencyWaitable {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

/// Configure `SetMaximumFrameLatency` and take ownership of the waitable handle.
/// Returns None (and the caller retries without the flag) if anything fails.
unsafe fn attach_frame_latency(swapchain: &IDXGISwapChain1) -> Option<FrameLatencyWaitable> {
    let swapchain2: IDXGISwapChain2 = swapchain.cast().ok()?;
    swapchain2
        .SetMaximumFrameLatency(bounded_frame_latency(OVERLAY_FRAME_LATENCY))
        .ok()?;
    let handle = swapchain2.GetFrameLatencyWaitableObject();
    if handle.is_invalid() {
        return None;
    }
    Some(FrameLatencyWaitable(handle))
}

/// Create a flip-model composition swapchain, preferring DXGI's frame-latency
/// waitable-object flag. On runtimes/adapters that reject it (or when the
/// waitable setup fails) this falls back to the plain chain (`None`) instead of
/// losing the overlay surface. The handle is owned by the returned guard.
unsafe fn create_composition_swapchain(
    factory: &IDXGIFactory2,
    device: &windows::core::IUnknown,
    desc: &DXGI_SWAP_CHAIN_DESC1,
) -> windows::core::Result<(IDXGISwapChain1, Option<FrameLatencyWaitable>)> {
    let mut waitable_desc = *desc;
    waitable_desc.Flags |= DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT.0 as u32;
    match factory.CreateSwapChainForComposition(device, &waitable_desc, None) {
        Ok(sc) => match attach_frame_latency(&sc) {
            Some(waitable) => return Ok((sc, Some(waitable))),
            None => tracing::warn!("dcomp: waitable swapchain setup failed; retrying without the flag"),
        },
        Err(e) => tracing::debug!("dcomp: waitable swapchain unsupported ({e}); retrying without the flag"),
    }
    let sc = factory.CreateSwapChainForComposition(device, desc, None)?;
    Ok((sc, None))
}

/// Create the newest DirectComposition device available (issue #129): Device3
/// exposes `CreateGaussianBlurEffect`.
///
/// `DCompositionCreateDevice3` / `DCompositionCreateDevice2` only accept the
/// documented IIDs `IDCompositionDevice` or `IDCompositionDesktopDevice`.
/// Asking `DCompositionCreateDevice3` for `IDCompositionDevice3` fails with
/// E_NOINTERFACE on the Win11 test machine. Asking either modern creator for
/// `IDCompositionDevice` returns the same device object, which still QIs to
/// Device3 (for blur) and IDCompositionDevice2 (needed by virtual surfaces and
/// the shared awakening sheet). The legacy `DCompositionCreateDevice` object
/// does NOT expose IDCompositionDevice2 on that build, so it is only the
/// last-resort fallback after the Device2-capable creators.
unsafe fn create_composition_device(
    dxgi_device: &IDXGIDevice,
    d3d_unknown: &windows::core::IUnknown,
) -> Option<(IDCompositionDevice, Option<IDCompositionDevice3>)> {
    match DCompositionCreateDevice3::<_, IDCompositionDevice>(d3d_unknown) {
        Ok(device) => {
            let device3 = device.cast::<IDCompositionDevice3>().ok();
            return Some((device, device3));
        }
        Err(e) => tracing::debug!(
            "dcomp init: DCompositionCreateDevice3(IDCompositionDevice) unavailable ({e}); trying Device2"
        ),
    }
    match DCompositionCreateDevice2::<_, IDCompositionDevice>(d3d_unknown) {
        Ok(device) => {
            let device3 = device.cast::<IDCompositionDevice3>().ok();
            return Some((device, device3));
        }
        Err(e) => tracing::debug!(
            "dcomp init: DCompositionCreateDevice2(IDCompositionDevice) unavailable ({e}); falling back to legacy"
        ),
    }
    let legacy: IDCompositionDevice = DCompositionCreateDevice(dxgi_device).ok()?;
    Some((legacy, None))
}

/// One mounted spatial entity: its own small flip-model swapchain composited by a
/// dedicated child visual (issue #68 upgrade 1). Moves are SetOffset-only; redraw
/// happens only when content_key changes.
struct PatchVisual {
    visual: IDCompositionVisual,
    swapchain: IDXGISwapChain1,
    frame_latency: Option<FrameLatencyWaitable>,
    surf_w: u32,
    surf_h: u32,
    content_key: u64,
}

pub struct DcompPipeline {
    device: IDCompositionDevice,
    #[allow(dead_code)]
    target: IDCompositionTarget,
    visual: IDCompositionVisual,
    swapchain: IDXGISwapChain1,
    /// Main swapchain format: B8G8R8A8_UNORM by default, R16G16B16A16_FLOAT
    /// only with the explicit `NEWTYPE_DCOMP_HDR` switch (issue #129 P2).
    swapchain_format: DXGI_FORMAT,
    /// Owned waitable handle for the main flip-model swapchain (issue #129 P1).
    main_frame_latency: Option<FrameLatencyWaitable>,
    context: ID2D1DeviceContext,
    brush: ID2D1SolidColorBrush,
    /// Shared per-DPI DirectWrite text-format cache (issue #129 P1).
    text_formats: std::rc::Rc<TextFormatCache>,
    width: u32,
    height: u32,
    frame_bitmap: Option<ID2D1Bitmap1>,
    dpi: f32,
    needs_full_present: bool,
    prev_dirty: Vec<windows::Win32::Foundation::RECT>,
    blur_effect: Option<ID2D1Effect>,
    hwnd: HWND,
    /// L0 ink content visual (issue #84): explicit child holding the main swapchain —
    /// parent-visual content always draws BELOW children, so keeping the swapchain on
    /// a child is what makes the three-layer order expressible at all.
    l0_ink_visual: Option<IDCompositionVisual>,
    l1_visual: Option<IDCompositionVisual>,
    dxgi_factory: IDXGIFactory2,
    d3d_unknown: windows::core::IUnknown,
    /// Dedicated per-glint visual (issue #79 upgrade A): the attention glint's glow is
    /// rendered once into a small standalone swapchain mounted here, and the breathing
    /// pulse is a GPU-side sinusoidal opacity animation — zero CPU repaints per breath.
    glint_visual: Option<IDCompositionVisual>,
    /// #374 P-3: 4-6 concentric ring-band DComp Visuals with staggered opacity animations.
    awakening_wave: Option<DcompAwakeningWave>,
    /// Held so the compositor animation stays alive even though Rust never reads it.
    #[allow(dead_code)]
    glint_animation: Option<IDCompositionAnimation>,
    glint_swapchain: Option<IDXGISwapChain1>,
    glint_frame_latency: Option<FrameLatencyWaitable>,
    /// Crisp frame child of `glint_visual` (hosts `glint_swapchain`).
    glint_frame_visual: Option<IDCompositionVisual>,
    /// Device3 Gaussian-blurred halo child of `glint_visual` (hosts `glint_glow_swapchain`).
    glint_glow_visual: Option<IDCompositionVisual>,
    glint_blur: Option<IDCompositionGaussianBlurEffect>,
    glint_glow_swapchain: Option<IDXGISwapChain1>,
    glint_glow_frame_latency: Option<FrameLatencyWaitable>,
    /// Per-anchor visual tree (issue #68 upgrade 1): each spatial entity gets its
    /// own visual + small swapchain so scroll-following becomes a compositor
    /// SetOffset — zero redraw, zero tearing.
    patch_visuals: std::collections::HashMap<String, PatchVisual>,
    patch_frame_bitmap: Option<ID2D1Bitmap1>,
    /// One-shot: the legacy full-surface ink swapchain is cleared once after the
    /// per-anchor tree takes over — after that it presents nothing (issue #68).
    main_surface_cleared: bool,
    glint_surface_key: Option<(u32, u32, [u8; 3], u8, u16, u8)>,
    glint_frame_key: Option<(i32, i32, u32, u32, [u8; 3], u8, u16, u8)>,
    glint_seen_this_frame: bool,
    /// Keyed by size+appearance: same-size glints with different colors/alphas must not
    /// overwrite each other's scratch texture mid-frame (issue #74).
    glow_scratch: std::collections::HashMap<(u32, u32, [u8; 3], u8, u16), ID2D1Bitmap1>,
    /// Deferred DirectComposition commit (issue #102/#105): every visual mutation in a
    /// frame only sets this flag; a single atomic device.Commit() flushes at frame end
    /// instead of tearing the compositor tree with several mid-frame commits.
    commit_pending: bool,
    /// Issue #129: IDCompositionDevice2 virtual-surface tier for low-frequency
    /// static tiles. `None` when the runtime lacks Device2; swapchains, waitable
    /// latency and the HDR main surface remain the default path.
    virtual_surfaces: Option<VirtualSurfaceBackend>,
    /// COM-free route preparation for the optional virtual-surface tier. It is
    /// inert under the default `virtual_tile_shadow_mode() == Off`.
    virtual_tile_route: VirtualTileRoutePlanner,
    /// Round56 explicit Active gate executor with fail-open fallback counters.
    virtual_tile_active: VirtualTileActiveExecutor,
    /// Tracks the Active gate lifetime so an env switch back to Off/Shadow
    /// retires every virtual visual before the swapchain draws those patches.
    virtual_tile_active_engaged: bool,
}

impl DcompPipeline {
    pub fn create(hwnd: HWND, width: u32, height: u32) -> Option<Self> {
        if width == 0 || height == 0 {
            return None;
        }
        unsafe {
            let mut d3d: Option<ID3D11Device> = None;
            let mut driver_type = D3D_DRIVER_TYPE_HARDWARE;
            if D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                windows::Win32::Foundation::HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut d3d),
                None,
                None,
            )
            .is_err()
                || d3d.is_none()
            {
                // WARP is the Windows built-in software rasterizer: slower, but keeps the
                // entire DirectComposition path unified when hardware init fails — no
                // mutually exclusive layered-window fallback styles (issue #69).
                tracing::warn!("dcomp init: hardware D3D11 device failed; falling back to WARP software rasterizer");
                driver_type = windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_WARP;
                d3d = None;
                D3D11CreateDevice(
                    None,
                    driver_type,
                    windows::Win32::Foundation::HMODULE::default(),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    None,
                    D3D11_SDK_VERSION,
                    Some(&mut d3d),
                    None,
                    None,
                )
                .ok()?;
            }
            let _ = driver_type;
            let d3d = d3d?;
            let dxgi_device: IDXGIDevice = match d3d.cast() {
                Ok(d) => d,
                Err(e) => { tracing::warn!("dcomp init: IDXGIDevice cast failed: {e}"); return None; }
            };
            let d3d_unknown: windows::core::IUnknown = match d3d.cast() {
                Ok(u) => u,
                Err(e) => { tracing::warn!("dcomp init: IUnknown cast failed: {e}"); return None; }
            };
            // Issue #129: Device3 exposes CreateGaussianBlurEffect; the helper falls
            // back to the legacy Device2 path when the runtime lacks Device3.
            let (device, device3) = match create_composition_device(&dxgi_device, &d3d_unknown) {
                Some(pair) => pair,
                None => { tracing::warn!("dcomp init: DirectComposition device creation failed"); return None; }
            };
            tracing::debug!("dcomp init: blur tier {:?}", dcomp_blur_tier(device3.is_some()));
            let target = match device.CreateTargetForHwnd(hwnd, true) {
                Ok(t) => t,
                Err(e) => { tracing::warn!("dcomp init: CreateTargetForHwnd failed: {e}"); return None; }
            };
            let visual = match device.CreateVisual() {
                Ok(v) => v,
                Err(e) => { tracing::warn!("dcomp init: CreateVisual failed: {e}"); return None; }
            };
            // Issue #129: optional Device2 virtual-surface tier. It shares the
            // root visual as host and the same deferred commit; the tier is
            // simply absent on runtimes without IDCompositionDevice2.
            let virtual_surfaces = device.cast::<IDCompositionDevice2>().ok().map(|device2| {
                tracing::debug!("dcomp init: virtual-surface tile tier available (Device2)");
                VirtualSurfaceBackend::new(device2, visual.clone())
            });

            let adapter = match dxgi_device.GetAdapter() {
                Ok(a) => a,
                Err(e) => { tracing::warn!("dcomp init: GetAdapter failed: {e}"); return None; }
            };
            let factory: IDXGIFactory2 = match adapter.GetParent() {
                Ok(f) => f,
                Err(e) => { tracing::warn!("dcomp init: GetParent(IDXGIFactory2) failed: {e}"); return None; }
            };
            let hdr_requested = hdr_switch(std::env::var(HDR_SWAPCHAIN_ENV).ok().as_deref());
            let mut swapchain_format = main_swapchain_format(hdr_requested);
            let mut desc = DXGI_SWAP_CHAIN_DESC1 {
                Width: width,
                Height: height,
                Format: swapchain_format,
                Stereo: false.into(),
                SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                BufferUsage: DXGI_USAGE_RENDER_TARGET_OUTPUT,
                BufferCount: 2,
                Scaling: DXGI_SCALING_STRETCH,
                SwapEffect: DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL,
                AlphaMode: DXGI_ALPHA_MODE_PREMULTIPLIED,
                Flags: 0,
            };
            let (swapchain, main_frame_latency) = match create_composition_swapchain(&factory, &d3d_unknown, &desc) {
                Ok(pair) => pair,
                Err(e) if swapchain_format != DXGI_FORMAT_B8G8R8A8_UNORM => {
                    // HDR is opt-in and best-effort: an adapter/output that rejects the
                    // float composition format keeps the default SDR swapchain.
                    tracing::warn!("dcomp init: HDR swapchain creation failed ({e}); falling back to B8G8R8A8_UNORM");
                    swapchain_format = DXGI_FORMAT_B8G8R8A8_UNORM;
                    desc.Format = swapchain_format;
                    match create_composition_swapchain(&factory, &d3d_unknown, &desc) {
                        Ok(pair) => pair,
                        Err(e) => { tracing::warn!("dcomp init: CreateSwapChainForComposition failed: {e}"); return None; }
                    }
                }
                Err(e) => { tracing::warn!("dcomp init: CreateSwapChainForComposition failed: {e}"); return None; }
            };
            let swapchain_unknown: windows::core::IUnknown = swapchain.cast().ok()?;
            // Three-layer explicit visual tree (issue #84): parent-visual content is
            // always composited BELOW its children, so the root stays an empty
            // container and the z-order lives entirely in child order —
            //   l0_ink (main swapchain) → l1_web (WebView2) → l0_top (glint/leaders).
            // Previously the swapchain sat on the root and L1 was a child, which
            // forced every rich component to permanently occlude L0 ink/leaders.
            let l0_ink_visual = match device.CreateVisual() {
                Ok(v) => Some(v),
                Err(e) => { tracing::warn!("dcomp init: L0 ink visual creation failed: {e}"); None }
            };
            if let Some(ink) = l0_ink_visual.as_ref() {
                if let Err(e) = ink.SetContent(&swapchain_unknown) { tracing::warn!("dcomp init: SetContent failed: {e}"); return None; }
                if let Err(e) = visual.AddVisual(ink, false, None) {
                    tracing::warn!("dcomp init: L0 ink tree insertion failed: {e}");
                }
            }
            if let Err(e) = target.SetRoot(&visual) { tracing::warn!("dcomp init: SetRoot failed: {e}"); return None; }

            // L1 container visual (issue #79): transparent child visual that hosts the
            // WebView2 composition controller's swapchain tree — above the L0 ink so
            // hosted components are never hidden by native ink, below the glint so
            // the attention halo and leaders stay visible over cards.
            let l1_visual = match device.CreateVisual() {
                Ok(v) => Some(v),
                Err(e) => { tracing::warn!("dcomp init: L1 container visual creation failed: {e}"); None }
            };
            if let (Some(l1), Some(ink)) = (l1_visual.as_ref(), l0_ink_visual.as_ref()) {
                if let Err(e) = visual.AddVisual(l1, true, ink) {
                    tracing::warn!("dcomp init: L1 visual tree insertion failed: {e}");
                }
            }

            // Breathing glint visual + sinusoidal opacity animation (issue #79 upgrade A):
            // the pulse runs entirely on the compositor GPU thread — no per-breath CPU
            // repaint, no dirty rect churn. Inserted above the ink content.
            let mut glint_visual = None;
            let mut glint_animation = None;
            let mut glint_frame_visual = None;
            let mut glint_glow_visual = None;
            let mut glint_blur = None;
            match device.CreateVisual() {
                Ok(gv) => {
                    match device.CreateAnimation() {
                        Ok(anim) => {
                            let configured = {
                                // A sinusoidal segment oscillates indefinitely on its own —
                                // no repeat segment needed (and a negative repeat duration
                                // is E_INVALIDARG). Frequency 0.3Hz, amplitude 0.28 around
                                // bias 0.72: the glint breathes between 44% and 100% alpha.
                                anim.Reset()
                                    .and_then(|()| anim.AddSinusoidal(0.0, 0.72, 0.28, 0.30, 0.0))
                                    .and_then(|()| anim.End(1.0e9, 0.72))
                            };
                            match configured {
                                Ok(()) => {
                                    // Animated opacity lives on the effect group assigned to
                                    // the visual, not on the visual itself (DComp object model).
                                    match device.CreateEffectGroup() {
                                        Ok(effect_group) => {
                                            let attached = effect_group
                                                .SetOpacity(&anim)
                                                .and_then(|()| gv.SetEffect(&effect_group));
                                            if let Err(e) = attached {
                                                tracing::warn!("dcomp init: glint opacity effect attach failed: {e}");
                                            }
                                        }
                                        Err(e) => tracing::warn!("dcomp init: CreateEffectGroup failed: {e}"),
                                    }
                                    glint_animation = Some(anim);
                                }
                                Err(e) => tracing::warn!("dcomp init: glint animation curve failed: {e}"),
                            }
                        }
                        Err(e) => tracing::warn!("dcomp init: CreateAnimation failed: {e}"),
                    }
                    // Explicit z-order reference (issue #81 regression): NULL-reference
                    // insertAbove semantics are ambiguous — use the L1 visual (or fall back
                    // to NULL) as the concrete reference so the glint is guaranteed above it.
                    let insertion = match l1_visual.as_ref() {
                        Some(l1) => visual.AddVisual(&gv, true, l1),
                        None => visual.AddVisual(&gv, true, None),
                    };
                    if let Err(e) = insertion {
                        tracing::warn!("dcomp init: glint visual insertion failed: {e}");
                    } else {
                        glint_visual = Some(gv.clone());
                        // Issue #129: split the breathing glint into a crisp frame
                        // child and a Device3 Gaussian-blurred halo child, so the
                        // softening runs at composite time (no D2D blur / glow_scratch
                        // round trip). Device2 runtimes keep the D2D glow fallback.
                        match device.CreateVisual() {
                            Ok(frame_child) => {
                                if let Err(e) = gv.AddVisual(&frame_child, false, None) {
                                    tracing::warn!("dcomp init: glint frame child insertion failed: {e}");
                                } else {
                                    glint_frame_visual = Some(frame_child);
                                }
                            }
                            Err(e) => tracing::warn!("dcomp init: glint frame child creation failed: {e}"),
                        }
                        if let Some(d3) = device3.as_ref() {
                            match d3.CreateGaussianBlurEffect() {
                                Ok(effect) => {
                                    let configured = effect
                                        .SetBorderMode(D2D1_BORDER_MODE_SOFT)
                                        .and_then(|()| effect.SetStandardDeviation2(0.0));
                                    match configured {
                                        Ok(()) => match device.CreateVisual() {
                                            Ok(glow_child) => {
                                                let attached = glow_child.SetEffect(&effect).and_then(|()| {
                                                    gv.AddVisual(&glow_child, false, glint_frame_visual.as_ref())
                                                });
                                                if let Err(e) = attached {
                                                    tracing::warn!("dcomp init: glint glow child setup failed: {e}");
                                                } else {
                                                    glint_glow_visual = Some(glow_child);
                                                    glint_blur = Some(effect);
                                                }
                                            }
                                            Err(e) => tracing::warn!("dcomp init: glint glow child creation failed: {e}"),
                                        },
                                        Err(e) => tracing::warn!("dcomp init: Gaussian blur effect configure failed: {e}"),
                                    }
                                }
                                Err(e) => tracing::warn!("dcomp init: CreateGaussianBlurEffect failed ({e}); keeping D2D glow fallback"),
                            }
                        }
                    }
                }
                Err(e) => tracing::warn!("dcomp init: glint visual creation failed: {e}"),
            }

            if let Err(e) = device.Commit() { tracing::warn!("dcomp init: Commit failed: {e}"); return None; }

            // The device context binds directly to swapchain back buffers; D2D draws
            // primitives antialiased on the GPU, presenting only what changed.
            let backbuffer: ID3D11Texture2D = swapchain.GetBuffer(0).ok()?;
            let surface: IDXGISurface = backbuffer.cast().ok()?;
            let context = match D2D1CreateDeviceContext(&surface, None) {
                Ok(c) => c,
                Err(e) => { tracing::warn!("dcomp init: D2D1CreateDeviceContext failed: {e}"); return None; }
            };
            let brush = context
                .CreateSolidColorBrush(&D2D1_COLOR_F { r: 1.0, g: 1.0, b: 1.0, a: 1.0 }, None)
                .ok()?;
            let dpi = {
                let raw = windows::Win32::UI::HiDpi::GetDpiForWindow(hwnd);
                if raw == 0 { 96.0 } else { raw as f32 }
            };
            let dwrite: windows::Win32::Graphics::DirectWrite::IDWriteFactory =
                DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED).ok()?;
            let text_formats =
                crate::text_format_cache::shared_overlay_text_formats(&dwrite);
            let _ = text_formats.format_for_locale(dpi_key(dpi), None);
            tracing::info!("DirectComposition/DXGI/Direct2D overlay pipeline initialized");

            Some(Self {
                device,
                target,
                visual,
                swapchain,
                swapchain_format,
                main_frame_latency,
                context,
                brush,
                text_formats,
                width,
                height,
                frame_bitmap: None,
                dpi,
                needs_full_present: true,
                prev_dirty: Vec::new(),
            blur_effect: None,
            glow_scratch: std::collections::HashMap::new(),
            hwnd,
            l0_ink_visual,
            l1_visual,
            dxgi_factory: factory,
            d3d_unknown,
            glint_visual,
            awakening_wave: None,
            glint_animation,
            glint_swapchain: None,
            glint_frame_latency: None,
            glint_frame_visual,
            glint_glow_visual,
            glint_blur,
            glint_glow_swapchain: None,
            glint_glow_frame_latency: None,
            patch_visuals: std::collections::HashMap::new(),
            patch_frame_bitmap: None,
            main_surface_cleared: false,
            glint_surface_key: None,
            glint_frame_key: None,
            glint_seen_this_frame: false,
            commit_pending: false,
            virtual_surfaces,
            virtual_tile_route: VirtualTileRoutePlanner::default(),
            virtual_tile_active: VirtualTileActiveExecutor::default(),
            virtual_tile_active_engaged: false,
            })
        }
    }

    /// Mark the compositor tree dirty; the single device.Commit() happens at frame end.
    fn mark_commit_pending(&mut self) {
        self.commit_pending = true;
    }

    /// #374 P-3 production wiring: lazily allocate 4-6 concentric ring-band DComp
    /// Visuals and trigger staggered `IDCompositionAnimation` opacity curves.
    pub fn trigger_awakening_wave(
        &mut self,
        max_radius_px: f32,
        stagger_s: f32,
        ring_duration_s: f32,
    ) -> Result<u64, String> {
        let center_x = self.width as f32 * 0.5;
        let center_y = self.height as f32 * 0.5;
        if self.awakening_wave.is_none() {
            let wave = DcompAwakeningWave::new(&self.device, AWAKENING_DEFAULT_RINGS)?;
            unsafe {
                self.visual
                    .AddVisual(&wave.root_visual, true, self.l1_visual.as_ref())
                    .map_err(|e| format!("AddVisual(awakening_wave) failed: {e}"))?;
            }
            self.awakening_wave = Some(wave);
        }
        let wave = self
            .awakening_wave
            .as_mut()
            .expect("awakening wave initialized");
        match wave.trigger_at(
            &self.device,
            center_x,
            center_y,
            max_radius_px,
            stagger_s,
            ring_duration_s,
        ) {
            Ok(gen) => {
                self.mark_commit_pending();
                Ok(gen)
            }
            Err(err) => {
                // Trigger_at updates the controller/root opacity to fail closed, but
                // its error return alone leaves the previous committed wave visible.
                // Commit the opacity-0 write (and make the caller redraw the region).
                let _ = wave.dissolve_on_input_nack();
                self.mark_commit_pending();
                Err(err)
            }
        }
    }

    /// #374 P-3 production wiring: snap awakening root Visual opacity to 0.0 for
    /// 1-frame dissolve on physical `input.nack` preemption.
    pub fn dissolve_awakening_on_input_nack(&mut self) -> Result<bool, String> {
        let Some(wave) = self.awakening_wave.as_mut() else {
            return Ok(false);
        };
        let dissolved = wave.dissolve_on_input_nack()?;
        if dissolved {
            self.mark_commit_pending();
        }
        Ok(dissolved)
    }

    /// #374 P-3: structural snapshot of the shared-texture awakening wave for
    /// the controlled IPC RPC (texture bytes/budget and scale/offset placements).
    pub fn awakening_snapshot(&self) -> Option<AwakeningWaveSnapshot> {
        self.awakening_wave.as_ref().map(DcompAwakeningWave::snapshot)
    }

    /// Flush the one deferred DirectComposition commit for this frame. Returns false
    /// when the commit failed (device lost).
    fn flush_commit(&mut self) -> bool {
        let virtual_pending = self
            .virtual_surfaces
            .as_ref()
            .is_some_and(|backend| backend.has_pending_commit());
        if !self.commit_pending && !virtual_pending {
            return true;
        }
        self.commit_pending = false;
        if let Some(backend) = self.virtual_surfaces.as_mut() {
            backend.clear_pending_commit();
        }
        match unsafe { self.device.Commit() } {
            Ok(()) => true,
            Err(e) => {
                tracing::warn!("dcomp: frame Commit failed: {e}");
                false
            }
        }
    }

    pub fn width(&self) -> u32 {
        self.width
    }

    /// Whether this pipeline exposes the IDCompositionDevice2 virtual-surface
    /// tier (issue #129). The existing swapchain path always remains available.
    pub fn virtual_surface_supported(&self) -> bool {
        self.virtual_surfaces.is_some()
    }

    /// The optional virtual-surface tile backend for static/low-frequency
    /// patches (issue #129). Mutations are committed by the next frame-end
    /// deferred `flush_commit()`, together with every other visual mutation.
    /// High-frequency dynamic patches keep using the flip-model swapchains.
    pub fn virtual_surface_backend_mut(&mut self) -> Option<&mut VirtualSurfaceBackend> {
        self.virtual_surfaces.as_mut()
    }

    /// Round51 production-route preparation for overlay.rs glue after PR #196.
    /// Reads the existing opt-in switch on demand (default Off: exact no-op).
    /// It plans ensure/update/restore/hide/retire work without mutating the
    /// compositor. Shadow only records this plan and is never applied; Active
    /// may pass it to apply_virtual_tile_route_frame (Round56 fail-open seam).
    pub fn prepare_virtual_tile_route_frame(
        &mut self,
        patches: &[OverlayPatch],
        content_keys: &std::collections::HashMap<String, u64>,
    ) -> VirtualTileRoutePlan {
        let mode = virtual_tile_shadow_mode();
        if mode.is_active() && self.virtual_surfaces.is_none() {
            // No Device2 virtual-surface tier: Active cannot acquire a tile.
            // Do not let the planner admit routes that no backend can serve.
            return VirtualTileRoutePlan { mode, ..Default::default() };
        }
        if mode.is_active() {
            if !self.virtual_tile_active_engaged {
                // The gate was engaged after a Shadow/Off period. Shadow
                // admitted state is observational only and has no backend
                // handles, so start Active from a clean route baseline.
                self.virtual_tile_route = VirtualTileRoutePlanner::default();
                self.virtual_tile_active = VirtualTileActiveExecutor::default();
                self.virtual_tile_active_engaged = true;
            }
        } else if self.virtual_tile_active_engaged {
            self.disengage_virtual_tile_active_gate();
        }
        self.virtual_tile_route.prepare_frame(mode, patches, content_keys)
    }

    /// True after the Active gate engaged; used by the overlay frame to detect
    /// an env switch back to Off/Shadow even though no route plan is prepared.
    pub fn virtual_tile_active_engaged(&self) -> bool {
        self.virtual_tile_active_engaged
    }

    /// Release every virtual visual and route record when leaving Active for
    /// Off/Shadow. The next frame's swapchain draw starts without a stale tile.
    pub fn disengage_virtual_tile_active_gate(&mut self) {
        if !self.virtual_tile_active_engaged {
            return;
        }
        if let Some(backend) = self.virtual_surfaces.as_mut() {
            let empty = std::collections::HashSet::<String>::new();
            let _ = backend.retain_tiles(&empty);
        }
        self.virtual_tile_route = VirtualTileRoutePlanner::default();
        self.virtual_tile_active = VirtualTileActiveExecutor::default();
        self.virtual_tile_active_engaged = false;
    }

    /// Round56 Active-gate execution seam. Only an Active plan may reach the
    /// sink; Off/Shadow are a strict no-op. Returns per-frame routed/fallback/
    /// blocked ids so overlay.rs can skip exactly the virtual-routed patches
    /// on the flip-swapchain draw loop (never both paths for one patch).
    pub fn apply_virtual_tile_route_frame<F>(
        &mut self,
        plan: &VirtualTileRoutePlan,
        patches: &[OverlayPatch],
        origin_x: i32,
        origin_y: i32,
        draw_patch: F,
    ) -> VirtualTileActiveFrame
    where
        F: FnMut(&str, &OverlayPatch, &ID2D1DeviceContext) -> bool,
    {
        if !plan.mode.is_active() {
            return VirtualTileActiveFrame::default();
        }
        let DcompPipeline {
            virtual_surfaces,
            virtual_tile_route,
            virtual_tile_active,
            ..
        } = self;
        let Some(backend) = virtual_surfaces.as_mut() else {
            return VirtualTileActiveFrame::default();
        };
        let mut sink = DcompVirtualTileSink {
            backend,
            origin_x,
            origin_y,
            draw_patch,
        };
        virtual_tile_active.execute_active_frame(virtual_tile_route, plan, patches, &mut sink)
    }

    /// Read-only inspector for the glue/e2e diagnostics; no COM.
    pub fn virtual_tile_route_planner(&self) -> &VirtualTileRoutePlanner {
        &self.virtual_tile_route
    }

    /// Round56 Active-gate counters/fail-open evidence; inert Off/Shadow default.
    pub fn virtual_tile_active_executor(&self) -> &VirtualTileActiveExecutor {
        &self.virtual_tile_active
    }

    /// Clone the shared text cache and DPI used by the per-patch DComp path so
    /// an Active virtual-tile draw can use the same text layout semantics.
    pub(crate) fn virtual_tile_text_context(&self) -> (std::rc::Rc<TextFormatCache>, f32) {
        (self.text_formats.clone(), self.dpi)
    }

    /// Raw COM pointer of the L1 container visual, for the one deliberate cross-crate
    /// boundary into the WebView2 layer (COM vtables are ABI-stable across crate versions).
    /// Returns null when the container visual could not be created.
    pub fn l1_visual_raw(&self) -> *mut core::ffi::c_void {
        match self.l1_visual.as_ref() {
            Some(v) => windows::core::Interface::as_raw(v) as *mut core::ffi::c_void,
            None => core::ptr::null_mut(),
        }
    }

    /// Reset the per-frame glint sighting flag. Call before compositing a frame's patches.
    pub fn glint_frame_begin(&mut self) {
        self.glint_seen_this_frame = false;
    }

    /// Bind a small glint swapchain backbuffer as a D2D target (mirrors the main
    /// frame's TARGET|CANNOT_DRAW flags — flip-model backbuffers need CANNOT_DRAW).
    unsafe fn glint_surface_bitmap(&self, swapchain: &IDXGISwapChain1) -> Option<ID2D1Bitmap1> {
        let backbuffer: ID3D11Texture2D = swapchain.GetBuffer(0).ok()?;
        let surface: IDXGISurface = backbuffer.cast().ok()?;
        let props = D2D1_BITMAP_PROPERTIES1 {
            pixelFormat: D2D1_PIXEL_FORMAT {
                format: DXGI_FORMAT_B8G8R8A8_UNORM,
                alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
            },
            dpiX: 96.0,
            dpiY: 96.0,
            bitmapOptions: windows::Win32::Graphics::Direct2D::D2D1_BITMAP_OPTIONS_TARGET
                | windows::Win32::Graphics::Direct2D::D2D1_BITMAP_OPTIONS_CANNOT_DRAW,
            colorContext: core::mem::ManuallyDrop::new(None),
        };
        self.context.CreateBitmapFromDxgiSurface(&surface, Some(&props)).ok()
    }

    /// Render + present the crisp glint frame layer into its own swapchain.
    unsafe fn render_glint_frame(
        &mut self,
        swapchain: &IDXGISwapChain1,
        rect: D2D_RECT_F,
        w: f32,
        h: f32,
        rgb: [u8; 3],
        alpha: f32,
    ) -> bool {
        let Some(surface_bitmap) = self.glint_surface_bitmap(swapchain) else {
            tracing::warn!("glint visual: CreateBitmapFromDxgiSurface failed");
            return false;
        };
        self.context.SetTarget(&surface_bitmap);
        self.context.BeginDraw();
        self.context.Clear(Some(&D2D1_COLOR_F { r: 0.0, g: 0.0, b: 0.0, a: 0.0 }));
        self.frame(rect, rgb, alpha, 1.0);
        if w > 8.0 && h > 8.0 {
            let inner = D2D_RECT_F {
                left: rect.left + 3.0,
                top: rect.top + 3.0,
                right: rect.right - 3.0,
                bottom: rect.bottom - 3.0,
            };
            self.frame(inner, rgb, alpha, 1.0);
        }
        if let Err(e) = self.context.EndDraw(None, None) {
            tracing::warn!("glint visual: EndDraw failed: {e:?}");
            self.context.SetTarget(None);
            return false;
        }
        self.context.SetTarget(None);
        if let Some(waitable) = &self.glint_frame_latency {
            let _ = waitable.wait_bounded();
        }
        if swapchain.Present(0, DXGI_PRESENT::default()).is_err() {
            tracing::warn!("glint visual: present failed");
            return false;
        }
        true
    }

    /// Route the frame's attention glint into the dedicated breathing visual (issue #79
    /// upgrade A). Must run OUTSIDE the frame's BeginDraw/EndDraw batch — it retargets
    /// the device context when the glow surface needs re-rendering. Coordinates are
    /// frame-origin-relative, same as the main compositing pass. Only the first glint
    /// per frame wins; extras fall back to in-frame rendering by the caller.
    pub fn set_breathing_glint(&mut self, x: f32, y: f32, w: f32, h: f32, radius: f32, rgb: [u8; 3], alpha: f32, deviation: f32) -> bool {
        if self.glint_seen_this_frame {
            return false;
        }
        let Some(glint_visual) = self.glint_visual.clone() else {
            tracing::warn!("glint visual: breathing visual unavailable, static fallback");
            return false;
        };
        self.glint_seen_this_frame = true;
        tracing::debug!("glint visual: routing ({x},{y} {w}x{h})");

        let spread = (deviation * 3.0).ceil() as i32;
        let surf_w = ((w.ceil() as i32 + spread * 2).max(1)) as u32;
        let surf_h = ((h.ceil() as i32 + spread * 2).max(1)) as u32;
        if surf_w == 0 || surf_h == 0 || surf_w > 4096 || surf_h > 4096 {
            return false;
        }
        let alpha_q = (alpha.clamp(0.0, 1.0) * 15.0).round() as u8;
        let radius_q = (radius * 2.0) as u16;
        let deviation_q = (deviation * 4.0) as u8;
        let frame_key = (x as i32, y as i32, surf_w, surf_h, rgb, alpha_q, radius_q, deviation_q);
        if self.glint_frame_key == Some(frame_key) {
            return true; // Nothing moved or changed: the GPU keeps breathing untouched.
        }

        let surface_key = (surf_w, surf_h, rgb, alpha_q, radius_q, deviation_q);
        unsafe {
            // Pure translation fast path (issue #84): identical surface identity →
            // just move the visual and commit — zero offscreen renders, zero
            // presents, 120Hz gaze tracking for free. It is valid ONLY while
            // glint_frame_key says the swapchain content is still mounted:
            // glint_frame_end() clears glint_frame_key and SetContent(None) when
            // the glint hides, while deliberately keeping glint_surface_key/swchain
            // for reuse. Without this guard the next same-size calibration point
            // would move a content-less visual and stay invisible forever.
            if glint_translation_fast_path_allowed(
                self.glint_frame_key.is_some(),
                self.glint_surface_key == Some(surface_key),
                self.glint_swapchain.is_some(),
            ) {
                if let Err(e) = glint_visual.SetOffsetX2(x - spread as f32) {
                    tracing::warn!("glint visual: SetOffsetX2 failed: {e}");
                }
                if let Err(e) = glint_visual.SetOffsetY2(y - spread as f32) {
                    tracing::warn!("glint visual: SetOffsetY2 failed: {e}");
                }
                // Deferred: the single frame Commit() flushes this position change.
                self.mark_commit_pending();
                self.glint_frame_key = Some(frame_key);
                return true;
            }
            // (Re)create the small swapchain when the surface identity changed.
            if self.glint_surface_key != Some(surface_key) {
                let desc = DXGI_SWAP_CHAIN_DESC1 {
                    Width: surf_w,
                    Height: surf_h,
                    Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    Stereo: false.into(),
                    SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                    BufferUsage: DXGI_USAGE_RENDER_TARGET_OUTPUT,
                    BufferCount: 2,
                    Scaling: DXGI_SCALING_STRETCH,
                    SwapEffect: DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL,
                    AlphaMode: DXGI_ALPHA_MODE_PREMULTIPLIED,
                    Flags: 0,
                };
                let (swapchain, frame_latency) =
                    match create_composition_swapchain(&self.dxgi_factory, &self.d3d_unknown, &desc) {
                        Ok(pair) => pair,
                        Err(e) => {
                            tracing::warn!("glint visual: swapchain creation failed: {e}");
                            return false;
                        }
                    };
                self.glint_swapchain = Some(swapchain);
                self.glint_frame_latency = frame_latency;
                if self.glint_blur.is_some() {
                    match create_composition_swapchain(&self.dxgi_factory, &self.d3d_unknown, &desc) {
                        Ok((glow_swapchain, glow_latency)) => {
                            self.glint_glow_swapchain = Some(glow_swapchain);
                            self.glint_glow_frame_latency = glow_latency;
                        }
                        Err(e) => {
                            tracing::warn!("glint visual: glow swapchain creation failed: {e}");
                            self.glint_glow_swapchain = None;
                            self.glint_glow_frame_latency = None;
                        }
                    }
                }
                self.glint_surface_key = Some(surface_key);
            }
            let Some(swapchain) = self.glint_swapchain.clone() else { return false };

            let frame_visual = self
                .glint_frame_visual
                .clone()
                .unwrap_or_else(|| glint_visual.clone());
            // Inside the small surface the shape sits at (spread, spread) so the Gaussian
            // spill lands exactly within the surface bounds — glow() positions its output
            // at rect - spread, i.e. the surface origin.
            let rect = D2D_RECT_F {
                left: spread as f32,
                top: spread as f32,
                right: spread as f32 + w,
                bottom: spread as f32 + h,
            };
            let use_dcomp_blur = self.glint_blur.is_some() && self.glint_glow_swapchain.is_some();
            if use_dcomp_blur {
                // Halo layer (issue #129): draw the ring only into the glow swapchain;
                // the Device3 Gaussian blur effect on its visual softens it at composite
                // time (no D2D blur pass, no glow_scratch bitmap / SetTarget bounce).
                let Some(glow_swapchain) = self.glint_glow_swapchain.clone() else { return false };
                let Some(glow_bitmap) = self.glint_surface_bitmap(&glow_swapchain) else {
                    tracing::warn!("glint visual: glow bitmap creation failed");
                    return false;
                };
                self.context.SetTarget(&glow_bitmap);
                self.context.BeginDraw();
                self.context.Clear(Some(&D2D1_COLOR_F { r: 0.0, g: 0.0, b: 0.0, a: 0.0 }));
                self.set_brush(rgb, alpha * 0.35);
                self.context.DrawRoundedRectangle(
                    &D2D1_ROUNDED_RECT { rect, radiusX: radius, radiusY: radius },
                    &self.brush,
                    3.0,
                    None,
                );
                if let Err(e) = self.context.EndDraw(None, None) {
                    tracing::warn!("glint visual: glow EndDraw failed: {e:?}");
                    self.context.SetTarget(None);
                    return false;
                }
                self.context.SetTarget(None);
                if let Some(waitable) = &self.glint_glow_frame_latency {
                    let _ = waitable.wait_bounded();
                }
                if glow_swapchain.Present(0, DXGI_PRESENT::default()).is_err() {
                    tracing::warn!("glint visual: glow present failed");
                    return false;
                }
                let Some(sigma) = gaussian_sigma(deviation) else {
                    tracing::warn!("glint visual: invalid blur sigma {deviation}");
                    return false;
                };
                if let Some(effect) = &self.glint_blur {
                    if let Err(e) = effect.SetStandardDeviation2(sigma) {
                        tracing::warn!("glint visual: SetStandardDeviation2 failed: {e}");
                        return false;
                    }
                }
                if !self.render_glint_frame(&swapchain, rect, w, h, rgb, alpha) {
                    return false;
                }
            } else {
                // Device2 fallback: render the D2D Gaussian-blurred glow + crisp frame
                // into the small surface in one standalone batch.
                if !self.prepare_glow(rect, radius, rgb, alpha * 0.35, deviation) {
                    tracing::warn!("glint visual: prepare_glow failed");
                    return false;
                }
                let Some(surface_bitmap) = self.glint_surface_bitmap(&swapchain) else {
                    tracing::warn!("glint visual: CreateBitmapFromDxgiSurface failed");
                    return false;
                };
                self.context.SetTarget(&surface_bitmap);
                self.context.BeginDraw();
                self.context.Clear(Some(&D2D1_COLOR_F { r: 0.0, g: 0.0, b: 0.0, a: 0.0 }));
                self.glow(rect, radius, rgb, alpha * 0.35, deviation);
                self.frame(rect, rgb, alpha, 1.0);
                if w > 8.0 && h > 8.0 {
                    let inner = D2D_RECT_F {
                        left: rect.left + 3.0,
                        top: rect.top + 3.0,
                        right: rect.right - 3.0,
                        bottom: rect.bottom - 3.0,
                    };
                    self.frame(inner, rgb, alpha, 1.0);
                }
                if let Err(e) = self.context.EndDraw(None, None) {
                    tracing::warn!("glint visual: EndDraw failed: {e:?}");
                    self.context.SetTarget(None);
                    return false;
                }
                self.context.SetTarget(None);
                if let Some(waitable) = &self.glint_frame_latency {
                    let _ = waitable.wait_bounded();
                }
                let present_hr = swapchain.Present(0, DXGI_PRESENT::default());
                if present_hr.is_err() {
                    tracing::warn!("glint visual: present failed: {present_hr}");
                    return false;
                }
            }

            // Mount the surface and position the visual — compositor-side from here on.
            let content: Option<windows::core::IUnknown> = swapchain.cast().ok();
            if let Some(content) = content {
                if let Err(e) = frame_visual.SetContent(&content) {
                    tracing::warn!("glint visual: SetContent failed: {e}");
                    return false;
                }
            }
            if let Some(glow_visual) = self.glint_glow_visual.as_ref() {
                if use_dcomp_blur {
                    if let Some(glow_swapchain) = self.glint_glow_swapchain.as_ref() {
                        if let Ok(glow_content) = glow_swapchain.cast::<windows::core::IUnknown>() {
                            if let Err(e) = glow_visual.SetContent(&glow_content) {
                                tracing::warn!("glint visual: glow SetContent failed: {e}");
                                return false;
                            }
                        }
                    }
                } else {
                    let _ = glow_visual.SetContent(None::<&windows::core::IUnknown>);
                }
            }
            if let Err(e) = glint_visual.SetOffsetX2(x - spread as f32) {
                tracing::warn!("glint visual: SetOffsetX2 failed: {e}");
            }
            if let Err(e) = glint_visual.SetOffsetY2(y - spread as f32) {
                tracing::warn!("glint visual: SetOffsetY2 failed: {e}");
            }
            // Deferred: the single frame Commit() mounts the glint surface.
            self.mark_commit_pending();
            tracing::info!("glint visual: breathing surface mounted at ({},{})", x - spread as f32, y - spread as f32);
            self.glint_frame_key = Some(frame_key);
        }
        true
    }

    /// Hide the breathing visual when no glint appeared in the frame. Call after the
    /// frame's patches are composited.
    pub fn glint_frame_end(&mut self) {
        if !self.glint_seen_this_frame && self.glint_frame_key.is_some() {
            unsafe {
                if let Some(frame_visual) = self.glint_frame_visual.as_ref() {
                    let _ = frame_visual.SetContent(None::<&windows::core::IUnknown>);
                }
                if let Some(glow_visual) = self.glint_glow_visual.as_ref() {
                    let _ = glow_visual.SetContent(None::<&windows::core::IUnknown>);
                }
                // Also clear any content that may have been mounted on the container.
                if let Some(glint_visual) = self.glint_visual.as_ref() {
                    let _ = glint_visual.SetContent(None::<&windows::core::IUnknown>);
                }
                self.commit_pending = true;
            }
            self.glint_frame_key = None;
        }
        // Single atomic DirectComposition commit for the whole frame (issue #102/#105):
        // patch offsets/swapchains, glint mount and prunes all flush together.
        if !self.flush_commit() {
            tracing::warn!("dcomp: deferred frame commit failed");
        }
    }
    // ---------- Per-anchor visual tree (issue #68 upgrade 1) ----------

    /// Surface margin: glint bloom and soft edges spill past the patch frame —
    /// the per-patch surface must cover the full optical footprint or the spill
    /// scissor-clips into a hard edge (same +45 the window region uses).
    pub const PATCH_SURFACE_PAD: i32 = 45;

    /// Surface-space x/y of a patch's visual given its overlay-space frame rect.
    pub fn patch_surface_origin(x: i32, y: i32) -> (i32, i32) {
        (x - Self::PATCH_SURFACE_PAD, y - Self::PATCH_SURFACE_PAD)
    }

    /// Current mounted content key, or None if the patch has no visual yet.
    pub fn patch_content_key(&self, id: &str) -> Option<u64> {
        self.patch_visuals.get(id).map(|v| v.content_key)
    }

    /// Pure compositor-side move: SetOffset only — zero redraw, the DWM slides
    /// the surface at display refresh (issue #68 upgrade 1 core promise).
    /// Coordinates are overlay surface space (physical px minus virtual origin).
    pub fn patch_set_offset(&mut self, id: &str, surf_x: f32, surf_y: f32) -> bool {
        let Some(pv) = self.patch_visuals.get(id) else { return false };
        unsafe {
            if pv.visual.SetOffsetX2(surf_x).is_err()
                || pv.visual.SetOffsetY2(surf_y).is_err()
            {
                return false;
            }
        }
        // Flushed by the single end-of-frame Commit() (issue #102/#105).
        self.commit_pending = true;
        true
    }

    /// Bind the patch's own backbuffer and open a draw batch. The caller then
    /// draws in normal overlay-space coordinates — a translate transform routes
    /// them into this patch-local surface. Returns false on device loss.
    pub fn begin_patch_frame(
        &mut self,
        id: &str,
        surf_x: i32,
        surf_y: i32,
        surf_w: u32,
        surf_h: u32,
    ) -> bool {
        if surf_w == 0 || surf_h == 0 {
            return false;
        }
        // Ensure the visual node exists (insert above the L0 ink holder so patch
        // surfaces composite in the ink layer of the three-layer tree).
        if !self.patch_visuals.contains_key(id) {
            let visual = match unsafe { self.device.CreateVisual() } {
                Ok(v) => v,
                Err(_) => return false,
            };
            let reference: Option<&IDCompositionVisual> = self.l0_ink_visual.as_ref();
            let inserted = unsafe {
                match reference {
                    Some(ink) => self.visual.AddVisual(&visual, true, ink),
                    None => self.visual.AddVisual(&visual, false, None),
                }
            };
            if inserted.is_err() {
                return false;
            }
            // Placeholder swapchain — replaced below at the correct size.
            let desc = DXGI_SWAP_CHAIN_DESC1 {
                Width: surf_w,
                Height: surf_h,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                Stereo: false.into(),
                SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                BufferUsage: DXGI_USAGE_RENDER_TARGET_OUTPUT,
                BufferCount: 2,
                Scaling: DXGI_SCALING_STRETCH,
                SwapEffect: DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL,
                AlphaMode: DXGI_ALPHA_MODE_PREMULTIPLIED,
                Flags: 0,
            };
            let (swapchain, frame_latency) = match unsafe {
                create_composition_swapchain(&self.dxgi_factory, &self.d3d_unknown, &desc)
            } {
                Ok(pair) => pair,
                Err(_) => return false,
            };
            self.patch_visuals.insert(
                id.to_string(),
                PatchVisual {
                    visual,
                    swapchain,
                    frame_latency,
                    surf_w,
                    surf_h,
                    content_key: 0,
                },
            );
        }
        let Some(pv) = self.patch_visuals.get_mut(id) else {
            return false;
        };
        // Resize: recreate the small swapchain when the surface dimensions changed.
        if pv.surf_w != surf_w || pv.surf_h != surf_h {
            let desc = DXGI_SWAP_CHAIN_DESC1 {
                Width: surf_w,
                Height: surf_h,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                Stereo: false.into(),
                SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                BufferUsage: DXGI_USAGE_RENDER_TARGET_OUTPUT,
                BufferCount: 2,
                Scaling: DXGI_SCALING_STRETCH,
                SwapEffect: DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL,
                AlphaMode: DXGI_ALPHA_MODE_PREMULTIPLIED,
                Flags: 0,
            };
            match unsafe {
                create_composition_swapchain(&self.dxgi_factory, &self.d3d_unknown, &desc)
            } {
                Ok((sc, frame_latency)) => {
                    pv.swapchain = sc;
                    pv.frame_latency = frame_latency;
                    pv.surf_w = surf_w;
                    pv.surf_h = surf_h;
                }
                Err(_) => return false,
            }
        }
        unsafe {
            let Ok(backbuffer) = pv.swapchain.GetBuffer::<ID3D11Texture2D>(0) else {
                return false;
            };
            let Ok(surface) = backbuffer.cast::<IDXGISurface>() else {
                return false;
            };
            let props = D2D1_BITMAP_PROPERTIES1 {
                pixelFormat: D2D1_PIXEL_FORMAT {
                    format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
                },
                dpiX: 96.0,
                dpiY: 96.0,
                bitmapOptions: windows::Win32::Graphics::Direct2D::D2D1_BITMAP_OPTIONS_TARGET
                    | windows::Win32::Graphics::Direct2D::D2D1_BITMAP_OPTIONS_CANNOT_DRAW,
                colorContext: std::mem::ManuallyDrop::new(None),
            };
            let Ok(bitmap) = self
                .context
                .CreateBitmapFromDxgiSurface(&surface, Some(&props))
            else {
                return false;
            };
            self.context.SetTarget(&bitmap);
            self.patch_frame_bitmap = Some(bitmap);
            // Route overlay-space drawing into this patch-local surface.
            let t = windows_numerics::Matrix3x2::translation(-(surf_x as f32), -(surf_y as f32));
            self.context.SetTransform(&t);
            self.context.BeginDraw();
            self.context.Clear(Some(&D2D1_COLOR_F {
                r: 0.0,
                g: 0.0,
                b: 0.0,
                a: 0.0,
            }));
        }
        true
    }

    /// Close the patch draw batch, present the small surface, and position the
    /// visual. `content_key` records what was drawn for move-vs-redraw decisions.
    pub fn end_patch_frame(
        &mut self,
        id: &str,
        surf_x: i32,
        surf_y: i32,
        content_key: u64,
    ) -> bool {
        unsafe {
            if self.context.EndDraw(None, None).is_err() {
                self.context.SetTarget(None);
                self.patch_frame_bitmap = None;
                return false;
            }
            self.context.SetTarget(None);
            self.patch_frame_bitmap = None;
            let identity = windows_numerics::Matrix3x2::identity();
            self.context.SetTransform(&identity);
            let Some(pv) = self.patch_visuals.get_mut(id) else {
                return false;
            };
            if let Some(waitable) = &pv.frame_latency {
                let _ = waitable.wait_bounded();
            }
            if pv.swapchain.Present(0, DXGI_PRESENT::default()).is_err() {
                return false;
            }
            let content: Option<windows::core::IUnknown> = pv.swapchain.cast().ok();
            if let Some(content) = content {
                if pv.visual.SetContent(&content).is_err() {
                    return false;
                }
            }
            if pv.visual.SetOffsetX2(surf_x as f32).is_err()
                || pv.visual.SetOffsetY2(surf_y as f32).is_err()
            {
                return false;
            }
            pv.content_key = content_key;
            // Flushed by the single end-of-frame Commit() (issue #102/#105).
            self.commit_pending = true;
        }
        true
    }

    /// Drop visuals whose ids are absent this frame (patch expired/removed).
    pub fn prune_patch_visuals(&mut self, keep: &std::collections::HashSet<String>) {
        let stale: Vec<String> = self
            .patch_visuals
            .keys()
            .filter(|id| !keep.contains(*id))
            .cloned()
            .collect();
        if stale.is_empty() {
            return;
        }
        unsafe {
            for id in &stale {
                if let Some(pv) = self.patch_visuals.remove(id) {
                    let _ = self.visual.RemoveVisual(&pv.visual);
                }
            }
            self.commit_pending = true;
        }
    }

    /// Hide a patch without dropping its surface (scroll-out / occluded): the
    /// visual stays mounted so re-show is a SetContent-only compositor op.
    pub fn main_surface_cleared(&self) -> bool {
        self.main_surface_cleared
    }

    pub fn set_main_surface_cleared(&mut self) {
        self.main_surface_cleared = true;
    }

    pub fn patch_set_visible(&mut self, id: &str, visible: bool) {
        let Some(pv) = self.patch_visuals.get(id) else { return };
        unsafe {
            if visible {
                let content: Option<windows::core::IUnknown> = pv.swapchain.cast().ok();
                if let Some(content) = content {
                    let _ = pv.visual.SetContent(&content);
                }
            } else {
                let _ = pv.visual.SetContent(None::<&windows::core::IUnknown>);
            }
            self.commit_pending = true;
        }
    }

    pub fn height(&self) -> u32 {
        self.height
    }

    /// Resize the swapchain after a display-geometry change. D2D targets are dropped
    /// implicitly because a fresh bitmap is created per present.
    pub fn resize(&mut self, width: u32, height: u32) -> bool {
        if width == 0 || height == 0 {
            return false;
        }
        unsafe {
            self.context.SetTarget(None);
            self.frame_bitmap = None;
            let _ = self.context.Flush(None, None);
            // Issue #84: display-geometry changes can also mean a DPI change —
            // refresh dpi and warm the shared per-DPI format cache or post-switch
            // text is scaled wrong (blurry/offset), and drop glint assets so a stale-
            // device surface is never presented into the resized pipeline.
            let raw = windows::Win32::UI::HiDpi::GetDpiForWindow(self.hwnd);
            self.dpi = if raw == 0 { 96.0 } else { raw as f32 };
            // Warm the shared per-DPI cache entry for the new monitor; switching
            // back to a previously seen DPI is then a pure cache hit (issue #129 P1).
            let _ = self.text_formats.format_for_locale(dpi_key(self.dpi), None);
            // Display-geometry/layout changes invalidate every per-anchor surface:
            // drop the cached patch visuals (and detach them from the tree) so
            // patch_id content keys are treated as misses and the next frame
            // redraws with the new size/DPI instead of reusing stale swapchains
            // (issue #102/#105).
            let stale_patches: Vec<PatchVisual> = self.patch_visuals.drain().map(|(_, pv)| pv).collect();
            for pv in &stale_patches {
                let _ = self.visual.RemoveVisual(&pv.visual);
            }
            if !stale_patches.is_empty() {
                self.commit_pending = true;
            }
            self.patch_frame_bitmap = None;
            self.glint_swapchain = None;
            self.glint_frame_latency = None;
            self.glint_glow_swapchain = None;
            self.glint_glow_frame_latency = None;
            self.glint_surface_key = None;
            self.glint_frame_key = None;
            // DXGI requires the creation flags to be passed unchanged: the
            // waitable-object flag cannot be added/removed by ResizeBuffers.
            let swapchain_flags = resize_swapchain_flag(self.main_frame_latency.is_some());
            if self
                .swapchain
                .ResizeBuffers(2, width, height, self.swapchain_format, swapchain_flags)
                .is_err()
            {
                return false;
            }
            self.width = width;
            self.height = height;
            self.needs_full_present = true;
            self.prev_dirty.clear();
            // Sized-device resources: scratch bitmaps are resolution-independent content
            // but their effect inputs hold COM references across frames — drop both so a
            // resized pipeline never draws stale-sized glow or keeps dead surfaces alive.
            if let Some(effect) = &self.blur_effect {
                effect.SetInput(0, None, true);
            }
            self.glow_scratch.clear();
            true
        }
    }

    /// Begin a frame: bind the device context to the swapchain back buffer and clear
    /// transparent. The caller then composites patches with the primitive methods and
    /// finishes with `end_frame`. Split begin/end (instead of a closure) keeps borrows
    /// simple: callers draw through `&self` primitives between the two `&mut` calls.
    pub fn begin_frame(&mut self) -> bool {
        unsafe {
            let Ok(backbuffer) = self.swapchain.GetBuffer::<ID3D11Texture2D>(0) else {
                return false;
            };
            let Ok(surface) = backbuffer.cast::<IDXGISurface>() else {
                return false;
            };
            let props = D2D1_BITMAP_PROPERTIES1 {
                pixelFormat: D2D1_PIXEL_FORMAT {
                    format: self.swapchain_format,
                    alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
                },
                // 96 DPI here is deliberate (issue #69): one D2D unit must equal one
                // physical pixel because overlay.rs feeds physical pixel coordinates and
                // dirty rects end-to-end. Font size and stroke widths scale manually via
                // self.dpi / 96 instead of D2D's DIP virtualization.
                dpiX: 96.0,
                dpiY: 96.0,
                bitmapOptions: windows::Win32::Graphics::Direct2D::D2D1_BITMAP_OPTIONS_TARGET
                    | windows::Win32::Graphics::Direct2D::D2D1_BITMAP_OPTIONS_CANNOT_DRAW,
                colorContext: std::mem::ManuallyDrop::new(None),
            };
            let bitmap: ID2D1Bitmap1 = match self
                .context
                .CreateBitmapFromDxgiSurface(&surface, Some(&props))
            {
                Ok(bitmap) => bitmap,
                Err(_) => return false,
            };
            self.context.SetTarget(&bitmap);
            // Keep the bitmap alive across the whole frame: whether SetTarget holds its
            // own reference is undocumented, and drawing after a dropped target is UB.
            self.frame_bitmap = Some(bitmap);
            self.context.BeginDraw();
            self.context.Clear(Some(&D2D1_COLOR_F {
                r: 0.0,
                g: 0.0,
                b: 0.0,
                a: 0.0,
            }));
            true
        }
    }

    /// End the frame and present with the given dirty rects
    /// (empty slice = whole surface). Returns false on device loss.
    pub fn end_frame(&mut self, dirty_rects: &[windows::Win32::Foundation::RECT]) -> bool {
        // Frame-boundary scratch eviction (issue #79): safe point to shrink the cache —
        // no draw in this frame can still reference the evicted bitmaps.
        if self.glow_scratch.len() > 48 {
            self.glow_scratch.clear();
        }
        unsafe {
            if self.context.EndDraw(None, None).is_err() {
                self.context.SetTarget(None);
                self.frame_bitmap = None;
                return false;
            }
            self.context.SetTarget(None);
            self.frame_bitmap = None;

            // Flip-model present rules (DXGI spec / issue #68):
            //  * the first present after creation/resize must be full-surface;
            //  * dirty rects must be clamped to the surface or Present1 fails;
            //  * the previous frame's rects must union in or stale content ghosts.
            let w = self.width as i32;
            let h = self.height as i32;
            let clamp_rect = |r: &windows::Win32::Foundation::RECT| {
                let clamped = windows::Win32::Foundation::RECT {
                    left: r.left.clamp(0, w),
                    top: r.top.clamp(0, h),
                    right: r.right.clamp(0, w),
                    bottom: r.bottom.clamp(0, h),
                };
                if clamped.right > clamped.left && clamped.bottom > clamped.top {
                    Some(clamped)
                } else {
                    None
                }
            };
            let current_clamped: Vec<windows::Win32::Foundation::RECT> =
                dirty_rects.iter().filter_map(clamp_rect).collect();
            let mut unioned: Vec<windows::Win32::Foundation::RECT> = current_clamped.clone();
            for r in self.prev_dirty.iter().filter_map(clamp_rect) {
                unioned.push(r);
            }
            // Only the current frame's rects roll forward: the union is this frame plus
            // the previous frame (flip-model requires re-presenting what the previous
            // frame dirtied), never an accumulating history (issue #69).
            self.prev_dirty = current_clamped;
            let full = self.needs_full_present || unioned.len() > 16;
            let (count, ptr) = if full {
                self.needs_full_present = false;
                (0, std::ptr::null_mut())
            } else {
                (unioned.len() as u32, if unioned.is_empty() { std::ptr::null_mut() } else { unioned.as_ptr() as *mut _ })
            };
            let params = DXGI_PRESENT_PARAMETERS {
                DirtyRectsCount: count,
                pDirtyRects: ptr,
                pScrollRect: std::ptr::null_mut(),
                pScrollOffset: std::ptr::null_mut(),
            };
            // Sync interval 0 (issue #102/#105): Present1(1) can block the overlay
            // message loop whenever DWM throttles, starving input/WebView pumping.
            // DWM still composites at its own cadence (the swapchain is flip-model),
            // so immediate presents keep the UI thread responsive.
            // The waitable object is only consulted with a bounded timeout so a
            // busy compositor can never deadlock the UI thread (issue #129 P1).
            if let Some(waitable) = &self.main_frame_latency {
                let _ = waitable.wait_bounded();
            }
            let hr = self
                .swapchain
                .Present1(0, windows::Win32::Graphics::Dxgi::DXGI_PRESENT(0), &params);
            if hr.is_err() {
                // Device loss or occlusion churn (issue #84): drop glint assets bound
                // to the dying device so the caller's pipeline rebuild never presents
                // stale-device surfaces.
                self.glint_swapchain = None;
                self.glint_frame_latency = None;
                self.glint_glow_swapchain = None;
                self.glint_glow_frame_latency = None;
                self.glint_surface_key = None;
                self.glint_frame_key = None;
                self.patch_visuals.clear();
                self.patch_frame_bitmap = None;
                return false;
            }
            // Flushed by glint_frame_end together with all patch/glint mutations:
            // one atomic device.Commit() per frame (issue #102/#105).
            self.commit_pending = true;
            true
        }
    }

    fn set_brush(&self, rgb: [u8; 3], alpha: f32) {
        unsafe {
            self.brush.SetColor(&D2D1_COLOR_F {
                r: rgb[0] as f32 / 255.0,
                g: rgb[1] as f32 / 255.0,
                b: rgb[2] as f32 / 255.0,
                a: alpha.clamp(0.0, 1.0),
            });
        }
    }

    pub fn line(&self, x0: f32, y0: f32, x1: f32, y1: f32, rgb: [u8; 3], alpha: f32, width: f32) {
        self.set_brush(rgb, alpha);
        unsafe {
            let _ = self.context.DrawLine(
                Vector2 { x: x0, y: y0 },
                Vector2 { x: x1, y: y1 },
                &self.brush,
                width,
                None,
            );
        }
    }

    pub fn frame(&self, rect: D2D_RECT_F, rgb: [u8; 3], alpha: f32, stroke: f32) {
        self.set_brush(rgb, alpha);
        unsafe {
            let _ = self.context.DrawRectangle(&rect, &self.brush, stroke, None);
        }
    }

    pub fn rounded_fill(&self, rect: D2D_RECT_F, radius: f32, rgb: [u8; 3], alpha: f32) {
        self.set_brush(rgb, alpha);
        let rounded = D2D1_ROUNDED_RECT { rect, radiusX: radius, radiusY: radius };
        unsafe {
            let _ = self.context.FillRoundedRectangle(&rounded, &self.brush);
        }
    }

    /// Static / committed text is served from the shared `IDWriteTextLayout` LRU
    /// (proposal 34), so repeated frames reuse the shaped glyph run.
    pub fn text(&self, content: &str, rect: D2D_RECT_F, rgb: [u8; 3], alpha: f32) {
        self.text_with_streaming(content, rect, rgb, alpha, false);
    }

    /// As [`Self::text`]; `streaming == true` forces the uncached layout fast
    /// path for fast-growing draft text (it must never thrash the static LRU).
    pub fn text_with_streaming(
        &self,
        content: &str,
        rect: D2D_RECT_F,
        rgb: [u8; 3],
        alpha: f32,
        streaming: bool,
    ) {
        self.text_with_streaming_style(
            content,
            rect,
            rgb,
            alpha,
            streaming,
            TextStyleOverride::default(),
        );
    }

    /// As [`Self::text_with_streaming`] with optional per-patch typography
    /// overrides. `None` fields keep the default 13.0px / weight 400 / upright /
    /// Segoe UI format; each distinct override routes to its own cache entry.
    pub(crate) fn text_with_streaming_style(
        &self,
        content: &str,
        rect: D2D_RECT_F,
        rgb: [u8; 3],
        alpha: f32,
        streaming: bool,
        style: TextStyleOverride<'_>,
    ) {
        self.text_with_streaming_style_locale(content, rect, rgb, alpha, streaming, style, None);
    }

    /// Locale-aware variant: selects the locale-specific DirectWrite format
    /// bucket while preserving explicit font-family overrides from `style`.
    pub(crate) fn text_with_streaming_style_locale(
        &self,
        content: &str,
        rect: D2D_RECT_F,
        rgb: [u8; 3],
        alpha: f32,
        streaming: bool,
        style: TextStyleOverride<'_>,
        locale: Option<&str>,
    ) {
        if content.is_empty() {
            return;
        }
        let width = rect.right - rect.left;
        let height = rect.bottom - rect.top;
        if width <= 0.0 || height <= 0.0 {
            return;
        }
        self.set_brush(rgb, alpha);
        let key = self.text_formats.style_key_for_locale(dpi_key(self.dpi), style, locale);
        let Some(layout) = self.text_formats.layout(key, content, width, height, streaming) else {
            return;
        };
        unsafe {
            let _ = self.context.DrawTextLayout(
                Vector2 { x: rect.left, y: rect.top },
                &layout,
                &self.brush,
                D2D1_DRAW_TEXT_OPTIONS_CLIP | D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT,
            );
        }
    }

    pub fn image(&self, payload: &crate::protocol::ImagePayload, dest: D2D_RECT_F, opacity: f32) -> bool {
        if payload.width == 0 || payload.height == 0 {
            return false;
        }
        let expected = payload.width as usize * payload.height as usize * 4;
        if payload.bgra.len() < expected {
            return false;
        }
        unsafe {
            let props = D2D1_BITMAP_PROPERTIES1 {
                pixelFormat: D2D1_PIXEL_FORMAT {
                    format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
                },
                dpiX: 96.0,
                dpiY: 96.0,
                bitmapOptions: windows::Win32::Graphics::Direct2D::D2D1_BITMAP_OPTIONS_NONE,
                colorContext: std::mem::ManuallyDrop::new(None),
            };
            let size = D2D_SIZE_U { width: payload.width, height: payload.height };
            let bitmap = match self.context.CreateBitmap(
                size,
                Some(payload.bgra.as_ptr() as *const _),
                payload.width * 4,
                &props,
            ) {
                Ok(bitmap) => bitmap,
                Err(_) => return false,
            };
            let _ = self.context.DrawBitmap(
                &bitmap,
                Some(&dest),
                opacity.clamp(0.0, 1.0),
                windows::Win32::Graphics::Direct2D::D2D1_INTERPOLATION_MODE_LINEAR,
                None,
                None,
            );
            true
        }
    }
}


impl DcompPipeline {
    /// GPU optical material (issue #68 upgrade 1): renders a soft luminous glow through the
    /// native Direct2D Gaussian blur effect — not stacked translucent rectangles. The shape
    /// is drawn into a small offscreen bitmap, blurred GPU-side with a real Gaussian kernel,
    /// then composited into the frame. Cached scratch bitmaps avoid per-frame allocation.
    /// Prepare the glow's blurred scratch OUTSIDE any frame batch. D2D forbids retargeting
    /// a device context inside BeginDraw/EndDraw (issue #71): the scratch fill happens in
    /// its own draw batch here, so the frame batch only ever draws the finished blur image.
    /// Returns true when the scratch for (w,h) is ready for `draw_glow`.
    pub fn prepare_glow(&mut self, rect: D2D_RECT_F, radius: f32, rgb: [u8; 3], alpha: f32, deviation: f32) -> bool {
        let spread = (deviation * 3.0).ceil() as i32;
        let w = ((rect.right - rect.left).ceil() as i32 + spread * 2).max(1) as u32;
        let h = ((rect.bottom - rect.top).ceil() as i32 + spread * 2).max(1) as u32;
        if w == 0 || h == 0 || w > 4096 || h > 4096 {
            return false;
        }
        // Alpha quantized to 16 levels (issue #79): breathing glints modulate alpha every
        // frame, and a full-precision key forced a fresh GPU bitmap allocation per frame.
        let key = (
            w,
            h,
            rgb,
            (alpha.clamp(0.0, 1.0) * 15.0).round() as u8,
            (radius * 2.0) as u16,
        );
        unsafe {
            if !self.glow_scratch.contains_key(&key) {
                // Eviction happens at frame boundaries (see end_frame); mid-prepare
                // clearing wiped scratches the SAME frame still needed.
                if self.glow_scratch.len() > 64 {
                    self.glow_scratch.clear();
                }
                let props = D2D1_BITMAP_PROPERTIES1 {
                    pixelFormat: D2D1_PIXEL_FORMAT {
                        format: windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM,
                        alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
                    },
                    dpiX: 96.0,
                    dpiY: 96.0,
                    bitmapOptions: windows::Win32::Graphics::Direct2D::D2D1_BITMAP_OPTIONS_TARGET,
                    colorContext: core::mem::ManuallyDrop::new(None),
                };
                match self.context.CreateBitmap(D2D_SIZE_U { width: w, height: h }, None, 0, &props) {
                    Ok(bmp) => {
                        self.glow_scratch.insert(key, bmp);
                    }
                    Err(_) => return false,
                }
            }
            let scratch = match self.glow_scratch.get(&key) {
                Some(bmp) => bmp.clone(),
                None => return false,
            };
            // Standalone batch: target the scratch, fill the shape, end the batch and
            // detach. None of this overlaps the frame's BeginDraw/EndDraw pair.
            self.context.SetTarget(&scratch);
            self.context.BeginDraw();
            self.context.Clear(Some(&D2D1_COLOR_F { r: 0.0, g: 0.0, b: 0.0, a: 0.0 }));
            self.set_brush(rgb, alpha.clamp(0.0, 1.0));
            // Ring, not fill: the glow must emanate from the border line only. A filled
            // shape blurs inward just as much as outward and floods the patch interior
            // with wash, destroying the zero-presence transparency the compositor
            // promises (validate-visual-blending glint_interior_transparent).
            self.context.DrawRoundedRectangle(
                &D2D1_ROUNDED_RECT {
                    rect: D2D_RECT_F {
                        left: spread as f32,
                        top: spread as f32,
                        right: spread as f32 + (rect.right - rect.left),
                        bottom: spread as f32 + (rect.bottom - rect.top),
                    },
                    radiusX: radius,
                    radiusY: radius,
                },
                &self.brush,
                3.0,
                None,
            );
            if self.context.EndDraw(None, None).is_err() {
                self.context.SetTarget(None);
                return false;
            }
            self.context.SetTarget(None);
            true
        }
    }

    /// Frame-batch-safe glow compositing: wires the prepared scratch into the blur effect
    /// and draws the effect output — no SetTarget anywhere inside the frame batch.
    pub fn glow(&mut self, rect: D2D_RECT_F, radius: f32, rgb: [u8; 3], alpha: f32, deviation: f32) -> bool {
        let spread = (deviation * 3.0).ceil() as i32;
        let w = ((rect.right - rect.left).ceil() as i32 + spread * 2).max(1) as u32;
        let h = ((rect.bottom - rect.top).ceil() as i32 + spread * 2).max(1) as u32;
        if w == 0 || h == 0 || w > 4096 || h > 4096 {
            return false;
        }
        unsafe {
            let key = (
                w,
                h,
                rgb,
                (alpha.clamp(0.0, 1.0) * 15.0).round() as u8,
                (radius * 2.0) as u16,
            );
            let scratch = match self.glow_scratch.get(&key) {
                Some(bmp) => bmp.clone(),
                None => return false,
            };
            // Lazy-create the native Gaussian blur effect once.
            if self.blur_effect.is_none() {
                match self.context.CreateEffect(&CLSID_D2D1GaussianBlur) {
                    Ok(effect) => {
                        let border: i32 = D2D1_BORDER_MODE_SOFT.0;
                        let _ = effect.SetValue(
                            D2D1_GAUSSIANBLUR_PROP_BORDER_MODE.0 as u32,
                            D2D1_PROPERTY_TYPE_ENUM,
                            &border.to_le_bytes(),
                        );
                        self.blur_effect = Some(effect);
                    }
                    Err(_) => return false,
                }
            }
            let effect = match &self.blur_effect {
                Some(e) => e.clone(),
                None => return false,
            };
            let Some(sigma) = gaussian_sigma(deviation) else { return false };
            if effect
                .SetValue(
                    D2D1_GAUSSIANBLUR_PROP_STANDARD_DEVIATION.0 as u32,
                    D2D1_PROPERTY_TYPE_FLOAT,
                    &sigma.to_le_bytes(),
                )
                .is_err()
            {
                return false;
            }
            effect.SetInput(0, &scratch, true);
            let output = match effect.GetOutput() {
                Ok(img) => img,
                Err(_) => return false,
            };
            let offset = Vector2 {
                x: rect.left - spread as f32,
                y: rect.top - spread as f32,
            };
            let _ = self.context.DrawImage(
                &output,
                Some(&offset),
                None,
                D2D1_INTERPOLATION_MODE_LINEAR,
                D2D1_COMPOSITE_MODE_SOURCE_OVER,
            );
            // Release the effect's COM grip on the scratch bitmap (issue #71): without
            // this the input stays referenced across frames and resize/drop order matters.
            effect.SetInput(0, None, true);
            true
        }
    }
}

#[cfg(test)]
fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn rectf(left: i32, top: i32, right: i32, bottom: i32) -> D2D_RECT_F {
    D2D_RECT_F {
        left: left as f32,
        top: top as f32,
        right: right as f32,
        bottom: bottom as f32,
    }
}

/// The glint translation shortcut only moves already-mounted swapchain content.
/// `glint_frame_end()` clears content/frame key while keeping surface key+swapchain for
/// reuse, so frame-key presence is the invariant that forces the slow reattach path.
fn glint_translation_fast_path_allowed(
    has_live_frame_key: bool,
    surface_key_matches: bool,
    swapchain_present: bool,
) -> bool {
    has_live_frame_key && surface_key_matches && swapchain_present
}

#[cfg(test)]
mod tests {
    use super::*;

    fn virtual_tile_test_patch(id: &str) -> OverlayPatch {
        OverlayPatch {
            id: id.to_string(),
            rect: crate::protocol::Rect { x: 0, y: 0, width: 256, height: 128 },
            kind: OverlayPatchKind::Text,
            content: "stable text".to_string(),
            z_index: 0,
            ttl_ms: None,
            created_at: 1,
            anchor: None,
            style: None,
            opacity: None,
            font_size: None,
            font_weight: None,
            font_italic: None,
            font_family: None,
            semantics: None,
            leader_to: None,
            image_pixels: None,
            quiz: None,
            diagram: None,
            quiz_deck: None,
            chart: None,
            table: None,
            figure: None,
            quiz_selected: Vec::new(),
            ephemeral: false,
        }
    }

    #[test]
    fn virtual_tile_candidate_truth_table_requires_every_gate() {
        let base = virtual_tile_test_patch("round47-candidate-base");
        assert!(virtual_tile_candidate(&base, VIRTUAL_TILE_STABLE_FRAMES));
        assert!(!virtual_tile_candidate(&base, 1), "one stable frame is not enough");

        let mut ephemeral = base.clone();
        ephemeral.ephemeral = true;
        assert!(!virtual_tile_candidate(&ephemeral, 10), "streaming patches stay on swapchains");

        let mut owned = base.clone();
        owned.id = "round47-candidate-l1-owned".to_string();
        crate::webview2_layer::l1_register(&owned.id);
        let owned_rejected = !virtual_tile_candidate(&owned, 10);
        crate::webview2_layer::l1_unregister(&owned.id);
        assert!(owned_rejected, "L1-owned components stay on L1 rendering");

        let mut glint = base.clone();
        glint.kind = OverlayPatchKind::Glint;
        assert!(!virtual_tile_candidate(&glint, 10), "glints are excluded");

        let mut quiz = base.clone();
        quiz.kind = OverlayPatchKind::Quiz;
        assert!(!virtual_tile_candidate(&quiz, 10), "rich quiz components are excluded");

        let mut diagram_field = base.clone();
        diagram_field.diagram = Some(crate::protocol::DiagramPayload {
            format: "mermaid".to_string(),
            content: Some("graph TD; A-->B".to_string()),
            content_delta: None,
        });
        assert!(!virtual_tile_candidate(&diagram_field, 10), "rich payload fields are excluded");

        let mut zero_width = base.clone();
        zero_width.rect.width = 0;
        assert!(!virtual_tile_candidate(&zero_width, 10));
        let mut negative_height = base.clone();
        negative_height.rect.height = -1;
        assert!(!virtual_tile_candidate(&negative_height, 10));
        let mut oversized = base.clone();
        oversized.rect.width = VIRTUAL_SURFACE_MAX_EDGE as i32 + 1;
        assert!(!virtual_tile_candidate(&oversized, 10), "oversized rectangles stay on swapchains");

        let mut callout = base.clone();
        callout.kind = OverlayPatchKind::Callout;
        assert!(virtual_tile_candidate(&callout, 2), "stable non-rich annotations are candidates");
    }

    #[test]
    fn virtual_tile_mode_defaults_off_and_accepts_explicit_shadow_or_active() {
        for raw in [None, Some(""), Some("off"), Some("0"), Some("true"), Some("on"), Some("shadowish")] {
            assert_eq!(VirtualTileShadowMode::from_env_value(raw), VirtualTileShadowMode::Off, "{raw:?}");
        }
        assert_eq!(VirtualTileShadowMode::from_env_value(Some("shadow")), VirtualTileShadowMode::Shadow);
        assert_eq!(VirtualTileShadowMode::from_env_value(Some("  SHADOW ")), VirtualTileShadowMode::Shadow);
        assert_eq!(VirtualTileShadowMode::from_env_value(Some("active")), VirtualTileShadowMode::Active);
        assert_eq!(VirtualTileShadowMode::from_env_value(Some("  ACTIVE ")), VirtualTileShadowMode::Active);
        assert!(VirtualTileShadowMode::Off.is_off() && !VirtualTileShadowMode::Off.is_enabled());
        assert!(VirtualTileShadowMode::Shadow.is_shadow() && !VirtualTileShadowMode::Shadow.is_active());
        assert!(VirtualTileShadowMode::Active.is_active() && !VirtualTileShadowMode::Active.is_shadow());
        assert_eq!(DCOMP_VIRTUAL_TILES_ENV, "NEWTYPE_DCOMP_VIRTUAL_TILES");
    }

    #[test]
    fn virtual_tile_shadow_tracker_counts_stable_candidates_and_off_is_a_noop() {
        let patch = virtual_tile_test_patch("round47-shadow-tracker");
        let mut tracker = VirtualTileShadowTracker::default();
        assert!(!tracker.begin_frame(VirtualTileShadowMode::Off));
        assert!(!tracker.observe_patch(&patch, 7, VirtualTileShadowMode::Off));
        assert_eq!(tracker, VirtualTileShadowTracker::default(), "off must not mutate any state");

        assert!(tracker.begin_frame(VirtualTileShadowMode::Shadow));
        assert!(!tracker.observe_patch(&patch, 7, VirtualTileShadowMode::Shadow));
        assert_eq!(tracker.stable_frames(&patch.id), 1);
        assert_eq!(tracker.counters().patches_seen, 1);
        assert_eq!(tracker.counters().rejected_unstable, 1);
        assert!(tracker.begin_frame(VirtualTileShadowMode::Shadow));
        assert!(tracker.observe_patch(&patch, 7, VirtualTileShadowMode::Shadow));
        assert_eq!(tracker.stable_frames(&patch.id), 2);
        assert_eq!(tracker.counters().eligible, 1);
        // A content-key change restarts stability, so a single mutated frame cannot qualify.
        assert!(tracker.begin_frame(VirtualTileShadowMode::Shadow));
        assert!(!tracker.observe_patch(&patch, 8, VirtualTileShadowMode::Shadow));
        assert_eq!(tracker.stable_frames(&patch.id), 1);
        assert!(tracker.observe_patch(&patch, 8, VirtualTileShadowMode::Shadow));
        tracker.end_frame(&[]);
        assert_eq!(tracker.stable_frames(&patch.id), 0);
    }

    #[test]
    fn virtual_tile_shadow_mode_off_keeps_draw_call_sequence_identical() {
        let patches = [
            virtual_tile_test_patch("round47-draw-sequence-a"),
            virtual_tile_test_patch("round47-draw-sequence-b"),
        ];
        fn run(
            mode: VirtualTileShadowMode,
            tracker: &mut VirtualTileShadowTracker,
            patches: &[OverlayPatch],
        ) -> Vec<String> {
            let mut calls = Vec::new();
            for frame in 0..3u32 {
                tracker.begin_frame(mode);
                for (index, patch) in patches.iter().enumerate() {
                    calls.push(format!("composite:{}:{frame}", patch.id));
                    let _ = tracker.observe_patch(patch, index as u64, mode);
                }
                tracker.end_frame(patches);
            }
            calls
        }

        let mut off_tracker = VirtualTileShadowTracker::default();
        let baseline = run(VirtualTileShadowMode::Off, &mut off_tracker, &patches);
        assert_eq!(run(VirtualTileShadowMode::Off, &mut off_tracker, &patches), baseline);
        assert_eq!(off_tracker, VirtualTileShadowTracker::default());
        let mut shadow_tracker = VirtualTileShadowTracker::default();
        assert_eq!(run(VirtualTileShadowMode::Shadow, &mut shadow_tracker, &patches), baseline);
        assert_eq!(shadow_tracker.counters().frames, 3);
    }

    #[test]
    fn patch_surface_origin_expands_by_optical_padding() {
        assert_eq!(DcompPipeline::patch_surface_origin(100, 50), (55, 5));
        assert_eq!(
            DcompPipeline::patch_surface_origin(-10, -20),
            (-10 - DcompPipeline::PATCH_SURFACE_PAD, -20 - DcompPipeline::PATCH_SURFACE_PAD)
        );
    }

    #[test]
    fn rectf_preserves_physical_pixel_coordinates() {
        let rect = rectf(10, 20, 110, 220);
        assert_eq!((rect.left, rect.top, rect.right, rect.bottom), (10.0, 20.0, 110.0, 220.0));
    }

    #[test]
    fn wide_is_nul_terminated() {
        let encoded = wide("ab");
        assert_eq!(encoded, vec!['a' as u16, 'b' as u16, 0]);
    }

    #[test]
    fn frame_latency_bounds_keep_the_swapchain_queue_shallow() {
        assert_eq!(bounded_frame_latency(0), 1);
        assert_eq!(bounded_frame_latency(1), OVERLAY_FRAME_LATENCY);
        assert_eq!(bounded_frame_latency(2), 2);
        assert_eq!(bounded_frame_latency(u32::MAX), MAX_FRAME_LATENCY);
        assert!(OVERLAY_FRAME_LATENCY >= 1 && OVERLAY_FRAME_LATENCY <= MAX_FRAME_LATENCY);
        assert!(FRAME_LATENCY_WAIT_MS <= 4, "wait must stay a bounded, tiny timeout");
    }

    #[test]
    fn resize_flags_mirror_the_waitable_creation_flag() {
        assert_eq!(resize_swapchain_flag(true), DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT);
        assert_eq!(resize_swapchain_flag(false), DXGI_SWAP_CHAIN_FLAG(0));
        assert_eq!(DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT.0, 0x40);
    }

    #[test]
    fn invalid_waitable_handle_is_never_waited_or_closed() {
        let invalid = FrameLatencyWaitable(HANDLE::default());
        assert!(!invalid.wait_bounded());
        drop(invalid);
    }

    #[test]
    fn hdr_switch_is_explicit_and_defaults_to_sdr_swapchain() {
        assert!(!hdr_switch(None), "absent env must keep SDR");
        for raw in ["", "0", "false", "off", "no", "2", " 1 2 ", "hdr"] {
            assert!(!hdr_switch(Some(raw)), "{raw:?} must not enable HDR");
        }
        for raw in ["1", "true", "TRUE", "on", " On "] {
            assert!(hdr_switch(Some(raw)), "{raw:?} should enable HDR");
        }
        assert_eq!(main_swapchain_format(false), DXGI_FORMAT_B8G8R8A8_UNORM);
        assert_eq!(main_swapchain_format(true), DXGI_FORMAT_R16G16B16A16_FLOAT);
        assert_eq!(
            main_swapchain_format(hdr_switch(None)),
            DXGI_FORMAT_B8G8R8A8_UNORM,
            "default swapchain format must be BGRA8"
        );
    }

    #[test]
    fn gaussian_blur_sigma_stays_within_valid_d2d_range() {
        assert_eq!(gaussian_sigma(0.0), Some(0.0));
        assert_eq!(gaussian_sigma(3.5), Some(3.5));
        assert_eq!(gaussian_sigma(14.0), Some(14.0));
        assert_eq!(gaussian_sigma(MAX_GAUSSIAN_SIGMA), Some(MAX_GAUSSIAN_SIGMA));
        assert_eq!(gaussian_sigma(-0.01), None);
        assert_eq!(gaussian_sigma(MAX_GAUSSIAN_SIGMA + 0.01), None);
        assert_eq!(gaussian_sigma(f32::NAN), None);
        assert_eq!(gaussian_sigma(f32::INFINITY), None);
        assert_eq!(gaussian_sigma(f32::NEG_INFINITY), None);
    }

    #[test]
    fn device3_blur_tier_falls_back_to_device2() {
        assert_eq!(dcomp_blur_tier(true), DcompBlurTier::Device3Effect);
        assert_eq!(dcomp_blur_tier(false), DcompBlurTier::Device2Fallback);
    }

    #[test]
    fn virtual_tile_grid_splits_and_clips_tiles() {
        let mut grid = VirtualTileGrid::with_tile_edge(10, 6, 4).unwrap();
        assert_eq!(grid.tile_count(), 6);
        assert_eq!(grid.dirty_count(), 6, "a fresh surface needs a full first paint");
        assert_eq!(grid.tile_rect(0), Some(RECT { left: 0, top: 0, right: 4, bottom: 4 }));
        assert_eq!(grid.tile_rect(2), Some(RECT { left: 8, top: 0, right: 10, bottom: 4 }));
        assert_eq!(grid.tile_rect(5), Some(RECT { left: 8, top: 4, right: 10, bottom: 6 }));
        assert_eq!(grid.tile_rect(6), None);
        assert_eq!(grid.take_dirty_rects().len(), 6);
        assert_eq!(grid.dirty_count(), 0);
        assert!(grid.take_dirty_rects().is_empty());
        assert!(!grid.is_trimmed());
    }

    #[test]
    fn virtual_tile_grid_marks_only_intersecting_tiles() {
        let mut grid = VirtualTileGrid::with_tile_edge(10, 6, 4).unwrap();
        let _ = grid.take_dirty_rects();
        assert_eq!(grid.dirty_count(), 0);
        assert_eq!(grid.mark_dirty(RECT { left: 2, top: 0, right: 6, bottom: 1 }), 2);
        assert_eq!(grid.dirty_count(), 2);
        assert_eq!(
            grid.take_dirty_rects(),
            vec![
                RECT { left: 0, top: 0, right: 4, bottom: 4 },
                RECT { left: 4, top: 0, right: 8, bottom: 4 },
            ]
        );
        assert_eq!(grid.mark_dirty(RECT { left: -10, top: -10, right: 0, bottom: 0 }), 0);
        assert_eq!(grid.mark_dirty(RECT { left: 10, top: 6, right: 20, bottom: 20 }), 0);
        assert_eq!(grid.mark_dirty(RECT { left: 8, top: 4, right: 30, bottom: 30 }), 1,
            "out-of-bounds edges clamp to the surface instead of panicking");
        assert_eq!(grid.dirty_count(), 1);
        let _ = grid.take_dirty_rects();
        assert_eq!(grid.mark_dirty(RECT { left: 3, top: 3, right: 4, bottom: 4 }), 1);
    }

    #[test]
    fn virtual_tile_grid_rejects_zero_and_oversized_surfaces() {
        assert!(VirtualTileGrid::new(0, 10).is_none());
        assert!(VirtualTileGrid::new(10, 0).is_none());
        assert!(VirtualTileGrid::with_tile_edge(10, 10, 0).is_none());
        assert!(VirtualTileGrid::new(VIRTUAL_SURFACE_MAX_EDGE + 1, 10).is_none());
        assert!(VirtualTileGrid::new(10, VIRTUAL_SURFACE_MAX_EDGE + 1).is_none());
        assert!(VirtualTileGrid::with_tile_edge(1024, 512, 1).is_none(),
            "a tile count above the budget must be rejected, not allocated");
        let max = VirtualTileGrid::new(VIRTUAL_SURFACE_MAX_EDGE, VIRTUAL_SURFACE_MAX_EDGE).unwrap();
        assert_eq!(max.tile_count(), VIRTUAL_SURFACE_MAX_TILES);
    }

    #[test]
    fn virtual_tile_trim_invalidates_every_tile() {
        let mut grid = VirtualTileGrid::with_tile_edge(8, 8, 4).unwrap();
        assert_eq!(grid.take_dirty_rects().len(), 4);
        assert!(!grid.is_trimmed());
        grid.mark_trimmed();
        assert!(grid.is_trimmed());
        assert_eq!(grid.dirty_count(), 4, "Trim discards pixels, so all tiles are dirty");
        assert_eq!(grid.take_dirty_rects().len(), 4);
        grid.clear_trimmed();
        assert!(!grid.is_trimmed());
    }

    #[test]
    fn virtual_tile_registry_tracks_create_resize_hide_trim_lifecycle() {
        let mut registry = VirtualTileRegistry::default();
        assert_eq!(registry.ensure("tile", 600, 300), VirtualTileEnsure::Created);
        let first_generation = registry.generation("tile").unwrap();
        assert_eq!(registry.ensure("tile", 600, 300), VirtualTileEnsure::Unchanged);
        assert_eq!(registry.generation("tile"), Some(first_generation));
        assert_eq!(registry.state("tile"), Some(VirtualTileState::Ready));
        assert_eq!(registry.size("tile"), Some((600, 300)));

        assert_eq!(registry.ensure("tile", 1024, 600), VirtualTileEnsure::Resized);
        let resized_generation = registry.generation("tile").unwrap();
        assert!(resized_generation > first_generation);
        assert_eq!(registry.pending_dirty_rects("tile").len(), 4,
            "a resize invalidates every tile of the new grid");

        assert!(registry.set_visible("tile", false));
        assert_eq!(registry.state("tile"), Some(VirtualTileState::Hidden));
        assert_eq!(registry.trim_hidden(), vec!["tile".to_string()]);
        assert_eq!(registry.state("tile"), Some(VirtualTileState::Trimmed));
        assert_eq!(registry.pending_dirty_rects("tile").len(), 4);

        assert!(registry.set_visible("tile", true));
        assert_eq!(registry.state("tile"), Some(VirtualTileState::Ready));
        assert!(registry.mark_painted("tile"));
        assert!(registry.pending_dirty_rects("tile").is_empty());
        assert!(!registry.tiles["tile"].grid.is_trimmed());
        assert!(registry.remove("tile"));
        assert!(!registry.contains("tile"));
        assert_eq!(registry.ensure("bad", VIRTUAL_SURFACE_MAX_EDGE + 1, 10), VirtualTileEnsure::Rejected);
        assert!(!registry.contains("bad"));
    }

    #[test]
    fn virtual_tile_registry_trims_hidden_tiles_and_can_restore_failed_trim() {
        let mut registry = VirtualTileRegistry::default();
        registry.ensure("shown", 64, 64);
        registry.ensure("hidden", 64, 64);
        assert!(registry.set_visible("hidden", false));
        let trimmed = registry.trim_hidden();
        assert_eq!(trimmed, vec!["hidden".to_string()]);
        assert_eq!(registry.state("shown"), Some(VirtualTileState::Ready));
        assert_eq!(registry.state("hidden"), Some(VirtualTileState::Trimmed));
        registry.restore_hidden("hidden");
        assert_eq!(registry.state("hidden"), Some(VirtualTileState::Hidden),
            "a failed COM Trim must leave the tile retryable");
        assert_eq!(registry.trim_hidden(), vec!["hidden".to_string()]);
    }

    #[test]
    fn virtual_tile_registry_evicts_lru_non_ready_tiles_only() {
        let mut registry = VirtualTileRegistry::default();
        for id in ["ready", "hidden", "trimmed"] {
            registry.ensure(id, 64, 64);
        }
        registry.set_visible("hidden", false);
        registry.set_visible("trimmed", false);
        registry.tiles.get_mut("trimmed").unwrap().state = VirtualTileState::Trimmed;
        // Trimmed tiles are cheaper to evict than hidden ones even if the
        // hidden tile is older, and a Ready tile is never a candidate.
        registry.tiles.get_mut("hidden").unwrap().last_used = 0;
        assert_eq!(registry.evict_one(), Some("trimmed".to_string()));
        assert_eq!(registry.evict_one(), Some("hidden".to_string()));
        assert_eq!(registry.evict_one(), None);
        assert!(registry.contains("ready"));
    }

    #[test]
    fn virtual_tile_registry_removes_stale_ids() {
        let mut registry = VirtualTileRegistry::default();
        for id in ["a", "b", "c"] {
            registry.ensure(id, 64, 64);
        }
        let keep: std::collections::HashSet<String> =
            ["a", "c"].iter().map(|id| id.to_string()).collect();
        assert_eq!(registry.remove_stale(&keep), vec!["b".to_string()]);
        assert!(!registry.contains("b"));
        assert!(registry.contains("a"));
        assert!(registry.contains("c"));
        assert_eq!(registry.len(), 2);
    }


    fn virtual_tile_route_keys(id: &str, key: u64) -> std::collections::HashMap<String, u64> {
        std::collections::HashMap::from([(id.to_string(), key)])
    }

    #[test]
    fn virtual_tile_route_planner_off_is_a_strict_noop() {
        let patch = virtual_tile_test_patch("round51-off");
        let keys = virtual_tile_route_keys(&patch.id, 1);
        let mut planner = VirtualTileRoutePlanner::default();
        for _ in 0..4 {
            let plan = planner.prepare_frame(VirtualTileShadowMode::Off, &[patch.clone()], &keys);
            assert_eq!(plan, VirtualTileRoutePlan::default(), "off must produce no work");
            assert_eq!(planner, VirtualTileRoutePlanner::default(), "off must not mutate state");
        }
        assert_eq!(planner.routed_len(), 0);
        assert_eq!(planner.shadow_counters(), &VirtualTileShadowCounters::default());
    }

    #[test]
    fn virtual_tile_route_planner_prepares_ensure_update_hide_restore_retire() {
        let id = "round51-route-lifecycle";
        let mut patch = virtual_tile_test_patch(id);
        let mut planner = VirtualTileRoutePlanner::default();
        let mut keys = virtual_tile_route_keys(id, 1);
        // Frame 1: stability gate not met -> immutable passthrough, no ensure.
        let first = planner.prepare_frame(VirtualTileShadowMode::Shadow, &[patch.clone()], &keys);
        assert!(first.ensure.is_empty());
        assert_eq!(first.passthrough, vec![id.to_string()]);
        assert!(!planner.is_routed(id));
        // Frame 2: stable -> ensure the tile once.
        let second = planner.prepare_frame(VirtualTileShadowMode::Shadow, &[patch.clone()], &keys);
        assert_eq!(second.ensure.len(), 1);
        assert_eq!(second.ensure[0].id, id);
        assert_eq!((second.ensure[0].width, second.ensure[0].height), (256, 128));
        assert_eq!(second.ensure[0].content_key, 1);
        assert!(planner.is_routed(id));
        // Unchanged frame -> no duplicate ensure/update.
        let third = planner.prepare_frame(VirtualTileShadowMode::Shadow, &[patch.clone()], &keys);
        assert!(third.ensure.is_empty() && third.update.is_empty() && third.hide.is_empty());
        // A content-key change updates in place without re-ensuring or hiding.
        keys = virtual_tile_route_keys(id, 2);
        let changed = planner.prepare_frame(VirtualTileShadowMode::Shadow, &[patch.clone()], &keys);
        assert!(changed.ensure.is_empty());
        assert_eq!(changed.update.len(), 1);
        assert_eq!(changed.update[0].content_key, 2);
        // Ineligible but live -> hide once and signal Trim of hidden pixels.
        patch.ephemeral = true;
        let hidden = planner.prepare_frame(VirtualTileShadowMode::Shadow, &[patch.clone()], &keys);
        assert_eq!(hidden.hide, vec![id.to_string()]);
        assert!(hidden.trim_hidden);
        assert_eq!(hidden.passthrough, vec![id.to_string()]);
        assert!(planner.is_hidden(id));
        let still_hidden = planner.prepare_frame(VirtualTileShadowMode::Shadow, &[patch.clone()], &keys);
        assert!(still_hidden.hide.is_empty(), "hide transition must not repeat");
        assert!(still_hidden.trim_hidden, "hidden tiles keep Trim retry pressure");
        // Eligible again -> restore visibility; repaint is explicitly requested.
        patch.ephemeral = false;
        let restored = planner.prepare_frame(VirtualTileShadowMode::Shadow, &[patch.clone()], &keys);
        assert_eq!(restored.restore, vec![id.to_string()]);
        assert_eq!(restored.update.len(), 1);
        assert!(!planner.is_hidden(id));
        // Missing id -> retire immediately, no admitted bookkeeping or hidden state left.
        let gone = planner.prepare_frame(VirtualTileShadowMode::Shadow, &[], &keys);
        assert_eq!(gone.retire, vec![id.to_string()]);
        assert_eq!(planner.routed_len(), 0);
        assert!(!planner.is_hidden(id));
        let empty = planner.prepare_frame(VirtualTileShadowMode::Shadow, &[], &keys);
        assert!(empty.retire.is_empty(), "retire must happen exactly once");
    }

    #[test]
    fn virtual_tile_route_planner_failed_ensure_falls_back_without_leaking_and_retries() {
        let id = "round51-route-failure";
        let patch = virtual_tile_test_patch(id);
        let keys = virtual_tile_route_keys(id, 7);
        let mut planner = VirtualTileRoutePlanner::default();
        let warmup = planner.prepare_frame(VirtualTileShadowMode::Shadow, &[patch.clone()], &keys);
        assert!(warmup.ensure.is_empty());
        let first = planner.prepare_frame(VirtualTileShadowMode::Shadow, &[patch.clone()], &keys);
        assert_eq!(first.ensure.len(), 1);
        assert!(planner.is_routed(id), "prepare tentatively admits for this frame's COM attempt");
        // Owner's ensure/update failed: drop the route so the swapchain path draws it now.
        assert!(planner.reject_tile(id));
        assert_eq!(planner.routed_len(), 0);
        assert!(!planner.reject_tile(id), "reject must be idempotent and not leak state");
        // Next stable frame prepares ensure again; after success it is admitted.
        let retry = planner.prepare_frame(VirtualTileShadowMode::Shadow, &[patch.clone()], &keys);
        assert_eq!(retry.ensure.len(), 1);
        assert!(planner.is_routed(id));
        let steady = planner.prepare_frame(VirtualTileShadowMode::Shadow, &[patch.clone()], &keys);
        assert!(steady.ensure.is_empty());
        // A patch turning structurally ineligible hides and repaints via fallback.
        let mut invalid = patch.clone();
        invalid.rect.width = 0;
        let fallback = planner.prepare_frame(VirtualTileShadowMode::Shadow, &[invalid], &keys);
        assert_eq!(fallback.hide, vec![id.to_string()]);
        assert_eq!(fallback.passthrough, vec![id.to_string()]);
        assert!(fallback.trim_hidden);
        // Removing it retires the hidden tile and leaves no admitted/id state behind.
        let retired = planner.prepare_frame(VirtualTileShadowMode::Shadow, &[], &keys);
        assert_eq!(retired.retire, vec![id.to_string()]);
        assert_eq!(planner.routed_len(), 0);
        assert!(!planner.is_hidden(id));
    }

    #[test]
    fn virtual_tile_registry_failed_trim_restores_and_retire_leaves_zero_state() {
        let mut registry = VirtualTileRegistry::default();
        assert_eq!(registry.ensure("round51-tile", 1024, 600), VirtualTileEnsure::Created);
        assert_eq!(registry.pending_dirty_rects("round51-tile").len(), 4);
        assert!(registry.mark_painted("round51-tile"));
        assert!(registry.pending_dirty_rects("round51-tile").is_empty());
        assert!(registry.set_visible("round51-tile", false));
        assert_eq!(registry.trim_hidden(), vec!["round51-tile".to_string()]);
        assert_eq!(registry.state("round51-tile"), Some(VirtualTileState::Trimmed));
        assert_eq!(registry.pending_dirty_rects("round51-tile").len(), 4,
            "Trim invalidates all four tiles so restoration repaints them");
        // COM Trim failed: the tile stays hidden (retryable), never stuck trimmed.
        registry.restore_hidden("round51-tile");
        assert_eq!(registry.state("round51-tile"), Some(VirtualTileState::Hidden));
        assert_eq!(registry.trim_hidden(), vec!["round51-tile".to_string()]);
        assert!(registry.set_visible("round51-tile", true));
        assert_eq!(registry.state("round51-tile"), Some(VirtualTileState::Ready));
        assert!(registry.mark_painted("round51-tile"));
        assert!(registry.tiles["round51-tile"].grid.is_trimmed() == false);
        // Missing from the next frame -> stale cleanup plus invalid ids leave 0 state.
        let stale = registry.remove_stale(&std::collections::HashSet::new());
        assert_eq!(stale, vec!["round51-tile".to_string()]);
        assert_eq!(registry.len(), 0);
        assert_eq!(registry.ensure("round51-bad", VIRTUAL_SURFACE_MAX_EDGE + 1, 10), VirtualTileEnsure::Rejected);
        assert_eq!(registry.len(), 0);
    }


    #[derive(Debug, Default)]
    struct ActiveTestSink {
        calls: Vec<String>,
        tiles: std::collections::BTreeMap<String, (u32, u32)>,
        hidden: std::collections::BTreeSet<String>,
        fail_ensure: bool,
        fail_update: bool,
        fail_retire: bool,
        fail_position: bool,
    }

    impl VirtualTileActiveSink for ActiveTestSink {
        fn ensure_tile(&mut self, entry: &VirtualTileRouteEntry, _patch: &OverlayPatch) -> bool {
            self.calls.push(format!("ensure:{}:{}x{}", entry.id, entry.width, entry.height));
            if self.fail_ensure {
                return false;
            }
            self.tiles.insert(entry.id.clone(), (entry.width, entry.height));
            self.hidden.remove(&entry.id);
            true
        }

        fn update_tile(&mut self, entry: &VirtualTileRouteEntry, _patch: &OverlayPatch) -> bool {
            self.calls.push(format!("update:{}:{}", entry.id, entry.content_key));
            !self.fail_update && self.tiles.contains_key(&entry.id)
        }

        fn position_tile(&mut self, entry: &VirtualTileRouteEntry, _patch: &OverlayPatch) -> bool {
            self.calls.push(format!("position:{}", entry.id));
            !self.fail_position && self.tiles.contains_key(&entry.id)
        }

        fn set_tile_visible(&mut self, id: &str, visible: bool) -> bool {
            self.calls.push(format!("visible:{id}:{visible}"));
            if !self.tiles.contains_key(id) {
                return false;
            }
            if visible {
                self.hidden.remove(id);
            } else {
                self.hidden.insert(id.to_string());
            }
            true
        }

        fn trim_hidden_tiles(&mut self) -> usize {
            self.calls.push("trim".to_string());
            self.hidden.len()
        }

        fn retire_tile(&mut self, id: &str) -> bool {
            self.calls.push(format!("retire:{id}"));
            if self.fail_retire {
                return false;
            }
            self.tiles.remove(id).is_some()
        }

        fn has_tile(&self, id: &str) -> bool {
            self.tiles.contains_key(id)
        }
    }

    #[test]
    fn virtual_tile_active_executor_off_and_shadow_are_strict_noops() {
        let id = "round56-executor-noop";
        let patch = virtual_tile_test_patch(id);
        let keys = virtual_tile_route_keys(id, 1);
        let mut executor = VirtualTileActiveExecutor::default();
        let mut sink = ActiveTestSink::default();

        let mut off_planner = VirtualTileRoutePlanner::default();
        let off = off_planner.prepare_frame(VirtualTileShadowMode::Off, &[patch.clone()], &keys);
        let out = executor.execute_active_frame(&mut off_planner, &off, &[patch.clone()], &mut sink);
        assert_eq!(out, VirtualTileActiveFrame::default(), "Off plan never routes");
        assert_eq!(off_planner, VirtualTileRoutePlanner::default());
        assert_eq!(executor.counters(), &VirtualTileActiveCounters::default());
        assert!(sink.calls.is_empty());

        // Shadow may prepare observational plans, but executing such a plan
        // through the Active seam must never touch the sink or executor state.
        let mut shadow_planner = VirtualTileRoutePlanner::default();
        let warmup = shadow_planner.prepare_frame(VirtualTileShadowMode::Shadow, &[patch.clone()], &keys);
        let _ = shadow_planner.prepare_frame(VirtualTileShadowMode::Shadow, &[patch.clone()], &keys);
        let shadow_plan = shadow_planner.prepare_frame(VirtualTileShadowMode::Shadow, &[patch], &keys);
        assert_eq!(warmup.mode, VirtualTileShadowMode::Shadow);
        let before_planner = shadow_planner.clone();
        let shadow_out = executor.execute_active_frame(
            &mut shadow_planner,
            &shadow_plan,
            &[virtual_tile_test_patch(id)],
            &mut sink,
        );
        assert_eq!(shadow_out, VirtualTileActiveFrame::default());
        assert_eq!(shadow_planner, before_planner, "Shadow executor cannot mutate planner");
        assert_eq!(executor.counters(), &VirtualTileActiveCounters::default());
        assert!(sink.calls.is_empty(), "Shadow never calls the virtual-surface backend");
    }

    #[test]
    fn virtual_tile_active_executor_routes_only_stable_tiles_across_full_lifecycle() {
        let id = "round56-active-lifecycle";
        let mut patch = virtual_tile_test_patch(id);
        let mut keys = virtual_tile_route_keys(id, 1);
        let mut planner = VirtualTileRoutePlanner::default();
        let mut executor = VirtualTileActiveExecutor::default();
        let mut sink = ActiveTestSink::default();

        // Frame 1: VIRTUAL_TILE_STABLE_FRAMES not reached -> flip path only.
        let first = planner.prepare_frame(VirtualTileShadowMode::Active, &[patch.clone()], &keys);
        assert!(first.ensure.is_empty());
        let out1 = executor.execute_active_frame(&mut planner, &first, &[patch.clone()], &mut sink);
        assert!(!out1.skips_swapchain(id));
        assert!(sink.calls.is_empty(), "unstable candidate must not touch backend");

        // Frame 2: stable -> ensure, initial paint, and SetOffset position.
        let second = planner.prepare_frame(VirtualTileShadowMode::Active, &[patch.clone()], &keys);
        assert_eq!(second.ensure.len(), 1);
        let out2 = executor.execute_active_frame(&mut planner, &second, &[patch.clone()], &mut sink);
        assert!(out2.routes_virtual(id));
        assert_eq!(out2.fallback, Vec::<String>::new());
        assert_eq!(sink.calls, vec![
            format!("ensure:{id}:256x128"),
            format!("update:{id}:1"),
            format!("position:{id}"),
        ]);

        // Frame 3: unchanged admitted tile stays virtual with no duplicate update.
        let before = sink.calls.len();
        let third = planner.prepare_frame(VirtualTileShadowMode::Active, &[patch.clone()], &keys);
        assert!(third.ensure.is_empty() && third.update.is_empty());
        let out3 = executor.execute_active_frame(&mut planner, &third, &[patch.clone()], &mut sink);
        assert!(out3.routes_virtual(id));
        assert_eq!(&sink.calls[before..], &[format!("position:{id}")]);

        // Content key change -> one in-place update, no ensure.
        keys = virtual_tile_route_keys(id, 2);
        let changed = planner.prepare_frame(VirtualTileShadowMode::Active, &[patch.clone()], &keys);
        assert_eq!(changed.update.len(), 1);
        let before = sink.calls.len();
        let out4 = executor.execute_active_frame(&mut planner, &changed, &[patch.clone()], &mut sink);
        assert!(out4.routes_virtual(id));
        assert_eq!(&sink.calls[before..], &[format!("update:{id}:2"), format!("position:{id}")]);

        // Live but ineligible -> hide, trim hidden pixels, and immediately use flip path.
        patch.ephemeral = true;
        let hidden = planner.prepare_frame(VirtualTileShadowMode::Active, &[patch.clone()], &keys);
        assert_eq!(hidden.hide, vec![id.to_string()]);
        let before = sink.calls.len();
        let out5 = executor.execute_active_frame(&mut planner, &hidden, &[patch.clone()], &mut sink);
        assert!(!out5.skips_swapchain(id), "hidden tile's patch must draw via swapchain");
        assert_eq!(&sink.calls[before..], &[format!("visible:{id}:false"), "trim".to_string()]);
        assert_eq!(executor.counters().hidden, 1);
        assert_eq!(executor.counters().trimmed, 1);

        // Eligible again -> restore visibility, repaint, and return to virtual path.
        patch.ephemeral = false;
        let restored = planner.prepare_frame(VirtualTileShadowMode::Active, &[patch.clone()], &keys);
        assert_eq!(restored.restore, vec![id.to_string()]);
        let before = sink.calls.len();
        let out6 = executor.execute_active_frame(&mut planner, &restored, &[patch.clone()], &mut sink);
        assert!(out6.routes_virtual(id));
        assert_eq!(&sink.calls[before..], &[
            format!("visible:{id}:true"),
            format!("update:{id}:2"),
            format!("position:{id}"),
        ]);

        // Missing patch -> retire exactly once; no routed state leaks.
        let gone = planner.prepare_frame(VirtualTileShadowMode::Active, &[], &keys);
        assert_eq!(gone.retire, vec![id.to_string()]);
        let before = sink.calls.len();
        let out7 = executor.execute_active_frame(&mut planner, &gone, &[], &mut sink);
        assert!(!out7.skips_swapchain(id));
        assert_eq!(&sink.calls[before..], &[format!("retire:{id}")]);
        assert_eq!(executor.counters().ensured, 1);
        assert_eq!(executor.counters().updated, 3);
        assert_eq!(executor.counters().restored, 1);
        assert_eq!(executor.counters().hidden, 1);
        assert_eq!(executor.counters().retired, 1);
        assert_eq!(executor.counters().fallback_unsupported, 0);
        assert_eq!(executor.counters().fallback_backend_error, 0);
    }

    #[test]
    fn virtual_tile_active_executor_rejects_unsupported_kind_before_backend_paint() {
        let id = "round56-active-unsupported";
        let patch = virtual_tile_test_patch(id);
        let keys = virtual_tile_route_keys(id, 1);
        let mut planner = VirtualTileRoutePlanner::default();
        let mut executor = VirtualTileActiveExecutor::default();
        let mut sink = ActiveTestSink::default();

        let _ = planner.prepare_frame(VirtualTileShadowMode::Active, &[patch.clone()], &keys);
        let stable = planner.prepare_frame(VirtualTileShadowMode::Active, &[patch.clone()], &keys);
        let entry = stable.ensure[0].clone();
        let _ = executor.execute_active_frame(&mut planner, &stable, &[patch.clone()], &mut sink);
        assert!(planner.is_routed(id));

        // Force an unsupported rich kind into an update plan while the planner
        // still has the tile admitted. The executor must not paint it; it must
        // reject the tile, retire any old visual, and signal flip fallback.
        let mut bad = patch.clone();
        bad.kind = OverlayPatchKind::Quiz;
        let bad_plan = VirtualTileRoutePlan { mode: VirtualTileShadowMode::Active, update: vec![entry], ..Default::default() };
        let before = sink.calls.len();
        let outcome = executor.execute_active_frame(&mut planner, &bad_plan, &[bad], &mut sink);
        assert_eq!(outcome.fallback, vec![id.to_string()]);
        assert!(outcome.routed.is_empty());
        assert!(!outcome.skips_swapchain(id), "failed virtual route must be drawn by flip path");
        assert_eq!(&sink.calls[before..], &[format!("retire:{id}")]);
        assert!(!planner.is_routed(id));
        assert_eq!(executor.counters().fallback_unsupported, 1);
        assert_eq!(executor.counters().fallback_backend_error, 0);
        assert_eq!(executor.counters().fallback, 1);

        // The normal planner also detects a formerly admitted stable tile
        // becoming a rich kind: it hides the tile and marks passthrough; the
        // executor hides it and records the unsupported fail-open decision.
        let id2 = "round56-active-kind-transition";
        let mut patch2 = virtual_tile_test_patch(id2);
        let keys2 = virtual_tile_route_keys(id2, 1);
        let mut planner2 = VirtualTileRoutePlanner::default();
        let mut executor2 = VirtualTileActiveExecutor::default();
        let mut sink2 = ActiveTestSink::default();
        let _ = planner2.prepare_frame(VirtualTileShadowMode::Active, &[patch2.clone()], &keys2);
        let stable2 = planner2.prepare_frame(VirtualTileShadowMode::Active, &[patch2.clone()], &keys2);
        let _ = executor2.execute_active_frame(&mut planner2, &stable2, &[patch2.clone()], &mut sink2);
        patch2.kind = OverlayPatchKind::Quiz;
        let hidden = planner2.prepare_frame(VirtualTileShadowMode::Active, &[patch2.clone()], &keys2);
        assert_eq!(hidden.hide, vec![id2.to_string()]);
        assert_eq!(hidden.passthrough, vec![id2.to_string()]);
        let outcome = executor2.execute_active_frame(&mut planner2, &hidden, &[patch2.clone()], &mut sink2);
        assert_eq!(outcome.fallback, vec![id2.to_string()]);
        assert!(!outcome.skips_swapchain(id2));
        assert_eq!(executor2.counters().fallback_unsupported, 1);
        assert_eq!(executor2.counters().fallback, 1);
    }

    #[test]
    fn virtual_tile_active_executor_backend_errors_fail_open_and_never_double_draw() {
        let id = "round56-active-ensure-error";
        let patch = virtual_tile_test_patch(id);
        let keys = virtual_tile_route_keys(id, 1);
        let mut planner = VirtualTileRoutePlanner::default();
        let mut executor = VirtualTileActiveExecutor::default();
        let mut sink = ActiveTestSink { fail_ensure: true, ..Default::default() };
        let _ = planner.prepare_frame(VirtualTileShadowMode::Active, &[patch.clone()], &keys);
        let stable = planner.prepare_frame(VirtualTileShadowMode::Active, &[patch.clone()], &keys);
        assert_eq!(stable.ensure.len(), 1);
        let outcome = executor.execute_active_frame(&mut planner, &stable, &[patch.clone()], &mut sink);
        assert_eq!(outcome.fallback, vec![id.to_string()]);
        assert!(outcome.blocked.is_empty());
        assert!(!outcome.skips_swapchain(id));
        assert_eq!(sink.calls, vec![format!("ensure:{id}:256x128"), format!("retire:{id}")]);
        assert!(!planner.is_routed(id));
        assert_eq!(executor.counters().fallback_backend_error, 1);
        assert_eq!(executor.counters().fallback, 1);

        // Update error on an admitted tile: cleanup retire succeeds -> exactly
        // one path is taken next (fallback true, virtual skip false).
        let id2 = "round56-active-update-error";
        let patch2 = virtual_tile_test_patch(id2);
        let mut keys2 = virtual_tile_route_keys(id2, 1);
        let mut planner2 = VirtualTileRoutePlanner::default();
        let mut executor2 = VirtualTileActiveExecutor::default();
        let mut sink2 = ActiveTestSink::default();
        let _ = planner2.prepare_frame(VirtualTileShadowMode::Active, &[patch2.clone()], &keys2);
        let stable2 = planner2.prepare_frame(VirtualTileShadowMode::Active, &[patch2.clone()], &keys2);
        let first_out = executor2.execute_active_frame(&mut planner2, &stable2, &[patch2.clone()], &mut sink2);
        assert!(first_out.routes_virtual(id2));

        sink2.fail_update = true;
        let before = sink2.calls.len();
        keys2 = virtual_tile_route_keys(id2, 2);
        let changed = planner2.prepare_frame(VirtualTileShadowMode::Active, &[patch2.clone()], &keys2);
        let failed = executor2.execute_active_frame(&mut planner2, &changed, &[patch2.clone()], &mut sink2);
        assert_eq!(failed.fallback, vec![id2.to_string()]);
        assert!(failed.routed.is_empty());
        assert!(!failed.skips_swapchain(id2), "flip path owns failed tile; no double draw");
        assert_eq!(&sink2.calls[before..], &[format!("update:{id2}:2"), format!("retire:{id2}")]);
        assert!(!planner2.is_routed(id2));
        assert_eq!(executor2.counters().fallback_backend_error, 1);

        // If cleanup itself fails while a stale tile remains, the tile is
        // withheld from both paths (blocked), never double-drawn.
        let id3 = "round56-active-blocked";
        let patch3 = virtual_tile_test_patch(id3);
        let mut keys3 = virtual_tile_route_keys(id3, 1);
        let mut planner3 = VirtualTileRoutePlanner::default();
        let mut executor3 = VirtualTileActiveExecutor::default();
        let mut sink3 = ActiveTestSink::default();
        let _ = planner3.prepare_frame(VirtualTileShadowMode::Active, &[patch3.clone()], &keys3);
        let stable3 = planner3.prepare_frame(VirtualTileShadowMode::Active, &[patch3.clone()], &keys3);
        let _ = executor3.execute_active_frame(&mut planner3, &stable3, &[patch3.clone()], &mut sink3);
        sink3.fail_update = true;
        sink3.fail_retire = true;
        keys3 = virtual_tile_route_keys(id3, 2);
        let broken = planner3.prepare_frame(VirtualTileShadowMode::Active, &[patch3.clone()], &keys3);
        let blocked = executor3.execute_active_frame(&mut planner3, &broken, &[patch3.clone()], &mut sink3);
        assert!(blocked.routed.is_empty());
        assert!(blocked.fallback.is_empty(), "blocked tile is not handed to flip path");
        assert_eq!(blocked.blocked, vec![id3.to_string()]);
        assert!(blocked.skips_swapchain(id3), "stale visible tile is withheld, no double draw");
        assert!(!planner3.is_routed(id3));
        assert_eq!(executor3.pending_retire_len(), 1);
        assert_eq!(executor3.counters().fallback_blocked, 1);
    }

    #[test]
    fn glint_translation_fast_path_requires_mounted_frame_after_hide() {
        // A hidden glint clears SetContent(None) + glint_frame_key but leaves
        // glint_surface_key and glint_swapchain parked for reuse. The next same-size
        // calibration point must not take the move-only fast path in that state.
        assert!(glint_translation_fast_path_allowed(true, true, true));
        assert!(!glint_translation_fast_path_allowed(false, true, true));
        assert!(!glint_translation_fast_path_allowed(true, false, true));
        assert!(!glint_translation_fast_path_allowed(true, true, false));
        assert!(!glint_translation_fast_path_allowed(true, false, false));
    }

    #[test]
    fn p3_awakening_wave_enforces_4_to_6_ring_bands_stagger_and_1_frame_nack_dissolve() {
        // Strictly reject <4 (no single-surface fake stagger) and >6 rings.
        assert!(build_awakening_wave_plan(1, 1500.0, 0.045, 0.36).is_err());
        assert!(build_awakening_wave_plan(3, 1500.0, 0.045, 0.36).is_err());
        assert!(build_awakening_wave_plan(7, 1500.0, 0.045, 0.36).is_err());
        assert!(build_awakening_wave_plan(5, 0.0, 0.045, 0.36).is_err());
        assert!(build_awakening_wave_plan(5, f32::NAN, 0.045, 0.36).is_err());
        assert!(build_awakening_wave_plan(5, 1500.0, -0.01, 0.36).is_err());
        assert!(build_awakening_wave_plan(5, AWAKENING_WAVE_MAX_RADIUS_PX + 1.0, 0.045, 0.36).is_err());

        for count in AWAKENING_MIN_RINGS..=AWAKENING_MAX_RINGS {
            let plan = build_awakening_wave_plan(count, 1500.0, 0.045, 0.36).unwrap();
            assert_eq!(plan.len(), count);
            // The single shared texture is an annulus: every ring (including ring 0)
            // must stay an annulus at the same inner/outer ratio.
            assert!(plan[0].inner_radius_px > 0.0, "shared annulus texture keeps a real hole");
            assert!((plan[0].inner_radius_px - plan[0].outer_radius_px * AWAKENING_RING_INNER_RATIO).abs() < 1e-3);
            assert!((plan[count - 1].outer_radius_px - 1500.0).abs() < 1e-3);
            for i in 0..count {
                assert!(plan[i].outer_radius_px > plan[i].inner_radius_px);
                assert!((plan[i].inner_radius_px - plan[i].outer_radius_px * AWAKENING_RING_INNER_RATIO).abs() < 1e-2);
                assert!(plan[i].peak_opacity > 0.0 && plan[i].peak_opacity <= 1.0);
                if i > 0 {
                    assert!((plan[i].inner_radius_px - plan[i - 1].outer_radius_px).abs() < 1e-2);
                    assert!(plan[i].delay_s > plan[i - 1].delay_s, "each ring must stagger strictly later");
                }
            }
        }

        // Controller triggers with root_opacity=1.0 and dissolves in 1 frame on input.nack.
        let mut ctrl = AwakeningWaveController::new(AWAKENING_DEFAULT_RINGS);
        assert!(!ctrl.is_active());
        assert_eq!(ctrl.root_opacity(), 0.0);
        let gen1 = ctrl.trigger(1500.0, 0.045, 0.36).unwrap();
        assert_eq!(gen1, 1);
        assert!(ctrl.is_active());
        assert_eq!(ctrl.root_opacity(), 1.0);
        assert_eq!(ctrl.rings().len(), AWAKENING_DEFAULT_RINGS);
        assert!(ctrl.total_duration_ms() > 0);

        // input.nack immediately snaps root Visual opacity to 0.0 (1-frame dissolve).
        assert!(ctrl.dissolve_on_input_nack());
        assert!(!ctrl.is_active());
        assert_eq!(ctrl.root_opacity(), 0.0);
        // Ring 0..n animation beginOffset values must be strictly increasing (no duplicate 0.0 on ring 0).
        let plan = build_awakening_wave_plan(AWAKENING_DEFAULT_RINGS, 1500.0, 0.045, 0.36).unwrap();
        for (i, ring) in plan.iter().enumerate() {
            let (segs, end_offset) = awakening_ring_segments(
                f64::from(ring.delay_s),
                ring.fade_in_s,
                ring.hold_s,
                ring.fade_out_s,
                ring.peak_opacity,
            );
            assert_eq!(segs.len(), if i == 0 { 3 } else { 4 }, "ring {i} segment count");
            for pair in segs.windows(2) {
                assert!(
                    pair[1].begin_offset > pair[0].begin_offset,
                    "ring {i} offsets must be strictly increasing: {} -> {}",
                    pair[0].begin_offset,
                    pair[1].begin_offset
                );
            }
            assert!(
                end_offset > segs.last().unwrap().begin_offset,
                "ring {i} end_offset must exceed last segment begin_offset"
            );
        }
        // Second nack is a safe idempotent no-op.
        assert!(!ctrl.dissolve_on_input_nack());
    }

    #[test]
    fn p3_shared_ring_texture_keeps_scale_offset_math_and_4mib_budget() {
        let center = (640.0f32, 360.0f32);
        let texture = AwakeningRingTextureSpec::shared();
        assert_eq!(texture.dimension_px, 512);
        assert_eq!(
            u64::from(texture.dimension_px) * u64::from(texture.dimension_px) * 4,
            texture.bytes()
        );
        assert_eq!(texture.bytes(), AWAKENING_RING_TEXTURE_BYTES);
        assert_eq!(AWAKENING_RING_TEXTURE_BYTES, 1_048_576, "one 512x512 BGRA surface = 1 MiB");
        assert!(AWAKENING_RING_TEXTURE_BYTES <= AWAKENING_RING_TEXTURE_BUDGET_BYTES);
        assert!(AWAKENING_RING_TEXTURE_BUDGET_BYTES <= 4 * 1024 * 1024);
        println!(
            "awakening shared ring texture budget: {} bytes ({:.2} MiB) <= {} bytes ({:.2} MiB)",
            AWAKENING_RING_TEXTURE_BYTES,
            AWAKENING_RING_TEXTURE_BYTES as f64 / (1024.0 * 1024.0),
            AWAKENING_RING_TEXTURE_BUDGET_BYTES,
            AWAKENING_RING_TEXTURE_BUDGET_BYTES as f64 / (1024.0 * 1024.0),
        );
        assert!(texture.local_center_px > texture.outer_radius_px);
        assert!(texture.outer_radius_px - texture.inner_radius_px > 1.0);
        assert_eq!(texture.local_center_px, 256.0);

        for count in AWAKENING_MIN_RINGS..=AWAKENING_MAX_RINGS {
            let plan = build_awakening_wave_plan(count, 1500.0, 0.045, 0.36).unwrap();
            let placements = build_awakening_ring_placements(&plan, center.0, center.1).unwrap();
            assert_eq!(placements.len(), count);
            for (i, (ring, placement)) in plan.iter().zip(&placements).enumerate() {
                assert_eq!(placement.ring_index, i);
                let expected_scale = ring.outer_radius_px / texture.outer_radius_px;
                assert!((placement.scale - expected_scale).abs() < 1e-4);
                // DComp applies the scale about the texture centre after OffsetX/Y.
                // Therefore offset = (wave_center - local_center) / scale.
                let expected_offset_x = (center.0 - texture.local_center_px) / placement.scale;
                let expected_offset_y = (center.1 - texture.local_center_px) / placement.scale;
                assert!((placement.offset_x - expected_offset_x).abs() < 1e-3);
                assert!((placement.offset_y - expected_offset_y).abs() < 1e-3);
                // The texture centre maps to the wave centre after offset-then-scale.
                let mapped_center = awakening_texture_point_to_overlay(
                    placement,
                    texture.local_center_px,
                    texture.local_center_px,
                );
                assert!((mapped_center.0 - center.0).abs() < 1e-3);
                assert!((mapped_center.1 - center.1).abs() < 1e-3);
                // The shared outer ring edge maps exactly to ring.outer_radius_px.
                let mapped_outer = awakening_texture_point_to_overlay(
                    placement,
                    texture.local_center_px + texture.outer_radius_px,
                    texture.local_center_px,
                );
                assert!((mapped_outer.0 - (center.0 + ring.outer_radius_px)).abs() < 1e-2);
                assert!((mapped_outer.1 - center.1).abs() < 1e-2);
                assert!((placement.outer_radius_px - ring.outer_radius_px).abs() < 1e-3);
                assert!((placement.inner_radius_px - ring.inner_radius_px).abs() < 1e-3);
            }
            assert!(placements.windows(2).all(|pair| pair[0].scale < pair[1].scale));
            // One shared texture for the whole wave. Old per-ring full-diameter
            // surfaces needed 75.7 MiB for 5 rings at 1500 px.
            let total_bytes: u64 = texture.bytes();
            assert_eq!(total_bytes, AWAKENING_RING_TEXTURE_BYTES);
            assert!(
                total_bytes <= AWAKENING_RING_TEXTURE_BUDGET_BYTES,
                "shared texture stays within the 4 MiB budget: {total_bytes}"
            );
        }
        assert!(build_awakening_ring_placements(
            &build_awakening_wave_plan(AWAKENING_DEFAULT_RINGS, 1500.0, 0.045, 0.36).unwrap(),
            f32::NAN,
            0.0
        ).is_err());
        let mut oversized = build_awakening_wave_plan(AWAKENING_DEFAULT_RINGS, 1500.0, 0.045, 0.36).unwrap();
        for ring in &mut oversized {
            ring.outer_radius_px = AWAKENING_WAVE_MAX_RADIUS_PX + 1.0;
            ring.inner_radius_px = ring.outer_radius_px * AWAKENING_RING_INNER_RATIO;
        }
        assert!(build_awakening_ring_placements(&oversized, center.0, center.1).is_err(),
            "oversized scale requests fail before allocation");
    }

    /// Regression contract for the Win11 E_NOINTERFACE bug: DCompositionCreateDevice3's
    /// iid must be a documented interface (IDCompositionDevice), not
    /// IDCompositionDevice3; and a Device2-capable creator must be tried before the
    /// legacy DCompositionCreateDevice fallback (that object lacks Device2). When a
    /// real D3D11 device is available, the chosen creator must also expose Device2.
    #[test]
    fn dcomp_device_creation_uses_documented_iid_and_exposes_device2() {
        let src = include_str!("overlay_dcomp.rs");
        let wrong_iid = ["DCompositionCreateDevice3::<_, ", "IDCompositionDevice3>"].concat();
        assert!(
            !src.contains(&wrong_iid),
            "DCompositionCreateDevice3 must not be asked for the undocumented Device3 IID"
        );
        let p3 = src
            .find("DCompositionCreateDevice3::<_, IDCompositionDevice>(d3d_unknown)")
            .expect("Device3 creator must request the documented IDCompositionDevice IID");
        let p2 = src
            .find("DCompositionCreateDevice2::<_, IDCompositionDevice>(d3d_unknown)")
            .expect("a Device2-capable creator must be in the fallback ladder");
        let legacy = src
            .find("let legacy: IDCompositionDevice = DCompositionCreateDevice(dxgi_device)")
            .expect("legacy creator fallback must remain");
        assert!(p3 < p2 && p2 < legacy, "Device3 -> Device2 -> legacy fallback order");

        // Real-machine probe: gracefully skip if D3D11 desktop is unavailable (CI
        // headless); on this Win11 laptop it must pass after the fix.
        let mut d3d: Option<ID3D11Device> = None;
        for driver in [
            D3D_DRIVER_TYPE_HARDWARE,
            windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_WARP,
        ] {
            let mut candidate: Option<ID3D11Device> = None;
            let created = unsafe {
                D3D11CreateDevice(
                    None,
                    driver,
                    windows::Win32::Foundation::HMODULE::default(),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    None,
                    D3D11_SDK_VERSION,
                    Some(&mut candidate),
                    None,
                    None,
                )
            };
            if created.is_ok() && candidate.is_some() {
                d3d = candidate;
                break;
            }
        }
        let Some(d3d) = d3d else {
            eprintln!("skipped: D3D11 device unavailable on this test host");
            return;
        };
        let unknown: windows::core::IUnknown = d3d.cast().unwrap();
        let dxgi: IDXGIDevice = d3d.cast().unwrap();
        let Some((device, _device3)) = (unsafe { create_composition_device(&dxgi, &unknown) }) else {
            eprintln!("skipped: DirectComposition device unavailable on this test host");
            return;
        };
        assert!(
            device.cast::<IDCompositionDevice2>().is_ok(),
            "DirectComposition device creator must expose IDCompositionDevice2"
        );
    }
}

// ---- #374 P-3: Concentric 4-6 ring DComp awakening wave & 1-frame input.nack dissolve ----

/// Minimum concentric ring-band DComp Visuals (single-surface fake stagger is forbidden).
pub const AWAKENING_MIN_RINGS: usize = 4;
/// Maximum concentric ring-band DComp Visuals.
pub const AWAKENING_MAX_RINGS: usize = 6;
/// Default ring count (5 concentric bands).
pub const AWAKENING_DEFAULT_RINGS: usize = 5;
/// #374 P-3 slim: one reusable antialiased ring texture replaces the old 4-6
/// per-ring full-diameter virtual surfaces (5 rings at 1500 px ~75.7 MiB).
pub const AWAKENING_RING_TEXTURE_DIM_PX: u32 = 512;
/// Transparent margin (px) around the ring inside its texture so the
/// antialiased outer edge is never clipped when DComp scales it up.
pub const AWAKENING_RING_TEXTURE_PADDING_PX: u32 = 8;
/// Thickness ratio of the shared ring: inner radius = outer radius * this.
pub const AWAKENING_RING_INNER_RATIO: f32 = 0.72;
/// Shared texture centre and base annulus radii, in texture-local pixels.
pub const AWAKENING_RING_TEXTURE_CENTER_PX: f32 = AWAKENING_RING_TEXTURE_DIM_PX as f32 * 0.5;
pub const AWAKENING_RING_TEXTURE_OUTER_RADIUS_PX: f32 =
    AWAKENING_RING_TEXTURE_CENTER_PX - AWAKENING_RING_TEXTURE_PADDING_PX as f32;
pub const AWAKENING_RING_TEXTURE_INNER_RADIUS_PX: f32 =
    AWAKENING_RING_TEXTURE_OUTER_RADIUS_PX * AWAKENING_RING_INNER_RATIO;
/// One 512x512 premultiplied BGRA shared surface = 1 MiB; the hard budget is
/// 4 MiB. The old per-ring virtual surfaces allocated 64.5-86.9 MiB at 1500 px.
pub const AWAKENING_RING_TEXTURE_BYTES: u64 =
    AWAKENING_RING_TEXTURE_DIM_PX as u64 * AWAKENING_RING_TEXTURE_DIM_PX as u64 * 4;
pub const AWAKENING_RING_TEXTURE_BUDGET_BYTES: u64 = 4 * 1024 * 1024;
/// Maximum accepted wave radius. Larger values fail before any DComp call.
pub const AWAKENING_WAVE_MAX_RADIUS_PX: f32 = 4096.0;
/// RPC defaults for the production wake-up wave (1500 px, 45 ms stagger,
/// 360 ms per ring).
pub const AWAKENING_DEFAULT_MAX_RADIUS_PX: f32 = 1500.0;
pub const AWAKENING_DEFAULT_STAGGER_S: f32 = 0.045;
pub const AWAKENING_DEFAULT_RING_DURATION_S: f32 = 0.36;
/// Warm attention accent for the ring bands. All ring visuals share the same
/// painted texture; the root effect owns the 1-frame dissolve opacity.
pub const AWAKENING_RING_RGB: [u8; 3] = [255, 235, 80];
const _: () = assert!(AWAKENING_RING_TEXTURE_BYTES <= AWAKENING_RING_TEXTURE_BUDGET_BYTES);

/// Parameters for one concentric ring-band DComp Visual with its own staggered
/// `IDCompositionAnimation` opacity curve executed entirely on the iGPU compositor.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AwakeningRingPlan {
    pub ring_index: usize,
    pub inner_radius_px: f32,
    pub outer_radius_px: f32,
    pub delay_s: f32,
    pub fade_in_s: f32,
    pub hold_s: f32,
    pub fade_out_s: f32,
    pub peak_opacity: f32,
}

/// Build a validated `4..=6` concentric ring-band awakening wave plan.
/// Rejects `<4` (no single-surface fake stagger), `>6`, and non-finite/negative params.
pub fn build_awakening_wave_plan(
    ring_count: usize,
    max_radius_px: f32,
    stagger_s: f32,
    ring_duration_s: f32,
) -> Result<Vec<AwakeningRingPlan>, &'static str> {
    if !(AWAKENING_MIN_RINGS..=AWAKENING_MAX_RINGS).contains(&ring_count) {
        return Err("awakening wave requires 4..=6 distinct ring-band DComp Visuals");
    }
    if !max_radius_px.is_finite() || max_radius_px <= 0.0 {
        return Err("max_radius_px must be finite and positive");
    }
    if max_radius_px > AWAKENING_WAVE_MAX_RADIUS_PX {
        return Err("max_radius_px exceeds AWAKENING_WAVE_MAX_RADIUS_PX");
    }
    if !stagger_s.is_finite() || stagger_s <= 0.0 {
        return Err("stagger_s must be finite and positive");
    }
    if !ring_duration_s.is_finite() || ring_duration_s <= 0.0 {
        return Err("ring_duration_s must be finite and positive");
    }

    let fade_in_s = ring_duration_s * 0.25;
    let hold_s = ring_duration_s * 0.25;
    let fade_out_s = ring_duration_s * 0.50;
    let mut rings = Vec::with_capacity(ring_count);
    for i in 0..ring_count {
        // Geometric band radii: outer[i] = max * ratio^(n-1-i), so
        // inner[i] = outer[i] * ratio == outer[i-1]. The 4-6 concentric
        // bands tile exactly while every ring reuses the one fixed-ratio
        // annulus texture via a DComp scale transform (no per-ring surface).
        let outer_radius_px = max_radius_px
            * AWAKENING_RING_INNER_RATIO.powi((ring_count - 1 - i) as i32);
        let inner_radius_px = outer_radius_px * AWAKENING_RING_INNER_RATIO;
        let falloff = 1.0 - (i as f32 / ring_count as f32) * 0.35;
        rings.push(AwakeningRingPlan {
            ring_index: i,
            inner_radius_px,
            outer_radius_px,
            delay_s: stagger_s * i as f32,
            fade_in_s,
            hold_s,
            fade_out_s,
            peak_opacity: falloff.clamp(0.1, 1.0),
        });
    }
    Ok(rings)
}

/// Pure state controller for the concentric awakening wave & 1-frame `input.nack` dissolve.
#[derive(Debug, Clone)]
pub struct AwakeningWaveController {
    ring_count: usize,
    active: bool,
    root_opacity: f32,
    generation: u64,
    rings: Vec<AwakeningRingPlan>,
}

impl AwakeningWaveController {
    pub fn new(ring_count: usize) -> Self {
        Self {
            ring_count: ring_count.clamp(AWAKENING_MIN_RINGS, AWAKENING_MAX_RINGS),
            active: false,
            root_opacity: 0.0,
            generation: 0,
            rings: Vec::new(),
        }
    }

    pub fn is_active(&self) -> bool {
        self.active
    }

    pub fn root_opacity(&self) -> f32 {
        self.root_opacity
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn rings(&self) -> &[AwakeningRingPlan] {
        &self.rings
    }

    /// Wall-clock span of the slowest ring's full opacity curve, used to bound
    /// the temporary window region and the status snapshot.
    pub fn total_duration_ms(&self) -> u64 {
        let total_s = self
            .rings
            .iter()
            .map(|ring| ring.delay_s + ring.fade_in_s + ring.hold_s + ring.fade_out_s)
            .fold(0.0f32, f32::max);
        if total_s.is_finite() && total_s > 0.0 {
            (total_s * 1000.0).ceil() as u64
        } else {
            0
        }
    }

    pub fn trigger(
        &mut self,
        max_radius_px: f32,
        stagger_s: f32,
        ring_duration_s: f32,
    ) -> Result<u64, &'static str> {
        let plan = build_awakening_wave_plan(
            self.ring_count,
            max_radius_px,
            stagger_s,
            ring_duration_s,
        )?;
        self.rings = plan;
        self.active = true;
        self.root_opacity = 1.0;
        self.generation = self.generation.saturating_add(1);
        Ok(self.generation)
    }

    /// Snap root Visual opacity to `0.0` so DComp dissolves all rings in 1 frame
    /// when physical input triggers `input.nack` (no background thread cancellation).
    pub fn dissolve_on_input_nack(&mut self) -> bool {
        if !self.active && self.root_opacity == 0.0 {
            return false;
        }
        self.active = false;
        self.root_opacity = 0.0;
        true
    }
}

/// Hardware DirectComposition tree holding `4..=6` distinct concentric ring-band
/// visuals under one `root_visual` + `root_effect`. Each ring owns an independent
/// `IDCompositionAnimation` opacity curve executed on the iGPU compositor
/// (zero per-frame CPU repaint; `input.nack` sets `root_effect.SetOpacity(0.0)`
/// for 1-frame dissolve).
#[derive(Clone, Copy, Debug, PartialEq)]
struct AwakeningCubicSegment {
    begin_offset: f64,
    constant: f32,
    linear: f32,
    quadratic: f32,
    cubic: f32,
}

/// Build strictly-increasing `IDCompositionAnimation::AddCubic` segments for one ring.
/// Skips the leading zero-hold segment when `t0 <= 0.0` so ring `0` never emits a
/// duplicate `beginOffset == 0.0` (which fails with `E_INVALIDARG`).
fn awakening_ring_segments(
    t0: f64,
    fade_in_s: f32,
    hold_s: f32,
    fade_out_s: f32,
    peak: f32,
) -> (Vec<AwakeningCubicSegment>, f64) {
    let t1 = t0 + f64::from(fade_in_s);
    let t2 = t1 + f64::from(hold_s);
    let t3 = t2 + f64::from(fade_out_s);
    let fade_in_slope = peak / fade_in_s.max(1e-4);
    let fade_out_slope = -peak / fade_out_s.max(1e-4);
    let mut segs = Vec::with_capacity(4);
    if t0 > 0.0 {
        segs.push(AwakeningCubicSegment {
            begin_offset: 0.0,
            constant: 0.0,
            linear: 0.0,
            quadratic: 0.0,
            cubic: 0.0,
        });
    }
    segs.push(AwakeningCubicSegment {
        begin_offset: t0,
        constant: 0.0,
        linear: fade_in_slope,
        quadratic: 0.0,
        cubic: 0.0,
    });
    segs.push(AwakeningCubicSegment {
        begin_offset: t1,
        constant: peak,
        linear: 0.0,
        quadratic: 0.0,
        cubic: 0.0,
    });
    segs.push(AwakeningCubicSegment {
        begin_offset: t2,
        constant: peak,
        linear: fade_out_slope,
        quadratic: 0.0,
        cubic: 0.0,
    });
    (segs, t3)
}

/// Geometry of the single shared, antialiased ring texture. Every ring visual
/// binds this same 512x512 premultiplied BGRA surface; only its DComp scale
/// transform differs per ring (4-6 concentric bands never allocate per-ring
/// full-diameter surfaces again).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AwakeningRingTextureSpec {
    pub dimension_px: u32,
    pub local_center_px: f32,
    pub outer_radius_px: f32,
    pub inner_radius_px: f32,
}

impl AwakeningRingTextureSpec {
    pub fn shared() -> Self {
        Self {
            dimension_px: AWAKENING_RING_TEXTURE_DIM_PX,
            local_center_px: AWAKENING_RING_TEXTURE_CENTER_PX,
            outer_radius_px: AWAKENING_RING_TEXTURE_OUTER_RADIUS_PX,
            inner_radius_px: AWAKENING_RING_TEXTURE_INNER_RADIUS_PX,
        }
    }

    /// Premultiplied BGRA byte count of this one texture (512x512x4 = 1 MiB).
    pub fn bytes(&self) -> u64 {
        u64::from(self.dimension_px) * u64::from(self.dimension_px) * 4
    }

    pub fn stroke_width_px(&self) -> f32 {
        self.outer_radius_px - self.inner_radius_px
    }

    pub fn ellipse_radius_px(&self) -> f32 {
        (self.outer_radius_px + self.inner_radius_px) * 0.5
    }
}

/// Per-ring DComp `IDCompositionScaleTransform` + visual offset placement.
///
/// DComp applies the visual's `Transform` AFTER `OffsetX`/`OffsetY`. With
/// `scale = ring.outer_radius_px / shared_texture.outer_radius_px` and
/// `offset = (wave_center - local_center) / scale`, a texture-local point p
/// maps to `wave_center + scale * (p - local_center)`: the shared texture's
/// centre lands on the wave centre and its outer ring edge lands exactly on
/// `wave_center +/- ring.outer_radius_px`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AwakeningRingPlacement {
    pub ring_index: usize,
    pub scale: f32,
    pub offset_x: f32,
    pub offset_y: f32,
    pub outer_radius_px: f32,
    pub inner_radius_px: f32,
}

/// Convert a validated geometric ring plan into per-ring scale/offset
/// placements for the ONE shared ring texture. The fixed annulus ratio means
/// a plan whose band ratios differ cannot be represented and fails closed
/// before any DComp call touches the compositor tree.
pub fn build_awakening_ring_placements(
    plan: &[AwakeningRingPlan],
    center_x: f32,
    center_y: f32,
) -> Result<Vec<AwakeningRingPlacement>, &'static str> {
    if !center_x.is_finite() || !center_y.is_finite() {
        return Err("awakening wave center must be finite");
    }
    if plan.is_empty() {
        return Err("awakening wave ring plan is empty");
    }
    let texture = AwakeningRingTextureSpec::shared();
    let mut placements = Vec::with_capacity(plan.len());
    for ring in plan {
        let outer = ring.outer_radius_px;
        let inner = ring.inner_radius_px;
        if !outer.is_finite()
            || !inner.is_finite()
            || outer <= 0.0
            || inner < 0.0
            || inner >= outer
        {
            return Err("awakening ring requires 0 <= inner < outer");
        }
        if outer > AWAKENING_WAVE_MAX_RADIUS_PX {
            return Err("awakening ring outer radius exceeds max texture scale");
        }
        let expected_inner = outer * AWAKENING_RING_INNER_RATIO;
        if (inner - expected_inner).abs() > 1e-2 {
            return Err("awakening ring plan must use the shared annulus ratio");
        }
        let scale = outer / texture.outer_radius_px;
        if !scale.is_finite() || scale <= 0.0 {
            return Err("awakening ring scale must be finite and positive");
        }
        let offset_x = (center_x - texture.local_center_px) / scale;
        let offset_y = (center_y - texture.local_center_px) / scale;
        if !offset_x.is_finite() || !offset_y.is_finite() {
            return Err("awakening ring offset must be finite");
        }
        placements.push(AwakeningRingPlacement {
            ring_index: ring.ring_index,
            scale,
            offset_x,
            offset_y,
            outer_radius_px: outer,
            inner_radius_px: inner,
        });
    }
    Ok(placements)
}

/// Map a texture-local point through the exact offset-then-scale transform
/// programmed into DComp (scale centred on `AWAKENING_RING_TEXTURE_CENTER_PX`).
/// Shared by the unit tests so the scale/offset math is asserted, not implied.
pub fn awakening_texture_point_to_overlay(
    placement: &AwakeningRingPlacement,
    local_x: f32,
    local_y: f32,
) -> (f32, f32) {
    let c = AWAKENING_RING_TEXTURE_CENTER_PX;
    let scaled = |local: f32, offset: f32| c + placement.scale * (local + offset - c);
    (scaled(local_x, placement.offset_x), scaled(local_y, placement.offset_y))
}

/// Paint the ONE shared ring once (antialiased D2D ellipse stroke) into a
/// 512x512 premultiplied DComp surface. All ring visuals bind this surface;
/// their compositor-side transforms/opacity animations do the rest, so there
/// is no per-frame CPU repaint.
unsafe fn paint_awakening_ring_texture(
    surface: &IDCompositionSurface,
    spec: &AwakeningRingTextureSpec,
) -> Result<(), String> {
    let update = RECT {
        left: 0,
        top: 0,
        right: spec.dimension_px as i32,
        bottom: spec.dimension_px as i32,
    };
    let mut offset = POINT::default();
    let dxgi_surface: IDXGISurface = surface
        .BeginDraw(Some(&update as *const RECT), &mut offset)
        .map_err(|e| format!("awakening ring texture BeginDraw failed: {e}"))?;
    let drawn = (|| -> windows::core::Result<()> {
        let context = D2D1CreateDeviceContext(&dxgi_surface, None)?;
        context.SetDpi(96.0, 96.0);
        context.SetTransform(&windows_numerics::Matrix3x2::translation(
            -(offset.x as f32),
            -(offset.y as f32),
        ));
        context.BeginDraw();
        context.Clear(Some(&D2D1_COLOR_F { r: 0.0, g: 0.0, b: 0.0, a: 0.0 }));
        let color = D2D1_COLOR_F {
            r: f32::from(AWAKENING_RING_RGB[0]) / 255.0,
            g: f32::from(AWAKENING_RING_RGB[1]) / 255.0,
            b: f32::from(AWAKENING_RING_RGB[2]) / 255.0,
            a: 1.0,
        };
        let brush = context.CreateSolidColorBrush(&color, None)?;
        let ellipse = D2D1_ELLIPSE {
            point: Vector2 {
                x: spec.local_center_px,
                y: spec.local_center_px,
            },
            radiusX: spec.ellipse_radius_px(),
            radiusY: spec.ellipse_radius_px(),
        };
        context.DrawEllipse(&ellipse, &brush, spec.stroke_width_px(), None);
        context.EndDraw(None, None)?;
        Ok(())
    })();
    let ended = surface.EndDraw();
    drawn.map_err(|e| format!("awakening ring texture D2D paint failed: {e}"))?;
    ended.map_err(|e| format!("awakening ring texture EndDraw failed: {e}"))?;
    Ok(())
}

/// Snapshot of the DComp awakening wave exposed to the controlled IPC RPC. The
/// texture byte fields are the structural output that pins the slimmed budget
/// (512x512x4 = 1,048,576 bytes <= 4 MiB).
#[derive(Clone, Debug, PartialEq)]
pub struct AwakeningWaveSnapshot {
    pub active: bool,
    pub generation: u64,
    pub ring_count: usize,
    pub center_x: f32,
    pub center_y: f32,
    pub max_radius_px: f32,
    pub texture_dim_px: u32,
    pub texture_bytes: u64,
    pub texture_budget_bytes: u64,
    pub duration_ms: u64,
    pub placements: Vec<AwakeningRingPlacement>,
}

pub struct DcompAwakeningWave {
    pub root_visual: IDCompositionVisual,
    pub root_effect: IDCompositionEffectGroup,
    /// Each child ring visual binds the SAME single ring texture; it carries no
    /// surface allocation of its own. Per-ring sizing is GPU scale transform.
    pub ring_visuals: Vec<IDCompositionVisual>,
    /// The one reusable premultiplied ring texture (512x512 = 1 MiB).
    pub ring_texture: IDCompositionSurface,
    pub ring_animations: Vec<IDCompositionAnimation>,
    /// Per-ring GPU scale transform (SetScaleX/SetScaleY about texture centre).
    pub ring_transforms: Vec<IDCompositionScaleTransform>,
    /// Per-ring scale/offset actually programmed for the current generation.
    pub placements: Vec<AwakeningRingPlacement>,
    pub center_x: f32,
    pub center_y: f32,
    pub controller: AwakeningWaveController,
}

impl DcompAwakeningWave {
    /// Allocate the root visual, `4..=6` ring visuals, one shared 512x512 ring
    /// texture, and one compositor scale transform per ring. `SetContent` binds
    /// the shared sheet (turn any HRESULT into a clear error; callers fail closed).
    pub fn new(device: &IDCompositionDevice, ring_count: usize) -> Result<Self, String> {
        if !(AWAKENING_MIN_RINGS..=AWAKENING_MAX_RINGS).contains(&ring_count) {
            return Err("awakening wave requires 4..=6 ring visuals".into());
        }
        let texture_spec = AwakeningRingTextureSpec::shared();
        unsafe {
            let root_visual = device
                .CreateVisual()
                .map_err(|e| format!("CreateVisual(root) failed: {e}"))?;
            let root_effect = device
                .CreateEffectGroup()
                .map_err(|e| format!("CreateEffectGroup(root) failed: {e}"))?;
            root_effect
                .SetOpacity2(0.0)
                .and_then(|()| root_visual.SetEffect(&root_effect))
                .map_err(|e| format!("attach root opacity failed: {e}"))?;

            let device2: IDCompositionDevice2 = device
                .cast()
                .map_err(|e| format!("awakening wave needs IDCompositionDevice2: {e}"))?;
            let ring_texture = device2
                .CreateSurface(
                    texture_spec.dimension_px,
                    texture_spec.dimension_px,
                    DXGI_FORMAT_B8G8R8A8_UNORM,
                    DXGI_ALPHA_MODE_PREMULTIPLIED,
                )
                .map_err(|e| format!("awakening shared ring texture CreateSurface failed: {e}"))?;
            paint_awakening_ring_texture(&ring_texture, &texture_spec)?;
            let content: windows::core::IUnknown = ring_texture
                .cast()
                .map_err(|e| format!("awakening shared ring texture content cast failed: {e}"))?;

            let mut ring_visuals = Vec::with_capacity(ring_count);
            let mut ring_animations = Vec::with_capacity(ring_count);
            let mut ring_transforms = Vec::with_capacity(ring_count);
            for i in 0..ring_count {
                let rv = device
                    .CreateVisual()
                    .map_err(|e| format!("CreateVisual(ring {i}) failed: {e}"))?;
                let anim = device
                    .CreateAnimation()
                    .map_err(|e| format!("CreateAnimation(ring {i}) failed: {e}"))?;
                let eff = device
                    .CreateEffectGroup()
                    .map_err(|e| format!("CreateEffectGroup(ring {i}) failed: {e}"))?;
                eff.SetOpacity2(0.0)
                    .and_then(|()| rv.SetEffect(&eff))
                    .map_err(|e| format!("ring {i} initial opacity effect failed: {e}"))?;
                rv.SetContent(&content).map_err(|e| {
                    format!("ring {i} SetContent(shared ring texture) failed: {e}")
                })?;
                let transform = device
                    .CreateScaleTransform()
                    .map_err(|e| format!("ring {i} CreateScaleTransform failed: {e}"))?;
                transform
                    .SetCenterX2(texture_spec.local_center_px)
                    .and_then(|()| transform.SetCenterY2(texture_spec.local_center_px))
                    .and_then(|()| transform.SetScaleX2(1.0))
                    .and_then(|()| transform.SetScaleY2(1.0))
                    .map_err(|e| format!("ring {i} initial scale transform failed: {e}"))?;
                let transform_ref: IDCompositionTransform = transform
                    .cast()
                    .map_err(|e| format!("ring {i} scale transform cast failed: {e}"))?;
                rv.SetTransform(&transform_ref)
                    .map_err(|e| format!("ring {i} SetTransform failed: {e}"))?;
                root_visual
                    .AddVisual(&rv, false, None)
                    .map_err(|e| format!("ring {i} AddVisual failed: {e}"))?;
                ring_visuals.push(rv);
                ring_animations.push(anim);
                ring_transforms.push(transform);
            }

            Ok(Self {
                root_visual,
                root_effect,
                ring_visuals,
                ring_texture,
                ring_animations,
                ring_transforms,
                placements: Vec::new(),
                center_x: 0.0,
                center_y: 0.0,
                controller: AwakeningWaveController::new(ring_count),
            })
        }
    }

    /// Program each ring's GPU scale/offset as the shared texture is reused
    /// for its target band. Center is set once in `new`; every trigger updates
    /// only SetScaleX2/SetScaleY2 and the visual offsets (compositor properties).
    fn apply_ring_placements(&mut self, placements: &[AwakeningRingPlacement]) -> Result<(), String> {
        if placements.len() != self.ring_visuals.len()
            || self.ring_transforms.len() != self.ring_visuals.len()
        {
            return Err("awakening ring placement count does not match ring visuals".into());
        }
        for (i, placement) in placements.iter().enumerate() {
            let transform = &self.ring_transforms[i];
            unsafe {
                transform
                    .SetScaleX2(placement.scale)
                    .and_then(|()| transform.SetScaleY2(placement.scale))
                    .and_then(|()| self.ring_visuals[i].SetOffsetX2(placement.offset_x))
                    .and_then(|()| self.ring_visuals[i].SetOffsetY2(placement.offset_y))
                    .map_err(|e| format!("ring {i} awakening scale/offset failed: {e}"))?;
            }
        }
        Ok(())
    }

    /// Program each ring's independent staggered `IDCompositionAnimation`
    /// opacity curve. All of this executes on the iGPU compositor thread.
    fn program_ring_animations(&self, device: &IDCompositionDevice) -> Result<(), String> {
        for (i, ring) in self.controller.rings().iter().enumerate() {
            let anim = &self.ring_animations[i];
            let rv = &self.ring_visuals[i];
            let (segments, end_offset) = awakening_ring_segments(
                f64::from(ring.delay_s),
                ring.fade_in_s,
                ring.hold_s,
                ring.fade_out_s,
                ring.peak_opacity,
            );
            unsafe {
                let mut res = anim.Reset();
                for seg in segments {
                    res = res.and_then(|()| {
                        anim.AddCubic(
                            seg.begin_offset,
                            seg.constant,
                            seg.linear,
                            seg.quadratic,
                            seg.cubic,
                        )
                    });
                }
                res.and_then(|()| anim.End(end_offset, 0.0))
                    .map_err(|e| format!("ring {i} animation curve failed: {e}"))?;
                let eff = device
                    .CreateEffectGroup()
                    .map_err(|e| format!("ring {i} CreateEffectGroup failed: {e}"))?;
                eff.SetOpacity(anim)
                    .and_then(|()| rv.SetEffect(&eff))
                    .map_err(|e| format!("ring {i} SetEffect failed: {e}"))?;
            }
        }
        Ok(())
    }

    /// Program each ring's independent staggered `IDCompositionAnimation` opacity
    /// curve and reveal the root visual (`SetOpacity(1.0)`). Caller calls `device.Commit()`.
    /// This root-origin overload centres the wave at `(max_radius_px, max_radius_px)`;
    /// the pipeline uses [`Self::trigger_at`] with its actual window centre.
    pub fn trigger(
        &mut self,
        device: &IDCompositionDevice,
        max_radius_px: f32,
        stagger_s: f32,
        ring_duration_s: f32,
    ) -> Result<u64, String> {
        self.trigger_at(
            device,
            max_radius_px,
            max_radius_px,
            max_radius_px,
            stagger_s,
            ring_duration_s,
        )
    }

    /// Trigger at an explicit overlay-window centre: validate the 4-6 ring plan,
    /// reuse the one shared ring texture via per-ring scale transforms, start the
    /// staggered opacity animations, then reveal the root. Any failure dissolves
    /// the root opacity to 0.0 so a partially configured wave can never show.
    pub fn trigger_at(
        &mut self,
        device: &IDCompositionDevice,
        center_x: f32,
        center_y: f32,
        max_radius_px: f32,
        stagger_s: f32,
        ring_duration_s: f32,
    ) -> Result<u64, String> {
        let gen = match self.controller.trigger(max_radius_px, stagger_s, ring_duration_s) {
            Ok(gen) => gen,
            Err(err) => {
                // A rejected plan (including a previous wave still alive) must not
                // leave the old committed root visible after a failed trigger.
                let _ = self.dissolve_on_input_nack();
                return Err(err.to_owned());
            }
        };
        let placements = match build_awakening_ring_placements(
            self.controller.rings(),
            center_x,
            center_y,
        ) {
            Ok(placements) => placements,
            Err(err) => {
                let _ = self.dissolve_on_input_nack();
                return Err(err.into());
            }
        };
        if let Err(err) = self.apply_ring_placements(&placements) {
            let _ = self.dissolve_on_input_nack();
            return Err(err);
        }
        if let Err(err) = self.program_ring_animations(device) {
            let _ = self.dissolve_on_input_nack();
            return Err(err);
        }
        if let Err(e) = unsafe { self.root_effect.SetOpacity2(1.0) } {
            let _ = self.dissolve_on_input_nack();
            return Err(format!("root SetOpacity(1.0) failed: {e}"));
        }
        self.placements = placements;
        self.center_x = center_x;
        self.center_y = center_y;
        Ok(gen)
    }

    /// Instant 1-frame dissolve on `input.nack`: sets root Visual opacity to `0.0`.
    /// Caller commits the DComp device to present the dissolve on the next VSync.
    pub fn dissolve_on_input_nack(&mut self) -> Result<bool, String> {
        if !self.controller.dissolve_on_input_nack() {
            return Ok(false);
        }
        unsafe {
            self.root_effect
                .SetOpacity2(0.0)
                .map_err(|e| format!("root dissolve SetOpacity(0.0) failed: {e}"))?;
        }
        Ok(true)
    }

    /// Structural snapshot for the controlled RPC: explicitly exposes the single
    /// texture dimension/bytes/budget plus the scale/offset placements.
    pub fn snapshot(&self) -> AwakeningWaveSnapshot {
        let max_radius_px = self
            .controller
            .rings()
            .last()
            .map(|ring| ring.outer_radius_px)
            .unwrap_or(0.0);
        AwakeningWaveSnapshot {
            active: self.controller.is_active(),
            generation: self.controller.generation(),
            ring_count: self.ring_visuals.len(),
            center_x: self.center_x,
            center_y: self.center_y,
            max_radius_px,
            texture_dim_px: AWAKENING_RING_TEXTURE_DIM_PX,
            texture_bytes: AWAKENING_RING_TEXTURE_BYTES,
            texture_budget_bytes: AWAKENING_RING_TEXTURE_BUDGET_BYTES,
            duration_ms: self.controller.total_duration_ms(),
            placements: self.placements.clone(),
        }
    }
}
