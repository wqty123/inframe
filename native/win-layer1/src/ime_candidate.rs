//! TSF/IME candidate-window tracking contract for Spatial Ink (issue #132).
//!
//! ## Scope (honest)
//!
//! The geometry, candidate state, paging and lifecycle below are pure, FFI-free
//! and testable without a live TSF server. Behind `#[cfg(windows)]`, [`tsf_com`]
//! adds the real COM adapters that drive the same state machine:
//!
//! * [`tsf_com::CandidateUiElementSink`] is a real COM object implementing
//!   `ITfUIElementSink_Impl`; [`tsf_com::advise_ui_element_sink`] advises it on
//!   the `ITfSource` of an `ITfThreadMgr`.
//! * [`tsf_com::CandidateListElementAdapter`] forwards the
//!   `ITfCandidateListUIElement` members to [`CandidateListUiElementBoundary`]
//!   and pairs every returned `BSTR` with `SysFreeString` through
//!   [`tsf_com::BstrReleaseGuard`].
//!
//! Still NOT wired here: host-side thread-manager startup / `Activate` call
//! sites, `ITfUIElement::GetRect`, and the real `ImmSetCompositionWindow` call.
//! What is fixed is the geometry, candidate state, paging and lifecycle: the
//! composition rect (physical screen pixels) is converted to the overlay client
//! and clamped, candidate UI elements and their strings are only accepted while
//! ink is active, and nothing in this path can activate the overlay, take
//! foreground focus or move the caret/cursor (see [`ZERO_FOCUS_CONTRACT`]).
//!
//! ## Adapter mapping (implemented by [`tsf_com`] on Windows)
//!
//! ```text
//! ITfUIElementSink::BeginUIElement(id, pbShow)
//!     -> let b = tracker.begin_ui_element_boundary(id);
//!        *pbShow = b.pb_show;   // always FALSE: suppress the OS candidate window
//! ITfUIElementSink::UpdateUIElement(id)
//!     -> if let Some(p) = tracker.update_ui_element(id) { position(p) }
//! ITfCandidateListUIElement::GetCount/GetString/GetSelection/GetCurrentPage/
//!     GetPageIndex -> CandidateListUiElementBoundary impl
//!     -> tracker.sync_candidate_list(&list)
//! ITfUIElementSink::EndUIElement(id)      -> tracker.end_ui_element(id);
//! ITfThreadMgrEventSink::OnSetFocus(..)   -> tracker.focus_lost();
//! ink_set_active(false) / Esc / TTL reap  -> tracker.deactivate();
//!
//! // Non-TSF (IMM32-only) IME fallback, no ITfUIElementSink element exists:
//! tracker.imm32_set_composition_window()
//!     -> ImmSetCompositionWindow(himc, &COMPOSITIONFORM { .. });
//! ```
//!
//! `GetString` returns a COM `BSTR`; the live adapter wraps it in
//! [`CandidateStringLease`], whose release hook calls `SysFreeString`. The
//! tracker consumes every lease through [`free_string`] and never retains the raw
//! `BSTR`. L0 Direct2D / L1 WebView2 render [`CandidateWindowTracker::candidates`]
//! frameless next to [`CompositionWindowPlacement::client_rect`].
//!
//! The non-TSF fallback can only position the composition window through
//! `ImmSetCompositionWindow`; IMM32 has no UI-element sink, so the OS candidate
//! list still draws and is not captured or suppressed here.

use serde::{Deserialize, Serialize};

/// A physical-pixel rectangle; `right`/`bottom` are exclusive.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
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
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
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

/// Default number of candidates shown on one page.
pub const DEFAULT_CANDIDATE_PAGE_SIZE: usize = 9;
/// Hard upper bound on candidate strings copied from one UI element.
pub const MAX_CANDIDATE_COUNT: usize = 512;

/// Current candidate page: a page size plus the zero-based page index. After a
/// `ITfCandidateListUIElement` sync the size is the largest `GetPageIndex` page
/// span, while `current_page()` uses the exact reported page starts.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CandidatePageRange {
    pub page_size: usize,
    pub page_index: usize,
}

impl CandidatePageRange {
    /// A page size of zero is normalized to one (never divide by zero).
    pub const fn new(page_size: usize, page_index: usize) -> Self {
        let page_size = if page_size == 0 { 1 } else { page_size };
        Self { page_size, page_index }
    }

    pub fn first_index(&self) -> usize {
        self.page_size.saturating_mul(self.page_index)
    }

    pub fn end_index(&self, candidate_count: usize) -> usize {
        self.first_index()
            .saturating_add(self.page_size)
            .min(candidate_count)
    }

    pub fn page_count(&self, candidate_count: usize) -> usize {
        let page_size = self.page_size.max(1);
        candidate_count
            .saturating_add(page_size - 1)
            / page_size
    }
}

/// An owned copy of one `ITfCandidateListUIElement::GetString` result plus the
/// release hook that models the caller's mandatory `SysFreeString`.
///
/// A live COM adapter builds this from the returned `BSTR`: it copies the
/// UTF-16 payload into `text`, then calls `SysFreeString` exactly once in the
/// release closure. Dropping an unfreed lease runs the hook too, so the pairing
/// cannot leak on an early exit. The pure in-memory boundary uses
/// [`CandidateStringLease::new`] (no hook).
pub struct CandidateStringLease {
    text: String,
    release: Option<Box<dyn FnOnce()>>,
}

impl std::fmt::Debug for CandidateStringLease {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CandidateStringLease")
            .field("text", &self.text)
            .field("has_release", &self.release.is_some())
            .finish()
    }
}

impl CandidateStringLease {
    pub fn new(text: impl Into<String>) -> Self {
        Self { text: text.into(), release: None }
    }

    pub fn with_release(text: impl Into<String>, release: impl FnOnce() + 'static) -> Self {
        Self { text: text.into(), release: Some(Box::new(release)) }
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    /// Consume the lease: run the release hook exactly once (the live adapter's
    /// `SysFreeString`) and return the copied string.
    pub fn free(mut self) -> String {
        if let Some(release) = self.release.take() {
            release();
        }
        std::mem::take(&mut self.text)
    }
}

impl Drop for CandidateStringLease {
    fn drop(&mut self) {
        if let Some(release) = self.release.take() {
            release();
        }
    }
}

/// Pair `ITfCandidateListUIElement::GetString` with `SysFreeString`: consumes
/// the lease (running its release hook once) and returns the copied string.
pub fn free_string(lease: CandidateStringLease) -> String {
    lease.free()
}

/// Read boundary over the `ITfCandidateListUIElement` members the tracker uses.
///
/// A live adapter implements each method by forwarding to the matching COM
/// method (same `Get*` names). `get_page_index` mirrors
/// `GetPageIndex(out pIndex, in uSize, out puPageCnt)` and returns the candidate
/// indexes at which each page starts. The caller owns the lease returned by
/// `get_string`; the tracker releases it with [`free_string`].
pub trait CandidateListUiElementBoundary {
    fn get_count(&self) -> usize;
    fn get_string(&self, index: usize) -> Option<CandidateStringLease>;
    fn get_selection(&self) -> usize;
    fn get_current_page(&self) -> usize;
    fn get_page_index(&self) -> Vec<usize>;
}

/// In-memory implementation of [`CandidateListUiElementBoundary`]; deterministic
/// and FFI-free, so the contract can be exercised without a live TSF server.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CandidateListSnapshot {
    pub candidates: Vec<String>,
    pub selected_index: usize,
    pub page_size: usize,
    pub current_page: usize,
}

impl CandidateListSnapshot {
    /// `selected_index` is clamped, `page_size` is at least 1, and `current_page`
    /// starts on the page that contains the selection.
    pub fn new(candidates: Vec<String>, selected_index: usize, page_size: usize) -> Self {
        let page_size = page_size.max(1);
        let selected_index = selected_index.min(candidates.len().saturating_sub(1));
        let current_page = selected_index / page_size;
        Self { candidates, selected_index, page_size, current_page }
    }
}

impl CandidateListUiElementBoundary for CandidateListSnapshot {
    fn get_count(&self) -> usize {
        self.candidates.len()
    }

    fn get_string(&self, index: usize) -> Option<CandidateStringLease> {
        self.candidates
            .get(index)
            .cloned()
            .map(CandidateStringLease::new)
    }

    fn get_selection(&self) -> usize {
        self.selected_index
    }

    fn get_current_page(&self) -> usize {
        self.current_page
    }

    fn get_page_index(&self) -> Vec<usize> {
        if self.candidates.is_empty() {
            Vec::new()
        } else {
            (0..self.candidates.len()).step_by(self.page_size).collect()
        }
    }
}

/// One candidate row in the read-only renderer snapshot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CandidateEntrySnapshot {
    /// Index into the full candidate list.
    pub index: usize,
    pub text: String,
    /// This entry is the candidate currently selected by the IME.
    pub selected: bool,
    /// This entry is on the visible candidate page.
    pub on_current_page: bool,
}

/// Read-only snapshot of the candidate window, directly consumable by the L0
/// Direct2D and L1 WebView2 renderers and serde-serializable for IPC.
///
/// It is an owned copy: mutating it cannot affect the tracker.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CandidateWindowSnapshot {
    /// Active UI element id; `None` until a `BeginUIElement` is admitted.
    pub ui_element_id: Option<u32>,
    /// All candidate strings in IME order (already copied out of their BSTRs).
    pub candidates: Vec<String>,
    /// One row per candidate, with selection/page flags resolved.
    pub entries: Vec<CandidateEntrySnapshot>,
    pub selected_index: usize,
    pub page_index: usize,
    pub page_size: usize,
    pub page_count: usize,
    /// Candidate index at which each page starts (same order as the tracker).
    pub page_starts: Vec<usize>,
    /// Clamped client-relative composition rect for the frameless candidate box.
    pub client_rect: Option<ImeRect>,
    /// Client anchor; the top-left of `client_rect`.
    pub client_point: Option<ImePoint>,
}

impl Default for CandidateWindowSnapshot {
    fn default() -> Self {
        Self {
            ui_element_id: None,
            candidates: Vec::new(),
            entries: Vec::new(),
            selected_index: 0,
            page_index: 0,
            page_size: DEFAULT_CANDIDATE_PAGE_SIZE,
            page_count: 0,
            page_starts: Vec::new(),
            client_rect: None,
            client_point: None,
        }
    }
}

impl CandidateWindowSnapshot {
    /// The entries on the visible page, in display order.
    pub fn current_page_entries(&self) -> impl Iterator<Item = &CandidateEntrySnapshot> {
        self.entries.iter().filter(|entry| entry.on_current_page)
    }
}

/// `ITfUIElementSink::BeginUIElement(id, pbShow)` boundary result.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BeginUiElementBoundary {
    /// True when the element is admitted as the tracked candidate UI element
    /// (ink active with a composition rect).
    pub tracked: bool,
    /// Value the adapter stores into `*pbShow`. Always `false`: the OS floating
    /// candidate window is suppressed on every Begin so it cannot paint outside
    /// the frameless overlay; Newtype renders
    /// [`CandidateWindowTracker::candidates`] itself.
    pub pb_show: bool,
}

/// Pure request for the non-TSF IMM32 fallback:
/// `ImmSetCompositionWindow(himc, &COMPOSITIONFORM { dwStyle: CFS_POINT,
/// ptCurrentPos: client_point, rcArea: client_rect })`. Both rect and point use
/// the same clamped, overlay-client-relative geometry as the TSF placement.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Imm32CompositionWindow {
    pub overlay_hwnd: isize,
    pub screen_rect: ImeRect,
    pub client_rect: ImeRect,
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
    candidates: Vec<String>,
    selected_index: usize,
    page_range: CandidatePageRange,
    /// Candidate indexes at which each page starts: TSF `GetPageIndex` or a
    /// uniform split for the manual `set_candidates` path.
    page_starts: Vec<usize>,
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
            candidates: Vec::new(),
            selected_index: 0,
            page_range: CandidatePageRange::new(DEFAULT_CANDIDATE_PAGE_SIZE, 0),
            page_starts: Vec::new(),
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

    pub fn candidates(&self) -> &[String] {
        &self.candidates
    }

    pub fn selected_index(&self) -> usize {
        self.selected_index
    }

    pub fn page_range(&self) -> CandidatePageRange {
        self.page_range
    }

    /// Number of pages in the current candidate list.
    pub fn page_count(&self) -> usize {
        self.page_starts.len()
    }

    /// The candidate slice of the current page (empty when there is no list).
    pub fn current_page(&self) -> &[String] {
        match self.page_starts.get(self.page_range.page_index) {
            Some(&start) => {
                let end = self
                    .page_starts
                    .get(self.page_range.page_index + 1)
                    .copied()
                    .unwrap_or(self.candidates.len());
                &self.candidates[start..end.min(self.candidates.len())]
            }
            None => &[],
        }
    }

    /// Read-only candidate snapshot for the L0 Direct2D / L1 WebView2 renderers.
    /// Owned copy: no tracker state is shared or mutable through it. The
    /// placement fields are `None` until a UI element is being tracked.
    pub fn snapshot(&self) -> CandidateWindowSnapshot {
        let placement = self.placement();
        let page_start = self.page_starts.get(self.page_range.page_index).copied();
        let page_end = page_start.map(|_| {
            self.page_starts
                .get(self.page_range.page_index + 1)
                .copied()
                .unwrap_or(self.candidates.len())
                .min(self.candidates.len())
        });
        let entries = self
            .candidates
            .iter()
            .enumerate()
            .map(|(index, text)| CandidateEntrySnapshot {
                index,
                text: text.clone(),
                selected: index == self.selected_index,
                on_current_page: matches!(
                    (page_start, page_end),
                    (Some(start), Some(end)) if index >= start && index < end
                ),
            })
            .collect();
        CandidateWindowSnapshot {
            ui_element_id: self.active_ui_element,
            candidates: self.candidates.clone(),
            entries,
            selected_index: self.selected_index,
            page_index: self.page_range.page_index,
            page_size: self.page_range.page_size,
            page_count: self.page_starts.len(),
            page_starts: self.page_starts.clone(),
            client_rect: placement.map(|placement| placement.client_rect),
            client_point: placement.map(|placement| placement.client_point),
        }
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
        let had = self.ink_active
            || self.composition_screen.is_some()
            || self.active_ui_element.is_some()
            || !self.candidates.is_empty();
        self.ink_active = false;
        self.composition_screen = None;
        self.active_ui_element = None;
        self.reset_candidates();
        had
    }

    /// `ITfThreadMgrEventSink::OnSetFocus` moved away from the ink host (or to
    /// null): candidate tracking cannot stay alive across focus loss. Clear
    /// everything; ink must be re-activated before candidates show again.
    pub fn focus_lost(&mut self) -> bool {
        self.deactivate()
    }

    /// Admission for an `ITfUIElementSink::BeginUIElement` id: true when ink is
    /// active with a composition rect. A new id replaces the tracked element and
    /// resets its candidate state; a late End for the old id is then ignored.
    ///
    /// This bool is NOT the COM `*pbShow` answer — use
    /// `begin_ui_element_boundary` for the real sink boundary, which always
    /// suppresses the OS candidate window.
    pub fn begin_ui_element(&mut self, id: u32) -> bool {
        if !self.ink_active || self.composition_screen.is_none() {
            return false;
        }
        self.active_ui_element = Some(id);
        self.reset_candidates();
        true
    }

    /// `ITfUIElementSink::BeginUIElement(id, pbShow)` boundary: admit the element
    /// and hand the adapter the value to store into `*pbShow`. That value is
    /// always `false` so TSF never draws its own floating candidate window;
    /// Newtype renders `candidates()` frameless beside the placement instead.
    pub fn begin_ui_element_boundary(&mut self, id: u32) -> BeginUiElementBoundary {
        let tracked = self.begin_ui_element(id);
        BeginUiElementBoundary { tracked, pb_show: false }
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
            self.reset_candidates();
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
        let (screen_rect, client_rect, client_point) = self.clamped_composition()?;
        Some(CompositionWindowPlacement {
            overlay_hwnd: self.overlay_hwnd,
            ui_element_id: element,
            screen_rect,
            client_rect,
            client_point,
        })
    }

    /// Shared geometry: clamp the composition rect to the virtual screen and
    /// translate it into the overlay client. No focus or cursor state involved.
    fn clamped_composition(&self) -> Option<(ImeRect, ImeRect, ImePoint)> {
        if !self.ink_active {
            return None;
        }
        let screen_rect = self.composition_screen?.clamp_to(self.screen_bounds);
        let client_bounds = ImeRect::new(0, 0, self.screen_bounds.width(), self.screen_bounds.height());
        let client_rect = screen_rect
            .translated(
                self.client_origin.x.saturating_neg(),
                self.client_origin.y.saturating_neg(),
            )
            .clamp_to(client_bounds);
        let client_point = ImePoint { x: client_rect.left, y: client_rect.top };
        Some((screen_rect, client_rect, client_point))
    }

    /// Non-TSF IMM32 fallback: a `COMPOSITIONFORM` request for
    /// `ImmSetCompositionWindow` that does not need an `ITfUIElementSink`
    /// element (legacy IMEs have none). Geometry is identical to `placement()`.
    /// Legacy IMEs do not expose a candidate list here, so their OS candidate
    /// window still draws; only its anchor is positioned.
    pub fn imm32_set_composition_window(&self) -> Option<Imm32CompositionWindow> {
        let (screen_rect, client_rect, client_point) = self.clamped_composition()?;
        Some(Imm32CompositionWindow {
            overlay_hwnd: self.overlay_hwnd,
            screen_rect,
            client_rect,
            client_point,
        })
    }

    /// Enable/disable candidate paging for the manual candidate path and
    /// re-split the current list at the new size. A zero page size is rejected.
    pub fn set_page_size(&mut self, page_size: usize) -> bool {
        if page_size == 0 {
            return false;
        }
        self.page_range.page_size = page_size;
        self.rebuild_uniform_pages();
        true
    }

    /// Replace the candidate list for the active ink block. Requires active ink
    /// and a composition rect; `selected_index` is clamped and the page follows
    /// it. Returns false (leaving state untouched) when ink is inactive.
    pub fn set_candidates(&mut self, candidates: Vec<String>, selected_index: usize) -> bool {
        if !self.ink_active || self.composition_screen.is_none() {
            return false;
        }
        self.candidates = candidates;
        let count = self.candidates.len();
        self.selected_index = if count == 0 { 0 } else { selected_index.min(count - 1) };
        self.rebuild_uniform_pages();
        true
    }

    /// Drop the candidate list, selection and page index (page size is kept).
    pub fn clear_candidates(&mut self) -> bool {
        let had = !self.candidates.is_empty();
        self.reset_candidates();
        had
    }

    /// Change the selected candidate (absolute index, clamped). The current page
    /// follows the selection. Returns false when there is no candidate list.
    pub fn set_selected_index(&mut self, selected_index: usize) -> bool {
        if self.candidates.is_empty() {
            self.selected_index = 0;
            return false;
        }
        self.selected_index = selected_index.min(self.candidates.len() - 1);
        self.page_range.page_index = self.page_for_index(self.selected_index);
        true
    }

    pub fn select_next(&mut self) -> bool {
        if self.candidates.is_empty() || self.selected_index + 1 >= self.candidates.len() {
            return false;
        }
        self.selected_index += 1;
        self.page_range.page_index = self.page_for_index(self.selected_index);
        true
    }

    pub fn select_previous(&mut self) -> bool {
        if self.candidates.is_empty() || self.selected_index == 0 {
            return false;
        }
        self.selected_index -= 1;
        self.page_range.page_index = self.page_for_index(self.selected_index);
        true
    }

    /// Jump to a page (clamped); the first candidate of that page becomes the
    /// selection. Returns false when there is no candidate list.
    pub fn set_page_index(&mut self, page_index: usize) -> bool {
        if self.page_starts.is_empty() {
            return false;
        }
        let page_index = page_index.min(self.page_starts.len() - 1);
        self.page_range.page_index = page_index;
        self.selected_index = self.page_starts[page_index];
        true
    }

    pub fn next_page(&mut self) -> bool {
        if self.page_range.page_index + 1 >= self.page_starts.len() {
            return false;
        }
        self.set_page_index(self.page_range.page_index + 1)
    }

    pub fn previous_page(&mut self) -> bool {
        match self.page_range.page_index.checked_sub(1) {
            Some(page_index) => self.set_page_index(page_index),
            None => false,
        }
    }

    fn reset_candidates(&mut self) {
        self.candidates.clear();
        self.selected_index = 0;
        self.page_range.page_index = 0;
        self.page_starts.clear();
    }

    fn rebuild_uniform_pages(&mut self) {
        let count = self.candidates.len();
        if count == 0 {
            self.selected_index = 0;
            self.page_range.page_index = 0;
            self.page_starts.clear();
            return;
        }
        self.selected_index = self.selected_index.min(count - 1);
        let page_size = self.page_range.page_size.max(1);
        self.page_starts = (0..count).step_by(page_size).collect();
        self.page_range.page_index = self.page_for_index(self.selected_index);
    }

    fn page_for_index(&self, index: usize) -> usize {
        Self::page_for_index_in(&self.page_starts, index)
    }

    fn page_for_index_in(page_starts: &[usize], index: usize) -> usize {
        page_starts
            .partition_point(|&start| start <= index)
            .saturating_sub(1)
    }

    /// `ITfCandidateListUIElement` boundary read: copy the candidate list through
    /// `GetString` (every lease released exactly once via [`free_string`]), take
    /// `GetSelection`, and derive paging from `GetPageIndex` + `GetCurrentPage`.
    /// Rejected (no boundary calls, no allocation) while ink is inactive.
    ///
    /// Page starts are normalized (sorted, deduplicated, 0 inserted when
    /// missing, values past the candidate count dropped). A selection outside the
    /// list is clamped. If `GetCurrentPage` is out of range or does not contain
    /// the selection, the page containing the selection is used.
    pub fn sync_candidate_list(&mut self, list: &dyn CandidateListUiElementBoundary) -> bool {
        if !self.ink_active || self.composition_screen.is_none() {
            return false;
        }
        let count = list.get_count().min(MAX_CANDIDATE_COUNT);
        let mut candidates = Vec::with_capacity(count);
        for index in 0..count {
            match list.get_string(index) {
                Some(lease) => candidates.push(free_string(lease)),
                None => break,
            }
        }
        if candidates.is_empty() {
            self.reset_candidates();
            return true;
        }
        let selected_index = list.get_selection().min(candidates.len() - 1);
        let mut page_starts = list.get_page_index();
        page_starts.retain(|&start| start < candidates.len());
        page_starts.sort_unstable();
        page_starts.dedup();
        if page_starts.first() != Some(&0) {
            page_starts.insert(0, 0);
        }
        let page_size = page_starts
            .windows(2)
            .map(|pair| pair[1] - pair[0])
            .chain(std::iter::once(
                candidates.len() - page_starts[page_starts.len() - 1],
            ))
            .max()
            .unwrap_or(candidates.len())
            .max(1);
        let page_count = page_starts.len();
        let selection_page = Self::page_for_index_in(&page_starts, selected_index);
        let current_page = list.get_current_page().min(page_count - 1);
        let page_end = page_starts
            .get(current_page + 1)
            .copied()
            .unwrap_or(candidates.len());
        let page_index = if page_starts[current_page] <= selected_index && selected_index < page_end {
            current_page
        } else {
            selection_page
        };
        self.candidates = candidates;
        self.selected_index = selected_index;
        self.page_starts = page_starts;
        self.page_range = CandidatePageRange { page_size, page_index };
        true
    }
}

/// Real Windows Text Services COM adapters for the candidate contract above.
///
/// The sink is an actual COM object implementing `ITfUIElementSink_Impl`; the
/// candidate-list boundary forwards to a live `ITfCandidateListUIElement`.
/// `ITfUIElement::GetRect` / `ImmSetCompositionWindow` and host-side thread-manager
/// startup remain outside this module.
#[cfg(windows)]
pub mod tsf_com {
    use super::*;
    use std::sync::{Arc, Mutex, MutexGuard};

    use windows::core::{implement, Interface, Result, BOOL, BSTR};
    use windows::Win32::Foundation::SysFreeString;
    use windows::Win32::UI::TextServices::{
        ITfCandidateListUIElement, ITfSource, ITfThreadMgr, ITfUIElementMgr, ITfUIElementSink,
        ITfUIElementSink_Impl,
    };

    /// Lock the shared tracker, recovering from poison: a panic in another
    /// tracker caller must not turn the COM sink into an abort.
    fn lock_tracker(
        tracker: &Mutex<CandidateWindowTracker>,
    ) -> MutexGuard<'_, CandidateWindowTracker> {
        tracker.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Releases a COM `BSTR` through `SysFreeString` exactly once.
    ///
    /// Owns the `BSTR` returned by `ITfCandidateListUIElement::GetString` until
    /// drop. `Drop` calls the releaser and then `mem::forget`s the `BSTR`, so
    /// its own `Drop` cannot free it a second time. Unwinding still runs this
    /// `Drop`, so an early return or panic cannot leak the BSTR.
    pub struct BstrReleaseGuard {
        bstr: Option<BSTR>,
        release: unsafe fn(&BSTR),
    }

    unsafe fn sys_free_bstr(bstr: &BSTR) {
        unsafe { SysFreeString(bstr) };
    }

    impl BstrReleaseGuard {
        pub fn new(bstr: BSTR) -> Self {
            Self { bstr: Some(bstr), release: sys_free_bstr }
        }

        #[cfg(test)]
        pub(super) fn with_release(bstr: BSTR, release: unsafe fn(&BSTR)) -> Self {
            Self { bstr: Some(bstr), release }
        }

        /// Copy the UTF-16 text (lossy; never retains the BSTR).
        pub fn text(&self) -> String {
            match &self.bstr {
                Some(bstr) => String::from_utf16_lossy(bstr),
                None => String::new(),
            }
        }

        /// Copy the text into a [`CandidateStringLease`] whose release hook
        /// drops this guard. Early drop or panic then still runs `SysFreeString`.
        pub fn into_lease(self) -> CandidateStringLease {
            let text = self.text();
            CandidateStringLease::with_release(text, move || drop(self))
        }
    }

    impl Drop for BstrReleaseGuard {
        fn drop(&mut self) {
            if let Some(bstr) = self.bstr.take() {
                unsafe { (self.release)(&bstr) };
                std::mem::forget(bstr); // released above; never double free
            }
        }
    }

    /// Copy a fresh COM `BSTR` into a boundary lease paired with `SysFreeString`.
    pub fn bstr_into_lease(bstr: BSTR) -> CandidateStringLease {
        BstrReleaseGuard::new(bstr).into_lease()
    }

    /// Live `ITfCandidateListUIElement` -> [`CandidateListUiElementBoundary`]
    /// adapter: every method forwards to the matching COM getter.
    pub struct CandidateListElementAdapter<'a> {
        element: &'a ITfCandidateListUIElement,
    }

    impl<'a> CandidateListElementAdapter<'a> {
        pub fn new(element: &'a ITfCandidateListUIElement) -> Self {
            Self { element }
        }
    }

    impl CandidateListUiElementBoundary for CandidateListElementAdapter<'_> {
        fn get_count(&self) -> usize {
            unsafe { self.element.GetCount().map(|count| count as usize).unwrap_or(0) }
        }

        fn get_string(&self, index: usize) -> Option<CandidateStringLease> {
            let index = u32::try_from(index).ok()?;
            let bstr = unsafe { self.element.GetString(index).ok()? };
            Some(bstr_into_lease(bstr))
        }

        fn get_selection(&self) -> usize {
            unsafe { self.element.GetSelection().map(|index| index as usize).unwrap_or(0) }
        }

        fn get_current_page(&self) -> usize {
            unsafe { self.element.GetCurrentPage().map(|page| page as usize).unwrap_or(0) }
        }

        fn get_page_index(&self) -> Vec<usize> {
            let count = self.get_count().min(MAX_CANDIDATE_COUNT);
            if count == 0 {
                return Vec::new();
            }
            let mut indexes = vec![0u32; count];
            let mut page_count = 0u32;
            if unsafe { self.element.GetPageIndex(&mut indexes, &mut page_count) }.is_err() {
                return Vec::new();
            }
            indexes.truncate((page_count as usize).min(count));
            indexes.into_iter().map(|index| index as usize).collect()
        }
    }

    /// Real COM `ITfUIElementSink`: `BeginUIElement` always answers
    /// `*pbShow = FALSE` (the OS candidate window never paints over the
    /// frameless overlay) and drives [`CandidateWindowTracker`].
    ///
    /// Share the tracker with the host through [`CandidateUiElementSink::tracker`]
    /// and render [`CandidateWindowSnapshot`] from it.
    #[implement(ITfUIElementSink)]
    pub struct CandidateUiElementSink {
        tracker: Arc<Mutex<CandidateWindowTracker>>,
    }

    impl CandidateUiElementSink {
        pub fn new(tracker: Arc<Mutex<CandidateWindowTracker>>) -> Self {
            Self { tracker }
        }

        pub fn tracker(&self) -> Arc<Mutex<CandidateWindowTracker>> {
            Arc::clone(&self.tracker)
        }

        /// Owned read-only candidate snapshot for the renderer.
        pub fn snapshot(&self) -> CandidateWindowSnapshot {
            lock_tracker(&self.tracker).snapshot()
        }

        /// Sync a candidate list directly (the `UpdateUIElement` work without
        /// needing the manager): returns false while ink is inactive.
        pub fn sync_candidate_list(&self, list: &ITfCandidateListUIElement) -> bool {
            let mut tracker = lock_tracker(&self.tracker);
            let adapter = CandidateListElementAdapter::new(list);
            tracker.sync_candidate_list(&adapter)
        }

        /// Fetch the UI element for the active id from `manager`, cast it to
        /// `ITfCandidateListUIElement`, and sync it. Returns false when nothing
        /// is tracked, the manager has no such element, or the element is not a
        /// candidate list.
        pub fn sync_active_candidate_list(&self, manager: &ITfUIElementMgr) -> bool {
            let id = {
                let tracker = lock_tracker(&self.tracker);
                if !tracker.is_ink_active() {
                    return false;
                }
                match tracker.active_ui_element() {
                    Some(id) => id,
                    None => return false,
                }
            };
            let element = match unsafe { manager.GetUIElement(id) } {
                Ok(element) => element,
                Err(_) => return false,
            };
            let list: ITfCandidateListUIElement = match element.cast() {
                Ok(list) => list,
                Err(_) => return false,
            };
            self.sync_candidate_list(&list)
        }
    }

    impl ITfUIElementSink_Impl for CandidateUiElementSink_Impl {
        fn BeginUIElement(&self, dwuielementid: u32, pbshow: *mut BOOL) -> Result<()> {
            // Suppress the OS candidate window on every Begin, tracked or not.
            if !pbshow.is_null() {
                unsafe { *pbshow = BOOL(0) };
            }
            let mut tracker = lock_tracker(&self.tracker);
            let _ = tracker.begin_ui_element_boundary(dwuielementid);
            Ok(())
        }

        fn UpdateUIElement(&self, dwuielementid: u32) -> Result<()> {
            let mut tracker = lock_tracker(&self.tracker);
            let _ = tracker.update_ui_element(dwuielementid);
            Ok(())
        }

        fn EndUIElement(&self, dwuielementid: u32) -> Result<()> {
            let mut tracker = lock_tracker(&self.tracker);
            let _ = tracker.end_ui_element(dwuielementid);
            Ok(())
        }
    }

    /// Advise the sink on the thread manager's `ITfSource` (IID
    /// `ITfUIElementSink`) and return the cookie for [`unadvise_ui_element_sink`].
    pub unsafe fn advise_ui_element_sink(
        thread_mgr: &ITfThreadMgr,
        sink: &ITfUIElementSink,
    ) -> Result<u32> {
        let source: ITfSource = thread_mgr.cast()?;
        unsafe { source.AdviseSink(&ITfUIElementSink::IID, sink) }
    }

    /// Remove a previously advised UI element sink.
    pub unsafe fn unadvise_ui_element_sink(thread_mgr: &ITfThreadMgr, cookie: u32) -> Result<()> {
        let source: ITfSource = thread_mgr.cast()?;
        unsafe { source.UnadviseSink(cookie) }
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

        assert_eq!(tracker.begin_ui_element(5), true, "admitted while ink is active");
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

    fn strings(parts: &[&str]) -> Vec<String> {
        parts.iter().map(|part| part.to_string()).collect()
    }

    struct CountingCandidateList {
        candidates: Vec<String>,
        selected: usize,
        current_page: usize,
        page_starts: Vec<usize>,
        releases: std::rc::Rc<std::cell::Cell<usize>>,
        get_string_calls: std::rc::Rc<std::cell::Cell<usize>>,
        fail_at: Option<usize>,
    }

    impl CandidateListUiElementBoundary for CountingCandidateList {
        fn get_count(&self) -> usize {
            self.candidates.len()
        }

        fn get_string(&self, index: usize) -> Option<CandidateStringLease> {
            self.get_string_calls
                .set(self.get_string_calls.get() + 1);
            if self.fail_at == Some(index) {
                return None;
            }
            let releases = std::rc::Rc::clone(&self.releases);
            self.candidates.get(index).cloned().map(|text| {
                CandidateStringLease::with_release(text, move || {
                    releases.set(releases.get() + 1)
                })
            })
        }

        fn get_selection(&self) -> usize {
            self.selected
        }

        fn get_current_page(&self) -> usize {
            self.current_page
        }

        fn get_page_index(&self) -> Vec<usize> {
            self.page_starts.clone()
        }
    }

    #[test]
    fn candidate_state_paging_and_selection_follow_the_active_ink_block() {
        let mut tracker = active_tracker();
        assert!(tracker.candidates().is_empty());
        assert_eq!(tracker.selected_index(), 0);
        assert_eq!(tracker.page_count(), 0);
        assert!(tracker.current_page().is_empty());

        let words = strings(&["一", "二", "三", "四", "五", "六", "七", "八", "九", "十"]);
        assert!(tracker.set_page_size(4));
        assert!(!tracker.set_page_size(0), "a zero page size is rejected");
        assert!(tracker.set_candidates(words, 6));
        assert_eq!(tracker.candidates().len(), 10);
        assert_eq!(tracker.selected_index(), 6);
        assert_eq!(tracker.page_range(), CandidatePageRange { page_size: 4, page_index: 1 });
        assert_eq!(tracker.page_count(), 3);
        assert_eq!(tracker.current_page(), strings(&["五", "六", "七", "八"]).as_slice());

        assert!(tracker.set_selected_index(8));
        assert_eq!(tracker.selected_index(), 8);
        assert_eq!(tracker.page_range().page_index, 2, "page follows the selection");
        assert_eq!(tracker.current_page(), strings(&["九", "十"]).as_slice());
        assert!(tracker.select_next());
        assert_eq!(tracker.selected_index(), 9);
        assert!(!tracker.select_next(), "last candidate stops");
        assert!(tracker.select_previous());
        assert_eq!(tracker.selected_index(), 8);
        assert_eq!(tracker.page_range().page_index, 2);
        assert!(tracker.select_previous());
        assert_eq!(tracker.selected_index(), 7);
        assert_eq!(tracker.page_range().page_index, 1);

        assert!(tracker.set_page_index(0));
        assert_eq!(tracker.selected_index(), 0);
        assert!(tracker.next_page());
        assert_eq!((tracker.page_range().page_index, tracker.selected_index()), (1, 4));
        assert!(tracker.next_page());
        assert_eq!((tracker.page_range().page_index, tracker.selected_index()), (2, 8));
        assert!(!tracker.next_page());
        assert!(tracker.previous_page());
        assert_eq!((tracker.page_range().page_index, tracker.selected_index()), (1, 4));
        assert!(tracker.set_page_index(99), "page index is clamped");
        assert_eq!(tracker.page_range().page_index, 2);
        assert_eq!(tracker.selected_index(), 8);

        assert!(tracker.set_selected_index(999), "selection index is clamped");
        assert_eq!(tracker.selected_index(), 9);
        assert_eq!(tracker.page_range().page_index, 2);
        assert!(!tracker.select_next());
        assert!(tracker.clear_candidates());
        assert!(!tracker.clear_candidates(), "already clear");
        assert!(tracker.candidates().is_empty());
        assert_eq!(tracker.selected_index(), 0);
        assert_eq!(tracker.page_count(), 0);
        assert!(tracker.current_page().is_empty());
    }

    #[test]
    fn candidate_state_requires_active_ink_and_clears_on_ui_element_lifecycle() {
        let mut tracker = CandidateWindowTracker::new(0x30, VIRTUAL, (0, 0));
        let words = strings(&["甲", "乙"]);
        assert!(!tracker.set_candidates(words.clone(), 0), "inactive ink holds no candidates");
        assert!(tracker.candidates().is_empty());

        tracker.set_active_composition(ImeRect::new(100, 100, 200, 150));
        assert!(tracker.begin_ui_element(3));
        assert!(tracker.set_candidates(words.clone(), 1));
        assert_eq!(tracker.selected_index(), 1);

        assert!(tracker.begin_ui_element(4), "new element");
        assert!(tracker.candidates().is_empty(), "candidate state belongs to the old element");
        assert!(tracker.set_candidates(words.clone(), 0));
        assert!(tracker.end_ui_element(4));
        assert!(tracker.candidates().is_empty(), "EndUIElement drops candidate state");
        assert!(tracker.set_candidates(words.clone(), 0), "ink is still active");

        assert!(tracker.focus_lost());
        assert!(tracker.candidates().is_empty());
        assert!(!tracker.set_candidates(words.clone(), 0));
        assert!(!tracker.set_selected_index(1));
        assert!(!tracker.next_page());
        assert!(!tracker.previous_page());
        assert!(!tracker.set_page_index(0));
    }

    #[test]
    fn begin_ui_element_boundary_always_sets_pb_show_false() {
        let mut tracker = CandidateWindowTracker::new(0x40, VIRTUAL, (0, 0));
        assert_eq!(
            tracker.begin_ui_element_boundary(1),
            BeginUiElementBoundary { tracked: false, pb_show: false },
            "inactive ink is not tracked and still suppresses"
        );
        assert_eq!(tracker.active_ui_element(), None);

        tracker.set_active_composition(ImeRect::new(10, 10, 110, 60));
        let admitted = tracker.begin_ui_element_boundary(2);
        assert_eq!(admitted, BeginUiElementBoundary { tracked: true, pb_show: false });
        assert!(!admitted.pb_show, "OS floating candidate window is always suppressed");
        assert_eq!(tracker.active_ui_element(), Some(2));
        assert!(tracker.update_ui_element(2).is_some());

        tracker.set_active_composition(ImeRect::new(30, 30, 220, 80));
        let again = tracker.begin_ui_element_boundary(3);
        assert_eq!(again, BeginUiElementBoundary { tracked: true, pb_show: false });
        assert_eq!(tracker.active_ui_element(), Some(3));
    }

    #[test]
    fn candidate_string_lease_pairs_get_string_with_sys_free_string_once() {
        let releases = std::rc::Rc::new(std::cell::Cell::new(0));
        let r = std::rc::Rc::clone(&releases);
        let lease = CandidateStringLease::with_release("候", move || r.set(r.get() + 1));
        assert_eq!(lease.text(), "候");
        assert_eq!(free_string(lease), "候");
        assert_eq!(releases.get(), 1, "free_string releases the BSTR exactly once");

        let r = std::rc::Rc::clone(&releases);
        let lease = CandidateStringLease::with_release("选", move || r.set(r.get() + 1));
        drop(lease);
        assert_eq!(releases.get(), 2, "an unfreed lease releases on drop");
        assert_eq!(free_string(CandidateStringLease::new("plain")), "plain");
        assert_eq!(releases.get(), 2, "a lease without hook is a no-op release");
    }

    #[test]
    fn candidate_list_boundary_reads_tsf_members_and_releases_every_bstr() {
        use std::cell::Cell;
        use std::rc::Rc;

        let releases = Rc::new(Cell::new(0));
        let calls = Rc::new(Cell::new(0));
        let list = CountingCandidateList {
            candidates: strings(&["你", "好", "你", "们", "尼"]),
            selected: 3,
            current_page: 1,
            page_starts: vec![0, 3],
            releases: Rc::clone(&releases),
            get_string_calls: Rc::clone(&calls),
            fail_at: None,
        };
        let mut tracker = active_tracker();
        assert!(tracker.begin_ui_element_boundary(11).tracked);
        assert!(tracker.sync_candidate_list(&list));
        assert_eq!(calls.get(), 5, "GetString called once per candidate");
        assert_eq!(releases.get(), 5, "every returned BSTR released exactly once");
        assert_eq!(tracker.candidates(), strings(&["你", "好", "你", "们", "尼"]).as_slice());
        assert_eq!(tracker.selected_index(), 3);
        assert_eq!(tracker.page_range(), CandidatePageRange { page_size: 3, page_index: 1 });
        assert_eq!(tracker.current_page(), strings(&["们", "尼"]).as_slice());
    }

    #[test]
    fn candidate_list_boundary_stops_on_missing_get_string_and_releases_what_it_got() {
        use std::cell::Cell;
        use std::rc::Rc;

        let releases = Rc::new(Cell::new(0));
        let calls = Rc::new(Cell::new(0));
        let list = CountingCandidateList {
            candidates: strings(&["a", "b", "c", "d"]),
            selected: 3,
            current_page: 0,
            page_starts: vec![0, 2],
            releases: Rc::clone(&releases),
            get_string_calls: Rc::clone(&calls),
            fail_at: Some(2),
        };
        let mut tracker = active_tracker();
        assert!(tracker.sync_candidate_list(&list));
        assert_eq!(calls.get(), 3, "GetString stops at the first failure");
        assert_eq!(releases.get(), 2, "only the two returned BSTRs were released");
        assert_eq!(tracker.candidates(), strings(&["a", "b"]).as_slice());
        assert_eq!(tracker.selected_index(), 1, "selection is clamped to the copied list");
        assert_eq!(tracker.page_range(), CandidatePageRange { page_size: 2, page_index: 0 });
    }

    #[test]
    fn candidate_list_boundary_is_not_polled_while_ink_is_inactive() {
        use std::cell::Cell;
        use std::rc::Rc;

        let releases = Rc::new(Cell::new(0));
        let calls = Rc::new(Cell::new(0));
        let list = CountingCandidateList {
            candidates: strings(&["a"]),
            selected: 0,
            current_page: 0,
            page_starts: vec![0],
            releases: Rc::clone(&releases),
            get_string_calls: Rc::clone(&calls),
            fail_at: None,
        };
        let mut tracker = CandidateWindowTracker::new(0, VIRTUAL, (0, 0));
        assert!(!tracker.sync_candidate_list(&list));
        assert_eq!(calls.get(), 0, "inactive ink never calls GetString");
        assert_eq!(releases.get(), 0);
        assert!(tracker.candidates().is_empty());
    }

    #[test]
    fn candidate_list_snapshot_pages_with_get_page_index_and_get_current_page() {
        let candidates: Vec<String> = (1..=10).map(|n| format!("c{n}")).collect();
        let mut list = CandidateListSnapshot::new(candidates, 5, 4);
        assert_eq!(list.get_count(), 10);
        assert_eq!(list.get_selection(), 5);
        assert_eq!(list.get_current_page(), 1);
        assert_eq!(list.get_page_index(), vec![0, 4, 8]);
        assert_eq!(list.get_string(0).unwrap().text(), "c1");
        assert!(list.get_string(10).is_none(), "out-of-range GetString returns None");

        let mut tracker = active_tracker();
        assert!(tracker.begin_ui_element(1));
        assert!(tracker.sync_candidate_list(&list));
        assert_eq!(tracker.selected_index(), 5);
        assert_eq!(tracker.page_range(), CandidatePageRange { page_size: 4, page_index: 1 });
        assert_eq!(tracker.current_page().len(), 4);
        assert_eq!(tracker.current_page()[0], "c5");

        list.selected_index = 8;
        list.current_page = 2;
        assert!(tracker.sync_candidate_list(&list));
        assert_eq!(tracker.selected_index(), 8);
        assert_eq!(tracker.page_range().page_index, 2);
        assert_eq!(tracker.current_page().len(), 2);

        // GetCurrentPage disagrees with GetSelection: the selection's page wins.
        list.current_page = 0;
        assert!(tracker.sync_candidate_list(&list));
        assert_eq!(tracker.page_range().page_index, 2);

        // Out-of-range current page is clamped.
        list.current_page = 99;
        assert!(tracker.sync_candidate_list(&list));
        assert_eq!(tracker.page_range().page_index, 2);
    }

    #[test]
    fn candidate_list_boundary_caps_hostile_get_count() {
        use std::cell::Cell;
        use std::rc::Rc;

        let releases = Rc::new(Cell::new(0));
        let calls = Rc::new(Cell::new(0));
        let list = CountingCandidateList {
            candidates: vec!["word".to_string(); MAX_CANDIDATE_COUNT + 9],
            selected: 0,
            current_page: 0,
            page_starts: vec![0],
            releases: Rc::clone(&releases),
            get_string_calls: Rc::clone(&calls),
            fail_at: None,
        };
        let mut tracker = active_tracker();
        assert!(tracker.sync_candidate_list(&list));
        assert_eq!(tracker.candidates().len(), MAX_CANDIDATE_COUNT);
        assert_eq!(calls.get(), MAX_CANDIDATE_COUNT);
        assert_eq!(releases.get(), MAX_CANDIDATE_COUNT);
    }

    #[test]
    fn candidate_page_range_math_saturates() {
        let range = CandidatePageRange::new(4, 1);
        assert_eq!(range.first_index(), 4);
        assert_eq!(range.end_index(10), 8);
        assert_eq!(range.page_count(10), 3);
        assert_eq!(range.page_count(0), 0);
        assert_eq!(CandidatePageRange::new(0, 0).page_size, 1, "zero size is normalized");
        let huge = CandidatePageRange::new(usize::MAX, usize::MAX);
        assert_eq!(huge.first_index(), usize::MAX);
        assert_eq!(huge.end_index(10), 10);
        assert_eq!(huge.page_count(10), 1);
    }

    #[test]
    fn imm32_set_composition_window_is_the_non_tsf_fallback() {
        let mut tracker = active_tracker();
        assert!(tracker.placement().is_none(), "no TSF UI element has begun");
        let fallback = tracker.imm32_set_composition_window().expect("legacy IMM32 fallback");
        assert_eq!(fallback.overlay_hwnd, 0x1234);
        assert_eq!(fallback.screen_rect, ImeRect::new(300, 200, 420, 264));
        assert_eq!(fallback.client_rect, ImeRect::new(300, 200, 420, 264));
        assert_eq!(fallback.client_point, ImePoint { x: 300, y: 200 });

        // Same clamped geometry as the TSF placement; still no focus change.
        assert!(tracker.begin_ui_element(8));
        assert_eq!(tracker.update_ui_element(8).unwrap().client_rect, fallback.client_rect);
        assert_eq!(tracker.imm32_set_composition_window(), Some(fallback));

        tracker.set_active_composition(ImeRect::new(3000, 2000, 3100, 2100));
        let edge = tracker.imm32_set_composition_window().unwrap();
        assert_eq!(edge.client_rect, ImeRect::new(1920, 1080, 1920, 1080));
        assert!(edge.client_rect.is_empty());
        assert!(edge.client_point.x <= VIRTUAL.right && edge.client_point.y <= VIRTUAL.bottom);

        tracker.deactivate();
        assert_eq!(tracker.imm32_set_composition_window(), None, "inactive ink never positions");
        assert_eq!(ZERO_FOCUS_CONTRACT.activates_overlay_window, false);
    }

    #[test]
    fn candidate_window_snapshot_is_a_serializable_read_only_copy() {
        let mut tracker = active_tracker();
        assert!(tracker.begin_ui_element_boundary(3).tracked);
        assert!(tracker.set_page_size(3));
        assert!(tracker.set_candidates(strings(&["你", "好", "你", "们", "尼"]), 3));

        let snapshot = tracker.snapshot();
        assert_eq!(snapshot.ui_element_id, Some(3));
        assert_eq!(snapshot.candidates, strings(&["你", "好", "你", "们", "尼"]));
        assert_eq!(snapshot.selected_index, 3);
        assert_eq!((snapshot.page_index, snapshot.page_size, snapshot.page_count), (1, 3, 2));
        assert_eq!(snapshot.page_starts, vec![0, 3]);
        assert_eq!(snapshot.client_rect, Some(ImeRect::new(300, 200, 420, 264)));
        assert_eq!(snapshot.client_point, Some(ImePoint { x: 300, y: 200 }));
        assert_eq!(snapshot.entries.len(), 5);
        assert!(snapshot.entries[3].selected);
        assert!(snapshot.entries[3].on_current_page);
        assert!(!snapshot.entries[0].selected);
        assert!(!snapshot.entries[0].on_current_page);
        assert_eq!(
            snapshot.current_page_entries().map(|entry| entry.text.as_str()).collect::<Vec<_>>(),
            vec!["们", "尼"],
        );

        // Round-trips through serde_json for the L1 WebView2 wire format.
        let json = serde_json::to_string(&snapshot).unwrap();
        assert!(json.contains("\"selected_index\":3"));
        assert!(json.contains("\"page_size\":3"));
        let decoded: CandidateWindowSnapshot = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded, snapshot);

        // Owned copy: mutating the snapshot cannot change the tracker.
        let mut copy = snapshot.clone();
        copy.candidates.clear();
        copy.entries.clear();
        assert_eq!(tracker.candidates().len(), 5);

        // No UI element: no placement, but the candidate page is still described.
        let mut idle = CandidateWindowTracker::new(0x50, VIRTUAL, (0, 0));
        assert_eq!(idle.snapshot().client_rect, None);
        assert_eq!(idle.snapshot().page_size, DEFAULT_CANDIDATE_PAGE_SIZE);
        idle.set_active_composition(ImeRect::new(300, 200, 420, 264));
        assert!(idle.set_candidates(strings(&["甲", "乙"]), 0));
        let no_element = idle.snapshot();
        assert_eq!(no_element.ui_element_id, None);
        assert_eq!(no_element.client_rect, None, "placement requires a begun UI element");
        assert_eq!(no_element.entries.len(), 2);
        assert!(no_element.entries[0].selected);
        assert!(no_element.entries[0].on_current_page);
    }
}

#[cfg(all(test, windows))]
mod tsf_com_tests {
    use super::tsf_com::*;
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    use windows::core::implement;
    use windows::core::Interface;
    use windows::core::{BOOL, BSTR};
    use windows::Win32::Foundation::{SysFreeString, E_NOTIMPL, E_POINTER};
    use windows::Win32::UI::TextServices::{
        ITfCandidateListUIElement, ITfCandidateListUIElement_Impl, ITfDocumentMgr, ITfUIElement_Impl,
        ITfUIElementMgr, ITfUIElementSink,
    };

    const VIRTUAL: ImeRect = ImeRect::new(0, 0, 1920, 1080);

    fn active_tracker() -> CandidateWindowTracker {
        let mut tracker = CandidateWindowTracker::new(0x1234, VIRTUAL, (0, 0));
        tracker.set_active_composition(ImeRect::new(300, 200, 420, 264));
        tracker
    }

    fn strings(parts: &[&str]) -> Vec<String> {
        parts.iter().map(|part| part.to_string()).collect()
    }

    static BSTR_RELEASES: AtomicUsize = AtomicUsize::new(0);

    unsafe fn counting_sys_free_string(bstr: &BSTR) {
        BSTR_RELEASES.fetch_add(1, Ordering::SeqCst);
        unsafe { SysFreeString(bstr) };
    }

    #[test]
    fn bstr_release_guard_frees_exactly_once_on_drop_lease_and_unwind() {
        BSTR_RELEASES.store(0, Ordering::SeqCst);

        let guard = BstrReleaseGuard::with_release(BSTR::from("候选"), counting_sys_free_string);
        assert_eq!(guard.text(), "候选");
        drop(guard);
        assert_eq!(BSTR_RELEASES.load(Ordering::SeqCst), 1);

        let lease = BstrReleaseGuard::with_release(BSTR::from("词"), counting_sys_free_string).into_lease();
        assert_eq!(lease.text(), "词");
        // free_string consumes the lease: its release hook runs the guard's Drop.
        assert_eq!(free_string(lease), "词");
        assert_eq!(BSTR_RELEASES.load(Ordering::SeqCst), 2);

        let before = BSTR_RELEASES.load(Ordering::SeqCst);
        let unwound = std::panic::catch_unwind(|| {
            let _guard = BstrReleaseGuard::with_release(BSTR::from("panic"), counting_sys_free_string);
            panic!("unwind must still run the BSTR release guard");
        });
        assert!(unwound.is_err());
        assert_eq!(BSTR_RELEASES.load(Ordering::SeqCst), before + 1);

        // Production path: the default releaser is SysFreeString and is safe to run.
        let lease = bstr_into_lease(BSTR::from("默认"));
        assert_eq!(lease.text(), "默认");
        assert_eq!(free_string(lease), "默认");
    }

    /// A mock TSF candidate-list element so the COM boundary adapter can be
    /// exercised against real vtable calls instead of a Rust trait object.
    #[implement(ITfCandidateListUIElement)]
    struct MockCandidateList {
        candidates: Vec<String>,
        selection: u32,
        page_indexes: Vec<u32>,
        current_page: u32,
    }

    impl ITfUIElement_Impl for MockCandidateList_Impl {
        fn GetDescription(&self) -> windows::core::Result<BSTR> {
            Ok(BSTR::from("mock candidate list"))
        }
        fn GetGUID(&self) -> windows::core::Result<windows::core::GUID> {
            Ok(windows::core::GUID::from_u128(0))
        }
        fn Show(&self, _bshow: BOOL) -> windows::core::Result<()> {
            Ok(())
        }
        fn IsShown(&self) -> windows::core::Result<BOOL> {
            Ok(BOOL(1))
        }
    }

    impl ITfCandidateListUIElement_Impl for MockCandidateList_Impl {
        fn GetUpdatedFlags(&self) -> windows::core::Result<u32> {
            Ok(0)
        }
        fn GetDocumentMgr(&self) -> windows::core::Result<ITfDocumentMgr> {
            Err(windows::core::Error::from(E_NOTIMPL))
        }
        fn GetCount(&self) -> windows::core::Result<u32> {
            Ok(self.candidates.len() as u32)
        }
        fn GetSelection(&self) -> windows::core::Result<u32> {
            Ok(self.selection)
        }
        fn GetString(&self, uindex: u32) -> windows::core::Result<BSTR> {
            self.candidates
                .get(uindex as usize)
                .map(|text| BSTR::from(text.as_str()))
                .ok_or_else(|| windows::core::Error::from(E_POINTER))
        }
        fn GetPageIndex(
            &self,
            pindex: *mut u32,
            capacity: u32,
            pupagecnt: *mut u32,
        ) -> windows::core::Result<()> {
            if pupagecnt.is_null() {
                return Err(windows::core::Error::from(E_POINTER));
            }
            unsafe { pupagecnt.write(self.page_indexes.len() as u32) };
            if pindex.is_null() || capacity == 0 {
                return Ok(());
            }
            for (slot, page) in self.page_indexes.iter().take(capacity as usize).enumerate() {
                unsafe { pindex.add(slot).write(*page) };
            }
            Ok(())
        }
        fn SetPageIndex(&self, _pindex: *const u32, _upagecnt: u32) -> windows::core::Result<()> {
            Err(windows::core::Error::from(E_NOTIMPL))
        }
        fn GetCurrentPage(&self) -> windows::core::Result<u32> {
            Ok(self.current_page)
        }
    }

    fn mock_list() -> ITfCandidateListUIElement {
        MockCandidateList {
            candidates: ["你", "好", "你", "们", "尼"]
                .iter()
                .map(|text| text.to_string())
                .collect(),
            selection: 3,
            page_indexes: vec![0, 3],
            current_page: 1,
        }
        .into()
    }

    #[test]
    fn candidate_list_com_adapter_wires_count_string_selection_and_pages() {
        let list = mock_list();
        let adapter = CandidateListElementAdapter::new(&list);
        assert_eq!(adapter.get_count(), 5);
        assert_eq!(adapter.get_selection(), 3);
        assert_eq!(adapter.get_current_page(), 1);
        assert_eq!(adapter.get_page_index(), vec![0, 3]);
        assert_eq!(adapter.get_string(4).expect("candidate 4").text(), "尼");
        assert!(adapter.get_string(5).is_none(), "out-of-range GetString is None");

        let mut tracker = active_tracker();
        assert!(tracker.begin_ui_element_boundary(12).tracked);
        assert!(tracker.sync_candidate_list(&adapter));
        assert_eq!(tracker.candidates(), strings(&["你", "好", "你", "们", "尼"]).as_slice());
        assert_eq!(tracker.selected_index(), 3);
        assert_eq!(tracker.page_range(), CandidatePageRange { page_size: 3, page_index: 1 });
        assert_eq!(tracker.current_page(), strings(&["们", "尼"]).as_slice());
    }

    #[test]
    fn candidate_list_com_adapter_handles_an_empty_list() {
        let list: ITfCandidateListUIElement = MockCandidateList {
            candidates: Vec::new(),
            selection: 0,
            page_indexes: Vec::new(),
            current_page: 0,
        }
        .into();
        let adapter = CandidateListElementAdapter::new(&list);
        assert_eq!(adapter.get_count(), 0);
        assert_eq!(adapter.get_page_index(), Vec::<usize>::new());
        assert!(adapter.get_string(0).is_none());
    }

    #[test]
    fn ui_element_sink_com_vtable_sets_pb_show_false_and_drives_tracker() {
        let tracker = Arc::new(Mutex::new(active_tracker()));
        let sink: ITfUIElementSink = CandidateUiElementSink::new(Arc::clone(&tracker)).into();

        let mut show = BOOL(1);
        unsafe { sink.BeginUIElement(7, &mut show) }.unwrap();
        assert_eq!(show.0, 0, "*pbShow must be FALSE (BOOL(0))");
        assert_eq!(tracker.lock().unwrap().active_ui_element(), Some(7));
        unsafe { sink.UpdateUIElement(7) }.unwrap();
        assert!(tracker.lock().unwrap().placement().is_some());
        unsafe { sink.EndUIElement(7) }.unwrap();
        assert_eq!(tracker.lock().unwrap().active_ui_element(), None);
        assert!(tracker.lock().unwrap().candidates().is_empty());

        // Inactive ink: Begin still suppresses the OS window, but nothing is tracked.
        let idle = Arc::new(Mutex::new(CandidateWindowTracker::new(2, VIRTUAL, (0, 0))));
        let idle_sink: ITfUIElementSink = CandidateUiElementSink::new(Arc::clone(&idle)).into();
        let mut show = BOOL(1);
        unsafe { idle_sink.BeginUIElement(8, &mut show) }.unwrap();
        assert_eq!(show.0, 0);
        assert_eq!(idle.lock().unwrap().active_ui_element(), None);

        // A null pbShow pointer must not crash the sink.
        unsafe { idle_sink.BeginUIElement(9, std::ptr::null_mut()) }.unwrap();
    }

    #[test]
    fn ui_element_sink_reads_a_candidate_list_and_snapshots_it() {
        let tracker = Arc::new(Mutex::new(active_tracker()));
        let sink = CandidateUiElementSink::new(Arc::clone(&tracker));
        assert!(tracker.lock().unwrap().begin_ui_element_boundary(5).tracked);
        let list = mock_list();
        assert!(sink.sync_candidate_list(&list));
        let snapshot = sink.snapshot();
        assert_eq!(snapshot.ui_element_id, Some(5));
        assert_eq!(snapshot.candidates, strings(&["你", "好", "你", "们", "尼"]));
        assert_eq!(snapshot.selected_index, 3);
        assert_eq!(snapshot.page_index, 1);
        assert_eq!(snapshot.page_count, 2);
        assert_eq!(
            snapshot.current_page_entries().map(|entry| entry.text.as_str()).collect::<Vec<_>>(),
            vec!["们", "尼"],
        );

        // The COM object conversion keeps the shared tracker alive too.
        let sink: ITfUIElementSink = sink.into();
        assert_eq!(tracker.lock().unwrap().active_ui_element(), Some(5));
        drop(sink);
        assert_eq!(tracker.lock().unwrap().active_ui_element(), Some(5));
    }

    #[test]
    fn ui_element_sink_advises_on_a_real_tsf_thread_manager_when_available() {
        use windows::Win32::System::Com::{
            CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
            COINIT_APARTMENTTHREADED,
        };
        use windows::Win32::UI::TextServices::{ITfThreadMgr, CLSID_TF_ThreadMgr};

        unsafe {
            let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
            if !initialized {
                eprintln!("TSF smoke skipped: CoInitializeEx failed");
                return;
            }
            let thread_mgr: ITfThreadMgr = match CoCreateInstance(
                &CLSID_TF_ThreadMgr,
                None,
                CLSCTX_INPROC_SERVER,
            ) {
                Ok(thread_mgr) => thread_mgr,
                Err(error) => {
                    eprintln!("TSF smoke skipped: CoCreateInstance failed: {error:?}");
                    CoUninitialize();
                    return;
                }
            };
            let _ = thread_mgr.Activate();
            let tracker = Arc::new(Mutex::new(active_tracker()));
            let rust_sink = CandidateUiElementSink::new(Arc::clone(&tracker));
            if let Ok(manager) = thread_mgr.cast::<ITfUIElementMgr>() {
                // No element has begun, so the manager path returns false without
                // calling GetUIElement.
                assert!(!rust_sink.sync_active_candidate_list(&manager));
            }
            let sink: ITfUIElementSink = rust_sink.into();
            match advise_ui_element_sink(&thread_mgr, &sink) {
                Ok(cookie) => {
                    unadvise_ui_element_sink(&thread_mgr, cookie).expect("UnadviseSink");
                    eprintln!("TSF smoke: AdviseSink/UnadviseSink round-trip ok (cookie {cookie})");
                }
                Err(error) => eprintln!("TSF smoke: AdviseSink unavailable: {error:?}"),
            }
            let _ = thread_mgr.Deactivate();
            drop(sink);
            drop(thread_mgr);
            CoUninitialize();
        }
    }
}
