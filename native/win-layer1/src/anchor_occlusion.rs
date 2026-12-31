//! Document-scoped anchor lifecycle and Z-order occlusion clipping (issue #323).
//!
//! These helpers are pure: no Win32 calls, no shared state, deterministic
//! output. They cover three observable failures on the real desktop:
//!
//! 1. An overlay anchored to a document stayed on top of a covering window
//!    (for example Edge behind Gemini). [`compute_visible_rects`] subtracts
//!    the higher-Z-order window frames so only the visible fragments remain.
//! 2. Switching Edge tabs (same HWND, a different title/URL) left the old
//!    page's overlays visible. [`AnchorKey::document_key`] binds an anchor to
//!    its document; [`AnchorLifecycle`] hides it on a tab switch and restores
//!    it only when its document returns. Closing the window removes its
//!    anchors.
//! 3. Fixed screen coordinates drifted when the host window moved or the
//!    document scrolled. [`apply_anchor_offset`] maps a document-space rect
//!    through the live client origin and scroll offset.
//!
//! The overlay thread still owns window enumeration, transparency/cloaked
//! filtering, UIA scroll state and painting; this module only answers the
//! geometry and lifecycle questions those paths feed into it.

use std::collections::BTreeMap;

use crate::protocol::{PaintAnchor, Rect};

/// A signed origin or offset in physical screen pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ScreenOffset {
    pub x: i32,
    pub y: i32,
}

impl ScreenOffset {
    pub const ZERO: Self = Self { x: 0, y: 0 };

    pub const fn new(x: i32, y: i32) -> Self {
        Self { x, y }
    }
}

/// Return the left/top/right/bottom edges of a paintable rect.
/// Empty rects and rects whose edges leave the i32 coordinate range are not
/// paintable and yield `None`.
fn rect_edges(rect: Rect) -> Option<(i64, i64, i64, i64)> {
    if rect.width <= 0 || rect.height <= 0 {
        return None;
    }
    let right = i64::from(rect.x) + i64::from(rect.width);
    let bottom = i64::from(rect.y) + i64::from(rect.height);
    if right > i64::from(i32::MAX) || bottom > i64::from(i32::MAX) {
        return None;
    }
    Some((i64::from(rect.x), i64::from(rect.y), right, bottom))
}

/// Subtract one covering rectangle from `base`.
///
/// The four possible pieces are disjoint: full-width top/bottom bands plus
/// the left/right columns beside the intersection. This never returns
/// overlapping pieces, and a cover that only touches an edge is a no-op.
fn subtract_rect(base: Rect, cut: Rect) -> Vec<Rect> {
    let Some((bx1, by1, bx2, by2)) = rect_edges(base) else {
        return Vec::new();
    };
    if cut.width <= 0 || cut.height <= 0 {
        return vec![base];
    }
    let cx1 = i64::from(cut.x);
    let cy1 = i64::from(cut.y);
    let cx2 = cx1 + i64::from(cut.width);
    let cy2 = cy1 + i64::from(cut.height);
    let x1 = bx1.max(cx1);
    let y1 = by1.max(cy1);
    let x2 = bx2.min(cx2);
    let y2 = by2.min(cy2);
    if x1 >= x2 || y1 >= y2 {
        return vec![base];
    }
    // Every edge below is clamped inside the valid base rect, so the i64
    // pieces always fit back into the i32 fields without wrapping.
    let mut pieces = Vec::with_capacity(4);
    let mut push = |x: i64, y: i64, width: i64, height: i64| {
        if width > 0 && height > 0 {
            pieces.push(Rect {
                x: x as i32,
                y: y as i32,
                width: width as i32,
                height: height as i32,
            });
        }
    };
    push(bx1, by1, bx2 - bx1, y1 - by1);
    push(bx1, y2, bx2 - bx1, by2 - y2);
    push(bx1, y1, x1 - bx1, y2 - y1);
    push(x2, y1, bx2 - x2, y2 - y1);
    pieces
}

/// Exact visible fragments of `target_rect` after higher-Z-order covering windows.
///
/// `target_rect` is the overlay rectangle (typically the host's client rect,
/// intersected with the patch bounds). `covering_rects` are the frame bounds of
/// visible, non-transparent top-level windows above the host in Z order - the
/// Gemini window over Edge in the issue #323 report. Callers must exclude
/// cloaked, transparent and click-through surfaces before calling; geometry
/// alone cannot see transparency.
///
/// Every covering rectangle is subtracted from all current fragments. The
/// result is disjoint and exact: fragments never overlap each other and their
/// union equals `target_rect` minus the union of the covers. An empty,
/// non-positive or unrepresentable target returns an empty list, as does a
/// fully covered target. A covering rect that only touches an edge (or has a
/// non-positive width/height) is a no-op.
pub fn compute_visible_rects(target_rect: Rect, covering_rects: &[Rect]) -> Vec<Rect> {
    if rect_edges(target_rect).is_none() {
        return Vec::new();
    }
    let mut fragments = vec![target_rect];
    for cover in covering_rects {
        if fragments.is_empty() {
            break;
        }
        let mut next = Vec::with_capacity(fragments.len().saturating_mul(4));
        for fragment in fragments {
            next.extend(subtract_rect(fragment, *cover));
        }
        fragments = next;
    }
    fragments
}

/// Map a document-space rectangle to physical screen space.
///
/// `doc_rect` is the anchor in the document's content coordinate space
/// (relative to the client-area origin at the anchor's scroll baseline);
/// `window_origin` is the live client-area origin in physical screen pixels;
/// `scroll_offset` is how far the content has been scrolled right/down since
/// that baseline (the same sign as `scroll_dx`/`scroll_dy` in the overlay's
/// scroll-delta path). The result is `doc_rect + window_origin - scroll_offset`,
/// retaining width and height.
///
/// Zoom is resolved by the caller before this call: the document-space rect
/// already includes the current scale, so only translation is applied here.
/// Arithmetic is checked; a non-positive input rect or any result outside the
/// i32 screen range fails closed to an empty rectangle instead of wrapping.
pub fn apply_anchor_offset(
    doc_rect: Rect,
    window_origin: ScreenOffset,
    scroll_offset: ScreenOffset,
) -> Rect {
    let empty = Rect { x: 0, y: 0, width: 0, height: 0 };
    if doc_rect.width <= 0 || doc_rect.height <= 0 {
        return empty;
    }
    let translated_x =
        i64::from(doc_rect.x) + i64::from(window_origin.x) - i64::from(scroll_offset.x);
    let translated_y =
        i64::from(doc_rect.y) + i64::from(window_origin.y) - i64::from(scroll_offset.y);
    let right = translated_x + i64::from(doc_rect.width);
    let bottom = translated_y + i64::from(doc_rect.height);
    let min = i64::from(i32::MIN);
    let max = i64::from(i32::MAX);
    if translated_x < min || translated_y < min || right > max || bottom > max {
        return empty;
    }
    Rect {
        x: translated_x as i32,
        y: translated_y as i32,
        width: doc_rect.width,
        height: doc_rect.height,
    }
}

/// Identity of one document-scoped overlay anchor.
///
/// `anchor_hwnd` is the raw window handle (`HWND` as `u64`). `document_key` is
/// an opaque fingerprint of the tab/document active in that window when the
/// overlay was anchored (for Edge, derived from title + URL by the producer).
/// `None` keeps the legacy window-scoped behaviour: the anchor matches every
/// document on its window and is never hidden by a tab switch.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct AnchorKey {
    pub anchor_hwnd: u64,
    pub document_key: Option<String>,
}

impl AnchorKey {
    pub fn new(anchor_hwnd: u64, document_key: Option<String>) -> Self {
        Self { anchor_hwnd, document_key }
    }

    pub fn for_document(anchor_hwnd: u64, document_key: impl Into<String>) -> Self {
        Self::new(anchor_hwnd, Some(document_key.into()))
    }

    /// Build the key of an anchor received over `layer1.paint`.
    /// `PaintAnchor::document_key` is the optional `documentKey` wire field.
    pub fn from_paint_anchor(anchor: &PaintAnchor) -> Self {
        Self::new(anchor.hwnd as u64, anchor.document_key.clone())
    }

    pub fn matches_window(&self, anchor_hwnd: u64) -> bool {
        self.anchor_hwnd == anchor_hwnd
    }

    /// True when this anchor belongs to `active_document_key` on its window.
    /// Legacy (`document_key: None`) anchors match every document.
    pub fn matches_document(&self, active_document_key: Option<&str>) -> bool {
        match self.document_key.as_deref() {
            None => true,
            Some(bound) => active_document_key == Some(bound),
        }
    }
}

/// Visibility state stored for a tracked anchor.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AnchorState {
    /// The anchor's document is active in its window: paint it (after clipping).
    Visible,
    /// Another tab/document is active in the same window: keep it hidden.
    HiddenTabSwitch,
    /// The anchor's window is gone: hide it and drop it.
    HiddenWindowClosed,
}

impl AnchorState {
    pub fn is_visible(self) -> bool {
        matches!(self, Self::Visible)
    }
}

/// The explicit transition a caller acts on after one lifecycle event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AnchorTransition {
    /// A new anchor was registered visible.
    Visible(AnchorKey),
    /// Same HWND, another document became active: hide until restored.
    HiddenTabSwitch(AnchorKey),
    /// The anchor window closed: hide and remove the anchor.
    HiddenWindowClosed(AnchorKey),
    /// The anchor's own document became active again: show it again.
    Restore(AnchorKey),
}

impl AnchorTransition {
    pub fn key(&self) -> &AnchorKey {
        match self {
            Self::Visible(key)
            | Self::HiddenTabSwitch(key)
            | Self::HiddenWindowClosed(key)
            | Self::Restore(key) => key,
        }
    }

    pub fn state(&self) -> AnchorState {
        match self {
            Self::Visible(_) | Self::Restore(_) => AnchorState::Visible,
            Self::HiddenTabSwitch(_) => AnchorState::HiddenTabSwitch,
            Self::HiddenWindowClosed(_) => AnchorState::HiddenWindowClosed,
        }
    }

    pub fn is_visible(&self) -> bool {
        matches!(self, Self::Visible(_) | Self::Restore(_))
    }
}

/// Document-scoped anchor lifecycle state machine.
///
/// Anchors are keyed by [`AnchorKey`], so anchors for several documents of the
/// same window can coexist: switching from tab A to B hides A's anchors while
/// B's (if previously hidden) are restored, and switching back reverses it.
#[derive(Debug, Clone, Default)]
pub struct AnchorLifecycle {
    anchors: BTreeMap<AnchorKey, AnchorState>,
}

impl AnchorLifecycle {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.anchors.len()
    }

    pub fn is_empty(&self) -> bool {
        self.anchors.is_empty()
    }

    pub fn state(&self, key: &AnchorKey) -> Option<AnchorState> {
        self.anchors.get(key).copied()
    }

    pub fn is_visible(&self, key: &AnchorKey) -> bool {
        self.state(key).is_some_and(AnchorState::is_visible)
    }

    /// Currently visible anchors, in deterministic key order.
    pub fn visible_keys(&self) -> impl Iterator<Item = &AnchorKey> {
        self.anchors
            .iter()
            .filter_map(|(key, state)| state.is_visible().then_some(key))
    }

    /// Track `key` as visible. A brand-new anchor returns `Visible`; an anchor
    /// hidden by a tab switch returns `Restore`; re-asserting an already
    /// visible key returns `Visible` again.
    pub fn visible(&mut self, key: AnchorKey) -> AnchorTransition {
        match self.anchors.insert(key.clone(), AnchorState::Visible) {
            Some(AnchorState::HiddenTabSwitch) => AnchorTransition::Restore(key),
            _ => AnchorTransition::Visible(key),
        }
    }

    /// Observe the active document on `anchor_hwnd` changing to
    /// `active_document_key` (a tab/title/URL switch). Anchors on that window
    /// bound to a different document become `HiddenTabSwitch`; anchors already
    /// hidden produce no repeated transition. Legacy `document_key: None`
    /// anchors stay visible.
    pub fn hidden_tab_switch(
        &mut self,
        anchor_hwnd: u64,
        active_document_key: Option<&str>,
    ) -> Vec<AnchorTransition> {
        let mut transitions = Vec::new();
        for (key, state) in self.anchors.iter_mut() {
            if key.anchor_hwnd != anchor_hwnd
                || *state != AnchorState::Visible
                || key.matches_document(active_document_key)
            {
                continue;
            }
            *state = AnchorState::HiddenTabSwitch;
            transitions.push(AnchorTransition::HiddenTabSwitch(key.clone()));
        }
        transitions
    }

    /// Observe the active document on `anchor_hwnd` becoming
    /// `active_document_key`: anchors hidden by a tab switch whose bound
    /// document matches are restored. Other hidden anchors stay hidden;
    /// visible anchors are untouched.
    pub fn restore(
        &mut self,
        anchor_hwnd: u64,
        active_document_key: Option<&str>,
    ) -> Vec<AnchorTransition> {
        let mut transitions = Vec::new();
        for (key, state) in self.anchors.iter_mut() {
            if key.anchor_hwnd != anchor_hwnd
                || *state != AnchorState::HiddenTabSwitch
                || !key.matches_document(active_document_key)
            {
                continue;
            }
            *state = AnchorState::Visible;
            transitions.push(AnchorTransition::Restore(key.clone()));
        }
        transitions
    }

    /// Apply one observed tab/document change on `anchor_hwnd`: hide anchors
    /// bound to the previous document, then restore anchors bound to the new
    /// one. Returns `HiddenTabSwitch` transitions first, then `Restore`.
    pub fn active_document_changed(
        &mut self,
        anchor_hwnd: u64,
        active_document_key: Option<&str>,
    ) -> Vec<AnchorTransition> {
        let mut transitions = self.hidden_tab_switch(anchor_hwnd, active_document_key);
        transitions.extend(self.restore(anchor_hwnd, active_document_key));
        transitions
    }

    /// The anchor window closed: every anchor on `anchor_hwnd` transitions to
    /// `HiddenWindowClosed` and is removed from the machine (window-close
    /// cleanup). The returned keys are in deterministic key order. Calling it
    /// again returns an empty list.
    pub fn hidden_window_closed(&mut self, anchor_hwnd: u64) -> Vec<AnchorTransition> {
        let keys: Vec<AnchorKey> = self
            .anchors
            .keys()
            .filter(|key| key.anchor_hwnd == anchor_hwnd)
            .cloned()
            .collect();
        let mut transitions = Vec::with_capacity(keys.len());
        for key in keys {
            self.anchors.remove(&key);
            transitions.push(AnchorTransition::HiddenWindowClosed(key));
        }
        transitions
    }

    /// Reconcile one window observation: a dead window closes its anchors,
    /// otherwise the active document change hides/restores them.
    pub fn observe_window(
        &mut self,
        anchor_hwnd: u64,
        alive: bool,
        active_document_key: Option<&str>,
    ) -> Vec<AnchorTransition> {
        if alive {
            self.active_document_changed(anchor_hwnd, active_document_key)
        } else {
            self.hidden_window_closed(anchor_hwnd)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: i32, y: i32, width: i32, height: i32) -> Rect {
        Rect { x, y, width, height }
    }

    fn area(r: Rect) -> i64 {
        i64::from(r.width) * i64::from(r.height)
    }

    fn overlap(a: Rect, b: Rect) -> bool {
        let ax1 = i64::from(a.x);
        let ay1 = i64::from(a.y);
        let ax2 = ax1 + i64::from(a.width);
        let ay2 = ay1 + i64::from(a.height);
        let bx1 = i64::from(b.x);
        let by1 = i64::from(b.y);
        let bx2 = bx1 + i64::from(b.width);
        let by2 = by1 + i64::from(b.height);
        ax1.max(bx1) < ax2.min(bx2) && ay1.max(by1) < ay2.min(by2)
    }

    fn assert_disjoint(fragments: &[Rect]) {
        for (i, a) in fragments.iter().enumerate() {
            for b in &fragments[i + 1..] {
                assert!(!overlap(*a, *b), "fragments overlap: {a:?} and {b:?}");
            }
        }
    }

    fn assert_inside(inner: Rect, outer: Rect) {
        assert!(inner.width > 0 && inner.height > 0, "{inner:?} must be non-empty");
        let ix2 = i64::from(inner.x) + i64::from(inner.width);
        let iy2 = i64::from(inner.y) + i64::from(inner.height);
        let ox2 = i64::from(outer.x) + i64::from(outer.width);
        let oy2 = i64::from(outer.y) + i64::from(outer.height);
        assert!(
            inner.x >= outer.x && inner.y >= outer.y && ix2 <= ox2 && iy2 <= oy2,
            "{inner:?} escapes {outer:?}"
        );
    }

    fn key(hwnd: u64, document: Option<&str>) -> AnchorKey {
        AnchorKey::new(hwnd, document.map(str::to_owned))
    }

    #[test]
    fn non_overlapping_or_touching_covers_leave_the_target_unchanged() {
        let target = rect(10, 20, 200, 150);
        let covers = [
            rect(400, 500, 30, 30),
            rect(-100, -100, 50, 50),
            rect(210, 20, 100, 150),
            rect(10, 170, 200, 40),
            rect(10, 20, 0, 150),
            rect(10, 20, 200, -5),
        ];
        assert_eq!(compute_visible_rects(target, &covers), vec![target]);
    }

    #[test]
    fn a_center_cover_splits_the_target_into_four_disjoint_fragments() {
        let target = rect(0, 0, 100, 100);
        let cover = rect(40, 20, 20, 30);
        let visible = compute_visible_rects(target, &[cover]);
        assert_eq!(
            visible,
            vec![
                rect(0, 0, 100, 20),
                rect(0, 50, 100, 50),
                rect(0, 20, 40, 30),
                rect(60, 20, 40, 30),
            ]
        );
        assert_disjoint(&visible);
        assert_eq!(visible.iter().map(|r| area(*r)).sum::<i64>(), 10_000 - 600);
        for fragment in &visible {
            assert!(!overlap(*fragment, cover));
            assert_inside(*fragment, target);
        }
    }

    #[test]
    fn a_partial_edge_cover_clips_only_the_covered_side() {
        let target = rect(0, 0, 100, 100);
        let cover = rect(60, 0, 80, 100);
        assert_eq!(compute_visible_rects(target, &[cover]), vec![rect(0, 0, 60, 100)]);
        let cover_from_left = rect(-40, 0, 65, 100);
        assert_eq!(
            compute_visible_rects(target, &[cover_from_left]),
            vec![rect(25, 0, 75, 100)]
        );
    }

    #[test]
    fn a_cover_equal_to_or_larger_than_the_target_hides_everything() {
        let target = rect(0, 0, 100, 100);
        assert!(compute_visible_rects(target, &[rect(0, 0, 100, 100)]).is_empty());
        assert!(compute_visible_rects(target, &[rect(-20, -20, 400, 400)]).is_empty());
        assert!(compute_visible_rects(target, &[rect(0, 0, 100, 50), rect(0, 50, 100, 50)]).is_empty());
        assert!(compute_visible_rects(rect(0, 0, 0, 100), &[]).is_empty());
    }

    #[test]
    fn multiple_covering_windows_leave_only_the_exact_remaining_strip() {
        let target = rect(0, 0, 120, 80);
        let covers = [
            rect(0, 0, 40, 80),
            rect(80, 0, 40, 80),
            rect(40, 20, 40, 40),
        ];
        let visible = compute_visible_rects(target, &covers);
        assert_eq!(visible, vec![rect(40, 0, 40, 20), rect(40, 60, 40, 20)]);
        assert_disjoint(&visible);
        assert_eq!(visible.iter().map(|r| area(*r)).sum::<i64>(), 40 * 20 * 2);
        for fragment in &visible {
            assert_inside(*fragment, target);
            for cover in &covers {
                assert!(!overlap(*fragment, *cover));
            }
        }
    }

    #[test]
    fn overlapping_covering_windows_do_not_duplicate_visible_fragments() {
        let target = rect(0, 0, 100, 100);
        let covers = [rect(0, 0, 60, 60), rect(30, 30, 60, 60)];
        let visible = compute_visible_rects(target, &covers);
        assert_disjoint(&visible);
        for fragment in &visible {
            assert_inside(*fragment, target);
            for cover in &covers {
                assert!(!overlap(*fragment, *cover));
            }
        }
        // Union of the covers: 2 * 3600 - 30 * 30 = 6300, leaving 3700 pixels.
        assert_eq!(visible.iter().map(|r| area(*r)).sum::<i64>(), 10_000 - 6_300);
    }

    #[test]
    fn overflowing_cover_geometry_is_safe_and_still_clips() {
        let target = rect(0, 0, 100, 100);
        let huge_cover = rect(50, 0, i32::MAX, i32::MAX);
        assert_eq!(compute_visible_rects(target, &[huge_cover]), vec![rect(0, 0, 50, 100)]);
        let overflowing_target = rect(i32::MAX - 10, 0, 50, 100);
        assert!(compute_visible_rects(overflowing_target, &[]).is_empty());
    }

    #[test]
    fn randomized_occlusion_matches_brute_force_visible_cells() {
        fn next(state: &mut u64) -> u32 {
            *state = state
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (*state >> 33) as u32
        }
        let mut state = 0x323_u64;
        for _ in 0..256 {
            let target = rect(
                (next(&mut state) % 40) as i32,
                (next(&mut state) % 40) as i32,
                1 + (next(&mut state) % 24) as i32,
                1 + (next(&mut state) % 24) as i32,
            );
            let cover_count = (next(&mut state) % 5) as usize;
            let covers: Vec<Rect> = (0..cover_count)
                .map(|_| {
                    rect(
                        (next(&mut state) % 60) as i32,
                        (next(&mut state) % 60) as i32,
                        (next(&mut state) % 30) as i32,
                        (next(&mut state) % 30) as i32,
                    )
                })
                .collect();
            let visible = compute_visible_rects(target, &covers);
            assert_disjoint(&visible);
            for fragment in &visible {
                assert_inside(*fragment, target);
                for cover in &covers {
                    assert!(
                        !overlap(*fragment, *cover),
                        "visible {fragment:?} overlaps cover {cover:?}"
                    );
                }
            }
            let mut expected = 0_i64;
            for y in target.y..(target.y + target.height) {
                for x in target.x..(target.x + target.width) {
                    let covered = covers.iter().any(|cover| {
                        cover.width > 0
                            && cover.height > 0
                            && x >= cover.x
                            && x < cover.x + cover.width
                            && y >= cover.y
                            && y < cover.y + cover.height
                    });
                    if !covered {
                        expected += 1;
                    }
                }
            }
            let actual: i64 = visible.iter().map(|r| area(*r)).sum();
            assert_eq!(
                actual, expected,
                "target={target:?} covers={covers:?} visible={visible:?}"
            );
        }
    }

    #[test]
    fn a_new_anchor_starts_visible_and_is_tracked_once() {
        let mut lifecycle = AnchorLifecycle::new();
        let anchor = key(0x100, Some("edge:nature-2022-01-06.pdf"));
        assert!(lifecycle.is_empty());
        assert_eq!(
            lifecycle.visible(anchor.clone()),
            AnchorTransition::Visible(anchor.clone())
        );
        assert_eq!(lifecycle.state(&anchor), Some(AnchorState::Visible));
        assert!(lifecycle.is_visible(&anchor));
        assert_eq!(lifecycle.len(), 1);
        assert_eq!(lifecycle.visible_keys().collect::<Vec<_>>(), vec![&anchor]);
    }

    #[test]
    fn a_tab_title_switch_hides_the_anchor_and_returning_restores_it() {
        let mut lifecycle = AnchorLifecycle::new();
        let edge_anchor = key(0x200, Some("edge:https://nature.com/nature-2022-01-06.pdf"));
        lifecycle.visible(edge_anchor.clone());

        assert_eq!(
            lifecycle.hidden_tab_switch(0x200, Some("edge:https://news.example/other")),
            vec![AnchorTransition::HiddenTabSwitch(edge_anchor.clone())]
        );
        assert_eq!(lifecycle.state(&edge_anchor), Some(AnchorState::HiddenTabSwitch));
        assert!(!lifecycle.is_visible(&edge_anchor));
        assert!(lifecycle
            .hidden_tab_switch(0x200, Some("edge:https://news.example/other"))
            .is_empty());
        assert!(lifecycle.restore(0x200, Some("edge:https://news.example/third")).is_empty());
        assert_eq!(lifecycle.state(&edge_anchor), Some(AnchorState::HiddenTabSwitch));

        assert_eq!(
            lifecycle.restore(0x200, Some("edge:https://nature.com/nature-2022-01-06.pdf")),
            vec![AnchorTransition::Restore(edge_anchor.clone())]
        );
        assert_eq!(lifecycle.state(&edge_anchor), Some(AnchorState::Visible));
        assert!(lifecycle.is_visible(&edge_anchor));
        assert!(lifecycle
            .restore(0x200, Some("edge:https://nature.com/nature-2022-01-06.pdf"))
            .is_empty());
    }

    #[test]
    fn active_document_changed_swaps_anchors_on_the_same_hwnd() {
        let mut lifecycle = AnchorLifecycle::new();
        let a = key(7, Some("doc-a"));
        let b = key(7, Some("doc-b"));
        lifecycle.visible(a.clone());
        lifecycle.visible(b.clone());

        assert_eq!(
            lifecycle.active_document_changed(7, Some("doc-a")),
            vec![AnchorTransition::HiddenTabSwitch(b.clone())]
        );
        assert!(lifecycle.is_visible(&a));
        assert_eq!(lifecycle.state(&b), Some(AnchorState::HiddenTabSwitch));

        assert_eq!(
            lifecycle.active_document_changed(7, Some("doc-b")),
            vec![
                AnchorTransition::HiddenTabSwitch(a.clone()),
                AnchorTransition::Restore(b.clone()),
            ]
        );
        assert_eq!(lifecycle.state(&a), Some(AnchorState::HiddenTabSwitch));
        assert_eq!(lifecycle.state(&b), Some(AnchorState::Visible));
    }

    #[test]
    fn a_tab_switch_only_affects_anchors_on_that_window() {
        let mut lifecycle = AnchorLifecycle::new();
        let switched_window = key(0x10, Some("doc-a"));
        let other_window = key(0x20, Some("doc-a"));
        lifecycle.visible(switched_window.clone());
        lifecycle.visible(other_window.clone());

        assert_eq!(
            lifecycle.hidden_tab_switch(0x10, Some("doc-b")),
            vec![AnchorTransition::HiddenTabSwitch(switched_window.clone())]
        );
        assert_eq!(lifecycle.state(&switched_window), Some(AnchorState::HiddenTabSwitch));
        assert!(lifecycle.is_visible(&other_window));
    }

    #[test]
    fn a_legacy_anchor_without_a_document_key_is_unaffected_by_tab_switches() {
        let mut lifecycle = AnchorLifecycle::new();
        let legacy = key(0x30, None);
        lifecycle.visible(legacy.clone());
        assert!(legacy.matches_document(Some("anything")));
        assert!(legacy.matches_document(None));
        assert!(lifecycle.hidden_tab_switch(0x30, Some("doc-b")).is_empty());
        assert!(lifecycle.is_visible(&legacy));
        assert!(lifecycle.restore(0x30, Some("doc-a")).is_empty());
        assert_eq!(lifecycle.state(&legacy), Some(AnchorState::Visible));

        let scoped = key(0x30, Some("doc-a"));
        assert!(scoped.matches_document(Some("doc-a")));
        assert!(!scoped.matches_document(Some("doc-b")));
        assert!(!scoped.matches_document(None));
    }

    #[test]
    fn window_close_cleans_up_every_anchor_for_that_window() {
        let mut lifecycle = AnchorLifecycle::new();
        let a = key(0x40, Some("doc-a"));
        let b = key(0x40, Some("doc-b"));
        let other = key(0x50, Some("doc-a"));
        lifecycle.visible(a.clone());
        lifecycle.visible(b.clone());
        lifecycle.visible(other.clone());
        lifecycle.hidden_tab_switch(0x40, Some("doc-a"));

        assert_eq!(
            lifecycle.hidden_window_closed(0x40),
            vec![
                AnchorTransition::HiddenWindowClosed(a.clone()),
                AnchorTransition::HiddenWindowClosed(b.clone()),
            ]
        );
        assert_eq!(lifecycle.state(&a), None);
        assert_eq!(lifecycle.state(&b), None);
        assert_eq!(lifecycle.len(), 1);
        assert!(lifecycle.is_visible(&other));
        assert!(lifecycle.hidden_window_closed(0x40).is_empty());
        assert!(lifecycle.is_visible(&other));
        assert_eq!(lifecycle.len(), 1);
    }

    #[test]
    fn restoring_a_document_only_revives_its_own_hidden_anchors() {
        let mut lifecycle = AnchorLifecycle::new();
        let a = key(0x60, Some("doc-a"));
        let b = key(0x60, Some("doc-b"));
        lifecycle.visible(a.clone());
        lifecycle.visible(b.clone());

        assert_eq!(
            lifecycle.hidden_tab_switch(0x60, Some("doc-c")),
            vec![
                AnchorTransition::HiddenTabSwitch(a.clone()),
                AnchorTransition::HiddenTabSwitch(b.clone()),
            ]
        );
        assert_eq!(
            lifecycle.restore(0x60, Some("doc-a")),
            vec![AnchorTransition::Restore(a.clone())]
        );
        assert_eq!(lifecycle.state(&a), Some(AnchorState::Visible));
        assert_eq!(lifecycle.state(&b), Some(AnchorState::HiddenTabSwitch));
    }

    #[test]
    fn visible_on_a_tab_hidden_anchor_emits_restore() {
        let mut lifecycle = AnchorLifecycle::new();
        let a = key(0x70, Some("doc-a"));
        lifecycle.visible(a.clone());
        lifecycle.hidden_tab_switch(0x70, Some("doc-b"));
        assert_eq!(lifecycle.visible(a.clone()), AnchorTransition::Restore(a.clone()));
        assert_eq!(lifecycle.state(&a), Some(AnchorState::Visible));
    }

    #[test]
    fn observe_window_closes_dead_windows_and_switches_live_ones() {
        let mut lifecycle = AnchorLifecycle::new();
        let a = key(0x80, Some("doc-a"));
        lifecycle.visible(a.clone());
        assert_eq!(
            lifecycle.observe_window(0x80, true, Some("doc-b")),
            vec![AnchorTransition::HiddenTabSwitch(a.clone())]
        );
        assert_eq!(
            lifecycle.observe_window(0x80, true, Some("doc-a")),
            vec![AnchorTransition::Restore(a.clone())]
        );
        assert_eq!(
            lifecycle.observe_window(0x80, false, Some("doc-a")),
            vec![AnchorTransition::HiddenWindowClosed(a.clone())]
        );
        assert!(lifecycle.is_empty());
    }

    #[test]
    fn transition_and_state_helpers_agree() {
        let anchor = key(0x90, Some("doc-a"));
        assert_eq!(AnchorTransition::Visible(anchor.clone()).state(), AnchorState::Visible);
        assert_eq!(AnchorTransition::Restore(anchor.clone()).state(), AnchorState::Visible);
        assert_eq!(
            AnchorTransition::HiddenTabSwitch(anchor.clone()).state(),
            AnchorState::HiddenTabSwitch
        );
        assert_eq!(
            AnchorTransition::HiddenWindowClosed(anchor.clone()).state(),
            AnchorState::HiddenWindowClosed
        );
        assert!(AnchorTransition::Visible(anchor.clone()).is_visible());
        assert!(AnchorTransition::Restore(anchor.clone()).is_visible());
        assert!(!AnchorTransition::HiddenTabSwitch(anchor.clone()).is_visible());
        assert!(!AnchorTransition::HiddenWindowClosed(anchor.clone()).is_visible());
        assert_eq!(AnchorTransition::Restore(anchor.clone()).key(), &anchor);
        assert_eq!(AnchorTransition::Restore(anchor.clone()).key().anchor_hwnd, 0x90);
    }

    #[test]
    fn anchor_key_can_be_built_from_a_protocol_paint_anchor() {
        let anchor = PaintAnchor {
            hwnd: 0x1234,
            rect: crate::protocol::AnchoredRect { x: 1.0, y: 2.0, width: 3.0, height: 4.0 },
            coordinate_space: crate::protocol::AnchorCoordinateSpace::ClientPixels,
            scroll_x_ratio: None,
            scroll_y_ratio: None,
            document_key: Some("edge:nature".into()),
        };
        let anchor_key = AnchorKey::from_paint_anchor(&anchor);
        assert_eq!(anchor_key.anchor_hwnd, 0x1234);
        assert_eq!(anchor_key.document_key.as_deref(), Some("edge:nature"));
        assert!(anchor_key.matches_document(Some("edge:nature")));
        assert!(!anchor_key.matches_document(Some("edge:other")));
    }

    #[test]
    fn paint_anchor_document_key_is_optional_on_the_wire() {
        let legacy: PaintAnchor = serde_json::from_str(
            r#"{"hwnd":1,"rect":{"x":0.0,"y":0.0,"width":1.0,"height":1.0}}"#,
        )
        .unwrap();
        assert_eq!(legacy.document_key, None);
        let scoped: PaintAnchor = serde_json::from_str(
            r#"{"hwnd":1,"documentKey":"edge:nature","rect":{"x":0.0,"y":0.0,"width":1.0,"height":1.0}}"#,
        )
        .unwrap();
        assert_eq!(scoped.document_key.as_deref(), Some("edge:nature"));
        let legacy_json = serde_json::to_value(&legacy).unwrap();
        assert!(legacy_json.get("documentKey").is_none());
        let scoped_json = serde_json::to_value(&scoped).unwrap();
        assert_eq!(scoped_json["documentKey"], "edge:nature");
    }

    #[test]
    fn the_window_origin_translates_the_document_rect_into_screen_space() {
        let doc = rect(10, 20, 30, 40);
        assert_eq!(
            apply_anchor_offset(doc, ScreenOffset::new(100, 200), ScreenOffset::ZERO),
            rect(110, 220, 30, 40)
        );
    }

    #[test]
    fn scrolling_moves_content_up_and_left_by_the_scroll_offset() {
        let doc = rect(10, 20, 30, 40);
        let visible =
            apply_anchor_offset(doc, ScreenOffset::new(100, 200), ScreenOffset::new(25, 35));
        assert_eq!(visible, rect(85, 185, 30, 40));
        assert_eq!(
            apply_anchor_offset(doc, ScreenOffset::new(100, 200), ScreenOffset::new(-5, -7)),
            rect(115, 227, 30, 40)
        );
    }

    #[test]
    fn window_moves_and_scroll_offsets_compose_without_changing_size() {
        let doc = rect(0, 0, 500, 300);
        let moved = apply_anchor_offset(
            doc,
            ScreenOffset::new(-1920, -1080),
            ScreenOffset::new(120, 45),
        );
        assert_eq!(moved, rect(-2040, -1125, 500, 300));
        assert_eq!((moved.width, moved.height), (doc.width, doc.height));
    }

    #[test]
    fn zero_extent_document_rects_and_overflow_fail_closed_to_empty() {
        let empty = rect(0, 0, 0, 0);
        assert_eq!(
            apply_anchor_offset(rect(5, 5, 0, 10), ScreenOffset::new(1, 1), ScreenOffset::ZERO),
            empty
        );
        assert_eq!(
            apply_anchor_offset(rect(5, 5, 10, -1), ScreenOffset::new(1, 1), ScreenOffset::ZERO),
            empty
        );
        assert_eq!(
            apply_anchor_offset(rect(i32::MAX - 5, 10, 100, 20), ScreenOffset::ZERO, ScreenOffset::ZERO),
            empty
        );
        assert_eq!(
            apply_anchor_offset(rect(0, 0, 100, 100), ScreenOffset::new(i32::MAX, 0), ScreenOffset::ZERO),
            empty
        );
        assert_eq!(
            apply_anchor_offset(rect(0, 0, 100, 100), ScreenOffset::new(0, i32::MAX), ScreenOffset::ZERO),
            empty
        );
        assert_eq!(
            apply_anchor_offset(
                rect(i32::MIN + 5, 0, 100, 20),
                ScreenOffset::ZERO,
                ScreenOffset::new(10, 0)
            ),
            empty
        );
        assert_eq!(
            apply_anchor_offset(rect(i32::MAX - 10, 0, 10, 5), ScreenOffset::ZERO, ScreenOffset::ZERO),
            rect(i32::MAX - 10, 0, 10, 5)
        );
        assert_eq!(
            apply_anchor_offset(rect(0, i32::MAX - 4, 10, 4), ScreenOffset::ZERO, ScreenOffset::ZERO),
            rect(0, i32::MAX - 4, 10, 4)
        );
    }
}
