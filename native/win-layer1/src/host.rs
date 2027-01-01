//! OS host helpers: DPI awareness, OS build detection, QPC handshake, Job Object.
//!
//! `install_kill_on_close_job` places the daemon in a Job Object with
//! `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, so the daemon is terminated by the kernel if the
//! runtime process (which owns the job handle) disappears — no orphan overlay windows.

/// QPC clock handshake shared with the runtime so trace timestamps can be aligned.
#[derive(Debug, Clone, Copy)]
pub struct QpcHandshake {
    pub counter: i64,
    pub frequency: i64,
}

#[cfg(windows)]
pub fn qpc_handshake() -> QpcHandshake {
    use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
    let mut counter: i64 = 0;
    let mut frequency: i64 = 0;
    unsafe {
        let _ = QueryPerformanceCounter(&mut counter);
        let _ = QueryPerformanceFrequency(&mut frequency);
    }
    QpcHandshake { counter, frequency }
}

#[cfg(not(windows))]
pub fn qpc_handshake() -> QpcHandshake {
    QpcHandshake { counter: 0, frequency: 0 }
}

/// Real OS build number via `ntdll!RtlGetVersion` (not subject to manifest version lies).
#[cfg(windows)]
pub fn os_build_number() -> u32 {
    use std::sync::OnceLock;
    #[repr(C)]
    struct OsVersionInfoW {
        size: u32,
        major: u32,
        minor: u32,
        build: u32,
        platform_id: u32,
        csd_version: [u16; 128],
    }
    type RtlGetVersionFn = unsafe extern "system" fn(*mut OsVersionInfoW) -> i32;
    // Resolve the always-loaded ntdll image and memoize the build number (issue
    // #110/#116): the old path LoadLibrary/FreeLibrary'd ntdll on every call and
    // repeatedly re-transmuted the same proc address.
    static BUILD: OnceLock<u32> = OnceLock::new();
    *BUILD.get_or_init(|| unsafe {
        let Ok(ntdll) = windows::Win32::System::LibraryLoader::GetModuleHandleW(windows::core::w!("ntdll.dll")) else {
            return 0;
        };
        match windows::Win32::System::LibraryLoader::GetProcAddress(
            ntdll,
            windows::core::s!("RtlGetVersion"),
        ) {
            Some(proc) => {
                let f: RtlGetVersionFn = std::mem::transmute(proc);
                let mut info: OsVersionInfoW = std::mem::zeroed();
                info.size = std::mem::size_of::<OsVersionInfoW>() as u32;
                if f(&mut info) == 0 {
                    info.build
                } else {
                    0
                }
            }
            None => 0,
        }
    })
}

#[cfg(not(windows))]
pub fn os_build_number() -> u32 {
    0
}

/// Opts the process into Per-Monitor-V2 DPI awareness so every coordinate exchanged over
/// IPC (window bounds, PaintOp rects, UIA boxes, OCR boxes, pointer positions) is in
/// **physical screen pixels**. Returns `true` when the call succeeded or the process was
/// already configured (`ERROR_ACCESS_DENIED`); `false` means coordinates may be DPI-virtualised.
#[cfg(windows)]
pub fn enable_dpi_awareness() -> bool {
    use windows::Win32::UI::HiDpi::{
        AreDpiAwarenessContextsEqual, GetThreadDpiAwarenessContext,
        SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    unsafe {
        // Best-effort set (an already-configured process returns ACCESS_DENIED), then
        // verify the LIVE thread context actually equals PerMonitorV2. Trusting the
        // API result alone misreported DPI-virtualised processes as aware (issue
        // #110/#116).
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        AreDpiAwarenessContextsEqual(
            GetThreadDpiAwarenessContext(),
            DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        )
        .as_bool()
    }
}

#[cfg(not(windows))]
pub fn enable_dpi_awareness() -> bool {
    false
}

#[cfg(windows)]
pub struct JobGuard {
    handle: windows::Win32::Foundation::HANDLE,
}

// Kernel job-object handles are safe to use from any thread (assign/query/close are
// all kernel-synchronized); the guard only ever stores and closes the handle.
unsafe impl Send for JobGuard {}
unsafe impl Sync for JobGuard {}

#[cfg(windows)]
impl Drop for JobGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(self.handle);
        }
    }
}

/// Creates a Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and assigns the current
/// process to it. The returned guard must be kept alive for the lifetime of the daemon.
#[cfg(windows)]
pub fn install_kill_on_close_job() -> Result<JobGuard, String> {
    use windows::Win32::Foundation::GetLastError;
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows::Win32::System::Threading::GetCurrentProcess;
    unsafe {
        let job = CreateJobObjectW(None, windows::core::PCWSTR::null())
            .map_err(|e| format!("CreateJobObjectW: {e}"))?;
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if let Err(e) = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) {
            let _ = windows::Win32::Foundation::CloseHandle(job);
            return Err(format!("SetInformationJobObject: {e}"));
        }
        if let Err(e) = AssignProcessToJobObject(job, GetCurrentProcess()) {
            let code = GetLastError();
            let _ = windows::Win32::Foundation::CloseHandle(job);
            return Err(format!("AssignProcessToJobObject: {e} (last error {code:?})"));
        }
        Ok(JobGuard { handle: job })
    }
}


/// Creates a kill-on-close Job Object WITHOUT assigning the current process:
/// used per IPC client connection to herd externally spawned child processes
/// (eyetrax sidecar, calibration helpers). When the owning connection drops, the
/// guard is dropped and the kernel terminates every assigned process instantly —
/// no powershell polling, no zombie red-line violations (issue #68).
#[cfg(windows)]
pub fn create_child_job() -> Result<JobGuard, String> {
    use windows::Win32::System::JobObjects::{
        CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    unsafe {
        let job = CreateJobObjectW(None, windows::core::PCWSTR::null())
            .map_err(|e| format!("CreateJobObjectW: {e}"))?;
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if let Err(e) = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) {
            let _ = windows::Win32::Foundation::CloseHandle(job);
            return Err(format!("SetInformationJobObject: {e}"));
        }
        Ok(JobGuard { handle: job })
    }
}

/// Assigns an external process (by pid) into a child job. Fails harmlessly when the
/// process already exited or belongs to another job — the caller logs and moves on.
#[cfg(windows)]
pub fn assign_pid_to_job(job: &JobGuard, pid: u32) -> Result<(), String> {
    use windows::Win32::System::JobObjects::AssignProcessToJobObject;
    use windows::Win32::System::Threading::{
        GetProcessId, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA,
        PROCESS_TERMINATE,
    };
    unsafe {
        // Open the process FIRST and pin everything to that handle (issue #110/#116):
        // the pid is only translated to a process object once, so a concurrent exit +
        // PID reuse can never redirect the job assignment to an unrelated process.
        // Verify the handle still names the requested pid before assigning.
        let process = OpenProcess(
            PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION,
            false,
            pid,
        )
            .map_err(|e| format!("OpenProcess({pid}): {e}"))?;
        let opened_pid = GetProcessId(process);
        if opened_pid != pid {
            let _ = windows::Win32::Foundation::CloseHandle(process);
            return Err(format!(
                "PID reuse guard: opened pid {opened_pid} while tracking {pid}"
            ));
        }
        let result = AssignProcessToJobObject(job.handle, process);
        let outcome = match result {
            Ok(()) => {
                // Confirm the kernel actually placed the process in OUR job.
                let mut in_job = windows::core::BOOL(0);
                match windows::Win32::System::JobObjects::IsProcessInJob(
                    process,
                    Some(job.handle),
                    &mut in_job,
                ) {
                    Ok(()) if in_job.as_bool() => Ok(()),
                    Ok(()) => Err(format!(
                        "AssignProcessToJobObject({pid}): process reported outside job"
                    )),
                    Err(e) => Err(format!("IsProcessInJob({pid}): {e}")),
                }
            }
            Err(e) => Err(format!("AssignProcessToJobObject({pid}): {e}")),
        };
        let _ = windows::Win32::Foundation::CloseHandle(process);
        outcome
    }
}

/// Watches a parent process and terminates this daemon as soon as it exits (issue
/// #110/#116). `--parent-pid` used to be unsupported, so a crashed runtime left the
/// kill-on-close job from a dead owner and the daemon became an orphan overlay.
#[cfg(windows)]
pub fn spawn_parent_watchdog(parent_pid: u32) -> Result<(), String> {
    use windows::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, INFINITE, PROCESS_SYNCHRONIZE,
    };
    if parent_pid == 0 || parent_pid == std::process::id() {
        return Err(format!("refusing invalid parent pid {parent_pid}"));
    }
    let parent = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, parent_pid) }
        .map_err(|e| format!("OpenProcess(parent {parent_pid}, SYNCHRONIZE): {e}"))?;
    let initial_wait = unsafe { WaitForSingleObject(parent, 0) };
    if initial_wait == WAIT_OBJECT_0 {
        let _ = unsafe { CloseHandle(parent) };
        return Err(format!("parent process {parent_pid} has already exited"));
    }
    if initial_wait != WAIT_TIMEOUT {
        let _ = unsafe { CloseHandle(parent) };
        return Err(format!(
            "WaitForSingleObject(parent {parent_pid}, 0) failed: {initial_wait:?}"
        ));
    }
    // HANDLE wraps a raw pointer and is not Send; the watchdog is the sole owner once
    // moved into its thread, so a newtype makes that ownership transfer explicit.
    struct SendHandle(windows::Win32::Foundation::HANDLE);
    unsafe impl Send for SendHandle {}
    let parent = SendHandle(parent);
    std::thread::Builder::new()
        .name("parent-watchdog".into())
        .spawn(move || {
            // Re-bind the whole newtype so Rust 2021 precise capture does not capture
            // the raw `HANDLE(*mut c_void)` field directly (which is not Send).
            let parent = parent;
            let wait = unsafe { WaitForSingleObject(parent.0, INFINITE) };
            let _ = unsafe { CloseHandle(parent.0) };
            if wait == WAIT_OBJECT_0 {
                tracing::warn!(parent_pid, "parent process exited; terminating win-layer1 daemon");
                // Use a hard exit: the parent (and its pipe clients) are already gone,
                // so graceful resource draining would only leave an orphan window.
                std::process::exit(0);
            }
            tracing::warn!(?wait, parent_pid, "parent watchdog wait did not signal normally");
        })
        .map(|_| ())
        .map_err(|e| format!("parent watchdog thread spawn failed: {e}"))
}

#[cfg(not(windows))]
pub struct JobGuard;

#[cfg(not(windows))]
pub fn install_kill_on_close_job() -> Result<JobGuard, String> {
    Err("job objects require Windows".into())
}

#[cfg(not(windows))]
pub fn spawn_parent_watchdog(_parent_pid: u32) -> Result<(), String> {
    Err("parent watchdog requires Windows".into())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use windows::Win32::System::JobObjects::{
        JobObjectExtendedLimitInformation, QueryInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    #[test]
    fn child_job_handle_is_configured_to_kill_on_close() {
        let job = create_child_job().expect("create child job with kill-on-close limit");
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        unsafe {
            QueryInformationJobObject(
                Some(job.handle),
                JobObjectExtendedLimitInformation,
                &mut info as *mut _ as *mut std::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                None,
            )
            .expect("query Job Object extended limits");
        }
        assert_ne!(
            info.BasicLimitInformation.LimitFlags.0 & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.0,
            0,
            "WebView2 Job Object must be armed with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE"
        );
    }

    #[test]
    fn spawn_parent_watchdog_rejects_zero_self_and_nonexistent_pid() {
        assert!(spawn_parent_watchdog(0).is_err());
        assert!(spawn_parent_watchdog(std::process::id()).is_err());
        assert!(spawn_parent_watchdog(u32::MAX - 1).is_err());
    }
}
