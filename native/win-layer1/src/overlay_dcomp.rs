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
    DCompositionCreateDevice, IDCompositionAnimation, IDCompositionDevice, IDCompositionTarget, IDCompositionVisual, IDCompositionVisual2,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_ALPHA_MODE_PREMULTIPLIED, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
    IDXGIDevice, IDXGIFactory2, IDXGISurface, IDXGISwapChain1, DXGI_PRESENT, DXGI_PRESENT_PARAMETERS,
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
    glint_animation: Option<IDCompositionAnimation>,
    glint_swapchain: Option<IDXGISwapChain1>,
    glint_surface_key: Option<(u32, u32, [u8; 3], u8, u16, u8)>,
    glint_frame_key: Option<(i32, i32, u32, u32, [u8; 3], u8, u16, u8)>,
    glint_seen_this_frame: bool,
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
            match device.CreateVisual() {
                Ok(gv) => {
                    match device.CreateAnimation() {
                        Ok(anim) => {
                            let configured = unsafe {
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
                                            let attached = unsafe {
                                                effect_group.SetOpacity(&anim)
                                                    .and_then(|()| gv.SetEffect(&effect_group))
                                            };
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
                    let insertion = unsafe {
                        match l1_visual.as_ref() {
                            Some(l1) => visual.AddVisual(&gv, true, l1),
                            None => visual.AddVisual(&gv, true, None),
                        }
                    };
                    if let Err(e) = insertion {
                        tracing::warn!("dcomp init: glint visual insertion failed: {e}");
                    } else {
                        glint_visual = Some(gv);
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
            hwnd,
            l0_ink_visual,
            l1_visual,
            dxgi_factory: factory,
            d3d_unknown,
            glint_visual,
            glint_animation,
            glint_swapchain: None,
            glint_surface_key: None,
            glint_frame_key: None,
            glint_seen_this_frame: false,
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

    /// Reset the per-frame glint sighting flag. Call before compositing a frame's patches.
    pub fn glint_frame_begin(&mut self) {
        self.glint_seen_this_frame = false;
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
            // presents, 120Hz gaze tracking for free.
            if self.glint_surface_key == Some(surface_key) && self.glint_swapchain.is_some() {
                if let Err(e) = glint_visual.SetOffsetX2(x - spread as f32) {
                    tracing::warn!("glint visual: SetOffsetX2 failed: {e}");
                }
                if let Err(e) = glint_visual.SetOffsetY2(y - spread as f32) {
                    tracing::warn!("glint visual: SetOffsetY2 failed: {e}");
                }
                if let Err(e) = self.device.Commit() {
                    tracing::warn!("glint visual: offset commit failed: {e}");
                }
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
                let swapchain = match self.dxgi_factory.CreateSwapChainForComposition(&self.d3d_unknown, &desc, None) {
                    Ok(sc) => sc,
                    Err(e) => {
                        tracing::warn!("glint visual: swapchain creation failed: {e}");
                        return false;
                    }
                };
                self.glint_swapchain = Some(swapchain);
                self.glint_surface_key = Some(surface_key);
            }
            let Some(swapchain) = self.glint_swapchain.clone() else { return false };

            // Render the glow + crisp frame into the small surface in one standalone batch.
            let backbuffer: ID3D11Texture2D = match swapchain.GetBuffer(0) {
                Ok(b) => b,
                Err(e) => { tracing::warn!("glint visual: GetBuffer failed: {e}"); return false; }
            };
            let surface: IDXGISurface = match backbuffer.cast() {
                Ok(s) => s,
                Err(e) => { tracing::warn!("glint visual: surface cast failed: {e}"); return false; }
            };
            // Inside the small surface the shape sits at (spread, spread) so the Gaussian
            // spill lands exactly within the surface bounds — glow() positions its output
            // at rect - spread, i.e. the surface origin.
            let rect = D2D_RECT_F {
                left: spread as f32,
                top: spread as f32,
                right: spread as f32 + w,
                bottom: spread as f32 + h,
            };
            if !self.prepare_glow(rect, radius, rgb, alpha * 0.35, deviation) {
                tracing::warn!("glint visual: prepare_glow failed");
                return false;
            }
            let props = D2D1_BITMAP_PROPERTIES1 {
                pixelFormat: D2D1_PIXEL_FORMAT {
                    format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
                },
                dpiX: 96.0,
                dpiY: 96.0,
                // Mirrors the main frame's surface binding exactly (issue #79): flip-model
                // swapchain backbuffers reject bitmap creation without CANNOT_DRAW — the
                // flag only forbids using the bitmap as a DrawImage source, which the glint
                // surface never needs.
                bitmapOptions: windows::Win32::Graphics::Direct2D::D2D1_BITMAP_OPTIONS_TARGET
                    | windows::Win32::Graphics::Direct2D::D2D1_BITMAP_OPTIONS_CANNOT_DRAW,
                colorContext: core::mem::ManuallyDrop::new(None),
            };
            let surface_bitmap: ID2D1Bitmap1 = match self.context.CreateBitmapFromDxgiSurface(&surface, Some(&props)) {
                Ok(b) => b,
                Err(e) => { tracing::warn!("glint visual: CreateBitmapFromDxgiSurface failed: {e}"); return false; }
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
            let present_hr = swapchain.Present(0, DXGI_PRESENT::default());
            if present_hr.is_err() {
                tracing::warn!("glint visual: present failed: {present_hr}");
                return false;
            }

            // Mount the surface and position the visual — compositor-side from here on.
            let content: Option<windows::core::IUnknown> = swapchain.cast().ok();
            if let Some(content) = content {
                if let Err(e) = glint_visual.SetContent(&content) {
                    tracing::warn!("glint visual: SetContent failed: {e}");
                    return false;
                }
            }
            if let Err(e) = glint_visual.SetOffsetX2(x - spread as f32) {
                tracing::warn!("glint visual: SetOffsetX2 failed: {e}");
            }
            if let Err(e) = glint_visual.SetOffsetY2(y - spread as f32) {
                tracing::warn!("glint visual: SetOffsetY2 failed: {e}");
            }
            if let Err(e) = self.device.Commit() {
                tracing::warn!("glint visual: commit failed: {e}");
            }
            tracing::info!("glint visual: breathing surface mounted at ({},{})", x - spread as f32, y - spread as f32);
            self.glint_frame_key = Some(frame_key);
        }
        true
    }

    /// Hide the breathing visual when no glint appeared in the frame. Call after the
    /// frame's patches are composited.
    pub fn glint_frame_end(&mut self) {
        if self.glint_seen_this_frame {
            return;
        }
        if self.glint_frame_key.is_none() {
            return; // Already clear — avoid redundant DComp churn.
        }
        if let Some(glint_visual) = self.glint_visual.as_ref() {
            unsafe {
                let _ = glint_visual.SetContent(None::<&windows::core::IUnknown>);
                let _ = self.device.Commit();
            }
        }
        self.glint_frame_key = None;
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
            // refresh dpi and rebuild the DWrite format or post-switch text is
            // scaled wrong (blurry/offset), and drop glint assets so a stale-
            // device surface is never presented into the resized pipeline.
            let raw = windows::Win32::UI::HiDpi::GetDpiForWindow(self.hwnd);
            self.dpi = if raw == 0 { 96.0 } else { raw as f32 };
            if let Ok(dwrite) = DWriteCreateFactory::<windows::Win32::Graphics::DirectWrite::IDWriteFactory>(DWRITE_FACTORY_TYPE_SHARED) {
                if let Ok(format) = dwrite.CreateTextFormat(
                    PCWSTR::from_raw(wide("Segoe UI").as_ptr()),
                    None,
                    DWRITE_FONT_WEIGHT_NORMAL,
                    DWRITE_FONT_STYLE_NORMAL,
                    DWRITE_FONT_STRETCH_NORMAL,
                    13.0 * (self.dpi / 96.0).max(1.0),
                    PCWSTR::from_raw(wide("zh-cn").as_ptr()),
                ) {
                    let _ = format.SetTextAlignment(DWRITE_TEXT_ALIGNMENT_CENTER);
                    let _ = format.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER);
                    self.text_format = format;
                }
            }
            self.glint_swapchain = None;
            self.glint_surface_key = None;
            self.glint_frame_key = None;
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
                // Device loss or occlusion churn (issue #84): drop glint assets bound
                // to the dying device so the caller's pipeline rebuild never presents
                // stale-device surfaces.
                self.glint_swapchain = None;
                self.glint_surface_key = None;
                self.glint_frame_key = None;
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
