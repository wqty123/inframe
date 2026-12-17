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
    let dpi_ok = win_layer1::host::enable_dpi_awareness();
    if !dpi_ok {
        tracing::warn!("Per-Monitor-V2 DPI awareness unavailable; coordinates may be virtualised");
    }

    let _job_guard = match win_layer1::host::install_kill_on_close_job() {
        Ok(guard) => {
            tracing::info!("daemon joined kill-on-close job object");
            Some(guard)
        }
        Err(err) => {
            tracing::warn!(error = %err, "kill-on-close job object unavailable");
            None
        }
    };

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
