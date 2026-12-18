//! DirectComposition + DXGI flip-model swapchain + Direct2D device-context pipeline
//! (issue #67 P0-2 phase 2). Renders overlay patches GPU-side into a premultiplied
//! alpha swapchain that the DWM composits directly — no 66MB CPU-side full-screen
//! clear/copy, no UpdateLayeredWindow bitmap swap, VSync-aligned dirty-rect presents.

#![cfg(windows)]

use windows::core::Interface;
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Direct2D::Common::{
    D2D1_ALPHA_MODE_PREMULTIPLIED, D2D1_BORDER_MODE_SOFT, D2D1_COLOR_F,
    D2D1_COMPOSITE_MODE_SOURCE_OVER, D2D1_PIXEL_FORMAT,
};
use windows::Win32::Graphics::Direct2D::{
    D2D1CreateDeviceContext, ID2D1Bitmap1, ID2D1DeviceContext, ID2D1Effect, ID2D1SolidColorBrush,
    CLSID_D2D1GaussianBlur, D2D1_BITMAP_PROPERTIES1,
    D2D1_GAUSSIANBLUR_PROP_BORDER_MODE,
    D2D1_GAUSSIANBLUR_PROP_STANDARD_DEVIATION, D2D1_INTERPOLATION_MODE_LINEAR,
    D2D1_PROPERTY_TYPE_ENUM, D2D1_PROPERTY_TYPE_FLOAT, D2D1_ROUNDED_RECT,
};
use windows::Win32::Graphics::Direct2D::Common::{D2D_RECT_F, D2D_SIZE_U};
use windows::Win32::Graphics::DirectWrite::{
    DWriteCreateFactory, IDWriteTextFormat, DWRITE_FACTORY_TYPE_SHARED,
    DWRITE_FONT_STRETCH_NORMAL, DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_WEIGHT_NORMAL,
    DWRITE_PARAGRAPH_ALIGNMENT_CENTER, DWRITE_TEXT_ALIGNMENT_CENTER,
};
use windows::core::PCWSTR;
use windows_numerics::Vector2;
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11Texture2D, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
    D3D11_SDK_VERSION,
};
use windows::Win32::Graphics::DirectComposition::{
    DCompositionCreateDevice, IDCompositionDevice, IDCompositionTarget, IDCompositionVisual,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_ALPHA_MODE_PREMULTIPLIED, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
    IDXGIDevice, IDXGIFactory2, IDXGISurface, IDXGISwapChain1, DXGI_PRESENT_PARAMETERS,
    DXGI_SCALING_STRETCH, DXGI_SWAP_CHAIN_DESC1, DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL,
    DXGI_USAGE_RENDER_TARGET_OUTPUT,
};

pub struct DcompPipeline {
    device: IDCompositionDevice,
    #[allow(dead_code)]
    target: IDCompositionTarget,
    visual: IDCompositionVisual,
    swapchain: IDXGISwapChain1,
    context: ID2D1DeviceContext,
    brush: ID2D1SolidColorBrush,
    text_format: IDWriteTextFormat,
    width: u32,
    height: u32,
    frame_bitmap: Option<ID2D1Bitmap1>,
    dpi: f32,
    needs_full_present: bool,
    prev_dirty: Vec<windows::Win32::Foundation::RECT>,
    blur_effect: Option<ID2D1Effect>,
    l1_visual: Option<IDCompositionVisual>,
    /// Keyed by size+appearance: same-size glints with different colors/alphas must not
    /// overwrite each other's scratch texture mid-frame (issue #74).
    glow_scratch: std::collections::HashMap<(u32, u32, [u8; 3], u8, u16), ID2D1Bitmap1>,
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
            let device: IDCompositionDevice = match DCompositionCreateDevice(&dxgi_device) {
                Ok(d) => d,
                Err(e) => { tracing::warn!("dcomp init: DCompositionCreateDevice failed: {e}"); return None; }
            };
            let target = match device.CreateTargetForHwnd(hwnd, true) {
                Ok(t) => t,
                Err(e) => { tracing::warn!("dcomp init: CreateTargetForHwnd failed: {e}"); return None; }
            };
            let visual = match device.CreateVisual() {
                Ok(v) => v,
                Err(e) => { tracing::warn!("dcomp init: CreateVisual failed: {e}"); return None; }
            };

            let adapter = match dxgi_device.GetAdapter() {
                Ok(a) => a,
                Err(e) => { tracing::warn!("dcomp init: GetAdapter failed: {e}"); return None; }
            };
            let factory: IDXGIFactory2 = match adapter.GetParent() {
                Ok(f) => f,
                Err(e) => { tracing::warn!("dcomp init: GetParent(IDXGIFactory2) failed: {e}"); return None; }
            };
            let desc = DXGI_SWAP_CHAIN_DESC1 {
                Width: width,
                Height: height,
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
            let d3d_unknown: windows::core::IUnknown = d3d.cast().ok()?;
            let swapchain = match factory.CreateSwapChainForComposition(&d3d_unknown, &desc, None) {
                Ok(sc) => sc,
                Err(e) => { tracing::warn!("dcomp init: CreateSwapChainForComposition failed: {e}"); return None; }
            };
            let swapchain_unknown: windows::core::IUnknown = swapchain.cast().ok()?;
            if let Err(e) = visual.SetContent(&swapchain_unknown) { tracing::warn!("dcomp init: SetContent failed: {e}"); return None; }
            if let Err(e) = target.SetRoot(&visual) { tracing::warn!("dcomp init: SetRoot failed: {e}"); return None; }

            // L1 container visual (issue #79): transparent child visual that hosts the
            // WebView2 composition controller's swapchain tree. Created eagerly so the
            // visual exists in the tree from frame one; WebView2 mounts into it when
            // `webview2_layer::try_create` runs. Inserted below the ink content implicitly
            // because it carries no content of its own until then.
            let l1_visual = match device.CreateVisual() {
                Ok(v) => Some(v),
                Err(e) => { tracing::warn!("dcomp init: L1 container visual creation failed: {e}"); None }
            };
            if let Some(l1) = l1_visual.as_ref() {
                if let Err(e) = visual.AddVisual(l1, false, None) {
                    tracing::warn!("dcomp init: L1 visual tree insertion failed: {e}");
                }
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
            let text_format = dwrite
                .CreateTextFormat(
                    PCWSTR::from_raw(wide("Segoe UI").as_ptr()),
                    None,
                    DWRITE_FONT_WEIGHT_NORMAL,
                    DWRITE_FONT_STYLE_NORMAL,
                    DWRITE_FONT_STRETCH_NORMAL,
                    13.0 * (dpi / 96.0).max(1.0),
                    PCWSTR::from_raw(wide("zh-cn").as_ptr()),
                )
                .ok()?;
            let _ = text_format.SetTextAlignment(DWRITE_TEXT_ALIGNMENT_CENTER);
            let _ = text_format.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER);
            tracing::info!("DirectComposition/DXGI/Direct2D overlay pipeline initialized");

            Some(Self {
                device,
                target,
                visual,
                swapchain,
                context,
                brush,
                text_format,
                width,
                height,
                frame_bitmap: None,
                dpi,
                needs_full_present: true,
                prev_dirty: Vec::new(),
            blur_effect: None,
            glow_scratch: std::collections::HashMap::new(),
            l1_visual,
            })
        }
    }

    pub fn width(&self) -> u32 {
        self.width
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
            if self
                .swapchain
                .ResizeBuffers(2, width, height, DXGI_FORMAT_B8G8R8A8_UNORM, windows::Win32::Graphics::Dxgi::DXGI_SWAP_CHAIN_FLAG(0))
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
                    format: DXGI_FORMAT_B8G8R8A8_UNORM,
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
            // sync interval 1: VSync-aligned composition (issue #67 frame pacing).
            let hr = self
                .swapchain
                .Present1(1, windows::Win32::Graphics::Dxgi::DXGI_PRESENT(0), &params);
            if hr.is_err() {
                // Device loss or occlusion churn: caller falls back and retries next frame.
                return false;
            }
            let _ = self.device.Commit();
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

    pub fn text(&self, content: &str, rect: D2D_RECT_F, rgb: [u8; 3], alpha: f32) {
        if content.is_empty() {
            return;
        }
        self.set_brush(rgb, alpha);
        let utf16 = wide(content);
        unsafe {
            let _ = self.context.DrawText(
                &utf16[..utf16.len().saturating_sub(1)],
                &self.text_format,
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
            if effect
                .SetValue(
                    D2D1_GAUSSIANBLUR_PROP_STANDARD_DEVIATION.0 as u32,
                    D2D1_PROPERTY_TYPE_FLOAT,
                    &deviation.to_le_bytes(),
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
