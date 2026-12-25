//! Pure TSF/IME candidate-window tracking contract for Spatial Ink (issue #132).
//!
//! ## Scope (honest)
//!
//! This module contains **no COM/TSF calls and no HWND access**. It is the pure
//! contract + state machine an adapter would drive from `ITfThreadMgr` /
//! `ITfUIElementSink`; the live COM implementation (registering the sink, querying
//! `ITfUIElement::GetRect`, calling the real `SetCompositionWindow`) is NOT part of
//! this change. What is fixed here is the geometry and lifecycle: the composition
//! rect (physical screen pixels) is converted to the overlay client and clamped,
//! candidate UI elements are shown only while ink is active, and nothing in this
//! path can activate the overlay, take foreground focus or move the caret/cursor
//! (see [`ZERO_FOCUS_CONTRACT`]).
//!
//! ## Adapter mapping (for the future live implementation)
//!
//! ```text
//! ITfUIElementSink::BeginUIElement(id, pbShow)
//!     -> let show = tracker.begin_ui_element(id); *pbShow = show;
//! ITfUIElementSink::UpdateUIElement(id)
//!     -> if let Some(p) = tracker.update_ui_element(id) {
//!            SetCompositionWindow(p.overlay_hwnd, p.client_point, p.client_rect);
//!        }
//! ITfUIElementSink::EndUIElement(id)      -> tracker.end_ui_element(id);
//! ITfThreadMgrEventSink::OnSetFocus(..)   -> tracker.focus_lost();
//! ink_set_active(false) / Esc / TTL reap  -> tracker.deactivate();
//! ```
//!
//! `SetCompositionWindow` here is the conceptual call the adapter makes (the
//! Windows binding for it must be picked when the live TSF/IMM32 route lands);
//! the placement is already client-relative and clamped to the overlay client.

/// A physical-pixel rectangle; `right`/`bottom` are exclusive.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ImeRect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl ImeRect {
    pub const fn new(left: i32, top: i32, right: i32, bottom: i32) -> Self {
        Self { left, top, right, bottom }
    }

    /// Build from an origin + non-negative size using saturating arithmetic.
    pub fn from_xywh(x: i32, y: i32, width: i32, height: i32) -> Self {
        Self {
            left: x,
            top: y,
            right: x.saturating_add(width.max(0)),
            bottom: y.saturating_add(height.max(0)),
        }
    }

    /// Order each axis so inverted input still yields a non-negative rect.
    pub fn normalized(self) -> Self {
        Self {
            left: self.left.min(self.right),
            top: self.top.min(self.bottom),
            right: self.left.max(self.right),
            bottom: self.top.max(self.bottom),
        }
    }

    pub fn width(self) -> i32 {
        self.right.saturating_sub(self.left).max(0)
    }

    pub fn height(self) -> i32 {
        self.bottom.saturating_sub(self.top).max(0)
    }

    pub fn is_empty(self) -> bool {
        self.width() == 0 || self.height() == 0
    }

    /// Clamp every edge into `bounds`. A rect entirely outside the bounds
    /// collapses to the nearest edge and never escapes them.
    pub fn clamp_to(self, bounds: Self) -> Self {
        let b = bounds.normalized();
        let r = self.normalized();
        let left = r.left.clamp(b.left, b.right);
        let top = r.top.clamp(b.top, b.bottom);
        let right = r.right.clamp(b.left, b.right);
        let bottom = r.bottom.clamp(b.top, b.bottom);
        Self { left, top, right: right.max(left), bottom: bottom.max(top) }
    }

    fn translated(self, dx: i32, dy: i32) -> Self {
        Self {
            left: self.left.saturating_add(dx),
            top: self.top.saturating_add(dy),
            right: self.right.saturating_add(dx),
            bottom: self.bottom.saturating_add(dy),
        }
    }
}

/// A client-relative physical-pixel point (the `ptCurrentPos` analogue).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ImePoint {
    pub x: i32,
    pub y: i32,
}

/// Position-only policy: the candidate-window path never changes focus or cursor.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ZeroFocusContract {
    pub activates_overlay_window: bool,
    pub changes_foreground_focus: bool,
    pub moves_system_caret: bool,
    pub moves_mouse_cursor: bool,
}

/// Pins the zero-focus guarantee: every field is false for the IME route.
pub const ZERO_FOCUS_CONTRACT: ZeroFocusContract = ZeroFocusContract {
    activates_overlay_window: false,
    changes_foreground_focus: false,
    moves_system_caret: false,
    moves_mouse_cursor: false,
};

/// One `SetCompositionWindow` request for the active candidate UI element.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CompositionWindowPlacement {
    /// Opaque overlay HWND the candidate window is positioned relative to.
    pub overlay_hwnd: isize,
    /// Active `ITfUIElementSink` element id that requested this placement.
    pub ui_element_id: u32,
    /// Clamped physical-pixel composition rect in screen coordinates.
    pub screen_rect: ImeRect,
    /// The same rect relative to the overlay client area, clamped to it.
    pub client_rect: ImeRect,
    /// Top-left client anchor (`ptCurrentPos` analogue); inside `client_rect`.
    pub client_point: ImePoint,
}

/// Pure `ITfUIElementSink` / composition-window state machine.
///
/// The overlay is assumed to cover the whole virtual desktop: `screen_bounds`
/// are its physical screen bounds and `client_origin` is the screen coordinate
/// of its client (0, 0), normally the virtual-desktop origin.
#[derive(Clone, Debug)]
pub struct CandidateWindowTracker {
    overlay_hwnd: isize,
    screen_bounds: ImeRect,
    client_origin: ImePoint,
    ink_active: bool,
    composition_screen: Option<ImeRect>,
    active_ui_element: Option<u32>,
}

impl CandidateWindowTracker {
    pub fn new(overlay_hwnd: isize, screen_bounds: ImeRect, client_origin: (i32, i32)) -> Self {
        Self {
            overlay_hwnd,
            screen_bounds: screen_bounds.normalized(),
            client_origin: ImePoint { x: client_origin.0, y: client_origin.1 },
            ink_active: false,
            composition_screen: None,
            active_ui_element: None,
        }
    }

    pub fn overlay_hwnd(&self) -> isize {
        self.overlay_hwnd
    }

    pub fn screen_bounds(&self) -> ImeRect {
        self.screen_bounds
    }

    pub fn is_ink_active(&self) -> bool {
        self.ink_active
    }

    pub fn active_ui_element(&self) -> Option<u32> {
        self.active_ui_element
    }

    pub fn composition_screen_rect(&self) -> Option<ImeRect> {
        self.composition_screen
    }

    /// Ink activation / anchor update: mark ink active and record the newest
    /// anchor's composition rect in physical screen pixels. Returns the current
    /// placement when a UI element is already being tracked. Never focuses.
    pub fn set_active_composition(&mut self, screen_rect: ImeRect) -> Option<CompositionWindowPlacement> {
        self.ink_active = true;
        self.composition_screen = Some(screen_rect);
        self.placement()
    }

    /// `ink_set_active(false)`, Esc undo of the last anchor, the idle TTL fuse
    /// and disconnect all converge here: end the candidate UI element, drop the
    /// composition rect and stop accepting candidate UI elements. Returns true
    /// when any state was actually cleared.
    pub fn deactivate(&mut self) -> bool {
        let had = self.ink_active || self.composition_screen.is_some() || self.active_ui_element.is_some();
        self.ink_active = false;
        self.composition_screen = None;
        self.active_ui_element = None;
        had
    }

    /// `ITfThreadMgrEventSink::OnSetFocus` moved away from the ink host (or to
    /// null): candidate tracking cannot stay alive across focus loss. Clear
    /// everything; ink must be re-activated before candidates show again.
    pub fn focus_lost(&mut self) -> bool {
        self.deactivate()
    }

    /// `ITfUIElementSink::BeginUIElement(id, pbShow)`: the returned bool is the
    /// `*pbShow` answer. False (suppress) unless ink is active with a composition
    /// rect. A new id replaces the tracked element; a late End for the old id is
    /// then ignored.
    pub fn begin_ui_element(&mut self, id: u32) -> bool {
        if !self.ink_active || self.composition_screen.is_none() {
            return false;
        }
        self.active_ui_element = Some(id);
        true
    }

    /// `ITfUIElementSink::UpdateUIElement(id)`: returns the SetCompositionWindow
    /// placement only for the active element. The adapter would call its
    /// position API with these client-space coordinates.
    pub fn update_ui_element(&mut self, id: u32) -> Option<CompositionWindowPlacement> {
        if self.active_ui_element != Some(id) {
            return None;
        }
        self.placement()
    }

    /// `ITfUIElementSink::EndUIElement(id)`: forget the element. A stale id is
    /// ignored so it cannot drop the element that replaced it.
    pub fn end_ui_element(&mut self, id: u32) -> bool {
        if self.active_ui_element == Some(id) {
            self.active_ui_element = None;
            true
        } else {
            false
        }
    }

    /// Current placement (`None` unless ink is active, a composition rect is
    /// known and a UI element is being tracked).
    pub fn placement(&self) -> Option<CompositionWindowPlacement> {
        if !self.ink_active {
            return None;
        }
        let element = self.active_ui_element?;
        let screen_rect = self.composition_screen?.clamp_to(self.screen_bounds);
        let client_bounds = ImeRect::new(0, 0, self.screen_bounds.width(), self.screen_bounds.height());
        let client_rect = screen_rect
            .translated(
                self.client_origin.x.saturating_neg(),
                self.client_origin.y.saturating_neg(),
            )
            .clamp_to(client_bounds);
        Some(CompositionWindowPlacement {
            overlay_hwnd: self.overlay_hwnd,
            ui_element_id: element,
            screen_rect,
            client_rect,
            client_point: ImePoint { x: client_rect.left, y: client_rect.top },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const VIRTUAL: ImeRect = ImeRect::new(0, 0, 1920, 1080);

    fn active_tracker() -> CandidateWindowTracker {
        let mut tracker = CandidateWindowTracker::new(0x1234, VIRTUAL, (0, 0));
        tracker.set_active_composition(ImeRect::new(300, 200, 420, 264));
        tracker
    }

    #[test]
    fn ime_rect_clamp_handles_negative_origin_and_overflow() {
        let virtual_negative = ImeRect::new(-1920, 0, 0, 1080);
        let clipped = ImeRect::new(-2000, 500, -1900, 540).clamp_to(virtual_negative);
        assert_eq!(clipped, ImeRect::new(-1920, 500, -1900, 540));

        // Entirely outside: collapses onto the nearest edge, never escapes bounds.
        let outside = ImeRect::new(-3000, 500, -2500, 540).clamp_to(virtual_negative);
        assert_eq!(outside, ImeRect::new(-1920, 500, -1920, 540));
        assert!(outside.is_empty());
        assert!(outside.left >= virtual_negative.left && outside.right <= virtual_negative.right);

        // Inverted input is normalized instead of yielding a negative rect.
        let inverted = ImeRect::new(100, 200, 50, 100).normalized();
        assert_eq!(inverted, ImeRect::new(50, 100, 100, 200));
        assert_eq!(inverted.width(), 50);
        assert_eq!(inverted.height(), 100);

        // Saturating size math cannot overflow i32.
        let huge = ImeRect::from_xywh(10, 10, i32::MAX, i32::MAX);
        assert_eq!(huge.right, i32::MAX);
        assert_eq!(huge.bottom, i32::MAX);
        assert_eq!(ImeRect::from_xywh(10, 10, -50, -50), ImeRect::new(10, 10, 10, 10));
    }

    #[test]
    fn composition_placement_is_client_relative_on_a_negative_origin_desktop() {
        let mut tracker = CandidateWindowTracker::new(
            0x1234,
            ImeRect::new(-1920, 0, 0, 1080),
            (-1920, 0),
        );
        let screen = ImeRect::new(-1900, 100, -1700, 140);
        assert_eq!(tracker.set_active_composition(screen), None, "no UI element yet");
        assert_eq!(tracker.begin_ui_element(7), true);
        let placement = tracker.update_ui_element(7).expect("active element placement");
        assert_eq!(placement.overlay_hwnd, 0x1234);
        assert_eq!(placement.ui_element_id, 7);
        assert_eq!(placement.screen_rect, screen);
        assert_eq!(placement.client_rect, ImeRect::new(20, 100, 220, 140));
        assert_eq!(placement.client_point, ImePoint { x: 20, y: 100 });
        assert_eq!(placement.client_rect.left, 20, "virtual origin was subtracted");
    }

    #[test]
    fn placement_clamps_every_edge_to_the_overlay_client_bounds() {
        let mut tracker = active_tracker();
        assert_eq!(tracker.begin_ui_element(1), true);

        // Oversized on all sides: clamp into the whole client area.
        tracker.set_active_composition(ImeRect::new(-5000, -100, 5000, 4000));
        let all = tracker.update_ui_element(1).unwrap();
        assert_eq!(all.screen_rect, VIRTUAL);
        assert_eq!(all.client_rect, ImeRect::new(0, 0, 1920, 1080));
        assert_eq!(all.client_point, ImePoint { x: 0, y: 0 });

        // Past the right/bottom edge: width/height stop at the client edge.
        tracker.set_active_composition(ImeRect::new(1700, 1000, 2100, 1200));
        let edge = tracker.update_ui_element(1).unwrap();
        assert_eq!(edge.client_rect, ImeRect::new(1700, 1000, 1920, 1080));
        assert_eq!(edge.client_rect.right, VIRTUAL.right);
        assert_eq!(edge.client_rect.bottom, VIRTUAL.bottom);

        // Entirely off-screen: degenerates onto the nearest edge, still in bounds.
        tracker.set_active_composition(ImeRect::new(3000, 2000, 3100, 2100));
        let outside = tracker.update_ui_element(1).unwrap();
        assert_eq!(outside.screen_rect, ImeRect::new(1920, 1080, 1920, 1080));
        assert_eq!(outside.client_rect, ImeRect::new(1920, 1080, 1920, 1080));
        assert!(outside.client_rect.is_empty());
        assert!(outside.client_rect.left >= 0 && outside.client_rect.right <= 1920);
        assert!(outside.client_rect.top >= 0 && outside.client_rect.bottom <= 1080);
        assert!(outside.client_point.x <= 1920 && outside.client_point.y <= 1080);
    }

    #[test]
    fn ui_element_sink_lifecycle_only_positions_the_active_element() {
        let mut tracker = active_tracker();
        assert_eq!(tracker.update_ui_element(5), None, "no element has begun");

        assert_eq!(tracker.begin_ui_element(5), true, "pbShow while ink is active");
        let first = tracker.update_ui_element(5).expect("active element");
        assert_eq!(first.screen_rect, ImeRect::new(300, 200, 420, 264));
        assert_eq!(tracker.update_ui_element(6), None, "stale ids are ignored");

        // A new candidate element replaces the old one; a late End for the old id
        // must not end the new one.
        assert_eq!(tracker.begin_ui_element(6), true);
        assert_eq!(tracker.update_ui_element(5), None);
        assert!(tracker.update_ui_element(6).is_some());
        assert_eq!(tracker.end_ui_element(5), false);
        assert_eq!(tracker.active_ui_element(), Some(6));
        assert_eq!(tracker.end_ui_element(6), true);
        assert_eq!(tracker.update_ui_element(6), None);
        assert_eq!(tracker.active_ui_element(), None);

        // End then Begin works again; deactivate stops everything.
        assert_eq!(tracker.begin_ui_element(7), true);
        assert!(tracker.update_ui_element(7).is_some());
        assert_eq!(tracker.deactivate(), true);
        assert_eq!(tracker.deactivate(), false, "deactivate is idempotent");
        assert_eq!(tracker.begin_ui_element(7), false);
        assert_eq!(tracker.update_ui_element(7), None);
        assert_eq!(tracker.placement(), None);
        assert_eq!(tracker.composition_screen_rect(), None);
    }

    #[test]
    fn begin_and_update_are_suppressed_without_active_ink_or_composition() {
        let mut tracker = CandidateWindowTracker::new(0x10, VIRTUAL, (0, 0));
        assert_eq!(tracker.is_ink_active(), false);
        assert_eq!(tracker.begin_ui_element(1), false, "no ink → never show candidates");
        assert_eq!(tracker.update_ui_element(1), None);
        assert_eq!(tracker.placement(), None);

        tracker.set_active_composition(ImeRect::new(50, 50, 150, 90));
        assert_eq!(tracker.is_ink_active(), true);
        assert_eq!(tracker.begin_ui_element(1), true);
        assert!(tracker.update_ui_element(1).is_some());

        // A newer anchor (multi-anchor typing) immediately re-positions the same element.
        let moved = tracker.set_active_composition(ImeRect::new(500, 400, 640, 450));
        let moved = moved.expect("element still tracked");
        assert_eq!(moved.client_rect, ImeRect::new(500, 400, 640, 450));
        assert_eq!(moved.client_point, ImePoint { x: 500, y: 400 });
        // Repeated updates are deterministic.
        assert_eq!(tracker.update_ui_element(1), Some(moved));
    }

    #[test]
    fn focus_loss_deactivates_and_requires_reactivation() {
        let mut tracker = active_tracker();
        assert_eq!(tracker.begin_ui_element(9), true);
        assert!(tracker.update_ui_element(9).is_some());

        assert_eq!(tracker.focus_lost(), true);
        assert_eq!(tracker.is_ink_active(), false);
        assert_eq!(tracker.active_ui_element(), None);
        assert_eq!(tracker.composition_screen_rect(), None);
        assert_eq!(tracker.begin_ui_element(9), false, "must re-activate ink first");
        assert_eq!(tracker.update_ui_element(9), None);
        assert_eq!(tracker.focus_lost(), false, "already clear");

        // Ink activation re-arms candidate tracking.
        tracker.set_active_composition(ImeRect::new(100, 100, 200, 150));
        assert_eq!(tracker.begin_ui_element(9), true);
        assert!(tracker.update_ui_element(9).is_some());
    }

    #[test]
    fn zero_focus_contract_is_position_only() {
        assert_eq!(
            ZERO_FOCUS_CONTRACT,
            ZeroFocusContract {
                activates_overlay_window: false,
                changes_foreground_focus: false,
                moves_system_caret: false,
                moves_mouse_cursor: false,
            },
        );
        // The whole lifecycle still leaves the policy untouched: there is no
        // focus/cursor operation to call anywhere in this module.
        let mut tracker = CandidateWindowTracker::new(0x20, VIRTUAL, (0, 0));
        tracker.set_active_composition(ImeRect::new(10, 20, 110, 60));
        let _ = tracker.begin_ui_element(1);
        let placement = tracker.update_ui_element(1).unwrap();
        let _ = tracker.end_ui_element(1);
        let _ = tracker.focus_lost();
        assert_eq!(ZERO_FOCUS_CONTRACT.activates_overlay_window, false);
        assert_eq!(ZERO_FOCUS_CONTRACT.changes_foreground_focus, false);
        assert_eq!(placement.overlay_hwnd, 0x20);
    }
}
