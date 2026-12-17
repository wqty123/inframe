//! Inframe v2 Windows OS Layer 1 Daemon (`win-layer1`).
//!
//! Exposes click-through overlay painting, WGC/UIA/OCR/hotkey sensing, and reversible OS
//! actions over newline-delimited JSON-RPC on `\\.\pipe\inframe-layer1-v2`.

use std::sync::Arc;
use win_layer1::ipc::{run_ipc_server, Layer1Daemon};
use win_layer1::protocol::PIPE_NAME;

#[tokio::main]
async fn main() {
    // DPI awareness must be process-wide before any coordinate query. The overlay thread
    // repeats this defensively, but capture/UIA/hotkey threads can start racing it, so the
    // binary entrypoint establishes PerMonitorV2 first: every Win32 rect, UIA bounding box
    // and WGC pixel then share one physical-pixel coordinate space on mixed-DPI desktops.
    #[cfg(windows)]
    unsafe {
        use windows::Win32::UI::HiDpi::{
            SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        };
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }

    // Job Object self-containment: the daemon and every child it spawns (sidecars,
    // helpers) join a job configured with KILL_ON_JOB_CLOSE, so a crashing or killed
    // daemon can never strand zombie overlays/capture threads behind. The job handle is
    // kept in a leaked box for the process lifetime — closing it is what triggers the
    // kill-on-close semantics, and process exit closes it implicitly only after all
    // member processes are already terminating.
    #[cfg(windows)]
    unsafe {
        use windows::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject,
            JobObjectExtendedLimitInformation, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        use windows::Win32::System::Threading::GetCurrentProcess;
        let job = CreateJobObjectW(None, None);
        if let Ok(job) = job {
            if !job.is_invalid() {
                let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok.is_ok() {
                    match AssignProcessToJobObject(job, GetCurrentProcess()) {
                        Ok(()) => {
                            tracing::info!("daemon joined kill-on-close job object");
                            Box::leak(Box::new(job));
                        }
                        Err(err) => tracing::warn!(error = %err, "job object assignment failed; zombie containment degraded"),
                    }
                }
            }
        }
    }

    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();

    let daemon = match Layer1Daemon::start() {
        Ok(daemon) => Arc::new(daemon),
        Err(err) => {
            tracing::error!(error = %err, "failed to start win-layer1 daemon");
            std::process::exit(1);
        }
    };

    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    tracing::info!(pipe = PIPE_NAME, "win-layer1 daemon listening");
    let result = run_ipc_server(daemon.clone(), shutdown_tx, shutdown_rx).await;
    if let Ok(daemon) = Arc::try_unwrap(daemon) {
        daemon.shutdown();
    }
    if let Err(err) = result {
        tracing::error!(error = %err, "win-layer1 daemon stopped with error");
        std::process::exit(1);
    }
}
