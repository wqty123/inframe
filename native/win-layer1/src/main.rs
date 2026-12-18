//! Inframe v2 Windows OS Layer 1 Daemon (`win-layer1`).
//!
//! Exposes click-through overlay painting, WGC/UIA/OCR/hotkey sensing, and reversible OS
//! actions over newline-delimited JSON-RPC on `\\.\pipe\inframe-layer1-v2`.

// Zero-popup red line (issue #89 P0): release builds must be a GUI-subsystem
// binary — without this, launching the daemon spawns a black console window.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::Arc;
use win_layer1::ipc::{run_ipc_server, Layer1Daemon};
use win_layer1::protocol::PIPE_NAME;

#[tokio::main]
async fn main() {
    // DPI awareness must be process-wide before any coordinate query. The overlay thread
    // repeats this defensively, but capture/UIA/hotkey threads can start racing it, so the
    // binary entrypoint establishes PerMonitorV2 first: every Win32 rect, UIA bounding box
    // and WGC pixel then share one physical-pixel coordinate space on mixed-DPI desktops.
    // Tracing initializes FIRST (issue #89 P0): initializing it after the DPI/Job
    // setup silently dropped every early warning those paths emitted.
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();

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

    let daemon = match Layer1Daemon::start() {
        Ok(daemon) => Arc::new(daemon),
        Err(err) => {
            tracing::error!(error = %err, "failed to start win-layer1 daemon");
            std::process::exit(1);
        }
    };

    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    tracing::info!(pipe = PIPE_NAME, "win-layer1 daemon listening");
    // The accept loop runs on a dedicated thread with its own current-thread runtime.
    // Sharing the process-wide multi-thread runtime with capture/AI workers allowed a
    // blocking burst to starve the accept loop: the one pending pipe instance connected,
    // no replacement was ever created, and every later client saw ERROR_FILE_NOT_FOUND
    // while the daemon process stayed alive (the recurring dead-pipe ghost on hardware).
    let ipc_daemon = daemon.clone();
    let ipc = std::thread::Builder::new()
        .name("inframe-ipc".into())
        .spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build();
            match runtime {
                Ok(runtime) => runtime.block_on(run_ipc_server(ipc_daemon, shutdown_tx, shutdown_rx)),
                Err(err) => Err(format!("ipc runtime build failed: {err}")),
            }
        })
        .expect("spawn ipc thread");
    let result = ipc.join().unwrap_or_else(|_| Err("ipc thread panicked".to_string()));
    // Unconditional shutdown (issue #89 P0): Arc::try_unwrap fails whenever any
    // background thread still holds a daemon reference — which is the NORMAL
    // case — so the old path silently skipped shutdown and leaked capture/AI
    // workers on every exit.
    match Arc::try_unwrap(daemon) {
        Ok(daemon) => daemon.shutdown(),
        Err(daemon) => daemon.shutdown_shared(),
    }
    if let Err(err) = result {
        tracing::error!(error = %err, "win-layer1 daemon stopped with error");
        std::process::exit(1);
    }
}
