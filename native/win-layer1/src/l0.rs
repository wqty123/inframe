//! L0 instantaneous reflection paint (issue #37 §1 dual-speed rendering).
//!
//! Rust creates a single lightweight outline op in the same frame as a gaze
//! lock or voice trigger, before any model output arrives. L1 streaming paint
//! then replaces/augments it through the normal `overlay/apply` path.

use crate::overlay::{PaintKind, PaintOp, Rect};

pub const L0_BUDGET_MS: u64 = 16;
pub const L0_OP_ID: &str = "l0-focus-glow";
pub const L0_TTL_MS: u64 = 1000;

pub fn within_l0_budget(elapsed_ms: u128) -> bool {
    elapsed_ms <= L0_BUDGET_MS as u128
}

pub fn micro_glow_ops(rect: Rect, ts_ms: u64) -> Vec<PaintOp> {
    vec![PaintOp::Upsert {
        id: L0_OP_ID.into(),
        rect,
        kind: PaintKind::Outline,
        content: "glow".into(),
        z_index: Some(1000),
        ttl_ms: Some(L0_TTL_MS),
        created_at: Some(ts_ms as f64),
        style: None,
    }]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn micro_glow_is_one_lightweight_expiring_op() {
        let ops = micro_glow_ops(Rect { x: 10, y: 20, width: 64, height: 32 }, 1234);
        assert_eq!(ops.len(), 1);
        match &ops[0] {
            PaintOp::Upsert { id, kind, ttl_ms, created_at, z_index, .. } => {
                assert_eq!(id, L0_OP_ID);
                assert_eq!(*kind, PaintKind::Outline);
                assert_eq!(*ttl_ms, Some(L0_TTL_MS));
                assert_eq!(*created_at, Some(1234.0));
                assert_eq!(*z_index, Some(1000));
            }
            other => panic!("unexpected L0 op: {other:?}"),
        }
    }

    #[test]
    fn l0_budget_is_strictly_16ms() {
        assert!(within_l0_budget(0));
        assert!(within_l0_budget(16));
        assert!(!within_l0_budget(17));
    }
}
