//! L1 transparent WebView2 composition layer — minimal vertical slice (issue #79 upgrade B,
//! unblocks the issue #73 visual standard: KaTeX/Mermaid/interactive components).
//!
//! Architecture per the mandated plan:
//! - `ICoreWebView2CompositionController` is hosted directly inside the existing DComp
//!   visual tree of the overlay window — zero separate Win32 window borders, inheriting
//!   WS_EX_NOACTIVATE and z-order occlusion clipping for free.
//! - `DefaultBackgroundColor` is fully transparent so page content blends into the host
//!   document like ink; host surface colors flow in through CSS variables (follow-up).
//! - Mouse input is not forwarded in this slice; the overlay stays 100% click-through.
//!
//! Crate version seam: `webview2-com` pins windows 0.61/0.62 while the daemon uses 0.101.
//! COM interfaces are ABI-stable vtables, so the boundary crosses as raw pointers only.
//! That single deliberate unsafe seam is isolated in this module.

#[cfg(windows)]
mod platform {
    use std::sync::mpsc;

    use webview2_com::Microsoft::Web::WebView2::Win32::{
        CreateCoreWebView2EnvironmentWithOptions, ICoreWebView2CompositionController,
        ICoreWebView2Controller2, ICoreWebView2Environment, ICoreWebView2Environment3,
    };
    use webview2_com::{
        CreateCoreWebView2CompositionControllerCompletedHandler,
        CreateCoreWebView2EnvironmentCompletedHandler,
    };
    use windows062::core::Interface;
    use windows062::Win32::Foundation::{E_POINTER, HWND};

    /// Live composition-layer state. Dropping the controller tears the WebView down, so the
    /// layer handle is intentionally leaked into the overlay's lifetime for now — the slice
    /// lives and dies with the overlay window itself.
    pub struct WebView2Layer {
        _controller: ICoreWebView2CompositionController,
    }

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// Create the transparent composition-hosted WebView2 inside the overlay's DComp tree.
    /// Must be called on the overlay UI thread (it owns the message pump WebView2 callbacks
    /// marshal to). `root_visual_raw` is the daemon's `IDCompositionVisual` pointer for the
    /// L1 container visual; COM vtables are ABI-stable so the cross-crate-version pointer
    /// pass is sound — the WebView2 only ever AddRef/Release/calls through the vtable.
    ///
    /// Errors are non-fatal by design: hosts without the WebView2 runtime simply fall back
    /// to the pure-D2D overlay, so callers log and continue.
    pub fn try_create(
        overlay_hwnd: isize,
        root_visual_raw: *mut core::ffi::c_void,
    ) -> Result<WebView2Layer, String> {
        unsafe {
            let parent = HWND(overlay_hwnd as *mut core::ffi::c_void);

            let environment = {
                let (tx, rx) = mpsc::channel();
                CreateCoreWebView2EnvironmentCompletedHandler::wait_for_async_operation(
                    Box::new(|handler| {
                        CreateCoreWebView2EnvironmentWithOptions(
                            windows062::core::PCWSTR::null(),
                            windows062::core::PCWSTR::null(),
                            None,
                            &handler,
                        )
                        .map_err(webview2_com::Error::WindowsError)
                    }),
                    Box::new(move |error_code, environment| {
                        error_code?;
                        tx.send(environment.ok_or_else(|| windows062::core::Error::from(E_POINTER)))
                            .map_err(|_| windows062::core::Error::from(E_POINTER))?;
                        Ok(())
                    }),
                )
                .map_err(|err| format!("webview2 environment creation dispatch failed: {err}"))?;
                webview2_com::wait_with_pump(rx)
                    .map_err(|err| format!("webview2 environment creation failed: {err}"))?
                    .map_err(|err| format!("webview2 environment result error: {err}"))?
            };

            let environment3: ICoreWebView2Environment3 = environment
                .cast()
                .map_err(|err| format!("ICoreWebView2Environment3 unavailable (runtime too old): {err}"))?;

            let controller = {
                let (tx, rx) = mpsc::channel();
                CreateCoreWebView2CompositionControllerCompletedHandler::wait_for_async_operation(
                    Box::new(move |handler| {
                        environment3
                            .CreateCoreWebView2CompositionController(parent, &handler)
                            .map_err(webview2_com::Error::WindowsError)
                    }),
                    Box::new(move |error_code, controller| {
                        error_code?;
                        tx.send(controller.ok_or_else(|| windows062::core::Error::from(E_POINTER)))
                            .map_err(|_| windows062::core::Error::from(E_POINTER))?;
                        Ok(())
                    }),
                )
                .map_err(|err| format!("composition controller dispatch failed: {err}"))?;
                webview2_com::wait_with_pump(rx)
                    .map_err(|err| format!("composition controller creation failed: {err}"))?
                    .map_err(|err| format!("composition controller result error: {err}"))?
            };

            // Hand the L1 container visual to WebView2. The visual was created by the
            // daemon's own DComp device — same device, same thread — so the composition
            // controller can mount its swapchain tree underneath.
            let visual_unknown = windows062::core::IUnknown::from_raw(root_visual_raw as *mut _);
            let visual_result = controller.SetRootVisualTarget(&visual_unknown);
            std::mem::forget(visual_unknown);
            visual_result
                .map_err(|err| format!("SetRootVisualTarget failed: {err}"))?;

            // True transparency: page content composes over the host document like ink.
            // Composition controllers implement the base controller interfaces too —
            // DefaultBackgroundColor lives on ICoreWebView2Controller2.
            let controller2: ICoreWebView2Controller2 = controller
                .cast()
                .map_err(|err| format!("ICoreWebView2Controller2 unavailable: {err}"))?;
            controller2
                .SetDefaultBackgroundColor(webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_COLOR {
                    A: 0,
                    R: 0,
                    G: 0,
                    B: 0,
                })
                .map_err(|err| format!("transparent background failed: {err}"))?;

            // Minimal slice content: a transparent placeholder page proving the pipeline.
            // Real components (quiz/chart/table/figure) land on top of this skeleton.
            let webview = controller2
                .CoreWebView2()
                .map_err(|err| format!("CoreWebView2 accessor failed: {err}"))?;
            let blank = wide("data:text/html,<html><body style='background:transparent'></body></html>");
            webview
                .Navigate(windows062::core::PCWSTR::from_raw(blank.as_ptr()))
                .map_err(|err| format!("initial navigation failed: {err}"))?;

            tracing::info!("L1 transparent WebView2 composition layer initialized");
            Ok(WebView2Layer {
                _controller: controller,
            })
        }
    }
}

#[cfg(windows)]
pub use platform::{try_create, WebView2Layer};

#[cfg(not(windows))]
pub fn webview2_layer_unavailable() {}
