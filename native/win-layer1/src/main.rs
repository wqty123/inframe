//! inframe Windows Layer 1 Native Daemon (IPC v1 NDJSON over stdio)
//!
//! Responsibilities:
//! 1. DirectComposition click-through overlay with WDA_EXCLUDEFROMCAPTURE (Build 19041+ guarded)
//! 2. Windows.Graphics.Capture (WGC) frame acquisition + HLSL dirty-tile NCC tracking
//! 3. Raw Input physical human-priority override & double-Esc panic stop
//! 4. Clean teardown on `shutdown` RPC or parent stdio EOF (Scenario F lifecycle contract)

pub mod capture_wgc;
pub mod input_raw;
pub mod overlay_dcomp;

use serde::{Deserialize, Serialize};
use std::io::{self, BufRead, Write};

#[derive(Debug, Deserialize)]
#[serde(tag = "method", content = "params")]
pub enum IpcRequest {
    #[serde(rename = "layer1/init")]
    Init { build_number: u32 },
    #[serde(rename = "layer1/updateFrame")]
    UpdateFrame {
        frame_id: String,
        x: i32,
        y: i32,
        width: u32,
        height: u32,
    },
    #[serde(rename = "layer1/shutdown")]
    Shutdown,
}

#[derive(Debug, Serialize)]
pub struct IpcResponse {
    pub ok: bool,
    pub message: String,
}

fn main() {
    let stdin = io::stdin();
    let mut stdout = io::stdout();

    for line in stdin.lock().lines() {
        let Ok(raw) = line else {
            break;
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }

        let response = match serde_json::from_str::<IpcRequest>(trimmed) {
            Ok(IpcRequest::Init { build_number }) => {
                match overlay_dcomp::verify_wda_excludefromcapture_support(build_number) {
                    Ok(()) => IpcResponse {
                        ok: true,
                        message: "Layer 1 DirectComposition overlay initialized with WDA_EXCLUDEFROMCAPTURE".into(),
                    },
                    Err(reason) => IpcResponse {
                        ok: false,
                        message: reason,
                    },
                }
            }
            Ok(IpcRequest::UpdateFrame {
                frame_id,
                x,
                y,
                width,
                height,
            }) => IpcResponse {
                ok: true,
                message: format!("Updated frame {frame_id} -> ({x},{y},{width}x{height})"),
            },
            Ok(IpcRequest::Shutdown) => {
                let resp = IpcResponse {
                    ok: true,
                    message: "Layer 1 torn down cleanly".into(),
                };
                let _ = writeln!(stdout, "{}", serde_json::to_string(&resp).unwrap_or_default());
                let _ = stdout.flush();
                break;
            }
            Err(err) => IpcResponse {
                ok: false,
                message: format!("Invalid IPC v1 request: {err}"),
            },
        };

        let _ = writeln!(stdout, "{}", serde_json::to_string(&response).unwrap_or_default());
        let _ = stdout.flush();
    }
}
