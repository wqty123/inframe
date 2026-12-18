//! Direct2D/DirectWrite rendering backend for the overlay (issue #67 P0-2).
//!
//! All shapes, leader lines, images and text are drawn with hardware-accelerated,
//! antialiased Direct2D primitives and DirectWrite typography (Segoe UI with automatic
//! CJK fallback) into the same premultiplied-alpha DIB that UpdateLayeredWindow presents.
//! This replaces the hand-rolled CPU rasterizer (bresenham lines, per-pixel SDF rounded
//! rects, nearest-neighbor image blits, GDI TextOutW scratch masks). If initialization
//! fails, callers fall back to the CPU path so the overlay can never go dark.

use windows::Win32::Foundation::RECT;
use windows::Win32::Graphics::Direct2D::Common::{D2D1_COLOR_F, D2D1_PIXEL_FORMAT, D2D_RECT_F, D2D_SIZE_U};
use windows::Win32::Graphics::Direct2D::{
    D2D1CreateFactory, D2D1_BITMAP_PROPERTIES, D2D1_FACTORY_TYPE_SINGLE_THREADED,
    D2D1_RENDER_TARGET_PROPERTIES, D2D1_RENDER_TARGET_TYPE_DEFAULT, D2D1_ROUNDED_RECT,
    ID2D1DCRenderTarget, ID2D1Factory, ID2D1SolidColorBrush, D2D1_INTERPOLATION_MODE_LINEAR,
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

use crate::protocol::{OverlayPatch, OverlayPatchKind};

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

pub struct D2dPainter {
    dc_target: ID2D1DCRenderTarget,
    brush: ID2D1SolidColorBrush,
    text_format: std::cell::RefCell<IDWriteTextFormat>,
    /// DPI the cached text format was built for — recreated on change (issue #86).
    format_dpi: std::cell::Cell<f32>,
    dwrite: IDWriteFactory,
}

impl D2dPainter {
    /// Create the shared Direct2D/DirectWrite state. Must be called on the overlay thread
    /// after COM initialization; every object is single-threaded-confined to that thread.
    pub fn create() -> Option<Self> {
        unsafe {
            let factory: ID2D1Factory = D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, None).ok()?;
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
            let brush = dc_target
                .CreateSolidColorBrush(&color([255, 255, 255], 1.0), None)
                .ok()?;
            let dwrite: IDWriteFactory = DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED).ok()?;
            let text_format = Self::build_text_format(&dwrite, 96.0)?;
            tracing::info!("Direct2D/DirectWrite overlay backend initialized");
            Some(Self {
                dc_target,
                brush,
                text_format: std::cell::RefCell::new(text_format),
                format_dpi: std::cell::Cell::new(96.0),
                dwrite,
            })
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
        if self.dc_target.BindDC(hdc, &bounds).is_err() {
            return false;
        }
        let dpi = GetDeviceCaps(Some(hdc), LOGPIXELSY) as f32;
        if dpi > 0.0 && (dpi - self.format_dpi.get()).abs() > 1.0 {
            if let Some(format) = Self::build_text_format(&self.dwrite, dpi) {
                *self.text_format.borrow_mut() = format;
                self.format_dpi.set(dpi);
            }
        }
        self.dc_target.BeginDraw();
        self.dc_target.Clear(Some(&D2D1_COLOR_F { r: 0.0, g: 0.0, b: 0.0, a: 0.0 }));
        draw_patches(self);
        self.dc_target.EndDraw(None, None).is_ok()
    }

    pub fn set_brush(&self, rgb: [u8; 3], alpha: f32) {
        unsafe {
            self.brush.SetColor(&color(rgb, alpha));
        }
    }

    pub fn line(&self, x0: f32, y0: f32, x1: f32, y1: f32, rgb: [u8; 3], alpha: f32, width: f32) {
        self.set_brush(rgb, alpha);
        unsafe {
            let _ = self.dc_target.DrawLine(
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
            let _ = self.dc_target.DrawRectangle(&rect, &self.brush, stroke, None);
        }
    }

    pub fn rounded_fill(&self, rect: D2D_RECT_F, radius: f32, rgb: [u8; 3], alpha: f32) {
        self.set_brush(rgb, alpha);
        let rounded = D2D1_ROUNDED_RECT {
            rect,
            radiusX: radius,
            radiusY: radius,
        };
        unsafe {
            let _ = self.dc_target.FillRoundedRectangle(&rounded, &self.brush);
        }
    }

    /// DirectWrite text inside the rect: centered, wrapped, Segoe UI with platform CJK
    /// fallback, ClearType antialiasing — the GDI TextOutW scratch-mask path is gone.
    pub fn text(&self, content: &str, rect: D2D_RECT_F, rgb: [u8; 3], alpha: f32) {
        if content.is_empty() {
            return;
        }
        self.set_brush(rgb, alpha);
        let utf16 = wide(content);
        let text_format = self.text_format.borrow();
        unsafe {
            let _ = self.dc_target.DrawText(
                &utf16[..utf16.len().saturating_sub(1)],
                &*text_format,
                &rect,
                &self.brush,
                windows::Win32::Graphics::Direct2D::D2D1_DRAW_TEXT_OPTIONS_NONE,
                windows::Win32::Graphics::DirectWrite::DWRITE_MEASURING_MODE_NATURAL,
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
            let props = D2D1_BITMAP_PROPERTIES {
                pixelFormat: D2D1_PIXEL_FORMAT {
                    format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
                },
                dpiX: 96.0,
                dpiY: 96.0,
            };
            let size = D2D_SIZE_U {
                width: payload.width,
                height: payload.height,
            };
            let bitmap = match self.dc_target.CreateBitmap(
                size,
                Some(payload.bgra.as_ptr() as *const _),
                payload.width * 4,
                &props,
            ) {
                Ok(bitmap) => bitmap,
                Err(_) => return false,
            };
            let _ = self.dc_target.DrawBitmap(
                &bitmap,
                Some(&dest),
                opacity.clamp(0.0, 1.0),
                windows::Win32::Graphics::Direct2D::D2D1_BITMAP_INTERPOLATION_MODE_LINEAR,
                None,
            );
            true
        }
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
