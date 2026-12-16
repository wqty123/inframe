//! Inframe v2 Windows OS Layer 1 library (`win_layer1`).
//!
//! The daemon binary (`src/main.rs`) is a thin stdio NDJSON host around this
//! library so that every module's pure logic is unit-testable with `cargo test`.
//! The shared AI subsystem ([`ai`]) is exposed so pipelines can be tested and
//! driven independently of the daemon bootstrap.

pub mod act;
pub mod ai;
pub mod anchor;
pub mod ai_service;
pub mod frame;
pub mod hook;
pub mod host;
pub mod input;
pub mod ipc;
pub mod l0;
pub mod overlay;
pub mod prewarm;
pub mod sense;
