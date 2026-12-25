//! DirectComposition + DXGI flip-model swapchain + Direct2D device-context pipeline
//! (issue #67 P0-2 phase 2). Renders overlay patches GPU-side into a premultiplied
//! alpha swapchain that the DWM composits directly — no 66MB CPU-side full-screen
//! clear/copy, no UpdateLayeredWindow bitmap swap, VSync-aligned dirty-rect presents.

#![cfg(windows)]

use windows::core::Interface;
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, WAIT_ABANDONED, WAIT_OBJECT_0};
use windows::Win32::Graphics::Direct2D::Common::{
    D2D1_ALPHA_MODE_PREMULTIPLIED, D2D1_BORDER_MODE_SOFT, D2D1_COLOR_F,
    D2D1_COMPOSITE_MODE_SOURCE_OVER, D2D1_PIXEL_FORMAT,
};
use windows::Win32::Graphics::Direct2D::{
    D2D1CreateDeviceContext, ID2D1Bitmap1, ID2D1DeviceContext, ID2D1Effect, ID2D1SolidColorBrush,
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
use crate::text_format_cache::TextFormatCache;
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11Texture2D, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
    D3D11_SDK_VERSION,
};
use windows::Win32::Graphics::DirectComposition::{
    DCompositionCreateDevice, IDCompositionAnimation, IDCompositionDevice, IDCompositionTarget, IDCompositionVisual,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_ALPHA_MODE_PREMULTIPLIED, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC,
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
    /// Owned waitable handle for the main flip-model swapchain (issue #129 P1).
    main_frame_latency: Option<FrameLatencyWaitable>,
    context: ID2D1DeviceContext,
    brush: ID2D1SolidColorBrush,
    /// Shared per-DPI DirectWrite text-format cache (issue #129 P1).
    text_formats: TextFormatCache,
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
    /// Held so the compositor animation stays alive even though Rust never reads it.
    #[allow(dead_code)]
    glint_animation: Option<IDCompositionAnimation>,
    glint_swapchain: Option<IDXGISwapChain1>,
    glint_frame_latency: Option<FrameLatencyWaitable>,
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
            let (swapchain, main_frame_latency) = match create_composition_swapchain(&factory, &d3d_unknown, &desc) {
                Ok(pair) => pair,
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
            let text_formats = TextFormatCache::new(dwrite);
            let _ = text_formats.format_for_dpi(dpi);
            tracing::info!("DirectComposition/DXGI/Direct2D overlay pipeline initialized");

            Some(Self {
                device,
                target,
                visual,
                swapchain,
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
            glint_animation,
            glint_swapchain: None,
            glint_frame_latency: None,
            patch_visuals: std::collections::HashMap::new(),
            patch_frame_bitmap: None,
            main_surface_cleared: false,
            glint_surface_key: None,
            glint_frame_key: None,
            glint_seen_this_frame: false,
            commit_pending: false,
            })
        }
    }

    /// Mark the compositor tree dirty; the single device.Commit() happens at frame end.
    fn mark_commit_pending(&mut self) {
        self.commit_pending = true;
    }

    /// Flush the one deferred DirectComposition commit for this frame. Returns false
    /// when the commit failed (device lost).
    fn flush_commit(&mut self) -> bool {
        if !self.commit_pending {
            return true;
        }
        self.commit_pending = false;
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
            if let Some(waitable) = &self.glint_frame_latency {
                let _ = waitable.wait_bounded();
            }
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
            if let Some(glint_visual) = self.glint_visual.as_ref() {
                unsafe {
                    let _ = glint_visual.SetContent(None::<&windows::core::IUnknown>);
                    self.commit_pending = true;
                }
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
            let _ = self.text_formats.format_for_dpi(self.dpi);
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
            self.glint_surface_key = None;
            self.glint_frame_key = None;
            // DXGI requires the creation flags to be passed unchanged: the
            // waitable-object flag cannot be added/removed by ResizeBuffers.
            let swapchain_flags = resize_swapchain_flag(self.main_frame_latency.is_some());
            if self
                .swapchain
                .ResizeBuffers(2, width, height, DXGI_FORMAT_B8G8R8A8_UNORM, swapchain_flags)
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

    pub fn text(&self, content: &str, rect: D2D_RECT_F, rgb: [u8; 3], alpha: f32) {
        if content.is_empty() {
            return;
        }
        self.set_brush(rgb, alpha);
        let utf16 = wide(content);
        // Per-DPI lookup from the shared cache (issue #129 P1).
        let Some(text_format) = self.text_formats.format_for_dpi(self.dpi) else {
            return;
        };
        unsafe {
            let _ = self.context.DrawText(
                &utf16[..utf16.len().saturating_sub(1)],
                &text_format,
                &rect,
                &self.brush,
                D2D1_DRAW_TEXT_OPTIONS_CLIP | D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT,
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
