//! L1 transparent WebView2 composition layer — minimal vertical slice (issue #79 upgrade B,
//! unblocks the issue #73 visual standard: KaTeX/Mermaid/interactive components).
//!
//! Architecture per the mandated plan:
//! - `ICoreWebView2CompositionController` is hosted directly inside the existing DComp
//!   visual tree of the overlay window — zero separate Win32 window borders, inheriting
//!   WS_EX_NOACTIVATE and z-order occlusion clipping for free.
//! - `DefaultBackgroundColor` is fully transparent so page content blends into the host
//!   document like ink; host surface colors flow in through CSS variables (follow-up).
//! - Mouse input for interactive components is forwarded through SendMouseInput with
//!   virtual-desktop-relative coordinates and live MK_* modifier flags.
//!
//! Planned follow-ups (documented, not required for the current slice): serve the L1
//! host page through `SetVirtualHostNameToFolderMapping` instead of a `file:///` URL
//! (stable origin for CSP/storage), and use `CreateSharedBuffer` for large component
//! payloads instead of JSON web messages.
//!
//! Crate version seam: `webview2-com` pins windows 0.61/0.62 while the daemon uses 0.101.
//! COM interfaces are ABI-stable vtables, so the boundary crosses as raw pointers only.
//! That single deliberate unsafe seam is isolated in this module.

#[cfg(windows)]
mod platform {
    use std::borrow::Cow;

    use webview2_com::Microsoft::Web::WebView2::Win32::{
        CreateCoreWebView2EnvironmentWithOptions, ICoreWebView2, ICoreWebView2CompositionController,
        ICoreWebView2Controller2, ICoreWebView2Environment12, ICoreWebView2Environment3,
        ICoreWebView2Environment8, ICoreWebView2SharedBuffer, ICoreWebView2_17, ICoreWebView2_3,
        COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_DENY, COREWEBVIEW2_PROCESS_KIND,
        COREWEBVIEW2_PROCESS_KIND_BROWSER, COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_ONLY,
    };
    use webview2_com::{
        CreateCoreWebView2CompositionControllerCompletedHandler,
        CreateCoreWebView2EnvironmentCompletedHandler, WebMessageReceivedEventHandler,
    };
    use windows062::core::Interface;
    use windows062::Win32::Foundation::HWND;

    thread_local! {
        static WV2_WEBVIEW: std::cell::RefCell<Option<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2>> =
            const { std::cell::RefCell::new(None) };
        static WV2_CONTROLLER2: std::cell::RefCell<Option<ICoreWebView2Controller2>> =
            const { std::cell::RefCell::new(None) };
        static WV2_COMPOSITION_CONTROLLER: std::cell::RefCell<Option<ICoreWebView2CompositionController>> =
            const { std::cell::RefCell::new(None) };
        /// Shared-buffer factory (issue #141 / proposal 19): `CreateSharedBuffer`
        /// lives on ICoreWebView2Environment12. `None` on old WebView2 runtimes, in
        /// which case large payloads keep using PostWebMessageAsJson.
        static WV2_ENVIRONMENT12: std::cell::RefCell<Option<ICoreWebView2Environment12>> =
            const { std::cell::RefCell::new(None) };
        /// Managed WebMessageReceived subscription (issue #110): owns the token and
        /// removes the handler when the overlay thread (and with it this TLS) goes
        /// away, instead of leaking the COM registration for process lifetime.
        static WV2_SUBSCRIPTION: std::cell::RefCell<Option<WebMessageSubscription>> =
            const { std::cell::RefCell::new(None) };
        /// True once asynchronous creation has been dispatched (guards duplicate
        /// try_create calls while the environment/controller callbacks are in flight).
        static WV2_CREATE_STARTED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
        /// Dedicated kill-on-close Job Object owned by the overlay thread. If
        /// win-layer1.exe is force-terminated, the kernel closes this last handle
        /// and kills every WebView2 process assigned to it, so msedgewebview2.exe
        /// cannot keep EBWebView's user-data files locked (0x800700AA on restart).
        static WV2_JOB: std::cell::RefCell<Option<crate::host::JobGuard>> =
            const { std::cell::RefCell::new(None) };
        /// PIDs already accepted by WV2_JOB (environment pass + browser PID).
        static WV2_JOB_ASSIGNED: std::cell::RefCell<std::collections::HashSet<u32>> =
            std::cell::RefCell::new(std::collections::HashSet::new());
    }

    /// Pure assignment order for the WebView2 process tree: the browser process
    /// goes first (so future msedgewebview2.exe children inherit the Job), then
    /// the enumerated child PIDs in stable order. Invalid/duplicate IDs are dropped.
    fn webview2_job_pid_plan(browser_pid: Option<u32>, enumerated: &[i32]) -> Vec<u32> {
        let mut pids = Vec::new();
        if let Some(pid) = browser_pid {
            if pid > 0 { pids.push(pid); }
        }
        let mut rest: Vec<u32> = enumerated.iter().copied().filter(|pid| *pid > 0)
            .map(|pid| pid as u32).collect();
        rest.sort_unstable();
        rest.dedup();
        for pid in rest {
            if !pids.contains(&pid) { pids.push(pid); }
        }
        pids
    }

    /// Testable assignment loop: one rejected PID is logged and skipped, never
    /// aborting the rest of the process tree or the caller's callback.
    fn assign_webview2_job_candidates<F>(
        browser_pid: Option<u32>,
        enumerated: &[i32],
        mut assign: F,
    ) -> (usize, usize)
    where
        F: FnMut(u32) -> Result<(), String>,
    {
        let mut attempted = 0usize;
        let mut failed = 0usize;
        for pid in webview2_job_pid_plan(browser_pid, enumerated) {
            attempted += 1;
            if let Err(error) = assign(pid) {
                failed += 1;
                tracing::warn!(pid, error = %error, "L1 WebView2 Job Object assignment failed; process may outlive daemon");
            }
        }
        (attempted, failed)
    }

    fn ensure_webview2_job() -> bool {
        WV2_JOB.with(|slot| {
            if slot.borrow().is_some() { return true; }
            match crate::host::create_child_job() {
                Ok(job) => {
                    *slot.borrow_mut() = Some(job);
                    tracing::info!("L1 WebView2 kill-on-close Job Object armed");
                    true
                }
                Err(error) => {
                    tracing::warn!(error = %error, "L1 WebView2 kill-on-close Job Object creation failed; orphan protection unavailable");
                    false
                }
            }
        })
    }

    fn webview2_job_assign_pid(pid: u32) -> Result<(), String> {
        if pid == 0 { return Err("refusing to assign PID 0".into()); }
        let already = WV2_JOB_ASSIGNED.with(|slot| slot.borrow().contains(&pid));
        if already { return Ok(()); }
        let result = WV2_JOB.with(|slot| {
            let guard = slot.borrow();
            let Some(job) = guard.as_ref() else {
                return Err("L1 WebView2 kill-on-close Job Object is not armed".to_string());
            };
            crate::host::assign_pid_to_job(job, pid)
        });
        if result.is_ok() {
            WV2_JOB_ASSIGNED.with(|slot| { slot.borrow_mut().insert(pid); });
        }
        result
    }

    /// Snapshot the WebView2 environment's current process list; the browser PID
    /// is identified by process kind so it can enter the Job first.
    fn webview2_job_process_snapshot(environment8: &ICoreWebView2Environment8) -> (Option<u32>, Vec<i32>) {
        unsafe {
            let infos = match environment8.GetProcessInfos() {
                Ok(infos) => infos,
                Err(error) => {
                    tracing::warn!(error = %error, "L1 WebView2 process enumeration failed; browser-PID fallback remains");
                    return (None, Vec::new());
                }
            };
            let mut count = 0u32;
            if let Err(error) = infos.Count(&mut count) {
                tracing::warn!(error = %error, "L1 WebView2 process count failed");
                return (None, Vec::new());
            }
            let mut pids = Vec::new();
            let mut browser = None;
            for index in 0..count {
                let info = match infos.GetValueAtIndex(index) {
                    Ok(info) => info,
                    Err(error) => {
                        tracing::debug!(index, error = %error, "L1 WebView2 process info read failed");
                        continue;
                    }
                };
                let mut pid = 0i32;
                if let Err(error) = info.ProcessId(&mut pid) {
                    tracing::debug!(index, error = %error, "L1 WebView2 process PID read failed");
                    continue;
                }
                if pid <= 0 { continue; }
                let mut kind = COREWEBVIEW2_PROCESS_KIND::default();
                if info.Kind(&mut kind).is_ok() && kind == COREWEBVIEW2_PROCESS_KIND_BROWSER {
                    browser = Some(pid as u32);
                }
                pids.push(pid);
            }
            (browser, pids)
        }
    }

    fn webview2_job_assign_environment(environment8: &ICoreWebView2Environment8) {
        let (browser, pids) = webview2_job_process_snapshot(environment8);
        let (attempted, failed) =
            assign_webview2_job_candidates(browser, &pids, webview2_job_assign_pid);
        tracing::debug!(attempted, failed, "L1 WebView2 environment process-tree job pass");
    }

    /// RAII wrapper for the WebView2 event token returned by add_WebMessageReceived.
    struct WebMessageSubscription {
        webview: ICoreWebView2,
        token: i64,
    }

    impl Drop for WebMessageSubscription {
        fn drop(&mut self) {
            unsafe {
                let _ = self.webview.remove_WebMessageReceived(self.token);
            }
        }
    }

    /// Page-readiness gate (issue #81): messages posted before the host page signals
    /// `{"kind":"host_ready"}` must stay queued — the first paint batch would otherwise
    /// post into a page whose message listener is not registered yet and be lost forever.
    static PAGE_READY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    // Test-only override for `is_live()` (ADR-2b fail-open tests): `None`
    // reads the real PAGE_READY gate. Thread-local so parallel tests cannot
    // leak a simulated host state into each other.
    #[cfg(test)]
    thread_local! {
        static TEST_LIVE_OVERRIDE: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
    }
    /// True once the host page advertises `shared_buffer` in its host_ready
    /// capabilities. Keeps an old host.js on the safe PostWebMessageAsJson path.
    static SHARED_BUFFER_CAPABLE: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);

    /// Payloads strictly above 16 KiB take the WebView2 shared-buffer path
    /// (issue #141 / proposal 19); 16 KiB and below stay on JSON web messages.
    const L1_SHARED_BUFFER_THRESHOLD: usize = 16 * 1024;
    /// Capability token the host page announces in host_ready.capabilities and
    /// the `additionalDataAsJson` marker it matches on `sharedbufferreceived`.
    const L1_SHARED_BUFFER_CAPABILITY: &str = "shared_buffer";
    const L1_SHARED_BUFFER_MARKER: &str = "inframeL1SharedBuffer";

    /// Stable origin for the bundled host bundle. A `.invalid` name is reserved
    /// by RFC 6761, so it can never resolve to a real site (no DNS stall / leak).
    const L1_HOST_VIRTUAL_HOSTNAME: &str = "inframe.l1-host.invalid";
    const L1_HOST_PLACEHOLDER_URL: &str =
        "data:text/html,<html><body style='background:transparent'></body></html>";

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum OutboxDelivery {
        /// PostWebMessageAsJson: small payloads and the universal fallback.
        WebMessage,
        /// CreateSharedBuffer + PostSharedBufferToScript (large payloads only).
        SharedBuffer,
    }

    /// Pure threshold routing: only payloads strictly above 16 KiB use the
    /// shared-buffer path, and only while the page advertised support.
    fn outbox_delivery(byte_len: usize, shared_buffer_available: bool) -> OutboxDelivery {
        if shared_buffer_available && byte_len > L1_SHARED_BUFFER_THRESHOLD {
            OutboxDelivery::SharedBuffer
        } else {
            OutboxDelivery::WebMessage
        }
    }

    /// Deliver one outbox message, falling back to PostWebMessageAsJson whenever
    /// the shared-buffer path is unavailable or fails (old runtime / OOM / QI).
    fn deliver_outbox_message(
        json: &str,
        shared_buffer_available: bool,
        post_web: impl FnOnce(&str) -> Result<(), String>,
        post_shared: impl FnOnce(&str) -> Result<(), String>,
    ) -> Result<(), String> {
        if outbox_delivery(json.len(), shared_buffer_available) == OutboxDelivery::SharedBuffer {
            match post_shared(json) {
                Ok(()) => return Ok(()),
                Err(err) => tracing::warn!(
                    "L1 shared-buffer post failed; falling back to PostWebMessageAsJson: {err}"
                ),
            }
        }
        post_web(json)
    }

    /// Virtual-host landing URL for the bundled L1 host page (https origin, so
    /// CSP/storage see an ordinary site rather than a file:// document).
    fn l1_host_virtual_url(hostname: &str) -> String {
        format!("https://{hostname}/index.html")
    }

    /// Legacy file URL, still used when ICoreWebView2_3 is unavailable or the
    /// folder mapping call fails.
    fn l1_host_file_url(index_path: &std::path::Path) -> String {
        format!("file:///{}", index_path.to_string_lossy().replace('\\', "/"))
    }

    /// Pick the L1 host landing page: virtual host (preferred, stable origin),
    /// file URL fallback, or transparent placeholder when assets are missing.
    /// (Missing assets are never silently tolerated: callers log tracing::error! and
    ///  rich paint operations are rejected with that path/reason.)
    fn l1_host_landing_url(
        host_dir: Option<&std::path::Path>,
        virtual_host_available: bool,
    ) -> String {
        match host_dir {
            Some(dir) if dir.join("index.html").is_file() => {
                if virtual_host_available {
                    l1_host_virtual_url(L1_HOST_VIRTUAL_HOSTNAME)
                } else {
                    l1_host_file_url(&dir.join("index.html"))
                }
            }
            _ => L1_HOST_PLACEHOLDER_URL.to_string(),
        }
    }


    /// Resolve the bundled L1 host directory beside the executable.
    pub fn resolve_l1_host_dir(exe_dir: &std::path::Path) -> Option<std::path::PathBuf> {
        let dir = exe_dir.join("assets").join("l1-host");
        if dir.join("index.html").is_file() { Some(dir) } else { None }
    }

    fn l1_host_unavailable_reason_for(exe_dir: Option<&std::path::Path>) -> String {
        match exe_dir {
            Some(dir) => {
                let index = dir.join("assets").join("l1-host").join("index.html");
                if index.is_file() {
                    format!(
                        "L1 WebView2 host is not ready (PAGE_READY=false): host page {} is present but initialization did not complete or failed",
                        index.display()
                    )
                } else {
                    format!(
                        "L1 host assets missing: {} not found (expected assets/l1-host beside win-layer1.exe; deploy index.html, host.js, host.css and vendor/*)",
                        index.display()
                    )
                }
            }
            None => "L1 WebView2 host is not ready (PAGE_READY=false): current executable directory is unavailable".to_string(),
        }
    }

    /// Fail-loudly diagnostic for rich L1 components: None while the host page is live,
    /// otherwise a concrete reason incl. the actual expected index.html lookup path.
    pub fn l1_host_unavailable_reason() -> Option<String> {
        if is_live() { return None; }
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(|p| p.to_path_buf()));
        Some(l1_host_unavailable_reason_for(exe_dir.as_deref()))
    }
    /// host_ready.capabilities gate for the shared-buffer path.
    fn host_ready_advertises_shared_buffer(value: &serde_json::Value) -> bool {
        value
            .get("capabilities")
            .and_then(|capabilities| capabilities.as_array())
            .map(|capabilities| {
                capabilities
                    .iter()
                    .any(|capability| capability.as_str() == Some(L1_SHARED_BUFFER_CAPABILITY))
            })
            .unwrap_or(false)
    }

    // ------------------------------------------------------------------
    // Hit-region forwarding (issue #81 upgrade A): the host page reports
    // interactive component rects; the LL mouse hook hit-tests physical clicks
    // against them. Clicks inside a region are swallowed and replayed into the
    // WebView through SendMouseInput — zero focus change, zero cursor motion.
    // ------------------------------------------------------------------

    #[derive(Debug, Clone, Copy)]
    pub struct HitRegion {
        pub x: i32,
        pub y: i32,
        pub width: i32,
        pub height: i32,
    }


    /// Mouse events queued by the hook thread for the overlay thread to forward —
    /// SendMouseInput is thread-affine to the composition controller's thread.
    /// kind uses COREWEBVIEW2_MOUSE_EVENT_KIND numeric values; mouseData carries
    /// wheel deltas for 522/526. `mk_flags` is snapshotted per event at enqueue
    /// time (issue #141) so a drained batch cannot overwrite earlier buttons.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    struct MouseForwardItem {
        kind: i32,
        data: i32,
        x: i32,
        y: i32,
        mk_flags: i32,
    }

    static MOUSE_FORWARD_QUEUE: std::sync::Mutex<Vec<MouseForwardItem>> =
        std::sync::Mutex::new(Vec::new());
    /// ADR-2b: count of L1 mouse-forward events dropped because the hook could
    /// not take the queue lock without blocking. Lock-free diagnostic: the hook
    /// must never wait on the overlay thread (LowLevelHooksTimeout would unhook
    /// the hook and stall the cursor).
    static MOUSE_FORWARD_DROPS: std::sync::atomic::AtomicU64 =
        std::sync::atomic::AtomicU64::new(0);

    const MOUSE_FORWARD_QUEUE_CAPACITY: usize = 256;
    const OUTBOX_CAPACITY: usize = 256;
    #[cfg(test)]
    pub const OUTBOX_CAPACITY_FOR_TESTS: usize = OUTBOX_CAPACITY;
    /// WM_LBUTTONUP: must never be dropped by a full queue or the page stays stuck
    /// in a pressed/dragging state (issue #110).
    const MOUSE_KIND_LBUTTON_UP: i32 = 514;

    pub fn replace_hit_regions(regions: Vec<HitRegion>) {
        // Unified claim snapshot (issue #97): regions become TTL'd claims read
        // lock-free by the hook thread — the static mutex copy is dropped.
        let claims = regions
            .into_iter()
            .map(|r| crate::claims::HitRegionClaim {
                x: r.x,
                y: r.y,
                width: r.width,
                height: r.height,
                owner: "runtime",
            })
            .collect();
        crate::claims::replace_hit_regions(claims);
    }

    /// Non-blocking hit test safe for the global hook path.
    pub fn hit_test(x: i32, y: i32) -> bool {
        crate::claims::hit_test(x, y)
    }

    /// Queue a mouse event for forwarding into the WebView2 layer. The overlay
    /// thread drains the queue during its message loop.
    pub fn queue_mouse_forward(kind: i32, x: i32, y: i32) {
        queue_mouse_forward_data(kind, 0, x, y);
    }

    /// Wheel variant (issue #84): forwards the signed delta as SendMouseInput's
    /// mouseData so L1 components scroll natively.
    pub fn queue_mouse_forward_wheel(kind: i32, delta: i32, x: i32, y: i32) {
        queue_mouse_forward_data(kind, delta, x, y);
    }

    fn queue_mouse_forward_data(kind: i32, data: i32, x: i32, y: i32) {
        // Hook coordinates are virtual-screen physical pixels; WebView2 expects
        // client coordinates relative to the L1 surface (which spans the virtual
        // desktop from its origin). Subtract the virtual origin consistently so
        // monitors left/above the primary (negative origin) hit the right components
        // (issue #110).
        let (origin_x, origin_y) = virtual_origin();
        let item = MouseForwardItem {
            kind,
            data,
            x: surface_coord(x, origin_x),
            y: surface_coord(y, origin_y),
            // Sample MK_* BEFORE enqueue (issue #141): the hook thread sees the
            // physical button state for this event, even if the overlay drains
            // several events together much later.
            mk_flags: current_mk_flags(),
        };
        // ADR-2b: never block the WH_MOUSE_LL callback on a contested queue lock.
        // Under contention the event is dropped and counted instead (the next
        // event/repaint retries) so the hook cannot hit LowLevelHooksTimeout.
        let queued = match MOUSE_FORWARD_QUEUE.try_lock() {
            Ok(mut queue) => push_mouse_forward(&mut queue, item),
            Err(_) => {
                MOUSE_FORWARD_DROPS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                false
            }
        };
        if queued {
            crate::overlay::request_repaint();
        }
    }

    /// Number of L1 mouse-forward events dropped under queue-lock contention
    /// (ADR-2b). Lock-free diagnostic read for real-machine validation.
    pub fn mouse_forward_drop_count() -> u64 {
        MOUSE_FORWARD_DROPS.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Subtract the virtual-desktop origin from a physical screen coordinate.
    fn surface_coord(value: i32, origin: i32) -> i32 {
        value.saturating_sub(origin)
    }

    fn virtual_origin() -> (i32, i32) {
        use windows::Win32::UI::WindowsAndMessaging::{
            GetSystemMetrics, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
        };
        cached_virtual_origin(
            &VIRTUAL_ORIGIN_GENERATION,
            &VIRTUAL_ORIGIN_CACHED_GENERATION,
            &VIRTUAL_ORIGIN_PACKED,
            || unsafe {
            (
                GetSystemMetrics(SM_XVIRTUALSCREEN),
                GetSystemMetrics(SM_YVIRTUALSCREEN),
            )
            },
        )
    }

    // Cached virtual-desktop origin (issue #141): GetSystemMetrics is a system
    // call and the mouse-forward hot path ran it for EVERY hook event. The cache
    // is invalidated from `resize_bounds` (called by the WM_DISPLAYCHANGE handler
    // in overlay.rs) so a monitor rearrangement refreshes it exactly then.
    static VIRTUAL_ORIGIN_GENERATION: std::sync::atomic::AtomicU64 =
        std::sync::atomic::AtomicU64::new(0);
    /// u64::MAX means "nothing cached yet"; generation 0 is the first valid one.
    static VIRTUAL_ORIGIN_CACHED_GENERATION: std::sync::atomic::AtomicU64 =
        std::sync::atomic::AtomicU64::new(u64::MAX);
    static VIRTUAL_ORIGIN_PACKED: std::sync::atomic::AtomicI64 =
        std::sync::atomic::AtomicI64::new(0);

    fn pack_virtual_origin(x: i32, y: i32) -> i64 {
        (((x as u32) as u64) << 32 | (y as u32) as u64) as i64
    }

    fn unpack_virtual_origin(packed: i64) -> (i32, i32) {
        (((packed as u64) >> 32) as u32 as i32, packed as u32 as i32)
    }

    /// Pure generation-stamped cache helper: sample once per generation. Stamping
    /// the generation (instead of a plain valid flag) makes a display-change
    /// invalidation racing an in-flight sample still take effect on the next read.
    fn cached_virtual_origin(
        generation: &std::sync::atomic::AtomicU64,
        cached_generation: &std::sync::atomic::AtomicU64,
        packed: &std::sync::atomic::AtomicI64,
        sample: impl FnOnce() -> (i32, i32),
    ) -> (i32, i32) {
        use std::sync::atomic::Ordering;
        let current = generation.load(Ordering::Acquire);
        if cached_generation.load(Ordering::Acquire) == current {
            return unpack_virtual_origin(packed.load(Ordering::Relaxed));
        }
        let (x, y) = sample();
        packed.store(pack_virtual_origin(x, y), Ordering::Relaxed);
        cached_generation.store(current, Ordering::Release);
        (x, y)
    }

    fn invalidate_virtual_origin_cache() {
        VIRTUAL_ORIGIN_GENERATION.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    }

    // MK_* button/modifier bits; identical to COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS.
    const MK_LBUTTON: i32 = 0x0001;
    const MK_RBUTTON: i32 = 0x0002;
    const MK_SHIFT: i32 = 0x0004;
    const MK_CONTROL: i32 = 0x0008;
    const MK_MBUTTON: i32 = 0x0010;
    const MK_XBUTTON1: i32 = 0x0020;
    const MK_XBUTTON2: i32 = 0x0040;

    /// Snapshot the physical MK_* modifier/button state for SendMouseInput (issue
    /// #110): without it every forwarded click reaches the page with Shift/Ctrl and
    /// multi-select modifiers cleared, breaking shift-click and drag state.
    fn current_mk_flags() -> i32 {
        use windows::Win32::UI::Input::KeyboardAndMouse::{
            GetAsyncKeyState, VK_CONTROL, VK_LBUTTON, VK_MBUTTON, VK_RBUTTON, VK_SHIFT,
            VK_XBUTTON1, VK_XBUTTON2,
        };
        let down = |vk: windows::Win32::UI::Input::KeyboardAndMouse::VIRTUAL_KEY| unsafe {
            (GetAsyncKeyState(vk.0 as i32) as u16) & 0x8000 != 0
        };
        let mut flags = 0;
        if down(VK_LBUTTON) {
            flags |= MK_LBUTTON;
        }
        if down(VK_RBUTTON) {
            flags |= MK_RBUTTON;
        }
        if down(VK_SHIFT) {
            flags |= MK_SHIFT;
        }
        if down(VK_CONTROL) {
            flags |= MK_CONTROL;
        }
        if down(VK_MBUTTON) {
            flags |= MK_MBUTTON;
        }
        if down(VK_XBUTTON1) {
            flags |= MK_XBUTTON1;
        }
        if down(VK_XBUTTON2) {
            flags |= MK_XBUTTON2;
        }
        flags
    }

    fn push_mouse_forward(
        queue: &mut Vec<MouseForwardItem>,
        item: MouseForwardItem,
    ) -> bool {
        if queue.len() < MOUSE_FORWARD_QUEUE_CAPACITY {
            queue.push(item);
            return true;
        }
        if item.kind != MOUSE_KIND_LBUTTON_UP {
            return false;
        }
        // Critical event on a full queue: evict an older non-critical entry so the
        // button-up is delivered (and the ring never needs to grow unboundedly).
        if let Some(position) = queue
            .iter()
            .position(|entry| entry.kind != MOUSE_KIND_LBUTTON_UP)
        {
            queue.remove(position);
            queue.push(item);
            return true;
        }
        // Every queued entry is critical: deliver rather than lose the release.
        queue.push(item);
        true
    }

    // Test-only seam: counts how often the JSON classification parser runs, so a
    // test can prove the preclassified hook path skips `serde_json::from_str`.
    #[cfg(test)]
    thread_local! {
        static CRITICAL_CLASSIFY_CALLS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    }

    /// True for outbox messages that must survive a full queue (issue #110):
    /// lifecycle remove/clear and ink teardown are safety-critical — dropping them
    /// leaves ghost DOM or a stuck ink session in the host page.
    fn is_critical_outbox_message(json: &str) -> bool {
        #[cfg(test)]
        CRITICAL_CLASSIFY_CALLS.with(|calls| calls.set(calls.get().wrapping_add(1)));
        let Ok(value) = serde_json::from_str::<serde_json::Value>(json) else {
            return false;
        };
        let kind = value.get("kind").and_then(|k| k.as_str()).unwrap_or("");
        let op = value.get("op").and_then(|o| o.as_str()).unwrap_or("");
        match kind {
            "ink_deactivate" | "remove" | "clear" | "clear_all" => true,
            "lifecycle" => matches!(op, "remove" | "clear" | "clear_all" | "cancel" | "cancelled"),
            _ => false,
        }
    }

    /// Extract the component payload of a host `interaction` event (issue #110/#113).
    /// The page may put it under "data" and/or at the top level alongside envelope
    /// fields; prefer "data" (non-null) and otherwise strip the envelope keys.
    fn interaction_payload(value: &serde_json::Value) -> Option<serde_json::Value> {
        if let Some(data) = value.get("data") {
            if !data.is_null() {
                return Some(data.clone());
            }
        }
        let object = value.as_object()?;
        let mut payload = serde_json::Map::new();
        for (key, entry) in object {
            if matches!(
                key.as_str(),
                "kind" | "cardId" | "card_id" | "action" | "selectedIds" | "selected_ids" | "data"
            ) {
                continue;
            }
            payload.insert(key.clone(), entry.clone());
        }
        if payload.is_empty() {
            None
        } else {
            Some(serde_json::Value::Object(payload))
        }
    }

    const TABLE_EDIT_MAX_ID_CHARS: usize = 128;
    const TABLE_EDIT_MAX_VALUE_CHARS: usize = 4096;
    const TABLE_EDIT_MAX_SOURCE_CHARS: usize = 32;
    const TABLE_EDIT_MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
    const TABLE_EDIT_MAX_INDEX: u64 = u32::MAX as u64;

    #[derive(Clone, Debug, PartialEq)]
    struct ParsedTableEdit {
        overlay_id: String,
        rev: u64,
        edit_id: String,
        row: u64,
        col: u64,
        value: String,
        previous_value: Option<String>,
        source: String,
        ts_ms: Option<u64>,
    }

    impl ParsedTableEdit {
        fn to_data(&self) -> serde_json::Value {
            let mut payload = serde_json::Map::new();
            payload.insert("overlayId".to_string(), serde_json::json!(self.overlay_id));
            payload.insert("rev".to_string(), serde_json::json!(self.rev));
            payload.insert("editId".to_string(), serde_json::json!(self.edit_id));
            let mut cell = serde_json::Map::new();
            cell.insert("row".to_string(), serde_json::json!(self.row));
            cell.insert("col".to_string(), serde_json::json!(self.col));
            cell.insert("value".to_string(), serde_json::json!(self.value));
            payload.insert("cell".to_string(), serde_json::Value::Object(cell));
            if let Some(previous) = &self.previous_value {
                payload.insert("previousValue".to_string(), serde_json::json!(previous));
            }
            payload.insert("source".to_string(), serde_json::json!(self.source));
            if let Some(ts_ms) = self.ts_ms {
                payload.insert("tsMs".to_string(), serde_json::json!(ts_ms));
            }
            serde_json::Value::Object(payload)
        }
    }

    fn table_edit_valid_id(value: &str) -> bool {
        !value.is_empty()
            && value.chars().count() <= TABLE_EDIT_MAX_ID_CHARS
            && !value.chars().any(|c| c.is_control())
    }

    fn table_edit_normalize_value(value: &str) -> String {
        let mut out = String::with_capacity(value.len());
        let mut chars = value.chars().peekable();
        while let Some(ch) = chars.next() {
            match ch {
                '\r' => {
                    if chars.peek() == Some(&'\n') {
                        chars.next();
                    }
                    out.push('\n');
                }
                '\t' | '\n' => out.push(ch),
                c if c.is_control() => {}
                _ => out.push(ch),
            }
        }
        out
    }

    fn table_edit_integer(value: Option<&serde_json::Value>, max: u64) -> Option<u64> {
        let value = value?;
        let number = if let Some(raw) = value.as_u64() {
            raw
        } else if let Some(raw) = value.as_f64() {
            if !raw.is_finite() || raw < 0.0 || raw.fract() != 0.0 || raw > max as f64 {
                return None;
            }
            raw as u64
        } else {
            return None;
        };
        if number <= max { Some(number) } else { None }
    }

    fn table_edit_field<'a>(
        value: &'a serde_json::Value,
        data: Option<&'a serde_json::Map<String, serde_json::Value>>,
        key: &str,
    ) -> Option<&'a serde_json::Value> {
        value.get(key).or_else(|| data.and_then(|mirror| mirror.get(key)))
    }

    /// Parse the canonical protocol §6.1 `table_edit` page→daemon payload.
    /// Flattened fields and their data mirror must agree; malformed, oversized or
    /// out-of-range events fail closed (`None`) and are dropped by the router.
    fn parse_table_edit_interaction(value: &serde_json::Value) -> Option<ParsedTableEdit> {
        let mirror = match value.get("data") {
            Some(raw) => Some(raw.as_object()?),
            None => None,
        };
        if let Some(mirror) = mirror {
            const MIRROR_KEYS: [&str; 9] = [
                "overlayId",
                "rev",
                "editId",
                "cell",
                "previousValue",
                "source",
                "tsMs",
                "cardId",
                "card_id",
            ];
            if mirror.keys().any(|key| !MIRROR_KEYS.contains(&key.as_str())) {
                return None;
            }
            for key in MIRROR_KEYS {
                if let (Some(top), Some(nested)) = (value.get(key), mirror.get(key)) {
                    if top != nested {
                        return None;
                    }
                }
            }
        }
        let overlay_id = table_edit_field(value, mirror, "overlayId")?.as_str()?;
        if !table_edit_valid_id(overlay_id) {
            return None;
        }
        for key in ["cardId", "card_id"] {
            if let Some(card) = table_edit_field(value, mirror, key) {
                if card.as_str() != Some(overlay_id) {
                    return None;
                }
            }
        }
        let rev = table_edit_integer(
            table_edit_field(value, mirror, "rev"),
            TABLE_EDIT_MAX_SAFE_INTEGER,
        )?;
        let edit_id = table_edit_field(value, mirror, "editId")?.as_str()?;
        if !table_edit_valid_id(edit_id) {
            return None;
        }
        let cell = table_edit_field(value, mirror, "cell")?.as_object()?;
        let row = table_edit_integer(cell.get("row"), TABLE_EDIT_MAX_INDEX)?;
        let col = table_edit_integer(cell.get("col"), TABLE_EDIT_MAX_INDEX)?;
        let raw_value = cell.get("value")?.as_str()?;
        let cell_value = table_edit_normalize_value(raw_value);
        if cell_value.chars().count() > TABLE_EDIT_MAX_VALUE_CHARS {
            return None;
        }
        let previous_value = match table_edit_field(value, mirror, "previousValue") {
            None => None,
            Some(raw) => {
                let normalized = table_edit_normalize_value(raw.as_str()?);
                Some(normalized.chars().take(TABLE_EDIT_MAX_VALUE_CHARS).collect())
            }
        };
        let source = match table_edit_field(value, mirror, "source") {
            None => "contenteditable".to_string(),
            Some(raw) => {
                let source = raw.as_str()?;
                if source.is_empty()
                    || source.chars().count() > TABLE_EDIT_MAX_SOURCE_CHARS
                    || source.chars().any(|c| c.is_control())
                {
                    return None;
                }
                source.to_string()
            }
        };
        let ts_ms = match table_edit_field(value, mirror, "tsMs") {
            None => None,
            Some(raw) => Some(table_edit_integer(Some(raw), TABLE_EDIT_MAX_SAFE_INTEGER)?),
        };
        Some(ParsedTableEdit {
            overlay_id: overlay_id.to_string(),
            rev,
            edit_id: edit_id.to_string(),
            row,
            col,
            value: cell_value,
            previous_value,
            source,
            ts_ms,
        })
    }

    /// Return `(overlay_id/card_id, canonical data mirror)` for valid table_edit messages.
    fn table_edit_message_payload(value: &serde_json::Value) -> Option<(String, serde_json::Value)> {
        let edit = parse_table_edit_interaction(value)?;
        Some((edit.overlay_id.clone(), edit.to_data()))
    }

    /// Parse a `component_moved` interaction (issue #99): top-level `cardId`/`card_id`
    /// (or the flattened `id`) plus finite numeric `dx`/`dy` in physical screen pixels.
    /// Returns `(card_id, dx_rounded, dy_rounded)`. `rect` is intentionally not read:
    /// the daemon re-resolves geometry from the anchor (protocol.md section 4.3).
    fn parse_component_move(value: &serde_json::Value) -> Option<(String, i32, i32)> {
        let card_id = value
            .get("cardId")
            .or_else(|| value.get("card_id"))
            .or_else(|| value.get("id"))
            .and_then(|v| v.as_str())?;
        if card_id.trim().is_empty() {
            return None;
        }
        let delta = |key: &str| -> Option<i32> {
            let raw = value
                .get(key)
                // The canonical contract is top-level; nested "data" is tolerated too.
                .or_else(|| value.get("data").and_then(|data| data.get(key)))
                .and_then(|v| v.as_f64())?;
            if !raw.is_finite() {
                return None;
            }
            Some(raw.round().clamp(i32::MIN as f64, i32::MAX as f64) as i32)
        };
        Some((card_id.to_string(), delta("dx")?, delta("dy")?))
    }

    /// A queued outbox message with the safety-critical decision made ONCE, before
    /// entering the outbox lock (issue #141). Previously the mutex holder parsed
    /// every queued message with serde_json while scanning for a victim, making
    /// enqueue O(N) JSON parses on the render thread.
    struct OutboxItem {
        json: Cow<'static, str>,
        critical: bool,
    }

    fn push_outbox_message(outbox: &mut Vec<OutboxItem>, message: OutboxItem) -> bool {
        if outbox.len() < OUTBOX_CAPACITY {
            outbox.push(message);
            return true;
        }
        if !message.critical {
            return false;
        }
        if let Some(position) = outbox
            .iter()
            .position(|queued| !queued.critical)
        {
            outbox.remove(position);
            outbox.push(message);
            return true;
        }
        // All queued messages are critical: never drop a remove/clear/ink teardown.
        outbox.push(message);
        true
    }

    /// Cross-thread render outbox: IPC handlers on any thread queue component JSON here,
    /// the overlay thread drains it inside its message loop and posts into the page.
    /// WebView2 objects may only be touched on the creating thread, which is why the
    /// indirection exists.
    static WV2_OUTBOX: std::sync::Mutex<Vec<OutboxItem>> = std::sync::Mutex::new(Vec::new());

    /// Number of outbox messages dropped because `WV2_OUTBOX` was contended on the
    /// hook-safe (nonblocking) enqueue path (ADR-11). Lock-free diagnostic read,
    /// mirroring `mouse_forward_drop_count`.
    static OUTBOX_DROPS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    /// Lock-free critical fallback (ADR-13): a Treiber stack of hook-origin
    /// critical messages that could not take `WV2_OUTBOX` with `try_lock`.
    /// The hook never blocks: a CAS push is the only enqueue operation. The
    /// overlay thread drains this stack first on its next ready pump.
    struct CriticalFallbackNode {
        item: OutboxItem,
        next: *mut CriticalFallbackNode,
    }
    static CRITICAL_FALLBACK_HEAD: std::sync::atomic::AtomicPtr<CriticalFallbackNode> =
        std::sync::atomic::AtomicPtr::new(std::ptr::null_mut());
    /// Count of critical messages accepted through the lock-free fallback
    /// (a recovery, not a drop). Omitted from inputHealth when zero.
    static CRITICAL_FALLBACK_ENQUEUES: std::sync::atomic::AtomicU64 =
        std::sync::atomic::AtomicU64::new(0);

    /// Rollback switch: `INFRAME_OUTBOX_CRITICAL_FALLBACK=0` restores the old
    /// drop-under-contention behavior for emergency rollback/tests. Default is on.
    fn critical_fallback_enabled() -> bool {
        std::env::var_os("INFRAME_OUTBOX_CRITICAL_FALLBACK").map_or(true, |value| value != "0")
    }

    /// Push one critical item with a CAS loop (lock-free; callers are the LL hooks
    /// and must never wait). A Treiber stack preserves every accepted retry message.
    fn push_critical_fallback(item: OutboxItem) {
        use std::sync::atomic::Ordering;
        let node = Box::into_raw(Box::new(CriticalFallbackNode {
            item,
            next: std::ptr::null_mut(),
        }));
        let mut head = CRITICAL_FALLBACK_HEAD.load(Ordering::Acquire);
        loop {
            // SAFETY: `node` is exclusively owned by this producer until a successful
            // CAS publishes it; no other thread may read `next` before that.
            unsafe { (*node).next = head; }
            match CRITICAL_FALLBACK_HEAD.compare_exchange_weak(
                head,
                node,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => break,
                Err(observed) => head = observed,
            }
        }
        CRITICAL_FALLBACK_ENQUEUES.fetch_add(1, Ordering::Relaxed);
    }

    /// Atomically take the whole fallback stack and return items in enqueue order.
    /// Only the overlay pump calls this; taking the head clears the pending state.
    fn take_critical_fallback() -> Vec<OutboxItem> {
        use std::sync::atomic::Ordering;
        let mut cursor = CRITICAL_FALLBACK_HEAD.swap(std::ptr::null_mut(), Ordering::AcqRel);
        let mut items = Vec::new();
        while !cursor.is_null() {
            // SAFETY: swap gave this consumer exclusive ownership of the chain; every
            // node was allocated with Box::into_raw and is reclaimed exactly once here.
            let node = unsafe { Box::from_raw(cursor) };
            cursor = node.next;
            items.push(node.item);
        }
        items.reverse();
        items
    }

    /// Number of critical messages accepted by the lock-free fallback path.
    pub fn critical_fallback_count() -> u64 {
        CRITICAL_FALLBACK_ENQUEUES.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Test-only cleanup shared by outbox and spatial_ink stateful tests.
    #[cfg(test)]
    pub fn debug_clear_outbox_for_tests() {
        WV2_OUTBOX
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
        let _ = take_critical_fallback();
    }

    /// Test-only: drain and expose raw queued JSON strings so routing tests can
    /// assert byte-identical ink_key payloads after TSF pass-through.
    #[cfg(test)]
    pub fn debug_take_outbox_json_for_tests() -> Vec<String> {
        take_outbox_for_pump()
            .into_iter()
            .map(|item| item.json.into_owned())
            .collect()
    }

    /// Queue a render/control JSON message for the L1 host page. Safe from any thread.
    /// Non-hook callers keep the blocking lock and the serde_json classification.
    pub fn queue_json(json: String) {
        enqueue_outbox(Cow::Owned(json));
    }

    /// Hook-safe classified enqueue (ADR-11): the caller already knows whether the
    /// payload is safety-critical, so the LL-keyboard-hook thread skips the
    /// `serde_json::from_str` classification pass entirely and never blocks on
    /// `WV2_OUTBOX`. Under contention non-critical messages are dropped (counted by
    /// `outbox_drop_count`); critical teardown messages enter the lock-free fallback
    /// stack (ADR-13) so the next pump delivers them instead of risking a stuck page.
    /// Returns true when the message was accepted into the queue.
    pub fn queue_json_classified(json: String, critical: bool) -> bool {
        enqueue_outbox_preclassified(Cow::Owned(json), critical, true)
    }

    /// Zero-allocation variant for static JSON (e.g. the Esc forward constant on the
    /// global keyboard hook path, issue #111/#125): borrows the literal instead of
    /// allocating a String per key event.
    pub fn queue_static_json(json: &'static str) {
        enqueue_outbox(Cow::Borrowed(json));
    }

    /// Classified + zero-allocation hook-path variant of `queue_static_json`.
    pub fn queue_static_json_classified(json: &'static str, critical: bool) -> bool {
        enqueue_outbox_preclassified(Cow::Borrowed(json), critical, true)
    }

    /// Number of L1 outbox messages dropped by the hook-safe enqueue path when the
    /// outbox lock was contended (ADR-11).
    pub fn outbox_drop_count() -> u64 {
        OUTBOX_DROPS.load(std::sync::atomic::Ordering::Relaxed)
    }

    fn enqueue_outbox(message: Cow<'static, str>) {
        // Classify BEFORE taking the queue lock (issue #141).
        let critical = is_critical_outbox_message(&message);
        let _ = enqueue_outbox_preclassified(message, critical, false);
    }

    /// Shared enqueue after the criticality decision. `hook_safe` selects the
    /// nonblocking `try_lock` path used by LL-hook origins (ADR-11); other callers
    /// keep the original blocking lock.
    fn enqueue_outbox_preclassified(
        message: Cow<'static, str>,
        critical: bool,
        hook_safe: bool,
    ) -> bool {
        let item = OutboxItem { json: message, critical };
        let mut queued = false;
        if hook_safe {
            match WV2_OUTBOX.try_lock() {
                Ok(mut outbox) => queued = push_outbox_message(&mut outbox, item),
                Err(_) => {
                    if critical && critical_fallback_enabled() {
                        push_critical_fallback(item);
                        crate::overlay::request_repaint();
                        return true;
                    }
                    OUTBOX_DROPS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    return false;
                }
            }
        } else if let Ok(mut outbox) = WV2_OUTBOX.lock() {
            // Bound the queue but never drop critical teardown events (issue #110).
            queued = push_outbox_message(&mut outbox, item);
        }
        if queued {
            // The overlay thread sleeps in GetMessageW between paints — without a wake
            // the message (ink keystrokes, lifecycle teardown) starves until unrelated
            // overlay traffic happens by. The REGION message doubles as the pump tick.
            crate::overlay::request_repaint();
        }
        queued
    }

    /// Take all pending outbox work for one pump, critical fallback first. The
    /// fallback head was cleared with `swap(null)` so a successful drain clears the
    /// pending state even if the normal `WV2_OUTBOX` mutex is currently contested.
    fn take_outbox_for_pump() -> Vec<OutboxItem> {
        let mut drained = take_critical_fallback();
        if let Ok(mut outbox) = WV2_OUTBOX.lock() {
            if !outbox.is_empty() {
                drained.append(&mut outbox);
            }
        }
        drained
    }

    /// Drain the outbox into the live WebView2. Must be called on the overlay thread
    /// (the thread that ran `try_create`); a no-op everywhere else and when the layer
    /// is absent or outbox empty.
    pub fn pump_outbox() {
        // Forward queued mouse input first — clicks swallowed by the hook are user-visible
        // interactions and must not wait behind paint traffic. Runs on the overlay thread,
        // which owns the composition controller.
        let forwards: Vec<MouseForwardItem> = match MOUSE_FORWARD_QUEUE.lock() {
            Ok(mut queue) if !queue.is_empty() => std::mem::take(&mut *queue),
            _ => Vec::new(),
        };
        if !forwards.is_empty() {
            WV2_CONTROLLER2.with(|cell| {
                let borrow = cell.borrow();
                let Some(controller) = borrow.as_ref() else { return };
                use webview2_com::Microsoft::Web::WebView2::Win32::{
                    COREWEBVIEW2_MOUSE_EVENT_KIND, COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS,
                };
                WV2_COMPOSITION_CONTROLLER.with(|ccell| {
                    let cborrow = ccell.borrow();
                    let Some(composition) = cborrow.as_ref() else { return };
                    for event in forwards.iter().copied() {
                        unsafe {
                            if let Err(e) = composition.SendMouseInput(
                                COREWEBVIEW2_MOUSE_EVENT_KIND(event.kind),
                                COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS(event.mk_flags),
                                event.data as u32,
                                windows062::Win32::Foundation::POINT { x: event.x, y: event.y },
                            ) {
                                tracing::warn!("L1 SendMouseInput forward failed: {e}");
                            }
                        }
                    }
                });
                let _ = controller;
            });
        }
        // Hold everything until the page signals readiness (issue #81): draining into a
        // scriptless page silently destroys the first paint batch.
        if !PAGE_READY.load(std::sync::atomic::Ordering::Acquire) {
            return;
        }
        WV2_WEBVIEW.with(|cell| {
            let borrow = cell.borrow();
            let Some(webview) = borrow.as_ref() else {
                tracing::debug!("L1 pump: webview cell empty");
                return;
            };
            // Drain only once a live webview is present, so neither fallback nor normal
            // queued messages are consumed into a closure that can no longer deliver.
            let drained = take_outbox_for_pump();
            if drained.is_empty() {
                return;
            }
            let shared_buffer_available = SHARED_BUFFER_CAPABLE.load(std::sync::atomic::Ordering::Acquire);
            tracing::debug!(count = drained.len(), "L1 pump: posting to host page");
            for item in drained {
                if let Err(err) = deliver_outbox_message(
                    item.json.as_ref(),
                    shared_buffer_available,
                    |json| unsafe {
                        let wide: Vec<u16> =
                            json.encode_utf16().chain(std::iter::once(0)).collect();
                        webview
                            .PostWebMessageAsJson(windows062::core::PCWSTR::from_raw(wide.as_ptr()))
                            .map_err(|e| format!("{e}"))
                    },
                    |json| post_shared_buffer_to_script(webview, json),
                ) {
                    tracing::warn!("L1 host page postMessage failed: {err}");
                }
            }
        });
    }

    /// Metadata posted alongside the ArrayBuffer: the page matches this marker on
    /// its `sharedbufferreceived` listener before decoding the UTF-8 JSON bytes.
    fn shared_buffer_metadata(byte_len: usize) -> String {
        format!(
            "{{\"{}\":1,\"byteLength\":{}}}",
            L1_SHARED_BUFFER_MARKER, byte_len
        )
    }

    /// Post one outbox JSON via WebView2's shared-memory channel (issue #141,
    /// proposal 19): write UTF-8 into an OS shared buffer and hand the page an
    /// ArrayBuffer via `sharedbufferreceived` instead of a UTF-16 web message.
    /// Returns Err so the caller can fall back to PostWebMessageAsJson.
    fn post_shared_buffer_to_script(webview: &ICoreWebView2, json: &str) -> Result<(), String> {
        let environment12 = WV2_ENVIRONMENT12
            .with(|cell| cell.borrow().clone())
            .ok_or_else(|| "ICoreWebView2Environment12 unavailable".to_string())?;
        let webview17: ICoreWebView2_17 = webview
            .cast()
            .map_err(|err| format!("ICoreWebView2_17 unavailable: {err}"))?;
        let bytes = json.as_bytes();
        let size = u64::try_from(bytes.len()).map_err(|_| "payload size overflow".to_string())?;
        let shared: ICoreWebView2SharedBuffer = unsafe { environment12.CreateSharedBuffer(size) }
            .map_err(|err| format!("CreateSharedBuffer failed: {err}"))?;
        let write_result = unsafe {
            let mut ptr: *mut u8 = std::ptr::null_mut();
            match shared.Buffer(&mut ptr) {
                Ok(()) if !ptr.is_null() => {
                    std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
                    Ok(())
                }
                Ok(()) => Err("SharedBuffer::Buffer returned null".to_string()),
                Err(err) => Err(format!("SharedBuffer::Buffer failed: {err}")),
            }
        };
        if let Err(err) = write_result {
            unsafe { let _ = shared.Close(); }
            return Err(err);
        }
        let metadata_wide = wide(&shared_buffer_metadata(bytes.len()));
        let posted = unsafe {
            webview17.PostSharedBufferToScript(
                &shared,
                COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_ONLY,
                windows062::core::PCWSTR::from_raw(metadata_wide.as_ptr()),
            )
        };
        // The script holds its own reference to the ArrayBuffer; close our mapping
        // promptly (the WebView2 shared-buffer lifetime contract) on both outcomes.
        unsafe { let _ = shared.Close(); }
        posted.map_err(|err| format!("PostSharedBufferToScript failed: {err}"))
    }

    /// Patch ids whose component is rendered by the host page (issue #83): the
    /// authoritative "L1 owns this" set — covers every forwarded kind
    /// (quiz/quizDeck/diagram/chart/table/figure) instead of sniffing fields.
    static L1_OWNED_IDS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();

    fn l1_ids() -> &'static std::sync::Mutex<std::collections::HashSet<String>> {
        L1_OWNED_IDS.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()))
    }

    pub fn l1_register(id: &str) {
        if !id.is_empty() {
            if let Ok(mut set) = l1_ids().lock() {
                set.insert(id.to_string());
            }
        }
    }

    pub fn l1_unregister(id: &str) {
        if let Ok(mut set) = l1_ids().lock() {
            set.remove(id);
        }
    }

    pub fn l1_clear_owned() {
        if let Ok(mut set) = l1_ids().lock() {
            set.clear();
        }
    }

    pub fn l1_owns_id(id: &str) -> bool {
        l1_ids()
            .lock()
            .map(|set| set.contains(id))
            .unwrap_or(false)
    }

    /// True once the host page has signalled readiness — L1-owned rendering is actually
    /// visible, so native fallback rendering of the same component may be suppressed.
    pub fn is_live() -> bool {
        #[cfg(test)]
        if let Some(forced) = TEST_LIVE_OVERRIDE.with(|cell| cell.get()) {
            return forced;
        }
        PAGE_READY.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Test-only seam used by the ADR-2b fail-open tests to simulate a crashed
    /// or reloading host without a real WebView2. `None` restores PAGE_READY.
    #[cfg(test)]
    pub fn debug_set_live(live: Option<bool>) {
        TEST_LIVE_OVERRIDE.with(|cell| cell.set(live));
    }

    /// Resize the L1 surface to match the virtual screen (display change / overlay resize).
    /// Overlay-thread only.
    pub fn resize_bounds(width: i32, height: i32) {
        // WM_DISPLAYCHANGE handler in overlay.rs calls this: monitor arrangement
        // may have moved the virtual origin, so drop the cached sample (issue #141).
        invalidate_virtual_origin_cache();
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

    /// Live composition-layer handle (issue #110): creation is asynchronous, so this
    /// handle only confirms a creation request was accepted; the controller/webview
    /// live in overlay-thread TLS once the async callbacks complete.
    pub struct WebView2Layer {
        _private: (),
    }

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// Kick off transparent composition-hosted WebView2 creation inside the overlay's
    /// DComp tree (issue #110). Returns immediately — environment/controller creation
    /// is fully asynchronous and completes on the overlay thread's message pump, so
    /// present_frame() is never blocked by WebView2 cold start. Must be called on the
    /// overlay UI thread. `root_visual_raw` is the daemon's `IDCompositionVisual`
    /// pointer for the L1 container visual; COM vtables are ABI-stable so the
    /// cross-crate-version pointer pass is sound — we AddRef and hold it until the
    /// asynchronous SetRootVisualTarget call.
    pub fn try_create(
        overlay_hwnd: isize,
        root_visual_raw: *mut core::ffi::c_void,
    ) -> Result<WebView2Layer, String> {
        if overlay_hwnd == 0 || root_visual_raw.is_null() {
            return Err("invalid overlay window or L1 visual pointer".into());
        }
        if WV2_CREATE_STARTED.with(|started| started.replace(true)) {
            return Ok(WebView2Layer { _private: () });
        }
        ensure_webview2_job();
        let visual = unsafe {
            let raw = windows062::core::IUnknown::from_raw(root_visual_raw as *mut _);
            let held = raw.clone();
            std::mem::forget(raw);
            held
        };
        match start_environment_creation(overlay_hwnd, visual) {
            Ok(()) => Ok(WebView2Layer { _private: () }),
            Err(err) => {
                WV2_CREATE_STARTED.with(|started| started.set(false));
                Err(err)
            }
        }
    }

    fn start_environment_creation(
        parent_raw: isize,
        visual: windows062::core::IUnknown,
    ) -> Result<(), String> {
        // Explicit user-data folder (issue #81): null makes WebView2 write beside the
        // executable, which is read-only under Program Files and lock-conflicts across
        // concurrent test runs.
        let udf = std::env::var("LOCALAPPDATA")
            .map(|dir| format!("{dir}\\Inframe\\WebView2"))
            .unwrap_or_else(|_| "C:\\Temp\\Inframe\\WebView2".to_string());
        let udf_wide = wide(&udf);
        let handler = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(
            move |error_code, environment| {
                if let Err(err) = error_code {
                    tracing::warn!("webview2 environment creation failed: {err}");
                    return Ok(());
                }
                let Some(environment) = environment else {
                    tracing::warn!("webview2 environment creation returned null");
                    return Ok(());
                };
                if let Ok(environment8) = environment.cast::<ICoreWebView2Environment8>() {
                    webview2_job_assign_environment(&environment8);
                } else {
                    tracing::debug!("ICoreWebView2Environment8 unavailable; WebView2 process enumeration disabled");
                }
                let environment3: ICoreWebView2Environment3 = match environment.cast() {
                    Ok(env) => env,
                    Err(err) => {
                        tracing::warn!("ICoreWebView2Environment3 unavailable (runtime too old): {err}");
                        return Ok(());
                    }
                };
                // Shared-buffer factory for >16 KiB outbox payloads (issue #141).
                // Old runtimes without ICoreWebView2Environment12 keep the JSON
                // web-message path (Capability-gated per host_ready).
                match environment.cast::<ICoreWebView2Environment12>() {
                    Ok(environment12) => WV2_ENVIRONMENT12.with(|cell| {
                        *cell.borrow_mut() = Some(environment12);
                    }),
                    Err(err) => tracing::debug!(
                        "ICoreWebView2Environment12 unavailable (shared-buffer path disabled): {err}"
                    ),
                }
                let parent = HWND(parent_raw as *mut core::ffi::c_void);
                let visual_for_controller = visual.clone();
                let controller_handler =
                    CreateCoreWebView2CompositionControllerCompletedHandler::create(Box::new(
                        move |error_code, controller| {
                            if let Err(err) = error_code {
                                tracing::warn!("webview2 composition controller creation failed: {err}");
                                return Ok(());
                            }
                            let Some(controller) = controller else {
                                tracing::warn!("webview2 composition controller creation returned null");
                                return Ok(());
                            };
                            if let Err(err) =
                                finish_controller_setup(controller, parent, visual_for_controller)
                            {
                                tracing::warn!("L1 WebView2 composition controller setup failed: {err}");
                            }
                            Ok(())
                        },
                    ));
                if let Err(err) = unsafe {
                    environment3.CreateCoreWebView2CompositionController(parent, &controller_handler)
                } {
                    tracing::warn!("composition controller creation dispatch failed: {err}");
                }
                Ok(())
            },
        ));
        unsafe {
            CreateCoreWebView2EnvironmentWithOptions(
                windows062::core::PCWSTR::null(),
                windows062::core::PCWSTR::from_raw(udf_wide.as_ptr()),
                None,
                &handler,
            )
            .map_err(|err| format!("webview2 environment creation dispatch failed: {err}"))?;
        }
        Ok(())
    }

    /// Finish mounting the composition controller into the overlay's DComp tree. Runs
    /// asynchronously on the overlay thread from the controller-created callback.
    fn finish_controller_setup(
        controller: ICoreWebView2CompositionController,
        _parent: HWND,
        visual_unknown: windows062::core::IUnknown,
    ) -> Result<(), String> {
        unsafe {
            // Hand the L1 container visual to WebView2. The visual was created by the
            // daemon's own DComp device — same device, same thread — so the composition
            // controller can mount its swapchain tree underneath. `visual_unknown` is
            // our own held reference and is released when this function returns;
            // SetRootVisualTarget keeps its own AddRef.
            controller
                .SetRootVisualTarget(&visual_unknown)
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

            // Fallback/primary browser-PID attachment: assigning the browser puts
            // the WebView2 tree in the same job; later msedgewebview2.exe children
            // inherit it. The HashSet de-dups the earlier environment pass.
            let mut browser_pid = 0u32;
            match webview.BrowserProcessId(&mut browser_pid) {
                Ok(()) if browser_pid > 0 => {
                    let (attempted, failed) =
                        assign_webview2_job_candidates(Some(browser_pid), &[], webview2_job_assign_pid);
                    tracing::debug!(attempted, failed, "L1 WebView2 browser-PID job pass");
                }
                Ok(()) => tracing::warn!("L1 WebView2 BrowserProcessId returned zero"),
                Err(error) => tracing::warn!(error = %error, "L1 WebView2 BrowserProcessId unavailable"),
            }

            // Prefer the bundled L1 host page (assets/l1-host/index.html, issue #73 rich
            // components) through a virtual-host mapping (issue #141): a stable https
            // origin for CSP/storage. Fall back to the legacy file:/// URL when the
            // mapping API is unavailable and to a transparent placeholder when assets
            // are absent.
            let exe_dir = std::env::current_exe()
                .ok()
                .and_then(|exe| exe.parent().map(|p| p.to_path_buf()));
            let host_dir = exe_dir.as_deref().and_then(resolve_l1_host_dir);
            if host_dir.is_none() {
                let looked_for = exe_dir.as_deref()
                    .map(|dir| dir.join("assets").join("l1-host").join("index.html").display().to_string())
                    .unwrap_or_else(|| "<current_exe unavailable>\\assets\\l1-host\\index.html".to_string());
                tracing::error!(
                    "L1 host page missing at {looked_for}; rich components (KaTeX/Quiz/Diagram/interactive cards) will fail loudly instead of falling back to L0",
                );
            }
            let mut virtual_host_available = false;
            if let Some(dir) = host_dir.as_deref() {
                match webview.cast::<ICoreWebView2_3>() {
                    Ok(webview3) => {
                        let hostname_wide = wide(L1_HOST_VIRTUAL_HOSTNAME);
                        let folder_wide = wide(&dir.to_string_lossy());
                        match webview3.SetVirtualHostNameToFolderMapping(
                            windows062::core::PCWSTR::from_raw(hostname_wide.as_ptr()),
                            windows062::core::PCWSTR::from_raw(folder_wide.as_ptr()),
                            COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_DENY,
                        ) {
                            Ok(()) => virtual_host_available = true,
                            Err(err) => tracing::warn!(
                                "L1 virtual host mapping failed; using file URL: {err}"
                            ),
                        }
                    }
                    Err(err) => {
                        tracing::warn!("ICoreWebView2_3 unavailable; using file URL: {err}")
                    }
                }
            }
            let url = l1_host_landing_url(host_dir.as_deref(), virtual_host_available);
            // Bounds + visibility (issue #81): a fresh composition controller defaults to
            // a 0x0 invisible rect — without this nothing ever reaches the screen. The
            // overlay spans the full virtual screen, so the L1 surface matches it.
            let (vw, vh) = (
                windows::Win32::UI::WindowsAndMessaging::GetSystemMetrics(
                    windows::Win32::UI::WindowsAndMessaging::SM_CXVIRTUALSCREEN,
                ),
                windows::Win32::UI::WindowsAndMessaging::GetSystemMetrics(
                    windows::Win32::UI::WindowsAndMessaging::SM_CYVIRTUALSCREEN,
                ),
            );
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
            WV2_COMPOSITION_CONTROLLER.with(|cell| {
                *cell.borrow_mut() = Some(controller.clone());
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
                        let mut raw = windows062::core::PWSTR::null();
                        if args.WebMessageAsJson(&mut raw).is_ok() && !raw.is_null() {
                            let message = webview2_com::take_pwstr(raw);
                            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&message) {
                                let kind = value.get("kind").and_then(|k| k.as_str()).unwrap_or("");
                                tracing::debug!(kind, bytes = message.len(), payload = %message.chars().take(500).collect::<String>(), "L1 host reverse message");
                                if kind == "hit_regions" {
                                    // Field is `regions` per protocol.md (the daemon used to read
                                    // `rects` — a mismatch that silently dropped every region and
                                    // killed all L1 interaction routing). Coordinates must be
                                    // PHYSICAL pixels to hit-test against hook.pt, so prefer the
                                    // physical fields the page includes and fall back to css x/y.
                                    let regions = value
                                        .get("regions")
                                        .or_else(|| value.get("rects"))
                                        .and_then(|v| v.as_array())
                                        .map(|arr| {
                                            arr.iter()
                                                .filter_map(|entry| {
                                                    let num = |key: &str| {
                                                        entry.get(key).and_then(|v| {
                                                            v.as_f64().or_else(|| v.as_i64().map(|n| n as f64))
                                                        })
                                                    };
                                                    let x = num("physicalX").or_else(|| num("x"))?;
                                                    let y = num("physicalY").or_else(|| num("y"))?;
                                                    let width = num("physicalWidth")
                                                        .or_else(|| num("width"))
                                                        .or_else(|| num("w"))?;
                                                    let height = num("physicalHeight")
                                                        .or_else(|| num("height"))
                                                        .or_else(|| num("h"))?;
                                                    Some(HitRegion {
                                                        x: x as i32,
                                                        y: y as i32,
                                                        width: width as i32,
                                                        height: height as i32,
                                                    })
                                                })
                                                .collect::<Vec<_>>()
                                        })
                                        .unwrap_or_default();
                                    tracing::debug!(count = regions.len(), "L1 hit regions replaced");
                                    replace_hit_regions(regions);
                                }
                                if kind == "host_ready" {
                                    SHARED_BUFFER_CAPABLE.store(
                                        host_ready_advertises_shared_buffer(&value),
                                        std::sync::atomic::Ordering::Release,
                                    );
                                    PAGE_READY.store(true, std::sync::atomic::Ordering::Release);
                                    tracing::info!("L1 host page ready — flushing buffered messages");
                                    // Flush queued paint/lifecycle messages immediately instead of
                                    // waiting for the next paint/wakeup tick (issue #110): the first
                                    // batch is no longer starved behind an idle message loop.
                                    pump_outbox();
                                }
                                if kind == "ink_state" {
                                    // Page reports editor lifecycle — keeps the daemon hook
                                    // routing in sync even if activation races a disconnect.
                                    let active = value.get("active").and_then(|v| v.as_bool()).unwrap_or(false);
                                    crate::spatial_ink::ink_set_active(active);
                                }
                                if kind == "spatialInkPrompt" {
                                    let anchors = value.get("anchors").cloned().unwrap_or(serde_json::Value::Null);
                                    let trigger = value.get("submitTrigger").and_then(|v| v.as_str()).unwrap_or("enter").to_string();
                                    crate::overlay::emit_ui_event_data(
                                        "spatial-ink".to_string(),
                                        "spatialInkPrompt".to_string(),
                                        None,
                                        Some(serde_json::json!({
                                            "anchors": anchors,
                                            "submitTrigger": trigger,
                                            "submittedAtMs": value.get("submittedAtMs").cloned().unwrap_or(serde_json::Value::Null),
                                        })),
                                    );
                                }
                                if kind == "quiz_submit" || kind == "interaction" || kind == "table_edit" {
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
                                    if action == "table_edit" && (kind == "interaction" || kind == "table_edit") {
                                        // §6.1: validate and forward only canonical table_edit payloads;
                                        // malformed/oversized/out-of-range events are dropped fail-closed.
                                        match table_edit_message_payload(&value) {
                                            Some((overlay_id, data)) => crate::overlay::emit_ui_event_data(
                                                overlay_id,
                                                "table_edit".to_string(),
                                                None,
                                                Some(data),
                                            ),
                                            None => tracing::warn!(
                                                "ignored malformed L1 table_edit interaction"
                                            ),
                                        }
                                    } else if kind == "interaction" && action == "component_moved" {
                                        // Free-drag drop (issue #99): the page sends physical
                                        // screen-pixel dx/dy. Queue the move for the overlay
                                        // thread (which owns the patches) and wake it; that
                                        // thread emits the enriched component_moved UI event
                                        // once anchor/rect geometry has been written. Never
                                        // forward the raw interaction as well — it would
                                        // double-report the same drop.
                                        match parse_component_move(&value) {
                                            Some((id, dx, dy)) => {
                                                crate::overlay::queue_component_move(&id, dx, dy);
                                                crate::overlay::request_repaint();
                                            }
                                            None => tracing::warn!(
                                                "ignored malformed L1 component_moved interaction"
                                            ),
                                        }
                                    } else if kind == "interaction" {
                                        // New host page events carry their component payload at
                                        // the top level and/or under "data" (issue #110/#113):
                                        // forward it instead of dropping everything but ids.
                                        let data = interaction_payload(&value);
                                        crate::overlay::emit_ui_event_data(card_id, action, selected, data);
                                    } else {
                                        // Legacy quiz_submit keeps its original contract.
                                        crate::overlay::emit_ui_event(card_id, action, selected);
                                    }
                                }
                            }
                        }
                }
                Ok(())
            }));
            let mut token: i64 = 0;
            match webview.add_WebMessageReceived(&handler, &mut token) {
                Ok(()) => {
                    // Own the COM subscription token (issue #110): when the overlay
                    // thread TLS drops, remove_WebMessageReceived releases the handler
                    // registration instead of leaking it for process lifetime.
                    WV2_SUBSCRIPTION.with(|cell| {
                        *cell.borrow_mut() = Some(WebMessageSubscription {
                            webview: webview.clone(),
                            token,
                        });
                    });
                }
                Err(err) => tracing::warn!("L1 WebMessageReceived subscription failed: {err}"),
            }
            // No mem::forget: the WebView2 event source holds its own COM reference to
            // the handler; dropping our local reference here avoids leaking the object.

            WV2_WEBVIEW.with(|cell| {
                *cell.borrow_mut() = Some(webview);
            });



            tracing::info!("L1 transparent WebView2 composition layer initialized");
            Ok(())
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn interaction_payload_prefers_data_and_falls_back_to_top_level() {
            let with_data: serde_json::Value = serde_json::json!({
                "kind": "interaction",
                "cardId": "c1",
                "action": "select",
                "selectedIds": ["a"],
                "value": 7,
                "data": {"value": 9, "index": 2}
            });
            assert_eq!(
                interaction_payload(&with_data),
                Some(serde_json::json!({"value": 9, "index": 2}))
            );

            let top_level: serde_json::Value = serde_json::json!({
                "kind": "interaction",
                "cardId": "c1",
                "action": "select",
                "selectedIds": ["a"],
                "value": 7,
                "index": 2
            });
            assert_eq!(
                interaction_payload(&top_level),
                Some(serde_json::json!({"value": 7, "index": 2}))
            );

            let envelope_only: serde_json::Value = serde_json::json!({
                "kind": "interaction",
                "cardId": "c1",
                "action": "select"
            });
            assert_eq!(interaction_payload(&envelope_only), None);
        }


        fn table_edit_fixture() -> serde_json::Value {
            serde_json::json!({
                "kind": "interaction",
                "protocolVersion": 1,
                "cardId": "pdf-table-1",
                "overlayId": "pdf-table-1",
                "action": "table_edit",
                "event": "table_edit",
                "rev": 3,
                "editId": "pdf-table-1:3:2:1:0f8a",
                "cell": {"row": 2, "col": 1, "value": "42"},
                "previousValue": "41",
                "source": "contenteditable",
                "tsMs": 1_760_000_000_000_u64,
                "data": {
                    "overlayId": "pdf-table-1",
                    "rev": 3,
                    "editId": "pdf-table-1:3:2:1:0f8a",
                    "cell": {"row": 2, "col": 1, "value": "42"},
                    "previousValue": "41",
                    "source": "contenteditable",
                    "tsMs": 1_760_000_000_000_u64
                }
            })
        }

        #[test]
        fn table_edit_parses_canonical_contract_and_builds_data_mirror() {
            let value = table_edit_fixture();
            let parsed = parse_table_edit_interaction(&value).expect("canonical table_edit");
            assert_eq!(parsed.overlay_id, "pdf-table-1");
            assert_eq!(parsed.rev, 3);
            assert_eq!(parsed.edit_id, "pdf-table-1:3:2:1:0f8a");
            assert_eq!((parsed.row, parsed.col), (2, 1));
            assert_eq!(parsed.value, "42");
            assert_eq!(parsed.previous_value.as_deref(), Some("41"));
            assert_eq!(parsed.source, "contenteditable");
            assert_eq!(parsed.ts_ms, Some(1_760_000_000_000));
            let (overlay_id, data) = table_edit_message_payload(&value).expect("forward payload");
            assert_eq!(overlay_id, "pdf-table-1");
            assert_eq!(
                data,
                serde_json::json!({
                    "overlayId": "pdf-table-1",
                    "rev": 3,
                    "editId": "pdf-table-1:3:2:1:0f8a",
                    "cell": {"row": 2, "col": 1, "value": "42"},
                    "previousValue": "41",
                    "source": "contenteditable",
                    "tsMs": 1_760_000_000_000_u64
                })
            );
        }

        #[test]
        fn table_edit_normalizes_value_and_defaults_optional_fields() {
            let mut value = table_edit_fixture();
            value["cell"]["value"] = serde_json::json!("a\r\nb\u{0000}\tc");
            value["previousValue"] = serde_json::json!("x\r\n");
            value["data"]["cell"]["value"] = serde_json::json!("a\r\nb\u{0000}\tc");
            value["data"]["previousValue"] = serde_json::json!("x\r\n");
            let parsed = parse_table_edit_interaction(&value).expect("normalized value");
            assert_eq!(parsed.value, "a\nb\tc");
            assert_eq!(parsed.previous_value.as_deref(), Some("x\n"));

            let minimal = serde_json::json!({
                "kind": "interaction",
                "cardId": "t1",
                "overlayId": "t1",
                "action": "table_edit",
                "rev": 0,
                "editId": "e1",
                "cell": {"row": 0, "col": 0, "value": ""}
            });
            let parsed = parse_table_edit_interaction(&minimal).expect("minimal valid table_edit");
            assert_eq!(parsed.source, "contenteditable");
            assert_eq!(parsed.previous_value, None);
            assert_eq!(parsed.ts_ms, None);
            assert_eq!(parsed.value, "");
        }

        #[test]
        fn table_edit_rejects_malformed_bounds_lengths_and_conflicting_mirrors() {
            let mut bad = Vec::new();
            let mut missing_overlay = table_edit_fixture();
            missing_overlay.as_object_mut().unwrap().remove("overlayId");
            missing_overlay["data"].as_object_mut().unwrap().remove("overlayId");
            bad.push(missing_overlay);
            let mut card_mismatch = table_edit_fixture();
            card_mismatch["cardId"] = serde_json::json!("other");
            bad.push(card_mismatch);
            let mut mirror_conflict = table_edit_fixture();
            mirror_conflict["data"]["rev"] = serde_json::json!(4);
            bad.push(mirror_conflict);
            let mut mirror_not_object = table_edit_fixture();
            mirror_not_object["data"] = serde_json::json!("mirror");
            bad.push(mirror_not_object);
            let mut mirror_extra = table_edit_fixture();
            mirror_extra["data"]["unexpected"] = serde_json::json!(true);
            bad.push(mirror_extra);
            for (field, replacement) in [
                ("overlayId", serde_json::json!("")),
                ("overlayId", serde_json::json!("x".repeat(129))),
                ("overlayId", serde_json::json!("bad\nid")),
                ("editId", serde_json::json!("")),
                ("editId", serde_json::json!("x".repeat(129))),
                ("editId", serde_json::json!("bad\tid")),
                ("rev", serde_json::json!(-1)),
                ("rev", serde_json::json!(1.5)),
                ("rev", serde_json::json!("3")),
                ("rev", serde_json::json!(9_007_199_254_740_992_u64)),
                ("previousValue", serde_json::json!(7)),
                ("source", serde_json::json!("")),
                ("source", serde_json::json!("x".repeat(33))),
                ("source", serde_json::json!("bad\nsource")),
                ("tsMs", serde_json::json!(-1)),
                ("tsMs", serde_json::json!(1.5)),
            ] {
                let mut candidate = table_edit_fixture();
                candidate[field] = replacement.clone();
                if candidate["data"].get(field).is_some() {
                    candidate["data"][field] = replacement;
                }
                bad.push(candidate);
            }
            for (field, replacement) in [
                ("row", serde_json::json!(-1)),
                ("row", serde_json::json!(1.5)),
                ("row", serde_json::json!(4_294_967_296_u64)),
                ("row", serde_json::json!("2")),
                ("col", serde_json::json!(-1)),
                ("col", serde_json::json!(1.5)),
                ("col", serde_json::json!(4_294_967_296_u64)),
                ("col", serde_json::json!("1")),
                ("value", serde_json::json!(42)),
            ] {
                let mut candidate = table_edit_fixture();
                candidate["cell"][field] = replacement.clone();
                candidate["data"]["cell"][field] = replacement;
                bad.push(candidate);
            }
            let mut oversize = table_edit_fixture();
            let long_value = serde_json::json!("x".repeat(4097));
            oversize["cell"]["value"] = long_value.clone();
            oversize["data"]["cell"]["value"] = long_value;
            bad.push(oversize);
            let mut missing_cell = table_edit_fixture();
            missing_cell.as_object_mut().unwrap().remove("cell");
            missing_cell["data"].as_object_mut().unwrap().remove("cell");
            bad.push(missing_cell);
            for candidate in bad {
                assert_eq!(
                    parse_table_edit_interaction(&candidate),
                    None,
                    "must reject {candidate}"
                );
                assert_eq!(table_edit_message_payload(&candidate), None);
            }

            let mut limit = table_edit_fixture();
            let exact = serde_json::json!("x".repeat(4096));
            limit["cell"]["value"] = exact.clone();
            limit["data"]["cell"]["value"] = exact;
            limit["cell"]["row"] = serde_json::json!(u32::MAX);
            limit["data"]["cell"]["row"] = serde_json::json!(u32::MAX);
            let parsed = parse_table_edit_interaction(&limit).expect("4096-char and max-index boundary accepted");
            assert_eq!(parsed.value.chars().count(), 4096);
            assert_eq!(parsed.row, u32::MAX as u64);
        }

        #[test]
        fn component_moved_parses_top_level_contract_and_rounds_physical_deltas() {
            let value = serde_json::json!({
                "kind": "interaction",
                "protocolVersion": 1,
                "cardId": "sales-chart",
                "action": "component_moved",
                "event": "component_moved",
                "id": "sales-chart",
                "dx": 12.4,
                "dy": -7.6,
                "rect": {"x": 1080, "y": 240, "width": 520, "height": 300},
                "devicePixelRatio": 1.5
            });
            assert_eq!(
                parse_component_move(&value),
                Some(("sales-chart".to_string(), 12, -8))
            );
        }

        #[test]
        fn component_moved_accepts_snake_case_card_id_and_flattened_id() {
            let snake = serde_json::json!({
                "kind": "interaction",
                "card_id": "c1",
                "action": "component_moved",
                "dx": -3.5,
                "dy": 0
            });
            assert_eq!(
                parse_component_move(&snake),
                Some(("c1".to_string(), -4, 0))
            );
            let flattened = serde_json::json!({
                "kind": "interaction",
                "action": "component_moved",
                "id": "c2",
                "dx": 1,
                "dy": 2
            });
            assert_eq!(
                parse_component_move(&flattened),
                Some(("c2".to_string(), 1, 2))
            );
        }

        #[test]
        fn component_moved_rejects_missing_nonfinite_or_empty_fields() {
            let nonfinite = serde_json::json!({
                "cardId": "c1",
                "dx": f64::INFINITY,
                "dy": 2
            });
            for bad in [
                serde_json::json!({"cardId": "c1", "dx": 1}),
                serde_json::json!({"cardId": "c1", "dx": "5", "dy": 2}),
                serde_json::json!({"cardId": "c1", "dx": null, "dy": 2}),
                serde_json::json!({"cardId": "", "dx": 1, "dy": 2}),
                serde_json::json!({"dx": 1, "dy": 2}),
                nonfinite,
            ] {
                assert_eq!(parse_component_move(&bad), None, "must reject {bad}");
            }
            // A zero delta is still a valid move (no-op geometry, but an event).
            let zero = serde_json::json!({"cardId": "c1", "dx": 0, "dy": 0});
            assert_eq!(
                parse_component_move(&zero),
                Some(("c1".to_string(), 0, 0))
            );
        }

        #[test]
        fn surface_coord_subtracts_negative_virtual_origin() {
            assert_eq!(surface_coord(-2000, -1920), -80);
            assert_eq!(surface_coord(100, -1920), 2020);
            assert_eq!(surface_coord(100, 0), 100);
        }

        #[test]
        fn surface_coord_saturates_instead_of_overflowing() {
            assert_eq!(surface_coord(i32::MIN, i32::MAX), i32::MIN);
            assert_eq!(surface_coord(i32::MAX, i32::MIN), i32::MAX);
        }

        fn mouse_item(kind: i32, x: i32, y: i32, mk_flags: i32) -> MouseForwardItem {
            MouseForwardItem { kind, data: 0, x, y, mk_flags }
        }

        fn outbox_item(json: Cow<'static, str>) -> OutboxItem {
            let critical = is_critical_outbox_message(&json);
            OutboxItem { json, critical }
        }

        #[test]
        fn virtual_origin_is_cached_until_invalidated() {
            use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
            let generation = AtomicU64::new(0);
            let cached_generation = AtomicU64::new(u64::MAX);
            let packed = AtomicI64::new(0);
            let calls = std::cell::Cell::new(0u32);
            let sample = || {
                calls.set(calls.get() + 1);
                if calls.get() == 1 { (-1920, -1080) } else { (0, 0) }
            };
            assert_eq!(
                cached_virtual_origin(&generation, &cached_generation, &packed, sample),
                (-1920, -1080)
            );
            assert_eq!(
                cached_virtual_origin(&generation, &cached_generation, &packed, sample),
                (-1920, -1080)
            );
            assert_eq!(calls.get(), 1, "second read must hit the cache");
            generation.fetch_add(1, Ordering::AcqRel);
            assert_eq!(
                cached_virtual_origin(&generation, &cached_generation, &packed, sample),
                (0, 0)
            );
            assert_eq!(calls.get(), 2, "invalidation must resample once");
            assert_eq!(
                cached_virtual_origin(&generation, &cached_generation, &packed, sample),
                (0, 0)
            );
            assert_eq!(calls.get(), 2);
        }

        #[test]
        fn virtual_origin_invalidation_during_sample_is_not_lost() {
            use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
            let generation = AtomicU64::new(0);
            let cached_generation = AtomicU64::new(u64::MAX);
            let packed = AtomicI64::new(0);
            let calls = std::cell::Cell::new(0u32);
            let sample = || {
                calls.set(calls.get() + 1);
                // Simulate WM_DISPLAYCHANGE (invalidate) landing while the sample
                // is in flight: the stale stamp must force a fresh sample next time.
                generation.fetch_add(1, Ordering::AcqRel);
                if calls.get() == 1 { (-1920, 0) } else { (0, 0) }
            };
            assert_eq!(
                cached_virtual_origin(&generation, &cached_generation, &packed, sample),
                (-1920, 0)
            );
            assert_eq!(
                cached_virtual_origin(&generation, &cached_generation, &packed, sample),
                (0, 0)
            );
            assert_eq!(calls.get(), 2);
        }

        #[test]
        fn virtual_origin_pack_roundtrips_extremes() {
            for (x, y) in [(0, 0), (-1920, -1080), (i32::MIN, i32::MAX), (-1, -1), (i32::MAX, i32::MIN)] {
                assert_eq!(unpack_virtual_origin(pack_virtual_origin(x, y)), (x, y));
            }
        }

        #[test]
        fn mouse_forward_keeps_per_event_mk_flags_snapshot() {
            let mut queue: Vec<MouseForwardItem> = Vec::new();
            assert!(push_mouse_forward(&mut queue, mouse_item(512, 10, 10, MK_LBUTTON)));
            assert!(push_mouse_forward(&mut queue, mouse_item(512, 14, 14, MK_LBUTTON | MK_SHIFT)));
            assert!(push_mouse_forward(&mut queue, mouse_item(MOUSE_KIND_LBUTTON_UP, 16, 16, MK_SHIFT)));
            // Draining as one batch must not overwrite earlier snapshots with a single
            // current_mk_flags() sampled at pump time.
            let flags: Vec<i32> = queue.iter().map(|e| e.mk_flags).collect();
            assert_eq!(flags, vec![MK_LBUTTON, MK_LBUTTON | MK_SHIFT, MK_SHIFT]);
            assert_eq!(queue[0].kind, 512);
            assert_eq!(queue[2].kind, MOUSE_KIND_LBUTTON_UP);
        }

        #[test]
        fn full_mouse_queue_keeps_lbutton_up() {
            let mut queue: Vec<MouseForwardItem> = Vec::new();
            for i in 0..MOUSE_FORWARD_QUEUE_CAPACITY {
                assert!(push_mouse_forward(&mut queue, mouse_item(512, i as i32, 0, 0)));
            }
            // Non-critical move is dropped when full.
            assert!(!push_mouse_forward(&mut queue, mouse_item(512, 999, 999, 0)));
            // Button-up evicts an older move and is delivered.
            assert!(push_mouse_forward(&mut queue, mouse_item(MOUSE_KIND_LBUTTON_UP, 5, 5, 0)));
            assert_eq!(queue.len(), MOUSE_FORWARD_QUEUE_CAPACITY);
            assert_eq!(queue.last().map(|e| e.kind), Some(MOUSE_KIND_LBUTTON_UP));
        }

        #[test]
        fn full_mouse_queue_of_ups_never_drops_an_up() {
            let mut queue: Vec<MouseForwardItem> = Vec::new();
            for _ in 0..MOUSE_FORWARD_QUEUE_CAPACITY {
                assert!(push_mouse_forward(&mut queue, mouse_item(MOUSE_KIND_LBUTTON_UP, 0, 0, 0)));
            }
            assert!(push_mouse_forward(&mut queue, mouse_item(MOUSE_KIND_LBUTTON_UP, 1, 0, 0)));
            assert_eq!(queue.len(), MOUSE_FORWARD_QUEUE_CAPACITY + 1);
            assert!(queue.iter().all(|e| e.kind == MOUSE_KIND_LBUTTON_UP));
        }

        #[test]
        fn queue_mouse_forward_data_does_not_block_on_a_held_queue_lock() {
            let before = mouse_forward_drop_count();
            let held = MOUSE_FORWARD_QUEUE.lock().expect("queue lock");
            let started = std::time::Instant::now();
            queue_mouse_forward_data(512, 0, 100, 100);
            let elapsed = started.elapsed();
            drop(held);
            assert!(
                elapsed < std::time::Duration::from_millis(500),
                "hook path blocked {elapsed:?} on a contended queue lock"
            );
            assert_eq!(
                mouse_forward_drop_count(),
                before + 1,
                "a contention drop must increment the atomic drop count"
            );
            assert!(
                MOUSE_FORWARD_QUEUE.try_lock().expect("queue lock").is_empty(),
                "the contended call must not mutate the queue"
            );
            // The ordinary unlocked path still enqueues (drain semantics unchanged).
            queue_mouse_forward_data(512, 0, 100, 100);
            assert_eq!(
                MOUSE_FORWARD_QUEUE.lock().expect("queue lock").len(),
                1,
                "queueing must still work once the lock is free"
            );
            MOUSE_FORWARD_QUEUE.lock().expect("queue lock").clear();
        }

        #[test]
        fn critical_outbox_messages_are_recognized() {
            assert!(is_critical_outbox_message(r#"{"kind":"ink_deactivate"}"#));
            assert!(is_critical_outbox_message(r#"{"kind":"lifecycle","op":"remove","id":"a"}"#));
            assert!(is_critical_outbox_message(r#"{"kind":"lifecycle","op":"clear_all"}"#));
            assert!(is_critical_outbox_message(r#"{"kind":"lifecycle","op":"cancel"}"#));
            assert!(!is_critical_outbox_message(r#"{"kind":"render","component":{}}"#));
            assert!(!is_critical_outbox_message("not json"));
        }

        /// Serialize with the other crate-wide stateful tests (spatial_ink's TTL
        /// test can enqueue an ink_deactivate through the global outbox) and start
        /// and end each outbox test with an empty queue.
        struct OutboxTestScope {
            _serial: std::sync::MutexGuard<'static, ()>,
        }

        impl OutboxTestScope {
            fn new() -> Self {
                let serial = crate::claims::test_guard();
                debug_clear_outbox_for_tests();
                Self { _serial: serial }
            }
        }

        impl Drop for OutboxTestScope {
            fn drop(&mut self) {
                debug_clear_outbox_for_tests();
            }
        }

        fn classify_calls() -> u64 {
            CRITICAL_CLASSIFY_CALLS.with(|calls| calls.get())
        }

        #[test]
        fn preclassified_outbox_enqueue_skips_the_critical_parser() {
            let _scope = OutboxTestScope::new();
            let before = classify_calls();
            assert!(queue_json_classified(
                r#"{"kind":"ink_key","vk":65,"down":true}"#.to_string(),
                false
            ));
            assert_eq!(
                classify_calls(),
                before,
                "preclassified hook enqueue must not run is_critical_outbox_message"
            );
            assert!(queue_static_json_classified(
                r#"{"kind":"key","key":"escape"}"#,
                false
            ));
            assert_eq!(classify_calls(), before);

            // Compatibility path: queue_json still classifies via the parser.
            queue_json(r#"{"kind":"lifecycle","op":"remove","id":"a"}"#.to_string());
            assert_eq!(classify_calls(), before + 1);
            let outbox = WV2_OUTBOX.lock().unwrap_or_else(|p| p.into_inner());
            assert_eq!(outbox.len(), 3);
            assert!(!outbox[0].critical);
            assert!(!outbox[1].critical);
            assert!(outbox[2].critical, "slow path classification stays intact");
        }

        #[test]
        fn hook_safe_outbox_enqueue_try_lock_is_nonblocking_and_preserves_critical() {
            let _scope = OutboxTestScope::new();
            let before = outbox_drop_count();
            let held = WV2_OUTBOX.lock().unwrap_or_else(|p| p.into_inner());
            let started = std::time::Instant::now();
            let queued = queue_json_classified(r#"{"kind":"ink_key"}"#.to_string(), false);
            let elapsed = started.elapsed();
            drop(held);
            assert!(!queued, "contended hook enqueue must report the drop");
            assert!(
                elapsed < std::time::Duration::from_millis(500),
                "hook-safe outbox enqueue blocked {elapsed:?} on a held lock"
            );
            assert_eq!(outbox_drop_count(), before + 1);
            assert!(WV2_OUTBOX.lock().unwrap_or_else(|p| p.into_inner()).is_empty());

            // Critical teardown on a contended lock takes the lock-free fallback: the
            // hook returns immediately, no drop is recorded, and the next pump drains it.
            let before_fallback = critical_fallback_count();
            let held = WV2_OUTBOX.lock().unwrap_or_else(|p| p.into_inner());
            let started = std::time::Instant::now();
            assert!(queue_static_json_classified(
                crate::spatial_ink::INK_DEACTIVATE_JSON,
                true
            ));
            let elapsed = started.elapsed();
            drop(held);
            assert!(
                elapsed < std::time::Duration::from_millis(500),
                "critical fallback hook enqueue blocked {elapsed:?} on a held lock"
            );
            assert_eq!(outbox_drop_count(), before + 1, "fallback is not a drop");
            assert_eq!(critical_fallback_count(), before_fallback + 1);
            let drained = take_outbox_for_pump();
            assert_eq!(drained.len(), 1, "the next pump must deliver the critical fallback");
            assert!(drained[0].critical);
            assert_eq!(drained[0].json, crate::spatial_ink::INK_DEACTIVATE_JSON);
            assert!(take_outbox_for_pump().is_empty(), "fallback flag must clear after drain");

            // Once the lock is free the same hook-path enqueue is accepted again.
            assert!(queue_json_classified(r#"{"kind":"ink_key"}"#.to_string(), false));
            assert_eq!(outbox_drop_count(), before + 1, "success must not count as a drop");
            assert_eq!(take_outbox_for_pump().len(), 1);
        }

        #[test]
        fn critical_fallback_preserves_fifo_and_pump_drains_it_before_normal_queue() {
            let _scope = OutboxTestScope::new();
            let before_fallback = critical_fallback_count();
            let first = r#"{"kind":"ink_deactivate","n":1}"#;
            let second = r#"{"kind":"ink_deactivate","n":2}"#;
            {
                let _held = WV2_OUTBOX.lock().unwrap_or_else(|p| p.into_inner());
                assert!(queue_json_classified(first.to_string(), true));
                assert!(queue_static_json_classified(second, true));
            }
            assert_eq!(critical_fallback_count(), before_fallback + 2);
            assert!(queue_json_classified(r#"{"kind":"ink_key"}"#.to_string(), false));
            let drained = take_outbox_for_pump();
            let json: Vec<&str> = drained.iter().map(|item| item.json.as_ref()).collect();
            assert_eq!(json, vec![first, second, r#"{"kind":"ink_key"}"#]);
            assert!(drained[0].critical && drained[1].critical && !drained[2].critical);
            assert!(take_outbox_for_pump().is_empty());
        }

        #[test]
        fn critical_fallback_env_zero_restores_counted_drop() {
            let _scope = OutboxTestScope::new();
            let key = "INFRAME_OUTBOX_CRITICAL_FALLBACK";
            let previous = std::env::var_os(key);
            std::env::set_var(key, "0");
            let before_drops = outbox_drop_count();
            let before_fallback = critical_fallback_count();
            {
                let _held = WV2_OUTBOX.lock().unwrap_or_else(|p| p.into_inner());
                assert!(!queue_static_json_classified(
                    crate::spatial_ink::INK_DEACTIVATE_JSON,
                    true
                ));
            }
            assert_eq!(outbox_drop_count(), before_drops + 1);
            assert_eq!(critical_fallback_count(), before_fallback);
            assert!(take_outbox_for_pump().is_empty(), "disabled fallback must not enqueue");
            match previous {
                Some(value) => std::env::set_var(key, value),
                None => std::env::remove_var(key),
            }
        }

        #[test]
        fn classified_hook_enqueue_preserves_capacity_and_critical_policy() {
            let _scope = OutboxTestScope::new();
            for i in 0..OUTBOX_CAPACITY {
                assert!(queue_json_classified(
                    format!(r#"{{"kind":"ink_key","i":{i}}}"#),
                    false
                ));
            }
            assert_eq!(
                WV2_OUTBOX.lock().unwrap_or_else(|p| p.into_inner()).len(),
                OUTBOX_CAPACITY
            );
            assert!(!queue_json_classified(r#"{"kind":"ink_key"}"#.to_string(), false));
            assert_eq!(
                WV2_OUTBOX.lock().unwrap_or_else(|p| p.into_inner()).len(),
                OUTBOX_CAPACITY
            );

            // A known-critical hook event evicts an older noncritical entry.
            assert!(queue_json_classified(
                r#"{"kind":"lifecycle","op":"remove","id":"a"}"#.to_string(),
                true
            ));
            assert!(queue_static_json_classified(r#"{"kind":"ink_deactivate"}"#, true));
            {
                let outbox = WV2_OUTBOX.lock().unwrap_or_else(|p| p.into_inner());
                assert_eq!(outbox.len(), OUTBOX_CAPACITY);
                assert!(outbox[OUTBOX_CAPACITY - 1].critical);
                assert!(outbox.iter().any(|m| m.json.contains("\"remove\"")));
                assert!(outbox.iter().any(|m| m.json.contains("ink_deactivate")));
            }

            // An all-critical queue never loses a critical entry to capacity.
            for _ in 0..OUTBOX_CAPACITY + 8 {
                assert!(queue_json_classified(
                    r#"{"kind":"ink_deactivate"}"#.to_string(),
                    true
                ));
            }
            let outbox = WV2_OUTBOX.lock().unwrap_or_else(|p| p.into_inner());
            assert!(
                outbox.len() > OUTBOX_CAPACITY,
                "critical overflow must be kept, not silently dropped"
            );
            assert!(outbox.iter().all(|m| m.critical));
        }

        #[test]
        fn static_escape_classified_enqueue_borrows_the_literal() {
            let _scope = OutboxTestScope::new();
            let esc = crate::input_preemption::ESC_FORWARD_JSON;
            let before = classify_calls();
            assert!(queue_static_json_classified(esc, false));
            assert_eq!(classify_calls(), before);
            let outbox = WV2_OUTBOX.lock().unwrap_or_else(|p| p.into_inner());
            assert_eq!(outbox.len(), 1);
            assert!(!outbox[0].critical);
            match &outbox[0].json {
                Cow::Borrowed(literal) => {
                    assert_eq!(
                        literal.as_ptr(),
                        esc.as_ptr(),
                        "static Esc payload must borrow the literal (zero allocation)"
                    );
                    assert_eq!(*literal, esc);
                }
                Cow::Owned(_) => panic!("static Esc payload must not allocate a String"),
            }
        }

        #[test]
        fn full_outbox_never_drops_remove_clear_or_ink_deactivate() {
            let mut outbox: Vec<OutboxItem> = Vec::new();
            for i in 0..OUTBOX_CAPACITY {
                assert!(push_outbox_message(
                    &mut outbox,
                    outbox_item(Cow::Owned(format!(r#"{{"kind":"render","i":{i}}}"#)))
                ));
            }
            // Ordinary paint traffic is dropped under pressure.
            assert!(!push_outbox_message(
                &mut outbox,
                outbox_item(Cow::Borrowed(r#"{"kind":"render","component":{}}"#))
            ));
            // Critical control messages evict older render traffic and survive.
            assert!(push_outbox_message(
                &mut outbox,
                outbox_item(Cow::Borrowed(r#"{"kind":"lifecycle","op":"remove","id":"a"}"#))
            ));
            assert!(push_outbox_message(
                &mut outbox,
                outbox_item(Cow::Borrowed(r#"{"kind":"lifecycle","op":"clear_all"}"#))
            ));
            assert!(push_outbox_message(
                &mut outbox,
                outbox_item(Cow::Borrowed(r#"{"kind":"ink_deactivate"}"#))
            ));
            assert_eq!(outbox.len(), OUTBOX_CAPACITY);
            assert!(outbox.last().unwrap().critical);
            assert!(outbox.iter().any(|m| m.json.contains("\"clear_all\"")));
            assert!(outbox.iter().any(|m| m.json.contains("ink_deactivate")));
        }

        #[test]
        fn full_outbox_of_only_critical_messages_keeps_all() {
            let mut outbox: Vec<OutboxItem> = Vec::new();
            for _ in 0..OUTBOX_CAPACITY {
                assert!(push_outbox_message(
                    &mut outbox,
                    outbox_item(Cow::Borrowed(r#"{"kind":"ink_deactivate"}"#))
                ));
            }
            assert!(push_outbox_message(
                &mut outbox,
                outbox_item(Cow::Borrowed(r#"{"kind":"lifecycle","op":"remove","id":"z"}"#))
            ));
            assert_eq!(outbox.len(), OUTBOX_CAPACITY + 1);
            assert!(outbox.last().unwrap().json.contains("remove"));
        }

        #[test]
        fn outbox_stress_keeps_critical_frames_ordered_under_render_overflow() {
            let mut outbox: Vec<OutboxItem> = Vec::new();
            for i in 0..OUTBOX_CAPACITY {
                assert!(push_outbox_message(
                    &mut outbox,
                    outbox_item(Cow::Owned(format!(r#"{{"kind":"render","i":{i}}}"#)))
                ));
            }
            let critical_frames = [
                r#"{"kind":"lifecycle","op":"remove","id":"a"}"#,
                r#"{"kind":"lifecycle","op":"remove","id":"b"}"#,
                r#"{"kind":"ink_deactivate"}"#,
                r#"{"kind":"lifecycle","op":"clear_all"}"#,
            ];
            for frame in critical_frames {
                assert!(push_outbox_message(&mut outbox, outbox_item(Cow::Borrowed(frame))));
            }
            // Normal overflow after the critical burst must be dropped, not displace them.
            for i in 0..OUTBOX_CAPACITY {
                assert!(!push_outbox_message(
                    &mut outbox,
                    outbox_item(Cow::Owned(format!(r#"{{"kind":"render","late":{i}}}"#)))
                ));
            }
            assert_eq!(outbox.len(), OUTBOX_CAPACITY);
            let critical: Vec<&str> = outbox.iter().filter(|i| i.critical).map(|i| i.json.as_ref()).collect();
            assert_eq!(critical, critical_frames);
            assert!(outbox[OUTBOX_CAPACITY - critical_frames.len()..].iter().all(|i| i.critical));
        }

        #[test]
        fn outbox_delivery_threshold_is_strictly_greater_than_16kb() {
            assert_eq!(outbox_delivery(0, true), OutboxDelivery::WebMessage);
            assert_eq!(outbox_delivery(L1_SHARED_BUFFER_THRESHOLD - 1, true), OutboxDelivery::WebMessage);
            assert_eq!(outbox_delivery(L1_SHARED_BUFFER_THRESHOLD, true), OutboxDelivery::WebMessage);
            assert_eq!(outbox_delivery(L1_SHARED_BUFFER_THRESHOLD + 1, true), OutboxDelivery::SharedBuffer);
            assert_eq!(outbox_delivery(4 * 1024 * 1024, true), OutboxDelivery::SharedBuffer);
            assert_eq!(outbox_delivery(L1_SHARED_BUFFER_THRESHOLD + 1, false), OutboxDelivery::WebMessage);
        }

        #[test]
        fn small_payloads_stay_on_post_web_message_and_never_touch_shared_buffer() {
            for len in [0usize, 1, L1_SHARED_BUFFER_THRESHOLD - 1, L1_SHARED_BUFFER_THRESHOLD] {
                let json = "x".repeat(len);
                let web_calls = std::cell::Cell::new(0u32);
                let shared_calls = std::cell::Cell::new(0u32);
                let result = deliver_outbox_message(
                    &json,
                    true,
                    |_| { web_calls.set(web_calls.get() + 1); Ok(()) },
                    |_| { shared_calls.set(shared_calls.get() + 1); Ok(()) },
                );
                assert!(result.is_ok());
                assert_eq!(web_calls.get(), 1, "len {len} must use PostWebMessageAsJson");
                assert_eq!(shared_calls.get(), 0, "len {len} must not allocate a shared buffer");
            }
        }

        #[test]
        fn large_payload_uses_shared_buffer_without_post_web_message() {
            let json = "x".repeat(L1_SHARED_BUFFER_THRESHOLD + 1);
            let web_called = std::cell::Cell::new(false);
            let result = deliver_outbox_message(
                &json,
                true,
                |_| { web_called.set(true); Ok(()) },
                |payload| { assert_eq!(payload.len(), L1_SHARED_BUFFER_THRESHOLD + 1); Ok(()) },
            );
            assert!(result.is_ok());
            assert!(!web_called.get(), "large payload must not be serialized as a web message");
        }

        #[test]
        fn shared_buffer_failure_falls_back_to_post_web_message() {
            let json = "x".repeat(L1_SHARED_BUFFER_THRESHOLD + 1);
            let web_payloads = std::cell::RefCell::new(Vec::new());
            let result = deliver_outbox_message(
                &json,
                true,
                |payload| { web_payloads.borrow_mut().push(payload.len()); Ok(()) },
                |_| Err("ICoreWebView2_17 unavailable".to_string()),
            );
            assert!(result.is_ok());
            assert_eq!(*web_payloads.borrow(), vec![L1_SHARED_BUFFER_THRESHOLD + 1]);
        }

        #[test]
        fn large_payload_without_host_capability_uses_web_message_fallback() {
            let json = "x".repeat(L1_SHARED_BUFFER_THRESHOLD * 2);
            let shared_called = std::cell::Cell::new(false);
            let result = deliver_outbox_message(
                &json,
                false,
                |payload| { assert_eq!(payload.len(), L1_SHARED_BUFFER_THRESHOLD * 2); Ok(()) },
                |_| { shared_called.set(true); Ok(()) },
            );
            assert!(result.is_ok());
            assert!(!shared_called.get());
        }

        #[test]
        fn shared_buffer_metadata_carries_marker_and_exact_byte_length() {
            let metadata = shared_buffer_metadata(20000);
            let value: serde_json::Value = serde_json::from_str(&metadata).expect("metadata is JSON");
            assert_eq!(value.get(L1_SHARED_BUFFER_MARKER).and_then(|v| v.as_u64()), Some(1));
            assert_eq!(value.get("byteLength").and_then(|v| v.as_u64()), Some(20000));
        }

        #[test]
        fn host_ready_capabilities_gate_the_shared_buffer_path() {
            assert!(host_ready_advertises_shared_buffer(&serde_json::json!({
                "kind": "host_ready",
                "capabilities": ["quiz_card", "shared_buffer"]
            })));
            assert!(!host_ready_advertises_shared_buffer(&serde_json::json!({
                "kind": "host_ready",
                "capabilities": ["quiz_card", "live_surface"]
            })));
            assert!(!host_ready_advertises_shared_buffer(&serde_json::json!({"kind": "host_ready"})));
        }

        #[test]
        fn virtual_host_landing_url_is_https_with_reserved_invalid_tld() {
            let url = l1_host_virtual_url(L1_HOST_VIRTUAL_HOSTNAME);
            assert_eq!(url, "https://inframe.l1-host.invalid/index.html");
            assert!(L1_HOST_VIRTUAL_HOSTNAME.ends_with(".invalid"));
            assert!(!L1_HOST_VIRTUAL_HOSTNAME.contains('/'));
            assert!(!url.contains('\\'));
        }

        #[test]
        fn landing_page_prefers_virtual_host_and_falls_back_to_file_then_placeholder() {
            let dir = tempfile::tempdir().unwrap();
            std::fs::write(dir.path().join("index.html"), "<html></html>").unwrap();
            let host_dir = Some(dir.path());
            assert_eq!(
                l1_host_landing_url(host_dir, true),
                l1_host_virtual_url(L1_HOST_VIRTUAL_HOSTNAME)
            );
            let fallback = l1_host_landing_url(host_dir, false);
            assert!(fallback.starts_with("file:///"), "file URL fallback: {fallback}");
            assert!(fallback.ends_with("/index.html"));
            assert!(!fallback.contains('\\'));
            assert_eq!(l1_host_landing_url(None, true), L1_HOST_PLACEHOLDER_URL);
            let empty = tempfile::tempdir().unwrap();
            assert_eq!(l1_host_landing_url(Some(empty.path()), true), L1_HOST_PLACEHOLDER_URL);
        }

        #[test]
        fn resolve_l1_host_dir_requires_index_beside_the_executable() {
            let root = tempfile::tempdir().unwrap();
            assert!(resolve_l1_host_dir(root.path()).is_none());
            let host = root.path().join("assets").join("l1-host");
            std::fs::create_dir_all(&host).unwrap();
            std::fs::write(host.join("host.js"), "// host").unwrap();
            assert!(resolve_l1_host_dir(root.path()).is_none(), "index.html is the readiness sentinel");
            std::fs::write(host.join("host.css"), "").unwrap();
            std::fs::write(host.join("index.html"), "<html></html>").unwrap();
            assert_eq!(resolve_l1_host_dir(root.path()), Some(host));
        }

        #[test]
        fn l1_host_unavailable_reason_includes_lookup_path_and_distinguishes_missing_vs_not_ready() {
            let root = tempfile::tempdir().unwrap();
            let expected_index = root.path().join("assets").join("l1-host").join("index.html");
            let missing = l1_host_unavailable_reason_for(Some(root.path()));
            assert!(missing.contains(&expected_index.display().to_string()), "missing path must be explicit: {missing}");
            assert!(missing.contains("missing"), "{missing}");
            std::fs::create_dir_all(expected_index.parent().unwrap()).unwrap();
            std::fs::write(&expected_index, "<html></html>").unwrap();
            let not_ready = l1_host_unavailable_reason_for(Some(root.path()));
            assert!(not_ready.contains(&expected_index.display().to_string()), "not-ready path must be explicit: {not_ready}");
            assert!(not_ready.contains("PAGE_READY"), "{not_ready}");
            assert!(l1_host_unavailable_reason_for(None).contains("current executable"));
        }

        #[test]
        fn webview2_job_pid_plan_prioritizes_browser_dedups_and_drops_invalid_pids() {
            assert_eq!(
                webview2_job_pid_plan(Some(42), &[99, 7, 42, 7, 0, -1]),
                vec![42, 7, 99]
            );
            assert_eq!(webview2_job_pid_plan(None, &[9, 3, 9]), vec![3, 9]);
            assert!(webview2_job_pid_plan(Some(0), &[0, -7]).is_empty());
        }

        #[test]
        fn webview2_job_assignment_continues_after_a_rejected_pid_and_reports_the_failure() {
            let mut seen = Vec::new();
            let (attempted, failed) = assign_webview2_job_candidates(
                Some(10),
                &[0, -4, 11, 11, 12],
                |pid| {
                    seen.push(pid);
                    if pid == 11 { Err("access denied for test".to_string()) } else { Ok(()) }
                },
            );
            assert_eq!(seen, vec![10, 11, 12], "browser first, invalid/duplicate PIDs dropped");
            assert_eq!((attempted, failed), (3, 1), "one failure is logged/counted without aborting the tree");
        }
    }
}

#[cfg(windows)]
pub use platform::{critical_fallback_count, hit_test, is_live, l1_clear_owned, l1_host_unavailable_reason, l1_owns_id, l1_register, l1_unregister, resolve_l1_host_dir, mouse_forward_drop_count, outbox_drop_count, pump_outbox, queue_json, queue_json_classified, queue_static_json, queue_static_json_classified, queue_mouse_forward, queue_mouse_forward_wheel, resize_bounds, set_visible, try_create, WebView2Layer};

#[cfg(all(windows, test))]
pub(crate) use platform::{debug_clear_outbox_for_tests, debug_set_live, debug_take_outbox_json_for_tests, OUTBOX_CAPACITY_FOR_TESTS};

#[cfg(not(windows))]
pub fn webview2_layer_unavailable() {}

#[cfg(not(windows))]
pub fn pump_outbox() {}

#[cfg(not(windows))]
pub fn queue_json(_json: String) {}

#[cfg(not(windows))]
pub fn queue_json_classified(_json: String, _critical: bool) -> bool {
    false
}

#[cfg(not(windows))]
pub fn queue_static_json(_json: &'static str) {}

#[cfg(not(windows))]
pub fn queue_static_json_classified(_json: &'static str, _critical: bool) -> bool {
    false
}

#[cfg(not(windows))]
pub fn outbox_drop_count() -> u64 {
    0
}

#[cfg(not(windows))]
pub fn critical_fallback_count() -> u64 {
    0
}

#[cfg(not(windows))]
pub fn resize_bounds(_width: i32, _height: i32) {}

#[cfg(not(windows))]
pub fn is_live() -> bool {
    false
}

#[cfg(not(windows))]
pub fn resolve_l1_host_dir(_exe_dir: &std::path::Path) -> Option<std::path::PathBuf> {
    None
}

#[cfg(not(windows))]
pub fn l1_host_unavailable_reason() -> Option<String> {
    Some("L1 WebView2 host components require Windows; the host page is unavailable".to_string())
}


#[cfg(not(windows))]
pub fn mouse_forward_drop_count() -> u64 {
    0
}

#[cfg(not(windows))]
pub fn hit_test(_x: i32, _y: i32) -> bool {
    false
}

#[cfg(not(windows))]
pub fn queue_mouse_forward(_kind: i32, _x: i32, _y: i32) {}

#[cfg(not(windows))]
pub fn set_visible(_visible: bool) {}

#[cfg(not(windows))]
pub fn l1_register(_id: &str) {}

#[cfg(not(windows))]
pub fn l1_unregister(_id: &str) {}

#[cfg(not(windows))]
pub fn l1_clear_owned() {}

#[cfg(not(windows))]
pub fn l1_owns_id(_id: &str) -> bool {
    false
}

#[cfg(not(windows))]
pub fn queue_mouse_forward_wheel(_kind: i32, _delta: i32, _x: i32, _y: i32) {}
