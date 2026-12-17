//! Local multimodal AI host for Inframe OS Layer 1 — split by domain (issue #62).
//!
//! `onnx` holds the shared ONNX Runtime host and image preprocessing; `gaze`, `asr` and
//! `vision` are the per-capability domains. Everything is re-exported flat so existing
//! `crate::ai::X` paths keep working unchanged.

pub mod asr;
pub mod gaze;
pub mod onnx;
pub mod vision;

pub use asr::*;
pub use gaze::*;
pub use onnx::*;
pub use vision::*;

#[cfg(test)]
mod tests;
