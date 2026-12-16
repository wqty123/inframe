//! Inframe v2 Windows OS Layer 1 library surface (`win_layer1`).
//!
//! Exposes the local AI subsystem ([`ai`]) so pipelines can be unit-tested and
//! driven independently of the `main.rs` daemon bootstrap.

pub mod ai;
