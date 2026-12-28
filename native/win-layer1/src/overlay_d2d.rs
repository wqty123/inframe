//! Direct2D/DirectWrite rendering backend for the overlay (issue #67 P0-2).
//!
//! All shapes, leader lines, images and text are drawn with hardware-accelerated,
//! antialiased Direct2D primitives and DirectWrite typography (Segoe UI with automatic
//! CJK fallback) into the same premultiplied-alpha DIB that UpdateLayeredWindow presents.
//! This replaces the hand-rolled CPU rasterizer (bresenham lines, per-pixel SDF rounded
//! rects, nearest-neighbor image blits, GDI TextOutW scratch masks). If initialization
//! fails, callers fall back to the CPU path so the overlay can never go dark.

use windows::Win32::Foundation::{D2DERR_RECREATE_TARGET, RECT};
use windows::Win32::Graphics::Direct2D::Common::{D2D1_COLOR_F, D2D1_PIXEL_FORMAT, D2D_RECT_F, D2D_SIZE_U};
use windows::Win32::Graphics::Direct2D::{
    D2D1CreateFactory, D2D1_BITMAP_PROPERTIES, D2D1_BITMAP_INTERPOLATION_MODE_LINEAR,
    D2D1_DRAW_TEXT_OPTIONS_CLIP, D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT, D2D1_FACTORY_TYPE_SINGLE_THREADED,
    D2D1_RENDER_TARGET_PROPERTIES, D2D1_RENDER_TARGET_TYPE_DEFAULT, D2D1_ROUNDED_RECT,
    D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE, ID2D1Bitmap, ID2D1DCRenderTarget, ID2D1Factory,
    ID2D1SolidColorBrush,
};
use windows::Win32::Graphics::DirectWrite::{
    DWriteCreateFactory, DWRITE_FACTORY_TYPE_SHARED, IDWriteFactory,
};
use windows::Win32::Graphics::Direct2D::Common::D2D1_ALPHA_MODE_PREMULTIPLIED;
use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;
use windows::Win32::Graphics::Gdi::{GetDeviceCaps, HDC, LOGPIXELSY};
use windows_numerics::Vector2;

use crate::protocol::{ImagePayload, OverlayPatchKind};
use crate::text_format_cache::{normalize_dpi, TextFormatCache, TextStyleOverride};

use std::collections::HashMap;
use std::sync::Arc;

fn color(rgb: [u8; 3], alpha: f32) -> D2D1_COLOR_F {
    D2D1_COLOR_F {
        r: rgb[0] as f32 / 255.0,
        g: rgb[1] as f32 / 255.0,
        b: rgb[2] as f32 / 255.0,
        a: alpha.clamp(0.0, 1.0),
    }
}

pub fn rectf_pub(left: i32, top: i32, right: i32, bottom: i32) -> D2D_RECT_F {
    rectf(left, top, right, bottom)
}

fn rectf(left: i32, top: i32, right: i32, bottom: i32) -> D2D_RECT_F {
    D2D_RECT_F {
        left: left as f32,
        top: top as f32,
        right: right as f32,
        bottom: bottom as f32,
    }
}

const BITMAP_CACHE_CAPACITY: usize = 16;

/// Aggregate border-GPU byte budget for cached bitmaps. The item cap alone let 16
/// full-screen 4K BGRA bitmaps (~530MB) accumulate; 64MB holds two 4K rasters, or
/// many small image/diagram patches, while bounding worst-case device memory
/// (proposal 53, mirroring the diagram raster cache budget / proposal 13).
const BITMAP_CACHE_BYTE_BUDGET: usize = 64 * 1024 * 1024;

/// Bounded memo of patch-id -> hash. `image_for_patch` is called for every image
/// patch on every frame and its id string is immutable for the patch lifetime, so
/// re-running FNV over it per frame is redundant work (proposal 52).
const PATCH_ID_HASH_MEMO_CAPACITY: usize = 32;

/// Bounded memo of `ImagePayload` buffer identity -> content hash. The content
/// fallback (`image`) must not rescan a multi-megabyte BGRA buffer per frame; the
/// shared `Arc<[u8]>` pointer is a fast identity as long as the memo holds the Arc
/// (so the address cannot be recycled underneath it), bounded by entry count and
/// pinned bytes (proposal 52).
const CONTENT_HASH_MEMO_CAPACITY: usize = 8;
const CONTENT_HASH_MEMO_BYTE_BUDGET: usize = 32 * 1024 * 1024;

/// Bitmap identity (issue #118): the overlay render path keys decoded bitmaps by
/// `(patch_id, hash/frame_seq)` when the caller supplies one, and by content hash for
/// un-attributed payloads (diagram rasters) so no frame ever re-uploads the same pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum BitmapKey {
    Patch(u64, u64),
    Content(u64),
}

fn hash_str(value: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in value.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn hash_bytes(mut hash: u64, bytes: &[u8]) -> u64 {
    for byte in bytes {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn hash_payload(payload: &ImagePayload) -> u64 {
    let mut hash = hash_str("inframe.image");
    hash = hash_bytes(hash, &payload.width.to_le_bytes());
    hash = hash_bytes(hash, &payload.height.to_le_bytes());
    hash_bytes(hash, &payload.bgra)
}

/// One cached GPU bitmap plus its accounting metadata.
struct BitmapSlot<V> {
    stamp: u64,
    bytes: usize,
    bitmap: V,
}

/// Tiny LRU for decoded bitmaps, bounded by BOTH an entry count and an aggregate
/// pixel-byte budget (proposal 53). An oversized bitmap is never stored: the caller
/// still draws the freshly created bitmap for the current frame and drops it, so a
/// single huge payload cannot evict the hot working set or break the budget.
struct BitmapCache<V> {
    capacity: usize,
    max_bytes: usize,
    total_bytes: usize,
    clock: u64,
    entries: HashMap<BitmapKey, BitmapSlot<V>>,
    #[cfg(test)]
    stats: BitmapCacheStats,
}

#[cfg(test)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct BitmapCacheStats {
    hits: u64,
    misses: u64,
    evictions: u64,
    oversize_skips: u64,
}

impl<V: Clone> BitmapCache<V> {
    fn new(capacity: usize, max_bytes: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            max_bytes,
            total_bytes: 0,
            clock: 0,
            entries: HashMap::new(),
            #[cfg(test)]
            stats: BitmapCacheStats::default(),
        }
    }

    /// Look up a bitmap, refreshing its LRU stamp on a hit (one map lookup).
    fn get(&mut self, key: &BitmapKey) -> Option<V> {
        self.clock = self.clock.wrapping_add(1);
        let clock = self.clock;
        let hit = self.entries.get_mut(key).map(|slot| {
            slot.stamp = clock;
            slot.bitmap.clone()
        });
        #[cfg(test)]
        {
            if hit.is_some() {
                self.stats.hits += 1;
            } else {
                self.stats.misses += 1;
            }
        }
        hit
    }

    /// Insert or replace an entry, evicting least-recently-used entries until both
    /// the entry cap and the byte budget can admit it. `bytes` is the bitmap's
    /// device pixel footprint (`width * height * 4`).
    fn insert(&mut self, key: BitmapKey, bitmap: V, bytes: usize) {
        self.clock = self.clock.wrapping_add(1);
        let clock = self.clock;
        if let Some(old) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(old.bytes);
        }
        if bytes > self.max_bytes {
            // Never evict the whole working set for one value that cannot fit.
            #[cfg(test)]
            {
                self.stats.oversize_skips += 1;
            }
            return;
        }
        while !self.entries.is_empty()
            && (self.entries.len() >= self.capacity
                || self.total_bytes.saturating_add(bytes) > self.max_bytes)
        {
            let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, slot)| slot.stamp)
                .map(|(key, _)| *key)
            else {
                break;
            };
            if let Some(old) = self.entries.remove(&oldest) {
                self.total_bytes = self.total_bytes.saturating_sub(old.bytes);
                #[cfg(test)]
                {
                    self.stats.evictions += 1;
                }
            }
        }
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        self.entries.insert(key, BitmapSlot { stamp: clock, bytes, bitmap });
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.total_bytes = 0;
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    fn total_bytes(&self) -> usize {
        self.total_bytes
    }

    #[cfg(test)]
    fn contains(&self, key: &BitmapKey) -> bool {
        self.entries.contains_key(key)
    }
}

/// Bounded round-robin memo for the immutable per-patch id hash (proposal 52).
struct PatchIdHashMemo {
    entries: Vec<(String, u64)>,
    next_slot: usize,
    #[cfg(test)]
    hits: u64,
    #[cfg(test)]
    misses: u64,
}

impl PatchIdHashMemo {
    fn new() -> Self {
        Self {
            entries: Vec::new(),
            next_slot: 0,
            #[cfg(test)]
            hits: 0,
            #[cfg(test)]
            misses: 0,
        }
    }

    fn hash(&mut self, id: &str) -> u64 {
        if let Some((_, hash)) = self.entries.iter().find(|(cached, _)| cached == id) {
            #[cfg(test)]
            {
                self.hits += 1;
            }
            return *hash;
        }
        #[cfg(test)]
        {
            self.misses += 1;
        }
        let hash = hash_str(id);
        if self.entries.len() < PATCH_ID_HASH_MEMO_CAPACITY {
            self.entries.push((id.to_owned(), hash));
        } else if !self.entries.is_empty() {
            let slot = self.next_slot % self.entries.len();
            self.entries[slot] = (id.to_owned(), hash);
            self.next_slot = (self.next_slot + 1) % self.entries.len();
        }
        hash
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.next_slot = 0;
    }
}

struct ContentHashMemoEntry {
    bgra: Arc<[u8]>,
    width: u32,
    height: u32,
    hash: u64,
    stamp: u64,
    bytes: usize,
}

/// Bounded memo for `hash_payload`: matches a shared `Arc<[u8]>` buffer by pointer
/// identity (holding the Arc keeps its address from being recycled), so repeated
/// frames over the same payload skip the full BGRA scan. It is a pure cache — the
/// returned value is always the same content hash `hash_payload` would compute.
struct ContentHashMemo {
    entries: Vec<ContentHashMemoEntry>,
    capacity: usize,
    max_bytes: usize,
    total_bytes: usize,
    clock: u64,
    #[cfg(test)]
    hits: u64,
    #[cfg(test)]
    misses: u64,
    #[cfg(test)]
    oversize_skips: u64,
}

impl ContentHashMemo {
    fn new() -> Self {
        Self::with_limits(CONTENT_HASH_MEMO_CAPACITY, CONTENT_HASH_MEMO_BYTE_BUDGET)
    }

    fn with_limits(capacity: usize, max_bytes: usize) -> Self {
        Self {
            entries: Vec::new(),
            capacity: capacity.max(1),
            max_bytes,
            total_bytes: 0,
            clock: 0,
            #[cfg(test)]
            hits: 0,
            #[cfg(test)]
            misses: 0,
            #[cfg(test)]
            oversize_skips: 0,
        }
    }

    fn hash(&mut self, payload: &ImagePayload) -> u64 {
        self.clock = self.clock.wrapping_add(1);
        let clock = self.clock;
        if let Some(entry) = self.entries.iter_mut().find(|entry| {
            entry.width == payload.width
                && entry.height == payload.height
                && Arc::ptr_eq(&entry.bgra, &payload.bgra)
        }) {
            entry.stamp = clock;
            #[cfg(test)]
            {
                self.hits += 1;
            }
            return entry.hash;
        }
        #[cfg(test)]
        {
            self.misses += 1;
        }
        let hash = hash_payload(payload);
        let bytes = payload.bgra.len();
        if bytes > self.max_bytes {
            #[cfg(test)]
            {
                self.oversize_skips += 1;
            }
            return hash;
        }
        while !self.entries.is_empty()
            && (self.entries.len() >= self.capacity
                || self.total_bytes.saturating_add(bytes) > self.max_bytes)
        {
            let Some((index, _)) = self
                .entries
                .iter()
                .enumerate()
                .min_by_key(|(_, entry)| entry.stamp)
            else {
                break;
            };
            let old = self.entries.swap_remove(index);
            self.total_bytes = self.total_bytes.saturating_sub(old.bytes);
        }
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        self.entries.push(ContentHashMemoEntry {
            bgra: payload.bgra.clone(),
            width: payload.width,
            height: payload.height,
            hash,
            stamp: clock,
            bytes,
        });
        hash
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.total_bytes = 0;
    }
}

/// Byte size of a width x height BGRA buffer, overflow-checked (issue #118):
/// `width * height * 4` on u32 can wrap for attacker-controlled dimensions and
/// let an undersized buffer pass validation.
fn checked_payload_len(width: u32, height: u32) -> Option<usize> {
    (width as usize)
        .checked_mul(height as usize)?
        .checked_mul(4)
}

/// The render target and its dependent brush are bundled so both can be rebuilt
/// together after `D2DERR_RECREATE_TARGET` (issue #118).
struct TargetState {
    dc_target: ID2D1DCRenderTarget,
    brush: ID2D1SolidColorBrush,
}

pub struct D2dPainter {
    factory: ID2D1Factory,
    target: std::cell::RefCell<TargetState>,
    /// Shared per-monitor-DPI `IDWriteTextFormat` LRU (issue #118/#129): mixed-DPI
    /// desktops reuse the right scaled format instead of rebuilding one per paint.
    text_formats: std::rc::Rc<TextFormatCache>,
    /// DPI of the monitor currently being painted; `text()` looks its format up here.
    active_dpi: std::cell::Cell<u32>,
    /// `(patch_id, content_key)` -> decoded GPU bitmap, cleared with the target.
    /// Bounded by both entry count and aggregate pixel bytes (proposal 53).
    bitmaps: std::cell::RefCell<BitmapCache<ID2D1Bitmap>>,
    /// Bounded memo of patch-id -> FNV hash (proposal 52).
    patch_id_hashes: std::cell::RefCell<PatchIdHashMemo>,
    /// Bounded memo of shared pixel buffer -> content hash (proposal 52).
    content_hashes: std::cell::RefCell<ContentHashMemo>,
}

impl D2dPainter {
    /// Create the shared Direct2D/DirectWrite state. Must be called on the overlay thread
    /// after COM initialization; every object is single-threaded-confined to that thread.
    pub fn create() -> Option<Self> {
        unsafe {
            let factory: ID2D1Factory = D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, None).ok()?;
            let (dc_target, brush) = Self::create_target(&factory)?;
            let dwrite: IDWriteFactory = DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED).ok()?;
            let text_formats =
                crate::text_format_cache::shared_overlay_text_formats(&dwrite);
            let _ = text_formats.format_for_locale(96, None);
            tracing::info!("Direct2D/DirectWrite overlay backend initialized");
            Some(Self {
                factory,
                target: std::cell::RefCell::new(TargetState { dc_target, brush }),
                text_formats,
                active_dpi: std::cell::Cell::new(96),
                bitmaps: std::cell::RefCell::new(BitmapCache::new(
                    BITMAP_CACHE_CAPACITY,
                    BITMAP_CACHE_BYTE_BUDGET,
                )),
                patch_id_hashes: std::cell::RefCell::new(PatchIdHashMemo::new()),
                content_hashes: std::cell::RefCell::new(ContentHashMemo::new()),
            })
        }
    }

    unsafe fn create_target(factory: &ID2D1Factory) -> Option<(ID2D1DCRenderTarget, ID2D1SolidColorBrush)> {
        let props = D2D1_RENDER_TARGET_PROPERTIES {
            r#type: D2D1_RENDER_TARGET_TYPE_DEFAULT,
            pixelFormat: D2D1_PIXEL_FORMAT {
                format: DXGI_FORMAT_B8G8R8A8_UNORM,
                alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
            },
            // The DC render target inherits the actual window DPI via
            // BindDC — hardcoding 96 here shrank fallback text to half
            // size on 200% screens (issue #86). Font size is scaled at
            // draw time instead; these values are only the creation
            // placeholder.
            dpiX: 96.0,
            dpiY: 96.0,
            ..Default::default()
        };
        let dc_target = factory.CreateDCRenderTarget(&props).ok()?;
        // Grayscale text on a transparent premultiplied layer (issue #118): ClearType
        // subpixel fringes are opaque RGB triples that turn into coloured halos over
        // arbitrary desktop content.
        let _ = dc_target.SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
        let brush = dc_target
            .CreateSolidColorBrush(&color([255, 255, 255], 1.0), None)
            .ok()?;
        Some((dc_target, brush))
    }

    /// Rebuild the device-dependent render target after `D2DERR_RECREATE_TARGET`
    /// (issue #118); cached bitmaps belong to the old target and are dropped with it.
    fn rebuild_target(&self) {
        match unsafe { Self::create_target(&self.factory) } {
            Some((dc_target, brush)) => {
                *self.target.borrow_mut() = TargetState { dc_target, brush };
                self.bitmaps.borrow_mut().clear();
                // Device-dependent bitmaps were dropped above; the hash memos only
                // pin buffer identities, so release those too on a target rebuild.
                self.patch_id_hashes.borrow_mut().clear();
                self.content_hashes.borrow_mut().clear();
                tracing::warn!("Direct2D render target recreated after D2DERR_RECREATE_TARGET");
            }
            None => tracing::error!("Direct2D render target recreation failed; software fallback remains active"),
        }
    }

    /// Render all patches into the backbuffer DC. Returns false when the device is lost
    /// or binding fails, so the caller can fall back to the software rasterizer.
    ///
    /// `draw_patch` closures are supplied by overlay.rs because patch resolution helpers
    /// (leader geometry, colors, resolved rects) live there; this backend owns only the
    /// primitive rasterization.
    pub unsafe fn paint<F>(&self, hdc: HDC, width: i32, height: i32, mut draw_patches: F) -> bool
    where
        F: FnMut(&D2dPainter),
    {
        let bounds = RECT {
            left: 0,
            top: 0,
            right: width,
            bottom: height,
        };
        {
            let target = self.target.borrow();
            if target.dc_target.BindDC(hdc, &bounds).is_err() {
                drop(target);
                tracing::warn!("Direct2D BindDC failed; recreating render target");
                self.rebuild_target();
                return false;
            }
            // Re-assert grayscale text on the bound target: subpixel ClearType
            // would reintroduce coloured fringes on the transparent layer.
            let _ = target.dc_target.SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
        }
        // Select the text format for the monitor that owns this DC (issue #118).
        let dpi_key = normalize_dpi(GetDeviceCaps(Some(hdc), LOGPIXELSY));
        self.active_dpi.set(dpi_key);
        let _ = self.text_formats.format_for_locale(dpi_key, None);
        {
            let target = self.target.borrow();
            target.dc_target.BeginDraw();
            target
                .dc_target
                .Clear(Some(&D2D1_COLOR_F { r: 0.0, g: 0.0, b: 0.0, a: 0.0 }));
        }
        draw_patches(self);
        let result = {
            let target = self.target.borrow();
            target.dc_target.EndDraw(None, None)
        };
        match result {
            Ok(()) => true,
            Err(err) => {
                let recreate = err.code() == D2DERR_RECREATE_TARGET;
                tracing::warn!(recreate, "Direct2D EndDraw failed: {err}");
                if recreate {
                    // Device lost: rebuild now so the next frame has a healthy target
                    // instead of failing forever on the dead one (issue #118).
                    self.rebuild_target();
                }
                false
            }
        }
    }

    pub fn set_brush(&self, rgb: [u8; 3], alpha: f32) {
        let target = self.target.borrow();
        unsafe {
            target.brush.SetColor(&color(rgb, alpha));
        }
    }

    pub fn line(&self, x0: f32, y0: f32, x1: f32, y1: f32, rgb: [u8; 3], alpha: f32, width: f32) {
        self.set_brush(rgb, alpha);
        let target = self.target.borrow();
        unsafe {
            let _ = target.dc_target.DrawLine(
                Vector2 { x: x0, y: y0 },
                Vector2 { x: x1, y: y1 },
                &target.brush,
                width,
                None,
            );
        }
    }

    pub fn frame(&self, rect: D2D_RECT_F, rgb: [u8; 3], alpha: f32, stroke: f32) {
        self.set_brush(rgb, alpha);
        let target = self.target.borrow();
        unsafe {
            let _ = target.dc_target.DrawRectangle(&rect, &target.brush, stroke, None);
        }
    }

    pub fn rounded_fill(&self, rect: D2D_RECT_F, radius: f32, rgb: [u8; 3], alpha: f32) {
        self.set_brush(rgb, alpha);
        let rounded = D2D1_ROUNDED_RECT {
            rect,
            radiusX: radius,
            radiusY: radius,
        };
        let target = self.target.borrow();
        unsafe {
            let _ = target.dc_target.FillRoundedRectangle(&rounded, &target.brush);
        }
    }

    /// DirectWrite text inside the rect: grayscale-antialiased, wrapped, Segoe UI with
    /// platform CJK fallback; clipped to the rect and colour-emoji capable.
    ///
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
        let key = self.text_formats.style_key_for_locale(self.active_dpi.get(), style, locale);
        let Some(layout) = self.text_formats.layout(key, content, width, height, streaming) else {
            return;
        };
        self.set_brush(rgb, alpha);
        let target = self.target.borrow();
        unsafe {
            let _ = target.dc_target.DrawTextLayout(
                Vector2 { x: rect.left, y: rect.top },
                &layout,
                &target.brush,
                D2D1_DRAW_TEXT_OPTIONS_CLIP | D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT,
            );
        }
    }

    /// Draw an image using the caller's patch identity (preferred, issue #118).
    /// `content_key` is the patch content hash/frame sequence from overlay.rs.
    pub fn image_for_patch(
        &self,
        patch_id: &str,
        content_key: u64,
        payload: &ImagePayload,
        dest: D2D_RECT_F,
        opacity: f32,
    ) -> bool {
        let id_hash = self.patch_id_hashes.borrow_mut().hash(patch_id);
        self.image_with_key(BitmapKey::Patch(id_hash, content_key), payload, dest, opacity)
    }

    /// Fallback entry point for callers without a patch identity: dedupes by content.
    pub fn image(&self, payload: &ImagePayload, dest: D2D_RECT_F, opacity: f32) -> bool {
        let hash = self.content_hashes.borrow_mut().hash(payload);
        self.image_with_key(BitmapKey::Content(hash), payload, dest, opacity)
    }

    fn create_bitmap(&self, payload: &ImagePayload) -> Option<ID2D1Bitmap> {
        let pitch = payload.width.checked_mul(4)?;
        let size = D2D_SIZE_U {
            width: payload.width,
            height: payload.height,
        };
        let props = D2D1_BITMAP_PROPERTIES {
            pixelFormat: D2D1_PIXEL_FORMAT {
                format: DXGI_FORMAT_B8G8R8A8_UNORM,
                alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
            },
            dpiX: 96.0,
            dpiY: 96.0,
        };
        let target = self.target.borrow();
        unsafe {
            target
                .dc_target
                .CreateBitmap(
                    size,
                    Some(payload.bgra.as_ptr() as *const _),
                    pitch,
                    &props,
                )
                .ok()
        }
    }

    fn image_with_key(
        &self,
        key: BitmapKey,
        payload: &ImagePayload,
        dest: D2D_RECT_F,
        opacity: f32,
    ) -> bool {
        if payload.width == 0 || payload.height == 0 {
            return false;
        }
        let Some(expected) = checked_payload_len(payload.width, payload.height) else {
            tracing::warn!(width = payload.width, height = payload.height, "image payload dimensions overflow");
            return false;
        };
        if payload.bgra.len() < expected {
            return false;
        }
        // Drop the cache borrow before the miss path below borrows it again.
        let cached = self.bitmaps.borrow_mut().get(&key);
        let bitmap = match cached {
            Some(bitmap) => bitmap,
            None => {
                let bitmap = match self.create_bitmap(payload) {
                    Some(bitmap) => bitmap,
                    None => return false,
                };
                // Account the device pixel footprint; a bitmap larger than the whole
                // budget is still drawn this frame but never enters the cache.
                self.bitmaps.borrow_mut().insert(key, bitmap.clone(), expected);
                bitmap
            }
        };
        let target = self.target.borrow();
        unsafe {
            let _ = target.dc_target.DrawBitmap(
                &bitmap,
                Some(&dest),
                opacity.clamp(0.0, 1.0),
                D2D1_BITMAP_INTERPOLATION_MODE_LINEAR,
                None,
            );
        }
        true
    }
}

impl Drop for D2dPainter {
    fn drop(&mut self) {
        // Release every cached `ID2D1Bitmap` reference (and any pixel buffer pinned
        // by the content-hash memo) before the render target and factory fields go
        // away, so dropping/rebuilding the painter cannot retain device objects.
        self.bitmaps.get_mut().clear();
        self.patch_id_hashes.get_mut().clear();
        self.content_hashes.get_mut().clear();
        // `text_formats` is the overlay thread's shared Rc cache: this drop only
        // releases our reference; it must never clear another backend's entries.
    }
}

pub fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Accessors used by overlay.rs when dispatching per-primitive drawing.
pub fn kind_is_frame(kind: OverlayPatchKind) -> bool {
    matches!(kind, OverlayPatchKind::Outline | OverlayPatchKind::Glint)
}

#[allow(dead_code)]
pub fn kind_is_textual(kind: OverlayPatchKind) -> bool {
    matches!(kind, OverlayPatchKind::Text | OverlayPatchKind::Callout)
}

#[allow(dead_code)]
pub fn kind_is_image(kind: OverlayPatchKind) -> bool {
    matches!(kind, OverlayPatchKind::ImagePatch)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checked_payload_len_rejects_overflow_and_accepts_normal_sizes() {
        assert_eq!(checked_payload_len(2, 3), Some(24));
        assert_eq!(checked_payload_len(0, 100), Some(0));
        assert_eq!(checked_payload_len(u32::MAX, u32::MAX), None);
    }

    #[test]
    fn normalize_dpi_falls_back_and_clamps() {
        assert_eq!(normalize_dpi(0), 96);
        assert_eq!(normalize_dpi(-5), 96);
        assert_eq!(normalize_dpi(120), 120);
        assert_eq!(normalize_dpi(10_000), 480);
    }

    #[test]
    fn bitmap_keys_distinguish_patch_and_content_identities() {
        let a = BitmapKey::Patch(hash_str("card-1"), 7);
        let b = BitmapKey::Patch(hash_str("card-1"), 8);
        let c = BitmapKey::Patch(hash_str("card-2"), 7);
        let d = BitmapKey::Content(hash_str("card-1"));
        assert_ne!(a, b);
        assert_ne!(a, c);
        assert_ne!(a, d);
        assert_eq!(a, BitmapKey::Patch(hash_str("card-1"), 7));
    }

    #[test]
    fn hash_payload_changes_with_pixels_and_dimensions() {
        let base = ImagePayload { width: 2, height: 2, bgra: vec![0; 16].into() };
        let mut changed_bytes = vec![0u8; 16];
        changed_bytes[5] = 1;
        let changed = ImagePayload { width: 2, height: 2, bgra: changed_bytes.into() };
        let mut resized = base.clone();
        resized.width = 4;
        assert_eq!(hash_payload(&base), hash_payload(&base));
        assert_ne!(hash_payload(&base), hash_payload(&changed));
        assert_ne!(hash_payload(&base), hash_payload(&resized));
    }

    fn test_payload(width: u32, height: u32, fill: u8) -> ImagePayload {
        ImagePayload {
            width,
            height,
            bgra: vec![fill; (width as usize) * (height as usize) * 4].into(),
        }
    }

    #[test]
    fn bitmap_cache_lru_keeps_hot_patch_bitmap() {
        let mut cache: BitmapCache<u32> = BitmapCache::new(2, BITMAP_CACHE_BYTE_BUDGET);
        let hot = BitmapKey::Patch(hash_str("hot"), 1);
        let cold = BitmapKey::Patch(hash_str("cold"), 1);
        let new = BitmapKey::Patch(hash_str("new"), 1);
        cache.insert(hot, 1, 16);
        cache.insert(cold, 2, 16);
        assert_eq!(cache.get(&hot), Some(1));
        cache.insert(new, 3, 16);
        assert_eq!(cache.len(), 2);
        assert_eq!(cache.get(&hot), Some(1));
        assert_eq!(cache.get(&cold), None);
        assert_eq!(cache.get(&new), Some(3));
        assert_eq!(cache.total_bytes(), 32);
    }

    #[test]
    fn bitmap_cache_byte_budget_evicts_least_recently_used() {
        // Item capacity is deliberately loose: only the aggregate byte budget binds.
        let mut cache: BitmapCache<u32> = BitmapCache::new(16, 10);
        let a = BitmapKey::Patch(hash_str("a"), 1);
        let b = BitmapKey::Patch(hash_str("b"), 1);
        let c = BitmapKey::Patch(hash_str("c"), 1);
        cache.insert(a, 1, 4);
        cache.insert(b, 2, 4);
        assert_eq!(cache.get(&a), Some(1), "refresh a, making b the LRU");
        cache.insert(c, 3, 4);
        assert_eq!(cache.len(), 2);
        assert_eq!(cache.total_bytes(), 8);
        assert!(cache.total_bytes() <= 10);
        assert_eq!(cache.get(&b), None, "byte budget evicted the LRU entry");
        assert_eq!(cache.get(&a), Some(1));
        assert_eq!(cache.get(&c), Some(3));
        assert_eq!(cache.stats.evictions, 1);
        assert_eq!(cache.stats.hits, 3);
        assert_eq!(cache.stats.misses, 1);
    }

    #[test]
    fn bitmap_cache_skips_oversized_bitmap_without_evicting_working_set() {
        let mut cache: BitmapCache<u32> = BitmapCache::new(16, 10);
        let a = BitmapKey::Patch(hash_str("a"), 1);
        let big = BitmapKey::Patch(hash_str("big"), 1);
        let exact = BitmapKey::Patch(hash_str("exact"), 1);
        cache.insert(a, 1, 4);
        cache.insert(big, 9, 11); // larger than the whole budget: never cached
        assert_eq!(cache.len(), 1);
        assert_eq!(cache.total_bytes(), 4);
        assert!(!cache.contains(&big));
        assert_eq!(cache.get(&a), Some(1), "oversized value must not evict the hot set");
        assert_eq!(cache.stats.oversize_skips, 1);
        assert_eq!(cache.stats.evictions, 0);
        cache.insert(exact, 2, 6); // exactly fills the budget -> admitted
        assert_eq!(cache.len(), 2);
        assert_eq!(cache.total_bytes(), 10);
        assert_eq!(cache.get(&exact), Some(2));
    }

    #[test]
    fn bitmap_cache_replacement_accounts_bytes_and_item_cap_stays_bounded() {
        let mut cache: BitmapCache<u32> = BitmapCache::new(2, 100);
        let a = BitmapKey::Patch(hash_str("a"), 1);
        let b = BitmapKey::Patch(hash_str("b"), 1);
        let c = BitmapKey::Patch(hash_str("c"), 1);
        cache.insert(a, 1, 8);
        cache.insert(b, 2, 8);
        cache.insert(a, 10, 20); // replacement returns the old bytes, does not evict b
        assert_eq!(cache.get(&b), Some(2));
        assert_eq!(cache.get(&a), Some(10));
        assert_eq!(cache.total_bytes(), 28);
        assert_eq!(cache.len(), 2);
        cache.insert(c, 3, 8); // item cap 2: LRU b is evicted
        assert_eq!(cache.len(), 2);
        assert_eq!(cache.get(&b), None);
        assert_eq!(cache.get(&a), Some(10));
        assert_eq!(cache.get(&c), Some(3));
        assert_eq!(cache.total_bytes(), 28);
        assert_eq!(cache.stats.evictions, 1);
    }

    #[test]
    fn patch_id_hash_memo_skips_repeated_hash_and_stays_bounded() {
        let mut memo = PatchIdHashMemo::new();
        let first = memo.hash("diagram-card-1");
        assert_eq!(first, hash_str("diagram-card-1"));
        for _ in 0..30 {
            assert_eq!(memo.hash("diagram-card-1"), first);
        }
        assert_eq!(memo.misses, 1, "id hash computed once, then memoized");
        assert_eq!(memo.hits, 30);
        assert_eq!(memo.entries.len(), 1);
        for i in 0..(PATCH_ID_HASH_MEMO_CAPACITY * 3) {
            let id = format!("patch-{i}");
            assert_eq!(memo.hash(&id), hash_str(&id));
        }
        assert!(memo.entries.len() <= PATCH_ID_HASH_MEMO_CAPACITY);
        memo.clear();
        assert!(memo.entries.is_empty());
    }

    #[test]
    fn content_hash_memo_uses_arc_identity_and_preserves_content_hash() {
        let base = test_payload(2, 2, 0);
        let shared = base.clone(); // cheap Arc clone, same buffer
        assert!(Arc::ptr_eq(&base.bgra, &shared.bgra));
        let mut memo = ContentHashMemo::new();
        let first = memo.hash(&base);
        assert_eq!(first, hash_payload(&base), "memo returns the exact content hash");
        assert_eq!(memo.hash(&shared), first, "same shared buffer skips the BGRA scan");
        assert_eq!(memo.misses, 1);
        assert_eq!(memo.hits, 1);

        // Equal bytes in a fresh allocation is a different identity: recomputed (same hash).
        let fresh = test_payload(2, 2, 0);
        assert!(!Arc::ptr_eq(&base.bgra, &fresh.bgra));
        assert_eq!(memo.hash(&fresh), first);
        assert_eq!(memo.misses, 2);
        // Changed pixels under a distinct buffer must produce a different content hash.
        let changed = test_payload(2, 2, 1);
        assert_ne!(memo.hash(&changed), first);
    }

    #[test]
    fn content_hash_memo_is_byte_bounded_and_skips_oversized_payloads() {
        let mut memo = ContentHashMemo::with_limits(8, 10);
        let a = test_payload(1, 1, 1); // 4 bytes
        let b = test_payload(1, 1, 2);
        let c = test_payload(1, 1, 3);
        memo.hash(&a);
        memo.hash(&b);
        assert_eq!(memo.total_bytes, 8);
        assert_eq!(memo.hash(&a), hash_payload(&a)); // refresh a, b is now LRU
        memo.hash(&c); // 8 + 4 > 10 -> evict b, then admit c
        assert_eq!(memo.entries.len(), 2);
        assert_eq!(memo.total_bytes, 8);
        assert!(memo.entries.iter().all(|entry| !Arc::ptr_eq(&entry.bgra, &b.bgra)));
        assert!(memo.entries.iter().any(|entry| Arc::ptr_eq(&entry.bgra, &a.bgra)));

        // Oversized payload: hash computed (uncached) without evicting the working set.
        let big = test_payload(2, 2, 9); // 16 bytes > 10
        assert_eq!(memo.hash(&big), hash_payload(&big));
        assert_eq!(memo.oversize_skips, 1);
        assert_eq!(memo.entries.len(), 2);
        assert_eq!(memo.total_bytes, 8);
        memo.clear();
        assert_eq!(memo.total_bytes, 0);
        assert!(memo.entries.is_empty());
    }

    #[test]
    fn bitmap_cache_budget_constants_bound_worst_case_device_memory() {
        assert_eq!(BITMAP_CACHE_CAPACITY, 16);
        assert_eq!(BITMAP_CACHE_BYTE_BUDGET, 64 * 1024 * 1024);
        // A 4K BGRA raster (33MB) fits; 16 of them no longer can.
        let uhd = checked_payload_len(3840, 2160).unwrap();
        assert!(uhd <= BITMAP_CACHE_BYTE_BUDGET);
        assert!(BITMAP_CACHE_BYTE_BUDGET < 16 * uhd);
        assert!(CONTENT_HASH_MEMO_CAPACITY <= BITMAP_CACHE_CAPACITY);
        assert!(CONTENT_HASH_MEMO_BYTE_BUDGET <= BITMAP_CACHE_BYTE_BUDGET);
        assert!(PATCH_ID_HASH_MEMO_CAPACITY >= 8);
    }
}
