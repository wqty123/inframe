//! Inframe v2 Windows OS Layer 1 Daemon (`win-layer1`).
//!
//! A single always-on Rust process spawned and owned by `@inframe/runtime`. It speaks
//! NDJSON over stdin/stdout (see [`win_layer1::ipc`] for the full protocol) and owns:
//!
//! - the zero-interference click-through overlay window ([`win_layer1::overlay`]),
//! - WGC capture / UIA tree / global hotkeys / `Windows.Media.Ocr` ([`win_layer1::sense`]),
//! - `enigo` injection and reversible Win32 actions ([`win_layer1::act`]),
//! - physical-override + double-Esc panic-stop hooks ([`win_layer1::input`]).
//!
//! ## Process-level invariants
//! - stdout carries **only** protocol lines; diagnostics go to stderr.
//! - `SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2)` is applied before any window or
//!   coordinate is touched, so every coordinate in the protocol is a physical screen pixel.
//! - The process joins a Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` so it cannot
//!   outlive the runtime that spawned it (no orphan overlay).
//! - A QPC handshake (`{ counter, frequency }`) is returned by `init` / `status` so the
//!   runtime can align its own timestamps with capture frame timestamps.

use std::io::{BufRead, BufReader, Write};
use win_layer1::ipc::Daemon;

fn main() {
    // 1) Physical-pixel coordinate space first, before anything can create an HWND.
    let dpi_ok = win_layer1::host::enable_dpi_awareness();

    // 2) Kill-on-close job object (best effort: nested jobs can refuse assignment).
    let _job = match win_layer1::host::install_kill_on_close_job() {
        Ok(j) => Some(j),
        Err(e) => {
            eprintln!("win-layer1: job object unavailable ({e}); relying on stdin EOF for shutdown");
            None
        }
    };

    eprintln!(
        "win-layer1 v{} pid={} os_build={} dpi_aware={} protocol={}",
        win_layer1::ipc::VERSION,
        std::process::id(),
        win_layer1::host::os_build_number(),
        dpi_ok,
        win_layer1::ipc::PROTOCOL_VERSION
    );

    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut reader = BufReader::new(stdin.lock());
    let mut writer = std::io::BufWriter::new(stdout.lock());
    let mut daemon = Daemon::new();
    let mut line = String::new();

    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break, // runtime closed our stdin → clean shutdown via Drop
            Ok(_) => {}
            Err(e) => {
                eprintln!("win-layer1: stdin read error: {e}");
                break;
            }
        }
        let (response, exit) = daemon.handle_line(&line);
        if let Some(resp) = response {
            if writeln!(writer, "{resp}").is_err() || writer.flush().is_err() {
                break;
            }
        }
        if exit {
            break;
        }
    }
    // `daemon` drops here: overlay thread is shut down, hooks unhooked, capture stopped.
}
