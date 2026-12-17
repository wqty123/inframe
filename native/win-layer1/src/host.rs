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
    unsafe {
        let Ok(ntdll) = windows::Win32::System::LibraryLoader::LoadLibraryW(windows::core::w!("ntdll.dll")) else {
            return 0;
        };
        let build = match windows::Win32::System::LibraryLoader::GetProcAddress(
            windows::Win32::Foundation::HMODULE(ntdll.0),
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
        };
        let _ = windows::Win32::Foundation::FreeLibrary(ntdll);
        build
    }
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
    use windows::Win32::Foundation::{GetLastError, ERROR_ACCESS_DENIED};
    use windows::Win32::UI::HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
    unsafe {
        if SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2).is_ok() {
            true
        } else {
            GetLastError() == ERROR_ACCESS_DENIED
        }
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
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};
    unsafe {
        let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid)
            .map_err(|e| format!("OpenProcess({pid}): {e}"))?;
        let result = AssignProcessToJobObject(job.handle, process);
        let _ = windows::Win32::Foundation::CloseHandle(process);
        result.map_err(|e| format!("AssignProcessToJobObject({pid}): {e}"))
    }
}

#[cfg(not(windows))]
pub struct JobGuard;

#[cfg(not(windows))]
pub fn install_kill_on_close_job() -> Result<JobGuard, String> {
    Err("job objects require Windows".into())
}
