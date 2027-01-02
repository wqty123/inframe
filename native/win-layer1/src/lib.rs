// The cross-platform fallback implementations intentionally live after cfg(test)
// modules in their source files so the Windows implementation remains the primary
// reading order; reordering them would add cfg noise without changing behavior.
#![allow(clippy::items_after_test_module)]

pub mod act;
pub mod ambient_typing;
pub mod anchor_occlusion;
pub mod mousewheel_anchor;
pub mod ai;
pub mod ai_service;
pub mod diagram;
pub mod child_session;
pub mod child_session_backend;
pub mod child_session_runtime;
pub mod claims;
pub mod document;
pub mod document_text;
pub mod document_vectors;
pub mod marching_squares;
pub mod monitors;
pub mod bg_sampler;
pub mod bitblt_capture;
pub mod capture_stream;
pub mod tile_field;
pub mod spatial_ink;
pub mod ime_candidate;
#[cfg(windows)]
pub mod tsf_host;
#[cfg(windows)]
mod tsf_focus_proxy;
pub mod window_capture;
pub mod debug_override;
pub mod webview2_layer;
pub mod input_backends;
pub mod input_preemption;
pub mod host;
pub mod ipc;
pub mod overlay;
#[cfg(windows)]
pub mod overlay_d2d;
pub mod overlay_dcomp;
#[cfg(windows)]
pub mod text_format_cache;
pub mod protocol;
pub mod scenario_b;
pub mod scroll;
pub mod selection;
pub mod sense;
pub mod shared_memory;
pub mod tray;
pub mod window_monitor;
