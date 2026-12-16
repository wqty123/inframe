//! Physical human-priority override & panic-stop detector (Skydive safety semantics).
//!
//! Uses `LLMHF_INJECTED` / Raw Input device origin so that synthetic agent pointer moves
//! never falsely trigger human override, while any real physical mouse delta >= threshold
//! immediately yields control back to the user.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OverrideSignal {
    None,
    PhysicalPointerTakeover { dx: i32, dy: i32 },
    DoubleEscPanicStop { interval_ms: u64 },
}

pub struct PhysicalOverrideDetector {
    pub pointer_threshold_px: i32,
    pub double_esc_window_ms: u64,
    last_esc_ts_ms: Option<u64>,
}

impl Default for PhysicalOverrideDetector {
    fn default() -> Self {
        Self {
            pointer_threshold_px: 6,
            double_esc_window_ms: 300,
            last_esc_ts_ms: None,
        }
    }
}

impl PhysicalOverrideDetector {
    pub fn on_pointer_move(&self, dx: i32, dy: i32, is_injected: bool) -> OverrideSignal {
        if is_injected {
            return OverrideSignal::None;
        }
        if dx.abs() >= self.pointer_threshold_px || dy.abs() >= self.pointer_threshold_px {
            OverrideSignal::PhysicalPointerTakeover { dx, dy }
        } else {
            OverrideSignal::None
        }
    }

    pub fn on_esc_keydown(&mut self, ts_ms: u64, is_injected: bool) -> OverrideSignal {
        if is_injected {
            return OverrideSignal::None;
        }
        if let Some(prev) = self.last_esc_ts_ms {
            let delta = ts_ms.saturating_sub(prev);
            if delta <= self.double_esc_window_ms {
                self.last_esc_ts_ms = None;
                return OverrideSignal::DoubleEscPanicStop { interval_ms: delta };
            }
        }
        self.last_esc_ts_ms = Some(ts_ms);
        OverrideSignal::None
    }
}
