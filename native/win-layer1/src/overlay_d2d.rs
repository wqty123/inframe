//! Direct2D/DirectWrite rendering backend for the overlay (issue #67 P0-2).
//!
//! All shapes, leader lines, images and text are drawn with hardware-accelerated,
//! antialiased Direct2D primitives and DirectWrite typography (Segoe UI with automatic
//! CJK fallback) into the same premultiplied-alpha DIB that UpdateLayeredWindow presents.
//! This replaces the hand-rolled CPU rasterizer (bresenham lines, per-pixel SDF rounded
//! rects, nearest-neighbor image blits, GDI TextOutW scratch masks). If initialization
//! fails, callers fall back to the CPU path so the overlay can never go dark.

use std::collections::HashMap;
use std::hash::Hash;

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
    DWriteCreateFactory, DWRITE_FACTORY_TYPE_SHARED, IDWriteFactory, IDWriteTextFormat,
    DWRITE_FONT_WEIGHT_NORMAL, DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL,
    DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_PARAGRAPH_ALIGNMENT_NEAR,
};
use windows::Win32::Graphics::Direct2D::Common::D2D1_ALPHA_MODE_PREMULTIPLIED;
use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;
use windows::Win32::Graphics::Gdi::{GetDeviceCaps, HDC, LOGPIXELSY};
use windows::core::PCWSTR;
use windows_numerics::Vector2;

use crate::protocol::{ImagePayload, OverlayPatchKind};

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
const TEXT_FORMAT_CACHE_CAPACITY: usize = 16;

/// Small bounded LRU used for both the per-monitor-DPI text formats and the decoded
/// patch bitmaps. Entries are keyed by content identity so repeated frames never
/// re-upload pixels or re-create DWrite formats (issue #118).
struct LruCache<K, V> {
    capacity: usize,
    clock: u64,
    entries: HashMap<K, (u64, V)>,
}

impl<K: Eq + Hash + Clone, V: Clone> LruCache<K, V> {
    fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            clock: 0,
            entries: HashMap::new(),
        }
    }

    fn get(&mut self, key: &K) -> Option<V> {
        self.clock = self.clock.wrapping_add(1);
        let clock = self.clock;
        let entry = self.entries.get_mut(key)?;
        entry.0 = clock;
        Some(entry.1.clone())
    }

    fn insert(&mut self, key: K, value: V) {
        self.clock = self.clock.wrapping_add(1);
        if !self.entries.contains_key(&key) && self.entries.len() >= self.capacity {
            if let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, (stamp, _))| *stamp)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&oldest);
            }
        }
        self.entries.insert(key, (self.clock, value));
    }

    fn clear(&mut self) {
        self.entries.clear();
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }
}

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

/// Byte size of a width x height BGRA buffer, overflow-checked (issue #118):
/// `width * height * 4` on u32 can wrap for attacker-controlled dimensions and
/// let an undersized buffer pass validation.
fn checked_payload_len(width: u32, height: u32) -> Option<usize> {
    (width as usize)
        .checked_mul(height as usize)?
        .checked_mul(4)
}

/// Monitor DPI (from the destination DC) quantized to the cache key. Failure or a
/// bogus value falls back to 96 DPI instead of poisoning the cache with 0.
fn normalize_dpi(dpi: i32) -> u32 {
    if dpi <= 0 {
        96
    } else {
        dpi.clamp(48, 480) as u32
    }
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
    /// Per-monitor-DPI `IDWriteTextFormat` cache (issue #118): mixed-DPI desktops
    /// previously rebuilt the format on every paint or reused one monitor's scale.
    text_formats: std::cell::RefCell<LruCache<u32, IDWriteTextFormat>>,
    /// DPI of the monitor currently being painted; `text()` looks its format up here.
    active_dpi: std::cell::Cell<u32>,
    /// `(patch_id, content_key)` -> decoded GPU bitmap, cleared with the target.
    bitmaps: std::cell::RefCell<LruCache<BitmapKey, ID2D1Bitmap>>,
    dwrite: IDWriteFactory,
}

impl D2dPainter {
    /// Create the shared Direct2D/DirectWrite state. Must be called on the overlay thread
    /// after COM initialization; every object is single-threaded-confined to that thread.
    pub fn create() -> Option<Self> {
        unsafe {
            let factory: ID2D1Factory = D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, None).ok()?;
            let (dc_target, brush) = Self::create_target(&factory)?;
            let dwrite: IDWriteFactory = DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED).ok()?;
            let text_formats = std::cell::RefCell::new(LruCache::new(TEXT_FORMAT_CACHE_CAPACITY));
            if let Some(initial) = Self::build_text_format(&dwrite, 96.0) {
                text_formats.borrow_mut().insert(96, initial);
            }
            tracing::info!("Direct2D/DirectWrite overlay backend initialized");
            Some(Self {
                factory,
                target: std::cell::RefCell::new(TargetState { dc_target, brush }),
                text_formats,
                active_dpi: std::cell::Cell::new(96),
                bitmaps: std::cell::RefCell::new(LruCache::new(BITMAP_CACHE_CAPACITY)),
                dwrite,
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
                tracing::warn!("Direct2D render target recreated after D2DERR_RECREATE_TARGET");
            }
            None => tracing::error!("Direct2D render target recreation failed; software fallback remains active"),
        }
    }

    fn build_text_format(dwrite: &IDWriteFactory, dpi: f32) -> Option<IDWriteTextFormat> {
        unsafe {
            // Font size scales with the real display DPI (issue #86): a fixed 13px
            // physical size read as half-size text on 200% screens.
            let font_size = 13.0 * (dpi / 96.0).clamp(0.75, 4.0);
            let format = dwrite
                .CreateTextFormat(
                    PCWSTR::from_raw(wide("Segoe UI").as_ptr()),
                    None,
                    DWRITE_FONT_WEIGHT_NORMAL,
                    DWRITE_FONT_STYLE_NORMAL,
                    DWRITE_FONT_STRETCH_NORMAL,
                    font_size,
                    PCWSTR::from_raw(wide("zh-cn").as_ptr()),
                )
                .ok()?;
            // Leading/near alignment (issue #86): centering every multi-line margin
            // note produced unreadable centered blocks, violating the ink-blend
            // typography standard — annotations read like document text now.
            let _ = format.SetTextAlignment(DWRITE_TEXT_ALIGNMENT_LEADING);
            let _ = format.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_NEAR);
            Some(format)
        }
    }

    fn text_format_for(&self, dpi_key: u32) -> Option<IDWriteTextFormat> {
        if let Some(format) = self.text_formats.borrow_mut().get(&dpi_key) {
            return Some(format);
        }
        let format = Self::build_text_format(&self.dwrite, dpi_key as f32)?;
        self.text_formats.borrow_mut().insert(dpi_key, format.clone());
        Some(format)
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
        let _ = self.text_format_for(dpi_key);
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
    pub fn text(&self, content: &str, rect: D2D_RECT_F, rgb: [u8; 3], alpha: f32) {
        if content.is_empty() {
            return;
        }
        self.set_brush(rgb, alpha);
        let utf16 = wide(content);
        let Some(text_format) = self.text_format_for(self.active_dpi.get()) else {
            return;
        };
        let target = self.target.borrow();
        unsafe {
            let _ = target.dc_target.DrawText(
                &utf16[..utf16.len().saturating_sub(1)],
                &text_format,
                &rect,
                &target.brush,
                D2D1_DRAW_TEXT_OPTIONS_CLIP | D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT,
                windows::Win32::Graphics::DirectWrite::DWRITE_MEASURING_MODE_NATURAL,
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
        self.image_with_key(BitmapKey::Patch(hash_str(patch_id), content_key), payload, dest, opacity)
    }

    /// Fallback entry point for callers without a patch identity: dedupes by content.
    pub fn image(&self, payload: &ImagePayload, dest: D2D_RECT_F, opacity: f32) -> bool {
        self.image_with_key(BitmapKey::Content(hash_payload(payload)), payload, dest, opacity)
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
                self.bitmaps.borrow_mut().insert(key, bitmap.clone());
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

    #[test]
    fn bitmap_cache_lru_keeps_hot_patch_bitmap() {
        let mut cache: LruCache<BitmapKey, u32> = LruCache::new(2);
        let hot = BitmapKey::Patch(hash_str("hot"), 1);
        let cold = BitmapKey::Patch(hash_str("cold"), 1);
        let new = BitmapKey::Patch(hash_str("new"), 1);
        cache.insert(hot, 1);
        cache.insert(cold, 2);
        assert_eq!(cache.get(&hot), Some(1));
        cache.insert(new, 3);
        assert_eq!(cache.len(), 2);
        assert_eq!(cache.get(&hot), Some(1));
        assert_eq!(cache.get(&cold), None);
        assert_eq!(cache.get(&new), Some(3));
    }
}
