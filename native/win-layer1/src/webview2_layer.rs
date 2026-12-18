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
        CreateCoreWebView2EnvironmentCompletedHandler, WebMessageReceivedEventHandler,
    };
    use windows062::core::Interface;
    use windows062::Win32::Foundation::{E_POINTER, HWND};

    thread_local! {
        static WV2_WEBVIEW: std::cell::RefCell<Option<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2>> =
            const { std::cell::RefCell::new(None) };
        static WV2_CONTROLLER2: std::cell::RefCell<Option<ICoreWebView2Controller2>> =
            const { std::cell::RefCell::new(None) };
    }

    /// Page-readiness gate (issue #81): messages posted before the host page signals
    /// `{"kind":"host_ready"}` must stay queued — the first paint batch would otherwise
    /// post into a page whose message listener is not registered yet and be lost forever.
    static PAGE_READY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

    /// Cross-thread render outbox: IPC handlers on any thread queue component JSON here,
    /// the overlay thread drains it inside its message loop and posts into the page.
    /// WebView2 objects may only be touched on the creating thread, which is why the
    /// indirection exists.
    static WV2_OUTBOX: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

    /// Queue a render/control JSON message for the L1 host page. Safe from any thread.
    pub fn queue_json(json: String) {
        if let Ok(mut outbox) = WV2_OUTBOX.lock() {
            // Bound the queue: a wedged overlay thread must not grow memory without limit.
            if outbox.len() < 256 {
                outbox.push(json);
            }
        }
    }

    /// Drain the outbox into the live WebView2. Must be called on the overlay thread
    /// (the thread that ran `try_create`); a no-op everywhere else and when the layer
    /// is absent or outbox empty.
    pub fn pump_outbox() {
        // Hold everything until the page signals readiness (issue #81): draining into a
        // scriptless page silently destroys the first paint batch.
        if !PAGE_READY.load(std::sync::atomic::Ordering::Relaxed) {
            return;
        }
        let drained: Vec<String> = match WV2_OUTBOX.lock() {
            Ok(mut outbox) if !outbox.is_empty() => std::mem::take(&mut *outbox),
            _ => return,
        };
        WV2_WEBVIEW.with(|cell| {
            let borrow = cell.borrow();
            let Some(webview) = borrow.as_ref() else { return };
            for json in drained {
                let wide: Vec<u16> = json.encode_utf16().chain(std::iter::once(0)).collect();
                unsafe {
                    if let Err(e) = webview.PostWebMessageAsJson(windows062::core::PCWSTR::from_raw(wide.as_ptr())) {
                        tracing::warn!("L1 host page postMessage failed: {e}");
                    }
                }
            }
        });
    }

    /// True once the host page has signalled readiness — L1-owned rendering is actually
    /// visible, so native fallback rendering of the same component may be suppressed.
    pub fn is_live() -> bool {
        PAGE_READY.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Resize the L1 surface to match the virtual screen (display change / overlay resize).
    /// Overlay-thread only.
    pub fn resize_bounds(width: i32, height: i32) {
        WV2_CONTROLLER2.with(|cell| {
            if let Some(controller) = cell.borrow().as_ref() {
                unsafe {
                    let _ = controller.SetBounds(windows062::Win32::Foundation::RECT {
                        left: 0,
                        top: 0,
                        right: width.max(1),
                        bottom: height.max(1),
                    });
                }
            }
        });
    }

    /// Show/hide the whole L1 surface in one call — occlusion/Alt+Tab hide must collapse
    /// every hosted component within a frame, no per-component ghosting (issue #81).
    pub fn set_visible(visible: bool) {
        WV2_CONTROLLER2.with(|cell| {
            if let Some(controller) = cell.borrow().as_ref() {
                unsafe {
                    let _ = controller.SetIsVisible(visible);
                }
            }
        });
    }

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
                        // Explicit user-data folder (issue #81): null makes WebView2 write
                        // beside the executable, which is read-only under Program Files and
                        // lock-conflicts across concurrent test runs.
                        let udf = std::env::var("LOCALAPPDATA")
                            .map(|dir| format!("{dir}\\Inframe\\WebView2"))
                            .unwrap_or_else(|_| "C:\\Temp\\Inframe\\WebView2".to_string());
                        let udf_wide: Vec<u16> = udf.encode_utf16().chain(std::iter::once(0)).collect();
                        CreateCoreWebView2EnvironmentWithOptions(
                            windows062::core::PCWSTR::null(),
                            windows062::core::PCWSTR::from_raw(udf_wide.as_ptr()),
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

            let webview = controller2
                .CoreWebView2()
                .map_err(|err| format!("CoreWebView2 accessor failed: {err}"))?;

            // Prefer the bundled L1 host page (assets/l1-host/index.html, issue #73 rich
            // components); fall back to a transparent placeholder when assets are absent.
            let url = std::env::current_exe()
                .ok()
                .and_then(|exe| exe.parent().map(|p| p.join("assets").join("l1-host").join("index.html")))
                .filter(|path| path.exists())
                .map(|path| format!("file:///{}", path.to_string_lossy().replace('\\', "/")))
                .unwrap_or_else(|| "data:text/html,<html><body style='background:transparent'></body></html>".to_string());
            // Bounds + visibility (issue #81): a fresh composition controller defaults to
            // a 0x0 invisible rect — without this nothing ever reaches the screen. The
            // overlay spans the full virtual screen, so the L1 surface matches it.
            let (vw, vh) = unsafe {
                (
                    windows::Win32::UI::WindowsAndMessaging::GetSystemMetrics(
                        windows::Win32::UI::WindowsAndMessaging::SM_CXVIRTUALSCREEN,
                    ),
                    windows::Win32::UI::WindowsAndMessaging::GetSystemMetrics(
                        windows::Win32::UI::WindowsAndMessaging::SM_CYVIRTUALSCREEN,
                    ),
                )
            };
            let bounds = windows062::Win32::Foundation::RECT {
                left: 0,
                top: 0,
                right: vw.max(1),
                bottom: vh.max(1),
            };
            controller2
                .SetBounds(bounds)
                .map_err(|err| format!("SetBounds failed: {err}"))?;
            controller2
                .SetIsVisible(true)
                .map_err(|err| format!("SetIsVisible failed: {err}"))?;
            WV2_CONTROLLER2.with(|cell| {
                *cell.borrow_mut() = Some(controller2.clone());
            });

            let url_wide = wide(&url);
            webview
                .Navigate(windows062::core::PCWSTR::from_raw(url_wide.as_ptr()))
                .map_err(|err| format!("initial navigation failed: {err}"))?;

            // Reverse channel (issue #79): the host page posts component interactions
            // (quiz answers, slider drags, hit-region reports) as JSON web messages;
            // forward them into the shared uiEvents queue consumed by inframe.observe.
            // The handler must stay alive for the WebView's lifetime — leak it with the
            // layer, same as the controller.
            let handler = WebMessageReceivedEventHandler::create(Box::new(move |_wv, args| {
                if let Some(args) = args {
                    unsafe {
                        let mut raw = windows062::core::PWSTR::null();
                        if args.WebMessageAsJson(&mut raw).is_ok() && !raw.is_null() {
                            let message = webview2_com::take_pwstr(raw);
                            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&message) {
                                let kind = value.get("kind").and_then(|k| k.as_str()).unwrap_or("");
                                if kind == "host_ready" {
                                    PAGE_READY.store(true, std::sync::atomic::Ordering::Relaxed);
                                    tracing::info!("L1 host page ready — flushing buffered messages");
                                }
                                if kind == "quiz_submit" || kind == "interaction" {
                                    let card_id = value
                                        .get("cardId")
                                        .or_else(|| value.get("card_id"))
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                        .to_string();
                                    let action = value
                                        .get("action")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or(kind)
                                        .to_string();
                                    let selected = value
                                        .get("selectedIds")
                                        .or_else(|| value.get("selected_ids"))
                                        .and_then(|v| v.as_array())
                                        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect::<Vec<_>>());
                                    crate::overlay::emit_ui_event(card_id, action, selected);
                                }
                            }
                        }
                    }
                }
                Ok(())
            }));
            let mut token: i64 = 0;
            if let Err(err) = unsafe { webview.add_WebMessageReceived(&handler, &mut token) } {
                tracing::warn!("L1 WebMessageReceived subscription failed: {err}");
            }
            std::mem::forget(handler);

            WV2_WEBVIEW.with(|cell| {
                *cell.borrow_mut() = Some(webview);
            });

            tracing::info!("L1 transparent WebView2 composition layer initialized");
            Ok(WebView2Layer {
                _controller: controller,
            })
        }
    }
}

#[cfg(windows)]
pub use platform::{is_live, pump_outbox, queue_json, resize_bounds, set_visible, try_create, WebView2Layer};

#[cfg(not(windows))]
pub fn webview2_layer_unavailable() {}

#[cfg(not(windows))]
pub fn pump_outbox() {}

#[cfg(not(windows))]
pub fn queue_json(_json: String) {}

#[cfg(not(windows))]
pub fn resize_bounds(_width: i32, _height: i32) {}

#[cfg(not(windows))]
pub fn is_live() -> bool {
    false
}

#[cfg(not(windows))]
pub fn set_visible(_visible: bool) {}
