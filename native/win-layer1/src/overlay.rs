use crate::anchor_occlusion::{AnchorKey, AnchorLifecycle, ScreenOffset};
use crate::protocol::{
    ImagePayload, LeaderPoint, OverlayPatch, OverlayPatchKind, OverlayStyle, PaintAnchor,
    PaintOperation, Rect,
};
use std::rc::Rc;
use windows::Win32::Foundation::RECT;
use windows::Win32::Graphics::Direct2D::Common::D2D_RECT_F;

pub const CLICK_THROUGH_EX_STYLE: u32 = 0x0000_0008 // WS_EX_TOPMOST
    | 0x0008_0000 // WS_EX_LAYERED
    | 0x0000_0020 // WS_EX_TRANSPARENT
    | 0x0000_0080 // WS_EX_TOOLWINDOW: no taskbar/Alt+Tab shell chrome
    | 0x0020_0000 // WS_EX_NOREDIRECTIONBITMAP: no 16-66MB full-screen GDI redirection
    // bitmap — both presentation paths supply their own pixels (DComp swapchain or
    // UpdateLayeredWindow), so the redirection surface is pure waste (issue #68).
    | 0x0800_0000; // WS_EX_NOACTIVATE
/// Borderless popup-only window style: intentionally excludes WS_BORDER,
/// WS_DLGFRAME, WS_CAPTION and WS_THICKFRAME so annotations have no shell chrome.
pub const OVERLAY_WINDOW_STYLE: u32 = 0x8000_0000; // WS_POPUP

// ---- Round71: click-through hit-testing and cursor contract ----
// A DirectComposition overlay keeps WS_EX_TRANSPARENT after WS_EX_LAYERED is
// stripped, but without an explicit WM_NCHITTEST result the default window
// procedure can treat the full-screen window as a hit target. That both blocks
// clicks to the app beneath and lets the system fall back to a busy/spinning
// cursor because the class cursor was never set. These pure contracts are used
// by overlay_wndproc and tested offline without Win32 calls.
pub const OVERLAY_WM_NCHITTEST: u32 = 0x0084;
pub const OVERLAY_WM_SETCURSOR: u32 = 0x0020;
pub const OVERLAY_HTTRANSPARENT: isize = -1; // HTTRANSPARENT
pub const OVERLAY_SETCURSOR_HANDLED: isize = 1; // TRUE: WM_SETCURSOR handled
pub const OVERLAY_ARROW_CURSOR_ID: usize = 32512; // IDC_ARROW
/// WS_EX_LAYERED bit removed by the DirectComposition presentation path.
pub const OVERLAY_WS_EX_LAYERED: u32 = 0x0008_0000;

/// True when the overlay's extended style still carries WS_EX_TRANSPARENT.
pub fn overlay_ex_style_is_click_through(ex_style: u32) -> bool {
    (ex_style & (CLICK_THROUGH_EX_STYLE & 0x0000_0020)) != 0
}

/// Round98: compute the extended style of the stripped DirectComposition overlay.
/// Removing WS_EX_LAYERED must also re-assert the click-through/cursor-inert
/// style bits (`WS_EX_TRANSPARENT`, `WS_EX_TOOLWINDOW`, `WS_EX_NOACTIVATE`,
/// `WS_EX_NOREDIRECTIONBITMAP`, `WS_EX_TOPMOST`). A transient style loss that
/// silently dropped `WS_EX_TRANSPARENT` would otherwise turn the full-screen
/// overlay into a normal hit target and let DefWindowProc show a busy cursor.
/// The operation is idempotent and preserves any unrelated bits already set.
pub fn overlay_ex_style_after_layered_strip(ex_style: u32) -> u32 {
    (ex_style & !OVERLAY_WS_EX_LAYERED)
        | (CLICK_THROUGH_EX_STYLE & !OVERLAY_WS_EX_LAYERED)
}

/// Round99: WM_NCHITTEST is the only cursor-relevant message an HTTRANSPARENT
/// overlay actually receives (Windows routes WM_SETCURSOR to the underlying
/// window once hit-testing returns HTTRANSPARENT). If a previous window/state
/// left the shared wait or app-starting cursor installed, reset it here to the
/// neutral arrow. Non-busy handles are left alone so a pointer/hand or I-beam
/// cursor from the underlying app is not clobbered.
pub fn overlay_cursor_handle_needs_arrow_reset(current: usize, wait: usize, appstarting: usize) -> bool {
    current != 0 && (current == wait || current == appstarting)
}

/// Pure dispatch for the two overlay_wndproc messages that must never reach
/// DefWindowProc with default busy-cursor/hit-test behavior. `None` means the
/// caller should fall back to DefWindowProc (for example a failed arrow-cursor
/// load).
///
/// Round98: `_click_through` is retained for source compatibility with the
/// Round71 contract but no longer gates WM_NCHITTEST. After DirectComposition
/// strips WS_EX_LAYERED the live style bit is a transient implementation detail:
/// the full-screen overlay has no interactive client mode of its own, so EVERY
/// WM_NCHITTEST must answer HTTRANSPARENT. Letting DefWindowProc answer when the
/// bit was momentarily absent is exactly what causes the spinning/busy cursor.
pub fn overlay_wndproc_pure_result(
    msg: u32,
    _click_through: bool,
    cursor_applied: bool,
) -> Option<isize> {
    match msg {
        OVERLAY_WM_NCHITTEST => Some(OVERLAY_HTTRANSPARENT),
        OVERLAY_WM_SETCURSOR if cursor_applied => Some(OVERLAY_SETCURSOR_HANDLED),
        _ => None,
    }
}

/// Effective patch opacity (issue #127): top-level `opacity` wins over the legacy
/// `style.opacity`; non-finite values fall back to fully opaque and both are clamped.
fn effective_patch_opacity(patch: &OverlayPatch) -> f32 {
    match patch
        .opacity
        .or_else(|| patch.style.as_ref().and_then(|style| style.opacity))
    {
        Some(value) if value.is_finite() => value.clamp(0.0, 1.0),
        _ => 1.0,
    }
}

/// Per-patch typography overrides handed to both the L0 D2D and DComp text
/// backends. `None` fields fall back to the shared defaults: 13.0px DIPs,
/// weight 400, upright, Segoe UI.
fn patch_text_style(patch: &OverlayPatch) -> crate::text_format_cache::TextStyleOverride<'_> {
    let style = patch.style.as_ref();
    crate::text_format_cache::TextStyleOverride {
        size_dips: patch.font_size,
        weight: patch.font_weight,
        italic: patch.font_italic,
        family: patch.font_family.as_deref(),
        line_height: style.and_then(|value| value.line_height),
        letter_spacing: style.and_then(|value| value.letter_spacing),
        text_align: style.and_then(|value| value.text_align.as_deref()),
    }
}

/// Optional card geometry/typography values are finite-gated by serde and clamped again
/// here so oversized inputs can only shrink layouts safely, never wrap geometry.
fn patch_corner_radius(patch: &OverlayPatch, width: i32, height: i32) -> f32 {
    let max_radius = width.min(height).max(0) as f32 / 2.0;
    match patch.style.as_ref().and_then(|style| style.border_radius) {
        Some(radius) if radius.is_finite() => radius.clamp(0.0, max_radius),
        _ => (height as f32).clamp(8.0, 24.0),
    }
}

fn patch_padding(patch: &OverlayPatch) -> i32 {
    match patch.style.as_ref().and_then(|style| style.padding) {
        Some(padding) if padding.is_finite() => padding.clamp(0.0, 4096.0).round() as i32,
        _ => 0,
    }
}

fn patch_border_width(patch: &OverlayPatch, width: i32, height: i32) -> i32 {
    match patch.style.as_ref().and_then(|style| style.border_width) {
        Some(border) if border.is_finite() => {
            border.clamp(0.0, width.min(height).max(0) as f32 / 2.0).round() as i32
        }
        _ => 0,
    }
}

fn patch_text_rect(rect: RECT, padding: i32) -> Option<RECT> {
    if padding <= 0 { return Some(rect); }
    let left = rect.left.checked_add(padding)?;
    let top = rect.top.checked_add(padding)?;
    let right = rect.right.checked_sub(padding)?;
    let bottom = rect.bottom.checked_sub(padding)?;
    (left < right && top < bottom).then_some(RECT { left, top, right, bottom })
}

fn patch_text_rect_f32(rect: D2D_RECT_F, padding: i32) -> Option<D2D_RECT_F> {
    if padding <= 0 { return Some(rect); }
    let left = rect.left + padding as f32;
    let top = rect.top + padding as f32;
    let right = rect.right - padding as f32;
    let bottom = rect.bottom - padding as f32;
    (left < right && top < bottom).then_some(D2D_RECT_F { left, top, right, bottom })
}

/// Extract the canonical known BCP-47 locale for L0 DirectWrite selection.
/// Priority: `semantics.parameters.targetLocale` > `remapLocale` > `locale`
/// > `lang`, then style-level `locale`/`lang`. Missing or invalid tags fail
/// open to None (which maps to the stable default en-US cache bucket).
pub(crate) fn patch_locale(patch: &OverlayPatch) -> Option<&'static str> {
    if let Some(parameters) = patch.semantics.as_ref().map(|semantics| &semantics.parameters) {
        for candidate in [
            parameters.target_locale.as_deref(),
            parameters.remap_locale.as_deref(),
            parameters.locale.as_deref(),
            parameters.lang.as_deref(),
        ] {
            if let Some(raw) = candidate {
                let trimmed = raw.trim();
                if !trimmed.is_empty() {
                    return crate::text_format_cache::canonical_text_locale(Some(trimmed));
                }
            }
        }
    }
    if let Some(style) = patch.style.as_ref() {
        for candidate in [style.locale.as_deref(), style.lang.as_deref()] {
            if let Some(raw) = candidate {
                let trimmed = raw.trim();
                if !trimmed.is_empty() {
                    return crate::text_format_cache::canonical_text_locale(Some(trimmed));
                }
            }
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
pub fn patch_from_upsert(
    id: String,
    rect: Rect,
    kind: OverlayPatchKind,
    content: String,
    z_index: Option<i32>,
    ttl_ms: Option<u64>,
    created_at: Option<u64>,
    anchor: Option<PaintAnchor>,
    style: Option<OverlayStyle>,
    leader_to: Option<LeaderPoint>,
    quiz: Option<crate::protocol::QuizPayload>,
    diagram: Option<crate::protocol::DiagramPayload>,
) -> OverlayPatch {
    OverlayPatch {
        id,
        rect,
        kind,
        content,
        z_index: z_index.unwrap_or(0),
        ttl_ms,
        created_at: created_at.unwrap_or_else(now_ms),
        anchor,
        style,
        opacity: None,
        font_size: None,
        font_weight: None,
        font_italic: None,
        font_family: None,
        semantics: None,
        leader_to,
        image_pixels: None,
        quiz,
        diagram,
        quiz_deck: None,
        chart: None,
        table: None,
        figure: None,
        quiz_selected: Vec::new(),
        ephemeral: false,
    }
}

// ---- Interactive quiz registry (issue #70 zero-focus-loss click routing) ----
// The overlay is click-through, so quiz clicks physically land on the app beneath —
// that is the point: the overlay never takes focus. The passive LL mouse hook observes
// every physical click anyway; hit-testing against these regions turns clicks into
// answers with zero interference to the underlying session.

#[cfg(windows)]
#[derive(Debug, Clone)]
pub struct QuizHitRegion {
    pub patch_id: String,
    pub option_id: String,
    pub rect: windows::Win32::Foundation::RECT,
}

#[cfg(windows)]
#[derive(Default)]
struct QuizRegistry {
    regions: Vec<QuizHitRegion>,
    selections: std::collections::HashMap<String, Vec<String>>,
    multi_select: std::collections::HashMap<String, bool>,
    events: Vec<crate::protocol::UiEvent>,
}

#[cfg(windows)]
static QUIZ_REGISTRY: std::sync::OnceLock<std::sync::Mutex<QuizRegistry>> = std::sync::OnceLock::new();

#[cfg(windows)]
fn quiz_registry() -> &'static std::sync::Mutex<QuizRegistry> {
    QUIZ_REGISTRY.get_or_init(|| std::sync::Mutex::new(QuizRegistry::default()))
}

/// Quiz card layout shared by rendering and hit-testing — they must never diverge.
/// Row i occupies a fixed-height strip under the question line.
pub const QUIZ_PAD: f32 = 10.0;
pub const QUIZ_QUESTION_H: f32 = 26.0;
pub const QUIZ_ROW_H: f32 = 28.0;
pub const QUIZ_ROW_GAP: f32 = 4.0;

pub fn quiz_option_row_rect(card: &crate::protocol::Rect, index: usize) -> crate::protocol::Rect {
    let empty = crate::protocol::Rect {
        x: card.x,
        y: card.y,
        width: 0,
        height: 0,
    };
    if card.width <= 0 || card.height <= 0 {
        return empty;
    }
    let Ok(index) = i64::try_from(index) else {
        return empty;
    };
    // i64/checked: a bad card rect or huge option index must not overflow the
    // layout math or create a hit region outside i32 coordinates.
    let Some(offset) = index
        .checked_mul(i64::from((QUIZ_ROW_H + QUIZ_ROW_GAP) as i32))
        .and_then(|v| v.checked_add(i64::from((QUIZ_PAD + QUIZ_QUESTION_H) as i32)))
    else {
        return empty;
    };
    let Some(x) = i64::from(card.x).checked_add(i64::from(QUIZ_PAD as i32)) else {
        return empty;
    };
    let Some(y) = i64::from(card.y).checked_add(offset) else {
        return empty;
    };
    let width = i64::from(card.width) - i64::from((QUIZ_PAD * 2.0) as i32);
    let height = i64::from(QUIZ_ROW_H as i32);
    if width <= 0
        || height <= 0
        || width > i64::from(i32::MAX)
        || x.checked_add(width).is_none_or(|right| right > i64::from(i32::MAX))
        || y.checked_add(height).is_none_or(|bottom| bottom > i64::from(i32::MAX))
    {
        return empty;
    }
    let (Ok(x), Ok(y)) = (i32::try_from(x), i32::try_from(y)) else {
        return empty;
    };
    crate::protocol::Rect { x, y, width: width as i32, height: height as i32 }
}

/// Refresh the hit regions from the currently rendered quiz patches. Called by the
/// overlay thread with screen-space patch rects whenever the frame is composited.
#[cfg(windows)]
pub fn sync_quiz_regions(quiz_patches: &[(String, crate::protocol::Rect, Vec<(String, usize)>, bool)]) {
    // quiz_patches: (patch_id, screen_rect, [(option_id, index)], multi_select)
    if let Ok(mut reg) = quiz_registry().lock() {
        reg.regions.clear();
        for (patch_id, rect, options, _multi) in quiz_patches {
            for (option_id, index) in options {
                let row = quiz_option_row_rect(rect, *index);
                if row.width <= 0 || row.height <= 0 {
                    continue;
                }
                let (Some(right), Some(bottom)) =
                    (row.x.checked_add(row.width), row.y.checked_add(row.height))
                else {
                    continue;
                };
                reg.regions.push(QuizHitRegion {
                    patch_id: patch_id.clone(),
                    option_id: option_id.clone(),
                    rect: windows::Win32::Foundation::RECT {
                        left: row.x,
                        top: row.y,
                        right,
                        bottom,
                    },
                });
            }
        }
        // Drop selections for vanished cards; refresh multi-select semantics.
        let live: std::collections::HashSet<&String> = quiz_patches.iter().map(|(id, _, _, _)| id).collect();
        reg.selections.retain(|id, _| live.contains(id));
        reg.multi_select.retain(|id, _| live.contains(id));
        for (patch_id, _, _, multi) in quiz_patches {
            reg.multi_select.insert(patch_id.clone(), *multi);
        }
    }
}

/// Non-blocking hit-test for the LL hook path: a contended registry must never stall the
/// global hook (Windows silently unloads hooks that exceed LowLevelHooksTimeout).
#[cfg(windows)]
pub fn quiz_hit_test_nonblocking(x: i32, y: i32) -> bool {
    let Some(reg) = quiz_registry().try_lock().ok() else {
        return false;
    };
    reg.regions.iter().any(|region| {
        x >= region.rect.left && x < region.rect.right && y >= region.rect.top && y < region.rect.bottom
    })
}

/// Wake the overlay thread so a fresh click selection paints within a frame or two
/// instead of waiting for the next external geometry event.
#[cfg(windows)]
pub fn request_repaint() {
    platform_request_repaint();
}

#[cfg(not(windows))]
pub fn request_repaint() {}

/// Push a UI event into the shared observe queue — used by both the native quiz
/// hit-test path and the L1 WebView2 host page's reverse channel (issue #79).
#[cfg(windows)]
pub fn emit_ui_event(card_id: String, action: String, selected_ids: Option<Vec<String>>) {
    emit_ui_event_data(card_id, action, selected_ids, None);
}

#[cfg(windows)]
pub fn emit_ui_event_data(card_id: String, action: String, selected_ids: Option<Vec<String>>, data: Option<serde_json::Value>) {
    if let Ok(mut reg) = quiz_registry().lock() {
        reg.events.push(crate::protocol::UiEvent {
            card_id,
            action,
            selected_ids,
            latency_ms: None,
            data,
            ts_ms: now_ms(),
        });
        if reg.events.len() > 64 {
            let overflow = reg.events.len() - 64;
            reg.events.drain(0..overflow);
        }
    }
    // Event-driven observe (issue #98): wake long-poll waiters immediately.
    crate::ipc::notify_observe_event();
}

#[cfg(not(windows))]
pub fn emit_ui_event(_card_id: String, _action: String, _selected_ids: Option<Vec<String>>) {}

/// Physical click hit-test from the LL mouse hook. Toggles the selection and emits a
/// UiEvent. Pair-consumption of the click itself happens in the hook (issue #72).
#[cfg(windows)]
pub fn quiz_handle_click(x: i32, y: i32) {
    quiz_try_handle_click(x, y);
}

#[cfg(not(windows))]
pub fn quiz_handle_click(_x: i32, _y: i32) {}

/// Fully non-blocking click handling for the WH_MOUSE_LL hook path: hit-test, selection
/// toggle and event enqueue all happen under a single `try_lock` — a contended registry
/// simply drops the click rather than stalling the global hook until Windows silently
/// unloads it (issue #74). Returns true when the click hit a quiz option and was consumed.
#[cfg(not(windows))]
pub fn quiz_try_handle_click(_x: i32, _y: i32) -> bool {
    false
}

#[cfg(windows)]
pub fn quiz_try_handle_click(x: i32, y: i32) -> bool {
    let Ok(mut reg) = quiz_registry().try_lock() else {
        return false;
    };
    let mut hit: Option<(String, String)> = None;
    for region in reg.regions.iter() {
        if x >= region.rect.left && x < region.rect.right && y >= region.rect.top && y < region.rect.bottom {
            hit = Some((region.patch_id.clone(), region.option_id.clone()));
            break;
        }
    }
    let Some((patch_id, option_id)) = hit else {
        return false;
    };
    let multi = reg.multi_select.get(&patch_id).copied().unwrap_or(false);
    let selected = reg.selections.entry(patch_id.clone()).or_default();
    if selected.contains(&option_id) {
        // Clicking an active option always deselects it.
        selected.retain(|o| o != &option_id);
    } else if multi {
        selected.push(option_id.clone());
    } else {
        selected.clear();
        selected.push(option_id.clone());
    }
    let snapshot = selected.clone();
    reg.events.push(crate::protocol::UiEvent {
        card_id: patch_id,
        action: "quiz_submit".to_string(),
        selected_ids: Some(snapshot),
        latency_ms: None,
        data: None,
        ts_ms: now_ms(),
    });
    if reg.events.len() > 64 {
        let excess = reg.events.len() - 64;
        reg.events.drain(0..excess);
    }
    drop(reg);
    crate::ipc::notify_observe_event();
    true
}

#[cfg(windows)]
pub fn quiz_selection_for(patch_id: &str) -> Vec<String> {
    quiz_registry()
        .lock()
        .ok()
        .and_then(|reg| reg.selections.get(patch_id).cloned())
        .unwrap_or_default()
}

/// Drain pending UI events for the observe channel.
#[cfg(windows)]
pub fn drain_ui_events() -> Vec<crate::protocol::UiEvent> {
    quiz_registry()
        .lock()
        .map(|mut reg| std::mem::take(&mut reg.events))
        .unwrap_or_default()
}

#[cfg(not(windows))]
pub fn drain_ui_events() -> Vec<crate::protocol::UiEvent> {
    Vec::new()
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn apply_patch_operation(patches: &mut Vec<OverlayPatch>, op: PaintOperation) {
    apply_patch_operation_with_image(patches, op, None);
}

pub fn apply_patch_operation_with_image(
    patches: &mut Vec<OverlayPatch>,
    op: PaintOperation,
    image_payload: Option<ImagePayload>,
) {
    match op {
        PaintOperation::Upsert {
            id,
            rect,
            kind,
            content,
            z_index,
            ttl_ms,
            created_at,
            anchor,
            style,
            leader_to,
            quiz,
            diagram,
            quiz_deck,
            chart,
            table,
            figure,
            opacity,
            font_size,
            font_weight,
            font_italic,
            font_family,
            semantics,
            ..
        } => {
            patches.retain(|patch| patch.id != id);
            let mut patch = patch_from_upsert(
                id, rect, kind, content, z_index, ttl_ms, created_at, anchor, style, leader_to, quiz, diagram,
            );
            patch.opacity = opacity;
            patch.font_size = font_size;
            patch.font_weight = font_weight;
            patch.font_italic = font_italic;
            patch.font_family = font_family;
            patch.semantics = semantics;
            patch.quiz_deck = quiz_deck;
            patch.chart = chart;
            patch.table = table;
            patch.figure = figure;
            patch.image_pixels = image_payload;
            patches.push(patch);
            patches.sort_by_key(|patch| patch.z_index);
        }
        PaintOperation::Begin {
            stream_id,
            rect,
            kind,
            content,
            z_index,
            ttl_ms,
            anchor,
            style,
            leader_to,
            quiz,
            diagram,
            quiz_deck,
            chart,
            table,
            figure,
            opacity,
            font_size,
            font_weight,
            font_italic,
            font_family,
            semantics,
            ..
        } => {
            patches.retain(|patch| patch.id != stream_id);
            let mut patch = patch_from_upsert(
                stream_id, rect, kind, content, z_index, ttl_ms, None, anchor, style, leader_to, quiz, diagram,
            );
            patch.opacity = opacity;
            patch.font_size = font_size;
            patch.font_weight = font_weight;
            patch.font_italic = font_italic;
            patch.font_family = font_family;
            patch.semantics = semantics;
            patch.quiz_deck = quiz_deck;
            patch.chart = chart;
            patch.table = table;
            patch.figure = figure;
            patch.image_pixels = image_payload;
            patch.ephemeral = true;
            patches.push(patch);
            patches.sort_by_key(|patch| patch.z_index);
        }
        PaintOperation::Delta {
            stream_id,
            rect,
            kind,
            content,
            content_delta,
            z_index,
            anchor,
            style,
            leader_to,
            quiz,
            diagram,
            quiz_deck,
            chart,
            table,
            figure,
            opacity,
            font_size,
            font_weight,
            font_italic,
            font_family,
            semantics,
            ..
        } => {
            if let Some(patch) = patches.iter_mut().find(|patch| patch.id == stream_id) {
                if let Some(rect) = rect {
                    patch.rect = rect;
                }
                if let Some(kind) = kind {
                    patch.kind = kind;
                }
                if let Some(content) = content {
                    patch.content = content;
                }
                if let Some(delta) = content_delta {
                    patch.content.push_str(&delta);
                }
                if let Some(z_index) = z_index {
                    patch.z_index = z_index;
                }
                if opacity.is_some() {
                    patch.opacity = opacity;
                }
                if font_size.is_some() {
                    patch.font_size = font_size;
                }
                if font_weight.is_some() {
                    patch.font_weight = font_weight;
                }
                if font_italic.is_some() {
                    patch.font_italic = font_italic;
                }
                if font_family.is_some() {
                    patch.font_family = font_family;
                }
                if semantics.is_some() {
                    patch.semantics = semantics;
                }
                if anchor.is_some() {
                    patch.anchor = anchor;
                }
                if style.is_some() {
                    patch.style = style;
                }
                if leader_to.is_some() {
                    patch.leader_to = leader_to;
                }
                if let Some(q) = quiz {
                    patch.quiz = Some(q);
                }
                if quiz_deck.is_some() {
                    patch.quiz_deck = quiz_deck;
                }
                if chart.is_some() {
                    patch.chart = chart;
                }
                if table.is_some() {
                    patch.table = table;
                }
                if figure.is_some() {
                    patch.figure = figure;
                }
                if let Some(d) = diagram {
                    // Streaming vector content: contentDelta appends onto the accumulated
                    // diagram document (mermaid/SVG arrive incrementally), a full content
                    // field replaces it.
                    let existing = patch.diagram.get_or_insert(crate::protocol::DiagramPayload {
                        format: d.format.clone(),
                        content: None,
                        content_delta: None,
                    });
                    if let Some(full) = d.content {
                        existing.content = Some(full);
                    }
                    if let Some(delta) = d.content_delta {
                        let mut buf = existing.content.take().unwrap_or_default();
                        buf.push_str(&delta);
                        existing.content = Some(buf);
                    }
                }
                if image_payload.is_some() {
                    patch.image_pixels = image_payload;
                }
            }
            patches.sort_by_key(|patch| patch.z_index);
        }
        PaintOperation::Ready {
            stream_id,
            rect,
            kind,
            content,
            content_delta,
            z_index,
            ttl_ms,
            anchor,
            style,
            leader_to,
            quiz,
            diagram,
            quiz_deck,
            chart,
            table,
            figure,
            opacity,
            font_size,
            font_weight,
            font_italic,
            font_family,
            semantics,
            ..
        } => {
            if let Some(patch) = patches.iter_mut().find(|patch| patch.id == stream_id) {
                if let Some(rect) = rect {
                    patch.rect = rect;
                }
                if let Some(kind) = kind {
                    patch.kind = kind;
                }
                if let Some(content) = content {
                    patch.content = content;
                }
                if let Some(delta) = content_delta {
                    patch.content.push_str(&delta);
                }
                if let Some(z_index) = z_index {
                    patch.z_index = z_index;
                }
                if opacity.is_some() {
                    patch.opacity = opacity;
                }
                if font_size.is_some() {
                    patch.font_size = font_size;
                }
                if font_weight.is_some() {
                    patch.font_weight = font_weight;
                }
                if font_italic.is_some() {
                    patch.font_italic = font_italic;
                }
                if font_family.is_some() {
                    patch.font_family = font_family;
                }
                if semantics.is_some() {
                    patch.semantics = semantics;
                }
                if let Some(ttl_ms) = ttl_ms {
                    patch.ttl_ms = Some(ttl_ms);
                    patch.created_at = now_ms();
                }
                if quiz_deck.is_some() {
                    patch.quiz_deck = quiz_deck;
                }
                if chart.is_some() {
                    patch.chart = chart;
                }
                if table.is_some() {
                    patch.table = table;
                }
                if figure.is_some() {
                    patch.figure = figure;
                }
                if anchor.is_some() {
                    patch.anchor = anchor;
                }
                if style.is_some() {
                    patch.style = style;
                }
                if leader_to.is_some() {
                    patch.leader_to = leader_to;
                }
                if let Some(q) = quiz {
                    patch.quiz = Some(q);
                }
                if let Some(d) = diagram {
                    let existing = patch.diagram.get_or_insert(crate::protocol::DiagramPayload {
                        format: d.format.clone(),
                        content: None,
                        content_delta: None,
                    });
                    if let Some(full) = d.content {
                        existing.content = Some(full);
                    }
                    if let Some(delta) = d.content_delta {
                        let mut buf = existing.content.take().unwrap_or_default();
                        buf.push_str(&delta);
                        existing.content = Some(buf);
                    }
                }
                if image_payload.is_some() {
                    patch.image_pixels = image_payload;
                }
                patch.ephemeral = false;
            }
            patches.sort_by_key(|patch| patch.z_index);
        }
        PaintOperation::Cancelled { stream_id } => {
            patches.retain(|patch| patch.id != stream_id);
        }
        PaintOperation::Remove { id } => patches.retain(|patch| patch.id != id),
        PaintOperation::ClearAll => patches.clear(),
    }
}

pub fn prune_expired(patches: &mut Vec<OverlayPatch>, now: u64) {
    // issue #83: an L1-owned patch expiring natively must also die in the host
    // page — otherwise its DOM lives on as a ghost the daemon can no longer see.
    let expired: Vec<String> = patches
        .iter()
        .filter(|patch| {
            patch
                .ttl_ms
                .is_some_and(|ttl| now.saturating_sub(patch.created_at) >= ttl)
                && crate::webview2_layer::l1_owns_id(&patch.id)
        })
        .map(|patch| patch.id.clone())
        .collect();
    for id in &expired {
        crate::webview2_layer::queue_json(
            serde_json::json!({"kind": "lifecycle", "op": "remove", "id": id}).to_string(),
        );
        crate::webview2_layer::l1_unregister(id);
    }
    patches.retain(|patch| {
        patch
            .ttl_ms
            .is_none_or(|ttl| now.saturating_sub(patch.created_at) < ttl)
    });
}

fn rect_right_i64(r: Rect) -> i64 {
    i64::from(r.x) + i64::from(r.width)
}

fn rect_bottom_i64(r: Rect) -> i64 {
    i64::from(r.y) + i64::from(r.height)
}

fn rect_from_i64(x: i64, y: i64, width: i64, height: i64) -> Option<Rect> {
    if width <= 0 || height <= 0 || width > i64::from(i32::MAX) || height > i64::from(i32::MAX) {
        return None;
    }
    Some(Rect {
        x: i32::try_from(x).ok()?,
        y: i32::try_from(y).ok()?,
        width: width as i32,
        height: height as i32,
    })
}

pub fn intersect_rect(a: Rect, b: Rect) -> Option<Rect> {
    if a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0 {
        return None;
    }
    // i64 edges: extreme negative origins plus positive extents must not
    // overflow i32 before the overlap check.
    let x = i64::from(a.x).max(i64::from(b.x));
    let y = i64::from(a.y).max(i64::from(b.y));
    let right = rect_right_i64(a).min(rect_right_i64(b));
    let bottom = rect_bottom_i64(a).min(rect_bottom_i64(b));
    if right > i64::from(i32::MAX) || bottom > i64::from(i32::MAX) {
        return None;
    }
    rect_from_i64(x, y, right - x, bottom - y)
}

/// Subtract one rectangle from another, returning up to four non-overlapping rectangles.
pub fn subtract_rect(base: Rect, cut: Rect) -> Vec<Rect> {
    let Some(intersection) = intersect_rect(base, cut) else {
        return vec![base];
    };
    let mut out = Vec::with_capacity(4);
    let base_right = rect_right_i64(base);
    let base_bottom = rect_bottom_i64(base);
    let cut_right = rect_right_i64(intersection);
    let cut_bottom = rect_bottom_i64(intersection);
    let mut push = |x: i64, y: i64, width: i64, height: i64| {
        if let Some(piece) = rect_from_i64(x, y, width, height) {
            out.push(piece);
        }
    };
    if i64::from(intersection.y) > i64::from(base.y) {
        push(
            i64::from(base.x),
            i64::from(base.y),
            i64::from(base.width),
            i64::from(intersection.y) - i64::from(base.y),
        );
    }
    if cut_bottom < base_bottom {
        push(i64::from(base.x), cut_bottom, i64::from(base.width), base_bottom - cut_bottom);
    }
    if i64::from(intersection.x) > i64::from(base.x) {
        push(
            i64::from(base.x),
            i64::from(intersection.y),
            i64::from(intersection.x) - i64::from(base.x),
            i64::from(intersection.height),
        );
    }
    if cut_right < base_right {
        push(cut_right, i64::from(intersection.y), base_right - cut_right, i64::from(intersection.height));
    }
    out
}

/// Convert an anchor/current scroll ratio pair into approximate content pixels moved.
/// UIA exposes the scroll position as a 0..100 percentage of the scrollable range and
/// the view size as a percentage of the full content extent.
pub fn scroll_delta_px(
    anchor_ratio: f32,
    current_ratio: f32,
    view_size_percent: f32,
    viewport_px: u32,
) -> f32 {
    if !anchor_ratio.is_finite()
        || !current_ratio.is_finite()
        || !view_size_percent.is_finite()
        || view_size_percent <= 0.0
        || view_size_percent >= 100.0
    {
        return 0.0;
    }
    let viewport = viewport_px as f32;
    let content_px = viewport * 100.0 / view_size_percent;
    let scrollable_px = (content_px - viewport).max(0.0);
    let delta = (current_ratio - anchor_ratio) * scrollable_px;
    // Tiny positive view percentages can overflow content_px to infinity; a
    // non-finite travel estimate must degrade to no scroll, never reach a cast.
    if delta.is_finite() { delta } else { 0.0 }
}

// ---- Free drag: component_moved (issue #99) ----

/// A completed drag delta posted from the L1 page. `component_moved` arrives on the
/// WebView2 callback thread while `OverlayWindowState.patches` is owned by the overlay
/// thread, so moves are queued here and drained inside `refresh_overlay_region` under
/// the patches lock (before prune_expired / layout_sync).
#[derive(Debug, Clone, PartialEq, Eq)]
struct PendingComponentMove {
    id: String,
    dx: i32,
    dy: i32,
}

const PENDING_COMPONENT_MOVES_CAPACITY: usize = 256;

static PENDING_COMPONENT_MOVES: std::sync::OnceLock<
    std::sync::Mutex<Vec<PendingComponentMove>>,
> = std::sync::OnceLock::new();

fn pending_component_moves() -> &'static std::sync::Mutex<Vec<PendingComponentMove>> {
    PENDING_COMPONENT_MOVES.get_or_init(|| std::sync::Mutex::new(Vec::new()))
}

/// Queue one page-originated `component_moved` drop delta for the overlay thread.
/// The caller (`webview2_layer` interaction handler) follows with
/// `request_repaint()`; the enriched `component_moved` UI event is emitted only after
/// the overlay thread has written the new anchor and rect.
pub fn queue_component_move(card_id: &str, dx: i32, dy: i32) {
    if card_id.is_empty() {
        return;
    }
    if let Ok(mut queue) = pending_component_moves().lock() {
        if queue.len() >= PENDING_COMPONENT_MOVES_CAPACITY {
            // Bounded like the other event queues: newest drops win, memory never
            // grows when the overlay thread is absent.
            queue.remove(0);
        }
        queue.push(PendingComponentMove {
            id: card_id.to_string(),
            dx,
            dy,
        });
    }
}

/// Drain all queued drag drops in arrival order (overlay thread only).
fn take_pending_component_moves() -> Vec<PendingComponentMove> {
    pending_component_moves()
        .lock()
        .map(|mut queue| std::mem::take(&mut *queue))
        .unwrap_or_default()
}

/// Round the float result only if it is finite and representable as i32; the
/// raw as-i32 cast silently saturated NaN/oversized values.
fn finite_round_i32(value: f32) -> Option<i32> {
    if !value.is_finite() {
        return None;
    }
    let rounded = value.round();
    let widened = f64::from(rounded);
    if widened < f64::from(i32::MIN) || widened > f64::from(i32::MAX) {
        return None;
    }
    Some(rounded as i32)
}

fn checked_anchor_client_rect(
    anchor: &PaintAnchor,
    client_width: i32,
    client_height: i32,
) -> Option<(f32, f32, f32, f32)> {
    let r = anchor.rect;
    if !r.x.is_finite() || !r.y.is_finite() || !r.width.is_finite() || !r.height.is_finite() {
        return None;
    }
    if r.width < 0.0 || r.height < 0.0 {
        return None;
    }
    let (x, y, width, height) = match anchor.coordinate_space {
        crate::protocol::AnchorCoordinateSpace::ClientPixels => (r.x, r.y, r.width, r.height),
        crate::protocol::AnchorCoordinateSpace::ClientNormalized => {
            let cw = client_width.max(0) as f32;
            let ch = client_height.max(0) as f32;
            (r.x * cw, r.y * ch, r.width * cw, r.height * ch)
        }
    };
    if !x.is_finite() || !y.is_finite() || !width.is_finite() || !height.is_finite()
        || width < 0.0 || height < 0.0
    {
        return None;
    }
    Some((x, y, width, height))
}

/// Convert a PaintAnchor into host-client pixel coordinates. Normalized anchors are
/// scaled by the live client size; a zero-sized host degrades to zero instead of
/// dividing by zero (issue #99). Malformed/non-finite anchors degrade to zero.
#[allow(dead_code)] // compatibility wrapper for pure-geometry tests
fn anchor_client_rect(
    anchor: &PaintAnchor,
    client_width: i32,
    client_height: i32,
) -> (f32, f32, f32, f32) {
    checked_anchor_client_rect(anchor, client_width, client_height)
        .unwrap_or((0.0, 0.0, 0.0, 0.0))
}

/// Pure anchor -> physical screen rect resolution (issue #99). client is the host
/// client area in physical screen pixels and scroll_dx/scroll_dy are the content
/// pixels scrolled since the anchor baseline (scroll_delta_px). Host-API-free so the
/// drag/scroll geometry can be unit-tested. Invalid/non-finite geometry returns an
/// empty rect at the client origin instead of panicking or saturating.
fn resolve_anchor_screen_rect(
    anchor: &PaintAnchor,
    client: Rect,
    scroll_dx: f32,
    scroll_dy: f32,
) -> Rect {
    let empty = Rect { x: client.x, y: client.y, width: 0, height: 0 };
    let Some((x, y, width, height)) =
        checked_anchor_client_rect(anchor, client.width, client.height)
    else {
        return empty;
    };
    if anchor.document_key.is_some() {
        let Some(dx) = finite_round_i32(x) else { return empty; };
        let Some(dy) = finite_round_i32(y) else { return empty; };
        let Some(dw) = finite_round_i32(width) else { return empty; };
        let Some(dh) = finite_round_i32(height) else { return empty; };
        let Some(sx) = finite_round_i32(scroll_dx) else { return empty; };
        let Some(sy) = finite_round_i32(scroll_dy) else { return empty; };
        return crate::anchor_occlusion::apply_anchor_offset(
            Rect { x: dx, y: dy, width: dw.max(0), height: dh.max(0) },
            ScreenOffset::new(client.x, client.y),
            ScreenOffset::new(sx, sy),
        );
    }
    if !scroll_dx.is_finite() || !scroll_dy.is_finite() {
        return empty;
    }
    let (Some(rx), Some(ry)) = (finite_round_i32(x - scroll_dx), finite_round_i32(y - scroll_dy))
    else {
        return empty;
    };
    let (Some(rw), Some(rh)) = (finite_round_i32(width), finite_round_i32(height)) else {
        return empty;
    };
    let (Some(sx), Some(sy)) = (client.x.checked_add(rx), client.y.checked_add(ry)) else {
        return empty;
    };
    Rect { x: sx, y: sy, width: rw.max(0), height: rh.max(0) }
}

/// Legacy anchors without a document_key deliberately bypass document lifecycle routing.
fn document_scoped_anchor_key(patch: &OverlayPatch) -> Option<AnchorKey> {
    patch.anchor.as_ref()
        .filter(|anchor| anchor.document_key.is_some())
        .map(AnchorKey::from_paint_anchor)
}

fn document_scoped_anchor_keys(patches: &[OverlayPatch]) -> Vec<AnchorKey> {
    let keys: std::collections::BTreeSet<AnchorKey> = patches.iter()
        .filter_map(document_scoped_anchor_key)
        .collect();
    keys.into_iter().collect()
}

/// Reconcile the pure document-scoped lifecycle with live window observations. New keys are
/// registered, alive windows switch/restore by their active document, and closed windows
/// remove their anchors. Only keys with an alive observation are returned as paintable.
fn reconcile_anchor_lifecycle(
    lifecycle: &mut AnchorLifecycle,
    keys: &[AnchorKey],
    observations: &[(u64, bool, Option<String>)],
) -> std::collections::HashSet<AnchorKey> {
    for key in keys {
        if lifecycle.state(key).is_none() {
            lifecycle.visible(key.clone());
        }
    }
    for (hwnd, alive, active_document) in observations {
        let _ = lifecycle.observe_window(*hwnd, *alive, active_document.as_deref());
    }
    let current: std::collections::HashSet<&AnchorKey> = keys.iter().collect();
    let alive_hwnds: std::collections::HashSet<u64> = observations.iter()
        .filter(|(_, alive, _)| *alive)
        .map(|(hwnd, _, _)| *hwnd)
        .collect();
    lifecycle.visible_keys()
        .filter(|key| current.contains(key) && alive_hwnds.contains(&key.anchor_hwnd))
        .cloned()
        .collect()
}

/// Drop hidden document-scoped patches from one paint pass while keeping their state for
/// later tab restoration. Legacy unscoped anchors always stay in the pass.
fn retain_anchor_visible_patches(
    patches: &mut Vec<OverlayPatch>,
    visible: &std::collections::HashSet<AnchorKey>,
) {
    patches.retain(|patch| document_scoped_anchor_key(patch)
        .is_none_or(|key| visible.contains(&key)));
}

/// Apply one drag delta to a patch's written geometry (issue #99).
///
/// Anchored patches move their stored anchor so later scroll/window-move resolution
/// keeps the dropped position (no snapback): `clientPixels` adds the physical delta
/// directly; `clientNormalized` converts it through the live client width/height.
/// `client_size` is `None` when the host window is missing or zero-sized — then a
/// normalized anchor is left untouched and only the physical `rect` fallback moves.
/// Unanchored patches shift `rect.x/y` and keep width/height unchanged. Anchor scroll
/// ratios are never modified. Returns true when the anchor itself was shifted and the
/// caller should re-resolve with live host geometry; false means the fallback rect
/// written here is final.
fn shift_patch_for_move(
    patch: &mut OverlayPatch,
    dx: i32,
    dy: i32,
    client_size: Option<(i32, i32)>,
) -> bool {
    let fallback = Rect {
        x: patch.rect.x.saturating_add(dx),
        y: patch.rect.y.saturating_add(dy),
        ..patch.rect
    };
    let Some(anchor) = patch.anchor.as_mut() else {
        patch.rect = fallback;
        return false;
    };
    match anchor.coordinate_space {
        crate::protocol::AnchorCoordinateSpace::ClientPixels => {
            let nx = anchor.rect.x + dx as f32;
            let ny = anchor.rect.y + dy as f32;
            if nx.is_finite() && ny.is_finite() {
                anchor.rect.x = nx;
                anchor.rect.y = ny;
                patch.rect = fallback;
                true
            } else {
                patch.rect = fallback;
                false
            }
        }
        crate::protocol::AnchorCoordinateSpace::ClientNormalized => match client_size {
            Some((width, height)) if width > 0 && height > 0 => {
                let nx = anchor.rect.x + dx as f32 / width as f32;
                let ny = anchor.rect.y + dy as f32 / height as f32;
                if nx.is_finite() && ny.is_finite() {
                    anchor.rect.x = nx;
                    anchor.rect.y = ny;
                    patch.rect = fallback;
                    true
                } else {
                    patch.rect = fallback;
                    false
                }
            }
            _ => {
                // Without a live client size there is no faithful normalized-space
                // delta; keep the anchor and only move the physical fallback rect.
                patch.rect = fallback;
                false
            }
        },
    }
}

/// Build the enriched `component_moved` UI-event payload emitted after a drag drop
/// (issue #99). Runtime consumers prefer the absolute `anchor` (scroll ratios
/// preserved) and fall back to `rect` + `dx`/`dy` for unanchored patches.
fn component_moved_event_data(patch: &OverlayPatch, dx: i32, dy: i32) -> serde_json::Value {
    serde_json::json!({
        "event": "component_moved",
        "id": patch.id,
        "dx": dx,
        "dy": dy,
        "rect": {
            "x": patch.rect.x,
            "y": patch.rect.y,
            "width": patch.rect.width,
            "height": patch.rect.height,
        },
        "anchor": patch.anchor,
    })
}


/// Issue #237: which paint operations carry rich L1-host-only components.
/// Returns a stable component label for failure diagnostics; callouts are L1 so cards
/// support pointer-captured drag instead of being un-draggable D2D pixels. Plain
/// L0-compatible primitives (text/outline/image_patch/glint/lifecycle) keep None.
pub fn l1_required_component_label(op: &PaintOperation) -> Option<&'static str> {
    fn from_fields(
        kind: Option<&OverlayPatchKind>,
        quiz: bool,
        diagram: bool,
        quiz_deck: bool,
        chart: bool,
        table: bool,
        figure: bool,
        live_surface: bool,
    ) -> Option<&'static str> {
        if matches!(kind, Some(OverlayPatchKind::Callout)) { return Some("callout"); }
        if matches!(kind, Some(OverlayPatchKind::Quiz)) || quiz { return Some("quiz"); }
        if matches!(kind, Some(OverlayPatchKind::Diagram)) || diagram { return Some("diagram"); }
        if matches!(kind, Some(OverlayPatchKind::Math)) { return Some("math"); }
        if matches!(kind, Some(OverlayPatchKind::Katex)) { return Some("katex"); }
        if quiz_deck { return Some("quiz_deck"); }
        if chart { return Some("chart"); }
        if table { return Some("table"); }
        if figure { return Some("figure"); }
        if live_surface { return Some("live_surface"); }
        None
    }
    match op {
        PaintOperation::Upsert { kind, quiz, diagram, quiz_deck, chart, table, figure, live_surface, .. }
        | PaintOperation::Begin { kind, quiz, diagram, quiz_deck, chart, table, figure, live_surface, .. } => from_fields(
            Some(kind), quiz.is_some(), diagram.is_some(), quiz_deck.is_some(), chart.is_some(),
            table.is_some(), figure.is_some(), live_surface.is_some(),
        ),
        PaintOperation::Delta { kind, quiz, diagram, quiz_deck, chart, table, figure, live_surface, .. }
        | PaintOperation::Ready { kind, quiz, diagram, quiz_deck, chart, table, figure, live_surface, .. } => from_fields(
            kind.as_ref(), quiz.is_some(), diagram.is_some(), quiz_deck.is_some(), chart.is_some(),
            table.is_some(), figure.is_some(), live_surface.is_some(),
        ),
        _ => None,
    }
}

fn rich_component_label_for_patch(patch: &OverlayPatch) -> Option<&'static str> {
    if matches!(patch.kind, OverlayPatchKind::Callout) { return Some("callout"); }
    if matches!(patch.kind, OverlayPatchKind::Quiz) || patch.quiz.is_some() { return Some("quiz"); }
    if matches!(patch.kind, OverlayPatchKind::Diagram) || patch.diagram.is_some() { return Some("diagram"); }
    if patch.kind == OverlayPatchKind::Math { return Some("math"); }
    if patch.kind == OverlayPatchKind::Katex { return Some("katex"); }
    if patch.quiz_deck.is_some() { return Some("quiz_deck"); }
    if patch.chart.is_some() { return Some("chart"); }
    if patch.table.is_some() { return Some("table"); }
    if patch.figure.is_some() { return Some("figure"); }
    None
}

/// One active overlay patch exposed by the read-only `layer1.state`/`layer1.hitRegions`
/// verification RPCs. Bounds are physical screen pixels (leader-inclusive).
#[derive(Debug, Clone, PartialEq)]
pub struct OverlayStateComponent {
    pub id: String,
    pub kind: String,
    pub bounds: Rect,
    pub l1_owned: bool,
}

/// Read-only daemon state snapshot. Window style and capture visibility let automated
/// checks confirm click-through/DPI/capture across the standalone pipe without adding
/// any top-level MCP primitives.
#[derive(Debug, Clone, PartialEq)]
pub struct OverlayStateSnapshot {
    pub components: Vec<OverlayStateComponent>,
    pub ex_style: u32,
    pub capture_visible: bool,
}

/// Explicit fail-loud gate for rich L1-only components: returns None when the
/// L1 WebView2 host page is live, otherwise a detailed error incl. lookup path.
pub fn l1_rich_component_gate_error(op: &PaintOperation) -> Option<String> {
    let label = l1_required_component_label(op)?;
    if crate::webview2_layer::is_live() { return None; }
    let reason = crate::webview2_layer::l1_host_unavailable_reason()
        .unwrap_or_else(|| "L1 WebView2 host is not ready (PAGE_READY=false)".to_string());
    Some(format!("L1 host unavailable for rich component '{label}': {reason}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlay_window_is_popup_only_without_shell_border_bits() {
        assert_ne!(CLICK_THROUGH_EX_STYLE & 0x0000_0080, 0); // WS_EX_TOOLWINDOW
        assert_ne!(CLICK_THROUGH_EX_STYLE & 0x0800_0000, 0); // WS_EX_NOACTIVATE
        assert_ne!(OVERLAY_WINDOW_STYLE & 0x8000_0000, 0); // WS_POPUP
        assert_eq!(OVERLAY_WINDOW_STYLE & 0x0080_0000, 0); // WS_BORDER
        assert_eq!(OVERLAY_WINDOW_STYLE & 0x0040_0000, 0); // WS_DLGFRAME
        assert_eq!(OVERLAY_WINDOW_STYLE & 0x00c0_0000, 0); // WS_CAPTION
        assert_eq!(OVERLAY_WINDOW_STYLE & 0x0004_0000, 0); // WS_THICKFRAME
    }

    #[test]
    fn round71_clickthrough_nchittest_is_httransparent() {
        // The overlay keeps WS_EX_TRANSPARENT even after the DComp path strips
        // WS_EX_LAYERED; both the style predicate and WM_NCHITTEST must agree.
        assert_ne!(CLICK_THROUGH_EX_STYLE & 0x0000_0020, 0);
        assert!(overlay_ex_style_is_click_through(CLICK_THROUGH_EX_STYLE));
        assert!(!overlay_ex_style_is_click_through(CLICK_THROUGH_EX_STYLE & !0x0000_0020));
        assert!(!overlay_ex_style_is_click_through(0));
        assert_eq!(OVERLAY_HTTRANSPARENT, -1);
        assert_eq!(
            overlay_wndproc_pure_result(OVERLAY_WM_NCHITTEST, true, false),
            Some(OVERLAY_HTTRANSPARENT)
        );
        // Round98: the hit-test answer is unconditional; the old transient
        // ex-style boolean no longer gates WM_NCHITTEST.
        assert_eq!(
            overlay_wndproc_pure_result(OVERLAY_WM_NCHITTEST, false, false),
            Some(OVERLAY_HTTRANSPARENT)
        );
    }

    #[test]
    fn round98_layered_strip_reasserts_clickthrough_bits_and_drops_layered() {
        assert_ne!(CLICK_THROUGH_EX_STYLE & OVERLAY_WS_EX_LAYERED, 0);
        let after = overlay_ex_style_after_layered_strip(CLICK_THROUGH_EX_STYLE);
        assert_eq!(after & OVERLAY_WS_EX_LAYERED, 0, "DComp overlay must not stay layered");
        for bit in [0x0000_0020u32, 0x0000_0080, 0x0020_0000, 0x0800_0000, 0x0000_0008] {
            assert_ne!(after & bit, 0, "click-through/inert/bitmap bit 0x{bit:X} lost");
        }
        assert!(overlay_ex_style_is_click_through(after));
        assert_eq!(overlay_ex_style_after_layered_strip(after), after, "normalization is idempotent");

        // A transient style loss (missing WS_EX_TRANSPARENT and/or WS_EX_LAYERED)
        // must be repaired by the same transition, and unrelated bits survive.
        let transient = 0x0800_0000u32 | 0x0000_0080 | 0x0000_0001;
        assert!(!overlay_ex_style_is_click_through(transient));
        let repaired = overlay_ex_style_after_layered_strip(transient);
        assert_eq!(repaired & OVERLAY_WS_EX_LAYERED, 0);
        assert!(overlay_ex_style_is_click_through(repaired));
        assert_ne!(repaired & 0x0000_0001, 0, "unrelated ex-style bits are preserved");
        for bit in [0x0000_0080u32, 0x0020_0000, 0x0800_0000, 0x0000_0008] {
            assert_ne!(repaired & bit, 0);
        }
    }

    #[test]
    fn round98_nchittest_and_setcursor_survive_missing_transient_transparent_bit() {
        let after = overlay_ex_style_after_layered_strip(CLICK_THROUGH_EX_STYLE);
        assert!(overlay_ex_style_is_click_through(after));
        // Before Round98, a false click_through flag fell back to DefWindowProc,
        // which is the default-cursor hit-test path that showed the spinning cursor.
        for click_through in [true, false] {
            assert_eq!(
                overlay_wndproc_pure_result(OVERLAY_WM_NCHITTEST, click_through, false),
                Some(OVERLAY_HTTRANSPARENT),
                "WM_NCHITTEST must always answer HTTRANSPARENT for the full-screen overlay"
            );
        }
        let missing_bit = after & !0x0000_0020;
        assert!(!overlay_ex_style_is_click_through(missing_bit));
        assert_eq!(
            overlay_wndproc_pure_result(OVERLAY_WM_NCHITTEST, false, false),
            Some(OVERLAY_HTTRANSPARENT),
            "missing WS_EX_TRANSPARENT cannot re-enable DefWindowProc hit-testing"
        );
        // Cursor handling stays arrow-only: applied -> TRUE; failed load -> fallback.
        for click_through in [true, false] {
            assert_eq!(
                overlay_wndproc_pure_result(OVERLAY_WM_SETCURSOR, click_through, true),
                Some(OVERLAY_SETCURSOR_HANDLED)
            );
            assert_eq!(overlay_wndproc_pure_result(OVERLAY_WM_SETCURSOR, click_through, false), None);
        }
        assert_eq!(overlay_wndproc_pure_result(0x000F, false, true), None);
    }

    #[test]
    fn round71_setcursor_returns_handled_and_uses_arrow_contract() {
        assert_eq!(OVERLAY_WM_SETCURSOR, 0x0020);
        assert_eq!(OVERLAY_ARROW_CURSOR_ID, 32512);
        assert_eq!(OVERLAY_SETCURSOR_HANDLED, 1);
        assert_eq!(
            overlay_wndproc_pure_result(OVERLAY_WM_SETCURSOR, false, true),
            Some(OVERLAY_SETCURSOR_HANDLED)
        );
        // If loading IDC_ARROW fails, do not swallow WM_SETCURSOR with a stale busy cursor.
        assert_eq!(overlay_wndproc_pure_result(OVERLAY_WM_SETCURSOR, false, false), None);
        assert_eq!(overlay_wndproc_pure_result(0x000F, true, true), None);
    }

    #[test]
    fn round99_nchittest_resets_only_stale_busy_cursor_handles() {
        let wait = 0x101usize;
        let appstarting = 0x202usize;
        assert!(overlay_cursor_handle_needs_arrow_reset(wait, wait, appstarting));
        assert!(overlay_cursor_handle_needs_arrow_reset(appstarting, wait, appstarting));
        assert!(!overlay_cursor_handle_needs_arrow_reset(0, wait, appstarting));
        assert!(!overlay_cursor_handle_needs_arrow_reset(0x303, wait, appstarting));
        assert!(!overlay_cursor_handle_needs_arrow_reset(wait, 0, 0), "null/invalid built-ins never match");

        // WM_SETCURSOR is unreachable for HTTRANSPARENT hit tests; the cursor
        // reset must run inside the WM_NCHITTEST branch that Windows does send.
        let source = include_str!("overlay.rs");
        let branch = source.find("WM_NCHITTEST => {").expect("WM_NCHITTEST branch");
        let after_branch = &source[branch..];
        let reset = after_branch.find("restore_overlay_cursor_from_busy();").expect("NCHITTEST cursor reset");
        let pure_call = after_branch.find("overlay_wndproc_pure_result(msg, false, false)")
            .expect("NCHITTEST pure dispatch");
        assert!(reset < pure_call, "reset must run before the HTTRANSPARENT dispatch");
    }

    #[cfg(windows)]
    #[test]
    fn round71_win32_constants_match_wndproc_and_capture_exclusion_contracts() {
        use windows::Win32::UI::WindowsAndMessaging::{
            HTTRANSPARENT, IDC_ARROW, WDA_EXCLUDEFROMCAPTURE, WM_NCHITTEST, WM_SETCURSOR,
            WS_EX_LAYERED,
        };
        assert_eq!(OVERLAY_WM_NCHITTEST, WM_NCHITTEST);
        assert_eq!(OVERLAY_WM_SETCURSOR, WM_SETCURSOR);
        assert_eq!(OVERLAY_HTTRANSPARENT, HTTRANSPARENT as isize);
        assert_eq!(OVERLAY_ARROW_CURSOR_ID, IDC_ARROW.0 as usize);
        assert_eq!(OVERLAY_WS_EX_LAYERED, WS_EX_LAYERED.0);
        // WDA_EXCLUDEFROMCAPTURE is an intentional fail-closed guard; never relax it.
        assert_eq!(WDA_EXCLUDEFROMCAPTURE.0, 0x11);
    }

    #[test]
    fn top_level_opacity_overrides_style_and_clamps() {
        let mut patches = Vec::new();
        let upsert: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "op", "rect": {"x": 0, "y": 0, "width": 10, "height": 10},
            "kind": "text", "content": "x", "opacity": 0.4, "style": {"opacity": 0.8}
        }))
        .unwrap();
        apply_patch_operation(&mut patches, upsert);
        let patch = patches.iter().find(|p| p.id == "op").unwrap();
        assert_eq!(patch.opacity, Some(0.4));
        assert_eq!(effective_patch_opacity(patch), 0.4);

        // Streaming delta updates top-level opacity without touching style.
        let delta: PaintOperation =
            serde_json::from_value(serde_json::json!({"op": "delta", "streamId": "op", "opacity": 0.25}))
                .unwrap();
        apply_patch_operation(&mut patches, delta);
        let patch = patches.iter().find(|p| p.id == "op").unwrap();
        assert_eq!(patch.opacity, Some(0.25));
        assert_eq!(effective_patch_opacity(patch), 0.25);

        // Legacy style.opacity remains the fallback when no top-level opacity is sent.
        let fallback: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "style", "rect": {"x": 0, "y": 0, "width": 10, "height": 10},
            "kind": "text", "content": "x", "style": {"opacity": 0.6}
        }))
        .unwrap();
        apply_patch_operation(&mut patches, fallback);
        let fallback = patches.iter().find(|p| p.id == "style").unwrap();
        assert_eq!(effective_patch_opacity(fallback), 0.6);

        let mut over = fallback.clone();
        over.opacity = Some(2.0);
        assert_eq!(effective_patch_opacity(&over), 1.0);
        let mut nan = fallback.clone();
        nan.opacity = Some(f32::NAN);
        assert_eq!(effective_patch_opacity(&nan), 1.0);
    }

    #[test]
    fn upsert_replaces_by_id_and_clear_all_empties() {
        let mut patches = Vec::new();
        let rect = Rect {
            x: 0,
            y: 0,
            width: 10,
            height: 10,
        };
        apply_patch_operation(
            &mut patches,
            PaintOperation::Upsert {
                id: "a".into(),
                rect,
                kind: OverlayPatchKind::Text,
                content: "one".into(),
                z_index: None,
                ttl_ms: None,
                created_at: Some(1),
                anchor: None,
                style: None,
                leader_to: None,
                quiz: None,
                diagram: None,
                quiz_deck: None,
                chart: None,
                table: None,
                figure: None,
            live_surface: None,
            surface_mode: None,
            opacity: None,
            font_size: None,
            font_weight: None,
            font_italic: None,
            font_family: None,
            semantics: None,
            target: None,
            },
        );
        apply_patch_operation(
            &mut patches,
            PaintOperation::Upsert {
                id: "a".into(),
                rect,
                kind: OverlayPatchKind::Text,
                content: "two".into(),
                z_index: None,
                ttl_ms: None,
                created_at: Some(2),
                anchor: None,
                style: None,
                leader_to: None,
                quiz: None,
                diagram: None,
                quiz_deck: None,
                chart: None,
                table: None,
                figure: None,
            live_surface: None,
            surface_mode: None,
            opacity: None,
            font_size: None,
            font_weight: None,
            font_italic: None,
            font_family: None,
            semantics: None,
            target: None,
            },
        );
        assert_eq!(patches.len(), 1);
        assert_eq!(patches[0].content, "two");
        apply_patch_operation(&mut patches, PaintOperation::ClearAll);
        assert!(patches.is_empty());
    }

    #[test]
    fn streaming_begin_delta_ready_cancel_updates_surface_incrementally() {
        let mut patches = Vec::new();
        let rect = Rect {
            x: 1,
            y: 2,
            width: 30,
            height: 40,
        };
        apply_patch_operation(
            &mut patches,
            PaintOperation::Begin {
                stream_id: "s".into(),
                rect,
                kind: OverlayPatchKind::Text,
                content: "a".into(),
                z_index: None,
                ttl_ms: None,
                anchor: None,
                style: None,
                leader_to: Some(LeaderPoint { x: 40.0, y: 2.0 }),
                quiz: None,
                diagram: None,
                quiz_deck: None,
                chart: None,
                table: None,
                figure: None,
            live_surface: None,
            surface_mode: None,
            opacity: None,
            font_size: None,
            font_weight: None,
            font_italic: None,
            font_family: None,
            semantics: None,
            },
        );
        assert_eq!(patches[0].leader_to, Some(LeaderPoint { x: 40.0, y: 2.0 }));
        apply_patch_operation(
            &mut patches,
            PaintOperation::Delta {
                stream_id: "s".into(),
                rect: None,
                kind: None,
                content: None,
                content_delta: Some("+b".into()),
                z_index: None,
                anchor: None,
                style: None,
                leader_to: None,
                quiz: None,
                diagram: None,
                quiz_deck: None,
                chart: None,
                table: None,
                figure: None,
            live_surface: None,
            surface_mode: None,
            opacity: None,
            font_size: None,
            font_weight: None,
            font_italic: None,
            font_family: None,
            semantics: None,
            },
        );
        assert_eq!(patches[0].content, "a+b");
        assert!(patches[0].ephemeral);
        apply_patch_operation(
            &mut patches,
            PaintOperation::Ready {
                stream_id: "s".into(),
                rect: None,
                kind: None,
                content: None,
                content_delta: Some("+c".into()),
                z_index: None,
                ttl_ms: Some(50),
                anchor: None,
                style: None,
                leader_to: None,
                quiz: None,
                diagram: None,
                quiz_deck: None,
                chart: None,
                table: None,
                figure: None,
            live_surface: None,
            surface_mode: None,
            opacity: None,
            font_size: None,
            font_weight: None,
            font_italic: None,
            font_family: None,
            semantics: None,
            },
        );
        assert_eq!(patches[0].content, "a+b+c");
        assert_eq!(patches[0].ttl_ms, Some(50));
        assert!(!patches[0].ephemeral);
        apply_patch_operation(
            &mut patches,
            PaintOperation::Cancelled {
                stream_id: "s".into(),
            },
        );
        assert!(patches.is_empty());
    }

    #[test]
    fn image_patch_pixels_are_applied_and_preserved_across_stream_updates() {
        let mut patches = Vec::new();
        let rect = Rect {
            x: 1,
            y: 2,
            width: 2,
            height: 2,
        };
        let image = ImagePayload {
            width: 1,
            height: 1,
            bgra: vec![4, 3, 2, 255].into(),
        };
        apply_patch_operation_with_image(
            &mut patches,
            PaintOperation::Begin {
                stream_id: "img".into(),
                rect,
                kind: OverlayPatchKind::ImagePatch,
                content: String::new(),
                z_index: None,
                ttl_ms: None,
                anchor: None,
                style: None,
                leader_to: None,
                quiz: None,
                diagram: None,
                quiz_deck: None,
                chart: None,
                table: None,
                figure: None,
            live_surface: None,
            surface_mode: None,
            opacity: None,
            font_size: None,
            font_weight: None,
            font_italic: None,
            font_family: None,
            semantics: None,
            },
            Some(image.clone()),
        );
        assert_eq!(patches[0].image_pixels, Some(image.clone()));
        apply_patch_operation(
            &mut patches,
            PaintOperation::Delta {
                stream_id: "img".into(),
                rect: None,
                kind: None,
                content: None,
                content_delta: Some("x".into()),
                z_index: None,
                anchor: None,
                style: None,
                leader_to: None,
                quiz: None,
                diagram: None,
                quiz_deck: None,
                chart: None,
                table: None,
                figure: None,
            live_surface: None,
            surface_mode: None,
            opacity: None,
            font_size: None,
            font_weight: None,
            font_italic: None,
            font_family: None,
            semantics: None,
            },
        );
        assert_eq!(patches[0].image_pixels, Some(image));
    }

    #[test]
    fn scroll_delta_uses_view_size_to_estimate_content_travel() {
        // 50% view means content is 2x viewport, so the full scrollable range is viewport px.
        assert_eq!(scroll_delta_px(0.25, 0.75, 50.0, 600), 300.0);
        assert_eq!(scroll_delta_px(0.0, 1.0, 100.0, 600), 0.0);
    }

    #[test]
    fn rect_subtraction_splits_top_bottom_left_right() {
        let base = Rect {
            x: 0,
            y: 0,
            width: 10,
            height: 10,
        };
        let cut = Rect {
            x: 3,
            y: 2,
            width: 4,
            height: 5,
        };
        let parts = subtract_rect(base, cut);
        let area: i32 = parts.iter().map(|rect| rect.width * rect.height).sum();
        assert_eq!(area, 80);
        assert!(parts
            .iter()
            .all(|rect| intersect_rect(*rect, cut).is_none()));
    }

    // ---- issue #99 free-drag geometry ----

    fn drag_test_patch(id: &str, rect: Rect, anchor: Option<PaintAnchor>) -> OverlayPatch {
        OverlayPatch {
            id: id.to_string(),
            rect,
            kind: OverlayPatchKind::Text,
            content: String::new(),
            z_index: 0,
            ttl_ms: None,
            created_at: 1,
            anchor,
            style: None,
            opacity: None,
            font_size: None,
            font_weight: None,
            font_italic: None,
            font_family: None,
            semantics: None,
            leader_to: None,
            image_pixels: None,
            quiz: None,
            diagram: None,
            quiz_deck: None,
            chart: None,
            table: None,
            figure: None,
            quiz_selected: Vec::new(),
            ephemeral: false,
        }
    }

    #[test]
    fn drag_shift_updates_client_pixel_anchor_and_resolved_rect() {
        use crate::protocol::{AnchoredRect, AnchorCoordinateSpace};

        let anchor = PaintAnchor {
            hwnd: 42,
            rect: AnchoredRect {
                x: 100.0,
                y: 50.0,
                width: 300.0,
                height: 200.0,
            },
            coordinate_space: AnchorCoordinateSpace::ClientPixels,
            scroll_x_ratio: Some(0.25),
            scroll_y_ratio: Some(0.5),
            document_key: None,
        };
        let client = Rect {
            x: 200,
            y: 100,
            width: 1200,
            height: 800,
        };
        let mut patch = drag_test_patch(
            "card",
            Rect {
                x: 300,
                y: 150,
                width: 300,
                height: 200,
            },
            Some(anchor.clone()),
        );
        assert_eq!(
            resolve_anchor_screen_rect(&anchor, client, 0.0, 0.0),
            Rect {
                x: 300,
                y: 150,
                width: 300,
                height: 200
            }
        );

        assert!(shift_patch_for_move(&mut patch, 40, -25, Some((1200, 800))));
        let moved = patch.anchor.clone().expect("anchor stays present");
        assert_eq!(moved.rect.x, 140.0);
        assert_eq!(moved.rect.y, 25.0);
        // Width/height are never touched by a drag.
        assert_eq!(moved.rect.width, 300.0);
        assert_eq!(moved.rect.height, 200.0);
        // Scroll baselines ride along unchanged.
        assert_eq!(moved.scroll_x_ratio, Some(0.25));
        assert_eq!(moved.scroll_y_ratio, Some(0.5));

        let resolved = resolve_anchor_screen_rect(&moved, client, 0.0, 0.0);
        patch.rect = resolved;
        assert_eq!(
            resolved,
            Rect {
                x: 340,
                y: 125,
                width: 300,
                height: 200
            }
        );

        let data = component_moved_event_data(&patch, 40, -25);
        assert_eq!(data["event"], "component_moved");
        assert_eq!(data["id"], "card");
        assert_eq!(data["dx"], 40);
        assert_eq!(data["dy"], -25);
        assert_eq!(data["rect"]["x"], 340);
        assert_eq!(data["rect"]["y"], 125);
        assert_eq!(data["rect"]["width"], 300);
        assert_eq!(data["anchor"]["rect"]["x"], 140.0);
        assert_eq!(data["anchor"]["scrollXRatio"], 0.25);
        assert_eq!(data["anchor"]["scrollYRatio"], 0.5);
    }

    #[test]
    fn drag_shift_scales_normalized_anchor_by_live_client_size() {
        use crate::protocol::{AnchoredRect, AnchorCoordinateSpace};

        let anchor = PaintAnchor {
            hwnd: 42,
            rect: AnchoredRect {
                x: 0.25,
                y: 0.5,
                width: 0.25,
                height: 0.25,
            },
            coordinate_space: AnchorCoordinateSpace::ClientNormalized,
            scroll_x_ratio: Some(0.4),
            scroll_y_ratio: Some(0.6),
            document_key: None,
        };
        let client = Rect {
            x: 200,
            y: 100,
            width: 1200,
            height: 800,
        };
        assert_eq!(
            resolve_anchor_screen_rect(&anchor, client, 0.0, 0.0),
            Rect {
                x: 500,
                y: 500,
                width: 300,
                height: 200
            }
        );

        let mut patch = drag_test_patch(
            "card",
            Rect {
                x: 500,
                y: 500,
                width: 300,
                height: 200,
            },
            Some(anchor.clone()),
        );
        assert!(shift_patch_for_move(&mut patch, 120, 40, Some((1200, 800))));
        let moved = patch.anchor.clone().expect("anchor stays present");
        assert!((moved.rect.x - 0.35).abs() < 1e-6);
        assert!((moved.rect.y - 0.55).abs() < 1e-6);
        assert!((moved.rect.width - 0.25).abs() < 1e-6);
        assert!((moved.rect.height - 0.25).abs() < 1e-6);
        assert_eq!(moved.scroll_x_ratio, Some(0.4));
        assert_eq!(moved.scroll_y_ratio, Some(0.6));
        assert_eq!(
            resolve_anchor_screen_rect(&moved, client, 0.0, 0.0),
            Rect {
                x: 620,
                y: 540,
                width: 300,
                height: 200
            }
        );
    }

    #[test]
    fn drag_shift_guards_missing_or_zero_client_for_normalized_anchor() {
        use crate::protocol::{AnchoredRect, AnchorCoordinateSpace};

        let anchor = PaintAnchor {
            hwnd: 42,
            rect: AnchoredRect {
                x: 0.5,
                y: 0.5,
                width: 0.25,
                height: 0.25,
            },
            coordinate_space: AnchorCoordinateSpace::ClientNormalized,
            scroll_x_ratio: None,
            scroll_y_ratio: None,
            document_key: None,
        };
        let old_rect = Rect {
            x: 400,
            y: 300,
            width: 300,
            height: 200,
        };
        for client_size in [None, Some((0, 800)), Some((1200, 0))] {
            let mut patch = drag_test_patch("card", old_rect, Some(anchor.clone()));
            assert!(!shift_patch_for_move(&mut patch, 30, -20, client_size));
            // No division by zero: anchor untouched and finite; physical fallback moves.
            let kept = patch.anchor.clone().expect("anchor stays present");
            assert_eq!(kept.rect.x, 0.5);
            assert_eq!(kept.rect.y, 0.5);
            assert!(kept.rect.x.is_finite() && kept.rect.y.is_finite());
            assert_eq!(
                patch.rect,
                Rect {
                    x: 430,
                    y: 280,
                    width: 300,
                    height: 200
                }
            );
        }
    }

    #[test]
    fn drag_shift_updates_unanchored_patch_rect_only() {
        let mut patch = drag_test_patch(
            "free",
            Rect {
                x: 100,
                y: 200,
                width: 300,
                height: 100,
            },
            None,
        );
        assert!(!shift_patch_for_move(&mut patch, 5, -7, Some((1200, 800))));
        assert_eq!(
            patch.rect,
            Rect {
                x: 105,
                y: 193,
                width: 300,
                height: 100
            }
        );
        assert!(patch.anchor.is_none());
        let data = component_moved_event_data(&patch, 5, -7);
        assert_eq!(data["event"], "component_moved");
        assert_eq!(data["rect"]["x"], 105);
        assert!(data["anchor"].is_null());
    }

    #[test]
    fn scroll_anchored_drag_shift_does_not_snap_back() {
        use crate::protocol::{AnchoredRect, AnchorCoordinateSpace};

        let anchor = PaintAnchor {
            hwnd: 42,
            rect: AnchoredRect {
                x: 100.0,
                y: 50.0,
                width: 300.0,
                height: 200.0,
            },
            coordinate_space: AnchorCoordinateSpace::ClientPixels,
            scroll_x_ratio: Some(0.25),
            scroll_y_ratio: Some(0.25),
            document_key: None,
        };
        let scrolled_client = Rect {
            x: 200,
            y: 100,
            width: 1200,
            height: 800,
        };
        // 50% view => 2x viewport content => 1200px of scrollable travel.
        let delta_at = |current: f32| scroll_delta_px(0.25, current, 50.0, 1200);
        assert_eq!(delta_at(0.25), 0.0);
        assert_eq!(delta_at(0.5), 300.0);

        let before = resolve_anchor_screen_rect(&anchor, scrolled_client, 0.0, 0.0);
        assert_eq!(
            before,
            Rect {
                x: 300,
                y: 150,
                width: 300,
                height: 200
            }
        );

        let mut patch = drag_test_patch("card", before, Some(anchor.clone()));
        assert!(shift_patch_for_move(&mut patch, 80, -60, Some((1200, 800))));
        let moved = patch.anchor.clone().expect("anchor stays present");
        assert_eq!(moved.scroll_x_ratio, Some(0.25));
        assert_eq!(moved.scroll_y_ratio, Some(0.25));

        // At the drop scroll position the resolved rect is exactly before + delta.
        let dropped = resolve_anchor_screen_rect(&moved, scrolled_client, 0.0, 0.0);
        assert_eq!(
            dropped,
            Rect {
                x: before.x + 80,
                y: before.y - 60,
                width: 300,
                height: 200
            }
        );

        // Scrolling down moves the card by the scroll delta from the DROPPED position,
        // not from the original anchor position (the anchor writeback took effect).
        let scroll_delta = delta_at(0.5);
        let after_scroll = resolve_anchor_screen_rect(
            &moved,
            scrolled_client,
            scroll_delta,
            scroll_delta,
        );
        assert_eq!(after_scroll.x, dropped.x - 300);
        assert_eq!(after_scroll.y, dropped.y - 300);

        // Moving the host window adds its origin shift; the card follows.
        let moved_client = Rect {
            x: scrolled_client.x + 50,
            y: scrolled_client.y + 30,
            ..scrolled_client
        };
        let after_move =
            resolve_anchor_screen_rect(&moved, moved_client, scroll_delta, scroll_delta);
        assert_eq!(after_move.x, after_scroll.x + 50);
        assert_eq!(after_move.y, after_scroll.y + 30);

        // Scrolling back to the anchor baseline returns to the NEW position (+delta),
        // never to the original rect.
        let back = resolve_anchor_screen_rect(&moved, moved_client, 0.0, 0.0);
        assert_eq!(back.x, before.x + 80 + 50);
        assert_eq!(back.y, before.y - 60 + 30);
    }

    #[test]
    fn component_move_queue_drains_in_order_and_evicts_oldest() {
        // The queue is process-wide; start from a clean slate.
        let _ = take_pending_component_moves();
        queue_component_move("", 1, 1); // empty ids are ignored
        queue_component_move("card-a", 10, -4);
        queue_component_move("card-b", 3, 0);
        assert_eq!(
            take_pending_component_moves(),
            vec![
                PendingComponentMove {
                    id: "card-a".into(),
                    dx: 10,
                    dy: -4
                },
                PendingComponentMove {
                    id: "card-b".into(),
                    dx: 3,
                    dy: 0
                },
            ]
        );
        assert!(take_pending_component_moves().is_empty());

        for i in 0..(PENDING_COMPONENT_MOVES_CAPACITY + 3) {
            queue_component_move(&format!("c{i}"), i as i32, 0);
        }
        let drained = take_pending_component_moves();
        assert_eq!(drained.len(), PENDING_COMPONENT_MOVES_CAPACITY);
        assert_eq!(drained.first().unwrap().id, "c3");
        assert_eq!(
            drained.last().unwrap().id,
            format!("c{}", PENDING_COMPONENT_MOVES_CAPACITY + 2)
        );
    }

    #[test]
    fn patch_locale_priority_and_fail_open_normalization() {
        use crate::protocol::{PaintSemantics, PaintSemanticsParameters};
        let rect = Rect { x: 0, y: 0, width: 10, height: 10 };
        let make = |target: Option<&str>, remap: Option<&str>, locale: Option<&str>, lang: Option<&str>| {
            let mut patch = patch_from_upsert(
                "locale".into(), rect, OverlayPatchKind::Text, "text".into(),
                None, None, None, None, None, None, None, None,
            );
            patch.semantics = Some(PaintSemantics {
                parameters: PaintSemanticsParameters {
                    target_locale: target.map(str::to_string),
                    remap_locale: remap.map(str::to_string),
                    locale: locale.map(str::to_string),
                    lang: lang.map(str::to_string),
                },
            });
            patch
        };
        assert_eq!(patch_locale(&make(Some("ja-JP"), Some("zh-CN"), Some("zh-TW"), Some("en-US"))), Some("ja-JP"));
        assert_eq!(patch_locale(&make(None, Some("zh_cn"), Some("ja-JP"), Some("en-US"))), Some("zh-CN"));
        assert_eq!(patch_locale(&make(None, None, Some("zh_hant_tw"), Some("ja-JP"))), Some("zh-TW"));
        assert_eq!(patch_locale(&make(None, None, None, Some("ja_JP"))), Some("ja-JP"));
        assert_eq!(patch_locale(&make(Some("  "), Some("zh-CN"), None, None)), Some("zh-CN"));
        // Invalid/unknown tag fails open to None (default en-US key).
        assert_eq!(patch_locale(&make(Some("xx-YY"), Some("zh-CN"), None, None)), None);
        assert_eq!(patch_locale(&make(None, Some("not a locale"), None, None)), None);
        let plain = patch_from_upsert(
            "plain".into(), rect, OverlayPatchKind::Text, "text".into(),
            None, None, None, None, None, None, None, None,
        );
        assert_eq!(patch_locale(&plain), None);
        let mut style_locale = plain.clone();
        style_locale.style = Some(OverlayStyle {
            locale: Some("zh-Hant-TW".into()),
            ..Default::default()
        });
        assert_eq!(patch_locale(&style_locale), Some("zh-TW"));
        let mut style_lang = plain;
        style_lang.style = Some(OverlayStyle {
            lang: Some("ja-JP".into()),
            ..Default::default()
        });
        assert_eq!(patch_locale(&style_lang), Some("ja-JP"));
    }

    #[test]
    fn paint_semantics_locale_flows_through_stream_and_explicit_family_wins() {
        let mut patches = Vec::new();
        let upsert: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "loc",
            "rect": {"x": 0, "y": 0, "width": 120, "height": 40},
            "kind": "text", "content": "合計", "fontFamily": "Consolas",
            "semantics": {
                "role": "hint",
                "sourceHostKey": "hwnd:1",
                "parameters": {
                    "targetLocale": "ja-JP", "remapLocale": "zh-CN",
                    "locale": "zh-TW", "lang": "en-US",
                    "phase": "ready", "complexity": 0.5
                }
            }
        }))
        .unwrap();
        apply_patch_operation(&mut patches, upsert);
        let patch = patches.iter().find(|patch| patch.id == "loc").unwrap();
        assert_eq!(patch_locale(patch), Some("ja-JP"));
        let style = patch_text_style(patch);
        assert_eq!(style.family, Some("Consolas"));

        let delta: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "delta", "streamId": "loc",
            "semantics": {"parameters": {"remapLocale": "zh-TW"}}
        }))
        .unwrap();
        apply_patch_operation(&mut patches, delta);
        let patch = patches.iter().find(|patch| patch.id == "loc").unwrap();
        assert_eq!(patch_locale(patch), Some("zh-TW"));
        assert_eq!(patch.font_family.as_deref(), Some("Consolas"));

        let ready: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "ready", "streamId": "loc",
            "semantics": {"parameters": {"targetLocale": "zh-CN", "remapLocale": "ja-JP"}}
        }))
        .unwrap();
        apply_patch_operation(&mut patches, ready);
        let patch = patches.iter().find(|patch| patch.id == "loc").unwrap();
        assert_eq!(patch_locale(patch), Some("zh-CN"));
        assert_eq!(patch.font_family.as_deref(), Some("Consolas"));

        // A malformed/non-string locale candidate must not reject the paint or
        // poison the existing locale; invalid text fails open to None.
        let invalid: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "delta", "streamId": "loc",
            "semantics": {"parameters": {"targetLocale": 42, "remapLocale": "xx-YY"}}
        }))
        .unwrap();
        apply_patch_operation(&mut patches, invalid);
        let patch = patches.iter().find(|patch| patch.id == "loc").unwrap();
        assert_eq!(patch_locale(patch), None);
    }
    #[test]
    fn font_style_fields_flow_from_paint_ops_to_patch_defaults_and_stream_updates() {
        let mut patches = Vec::new();
        let upsert: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "styled",
            "rect": {"x": 0, "y": 0, "width": 120, "height": 40},
            "kind": "text", "content": "hi",
            "fontSize": 18.5, "fontWeight": 700, "fontItalic": true, "fontFamily": "Consolas"
        }))
        .unwrap();
        apply_patch_operation(&mut patches, upsert);
        let styled = patches.iter().find(|p| p.id == "styled").unwrap();
        assert_eq!(styled.font_size, Some(18.5));
        assert_eq!(styled.font_weight, Some(700));
        assert_eq!(styled.font_italic, Some(true));
        assert_eq!(styled.font_family.as_deref(), Some("Consolas"));
        let style = patch_text_style(styled);
        assert_eq!(style.size_dips, Some(18.5));
        assert_eq!(style.weight, Some(700));
        assert_eq!(style.italic, Some(true));
        assert_eq!(style.family, Some("Consolas"));

        // Default patch: all four fields are absent and the override stays all-None.
        let plain: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "plain",
            "rect": {"x": 0, "y": 0, "width": 120, "height": 40},
            "kind": "text", "content": "hi"
        }))
        .unwrap();
        apply_patch_operation(&mut patches, plain);
        let plain = patches.iter().find(|p| p.id == "plain").unwrap();
        assert_eq!(plain.font_size, None);
        assert_eq!(plain.font_weight, None);
        assert_eq!(plain.font_italic, None);
        assert_eq!(plain.font_family, None);
        assert_eq!(patch_text_style(plain), crate::text_format_cache::TextStyleOverride::default());
        let plain_json = serde_json::to_value(plain).unwrap();
        assert!(plain_json.get("fontSize").is_none());
        assert!(plain_json.get("fontWeight").is_none());
        assert!(plain_json.get("fontItalic").is_none());
        assert!(plain_json.get("fontFamily").is_none());

        // Streaming delta/ready replace supplied fields and preserve the rest.
        let begin: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "begin", "streamId": "s",
            "rect": {"x": 0, "y": 0, "width": 120, "height": 40},
            "kind": "text", "content": "h", "fontSize": 22.0, "fontFamily": "Georgia"
        }))
        .unwrap();
        apply_patch_operation(&mut patches, begin);
        let delta: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "delta", "streamId": "s", "fontWeight": 600
        }))
        .unwrap();
        apply_patch_operation(&mut patches, delta);
        let streamed = patches.iter().find(|p| p.id == "s").unwrap();
        assert_eq!(streamed.font_size, Some(22.0));
        assert_eq!(streamed.font_family.as_deref(), Some("Georgia"));
        assert_eq!(streamed.font_weight, Some(600));
        assert_eq!(streamed.font_italic, None);
        let ready: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "ready", "streamId": "s", "fontItalic": true
        }))
        .unwrap();
        apply_patch_operation(&mut patches, ready);
        assert_eq!(patches.iter().find(|p| p.id == "s").unwrap().font_italic, Some(true));
    }

    #[test]
    fn round108_rect_edge_math_is_i64_checked_no_panic() {
        let a = Rect { x: i32::MAX - 1, y: 0, width: 1, height: 1 };
        let b = Rect { x: i32::MAX, y: 0, width: 1, height: 1 };
        assert_eq!(intersect_rect(a, b), None);
        let a2 = Rect { x: i32::MAX - 1, y: 0, width: 2, height: 1 };
        assert_eq!(intersect_rect(a2, b), None, "intersection beyond i32 edge is rejected");
        let neg = Rect { x: i32::MIN, y: i32::MIN, width: i32::MAX, height: i32::MAX };
        assert_eq!(intersect_rect(neg, neg), Some(neg));
        let base = Rect { x: 0, y: 0, width: 10, height: 10 };
        let far_cut = Rect { x: i32::MAX, y: 0, width: 1, height: 1 };
        assert_eq!(subtract_rect(base, far_cut), vec![base]);
        assert_eq!(subtract_rect(far_cut, base), vec![far_cut]);
        assert_eq!(intersect_rect(Rect { x: 1, y: 1, width: 0, height: 5 }, base), None);
    }

    #[test]
    fn round108_quiz_row_and_hit_rect_geometry_reject_invalid_cards_and_overflow() {
        let card = Rect { x: 100, y: 200, width: 300, height: 400 };
        assert_eq!(quiz_option_row_rect(&card, 0), Rect { x: 110, y: 236, width: 280, height: 28 });
        assert_eq!(quiz_option_row_rect(&card, 3), Rect { x: 110, y: 332, width: 280, height: 28 });
        for bad in [
            Rect { x: 0, y: 0, width: 20, height: 100 }, Rect { x: 0, y: 0, width: 0, height: 100 },
            Rect { x: 0, y: 0, width: 100, height: -1 }, Rect { x: i32::MAX, y: 0, width: 100, height: 100 },
            Rect { x: 0, y: i32::MAX, width: 100, height: 100 },
        ] {
            let row = quiz_option_row_rect(&bad, 0);
            assert!(row.width <= 0 || row.height <= 0, "bad card {bad:?} -> {row:?}");
        }
        assert_eq!(quiz_option_row_rect(&card, usize::MAX).width, 0);
        let zero = quiz_option_row_rect(&(Rect { x: 0, y: 0, width: 0, height: 10 }), 2);
        assert_eq!((zero.width, zero.height), (0, 0));
    }

    #[test]
    fn round108_scroll_and_opacity_reject_nonfinite_and_clamp_rangeless_values() {
        assert_eq!(scroll_delta_px(f32::NAN, 0.5, 50.0, 600), 0.0);
        assert_eq!(scroll_delta_px(0.5, f32::INFINITY, 50.0, 600), 0.0);
        assert_eq!(scroll_delta_px(0.25, 0.75, f32::MIN_POSITIVE, 600), 0.0);
        assert_eq!(scroll_delta_px(-f32::MAX, f32::MAX, 50.0, 600), 0.0);
        assert_eq!(scroll_delta_px(0.25, 0.75, 50.0, 600), 300.0);

        let base = patch_from_upsert(
            "op-bound".into(), Rect { x: 0, y: 0, width: 10, height: 10 },
            OverlayPatchKind::Text, "x".into(), None, None, None, None, None, None, None, None,
        );
        let mut v = base.clone(); v.opacity = Some(0.25); assert_eq!(effective_patch_opacity(&v), 0.25);
        let mut v = base.clone(); v.opacity = Some(-0.5); assert_eq!(effective_patch_opacity(&v), 0.0);
        let mut v = base.clone(); v.opacity = Some(1.5); assert_eq!(effective_patch_opacity(&v), 1.0);
        let mut v = base.clone(); v.opacity = Some(f32::NAN); assert_eq!(effective_patch_opacity(&v), 1.0);
        let mut v = base.clone(); v.opacity = Some(f32::INFINITY); assert_eq!(effective_patch_opacity(&v), 1.0);
        let mut v = base; v.opacity = Some(f32::NEG_INFINITY); assert_eq!(effective_patch_opacity(&v), 1.0);
    }

    #[test]
    fn round108_anchor_scaling_rejects_nonfinite_and_overflow() {
        use crate::protocol::{AnchorCoordinateSpace, AnchoredRect};
        let client = Rect { x: 100, y: 200, width: 1200, height: 800 };
        let mut anchor = PaintAnchor {
            hwnd: 42, rect: AnchoredRect { x: 0.5, y: 0.5, width: 0.25, height: 0.25 },
            coordinate_space: AnchorCoordinateSpace::ClientNormalized,
            scroll_x_ratio: None, scroll_y_ratio: None,
            document_key: None,
        };
        assert_eq!(resolve_anchor_screen_rect(&anchor, client, 0.0, 0.0), Rect { x: 700, y: 600, width: 300, height: 200 });
        anchor.rect.x = f32::NAN;
        assert_eq!(resolve_anchor_screen_rect(&anchor, client, 0.0, 0.0), Rect { x: 100, y: 200, width: 0, height: 0 });
        anchor.rect.x = 1.0; anchor.rect.y = 1.0; anchor.rect.width = 1e30;
        assert_eq!(resolve_anchor_screen_rect(&anchor, client, 0.0, 0.0).width, 0);
        anchor.rect.width = 0.25; anchor.rect.height = 0.25;
        assert_eq!(resolve_anchor_screen_rect(&anchor, client, f32::INFINITY, 0.0).width, 0);
        let mut px = anchor;
        px.coordinate_space = AnchorCoordinateSpace::ClientPixels;
        px.rect = AnchoredRect { x: i32::MAX as f32, y: 0.0, width: 1.0, height: 1.0 };
        assert_eq!(resolve_anchor_screen_rect(&px, client, 0.0, 0.0).width, 0);
    }

    #[test]
    fn rich_components_are_l1_only_and_plain_primitives_remain_l0_compatible() {
        let plain: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "plain", "rect": {"x": 0, "y": 0, "width": 20, "height": 20},
            "kind": "text", "content": "hello"
        })).unwrap();
        assert_eq!(l1_required_component_label(&plain), None);

        let quiz: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "quiz-1", "rect": {"x": 0, "y": 0, "width": 100, "height": 100},
            "kind": "quiz", "content": "", "quiz": {"question": "Q?", "options": [{"id": "a", "label": "A"}]}
        })).unwrap();
        assert_eq!(l1_required_component_label(&quiz), Some("quiz"));

        let diagram: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "diagram-1", "rect": {"x": 0, "y": 0, "width": 100, "height": 100},
            "kind": "diagram", "content": "", "diagram": {"format": "katex", "content": "x^2"}
        })).unwrap();
        assert_eq!(l1_required_component_label(&diagram), Some("diagram"));

        let figure: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "figure-1", "rect": {"x": 0, "y": 0, "width": 100, "height": 100},
            "kind": "text", "content": "", "figure": {"format": "katex", "content": "x^2"}
        })).unwrap();
        assert_eq!(l1_required_component_label(&figure), Some("figure"));

        let mut patches = Vec::new();
        apply_patch_operation(&mut patches, quiz);
        apply_patch_operation(&mut patches, diagram);
        assert_eq!(rich_component_label_for_patch(&patches[0]), Some("quiz"));
        assert_eq!(rich_component_label_for_patch(&patches[1]), Some("diagram"));
    }

    #[test]
    fn callout_cards_are_l1_owned_for_pointer_captured_drag() {
        let callout: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "draggable-card",
            "rect": {"x": 10, "y": 20, "width": 180, "height": 90},
            "kind": "callout", "content": "drag me",
            "semantics": {"role": "annotation", "interaction": "drag"}
        })).unwrap();
        assert_eq!(l1_required_component_label(&callout), Some("callout"));
        let mut patches = Vec::new();
        apply_patch_operation(&mut patches, callout);
        assert_eq!(rich_component_label_for_patch(&patches[0]), Some("callout"));
        let first = patches[0].clone();
        assert_eq!(first.kind, OverlayPatchKind::Callout);
    }

    #[test]
    fn direct_math_and_katex_kinds_are_l1_only_without_diagram_wrapper() {
        for (kind, label) in [("math", "math"), ("katex", "katex")] {
            let op: PaintOperation = serde_json::from_value(serde_json::json!({
                "op": "upsert", "id": format!("{kind}-1"),
                "rect": {"x": 0, "y": 0, "width": 100, "height": 100},
                "kind": kind, "content": "x^2"
            })).unwrap();
            assert_eq!(l1_required_component_label(&op), Some(label));
            let mut patches = Vec::new();
            apply_patch_operation(&mut patches, op);
            assert_eq!(rich_component_label_for_patch(&patches[0]), Some(label));
        }
        let diagram_without_content: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "diagram-no-content",
            "rect": {"x": 0, "y": 0, "width": 100, "height": 100},
            "kind": "diagram", "diagram": {"format": "katex", "content": "x^2"}
        })).unwrap();
        assert_eq!(l1_required_component_label(&diagram_without_content), Some("diagram"));
        let math_without_content: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "math-no-content",
            "rect": {"x": 0, "y": 0, "width": 100, "height": 100},
            "kind": "math"
        })).unwrap();
        assert_eq!(l1_required_component_label(&math_without_content), Some("math"));

        assert_eq!(overlay_capture_visible_from_env(None), false);
        assert_eq!(overlay_capture_visible_from_env(Some("")), false);
        assert_eq!(overlay_capture_visible_from_env(Some("0")), false);
        assert_eq!(overlay_capture_visible_from_env(Some("true")), true);
        assert_eq!(overlay_capture_visible_from_env(Some(" YES ")), true);
    }

    #[test]
    fn capture_visibility_startup_honors_persisted_settings_in_all_builds() {
        assert_eq!(overlay_capture_visible_startup(None, false), false);
        assert_eq!(overlay_capture_visible_startup(None, true), true);
        assert_eq!(overlay_capture_visible_startup(Some("0"), true), false);
        assert_eq!(overlay_capture_visible_startup(Some("true"), false), true);
        assert_eq!(overlay_capture_visible_startup(Some("garbage"), true), true);
    }

    #[test]
    fn a3_style_fields_are_optional_and_explicit_zero_radius_stays_sharp() {
        let op: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "styled-card",
            "rect": {"x": 0, "y": 0, "width": 200, "height": 100},
            "kind": "text", "content": "styled",
            "style": {
                "backgroundRgb": [12, 34, 56], "borderRadius": 0,
                "padding": 12, "lineHeight": 1.5, "letterSpacing": 0.5,
                "borderWidth": 2, "textAlign": "justify"
            }
        })).unwrap();
        let mut patches = Vec::new();
        apply_patch_operation(&mut patches, op);
        let patch = &patches[0];
        let style = patch.style.as_ref().expect("style survives decode");
        assert_eq!(style.border_radius, Some(0.0));
        assert_eq!(style.padding, Some(12.0));
        assert_eq!(style.line_height, Some(1.5));
        assert_eq!(style.letter_spacing, Some(0.5));
        assert_eq!(style.border_width, Some(2.0));
        assert_eq!(style.text_align.as_deref(), Some("justify"));
        assert_eq!(patch_corner_radius(patch, 200, 100), 0.0);
        assert_eq!(patch_padding(patch), 12);
        assert_eq!(patch_border_width(patch, 200, 100), 2);
        let text_style = patch_text_style(patch);
        assert_eq!(text_style.line_height, Some(1.5));
        assert_eq!(text_style.letter_spacing, Some(0.5));
        assert_eq!(text_style.text_align, Some("justify"));
        let text_rect = patch_text_rect(RECT { left: 0, top: 0, right: 200, bottom: 100 }, 12).unwrap();
        assert_eq!((text_rect.left, text_rect.top, text_rect.right, text_rect.bottom), (12, 12, 188, 88));

        let legacy: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "legacy-card",
            "rect": {"x": 0, "y": 0, "width": 200, "height": 100},
            "kind": "text", "content": "legacy",
            "style": {"backgroundRgb": [12, 34, 56]}
        })).unwrap();
        let mut legacy_patches = Vec::new();
        apply_patch_operation(&mut legacy_patches, legacy);
        let legacy_patch = &legacy_patches[0];
        assert_eq!(patch_corner_radius(legacy_patch, 200, 100), 24.0);
        assert_eq!(patch_padding(legacy_patch), 0);
        assert_eq!(patch_border_width(legacy_patch, 200, 100), 0);
        let legacy_style = legacy_patch.style.as_ref().unwrap();
        assert_eq!(legacy_style.border_radius, None);
        assert_eq!(legacy_style.padding, None);
        assert_eq!(legacy_style.text_align, None);
    }

    #[test]
    fn a1_document_scoped_anchor_resolution_uses_apply_anchor_offset_math() {
        use crate::protocol::{AnchorCoordinateSpace, AnchoredRect};
        let make_anchor = |document_key: Option<&str>| PaintAnchor {
            hwnd: 42,
            rect: AnchoredRect { x: 20.0, y: 30.0, width: 40.0, height: 20.0 },
            coordinate_space: AnchorCoordinateSpace::ClientPixels,
            scroll_x_ratio: None, scroll_y_ratio: None,
            document_key: document_key.map(str::to_string),
        };
        let client = Rect { x: 200, y: 100, width: 500, height: 300 };
        let scoped = resolve_anchor_screen_rect(&make_anchor(Some("doc:a")), client, 5.0, 7.0);
        let legacy = resolve_anchor_screen_rect(&make_anchor(None), client, 5.0, 7.0);
        assert_eq!(scoped, Rect { x: 215, y: 123, width: 40, height: 20 });
        assert_eq!(legacy, scoped, "unscoped path keeps identical translation semantics");
    }

    #[test]
    fn a1_anchor_lifecycle_hides_restores_tabs_and_clears_closed_windows() {
        use crate::protocol::{AnchorCoordinateSpace, AnchoredRect};
        let anchor = |doc: &str| PaintAnchor {
            hwnd: 0x1234,
            rect: AnchoredRect { x: 10.0, y: 20.0, width: 30.0, height: 20.0 },
            coordinate_space: AnchorCoordinateSpace::ClientPixels,
            scroll_x_ratio: None, scroll_y_ratio: None,
            document_key: Some(doc.to_string()),
        };
        let a = drag_test_patch("doc-a", Rect { x: 10, y: 20, width: 30, height: 20 }, Some(anchor("doc:a")));
        let b = drag_test_patch("doc-b", Rect { x: 10, y: 20, width: 30, height: 20 }, Some(anchor("doc:b")));
        let legacy = drag_test_patch("legacy", Rect { x: 10, y: 20, width: 30, height: 20 }, None);
        let keys = document_scoped_anchor_keys(&[a.clone(), b.clone(), legacy.clone()]);
        assert_eq!(keys.len(), 2);
        let key_a = document_scoped_anchor_key(&a).unwrap();
        let key_b = document_scoped_anchor_key(&b).unwrap();
        let mut lifecycle = AnchorLifecycle::new();
        let visible = reconcile_anchor_lifecycle(&mut lifecycle, &keys, &[(0x1234, true, Some("doc:a".to_string()))]);
        assert!(visible.contains(&key_a)); assert!(!visible.contains(&key_b));
        let mut pass = vec![a.clone(), b.clone(), legacy.clone()];
        retain_anchor_visible_patches(&mut pass, &visible);
        assert_eq!(pass.iter().map(|patch| patch.id.as_str()).collect::<Vec<_>>(), vec!["doc-a", "legacy"]);
        let visible = reconcile_anchor_lifecycle(&mut lifecycle, &keys, &[(0x1234, true, Some("doc:b".to_string()))]);
        assert!(visible.contains(&key_b)); assert!(!visible.contains(&key_a));
        let visible = reconcile_anchor_lifecycle(&mut lifecycle, &keys, &[(0x1234, true, Some("doc:a".to_string()))]);
        assert!(visible.contains(&key_a)); assert!(!visible.contains(&key_b));
        let visible = reconcile_anchor_lifecycle(&mut lifecycle, &keys, &[(0x1234, false, None)]);
        assert!(visible.is_empty());
        assert_eq!(lifecycle.state(&key_a), None, "window close clears the anchor lifecycle");
        assert_eq!(lifecycle.state(&key_b), None);
        let mut pass = vec![a, b, legacy];
        retain_anchor_visible_patches(&mut pass, &visible);
        assert_eq!(pass.iter().map(|patch| patch.id.as_str()).collect::<Vec<_>>(), vec!["legacy"], "legacy anchors are unaffected when scoped windows close");
    }

    #[cfg(windows)]
    #[test]
    fn rich_component_gate_reports_host_unavailable_path_and_reason_instead_of_falling_back() {
        let quiz: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "quiz-gate", "rect": {"x": 0, "y": 0, "width": 100, "height": 100},
            "kind": "quiz", "content": "", "quiz": {"question": "Q?", "options": []}
        })).unwrap();
        crate::webview2_layer::debug_set_live(Some(false));
        let message = l1_rich_component_gate_error(&quiz).expect("not live must fail loudly");
        assert!(message.contains("quiz"), "{message}");
        assert!(message.contains("assets") && message.contains("l1-host"), "{message}");
        assert!(message.contains("missing") || message.contains("PAGE_READY") || message.contains("not ready"), "{message}");
        crate::webview2_layer::debug_set_live(Some(true));
        assert_eq!(l1_rich_component_gate_error(&quiz), None, "live host owns rich components");
        crate::webview2_layer::debug_set_live(None);

        let text: PaintOperation = serde_json::from_value(serde_json::json!({
            "op": "upsert", "id": "plain-gate", "rect": {"x": 0, "y": 0, "width": 20, "height": 20},
            "kind": "text", "content": "hello"
        })).unwrap();
        crate::webview2_layer::debug_set_live(Some(false));
        assert_eq!(l1_rich_component_gate_error(&text), None, "plain L0 primitives stay allowed");
        crate::webview2_layer::debug_set_live(None);
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, AtomicU64, Ordering};
    use std::sync::{mpsc, Arc, Mutex};
    use std::thread::JoinHandle;
    use std::time::Duration;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        BeginPaint, ClientToScreen, CombineRgn, CreateRectRgn, DeleteObject, EndPaint,
        GetDeviceCaps, SetWindowRgn, HRGN, LOGPIXELSY, PAINTSTRUCT, RGN_OR,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
    use windows::Win32::UI::HiDpi::{
        GetDpiForWindow, SetProcessDpiAwarenessContext,
        DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetAncestor,
        GetClientRect, GetCursor, GetForegroundWindow, GetMessageW, PeekMessageW, PM_REMOVE, GetSystemMetrics, GetTopWindow, GetWindow,
        GetWindowRect, IsIconic, IsWindowVisible, PostThreadMessageW,
        RegisterClassW, SetProcessDPIAware, SetWindowDisplayAffinity,
        GetWindowLongPtrW, LoadCursorW, SetCursor, SetWindowLongPtrW, SetWindowPos, ShowWindow, TranslateMessage, CREATESTRUCTW,
        IDC_APPSTARTING, IDC_ARROW, IDC_WAIT, WM_NCHITTEST, WM_SETCURSOR,
        EVENT_OBJECT_DESTROY, EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_NAMECHANGE, EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZEEND,
        EVENT_SYSTEM_MINIMIZESTART, GA_ROOT, GWLP_USERDATA, GW_HWNDNEXT, HWND_TOPMOST, MSG,
        SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
        SM_YVIRTUALSCREEN, SWP_NOACTIVATE, SWP_NOZORDER, SW_SHOWNOACTIVATE, WDA_EXCLUDEFROMCAPTURE, WDA_NONE,
        GWL_EXSTYLE, WS_EX_TRANSPARENT,
        WINDOW_EX_STYLE, WINDOW_STYLE, WINEVENT_OUTOFCONTEXT, WM_APP, WM_DESTROY, WM_NCCREATE,
        WM_DISPLAYCHANGE, WM_PAINT, WM_TIMER, WNDCLASSW, SetTimer, KillTimer,
    };

    const WM_NEWTYPE_COMMAND: u32 = WM_APP + 41;
    const WM_NEWTYPE_REGION: u32 = WM_APP + 42;
    /// Low-frequency recheck while document-scoped anchors exist: asynchronous UIA
    /// document identity refreshes are throttled and do not post a WinEvent on arrival.
    const ANCHOR_RECHECK_TIMER_ID: usize = 0x4E41;
    /// #374 P-3: one-shot timer after the awakening wave's longest opacity curve
    /// (plus a frame of settle) to drop its temporary window region.
    const AWAKENING_WAVE_TIMER_ID: usize = 0x4E42;
    static OVERLAY_THREAD_ID: AtomicU32 = AtomicU32::new(0);
    /// Round86: our own overlay window must never feed its WinEvent stream back
    /// into WM_NEWTYPE_REGION. SetWindowRgn emits EVENT_OBJECT_LOCATIONCHANGE for
    /// that hwnd; accepting it caused an unbounded refresh -> SetWindowRgn loop
    /// (~800-1500 region rebuilds/sec, ~90% one core on an idle desktop).
    static OVERLAY_HWND: AtomicIsize = AtomicIsize::new(0);
    /// Fail-closed capture visibility. WDA_EXCLUDEFROMCAPTURE unless explicitly toggled.
    static OVERLAY_CAPTURE_VISIBLE: AtomicBool = AtomicBool::new(false);
    pub fn overlay_capture_visible() -> bool { OVERLAY_CAPTURE_VISIBLE.load(Ordering::SeqCst) }
    /// #374 P-3: true between a successful awakening trigger and its dissolve /
    /// compositor-duration expiry. The low-level input hook reads this hint so
    /// it only sends a nack dissolve while a wave may actually be on screen.
    static AWAKENING_WAVE_ACTIVE: AtomicBool = AtomicBool::new(false);
    pub fn awakening_wave_active() -> bool { AWAKENING_WAVE_ACTIVE.load(Ordering::SeqCst) }

    // Round86 opt-in overlay-repaint diagnostics (NEWTYPE_OVERLAY_DIAG=1).
    static DIAG_EVENT_FOREGROUND: AtomicU64 = AtomicU64::new(0);
    static DIAG_EVENT_LOCATION: AtomicU64 = AtomicU64::new(0);
    static DIAG_EVENT_MINIMIZE: AtomicU64 = AtomicU64::new(0);
    static DIAG_EVENT_OTHER: AtomicU64 = AtomicU64::new(0);
    static DIAG_REPAINT_REQUESTS: AtomicU64 = AtomicU64::new(0);
    static DIAG_REGION_REFRESHES: AtomicU64 = AtomicU64::new(0);
    static DIAG_EVENT_SAMPLES: AtomicU64 = AtomicU64::new(0);
    static DIAG_LAST_LOG_MS: AtomicU64 = AtomicU64::new(0);

    fn overlay_diag_enabled() -> bool {
        std::env::var_os("NEWTYPE_OVERLAY_DIAG").is_some()
    }

    /// #374 P-3: the awakening wave paints outside patch/ink geometry, so the
    /// overlay's hard SetWindowRgn clip must include this square while the wave
    /// is composited. Cleared on input.nack dissolve and at duration expiry.
    #[derive(Clone, Copy, Debug, PartialEq)]
    struct AwakeningRegion {
        center_x: f32,
        center_y: f32,
        radius_px: f32,
        expires_at_ms: u64,
    }

    struct OverlayWindowState {
        patches: Mutex<Vec<OverlayPatch>>,
        /// Document-scoped anchor lifecycle (issue #323 A1): scoped patches are hidden by
        /// tab/document changes and cleared on window close; unscoped anchors are untouched.
        anchor_lifecycle: Mutex<AnchorLifecycle>,
        // Persistent full-virtual-screen backbuffer for atomic UpdateLayeredWindow presents.
        // Color-keyed layered windows repaint-composite continuously, so rasterizing directly
        // in WM_PAINT visibly flickers (black key flash between frames); composing offscreen
        // and presenting atomically eliminates it.
        backbuffer: Mutex<Option<OverlayBackbuffer>>,
        /// Monotonic per-patch content version (issue #108): bumped whenever a paint
        /// operation mutates a patch so the DComp content key never has to clone and
        /// JSON-serialize the whole patch (or hash multi-megabyte image buffers) per frame.
        content_versions: Mutex<std::collections::HashMap<String, u64>>,
        next_content_version: AtomicU64,
        /// Round53 (#129) Shadow-only aggregation of the Round51 route plan.
        /// Never drives the backend or changes flip-swapchain drawing.
        virtual_tile_route_totals: Mutex<VirtualTileRoutePlanTotals>,
        /// #374 P-3: temporary DComp awakening-wave window-region bounds.
        awakening_region: Mutex<Option<AwakeningRegion>>,
    }

    struct OverlayBackbuffer {
        memdc: windows::Win32::Graphics::Gdi::HDC,
        bitmap: windows::Win32::Graphics::Gdi::HBITMAP,
        width: i32,
        height: i32,
        bits: *mut core::ffi::c_void,
    }

    unsafe impl Send for OverlayBackbuffer {}

    impl Drop for OverlayBackbuffer {
        fn drop(&mut self) {
            unsafe {
                let _ = windows::Win32::Graphics::Gdi::DeleteObject(self.bitmap.into());
                let _ = windows::Win32::Graphics::Gdi::DeleteDC(self.memdc);
            }
        }
    }

    fn ensure_backbuffer(
        state: &OverlayWindowState,
        width: i32,
        height: i32,
    ) -> bool {
        use windows::Win32::Graphics::Gdi::{
            BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CreateCompatibleDC, CreateDIBSection,
            DIB_RGB_COLORS, SelectObject,
        };
        let mut slot = match state.backbuffer.lock() {
            Ok(slot) => slot,
            Err(_) => return false,
        };
        if let Some(existing) = slot.as_ref() {
            if existing.width == width && existing.height == height {
                return true;
            }
            *slot = None;
        }
        unsafe {
            let memdc = CreateCompatibleDC(None);
            if memdc.is_invalid() {
                return false;
            }
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    // Negative height keeps the buffer top-down like the screen.
                    biHeight: -height,
                    biPlanes: 1,
                    // 32bpp premultiplied-alpha compositing target. All patch rasterization
                    // happens in software (see composite_patch) so per-pixel alpha is exact:
                    // translucent glints, antialiased text and pure-black pixels all composite
                    // correctly, which the retired 24bpp color-key path could never express.
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
            let bitmap = match CreateDIBSection(Some(memdc), &info, DIB_RGB_COLORS, &mut bits, None, 0) {
                Ok(bitmap) => bitmap,
                Err(_) => {
                    let _ = windows::Win32::Graphics::Gdi::DeleteDC(memdc);
                    return false;
                }
            };
            if bitmap.is_invalid() || bits.is_null() {
                let _ = windows::Win32::Graphics::Gdi::DeleteDC(memdc);
                return false;
            }
            SelectObject(memdc, bitmap.into());
            *slot = Some(OverlayBackbuffer {
                memdc,
                bitmap,
                width,
                height,
                bits,
            });
        }
        true
    }


    // ---------------------------------------------------------------------
    // Premultiplied-alpha software compositor.
    //
    // Pixel memory layout of the top-down 32bpp DIB: bytes [B, G, R, A] per pixel,
    // row stride width*4. Every patch is rasterized as coverage x color and blended
    // with the standard premultiplied "over" operator, so translucent ink, pure black
    // text and antialiased edges all survive composition — unlike color keying.
    // ---------------------------------------------------------------------

    #[inline]
    fn blend_over(dst: *mut u8, src_bgra: [u8; 4]) {
        // dst/src are premultiplied BGRA byte planes (B,G,R,A order in memory).
        let sa = src_bgra[3] as u32;
        if sa == 0 {
            return;
        }
        let inv = 255 - sa;
        for (ch, &s) in src_bgra.iter().take(3).enumerate() {
            let d = unsafe { *dst.add(ch) } as u32;
            let s = s as u32;
            unsafe { *dst.add(ch) = (s + (d * inv + 127) / 255).min(255) as u8 };
        }
        let da = unsafe { *dst.add(3) } as u32;
        unsafe { *dst.add(3) = (sa + (da * inv + 127) / 255).min(255) as u8 };
    }

    /// Edges matching the sharp/rounded mask without introducing a new D2D stroke API:
    /// integer CPU fallback draws four filled bands; D2D paths use their frame primitive.
    fn draw_cpu_border(surface: &mut FrameSurface, rect: RECT, width: i32, rgb: [u8; 3], alpha: f32) {
        if width <= 0 { return; }
        let x0 = width.min((rect.right - rect.left).max(0) / 2);
        let y0 = width.min((rect.bottom - rect.top).max(0) / 2);
        if x0 <= 0 || y0 <= 0 { return; }
        surface.fill_span(rect.left, rect.top, rect.right, rect.top + y0, rgb, alpha);
        surface.fill_span(rect.left, rect.bottom - y0, rect.right, rect.bottom, rgb, alpha);
        surface.fill_span(rect.left, rect.top, rect.left + x0, rect.bottom, rgb, alpha);
        surface.fill_span(rect.right - x0, rect.top, rect.right, rect.bottom, rgb, alpha);
    }

    struct FrameSurface {
        bits: *mut u8,
        width: i32,
        height: i32,
    }

    impl FrameSurface {
        #[inline]
        fn put(&mut self, x: i32, y: i32, color: [u8; 3], coverage: f32) {
            if x < 0 || y < 0 || x >= self.width || y >= self.height || coverage <= 0.0 {
                return;
            }
            let coverage = coverage.min(1.0);
            let alpha = (coverage * 255.0).round() as u32;
            // premultiply the accent color by coverage
            let src = [
                ((color[0] as u32 * alpha + 127) / 255) as u8,
                ((color[1] as u32 * alpha + 127) / 255) as u8,
                ((color[2] as u32 * alpha + 127) / 255) as u8,
                alpha.min(255) as u8,
            ];
            unsafe {
                let offset = (y * self.width + x) as usize * 4;
                let dst = self.bits.add(offset);
                // memory order is B,G,R,A; our color is RGB — write reversed.
                blend_over(dst, [src[2], src[1], src[0], src[3]]);
            }
        }

        fn fill_span(&mut self, x0: i32, y0: i32, x1: i32, y1: i32, color: [u8; 3], alpha: f32) {
            let (cx0, cy0) = (x0.max(0), y0.max(0));
            let (cx1, cy1) = (x1.min(self.width), y1.min(self.height));
            for y in cy0..cy1 {
                for x in cx0..cx1 {
                    self.put(x, y, color, alpha);
                }
            }
        }

        fn bresenham(&mut self, mut x0: i32, mut y0: i32, x1: i32, y1: i32, color: [u8; 3], alpha: f32) {
            let dx = (x1 - x0).abs();
            let dy = -(y1 - y0).abs();
            let sx = if x0 < x1 { 1 } else { -1 };
            let sy = if y0 < y1 { 1 } else { -1 };
            let mut err = dx + dy;
            loop {
                self.put(x0, y0, color, alpha);
                if x0 == x1 && y0 == y1 {
                    break;
                }
                let e2 = 2 * err;
                if e2 >= dy {
                    err += dy;
                    x0 += sx;
                }
                if e2 <= dx {
                    err += dx;
                    y0 += sy;
                }
            }
        }

        /// Rounded-rect coverage with a 1px linear antialiasing ramp, using the classic
        /// signed-distance-to-rounded-box field. Filled with uniform color (the GDI
        /// RoundRect it replaces also used a single brush+pen color).
        fn rounded_rect(&mut self, rect: &RECT, radius: i32, color: [u8; 3], alpha: f32) {
            let w = (rect.right - rect.left) as f32;
            let h = (rect.bottom - rect.top) as f32;
            if w <= 0.0 || h <= 0.0 {
                return;
            }
            let r = radius as f32;
            let cx = rect.left as f32 + w / 2.0;
            let cy = rect.top as f32 + h / 2.0;
            let bx = w / 2.0 - r;
            let by = h / 2.0 - r;
            let x0 = rect.left - 1;
            let y0 = rect.top - 1;
            let x1 = rect.right + 1;
            let y1 = rect.bottom + 1;
            for y in y0.max(0)..y1.min(self.height) {
                for x in x0.max(0)..x1.min(self.width) {
                    let px = x as f32 + 0.5 - cx;
                    let py = y as f32 + 0.5 - cy;
                    let qx = px.abs() - bx;
                    let qy = py.abs() - by;
                    let ax = qx.max(0.0);
                    let ay = qy.max(0.0);
                    let outside = (ax * ax + ay * ay).sqrt() + qx.max(qy).min(0.0) - r;
                    // negative inside; coverage ramps across 1px at the boundary
                    let coverage = (0.5 - outside).clamp(0.0, 1.0) * alpha;
                    if coverage > 0.0 {
                        self.put(x, y, color, coverage);
                    }
                }
            }
        }
    }

    fn patch_colors(patch: &OverlayPatch) -> ([u8; 3], [u8; 3], [u8; 3]) {
        let fallback = match patch.kind {
            OverlayPatchKind::Text => [255, 0, 0],
            OverlayPatchKind::Callout => [255, 170, 0],
            OverlayPatchKind::Outline => [0, 170, 255],
            OverlayPatchKind::ImagePatch => [255, 0, 170],
            OverlayPatchKind::Glint => [255, 235, 80],
            OverlayPatchKind::Quiz => [120, 200, 255],
            OverlayPatchKind::Diagram => [180, 160, 255],
            OverlayPatchKind::Math | OverlayPatchKind::Katex => [180, 160, 255],
        };
        let style = patch.style.as_ref();
        let accent = style.and_then(|st| st.accent_rgb).unwrap_or(fallback);
        // Cards default to a dark translucent surface: painting the accent color as the
        // background floods the screen with saturated opaque rectangles that violate the
        // background-integration requirement. The accent is for edges/highlights.
        let background_fallback = match patch.kind {
            OverlayPatchKind::Quiz | OverlayPatchKind::Diagram | OverlayPatchKind::Math | OverlayPatchKind::Katex => [22, 26, 34],
            _ => fallback,
        };
        let background = style.and_then(|st| st.background_rgb).unwrap_or(background_fallback);
        let text = style.and_then(|st| st.text_rgb).unwrap_or([255, 255, 255]);
        (accent, background, text)
    }

    fn composite_patch(
        surface: &mut FrameSurface,
        patch: &OverlayPatch,
        origin_x: i32,
        origin_y: i32,
    ) {
        // Rich components are L1-only; a host outage must not fake a degraded drawing.
        if rich_component_label_for_patch(patch).is_some() { return; }
        let patch_rect = resolved_patch_rect(patch);
        let rect = RECT {
            left: patch_rect.x - origin_x,
            top: patch_rect.y - origin_y,
            right: patch_rect.x - origin_x + patch_rect.width,
            bottom: patch_rect.y - origin_y + patch_rect.height,
        };
        let (accent, background, text_color) = patch_colors(patch);
        let opacity = effective_patch_opacity(patch);
        if opacity <= 0.0 {
            return;
        }
        if let Some(target) = patch.leader_to {
            if let Some((target_x, target_y)) = resolved_leader_point(patch, target) {
                let start_x = patch_rect.x + patch_rect.width / 2 - origin_x;
                let start_y = patch_rect.y + patch_rect.height / 2 - origin_y;
                surface.bresenham(start_x, start_y, target_x - origin_x, target_y - origin_y, accent, opacity);
            }
        }
        match patch.kind {
            OverlayPatchKind::Outline | OverlayPatchKind::Glint => {
                // 1px frame borders, matching the retired GDI FrameRect geometry exactly.
                surface.fill_span(rect.left, rect.top, rect.right, rect.top + 1, accent, opacity);
                surface.fill_span(rect.left, rect.bottom - 1, rect.right, rect.bottom, accent, opacity);
                surface.fill_span(rect.left, rect.top, rect.left + 1, rect.bottom, accent, opacity);
                surface.fill_span(rect.right - 1, rect.top, rect.right, rect.bottom, accent, opacity);
                if patch.kind == OverlayPatchKind::Glint
                    && rect.right - rect.left > 8
                    && rect.bottom - rect.top > 8
                {
                    let inner = RECT {
                        left: rect.left + 3,
                        top: rect.top + 3,
                        right: rect.right - 3,
                        bottom: rect.bottom - 3,
                    };
                    surface.fill_span(inner.left, inner.top, inner.right, inner.top + 1, accent, opacity);
                    surface.fill_span(inner.left, inner.bottom - 1, inner.right, inner.bottom, accent, opacity);
                    surface.fill_span(inner.left, inner.top, inner.left + 1, inner.bottom, accent, opacity);
                    surface.fill_span(inner.right - 1, inner.top, inner.right, inner.bottom, accent, opacity);
                }
            }
            OverlayPatchKind::Text | OverlayPatchKind::Callout => {
                // Frameless ink by default (issue #108): an unstyled Text/Callout must not
                // paint a saturated red/orange solid box over the user's screen. Only an
                // explicit background_rgb opts into a filled card.
                if patch.style.as_ref().and_then(|st| st.background_rgb).is_some() {
                    let radius = patch_corner_radius(patch, rect.right - rect.left, rect.bottom - rect.top).round() as i32;
                    surface.rounded_rect(&rect, radius, background, opacity);
                }
                let border_width = patch_border_width(patch, rect.right - rect.left, rect.bottom - rect.top);
                if border_width > 0 { draw_cpu_border(surface, rect, border_width, accent, opacity); }
                // Text coverage comes from a GDI-rendered white-on-black scratch mask so
                // font antialiasing is preserved; see composite_text_mask.
                if !patch.content.is_empty() {
                    if let Some(text_rect) = patch_text_rect(rect, patch_padding(patch)) {
                        composite_text_mask(surface, patch, &text_rect, text_color, opacity);
                    }
                }
            }
            OverlayPatchKind::Quiz | OverlayPatchKind::Diagram | OverlayPatchKind::Math | OverlayPatchKind::Katex => {
                let radius = patch_corner_radius(patch, rect.right - rect.left, rect.bottom - rect.top).round() as i32;
                surface.rounded_rect(&rect, radius, background, opacity);
                // Text coverage comes from a GDI-rendered white-on-black scratch mask so
                // font antialiasing is preserved; see composite_text_mask.
                if !patch.content.is_empty() {
                    composite_text_mask(surface, patch, &rect, text_color, opacity);
                }
            }
            OverlayPatchKind::ImagePatch => {
                if let Some(payload) = &patch.image_pixels {
                    composite_image(surface, &rect, payload, opacity);
                } else {
                    let radius = patch_corner_radius(patch, rect.right - rect.left, rect.bottom - rect.top).round() as i32;
                    surface.rounded_rect(&rect, radius, background, opacity);
                }
            }
        }
    }

    fn composite_image(surface: &mut FrameSurface, rect: &RECT, payload: &crate::protocol::ImagePayload, opacity: f32) {
        let dst_w = (rect.right - rect.left).max(1);
        let dst_h = (rect.bottom - rect.top).max(1);
        let src_w = payload.width as i32;
        let src_h = payload.height as i32;
        if src_w <= 0 || src_h <= 0 {
            return;
        }
        for y in 0..dst_h {
            let sy = (y * src_h / dst_h).min(src_h - 1);
            for x in 0..dst_w {
                let sx = (x * src_w / dst_w).min(src_w - 1);
                let src_idx = ((sy * src_w + sx) * 4) as usize;
                if src_idx + 3 >= payload.bgra.len() {
                    continue;
                }
                let b = payload.bgra[src_idx];
                let g = payload.bgra[src_idx + 1];
                let r = payload.bgra[src_idx + 2];
                let a = payload.bgra[src_idx + 3];
                let coverage = (a as f32 / 255.0) * opacity;
                surface.put(rect.left + x, rect.top + y, [r, g, b], coverage);
            }
        }
    }

    /// Renders the patch text into a temporary white-on-black GDI scratch and transfers
    /// it as premultiplied colored coverage. This keeps full font antialiasing while the
    /// rest of the frame is composited in software.
    fn composite_text_mask(
        surface: &mut FrameSurface,
        patch: &OverlayPatch,
        rect: &RECT,
        text_color: [u8; 3],
        opacity: f32,
    ) {
        composite_text_mask_text(surface, &patch.content, rect, text_color, opacity);
    }

    /// Text-mask rasterizer for callers without an OverlayPatch (TSF candidate
    /// rows): same antialiased GDI mask path as normal patch text.
    fn composite_text_mask_text(
        surface: &mut FrameSurface,
        text: &str,
        rect: &RECT,
        text_color: [u8; 3],
        opacity: f32,
    ) {
        use windows::Win32::Graphics::Gdi::{
            CreateCompatibleBitmap, CreateCompatibleDC, CreateSolidBrush, DeleteDC,
            DeleteObject, FillRect, SelectObject, SetBkMode, SetTextColor, TextOutW, HBRUSH,
            TRANSPARENT,
        };
        use windows::Win32::Foundation::COLORREF;
        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        if w <= 2 || h <= 2 || w > 4096 || h > 4096 {
            return;
        }
        unsafe {
            let memdc = CreateCompatibleDC(None);
            if memdc.is_invalid() {
                return;
            }
            let screen_dc = surface_screen_dc();
            let bitmap = CreateCompatibleBitmap(screen_dc, w, h);
            release_screen_dc(screen_dc);
            if bitmap.is_invalid() {
                let _ = DeleteDC(memdc);
                return;
            }
            let old = SelectObject(memdc, bitmap.into());
            // blacken the scratch
            let black = CreateSolidBrush(COLORREF(0));
            let full = RECT { left: 0, top: 0, right: w, bottom: h };
            FillRect(memdc, &full, HBRUSH(black.0));
            let _ = DeleteObject(black.into());
            SetBkMode(memdc, TRANSPARENT);
            SetTextColor(memdc, COLORREF(0x00ff_ffff));
            let text: Vec<u16> = text.encode_utf16().collect();
            let inset_x = (w / 12).clamp(6, 14);
            let inset_y = (h / 8).clamp(4, 10);
            let _ = TextOutW(memdc, inset_x, inset_y, &text);
            // copy scratch back out of the dc so it can be read; GDI bitmap memory is not
            // directly accessible for CreateCompatibleBitmap, so BitBlt into the frame DC
            // is not an option — instead read pixels with GetDIBits below.
            let _ = SelectObject(memdc, old);
            read_text_mask(memdc, bitmap, w, h, |mx, my, coverage| {
                if coverage > 0.0 {
                    surface.put(rect.left + mx, rect.top + my, text_color, coverage * opacity);
                }
            });
            let _ = DeleteObject(bitmap.into());
            let _ = DeleteDC(memdc);
        }
    }

    /// Short-lived screen DC for compatible bitmap creation; callers must release it.
    fn surface_screen_dc() -> windows::Win32::Graphics::Gdi::HDC {
        unsafe { windows::Win32::Graphics::Gdi::GetDC(None) }
    }

    fn release_screen_dc(hdc: windows::Win32::Graphics::Gdi::HDC) {
        unsafe {
            windows::Win32::Graphics::Gdi::ReleaseDC(None, hdc);
        }
    }

    fn read_text_mask<F: FnMut(i32, i32, f32)>(
        memdc: windows::Win32::Graphics::Gdi::HDC,
        bitmap: windows::Win32::Graphics::Gdi::HBITMAP,
        w: i32,
        h: i32,
        mut emit: F,
    ) {
        use windows::Win32::Graphics::Gdi::{
            GetDIBits, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        };
        let stride = ((w * 3 + 3) / 4) * 4;
        let mut buf = vec![0u8; (stride * h) as usize];
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h, // top-down
                biPlanes: 1,
                biBitCount: 24,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        unsafe {
            let lines = GetDIBits(
                memdc,
                bitmap,
                0,
                h as u32,
                Some(buf.as_mut_ptr().cast()),
                &mut info,
                DIB_RGB_COLORS,
            );
            if lines == 0 {
                return;
            }
        }
        for y in 0..h {
            for x in 0..w {
                let idx = (y * stride + x * 3) as usize;
                let intensity = buf[idx].max(buf[idx + 1]).max(buf[idx + 2]);
                if intensity > 0 {
                    emit(x, y, intensity as f32 / 255.0);
                }
            }
        }
    }

    /// TSF candidate typography routes through the shared per-DPI
    /// `TextFormatCache::style_key` -> a distinct `TextFormatKey` per (size, weight),
    /// so a selected row never reuses the normal-weight DirectWrite format.
    fn candidate_draw_text_style(
        size_dips: f32,
        weight: u32,
    ) -> crate::text_format_cache::TextStyleOverride<'static> {
        crate::text_format_cache::TextStyleOverride {
            size_dips: Some(size_dips),
            weight: Some(weight),
            italic: None,
            family: None,
            line_height: None,
            letter_spacing: None,
            text_align: None,
        }
    }

    /// Union dirty rect (swapchain/client pixels) for a candidate plan: the DComp
    /// main surface re-presents only this area; no plan means no main surface work.
    fn candidate_ink_dirty_rect(plan: &crate::spatial_ink::CandidateInkPlan) -> RECT {
        let mut left = i32::MAX;
        let mut top = i32::MAX;
        let mut right = i32::MIN;
        let mut bottom = i32::MIN;
        for draw in &plan.draws {
            let rect = draw.rect();
            left = left.min(rect.left);
            top = top.min(rect.top);
            right = right.max(rect.right);
            bottom = bottom.max(rect.bottom);
        }
        if left >= right || top >= bottom {
            return RECT::default();
        }
        RECT {
            left: left.saturating_sub(2),
            top: top.saturating_sub(2),
            right: right.saturating_add(2),
            bottom: bottom.saturating_add(2),
        }
    }

    /// L0 hardware (layered Direct2D fallback) candidate draw path. Frameless by
    /// construction: a soft selected-row wash plus text; no card background, no
    /// border/stroke, no focus or cursor call.
    fn draw_candidate_ink_d2d(
        painter: &crate::overlay_d2d::D2dPainter,
        plan: &crate::spatial_ink::CandidateInkPlan,
    ) {
        use crate::overlay_d2d::rectf_pub;
        use crate::spatial_ink::CandidateInkDraw;
        for draw in &plan.draws {
            match draw {
                CandidateInkDraw::Highlight { rect, rgb, alpha, radius } => {
                    painter.rounded_fill(
                        rectf_pub(rect.left, rect.top, rect.right, rect.bottom),
                        *radius,
                        *rgb,
                        *alpha,
                    );
                }
                CandidateInkDraw::Text { rect, text, rgb, alpha, size_dips, weight } => {
                    painter.text_with_streaming_style(
                        text,
                        rectf_pub(rect.left, rect.top, rect.right, rect.bottom),
                        *rgb,
                        *alpha,
                        false,
                        candidate_draw_text_style(*size_dips, *weight),
                    );
                }
            }
        }
    }

    /// L0 primary DirectComposition main-surface candidate draw path.
    fn draw_candidate_ink_dcomp(
        pipeline: &crate::overlay_dcomp::DcompPipeline,
        plan: &crate::spatial_ink::CandidateInkPlan,
    ) {
        use crate::overlay_dcomp::rectf;
        use crate::spatial_ink::CandidateInkDraw;
        for draw in &plan.draws {
            match draw {
                CandidateInkDraw::Highlight { rect, rgb, alpha, radius } => {
                    pipeline.rounded_fill(
                        rectf(rect.left, rect.top, rect.right, rect.bottom),
                        *radius,
                        *rgb,
                        *alpha,
                    );
                }
                CandidateInkDraw::Text { rect, text, rgb, alpha, size_dips, weight } => {
                    pipeline.text_with_streaming_style(
                        text,
                        rectf(rect.left, rect.top, rect.right, rect.bottom),
                        *rgb,
                        *alpha,
                        false,
                        candidate_draw_text_style(*size_dips, *weight),
                    );
                }
            }
        }
    }

    /// Software-fallback candidate draw path (mirrors composite_patch's CPU
    /// text mask + rounded wash so the layered fallback never loses candidates).
    fn draw_candidate_ink_cpu(
        surface: &mut FrameSurface,
        plan: &crate::spatial_ink::CandidateInkPlan,
    ) {
        use crate::spatial_ink::CandidateInkDraw;
        for draw in &plan.draws {
            match draw {
                CandidateInkDraw::Highlight { rect, rgb, alpha, radius } => {
                    let r = RECT {
                        left: rect.left,
                        top: rect.top,
                        right: rect.right,
                        bottom: rect.bottom,
                    };
                    surface.rounded_rect(&r, (*radius).round().max(1.0) as i32, *rgb, *alpha);
                }
                CandidateInkDraw::Text { rect, text, rgb, alpha, .. } => {
                    let r = RECT {
                        left: rect.left,
                        top: rect.top,
                        right: rect.right,
                        bottom: rect.bottom,
                    };
                    composite_text_mask_text(surface, text, &r, *rgb, *alpha);
                }
            }
        }
    }

    /// Compose all patches into the offscreen backbuffer as premultiplied alpha and
    /// Direct2D rendering of one patch through the hardware backend (issue #67 P0-2).
    /// Mirrors composite_patch semantics exactly: same leader geometry, same rects,
    /// same colors — only the rasterizer changes.
    fn composite_patch_d2d(
        painter: &crate::overlay_d2d::D2dPainter,
        patch: &OverlayPatch,
        origin_x: i32,
        origin_y: i32,
        content_key: u64,
    ) {
        // Rich components are L1-only; a host outage must not fake a degraded drawing.
        if rich_component_label_for_patch(patch).is_some() { return; }
        use crate::overlay_d2d::rectf_pub;
        // Streaming draft text is reshaped on every delta: keep it on the
        // uncached layout fast path (proposal 34) so it cannot thrash the static LRU.
        let streaming = patch.ephemeral;
        let patch_rect = resolved_patch_rect(patch);
        let rect = rectf_pub(
            patch_rect.x - origin_x,
            patch_rect.y - origin_y,
            patch_rect.x - origin_x + patch_rect.width,
            patch_rect.y - origin_y + patch_rect.height,
        );
        let (accent, background, text_color) = patch_colors(patch);
        let opacity = effective_patch_opacity(patch);
        if opacity <= 0.0 {
            return;
        }
        if let Some(target) = patch.leader_to {
            if let Some((target_x, target_y)) = resolved_leader_point(patch, target) {
                let start_x = (patch_rect.x + patch_rect.width / 2 - origin_x) as f32;
                let start_y = (patch_rect.y + patch_rect.height / 2 - origin_y) as f32;
                painter.line(start_x, start_y, (target_x - origin_x) as f32, (target_y - origin_y) as f32, accent, opacity, 1.0);
            }
        }
        match patch.kind {
            OverlayPatchKind::Outline | OverlayPatchKind::Glint => {
                painter.frame(rect, accent, opacity, 1.0);
                if patch.kind == OverlayPatchKind::Glint
                    && rect.right - rect.left > 8.0
                    && rect.bottom - rect.top > 8.0
                {
                    let inner = rectf_pub(
                        (rect.left + 3.0) as i32,
                        (rect.top + 3.0) as i32,
                        (rect.right - 3.0) as i32,
                        (rect.bottom - 3.0) as i32,
                    );
                    painter.frame(inner, accent, opacity, 1.0);
                }
            }
            OverlayPatchKind::Text | OverlayPatchKind::Callout => {
                // Frameless ink by default (issue #108) — fill only when explicitly styled.
                if patch.style.as_ref().and_then(|st| st.background_rgb).is_some() {
                    let radius = patch_corner_radius(patch, (rect.right - rect.left) as i32, (rect.bottom - rect.top) as i32);
                    painter.rounded_fill(rect, radius, background, opacity);
                }
                let border_width = patch_border_width(patch, (rect.right - rect.left) as i32, (rect.bottom - rect.top) as i32);
                if border_width > 0 { painter.frame(rect, accent, opacity, border_width as f32); }
                // Round90: frameless L0 ink gets an APCA-compliant color and, only
                // when the sampled background needs it, a faint optical scrim from
                // the existing WGC snapshot cache (no new capture, no border/panel).
                let l0_plan = if patch.content.is_empty() {
                    None
                } else {
                    l0_frameless_text_plan(patch)
                };
                let ink = l0_plan.map(|plan| plan.ink_rgb).unwrap_or(text_color);
                if let Some(plan) = l0_plan {
                    if plan.alpha > 0.0 {
                        let radius = patch_corner_radius(patch, (rect.right - rect.left) as i32, (rect.bottom - rect.top) as i32);
                        painter.rounded_fill(rect, radius, plan.scrim_rgb, opacity * plan.alpha);
                    }
                }
                if !patch.content.is_empty() {
                    if let Some(text_rect) = patch_text_rect_f32(rect, patch_padding(patch)) {
                        painter.text_with_streaming_style_locale(&patch.content, text_rect, ink, opacity, streaming, patch_text_style(patch), patch_locale(patch));
                    }
                }
            }
            OverlayPatchKind::ImagePatch => {
                let mut drawn = false;
                if let Some(payload) = &patch.image_pixels {
                    drawn = painter.image_for_patch(&patch.id, content_key, payload, rect, opacity);
                }
                if !drawn {
                    let radius = patch_corner_radius(patch, (rect.right - rect.left) as i32, (rect.bottom - rect.top) as i32);
                    painter.rounded_fill(rect, radius, background, opacity);
                }
            }
            OverlayPatchKind::Quiz | OverlayPatchKind::Diagram | OverlayPatchKind::Math | OverlayPatchKind::Katex => {
                // L1-only rich components never render a silent L0 fallback here.
                // The IPC rich-component gate returns an explicit error when the host is not live.
            }

        }
    }

    /// L1-owned components (issue #73/#81): when the WebView2 host page is live it renders
    /// quiz/diagram content itself — the native rasterizer must not double-draw the same
    /// patch. Hit-region registration is geometry-driven and unaffected by suppression.
    fn l1_owns_patch(patch: &OverlayPatch) -> bool {
        // issue #83: ownership is tracked by patch id at forward time — covers every
        // forwarded component kind, not just quiz/diagram field presence.
        crate::webview2_layer::is_live() && crate::webview2_layer::l1_owns_id(&patch.id)
    }

    /// Minimal painter seam shared by the existing flip-swapchain DComp path
    /// and the opt-in Round56 Active virtual-tile D2D update context.
    trait PatchD2dPainter {
        fn line(&self, x0: f32, y0: f32, x1: f32, y1: f32, rgb: [u8; 3], alpha: f32, width: f32);
        fn frame(&self, rect: windows::Win32::Graphics::Direct2D::Common::D2D_RECT_F, rgb: [u8; 3], alpha: f32, stroke: f32);
        fn rounded_fill(&self, rect: windows::Win32::Graphics::Direct2D::Common::D2D_RECT_F, radius: f32, rgb: [u8; 3], alpha: f32);
        fn text_with_streaming_style_locale(
            &self,
            content: &str,
            rect: windows::Win32::Graphics::Direct2D::Common::D2D_RECT_F,
            rgb: [u8; 3],
            alpha: f32,
            streaming: bool,
            style: crate::text_format_cache::TextStyleOverride<'_>,
            locale: Option<&str>,
        );
        fn image(
            &self,
            payload: &ImagePayload,
            dest: windows::Win32::Graphics::Direct2D::Common::D2D_RECT_F,
            opacity: f32,
        ) -> bool;
        fn glow(
            &mut self,
            rect: windows::Win32::Graphics::Direct2D::Common::D2D_RECT_F,
            radius: f32,
            rgb: [u8; 3],
            alpha: f32,
            deviation: f32,
        ) -> bool;
    }

    impl PatchD2dPainter for crate::overlay_dcomp::DcompPipeline {
        fn line(&self, x0: f32, y0: f32, x1: f32, y1: f32, rgb: [u8; 3], alpha: f32, width: f32) {
            crate::overlay_dcomp::DcompPipeline::line(self, x0, y0, x1, y1, rgb, alpha, width);
        }
        fn frame(&self, rect: windows::Win32::Graphics::Direct2D::Common::D2D_RECT_F, rgb: [u8; 3], alpha: f32, stroke: f32) {
            crate::overlay_dcomp::DcompPipeline::frame(self, rect, rgb, alpha, stroke);
        }
        fn rounded_fill(&self, rect: windows::Win32::Graphics::Direct2D::Common::D2D_RECT_F, radius: f32, rgb: [u8; 3], alpha: f32) {
            crate::overlay_dcomp::DcompPipeline::rounded_fill(self, rect, radius, rgb, alpha);
        }
        fn text_with_streaming_style_locale(
            &self,
            content: &str,
            rect: windows::Win32::Graphics::Direct2D::Common::D2D_RECT_F,
            rgb: [u8; 3],
            alpha: f32,
            streaming: bool,
            style: crate::text_format_cache::TextStyleOverride<'_>,
            locale: Option<&str>,
        ) {
            crate::overlay_dcomp::DcompPipeline::text_with_streaming_style_locale(
                self, content, rect, rgb, alpha, streaming, style, locale,
            );
        }
        fn image(&self, payload: &ImagePayload, dest: windows::Win32::Graphics::Direct2D::Common::D2D_RECT_F, opacity: f32) -> bool {
            crate::overlay_dcomp::DcompPipeline::image(self, payload, dest, opacity)
        }
        fn glow(&mut self, rect: windows::Win32::Graphics::Direct2D::Common::D2D_RECT_F, radius: f32, rgb: [u8; 3], alpha: f32, deviation: f32) -> bool {
            crate::overlay_dcomp::DcompPipeline::glow(self, rect, radius, rgb, alpha, deviation)
        }
    }

    impl PatchD2dPainter for crate::overlay_dcomp::VirtualTileD2dPainter<'_> {
        fn line(&self, x0: f32, y0: f32, x1: f32, y1: f32, rgb: [u8; 3], alpha: f32, width: f32) {
            crate::overlay_dcomp::VirtualTileD2dPainter::line(self, x0, y0, x1, y1, rgb, alpha, width);
        }
        fn frame(&self, rect: windows::Win32::Graphics::Direct2D::Common::D2D_RECT_F, rgb: [u8; 3], alpha: f32, stroke: f32) {
            crate::overlay_dcomp::VirtualTileD2dPainter::frame(self, rect, rgb, alpha, stroke);
        }
        fn rounded_fill(&self, rect: windows::Win32::Graphics::Direct2D::Common::D2D_RECT_F, radius: f32, rgb: [u8; 3], alpha: f32) {
            crate::overlay_dcomp::VirtualTileD2dPainter::rounded_fill(self, rect, radius, rgb, alpha);
        }
        fn text_with_streaming_style_locale(
            &self,
            content: &str,
            rect: windows::Win32::Graphics::Direct2D::Common::D2D_RECT_F,
            rgb: [u8; 3],
            alpha: f32,
            streaming: bool,
            style: crate::text_format_cache::TextStyleOverride<'_>,
            locale: Option<&str>,
        ) {
            crate::overlay_dcomp::VirtualTileD2dPainter::text_with_streaming_style_locale(
                self, content, rect, rgb, alpha, streaming, style, locale,
            );
        }
        fn image(&self, payload: &ImagePayload, dest: windows::Win32::Graphics::Direct2D::Common::D2D_RECT_F, opacity: f32) -> bool {
            crate::overlay_dcomp::VirtualTileD2dPainter::image(self, payload, dest, opacity)
        }
        fn glow(&mut self, rect: windows::Win32::Graphics::Direct2D::Common::D2D_RECT_F, radius: f32, rgb: [u8; 3], alpha: f32, deviation: f32) -> bool {
            crate::overlay_dcomp::VirtualTileD2dPainter::glow(self, rect, radius, rgb, alpha, deviation)
        }
    }

    fn composite_patch_dcomp<P: PatchD2dPainter>(
        painter: &mut P,
        patch: &OverlayPatch,
        origin_x: i32,
        origin_y: i32,
    ) {
        if l1_owns_patch(patch) {
            return;
        }
        // Rich components are L1-only; never silently fall back to L0 D2D/DComp drawing.
        if rich_component_label_for_patch(patch).is_some() { return; }
        use crate::overlay_dcomp::rectf as rectf_pub;
        // Streaming draft text is reshaped on every delta: keep it on the
        // uncached layout fast path (proposal 34) so it cannot thrash the static LRU.
        let streaming = patch.ephemeral;
        let patch_rect = resolved_patch_rect(patch);
        let rect = rectf_pub(
            patch_rect.x - origin_x,
            patch_rect.y - origin_y,
            patch_rect.x - origin_x + patch_rect.width,
            patch_rect.y - origin_y + patch_rect.height,
        );
        let (accent, background, text_color) = patch_colors(patch);
        let opacity = effective_patch_opacity(patch);
        if opacity <= 0.0 {
            return;
        }
        if let Some(target) = patch.leader_to {
            if let Some((target_x, target_y)) = resolved_leader_point(patch, target) {
                let start_x = (patch_rect.x + patch_rect.width / 2 - origin_x) as f32;
                let start_y = (patch_rect.y + patch_rect.height / 2 - origin_y) as f32;
                painter.line(start_x, start_y, (target_x - origin_x) as f32, (target_y - origin_y) as f32, accent, opacity, 1.0);
            }
        }
        match patch.kind {
            OverlayPatchKind::Outline | OverlayPatchKind::Glint => {
                if patch.kind == OverlayPatchKind::Glint {
                    // Optical material (issue #68 upgrade 1): the attention glint renders as a
                    // GPU Gaussian-blurred luminous wash behind the crisp frame, so it reads as
                    // light bleeding over the content instead of a hard-edged rectangle.
                    let w = rect.right - rect.left;
                    let h = rect.bottom - rect.top;
                    let deviation = (w.min(h) / 6.0).clamp(3.0, 14.0);
                    let radius = ((rect.bottom - rect.top).clamp(8.0, 24.0)) as f32;
                    painter.glow(rect, radius, accent, opacity * 0.35, deviation);
                }
                painter.frame(rect, accent, opacity, 1.0);
                if patch.kind == OverlayPatchKind::Glint
                    && rect.right - rect.left > 8.0
                    && rect.bottom - rect.top > 8.0
                {
                    let inner = rectf_pub(
                        (rect.left + 3.0) as i32,
                        (rect.top + 3.0) as i32,
                        (rect.right - 3.0) as i32,
                        (rect.bottom - 3.0) as i32,
                    );
                    painter.frame(inner, accent, opacity, 1.0);
                }
            }
            OverlayPatchKind::Text | OverlayPatchKind::Callout => {
                // Frameless ink by default (issue #108) — fill only when explicitly styled.
                if patch.style.as_ref().and_then(|st| st.background_rgb).is_some() {
                    let radius = patch_corner_radius(patch, (rect.right - rect.left) as i32, (rect.bottom - rect.top) as i32);
                    painter.rounded_fill(rect, radius, background, opacity);
                }
                let border_width = patch_border_width(patch, (rect.right - rect.left) as i32, (rect.bottom - rect.top) as i32);
                if border_width > 0 { painter.frame(rect, accent, opacity, border_width as f32); }
                // Round90: frameless L0 ink gets an APCA-compliant color and, only
                // when the sampled background needs it, a faint optical scrim from
                // the existing WGC snapshot cache (no new capture, no border/panel).
                let l0_plan = if patch.content.is_empty() {
                    None
                } else {
                    l0_frameless_text_plan(patch)
                };
                let ink = l0_plan.map(|plan| plan.ink_rgb).unwrap_or(text_color);
                if let Some(plan) = l0_plan {
                    if plan.alpha > 0.0 {
                        let radius = patch_corner_radius(patch, (rect.right - rect.left) as i32, (rect.bottom - rect.top) as i32);
                        painter.rounded_fill(rect, radius, plan.scrim_rgb, opacity * plan.alpha);
                    }
                }
                if !patch.content.is_empty() {
                    if let Some(text_rect) = patch_text_rect_f32(rect, patch_padding(patch)) {
                        painter.text_with_streaming_style_locale(&patch.content, text_rect, ink, opacity, streaming, patch_text_style(patch), patch_locale(patch));
                    }
                }
            }
            OverlayPatchKind::ImagePatch => {
                let mut drawn = false;
                if let Some(payload) = &patch.image_pixels {
                    drawn = painter.image(payload, rect, opacity);
                }
                if !drawn {
                    let radius = patch_corner_radius(patch, (rect.right - rect.left) as i32, (rect.bottom - rect.top) as i32);
                    painter.rounded_fill(rect, radius, background, opacity);
                }
            }
            OverlayPatchKind::Quiz | OverlayPatchKind::Diagram | OverlayPatchKind::Math | OverlayPatchKind::Katex => {
                // L1-only rich components never render a silent L0 fallback here.
                // The IPC rich-component gate returns an explicit error when the host is not live.
            }

        }
    }


    thread_local! {
        static D2D_PAINTER: std::cell::RefCell<Option<crate::overlay_d2d::D2dPainter>> =
            const { std::cell::RefCell::new(None) };
        static D2D_INIT_ATTEMPTED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
        static DCOMP_PIPELINE: std::cell::RefCell<Option<crate::overlay_dcomp::DcompPipeline>> =
            const { std::cell::RefCell::new(None) };
        static DCOMP_INIT_ATTEMPTED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
        static DCOMP_LAST_DROP_MS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
        /// True when the last DComp frame left candidate ink on the L0 main
        /// surface; the next frame must clear it even with no candidate plan.
        static CANDIDATE_MAIN_SURFACE_ACTIVE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
        /// Lazily created overlay-thread DirectWrite measure cache for the
        /// candidate strip. Initialized only on the first active candidate
        /// measurement; the idle / empty-candidate path never allocates it.
        static CANDIDATE_TEXT_FORMATS: std::cell::RefCell<Option<Rc<crate::text_format_cache::TextFormatCache>>> =
            const { std::cell::RefCell::new(None) };
    }

    /// Real DirectWrite width measurement for candidate-strip text (physical
    /// pixels) through a lazily created `TextFormatCache` on the overlay thread.
    /// `None` on any factory/format/layout failure so `spatial_ink` falls back
    /// to its deterministic CJK 1em / Latin .58em heuristic.
    fn measure_candidate_text_width(
        text: &str,
        dpi: u32,
        size_dips: f32,
        weight: u32,
    ) -> Option<i32> {
        use windows::Win32::Graphics::DirectWrite::{
            DWriteCreateFactory, DWRITE_FACTORY_TYPE_SHARED,
        };
        CANDIDATE_TEXT_FORMATS.with(|slot| {
            let mut slot = slot.borrow_mut();
            if slot.is_none() {
                let factory = unsafe { DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED) }.ok()?;
                *slot = Some(crate::text_format_cache::shared_overlay_text_formats(&factory));
            }
            slot.as_ref()?.measure_text_width_px(dpi, size_dips, weight, text)
        })
    }

    /// Strip WS_EX_LAYERED once the DirectComposition pipeline owns presentation:
    /// UpdateLayeredWindow and DComp are mutually exclusive on one window (MSDN),
    /// and the swapchain supplies per-pixel alpha without the layered style.
    ///
    /// Round98: re-assert the click-through/inert style bits in the same atomic
    /// style transition (never let the non-layered overlay lose
    /// WS_EX_TRANSPARENT) and reset the cursor to IDC_ARROW. Without these the
    /// non-layered full-screen window falls into DefWindowProc's hit-test/cursor
    /// path and Windows keeps showing the busy/spinning cursor after colour
    /// promotion. `overlay_wndproc_pure_result` now answers WM_NCHITTEST
    /// unconditionally; this style write keeps the intrinsic overlay flags true
    /// and the cursor reset clears any busy handle already installed by the
    /// previous layered frame. The path is still presentation-frequency only
    /// (style is already normalized after the first frame, so it is a no-op).
    unsafe fn strip_layered_style(hwnd: HWND) {
        use windows::Win32::UI::WindowsAndMessaging::{GetWindowLongPtrW, SetWindowLongPtrW, GWL_EXSTYLE};
        let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        let desired = overlay_ex_style_after_layered_strip(style);
        if desired != style {
            let had_layered = (style & OVERLAY_WS_EX_LAYERED) != 0;
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, desired as isize);
            use windows::Win32::UI::WindowsAndMessaging::{SetWindowPos, SWP_FRAMECHANGED, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_NOACTIVATE};
            let _ = SetWindowPos(hwnd, None, 0, 0, 0, 0, SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
            if had_layered {
                // Reset the cursor right at the style transition, not only on a
                // later mouse move. A failed load falls back to the class arrow.
                let _ = apply_overlay_arrow_cursor();
            }
        }
    }

    unsafe fn restore_layered_style(hwnd: HWND) {
        use windows::Win32::UI::WindowsAndMessaging::{GetWindowLongPtrW, SetWindowLongPtrW, GWL_EXSTYLE, WS_EX_LAYERED};
        let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        if style & (WS_EX_LAYERED.0 as isize) == 0 {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style | (WS_EX_LAYERED.0 as isize));
            use windows::Win32::UI::WindowsAndMessaging::{SetWindowPos, SWP_FRAMECHANGED, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_NOACTIVATE};
            let _ = SetWindowPos(hwnd, None, 0, 0, 0, 0, SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
        }
    }

    /// present atomically. The compositor is pure software over the DIB memory, so
    /// per-pixel alpha is exact and black text/portal pixels render normally.
    /// Content key for a patch (issue #108): derived from the per-patch paint version
    /// plus geometry that affects rasterization — position excluded so a pure move is a
    /// compositor SetOffset instead of a redraw (issue #68 upgrade 1). Replaces the old
    /// per-frame `patch.clone()` + `serde_json::to_string` + image byte hashing, which
    /// serialized the whole patch (and hashed multi-megabyte payloads) on every frame.
    fn patch_content_key(patch: &OverlayPatch, content_version: u64) -> u64 {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        content_version.hash(&mut h);
        patch.rect.width.hash(&mut h);
        patch.rect.height.hash(&mut h);
        if patch.kind == OverlayPatchKind::Quiz {
            // Selection changes are daemon-owned (not a paint op) and still must redraw.
            quiz_selection_for(&patch.id).hash(&mut h);
        }
        h.finish()
    }


    /// Round53 (#129): build one content-key map per Shadow frame using the
    /// exact same per-patch version+geometry key as the DComp draw loop. Only
    /// called from the DComp main branch when shadow mode is explicitly on.
    fn overlay_patch_content_keys(
        patches: &[OverlayPatch],
        content_versions: &std::collections::HashMap<String, u64>,
    ) -> std::collections::HashMap<String, u64> {
        let mut keys = std::collections::HashMap::with_capacity(patches.len());
        for patch in patches {
            let version = content_versions.get(&patch.id).copied().unwrap_or(0);
            keys.insert(patch.id.clone(), patch_content_key(patch, version));
        }
        keys
    }

    /// Round53 (#129) Shadow-only diagnostic totals for the Round51 pure route
    /// plan. Nothing here touches COM, swaps drawing paths or stores the plan.
    #[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
    struct VirtualTileRoutePlanTotals {
        frames: u64,
        ensure: u64,
        update: u64,
        restore: u64,
        hide: u64,
        retire: u64,
        passthrough: u64,
        trim_hidden: u64,
    }

    impl VirtualTileRoutePlanTotals {
        /// Strict fail-closed aggregation: an Off plan (the default) does not
        /// mutate any counter; Shadow plans add their route counts only.
        fn record(&mut self, plan: &crate::overlay_dcomp::VirtualTileRoutePlan) {
            if !plan.mode.is_shadow() {
                return;
            }
            self.frames = self.frames.saturating_add(1);
            self.ensure = self.ensure.saturating_add(plan.ensure.len() as u64);
            self.update = self.update.saturating_add(plan.update.len() as u64);
            self.restore = self.restore.saturating_add(plan.restore.len() as u64);
            self.hide = self.hide.saturating_add(plan.hide.len() as u64);
            self.retire = self.retire.saturating_add(plan.retire.len() as u64);
            self.passthrough = self.passthrough.saturating_add(plan.passthrough.len() as u64);
            self.trim_hidden = self.trim_hidden.saturating_add(u64::from(plan.trim_hidden));
        }
    }

    fn present_frame(hwnd: HWND, state: &OverlayWindowState, patches: &[OverlayPatch]) {
        // Refresh interactive quiz hit regions before any render-path divergence —
        // the LL mouse hook hit-tests against this snapshot regardless of whether
        // the DComp or the layered path ends up compositing the frame.
        #[cfg(windows)]
        {
            let quiz_patches: Vec<(String, crate::protocol::Rect, Vec<(String, usize)>, bool)> = patches
                .iter()
                .filter(|p| p.kind == OverlayPatchKind::Quiz)
                .filter_map(|p| {
                    let quiz = p.quiz.as_ref()?;
                    let rect = resolved_patch_rect(p);
                    Some((
                        p.id.clone(),
                        rect,
                        quiz.options.iter().enumerate().map(|(i, o)| (o.id.clone(), i)).collect(),
                        quiz.multi_select.unwrap_or(false),
                    ))
                })
                .collect();
            sync_quiz_regions(&quiz_patches);
        }

        use windows::Win32::Foundation::POINT;
        use windows::Win32::UI::WindowsAndMessaging::{
            GetSystemMetrics, UpdateLayeredWindow, ULW_ALPHA,
        };
        use windows::Win32::Foundation::SIZE;
        use windows::Win32::Graphics::Gdi::BLENDFUNCTION;
        let width = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) };
        let height = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) };
        let origin_x = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
        let origin_y = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
        if width <= 0 || height <= 0 {
            return;
        }
        // ADR-2a host TSF service: thread-local ITfThreadMgr lifecycle, hook key
        // queue drain (TestKeyDown/KeyDown) and candidate snapshot mirroring.
        crate::tsf_host::service_overlay_thread(hwnd.0 as isize);
        let content_versions: std::collections::HashMap<String, u64> = state
            .content_versions
            .lock()
            .map(|map| map.clone())
            .unwrap_or_default();
        unsafe {
            // DirectComposition first (issue #67 P0-2 phase 2): GPU swapchain composited
            // by the DWM directly — no CPU full-screen clear, no UpdateLayeredWindow copy,
            // VSync-aligned dirty-rect presents. On any failure the pipeline drops back to
            // the layered-window path below, restoring WS_EX_LAYERED so the fallback works.
            let dcomp_ok = DCOMP_PIPELINE.with(|slot| {
                let ready = DCOMP_INIT_ATTEMPTED.with(|attempted| {
                    if attempted.get() {
                        if slot.borrow().is_some() {
                            return true;
                        }
                        // Device loss / transient failure: re-attempt with a 30s backoff
                        // instead of permanently disabling the GPU path (issue #68).
                        let dropped = DCOMP_LAST_DROP_MS.with(|c| c.get());
                        // dropped == 0 means no failure has ever been recorded; only a
                        // recent failure blocks the retry (issue #69: the first creation
                        // failure must start the backoff clock, never freeze it at 0).
                        if dropped != 0 && now_ms().saturating_sub(dropped) < 30_000 {
                            return false;
                        }
                        attempted.set(false);
                    }
                    attempted.set(true);
                    let created = crate::overlay_dcomp::DcompPipeline::create(hwnd, width as u32, height as u32);
                    let ok = created.is_some();
                    // L1 transparent WebView2 composition layer skeleton (issue #79 upgrade B):
                    // mount WebView2 into the DComp tree right after pipeline creation, once
                    // per process. Non-fatal by design — hosts without the WebView2 runtime
                    // keep the pure-D2D overlay.
                    if ok {
                        static mut WV2_ATTEMPTED: bool = false;
                        if !WV2_ATTEMPTED {
                            WV2_ATTEMPTED = true;
                            if let Some(pipe) = created.as_ref() {
                                let raw = pipe.l1_visual_raw();
                                if !raw.is_null() {
                                    // Must run on this thread: WebView2 callbacks marshal to
                                    // the creating thread's message pump, and the overlay
                                    // thread is the one with a permanent pump.
                                    match crate::webview2_layer::try_create(hwnd.0 as isize, raw) {
                                        Ok(layer) => {
                                            // The layer handle owns the controller; leak it
                                            // deliberately so the WebView lives as long as the
                                            // overlay window (teardown is process exit).
                                            std::mem::forget(layer);
                                            tracing::info!("L1 WebView2 composition layer mounted");
                                        }
                                        Err(e) => tracing::warn!("L1 WebView2 layer unavailable, D2D-only fallback: {e}"),
                                    }
                                }
                            }
                        }
                    }
                    *slot.borrow_mut() = created;
                    if !ok {
                        // Start the backoff clock on every failed attempt — otherwise a
                        // first-attempt failure leaves the timestamp at 0 and the retry
                        // never fires (issue #69).
                        DCOMP_LAST_DROP_MS.with(|c| c.set(now_ms()));
                    }
                    ok
                });
                if !ready {
                    return false;
                }
                let mut borrow = slot.borrow_mut();
                let Some(pipeline) = borrow.as_mut() else {
                    return false;
                };
                if pipeline.width() != width as u32 || pipeline.height() != height as u32 {
                    if !pipeline.resize(width as u32, height as u32) {
                        drop(borrow);
                        *slot.borrow_mut() = None;
                        DCOMP_LAST_DROP_MS.with(|c| c.set(now_ms()));
                        return false;
                    }
                }
                let mut dirty: Vec<RECT> = Vec::new();
                for patch in patches.iter() {
                    let bounds = leader_aware_patch_bounds(patch);
                    if bounds.width <= 0 || bounds.height <= 0 {
                        continue;
                    }
                    // Glints bloom past their frame rect through the GPU glow (spread =
                    // deviation*3); the dirty region must cover the full bloom or the
                    // flip-model scissor clips it into a hard-edged square.
                    let expand = if patch.kind == OverlayPatchKind::Glint { 45 } else { 0 };
                    dirty.push(RECT {
                        left: bounds.x - origin_x - expand,
                        top: bounds.y - origin_y - expand,
                        right: bounds.x - origin_x + bounds.width + expand,
                        bottom: bounds.y - origin_y + bounds.height + expand,
                    });
                }
                // Prepare glint glow scratches OUTSIDE the frame batch: D2D forbids
                // retargeting inside BeginDraw/EndDraw, so the blur inputs render in
                // their own batches up front (issue #71).
                // GPU breathing glint (issue #79 upgrade A): the first glint per frame is
                // routed into the dedicated visual whose sinusoidal opacity animation runs
                // on the compositor with zero per-breath CPU repaints. Additional glints
                // fall back to static in-frame rendering.
                pipeline.glint_frame_begin();
                let mut breathing_glint_routed = false;
                let mut first_glint_prepare_done = false;
                for patch in patches.iter() {
                    if patch.kind == OverlayPatchKind::Glint {
                        let patch_rect = resolved_patch_rect(patch);
                        let rect = crate::overlay_dcomp::rectf(
                            patch_rect.x - origin_x,
                            patch_rect.y - origin_y,
                            patch_rect.x - origin_x + patch_rect.width,
                            patch_rect.y - origin_y + patch_rect.height,
                        );
                        let (accent, _, _) = patch_colors(patch);
                        let opacity = effective_patch_opacity(patch);
                        let w = rect.right - rect.left;
                        let h = rect.bottom - rect.top;
                        let deviation = (w.min(h) / 6.0).clamp(3.0, 14.0);
                        let radius = ((rect.bottom - rect.top).clamp(8.0, 24.0)) as f32;
                        let is_first_glint = !first_glint_prepare_done;
                        first_glint_prepare_done = true;
                        if !breathing_glint_routed {
                            breathing_glint_routed = pipeline.set_breathing_glint(
                                rect.left,
                                rect.top,
                                w,
                                h,
                                radius,
                                accent,
                                opacity,
                                deviation,
                            );
                        }
                        // The routed glint renders in its own visual; its scratch would be
                        // wasted work. Extra glints still need theirs for in-frame fallback.
                        if !(is_first_glint && breathing_glint_routed) {
                            pipeline.prepare_glow(rect, radius, accent, opacity * 0.35, deviation);
                        }
                    }
                }
                let mut candidate_measure =
                    |text: &str, dpi: u32, size_dips: f32, weight: u32| {
                        measure_candidate_text_width(text, dpi, size_dips, weight)
                    };
                let candidate_plan = crate::spatial_ink::candidate_ink_plan_current_measured(
                    GetDpiForWindow(hwnd) as u32,
                    crate::ime_candidate::ImeRect::new(0, 0, width, height),
                    Some(&mut candidate_measure),
                );
                let mut first_glint_skipped = false;
                // Per-anchor visual tree (issue #68 upgrade 1): every patch owns a
                // dedicated visual + small swapchain. Content-identical moves are
                // SetOffset-only compositor slides; only changed content redraws.
                let mut all_ok = true;
                let candidate_was_on_surface =
                    CANDIDATE_MAIN_SURFACE_ACTIVE.with(|active| active.get());
                if !pipeline.main_surface_cleared()
                    || candidate_plan.is_some()
                    || candidate_was_on_surface
                {
                    // The main swapchain is blanked once for legacy ink and then stays
                    // silent; TSF candidates reuse it when active (cleared + redrawn
                    // per frame) and it is cleared again once the plan disappears.
                    let main_ok = if pipeline.begin_frame() {
                        if let Some(plan) = candidate_plan.as_ref() {
                            draw_candidate_ink_dcomp(pipeline, plan);
                        }
                        let dirty: Vec<RECT> = candidate_plan
                            .as_ref()
                            .map(|plan| vec![candidate_ink_dirty_rect(plan)])
                            .unwrap_or_default();
                        pipeline.end_frame(&dirty)
                    } else {
                        false
                    };
                    if main_ok {
                        if candidate_plan.is_none() && !pipeline.main_surface_cleared() {
                            pipeline.set_main_surface_cleared();
                        }
                        CANDIDATE_MAIN_SURFACE_ACTIVE
                            .with(|active| active.set(candidate_plan.is_some()));
                    } else {
                        all_ok = false;
                    }
                }
                let mut active_virtual_skip: std::collections::HashSet<String> =
                    std::collections::HashSet::new();
                let virtual_tile_mode = if all_ok {
                    crate::overlay_dcomp::virtual_tile_shadow_mode()
                } else {
                    crate::overlay_dcomp::VirtualTileShadowMode::Off
                };
                if all_ok && !virtual_tile_mode.is_active() && pipeline.virtual_tile_active_engaged() {
                    // Explicit gate switched off: retire virtual visuals before
                    // the flip loop below repaints those patches (no stale double draw).
                    pipeline.disengage_virtual_tile_active_gate();
                }
                if all_ok && virtual_tile_mode.is_active() {
                    // Round56 explicit Active gate: only stable ADR-14 candidates
                    // enter this seam. Off returns before any content-key/planner
                    // work; Shadow keeps its observational post-draw block below.
                    let content_keys = overlay_patch_content_keys(patches, &content_versions);
                    let plan = pipeline.prepare_virtual_tile_route_frame(patches, &content_keys);
                    let (text_formats, dpi) = pipeline.virtual_tile_text_context();
                    let outcome = pipeline.apply_virtual_tile_route_frame(
                        &plan,
                        patches,
                        origin_x,
                        origin_y,
                        |_id, patch, context| {
                            // Local overlay coordinates in the exact patch rect:
                            // composite_patch_dcomp receives origin = patch.rect.
                            let Some(mut painter) =
                                crate::overlay_dcomp::VirtualTileD2dPainter::new(
                                    context,
                                    Rc::clone(&text_formats),
                                    dpi,
                                )
                            else {
                                return false;
                            };
                            composite_patch_dcomp(&mut painter, patch, patch.rect.x, patch.rect.y);
                            true
                        },
                    );
                    for id in outcome.routed.into_iter().chain(outcome.blocked.into_iter()) {
                        active_virtual_skip.insert(id);
                    }
                }
                let mut keep: std::collections::HashSet<String> =
                    std::collections::HashSet::new();
                if all_ok {
                    for patch in patches.iter() {
                        if l1_owns_patch(patch) {
                            continue;
                        }
                        if breathing_glint_routed
                            && patch.kind == OverlayPatchKind::Glint
                            && !first_glint_skipped
                        {
                            first_glint_skipped = true;
                            continue; // Lives in the breathing visual this frame.
                        }
                        if active_virtual_skip.contains(&patch.id) {
                            continue; // Active virtual tile owns this patch: no flip draw.
                        }
                        let bounds = leader_aware_patch_bounds(patch);
                        if bounds.width <= 0 || bounds.height <= 0 {
                            continue;
                        }
                        let (sx, sy) = crate::overlay_dcomp::DcompPipeline::patch_surface_origin(
                            bounds.x - origin_x,
                            bounds.y - origin_y,
                        );
                        let sw = (bounds.width + 2 * crate::overlay_dcomp::DcompPipeline::PATCH_SURFACE_PAD) as u32;
                        let sh = (bounds.height + 2 * crate::overlay_dcomp::DcompPipeline::PATCH_SURFACE_PAD) as u32;
                        let version = content_versions.get(&patch.id).copied().unwrap_or(0);
                        let key = patch_content_key(patch, version);
                        keep.insert(patch.id.clone());
                        if pipeline.patch_content_key(&patch.id) == Some(key) {
                            if !pipeline.patch_set_offset(&patch.id, sx as f32, sy as f32) {
                                all_ok = false;
                                break;
                            }
                        } else {
                            if !pipeline.begin_patch_frame(&patch.id, sx, sy, sw, sh) {
                                all_ok = false;
                                break;
                            }
                            composite_patch_dcomp(pipeline, patch, origin_x, origin_y);
                            if !pipeline.end_patch_frame(&patch.id, sx, sy, key) {
                                all_ok = false;
                                break;
                            }
                        }
                    }
                    if all_ok {
                        pipeline.prune_patch_visuals(&keep);
                        // Round53 (#129) minimal overlay glue: Shadow-only observation of
                        // the Round51 route planner. The default Off branch returns before
                        // building content_keys, calling the planner or locking totals: zero
                        // state change, zero COM and zero extra latency work. Shadow aggregates plan counts only and
                        // never applies them, so the flip-swapchain draw sequence above stays
                        // byte-for-byte identical (no double draw, no HDR/waitable/glint change).
                        if virtual_tile_mode.is_shadow() {
                            let content_keys = overlay_patch_content_keys(patches, &content_versions);
                            let plan = pipeline.prepare_virtual_tile_route_frame(patches, &content_keys);
                            if let Ok(mut totals) = state.virtual_tile_route_totals.lock() {
                                totals.record(&plan);
                            }
                        }
                    }
                }
                pipeline.glint_frame_end();
                let presented = all_ok;
                if presented {
                    strip_layered_style(hwnd);
                    true
                } else {
                    drop(borrow);
                    *slot.borrow_mut() = None;
                    DCOMP_LAST_DROP_MS.with(|c| c.set(now_ms()));
                    CANDIDATE_MAIN_SURFACE_ACTIVE.with(|active| active.set(false));
                    false
                }
            });
            if dcomp_ok {
                return;
            }
            // The DComp main surface is gone: the layered fallback owns the frame.
            CANDIDATE_MAIN_SURFACE_ACTIVE.with(|active| active.set(false));
            restore_layered_style(hwnd);

            // The full-virtual-screen 32bpp DIB (~66MB at 4K) is only needed for the
            // layered fallback (issue #108). Allocate it lazily here — after the DComp
            // path has returned — never on the GPU path.
            if !ensure_backbuffer(state, width, height) {
                return;
            }
            let mut slot = match state.backbuffer.lock() {
                Ok(slot) => slot,
                Err(_) => return,
            };
            let Some(backbuffer) = slot.as_mut() else {
                return;
            };
            if backbuffer.bits.is_null() {
                return;
            }

            // Hardware path first (issue #67 P0-2): Direct2D draws every primitive
            // antialiased into the same premultiplied DIB. The painter is confined to
            // the overlay thread and lazily created once; device loss or init failure
            // drops to the software rasterizer so the overlay can never go dark.
            // TSF candidate plan for this frame (None unless ink is active and the
            // published snapshot has entries): consumed by both the D2D and CPU
            // paths below in the same overlay-client coordinate space.
            let mut candidate_measure = |text: &str, dpi: u32, size_dips: f32, weight: u32| {
                measure_candidate_text_width(text, dpi, size_dips, weight)
            };
            let candidate_plan = crate::spatial_ink::candidate_ink_plan_current_measured(
                GetDeviceCaps(Some(backbuffer.memdc), LOGPIXELSY) as u32,
                crate::ime_candidate::ImeRect::new(0, 0, width, height),
                Some(&mut candidate_measure),
            );
            let painted_d2d = D2D_PAINTER.with(|slot| {
                let ready = D2D_INIT_ATTEMPTED.with(|attempted| {
                    if attempted.get() {
                        return slot.borrow().is_some();
                    }
                    attempted.set(true);
                    let created = crate::overlay_d2d::D2dPainter::create();
                    *slot.borrow_mut() = created;
                    slot.borrow().is_some()
                });
                if !ready {
                    return false;
                }
                let borrow = slot.borrow();
                let Some(painter) = borrow.as_ref() else {
                    return false;
                };
                painter.paint(backbuffer.memdc, width, height, |painter| {
                    for patch in patches.iter() {
                        let version = content_versions.get(&patch.id).copied().unwrap_or(0);
                        let key = patch_content_key(patch, version);
                        composite_patch_d2d(painter, patch, origin_x, origin_y, key);
                    }
                    if let Some(plan) = candidate_plan.as_ref() {
                        draw_candidate_ink_d2d(painter, plan);
                    }
                })
            });
            if !painted_d2d {
                let len = (width * height * 4) as usize;
                std::ptr::write_bytes(backbuffer.bits, 0, len);
                let mut surface = FrameSurface {
                    bits: backbuffer.bits.cast(),
                    width,
                    height,
                };
                for patch in patches.iter() {
                    composite_patch(&mut surface, patch, origin_x, origin_y);
                }
                if let Some(plan) = candidate_plan.as_ref() {
                    draw_candidate_ink_cpu(&mut surface, plan);
                }
            }
            let dst_point = POINT { x: origin_x, y: origin_y };
            let size = SIZE { cx: width, cy: height };
            let src_point = POINT { x: 0, y: 0 };
            let blend = BLENDFUNCTION {
                BlendOp: 0, // AC_SRC_OVER
                BlendFlags: 0,
                SourceConstantAlpha: 255,
                AlphaFormat: 1, // AC_SRC_ALPHA
            };
            let ok = UpdateLayeredWindow(
                hwnd,
                None,
                Some(&dst_point),
                Some(&size),
                Some(backbuffer.memdc),
                Some(&src_point),
                COLORREF(0),
                Some(&blend),
                ULW_ALPHA,
            );
            if let Err(err) = ok {
                eprintln!("[overlay] UpdateLayeredWindow failed: {err}");
            }
        }
    }

    pub enum OverlayCommand {
        Apply(Box<PaintOperation>, Option<ImagePayload>),
        CancelEphemeral,
        /// Applied on the overlay thread; reply carries the SetWindowDisplayAffinity result.
        SetCaptureVisible { visible: bool, reply: mpsc::Sender<Result<(), String>> },
        /// Read-only snapshot for automated calibration/verification (no state mutation).
        ReadState { reply: mpsc::Sender<Result<OverlayStateSnapshot, String>> },
        /// #374 P-3: trigger/dissolve/status for the DComp awakening wave. Only the
        /// overlay thread touches DCOMP_PIPELINE; IPC never calls COM directly.
        Awakening { request: AwakeningRequest, reply: mpsc::Sender<Result<AwakeningOutcome, String>> },
        /// #374 P-3: fire-and-forget 1-frame dissolve from the physical-input hook.
        AwakeningInputNack,
        Shutdown,
    }

    /// #374 P-3: validated DComp awakening-wave verb routed to the overlay thread.
    #[derive(Debug, Clone, PartialEq)]
    pub enum AwakeningRequest {
        Trigger { max_radius_px: f32, stagger_s: f32, ring_duration_s: f32 },
        Dissolve { reason: String },
        Status,
    }

    /// #374 P-3: structural answer of the controlled awakening RPC. `texture_*`
    /// exposes the shared 512x512 (1 MiB) surface byte budget; `placements`
    /// exposes the scale/offset math actually handed to DComp.
    #[derive(Debug, Clone, PartialEq)]
    pub struct AwakeningOutcome {
        pub action: String,
        pub changed: bool,
        pub available: bool,
        pub active: bool,
        pub generation: u64,
        pub ring_count: usize,
        pub center_x: f32,
        pub center_y: f32,
        pub max_radius_px: f32,
        pub duration_ms: u64,
        pub texture_dim_px: u32,
        pub texture_bytes: u64,
        pub texture_budget_bytes: u64,
        pub placements: Vec<crate::overlay_dcomp::AwakeningRingPlacement>,
    }

    /// How a paint operation affects the per-patch content version table (issue #108).
    enum PatchVersionEffect {
        Bump(String),
        Remove(String),
        Clear,
    }

    fn patch_version_effect(op: &PaintOperation) -> PatchVersionEffect {
        match op {
            PaintOperation::Upsert { id, .. } => PatchVersionEffect::Bump(id.clone()),
            PaintOperation::Begin { stream_id, .. }
            | PaintOperation::Delta { stream_id, .. }
            | PaintOperation::Ready { stream_id, .. } => PatchVersionEffect::Bump(stream_id.clone()),
            PaintOperation::Cancelled { stream_id } => PatchVersionEffect::Remove(stream_id.clone()),
            PaintOperation::Remove { id } => PatchVersionEffect::Remove(id.clone()),
            PaintOperation::ClearAll => PatchVersionEffect::Clear,
        }
    }

    #[derive(Clone)]
    pub struct OverlayCommandSender {
        tx: mpsc::Sender<OverlayCommand>,
        thread_id: Arc<AtomicU32>,
    }

    impl OverlayCommandSender {
        pub fn send(&self, command: OverlayCommand) -> Result<(), String> {
            self.tx
                .send(command)
                .map_err(|_| "overlay thread is stopped".to_string())?;
            self.poke();
            Ok(())
        }

        /// Synchronously toggle capture visibility through the same owned overlay handle,
        /// so tray toggles work even when no runtime HTTP server exists.
        pub fn set_capture_visible(&self, visible: bool) -> Result<(), String> {
            let (reply, rx) = mpsc::channel();
            self.send(OverlayCommand::SetCaptureVisible { visible, reply })?;
            match rx.recv_timeout(Duration::from_secs(2)) {
                Ok(result) => result,
                Err(_) => Err("overlay capture visibility update timed out".to_string()),
            }
        }

        pub fn state_snapshot(&self) -> Result<OverlayStateSnapshot, String> {
            let (reply, rx) = mpsc::channel();
            self.send(OverlayCommand::ReadState { reply })?;
            match rx.recv_timeout(Duration::from_secs(2)) {
                Ok(result) => result,
                Err(_) => Err("overlay state snapshot timed out".to_string()),
            }
        }

        /// #374 P-3: synchronous control-plane call for the DComp awakening wave
        /// (trigger / input.nack dissolve / structural status).
        pub fn awakening(&self, request: AwakeningRequest) -> Result<AwakeningOutcome, String> {
            let (reply, rx) = mpsc::channel();
            self.send(OverlayCommand::Awakening { request, reply })?;
            match rx.recv_timeout(Duration::from_secs(2)) {
                Ok(result) => result,
                Err(_) => Err("overlay awakening request timed out".to_string()),
            }
        }

        /// #374 P-3: fire-and-forget physical input.nack dissolve (hook thread).
        pub fn dissolve_awakening_async(&self) {
            let _ = self.send(OverlayCommand::AwakeningInputNack);
        }

        fn poke(&self) {
            let tid = self.thread_id.load(Ordering::SeqCst);
            if tid != 0 {
                unsafe {
                    let _ = PostThreadMessageW(tid, WM_NEWTYPE_COMMAND, WPARAM(0), LPARAM(0));
                }
            }
        }
    }

    pub struct OverlayHandle {
        sender: OverlayCommandSender,
        join: Option<JoinHandle<Result<(), String>>>,
    }

    impl OverlayHandle {
        pub fn spawn() -> Result<Self, String> {
            let (tx, rx) = mpsc::channel::<OverlayCommand>();
            let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
            let thread_id = Arc::new(AtomicU32::new(0));
            let thread_id_clone = thread_id.clone();
            let join = std::thread::Builder::new()
                .name("inframe-overlay".into())
                .spawn(move || overlay_thread(rx, ready_tx, thread_id_clone))
                .map_err(|err| format!("overlay thread spawn failed: {err}"))?;
            match ready_rx.recv_timeout(Duration::from_secs(5)) {
                Ok(Ok(())) => Ok(Self {
                    sender: OverlayCommandSender { tx, thread_id },
                    join: Some(join),
                }),
                Ok(Err(err)) => {
                    let _ = join.join();
                    Err(err)
                }
                Err(_) => Err("timed out waiting for overlay window creation".into()),
            }
        }

        pub fn apply(&self, op: PaintOperation) -> Result<(), String> {
            self.apply_with_image(op, None)
        }

        pub fn apply_with_image(
            &self,
            op: PaintOperation,
            image_payload: Option<ImagePayload>,
        ) -> Result<(), String> {
            // Issue #237: rich L1-only components must never silently fall back to a
            // degraded L0 Direct2D drawing. Fail loudly through the RPC error channel.
            if let Some(message) = l1_rich_component_gate_error(&op) {
                tracing::error!("{message}");
                return Err(message);
            }
            // Enqueue-and-return (issue #108): the IPC ack must not block the caller on a
            // paint ACK from the overlay thread. Ordering is preserved by the command queue
            // and the overlay thread presents after draining it.
            self.sender.send(OverlayCommand::Apply(Box::new(op), image_payload))
        }

        pub fn cancel_ephemeral(&self) -> Result<(), String> {
            self.sender.send(OverlayCommand::CancelEphemeral)
        }

        /// Hot-toggle SetWindowDisplayAffinity on the overlay thread, synchronously acked.
        pub fn set_capture_visible(&self, visible: bool) -> Result<(), String> {
            self.sender.set_capture_visible(visible)
        }

        pub fn state_snapshot(&self) -> Result<OverlayStateSnapshot, String> {
            self.sender.state_snapshot()
        }

        /// #374 P-3: controlled awakening-wave entry used by the layer1 RPC.
        pub fn awakening(&self, request: AwakeningRequest) -> Result<AwakeningOutcome, String> {
            self.sender.awakening(request)
        }

        pub fn command_sender(&self) -> OverlayCommandSender {
            self.sender.clone()
        }

        pub fn shutdown(mut self) -> Result<(), String> {
            self.signal_shutdown();
            if let Some(join) = self.join.take() {
                join.join()
                    .map_err(|_| "overlay thread panicked".to_string())??;
            }
            Ok(())
        }

        /// Signal-only shutdown usable through a shared reference: the overlay
        /// thread exits on the command; joining is best-effort ownership paths
        /// only (issue #89 — daemon teardown must never be skipped).
        pub fn signal_shutdown(&self) {
            let _ = self.sender.send(OverlayCommand::Shutdown);
        }
    }

    impl Drop for OverlayHandle {
        fn drop(&mut self) {
            if self.join.is_some() {
                let _ = self.sender.send(OverlayCommand::Shutdown);
                if let Some(join) = self.join.take() {
                    let _ = join.join();
                }
            }
        }
    }

    /// Build the IPC-visible outcome from an optional DComp snapshot. Even when
    /// the DComp pipeline is unavailable, the static texture budget is reported so
    /// structural verification always sees the slimmed allocation envelope.
    fn awakening_outcome_from_snapshot(
        action: &str,
        changed: bool,
        snapshot: Option<crate::overlay_dcomp::AwakeningWaveSnapshot>,
    ) -> AwakeningOutcome {
        match snapshot {
            Some(s) => AwakeningOutcome {
                action: action.to_string(),
                changed,
                available: true,
                active: s.active,
                generation: s.generation,
                ring_count: s.ring_count,
                center_x: s.center_x,
                center_y: s.center_y,
                max_radius_px: s.max_radius_px,
                duration_ms: s.duration_ms,
                texture_dim_px: s.texture_dim_px,
                texture_bytes: s.texture_bytes,
                texture_budget_bytes: s.texture_budget_bytes,
                placements: s.placements,
            },
            None => AwakeningOutcome {
                action: action.to_string(),
                changed,
                available: false,
                active: false,
                generation: 0,
                ring_count: 0,
                center_x: 0.0,
                center_y: 0.0,
                max_radius_px: 0.0,
                duration_ms: 0,
                texture_dim_px: crate::overlay_dcomp::AWAKENING_RING_TEXTURE_DIM_PX,
                texture_bytes: crate::overlay_dcomp::AWAKENING_RING_TEXTURE_BYTES,
                texture_budget_bytes: crate::overlay_dcomp::AWAKENING_RING_TEXTURE_BUDGET_BYTES,
                placements: Vec::new(),
            },
        }
    }

    /// #374 P-3: drop the temporary awakening window region + expiry timer. Also
    /// clears the low-level-hook hint so idle mouse moves never poke the overlay.
    fn clear_awakening_region(hwnd: HWND, state_ptr: *const OverlayWindowState) {
        if let Some(state) = unsafe { state_ptr.as_ref() } {
            if let Ok(mut slot) = state.awakening_region.lock() {
                *slot = None;
            }
        }
        AWAKENING_WAVE_ACTIVE.store(false, Ordering::SeqCst);
        unsafe {
            let _ = KillTimer(Some(hwnd), AWAKENING_WAVE_TIMER_ID);
        }
    }

    /// #374 P-3: the natural end of the opacity curves. Set the root dissolve too
    /// so the controller/status and the temporary region drop after one frame.
    fn expire_awakening_wave(hwnd: HWND, state_ptr: *const OverlayWindowState) {
        let _ = DCOMP_PIPELINE.with(|slot| {
            let mut borrow = slot.borrow_mut();
            if let Some(pipeline) = borrow.as_mut() {
                let _ = pipeline.dissolve_awakening_on_input_nack();
            }
        });
        clear_awakening_region(hwnd, state_ptr);
    }

    /// #374 P-3: execute one controlled awakening RPC on the overlay thread.
    /// Trigger failures fail closed: no region is exposed and the caller gets a
    /// clear Err; DComp unavailability is reported instead of silently succeeding.
    fn apply_awakening_request(
        hwnd: HWND,
        state_ptr: *const OverlayWindowState,
        request: AwakeningRequest,
    ) -> Result<AwakeningOutcome, String> {
        match request {
            AwakeningRequest::Status => {
                let snapshot = DCOMP_PIPELINE.with(|slot| {
                    slot.borrow()
                        .as_ref()
                        .and_then(|pipeline| pipeline.awakening_snapshot())
                });
                Ok(awakening_outcome_from_snapshot("status", false, snapshot))
            }
            AwakeningRequest::Trigger { max_radius_px, stagger_s, ring_duration_s } => {
                let triggered = DCOMP_PIPELINE.with(
                    |slot| -> Result<Option<crate::overlay_dcomp::AwakeningWaveSnapshot>, String> {
                        let mut borrow = slot.borrow_mut();
                        let Some(pipeline) = borrow.as_mut() else {
                            return Err("DComp overlay pipeline is unavailable; awakening wave failed closed".to_string());
                        };
                        pipeline
                            .trigger_awakening_wave(max_radius_px, stagger_s, ring_duration_s)
                            .map_err(|err| format!("awakening wave trigger failed: {err}"))?;
                        Ok(pipeline.awakening_snapshot())
                    },
                );
                let snapshot = match triggered {
                    Ok(snapshot) => snapshot,
                    Err(err) => {
                        clear_awakening_region(hwnd, state_ptr);
                        return Err(err);
                    }
                };
                let outcome = awakening_outcome_from_snapshot("trigger", true, snapshot);
                if let Some(state) = unsafe { state_ptr.as_ref() } {
                    if let Ok(mut slot) = state.awakening_region.lock() {
                        *slot = Some(AwakeningRegion {
                            center_x: outcome.center_x,
                            center_y: outcome.center_y,
                            radius_px: outcome.max_radius_px,
                            expires_at_ms: now_ms().saturating_add(outcome.duration_ms),
                        });
                    }
                }
                AWAKENING_WAVE_ACTIVE.store(true, Ordering::SeqCst);
                let timer_ms = outcome
                    .duration_ms
                    .saturating_add(16)
                    .min(u64::from(u32::MAX)) as u32;
                unsafe {
                    let _ = SetTimer(Some(hwnd), AWAKENING_WAVE_TIMER_ID, timer_ms, None);
                }
                Ok(outcome)
            }
            AwakeningRequest::Dissolve { reason } => {
                let _ = reason; // caller-supplied observability tag (e.g. input.nack)
                let result = DCOMP_PIPELINE.with(
                    |slot| -> Result<(bool, Option<crate::overlay_dcomp::AwakeningWaveSnapshot>), String> {
                        let mut borrow = slot.borrow_mut();
                        let Some(pipeline) = borrow.as_mut() else {
                            return Ok((false, None));
                        };
                        let changed = pipeline.dissolve_awakening_on_input_nack()?;
                        Ok((changed, pipeline.awakening_snapshot()))
                    },
                );
                clear_awakening_region(hwnd, state_ptr);
                let (changed, snapshot) = result?;
                Ok(awakening_outcome_from_snapshot("dissolve", changed, snapshot))
            }
        }
    }

    /// #374 P-3: translate the overlay-client awakening square into the screen-space
    /// rect consumed by `combine_rect_into_region`. Adds a 2 px safety margin.
    fn awakening_region_rect(
        region: &AwakeningRegion,
        origin_x: i32,
        origin_y: i32,
    ) -> Option<Rect> {
        let margin = 2.0f32;
        let left = (region.center_x - region.radius_px - margin).floor();
        let top = (region.center_y - region.radius_px - margin).floor();
        let right = (region.center_x + region.radius_px + margin).ceil();
        let bottom = (region.center_y + region.radius_px + margin).ceil();
        if !left.is_finite() || !top.is_finite() || !right.is_finite() || !bottom.is_finite() {
            return None;
        }
        let width = right - left;
        let height = bottom - top;
        if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
            return None;
        }
        Some(Rect {
            x: origin_x.saturating_add(left as i32),
            y: origin_y.saturating_add(top as i32),
            width: width as i32,
            height: height as i32,
        })
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn overlay_thread(
        rx: mpsc::Receiver<OverlayCommand>,
        ready_tx: mpsc::Sender<Result<(), String>>,
        thread_id: Arc<AtomicU32>,
    ) -> Result<(), String> {
        // Direct2D/DirectWrite are COM-based; initialize an STA for the lifetime of the
        // overlay thread so the hardware painter can initialize (issue #67 P0-2).
        unsafe {
            use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        }
        // Warm the shared font database before the first SVG arrives: the background scan
        // takes 250-800ms, and starting it here means user-facing diagrams almost never
        // hit the fontless first-render path at all (issue #74).
        crate::diagram::prewarm_fontdb();
        unsafe {
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            let _ = SetProcessDPIAware();
        }

        let state = Box::new(OverlayWindowState {
            backbuffer: Mutex::new(None),
            patches: Mutex::new(Vec::new()),
            anchor_lifecycle: Mutex::new(AnchorLifecycle::new()),
            content_versions: Mutex::new(std::collections::HashMap::new()),
            next_content_version: AtomicU64::new(0),
            virtual_tile_route_totals: Mutex::new(VirtualTileRoutePlanTotals::default()),
            awakening_region: Mutex::new(None),
        });
        let state_ptr = Box::into_raw(state);
        let hwnd = match create_overlay_window(state_ptr) {
            Ok(hwnd) => hwnd,
            Err(err) => {
                unsafe { drop(Box::from_raw(state_ptr)) };
                let _ = ready_tx.send(Err(err.clone()));
                return Err(err);
            }
        };

        let current_thread_id = unsafe { windows::Win32::System::Threading::GetCurrentThreadId() };
        thread_id.store(current_thread_id, Ordering::SeqCst);
        OVERLAY_THREAD_ID.store(current_thread_id, Ordering::SeqCst);
        OVERLAY_HWND.store(hwnd.0 as isize, Ordering::SeqCst);
        let event_hooks = unsafe {
            [
                SetWinEventHook(
                    EVENT_SYSTEM_FOREGROUND,
                    EVENT_SYSTEM_FOREGROUND,
                    None,
                    Some(overlay_win_event_proc),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT,
                ),
                SetWinEventHook(
                    EVENT_OBJECT_LOCATIONCHANGE,
                    EVENT_OBJECT_LOCATIONCHANGE,
                    None,
                    Some(overlay_win_event_proc),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT,
                ),
                SetWinEventHook(
                    EVENT_SYSTEM_MINIMIZESTART,
                    EVENT_SYSTEM_MINIMIZEEND,
                    None,
                    Some(overlay_win_event_proc),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT,
                ),
                // A tab/document change in a browser keeps the same HWND but changes the
                // window title; this is the cheap trigger to re-evaluate scoped anchors.
                SetWinEventHook(
                    EVENT_OBJECT_NAMECHANGE,
                    EVENT_OBJECT_NAMECHANGE,
                    None,
                    Some(overlay_win_event_proc),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT,
                ),
                // Reclaim wheel-fallback accumulators when an anchored host closes; when
                // no anchors exist the handler returns immediately (Model-Bound Only).
                SetWinEventHook(
                    EVENT_OBJECT_DESTROY,
                    EVENT_OBJECT_DESTROY,
                    None,
                    Some(overlay_win_event_proc),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT,
                ),
            ]
        };
        refresh_overlay_region(hwnd, state_ptr);
        let _ = ready_tx.send(Ok(()));

        let mut should_quit = false;
        let mut region_dirty = false;
        let mut message = MSG::default();
        while !should_quit {
            let result = unsafe { GetMessageW(&mut message, None, 0, 0) }.0;
            if result <= 0 {
                break;
            }
            let timer_id = if message.message == WM_TIMER { message.wParam.0 } else { 0 };
            if message.message == WM_NEWTYPE_REGION || timer_id == ANCHOR_RECHECK_TIMER_ID {
                region_dirty = true;
            }
            if timer_id == AWAKENING_WAVE_TIMER_ID {
                // #374 P-3: opacity curves finished — dissolve the root and drop
                // the temporary awakening window region on this refresh.
                expire_awakening_wave(hwnd, state_ptr);
                region_dirty = true;
            }
            unsafe {
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
            while let Ok(command) = rx.try_recv() {
                match command {
                    OverlayCommand::Apply(op, image_payload) => {
                        if let Some(state) = unsafe { state_ptr.as_ref() } {
                            let effect = patch_version_effect(&op);
                            let mut patches = state
                                .patches
                                .lock()
                                .map_err(|_| "overlay patch mutex poisoned".to_string())?;
                            apply_patch_operation_with_image(&mut patches, *op, image_payload);
                            prune_expired(&mut patches, now_ms());
                            if let Ok(mut versions) = state.content_versions.lock() {
                                match effect {
                                    PatchVersionEffect::Bump(id) => {
                                        let next = state
                                            .next_content_version
                                            .fetch_add(1, Ordering::Relaxed)
                                            + 1;
                                        versions.insert(id, next);
                                    }
                                    PatchVersionEffect::Remove(id) => {
                                        versions.remove(&id);
                                    }
                                    PatchVersionEffect::Clear => versions.clear(),
                                }
                                if versions.len() > patches.len().saturating_mul(2).max(64) {
                                    let live: std::collections::HashSet<&str> =
                                        patches.iter().map(|p| p.id.as_str()).collect();
                                    versions.retain(|id, _| live.contains(id.as_str()));
                                }
                            }
                        }
                        region_dirty = true;
                    }
                    OverlayCommand::SetCaptureVisible { visible, reply } => {
                        let hwnd = HWND(OVERLAY_HWND.load(Ordering::SeqCst) as *mut core::ffi::c_void);
                        let affinity = if visible { WDA_NONE } else { WDA_EXCLUDEFROMCAPTURE };
                        let result = unsafe { SetWindowDisplayAffinity(hwnd, affinity) }
                            .map_err(|err| format!("SetWindowDisplayAffinity failed: {err}"));
                        if result.is_ok() {
                            OVERLAY_CAPTURE_VISIBLE.store(visible, Ordering::SeqCst);
                        }
                        let _ = reply.send(result);
                    }
                    OverlayCommand::ReadState { reply } => {
                        let result = (|| -> Result<OverlayStateSnapshot, String> {
                            let state = unsafe { state_ptr.as_ref() }
                                .ok_or_else(|| "overlay window state unavailable".to_string())?;
                            let patches = state.patches.lock()
                                .map_err(|_| "overlay patch mutex poisoned".to_string())?;
                            let now = now_ms();
                            let components = patches.iter()
                                .filter(|patch| patch.ttl_ms.is_none_or(|ttl| now.saturating_sub(patch.created_at) < ttl))
                                .map(|patch| OverlayStateComponent {
                                    id: patch.id.clone(),
                                    kind: serde_json::to_value(&patch.kind).ok()
                                        .and_then(|value| value.as_str().map(str::to_string))
                                        .unwrap_or_else(|| format!("{:?}", patch.kind)),
                                    bounds: leader_aware_patch_bounds(patch),
                                    l1_owned: crate::webview2_layer::l1_owns_id(&patch.id),
                                })
                                .collect();
                            let ex_style = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32;
                            Ok(OverlayStateSnapshot {
                                components,
                                ex_style,
                                capture_visible: OVERLAY_CAPTURE_VISIBLE.load(Ordering::SeqCst),
                            })
                        })();
                        let _ = reply.send(result);
                    }
                    OverlayCommand::CancelEphemeral => {
                        if let Some(state) = unsafe { state_ptr.as_ref() } {
                            let mut patches = state
                                .patches
                                .lock()
                                .map_err(|_| "overlay patch mutex poisoned".to_string())?;
                            let owned_ephemeral: Vec<String> = patches
                                .iter()
                                .filter(|patch| {
                                    patch.ephemeral
                                        && crate::webview2_layer::l1_owns_id(&patch.id)
                                })
                                .map(|patch| patch.id.clone())
                                .collect();
                            for id in &owned_ephemeral {
                                crate::webview2_layer::queue_json(
                                    serde_json::json!({"kind": "lifecycle", "op": "remove", "id": id})
                                        .to_string(),
                                );
                                crate::webview2_layer::l1_unregister(id);
                            }
                            patches.retain(|patch| !patch.ephemeral);
                        }
                        region_dirty = true;
                    }
                    OverlayCommand::Awakening { request, reply } => {
                        let is_status = matches!(&request, AwakeningRequest::Status);
                        let result = apply_awakening_request(hwnd, state_ptr, request);
                        if !is_status {
                            // Even a failed trigger clears the awakening region and
                            // commits a fail-closed root opacity; force the redraw.
                            region_dirty = true;
                        }
                        let _ = reply.send(result);
                    }
                    OverlayCommand::AwakeningInputNack => {
                        // #374 P-3: physical input.nack path — snap the root opacity
                        // to 0.0 and drop the temporary wave region in one frame.
                        let changed = DCOMP_PIPELINE.with(|slot| {
                            let mut borrow = slot.borrow_mut();
                            borrow
                                .as_mut()
                                .and_then(|pipeline| pipeline.dissolve_awakening_on_input_nack().ok())
                                .unwrap_or(false)
                        });
                        if changed {
                            clear_awakening_region(hwnd, state_ptr);
                            region_dirty = true;
                        }
                    }
                    OverlayCommand::Shutdown => {
                        should_quit = true;
                        break;
                    }
                }
            }
            if should_quit {
                // Exit promptly (issue #108): never recompute the region, present, or pump
                // queued host JSON after a shutdown command — teardown races with window
                // destruction otherwise.
                break;
            }
            if region_dirty {
                if overlay_diag_enabled() {
                    let now = now_ms();
                    let last = DIAG_LAST_LOG_MS.load(Ordering::Relaxed);
                    if last == 0 { DIAG_LAST_LOG_MS.store(now, Ordering::Relaxed); }
                    else if now.saturating_sub(last) >= 1000 {
                        tracing::info!(
                            location = DIAG_EVENT_LOCATION.swap(0, Ordering::Relaxed),
                            foreground = DIAG_EVENT_FOREGROUND.swap(0, Ordering::Relaxed),
                            minimize = DIAG_EVENT_MINIMIZE.swap(0, Ordering::Relaxed),
                            other = DIAG_EVENT_OTHER.swap(0, Ordering::Relaxed),
                            repaint_requests = DIAG_REPAINT_REQUESTS.swap(0, Ordering::Relaxed),
                            region_refreshes = DIAG_REGION_REFRESHES.swap(0, Ordering::Relaxed),
                            "overlay repaint diagnostics"
                        );
                        DIAG_LAST_LOG_MS.store(now, Ordering::Relaxed);
                    }
                }
                // Collapse bursts: every queued WM_NEWTYPE_REGION only marks dirty state,
                // and the recompute below rebuilds the region from live window geometry,
                // so draining the backlog here turns an N-event burst into one recompute
                // instead of N (issue #65 P0 storm fix without dropping the final event).
                loop {
                    let mut extra = MSG::default();
                    let has_more = unsafe {
                        PeekMessageW(&mut extra, None, WM_NEWTYPE_REGION, WM_NEWTYPE_REGION, PM_REMOVE)
                    };
                    if !has_more.as_bool() {
                        break;
                    }
                }
                refresh_overlay_region(hwnd, state_ptr);
                DIAG_REGION_REFRESHES.fetch_add(1, Ordering::Relaxed);
                region_dirty = false;
            }
            // Forward queued L1 component JSON into the WebView2 host page — overlay
            // thread only, no-op when the layer is absent (issue #79 upgrade B).
            crate::webview2_layer::pump_outbox();
        }

        unsafe {
            for hook in event_hooks {
                if !hook.is_invalid() {
                    let _ = UnhookWinEvent(hook);
                }
            }
            let _ = DestroyWindow(hwnd);
            drop(Box::from_raw(state_ptr));
        }
        thread_id.store(0, Ordering::SeqCst);
        OVERLAY_HWND.store(0, Ordering::SeqCst);
        OVERLAY_CAPTURE_VISIBLE.store(false, Ordering::SeqCst);
        AWAKENING_WAVE_ACTIVE.store(false, Ordering::SeqCst);
        OVERLAY_THREAD_ID.store(0, Ordering::SeqCst);
        Ok(())
    }

    /// Pure filter for overlay WinEvent -> WM_NEWTYPE_REGION forwarding. Own-window
    /// location events are a self-feedback loop: SetWindowRgn() emits them, so
    /// re-posting them rebuilds the region synchronously forever (Round86).
    fn overlay_event_is_relevant_for(
        event_hwnd: isize,
        id_object: i32,
        id_child: i32,
        overlay_hwnd: isize,
    ) -> bool {
        id_object == 0 // OBJID_WINDOW
            && id_child == 0
            && (overlay_hwnd == 0 || event_hwnd != overlay_hwnd)
    }

    unsafe extern "system" fn overlay_win_event_proc(
        _hook: HWINEVENTHOOK,
        event: u32,
        hwnd: HWND,
        id_object: i32,
        id_child: i32,
        _event_thread: u32,
        _event_time: u32,
    ) {
        // Only whole-window geometry/foreground changes matter for anchoring. Caret,
        // cursor and child-object events are the overwhelming majority of the storm.
        if !overlay_event_is_relevant_for(
            hwnd.0 as isize,
            id_object,
            id_child,
            OVERLAY_HWND.load(Ordering::SeqCst),
        ) {
            return;
        }
        // The destroy hook only exists to reclaim wheel-fallback state for anchored
        // windows; with nothing anchored there is nothing to refresh.
        if event == EVENT_OBJECT_DESTROY && !crate::mousewheel_anchor::has_active_anchors() {
            return;
        }
        if overlay_diag_enabled() {
            if event == EVENT_SYSTEM_FOREGROUND { DIAG_EVENT_FOREGROUND.fetch_add(1, Ordering::Relaxed); }
            else if event == EVENT_OBJECT_LOCATIONCHANGE { DIAG_EVENT_LOCATION.fetch_add(1, Ordering::Relaxed); }
            else if event == EVENT_SYSTEM_MINIMIZESTART || event == EVENT_SYSTEM_MINIMIZEEND { DIAG_EVENT_MINIMIZE.fetch_add(1, Ordering::Relaxed); }
            else { DIAG_EVENT_OTHER.fetch_add(1, Ordering::Relaxed); }
            let n = DIAG_EVENT_SAMPLES.fetch_add(1, Ordering::Relaxed);
            if n < 24 {
                let mut class = [0u16; 128];
                let len = unsafe { windows::Win32::UI::WindowsAndMessaging::GetClassNameW(hwnd, &mut class) } as usize;
                tracing::info!(event, hwnd = hwnd.0 as isize, class = %String::from_utf16_lossy(&class[..len]), "overlay winevent sample");
            }
        }
        let tid = OVERLAY_THREAD_ID.load(Ordering::SeqCst);
        if tid != 0 {
            // No dropping throttle here (issue #65 P0 follow-up): the final event of a
            // geometry burst must never be lost or anchored patches freeze at stale
            // positions. Burst cost is instead collapsed in the message handler, which
            // drains queued WM_NEWTYPE_REGION messages into one recompute.
            unsafe {
                let _ = PostThreadMessageW(tid, WM_NEWTYPE_REGION, WPARAM(0), LPARAM(0));
            }
        }
    }

    pub fn platform_request_repaint() {
        if overlay_diag_enabled() { DIAG_REPAINT_REQUESTS.fetch_add(1, Ordering::Relaxed); }
        let tid = OVERLAY_THREAD_ID.load(Ordering::SeqCst);
        if tid != 0 {
            unsafe {
                let _ = PostThreadMessageW(tid, WM_NEWTYPE_REGION, WPARAM(0), LPARAM(0));
            }
        }
    }

    fn create_overlay_window(state: *mut OverlayWindowState) -> Result<HWND, String> {
        let class_name = wide("newtype.layer1.overlay");
        let window_name = wide("newtype layer1 overlay");
        unsafe {
            let module = GetModuleHandleW(PCWSTR::null()).map_err(|err| err.to_string())?;
            // Round71: GCLP_HCURSOR must be the arrow, never 0. A null class cursor
            // makes Windows fall back to the shared busy/spinning cursor on hover.
            let arrow_cursor = LoadCursorW(None, IDC_ARROW)
                .map_err(|err| format!("LoadCursorW(IDC_ARROW) failed: {err}"))?;
            let class = WNDCLASSW {
                lpfnWndProc: Some(overlay_wndproc),
                hInstance: windows::Win32::Foundation::HINSTANCE(module.0),
                hCursor: arrow_cursor,
                lpszClassName: PCWSTR::from_raw(class_name.as_ptr()),
                ..Default::default()
            };
            if RegisterClassW(&class) == 0 {
                let err = std::io::Error::last_os_error();
                if err.raw_os_error() != Some(1410) {
                    return Err(format!("RegisterClassW failed: {err}"));
                }
            }

            let x = GetSystemMetrics(SM_XVIRTUALSCREEN);
            let y = GetSystemMetrics(SM_YVIRTUALSCREEN);
            let width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            let height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
            if width <= 0 || height <= 0 {
                return Err("virtual screen metrics unavailable".into());
            }
            let hwnd = CreateWindowExW(
                WINDOW_EX_STYLE(CLICK_THROUGH_EX_STYLE),
                PCWSTR::from_raw(class_name.as_ptr()),
                PCWSTR::from_raw(window_name.as_ptr()),
                WINDOW_STYLE(OVERLAY_WINDOW_STYLE),
                x,
                y,
                width,
                height,
                None,
                None,
                Some(windows::Win32::Foundation::HINSTANCE(module.0)),
                Some(state.cast()),
            )
            .map_err(|err| format!("CreateWindowExW failed: {err}"))?;

            // NOTE: SetLayeredWindowAttributes must not be used on this window. MSDN
            // documents that once it is called for a layered window, every subsequent
            // UpdateLayeredWindow call fails with ERROR_INVALID_PARAMETER until the
            // layering style bit is cleared and set again. Transparency is applied
            // per-present through UpdateLayeredWindow(ULW_COLORKEY) instead.
            // Fail-closed default: WDA_EXCLUDEFROMCAPTURE unless the explicit env override
            // or the persisted settings.json opt-in says capture-visible. Release builds
            // must honor the persisted tray/runtime choice exactly like debug builds; the
            // old release-only false lock made standalone capture toggles ineffective.
            let persisted_capture_visible = crate::tray::read_tray_settings_file(
                &crate::tray::tray_settings_path(),
            ).overlay_capture_visible;
            let initial_capture_visible = super::overlay_capture_visible_startup(
                std::env::var("NEWTYPE_OVERLAY_CAPTURE_VISIBLE").ok().as_deref(),
                persisted_capture_visible,
            );
            OVERLAY_CAPTURE_VISIBLE.store(initial_capture_visible, Ordering::SeqCst);
            if !initial_capture_visible {
                SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)
                    .map_err(|err| format!("WDA_EXCLUDEFROMCAPTURE failed closed: {err}"))?;
            }
            SetWindowPos(
                hwnd,
                Some(HWND_TOPMOST),
                x,
                y,
                width,
                height,
                SWP_NOACTIVATE,
            )
            .map_err(|err| format!("SetWindowPos failed: {err}"))?;
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            Ok(hwnd)
        }
    }

    fn apply_overlay_arrow_cursor() -> bool {
        match unsafe { LoadCursorW(None, IDC_ARROW) } {
            Ok(cursor) => {
                unsafe {
                    let _ = SetCursor(Some(cursor));
                }
                true
            }
            Err(_) => false,
        }
    }

    /// Round99: after WS_EX_LAYERED is removed, WM_NCHITTEST returns
    /// HTTRANSPARENT so Windows sends WM_SETCURSOR to the window below instead
    /// of this overlay; the WM_SETCURSOR handler above is therefore not reached
    /// on hover. Reset a stale system wait/app-starting handle during the
    /// hit-test message that is guaranteed to arrive. Only busy handles are
    /// replaced, preserving an underlying app's arrow/hand/ibeam pointer.
    unsafe fn restore_overlay_cursor_from_busy() -> bool {
        let current = GetCursor().0 as usize;
        if current == 0 { return false; }
        let wait = LoadCursorW(None, IDC_WAIT).map(|cursor| cursor.0 as usize).unwrap_or(0);
        let appstarting = LoadCursorW(None, IDC_APPSTARTING).map(|cursor| cursor.0 as usize).unwrap_or(0);
        if overlay_cursor_handle_needs_arrow_reset(current, wait, appstarting) {
            apply_overlay_arrow_cursor()
        } else {
            false
        }
    }

    unsafe extern "system" fn overlay_wndproc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            // Round71/98: explicit HTTRANSPARENT keeps the DirectComposition overlay
            // click-through after WS_EX_LAYERED is stripped. This is UNCONDITIONAL:
            // never gate the hit-test answer on the transient live ex-style bit
            // (WS_EX_TRANSPARENT can be cleared during the layered -> DComp style
            // transition, letting DefWindowProc turn the full-screen overlay into a
            // hit target and install the busy/spinning cursor). The overlay has no
            // interactive client mode; without this every hover gets the wrong
            // cursor. Never fall back to DefWindowProc for WM_NCHITTEST.
            WM_NCHITTEST => {
                // Round99: WM_SETCURSOR is bypassed when this returns HTTRANSPARENT;
                // clear any stale wait/app-starting cursor here, before handing the
                // hit-test to the underlying window/pointing system.
                let _ = restore_overlay_cursor_from_busy();
                match overlay_wndproc_pure_result(msg, false, false) {
                    Some(result) => LRESULT(result),
                    None => DefWindowProcW(hwnd, msg, wparam, lparam),
                }
            }
            // Round71/98: never let DefWindowProc choose a busy/spinning cursor for
            // the overlay. Set IDC_ARROW and return TRUE so hover stays neutral even
            // when the non-layered window briefly loses WS_EX_TRANSPARENT. If the
            // arrow load itself fails, fall back to the class cursor (WNDCLASSW
            // already has IDC_ARROW) instead of falsely claiming it was handled.
            WM_SETCURSOR => {
                let cursor_applied = apply_overlay_arrow_cursor();
                match overlay_wndproc_pure_result(msg, false, cursor_applied) {
                    Some(result) => LRESULT(result),
                    None => DefWindowProcW(hwnd, msg, wparam, lparam),
                }
            }
            WM_NCCREATE => {
                let create = &*(lparam.0 as *const CREATESTRUCTW);
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, create.lpCreateParams as isize);
                DefWindowProcW(hwnd, msg, wparam, lparam)
            }
            WM_PAINT => {
                // Frames are presented atomically through UpdateLayeredWindow; painting here
                // would composite non-atomically and flicker, so this handler only validates
                // the window region if the system ever sends a legacy paint request.
                let mut paint = PAINTSTRUCT::default();
                let _ = BeginPaint(hwnd, &mut paint);
                let _ = EndPaint(hwnd, &paint);
                LRESULT(0)
            }
            WM_DESTROY => LRESULT(0),
            WM_DISPLAYCHANGE => {
                // Monitor arrangement/resolution changed (issue #83): lparam only
                // carries the PRIMARY display size — on a multi-monitor setup the
                // virtual screen can grow a negative origin and both the layered
                // overlay window and the L1 WebView2 surface must be repositioned
                // to the real virtual extent or content anchors drift.
                let (vx, vy, vw, vh) = unsafe {
                    (
                        GetSystemMetrics(SM_XVIRTUALSCREEN),
                        GetSystemMetrics(SM_YVIRTUALSCREEN),
                        GetSystemMetrics(SM_CXVIRTUALSCREEN),
                        GetSystemMetrics(SM_CYVIRTUALSCREEN),
                    )
                };
                let _ = unsafe {
                    SetWindowPos(
                        hwnd,
                        None,
                        vx,
                        vy,
                        vw.max(1),
                        vh.max(1),
                        SWP_NOACTIVATE | SWP_NOZORDER,
                    )
                };
                crate::webview2_layer::resize_bounds(vw.max(1), vh.max(1));
                // Recompute the window region and repaint for the new virtual extent
                // (issue #108): without this the layered window keeps the stale region
                // and content stays clipped at the old monitor arrangement.
                platform_request_repaint();
                DefWindowProcW(hwnd, msg, wparam, lparam)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    fn hwnd_from_isize(value: isize) -> HWND {
        HWND(value as *mut core::ffi::c_void)
    }

    fn host_client_screen_rect(hwnd_value: isize) -> Option<Rect> {
        if hwnd_value == 0 {
            return None;
        }
        let hwnd = hwnd_from_isize(hwnd_value);
        unsafe {
            if !IsWindowVisible(hwnd).as_bool() {
                return None;
            }
            let mut client = RECT::default();
            GetClientRect(hwnd, &mut client).ok()?;
            let mut origin = windows::Win32::Foundation::POINT { x: 0, y: 0 };
            if !ClientToScreen(hwnd, &mut origin).as_bool() {
                return None;
            }
            let width = i64::from(client.right) - i64::from(client.left);
            let height = i64::from(client.bottom) - i64::from(client.top);
            if width <= 0
                || height <= 0
                || width > i64::from(i32::MAX)
                || height > i64::from(i32::MAX)
            {
                return None;
            }
            Some(Rect {
                x: origin.x,
                y: origin.y,
                width: width as i32,
                height: height as i32,
            })
        }
    }

    /// Live observations for document-scoped anchors only. `document_identity_async` is the
    /// same UIA/title/URL fingerprint source the window-info RPC exposes as documentHash;
    /// no synchronous cross-process UIA call is made on the overlay thread.
    fn anchor_window_observations(keys: &[AnchorKey]) -> Vec<(u64, bool, Option<String>)> {
        let mut seen = std::collections::BTreeSet::new();
        let mut observations = Vec::new();
        for key in keys {
            if !seen.insert(key.anchor_hwnd) { continue; }
            let hwnd_value = key.anchor_hwnd as isize;
            let hwnd = hwnd_from_isize(hwnd_value);
            let alive = hwnd_value != 0 && unsafe {
                windows::Win32::UI::WindowsAndMessaging::IsWindow(Some(hwnd)).as_bool()
            };
            let active_document = alive.then(|| crate::document::document_identity_async(hwnd_value))
                .flatten()
                .and_then(|identity| identity.hash.or(identity.uri));
            observations.push((key.anchor_hwnd, alive, active_document));
        }
        observations
    }

    #[derive(Debug, Clone, Copy)]
    struct LiveScrollState {
        x_ratio: Option<f32>,
        y_ratio: Option<f32>,
        x_view_percent: f32,
        y_view_percent: f32,
    }

    fn live_scroll_state(hwnd_value: isize) -> Option<LiveScrollState> {
        crate::scroll::scroll_state_async(hwnd_value).map(|state| LiveScrollState {
            x_ratio: state.x_ratio,
            y_ratio: state.y_ratio,
            x_view_percent: state.x_view_percent,
            y_view_percent: state.y_view_percent,
        })
    }

    fn scroll_baseline_ratios(
        patch: &OverlayPatch,
        scroll: LiveScrollState,
    ) -> (Option<f32>, Option<f32>) {
        let anchor = patch
            .anchor
            .as_ref()
            .expect("scroll baseline requires an anchored patch");
        if anchor.scroll_x_ratio.is_some() && anchor.scroll_y_ratio.is_some() {
            return (anchor.scroll_x_ratio, anchor.scroll_y_ratio);
        }
        type ScrollBaselines = Mutex<std::collections::HashMap<String, (Option<f32>, Option<f32>)>>;
        static BASELINES: std::sync::OnceLock<ScrollBaselines> = std::sync::OnceLock::new();
        let cache = BASELINES.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
        if let Ok(mut cache) = cache.lock() {
            let key = format!("{}:{}", patch.id, anchor.hwnd);
            // Bounded eviction (issue #108): clearing the whole map on overflow throws
            // away every live scroll baseline at once. Drop one unrelated entry instead.
            if cache.len() >= 512 && !cache.contains_key(&key) {
                if let Some(evict) = cache.keys().next().cloned() {
                    cache.remove(&evict);
                }
            }
            let entry = cache.entry(key).or_insert((scroll.x_ratio, scroll.y_ratio));
            (
                anchor.scroll_x_ratio.or(entry.0),
                anchor.scroll_y_ratio.or(entry.1),
            )
        } else {
            (
                anchor.scroll_x_ratio.or(scroll.x_ratio),
                anchor.scroll_y_ratio.or(scroll.y_ratio),
            )
        }
    }

    /// Match UIA's existing baseline semantics but never lose a wheel-only scroll:
    /// `observe_uia_scroll_fallback` checks the latest ratios so a real ScrollPattern
    /// ratio change wins (and clears that axis' accumulator), while unavailable or
    /// unchanged UIA lets the accumulated real wheel delta drive the anchor.
    fn wheel_fallback_scroll_pixels(
        hwnd_value: isize,
        client: Rect,
        scroll: Option<LiveScrollState>,
    ) -> (f32, f32) {
        let raw = crate::mousewheel_anchor::observe_uia_scroll_fallback(
            hwnd_value as u64,
            scroll.and_then(|state| state.x_ratio),
            scroll.and_then(|state| state.y_ratio),
        );
        if raw.x == 0 && raw.y == 0 {
            return (0.0, 0.0);
        }
        let dpi_raw = unsafe { GetDpiForWindow(hwnd_from_isize(hwnd_value)) };
        let dpi = if dpi_raw == 0 { 96 } else { dpi_raw };
        let lines = crate::mousewheel_anchor::system_wheel_scroll_lines_per_notch();
        crate::mousewheel_anchor::wheel_raw_delta_to_scroll_pixels(
            raw,
            lines,
            dpi,
            client.width.max(0) as u32,
            client.height.max(0) as u32,
        )
    }

    /// Publish the visible anchored HWND/document signature to the wheel tracker
    /// (Model-Bound Only). The signature is derived AFTER document-scoped patch
    /// filtering, so a documentKey switch, hidden document, window close or anchor
    /// clear naturally resets or drops that HWND's accumulator.
    fn sync_mousewheel_anchor_windows(patches: &[OverlayPatch]) {
        let mut by_hwnd: std::collections::BTreeMap<u64, std::collections::BTreeSet<Option<String>>> =
            std::collections::BTreeMap::new();
        for patch in patches {
            let Some(anchor) = patch.anchor.as_ref() else { continue; };
            by_hwnd.entry(anchor.hwnd as u64).or_default().insert(anchor.document_key.clone());
        }
        let active: Vec<(u64, Vec<Option<String>>)> = by_hwnd
            .into_iter()
            .filter(|(hwnd, _)| {
                let hwnd_value = *hwnd as isize;
                hwnd_value != 0 && unsafe {
                    windows::Win32::UI::WindowsAndMessaging::IsWindow(Some(hwnd_from_isize(hwnd_value))).as_bool()
                }
            })
            .map(|(hwnd, docs)| (hwnd, docs.into_iter().collect()))
            .collect();
        crate::mousewheel_anchor::sync_anchored_windows(&active);
    }

    fn resolved_patch_rect(patch: &OverlayPatch) -> Rect {
        let Some(anchor) = patch.anchor.as_ref() else {
            return patch.rect;
        };
        let Some(client) = host_client_screen_rect(anchor.hwnd) else {
            return Rect {
                x: patch.rect.x,
                y: patch.rect.y,
                width: 0,
                height: 0,
            };
        };
        let (mut scroll_dx, mut scroll_dy) = (0.0_f32, 0.0_f32);
        // Even when the caller did not know the host's initial scroll position, treat the
        // first asynchronously observed position as the baseline. This keeps first paint fast
        // while still making document ink track subsequent scrolling without model refreshes.
        let scroll = live_scroll_state(anchor.hwnd);
        if let Some(scroll) = scroll {
            let (anchor_x_ratio, anchor_y_ratio) = scroll_baseline_ratios(patch, scroll);
            if let (Some(anchor_ratio), Some(current_ratio)) = (anchor_x_ratio, scroll.x_ratio) {
                scroll_dx = scroll_delta_px(
                    anchor_ratio,
                    current_ratio,
                    scroll.x_view_percent,
                    client.width.max(0) as u32,
                );
            }
            if let (Some(anchor_ratio), Some(current_ratio)) = (anchor_y_ratio, scroll.y_ratio) {
                scroll_dy = scroll_delta_px(
                    anchor_ratio,
                    current_ratio,
                    scroll.y_view_percent,
                    client.height.max(0) as u32,
                );
            }
        }
        let (fallback_dx, fallback_dy) = wheel_fallback_scroll_pixels(anchor.hwnd, client, scroll);
        scroll_dx += fallback_dx;
        scroll_dy += fallback_dy;
        resolve_anchor_screen_rect(anchor, client, scroll_dx, scroll_dy)
    }

    fn resolved_leader_point(patch: &OverlayPatch, target: LeaderPoint) -> Option<(i32, i32)> {
        let Some(anchor) = patch.anchor.as_ref() else {
            return Some((super::finite_round_i32(target.x)?, super::finite_round_i32(target.y)?));
        };
        let client = host_client_screen_rect(anchor.hwnd)?;
        let (mut x, mut y) = match anchor.coordinate_space {
            crate::protocol::AnchorCoordinateSpace::ClientPixels => (target.x, target.y),
            crate::protocol::AnchorCoordinateSpace::ClientNormalized => (
                target.x * client.width as f32,
                target.y * client.height as f32,
            ),
        };
        if !x.is_finite() || !y.is_finite() {
            return None;
        }
        let scroll = live_scroll_state(anchor.hwnd);
        if let Some(scroll) = scroll {
            let (anchor_x_ratio, anchor_y_ratio) = scroll_baseline_ratios(patch, scroll);
            if let (Some(anchor_ratio), Some(current_ratio)) = (anchor_x_ratio, scroll.x_ratio) {
                x -= scroll_delta_px(
                    anchor_ratio,
                    current_ratio,
                    scroll.x_view_percent,
                    client.width.max(0) as u32,
                );
            }
            if let (Some(anchor_ratio), Some(current_ratio)) = (anchor_y_ratio, scroll.y_ratio) {
                y -= scroll_delta_px(
                    anchor_ratio,
                    current_ratio,
                    scroll.y_view_percent,
                    client.height.max(0) as u32,
                );
            }
        }
        let (fallback_dx, fallback_dy) = wheel_fallback_scroll_pixels(anchor.hwnd, client, scroll);
        x -= fallback_dx;
        y -= fallback_dy;
        if !x.is_finite() || !y.is_finite() {
            return None;
        }
        let rx = super::finite_round_i32(x)?;
        let ry = super::finite_round_i32(y)?;
        Some((client.x.checked_add(rx)?, client.y.checked_add(ry)?))
    }

    fn union_rect(a: Rect, b: Rect) -> Rect {
        let left = i64::from(a.x).min(i64::from(b.x));
        let top = i64::from(a.y).min(i64::from(b.y));
        let right = rect_right_i64(a).max(rect_right_i64(b));
        let bottom = rect_bottom_i64(a).max(rect_bottom_i64(b));
        Rect {
            x: left as i32,
            y: top as i32,
            width: (right - left).clamp(0, i64::from(i32::MAX)) as i32,
            height: (bottom - top).clamp(0, i64::from(i32::MAX)) as i32,
        }
    }

    fn leader_aware_patch_bounds(patch: &OverlayPatch) -> Rect {
        let patch_rect = resolved_patch_rect(patch);
        let Some(target) = patch.leader_to else {
            return patch_rect;
        };
        let Some((target_x, target_y)) = resolved_leader_point(patch, target) else {
            return patch_rect;
        };
        // A diagonal leader needs its conservative bounding box inside the window region.
        // The empty pixels remain black/color-keyed transparent, while the 1px stroke is visible.
        // i64: center/extents of extreme patch rects cannot overflow before clamping.
        let start_x = i64::from(patch_rect.x) + i64::from(patch_rect.width) / 2;
        let start_y = i64::from(patch_rect.y) + i64::from(patch_rect.height) / 2;
        let target_x = i64::from(target_x);
        let target_y = i64::from(target_y);
        let line_left = start_x.min(target_x);
        let line_top = start_y.min(target_y);
        let line_width = (start_x - target_x)
            .abs()
            .saturating_add(2)
            .min(i64::from(i32::MAX));
        let line_height = (start_y - target_y)
            .abs()
            .saturating_add(2)
            .min(i64::from(i32::MAX));
        let clamp_i32 = |value: i64| value.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32;
        let line_bounds = Rect {
            x: clamp_i32(line_left),
            y: clamp_i32(line_top),
            width: line_width as i32,
            height: line_height as i32,
        };
        union_rect(patch_rect, line_bounds)
    }

    fn visible_window_frame_rect(hwnd: HWND) -> Option<Rect> {
        let mut raw = RECT::default();
        let dwm_ok = unsafe {
            windows::Win32::Graphics::Dwm::DwmGetWindowAttribute(
                hwnd,
                windows::Win32::Graphics::Dwm::DWMWA_EXTENDED_FRAME_BOUNDS,
                (&mut raw as *mut RECT).cast(),
                std::mem::size_of::<RECT>() as u32,
            )
        }
        .is_ok();
        if !dwm_ok && unsafe { GetWindowRect(hwnd, &mut raw) }.is_err() {
            return None;
        }
        let width = i64::from(raw.right) - i64::from(raw.left);
        let height = i64::from(raw.bottom) - i64::from(raw.top);
        if width <= 0
            || height <= 0
            || width > i64::from(i32::MAX)
            || height > i64::from(i32::MAX)
        {
            return None;
        }
        Some(Rect {
            x: raw.left,
            y: raw.top,
            width: width as i32,
            height: height as i32,
        })
    }

    fn top_level_occluders(target: HWND, overlay: HWND) -> Vec<Rect> {
        unsafe {
            let target_root = GetAncestor(target, GA_ROOT);
            if target_root.0.is_null() {
                return Vec::new();
            }
            let mut occluders = Vec::new();
            let mut current = GetTopWindow(None).unwrap_or(HWND(std::ptr::null_mut()));
            while !current.0.is_null() {
                if current == target_root {
                    break;
                }
                // Invisible UWP/Store shells stay "visible" but are DWM-cloaked off-screen,
                // and click-through overlays opt out of hit-testing; both must not be treated
                // as occluding the host (issue #108).
                let cloaked = {
                    let mut value: u32 = 0;
                    windows::Win32::Graphics::Dwm::DwmGetWindowAttribute(
                        current,
                        windows::Win32::Graphics::Dwm::DWMWA_CLOAKED,
                        (&mut value as *mut u32).cast(),
                        std::mem::size_of::<u32>() as u32,
                    )
                    .is_ok()
                        && value != 0
                };
                let transparent = (GetWindowLongPtrW(current, GWL_EXSTYLE)
                    & (WS_EX_TRANSPARENT.0 as isize))
                    != 0;
                if current != overlay
                    && !cloaked
                    && !transparent
                    && IsWindowVisible(current).as_bool()
                {
                    if let Some(rect) = visible_window_frame_rect(current) {
                        occluders.push(rect);
                    }
                }
                current = GetWindow(current, GW_HWNDNEXT).unwrap_or(HWND(std::ptr::null_mut()));
            }
            occluders
        }
    }

    fn visible_host_rects(anchor: &crate::protocol::PaintAnchor, overlay: HWND) -> Vec<Rect> {
        let target = hwnd_from_isize(anchor.hwnd);
        unsafe {
            if !IsWindowVisible(target).as_bool() || IsIconic(target).as_bool() {
                return Vec::new();
            }
        }
        let Some(base) = host_client_screen_rect(anchor.hwnd) else {
            return Vec::new();
        };
        // Surface-bound ink belongs to the host document rather than the global topmost
        // layer. Foreground switches hide it even when the new application does not overlap
        // the host geometrically; partial occlusion of the still-active host is handled by
        // the Z-order subtraction below. This is the v2 acceptance behavior for Alt+Tab.
        let target_root = unsafe { GetAncestor(target, GA_ROOT) };
        // Zero-intrusion testing (debug builds): the override substitutes the daemon's
        // view of the foreground window so validation never rips real focus from the user.
        let foreground = if let Some(hwnd) = crate::debug_override::foreground_override() {
            HWND(hwnd as *mut core::ffi::c_void)
        } else {
            unsafe { GetForegroundWindow() }
        };
        if foreground.0.is_null() || unsafe { GetAncestor(foreground, GA_ROOT) } != target_root {
            return Vec::new();
        }
        // Issue #323 A1: use the merged pure exact Z-order subtractor. Layers above the
        // host remain listed as occluders; legacy unscoped anchors still only depend on
        // their window (document lifecycle filtering applies exclusively to scoped keys).
        crate::anchor_occlusion::compute_visible_rects(base, &top_level_occluders(target, overlay))
    }

    fn combine_rect_into_region(
        region: &mut Option<HRGN>,
        rect: Rect,
        origin_x: i32,
        origin_y: i32,
    ) {
        if rect.width <= 0 || rect.height <= 0 {
            return;
        }
        // i64: region coordinates near the i32 limits must not overflow during
        // origin translation. Unrepresentable/tiny regions are skipped.
        let left = i64::from(rect.x) - i64::from(origin_x);
        let top = i64::from(rect.y) - i64::from(origin_y);
        let right = left + i64::from(rect.width);
        let bottom = top + i64::from(rect.height);
        let (Ok(left), Ok(top), Ok(right), Ok(bottom)) = (
            i32::try_from(left),
            i32::try_from(top),
            i32::try_from(right),
            i32::try_from(bottom),
        ) else {
            return;
        };
        let part = unsafe { CreateRectRgn(left, top, right, bottom) };
        if part.is_invalid() {
            return;
        }
        if let Some(existing) = *region {
            unsafe {
                let _ = CombineRgn(Some(existing), Some(existing), Some(part), RGN_OR);
                let _ = DeleteObject(part.into());
            }
        } else {
            *region = Some(part);
        }
    }

    /// Sampled ambient theme for one L1 component. `polarity` uses linear-light
    /// relative luminance with the same 0.52 threshold as host.js `polarityForRgb`;
    /// `plan` carries borderless ink/scrim suggestions only (never a box/border).
    #[derive(Clone, Copy, Debug, PartialEq)]
    struct ComponentTheme {
        background_rgb: [u8; 3],
        polarity: &'static str,
        plan: crate::bg_sampler::ScrimPlan,
    }

    fn component_theme_from_rgb(rgb: [u8; 3]) -> ComponentTheme {
        let luminance = crate::bg_sampler::relative_luminance(rgb);
        let polarity = if luminance > 0.52 { "light" } else { "dark" };
        let plan = crate::bg_sampler::suggest_ink_and_scrim(
            rgb,
            crate::bg_sampler::APCA_BODY_TEXT_TARGET_LC,
        );
        ComponentTheme { background_rgb: rgb, polarity, plan }
    }

    /// Sample the average background from the existing lock-free WGC frame
    /// snapshot (the same cache used by the L1 theme path) — no new capture.
    fn sample_patch_background_rgb(rect: crate::protocol::Rect) -> Option<[u8; 3]> {
        let shared = crate::sense::global_capture_shared()?;
        let pixels = shared.pixels.load();
        let frame = pixels.as_ref()?;
        let sample = crate::sense::sample_visual_region_bgra(
            frame.width,
            frame.height,
            frame.bgra.as_slice(),
            crate::protocol::VisualSampleRequest { rect, margin_px: 0 },
        )?;
        Some(sample.background_rgb)
    }

    /// Only frameless L0 text/callout ink uses the APCA suggestion. Explicit
    /// styled cards (background_rgb set) keep their existing painted surface.
    fn l0_frameless_theme_eligible(patch: &OverlayPatch) -> bool {
        matches!(patch.kind, OverlayPatchKind::Text | OverlayPatchKind::Callout)
            && patch.style.as_ref().and_then(|style| style.background_rgb).is_none()
    }

    /// APCA-compliant ink plus minimal translucent scrim for a frameless L0
    /// text patch. An explicit ink is honoured when a capped scrim makes it
    /// reach the body target; otherwise the black/white suggestion is used as
    /// the accessible ink fallback.
    fn l0_text_scrim_plan(
        background_rgb: [u8; 3],
        requested_ink: Option<[u8; 3]>,
    ) -> crate::bg_sampler::ScrimPlan {
        if let Some(ink) = requested_ink {
            let requested = crate::bg_sampler::scrim_plan(
                background_rgb,
                ink,
                crate::bg_sampler::APCA_BODY_TEXT_TARGET_LC,
            );
            if requested.meets_target {
                return requested;
            }
        }
        crate::bg_sampler::suggest_ink_and_scrim(
            background_rgb,
            crate::bg_sampler::APCA_BODY_TEXT_TARGET_LC,
        )
    }

    fn l0_frameless_text_plan(patch: &OverlayPatch) -> Option<crate::bg_sampler::ScrimPlan> {
        if !l0_frameless_theme_eligible(patch) {
            return None;
        }
        let background_rgb = sample_patch_background_rgb(resolved_patch_rect(patch))?;
        let requested_ink = patch.style.as_ref().and_then(|style| style.text_rgb);
        Some(l0_text_scrim_plan(background_rgb, requested_ink))
    }

    /// Build one layout_sync patch. hostBgRgb/hostPolarity and hostInkRgb are
    /// emitted for every sampled theme; the scrim trio is omitted when alpha == 0
    /// so a readable background pays no extra serialized fields.
    fn layout_sync_patch_json(
        id: &str,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        visible: Vec<serde_json::Value>,
        theme: Option<ComponentTheme>,
    ) -> serde_json::Value {
        let mut patch = serde_json::json!({
            "id": id, "x": x, "y": y, "width": width, "height": height,
            "visibleRects": visible,
        });
        if let Some(theme) = theme {
            if let Some(object) = patch.as_object_mut() {
                object.insert("hostBgRgb".to_string(), serde_json::json!(theme.background_rgb));
                object.insert("hostPolarity".to_string(), serde_json::json!(theme.polarity));
                object.insert("hostInkRgb".to_string(), serde_json::json!(theme.plan.ink_rgb));
                if theme.plan.alpha > 0.0 {
                    object.insert("hostScrimRgb".to_string(), serde_json::json!(theme.plan.scrim_rgb));
                    object.insert("hostScrimAlpha".to_string(), serde_json::json!(theme.plan.alpha));
                    object.insert("hostContrastLc".to_string(), serde_json::json!(theme.plan.contrast_lc));
                }
            }
        }
        patch
    }

    /// Diff-and-push L1 component geometry to the host page (issue #83). Runs on
    /// the overlay thread; queue_json is cheap and the last-sent map is small.
    fn push_l1_layout_sync(layout: &[(String, i32, i32, i32, i32, Vec<(i32, i32, i32, i32)>)]) {
        use std::collections::HashMap;
        type LayoutEntry = (i32, i32, i32, i32, Vec<(i32, i32, i32, i32)>);
        static LAST_L1_LAYOUT: std::sync::OnceLock<std::sync::Mutex<HashMap<String, LayoutEntry>>> =
            std::sync::OnceLock::new();
        let map = LAST_L1_LAYOUT.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
        let mut current: HashMap<String, LayoutEntry> = HashMap::new();
        for (id, x, y, w, h, fragments) in layout {
            current.insert(id.clone(), (*x, *y, *w, *h, fragments.clone()));
        }
        let changed = match map.lock() {
            Ok(mut last) => {
                if *last == current {
                    false
                } else {
                    *last = current;
                    true
                }
            }
            Err(_) => false,
        };
        if !changed || !crate::webview2_layer::is_live() {
            return;
        }
        // Theme push (issue #83 upgrade B): sample ambient pixels under each
        // component from the latest WGC frame so the page can adapt glass tint —
        // hostBgRgb + linear-light polarity plus optional Round88 ink/scrim
        // suggestions ride the same layout_sync envelope (no box/border fields).
        let patches: Vec<serde_json::Value> = layout
            .iter()
            .map(|(id, x, y, w, h, fragments)| {
                let theme = sample_component_theme(*x, *y, *w, *h);
                let visible: Vec<serde_json::Value> = fragments
                    .iter()
                    .map(|(fx, fy, fw, fh)| {
                        serde_json::json!({"x": fx, "y": fy, "width": fw, "height": fh})
                    })
                    .collect();
                layout_sync_patch_json(id, *x, *y, *w, *h, visible, theme)
            })
            .collect();
        crate::webview2_layer::queue_json(
            serde_json::json!({"kind": "layout_sync", "patches": patches}).to_string(),
        );
    }

    /// Average ambient colour under a page-space rect, sampled from the latest
    /// WGC frame. Returns the linear-light polarity theme plus APCA ink/scrim
    /// suggestion, or None when no frame is available yet. Runs on the overlay
    /// thread — pixel reads stay inside the shared lock per the zero-copy Arc
    /// discipline.
    #[cfg(windows)]
    fn sample_component_theme(x: i32, y: i32, w: i32, h: i32) -> Option<ComponentTheme> {
        // The WGC frame is primary-monitor space (origin 0,0); page-space rects
        // are virtual-origin-subtracted, so map back to screen coordinates first.
        // Components on secondary monitors simply won't sample (rect off-frame).
        let (vx, vy) = unsafe {
            (
                GetSystemMetrics(SM_XVIRTUALSCREEN),
                GetSystemMetrics(SM_YVIRTUALSCREEN),
            )
        };
        let background_rgb = sample_patch_background_rgb(crate::protocol::Rect {
            x: x + vx,
            y: y + vy,
            width: w,
            height: h,
        })?;
        Some(component_theme_from_rgb(background_rgb))
    }

    fn refresh_overlay_region(hwnd: HWND, state_ptr: *const OverlayWindowState) {
        let Some(state) = (unsafe { state_ptr.as_ref() }) else {
            return;
        };
        let mut moved_events: Vec<(String, serde_json::Value)> = Vec::new();
        let patches = {
            let mut patches = match state.patches.lock() {
                Ok(patches) => patches,
                Err(_) => return,
            };
            // Free-drag drops (issue #99): drain inside the patches lock, before
            // prune_expired and any layout_sync, so this frame's region, quiz hit
            // regions and push_l1_layout_sync all observe the shifted anchor.
            for pending in take_pending_component_moves() {
                if !crate::webview2_layer::l1_owns_id(&pending.id) {
                    continue;
                }
                let Some(patch) = patches.iter_mut().find(|patch| patch.id == pending.id) else {
                    continue;
                };
                let live_client = patch
                    .anchor
                    .as_ref()
                    .and_then(|anchor| host_client_screen_rect(anchor.hwnd))
                    .filter(|client| client.width > 0 && client.height > 0);
                let shifted = shift_patch_for_move(
                    patch,
                    pending.dx,
                    pending.dy,
                    live_client.map(|client| (client.width, client.height)),
                );
                if shifted && live_client.is_some() {
                    // Re-resolve through the same anchored path layout_sync uses, so the
                    // written anchor and patch.rect agree (scroll baseline included).
                    patch.rect = resolved_patch_rect(patch);
                }
                moved_events.push((
                    patch.id.clone(),
                    component_moved_event_data(patch, pending.dx, pending.dy),
                ));
            }
            prune_expired(&mut patches, now_ms());
            // Never hold the patch mutex across UpdateWindow: WM_PAINT is synchronous and
            // the window procedure needs the same mutex while rasterizing the patches.
            patches.clone()
        };
        // A1: hide/restore document-scoped anchors before region/layout/presentation. Hidden
        // patches remain in state so returning to their document can restore them; omitting
        // them from layout_sync also hides their L1 host DOM nodes until restore.
        let mut patches = patches;
        let anchor_keys = document_scoped_anchor_keys(&patches);
        if !anchor_keys.is_empty() {
            unsafe { let _ = SetTimer(Some(hwnd), ANCHOR_RECHECK_TIMER_ID, 500, None); }
            let observations = anchor_window_observations(&anchor_keys);
            let visible = match state.anchor_lifecycle.lock() {
                Ok(mut lifecycle) => reconcile_anchor_lifecycle(&mut lifecycle, &anchor_keys, &observations),
                Err(_) => std::collections::HashSet::new(),
            };
            retain_anchor_visible_patches(&mut patches, &visible);
        } else {
            unsafe { let _ = KillTimer(Some(hwnd), ANCHOR_RECHECK_TIMER_ID); }
        }
        // Model-Bound Only wheel fallback: synchronize the visible anchored window
        // signature after document-scoped filtering (documentKey switch/close/clear -> reset/drop).
        sync_mousewheel_anchor_windows(&patches);
        // Emit after releasing the patches lock: emit_ui_event_data touches the shared
        // quiz registry and wakes long-poll observe waiters.
        for (id, data) in moved_events {
            emit_ui_event_data(id, "component_moved".to_string(), None, Some(data));
        }
        let origin_x = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
        let origin_y = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
        let mut region: Option<HRGN> = None;
        // L1 component geometry (issue #83): the host page positions components
        // from the rect sent at forward time — when the host window moves or the
        // document scrolls, the resolved rect must be re-pushed or the DOM stays
        // pinned to stale coordinates. Send page-space rects (virtual-origin
        // subtracted) only when the layout actually changed.
        // Visible sub-rects ride layout_sync (issue #89 P2 arbitrary occlusion mask):
        // window occlusion is polygonal, not binary — the page receives the exact
        // visible fragments of each component so it can apply clip-path instead of
        // painting pixels hidden behind other windows.
        let mut l1_layout: Vec<(String, i32, i32, i32, i32, Vec<(i32, i32, i32, i32)>)> = Vec::new();
        for patch in patches.iter() {
            let mut patch_rect = leader_aware_patch_bounds(patch);
            if crate::webview2_layer::l1_owns_id(&patch.id) {
                let visible_fragments: Vec<(i32, i32, i32, i32)> = patch
                    .anchor
                    .as_ref()
                    .map(|anchor| {
                        visible_host_rects(anchor, hwnd)
                            .iter()
                            .filter_map(|host_rect| intersect_rect(patch_rect, *host_rect))
                            .map(|r| {
                                (r.x - origin_x, r.y - origin_y, r.width, r.height)
                            })
                            .collect()
                    })
                    .unwrap_or_else(|| {
                        vec![(
                            patch_rect.x - origin_x,
                            patch_rect.y - origin_y,
                            patch_rect.width,
                            patch_rect.height,
                        )]
                    });
                if !visible_fragments.is_empty() {
                    l1_layout.push((
                        patch.id.clone(),
                        patch_rect.x - origin_x,
                        patch_rect.y - origin_y,
                        patch_rect.width,
                        patch_rect.height,
                        visible_fragments,
                    ));
                }
            }
            if patch_rect.width <= 0 || patch_rect.height <= 0 {
                continue;
            }
            // Glint bloom must spill past the frame rect (issue #74): the window region
            // hard-clips everything DWM composites, so without the same +45 expansion the
            // dirty-rect pipeline uses, the outer glow is cut off at the window level no
            // matter how correctly D2D renders it.
            if patch.kind == OverlayPatchKind::Glint {
                patch_rect = Rect {
                    x: patch_rect.x - 45,
                    y: patch_rect.y - 45,
                    width: patch_rect.width + 90,
                    height: patch_rect.height + 90,
                };
            }
            if let Some(anchor) = patch.anchor.as_ref() {
                for host_rect in visible_host_rects(anchor, hwnd) {
                    if let Some(part) = intersect_rect(patch_rect, host_rect) {
                        combine_rect_into_region(&mut region, part, origin_x, origin_y);
                    }
                }
            } else {
                combine_rect_into_region(&mut region, patch_rect, origin_x, origin_y);
            }
        }
        // Spatial ink reservations (issue #96): zero-chrome ink text lives outside
        // patch geometry by design — without these rects the window region hard-clips
        // it invisible.
        for (ix, iy, iw, ih) in crate::spatial_ink::ink_region_rects() {
            combine_rect_into_region(&mut region, Rect { x: ix, y: iy, width: iw, height: ih }, origin_x, origin_y);
        }
        // #374 P-3: the DComp awakening wave paints outside patch/ink geometry.
        // Include its temporary square while the compositor wave is running;
        // otherwise the hard SetWindowRgn clip turns a trigger into a visual no-op.
        if let Some(state) = unsafe { state_ptr.as_ref() } {
            let awakening = state.awakening_region.lock().ok().and_then(|slot| *slot);
            if let Some(awakening) = awakening {
                if now_ms() < awakening.expires_at_ms {
                    if let Some(rect) = awakening_region_rect(&awakening, origin_x, origin_y) {
                        combine_rect_into_region(&mut region, rect, origin_x, origin_y);
                    }
                }
            }
        }
        push_l1_layout_sync(&l1_layout);
        let region = region.unwrap_or_else(|| unsafe { CreateRectRgn(0, 0, 0, 0) });
        let result = unsafe { SetWindowRgn(hwnd, Some(region), true) };
        if result == 0 {
            unsafe {
                let _ = DeleteObject(region.into());
            }
        }
        // Present synchronously before acknowledging the paint: the layered bitmap swap is
        // atomic, so there is no black-key flash between frames, and the first streaming
        // delta is still visible within one frame because the IPC ack only completes after
        // UpdateLayeredWindow has already handed the composed frame to the compositor.
        if let Some(state) = unsafe { state_ptr.as_ref() } {
            present_frame(hwnd, state, &patches);
        }
    }


    #[cfg(test)]
    mod round53_shadow_route_tests {
        use super::*;
        use crate::overlay_dcomp::{VirtualTileRoutePlanner, VirtualTileShadowMode};

        #[test]
        fn round88_component_theme_uses_linear_luminance_and_apca_ink_scrim() {
            // 190/255 is above the old raw-sRGB 128 midpoint but below the
            // linear-light 0.52 polarity threshold: the old approximation would
            // have called this light. The new theme must use the linear value.
            let dark_side = component_theme_from_rgb([190; 3]);
            assert!(crate::bg_sampler::relative_luminance([190; 3]) <= 0.52);
            assert_eq!(dark_side.polarity, "dark");
            assert_eq!(dark_side.background_rgb, [190; 3]);
            assert_eq!(dark_side.plan.ink_rgb, [0, 0, 0]);
            assert!(dark_side.plan.alpha > 0.0 && dark_side.plan.alpha <= 0.55);
            assert!(dark_side.plan.meets_target);
            let light_side = component_theme_from_rgb([191; 3]);
            assert!(crate::bg_sampler::relative_luminance([191; 3]) > 0.52);
            assert_eq!(light_side.polarity, "light");

            let white = component_theme_from_rgb([255; 3]);
            assert_eq!(white.polarity, "light");
            assert_eq!(white.plan.ink_rgb, [0, 0, 0]);
            assert_eq!(white.plan.alpha, 0.0);
            assert_eq!(white.plan.polarity(), Some(crate::bg_sampler::InkPolarity::DarkOnLight));
            let black = component_theme_from_rgb([0; 3]);
            assert_eq!(black.polarity, "dark");
            assert_eq!(black.plan.ink_rgb, [255, 255, 255]);
            assert_eq!(black.plan.alpha, 0.0);
            assert_eq!(black.plan.polarity(), Some(crate::bg_sampler::InkPolarity::LightOnDark));

            let red = component_theme_from_rgb([255, 0, 0]);
            assert_eq!(red.polarity, "dark");
            assert_eq!(red.plan.ink_rgb, [255, 255, 255]);
            assert!(red.plan.alpha > 0.0);
            assert!(red.plan.contrast_lc.abs() >= 75.0);
            let green = component_theme_from_rgb([0, 255, 0]);
            assert_eq!(green.polarity, "light");
            assert_eq!(green.plan.ink_rgb, [0, 0, 0]);
            assert_eq!(green.plan.alpha, 0.0);
        }

        #[test]
        fn round88_layout_sync_payload_emits_optional_ink_scrim_fields() {
            let theme = component_theme_from_rgb([128; 3]);
            assert_eq!(theme.polarity, "dark");
            assert!(theme.plan.alpha > 0.0);
            let visible = vec![serde_json::json!({"x": 1, "y": 2, "width": 30, "height": 40})];
            let patch = layout_sync_patch_json("card-1", 10, 20, 300, 120, visible, Some(theme));
            assert_eq!(patch["id"], serde_json::json!("card-1"));
            assert_eq!(patch["hostBgRgb"], serde_json::json!([128, 128, 128]));
            assert_eq!(patch["hostPolarity"], serde_json::json!("dark"));
            assert_eq!(patch["hostInkRgb"], serde_json::json!(theme.plan.ink_rgb));
            assert_eq!(patch["hostScrimRgb"], serde_json::json!(theme.plan.scrim_rgb));
            let alpha = patch["hostScrimAlpha"].as_f64().expect("alpha number");
            assert!((alpha - f64::from(theme.plan.alpha)).abs() < 1e-5);
            assert!(alpha > 0.0 && alpha <= 0.55);
            let lc = patch["hostContrastLc"].as_f64().expect("contrast number");
            assert!((lc - f64::from(theme.plan.contrast_lc)).abs() < 1e-3);
            assert!(lc.abs() >= 75.0);
            assert_eq!(patch["visibleRects"][0]["width"], serde_json::json!(30));

            // Already-readable white background: ink is still suggested, but the
            // scrim trio must be omitted because no scrim alpha is needed.
            let no_scrim_theme = component_theme_from_rgb([255; 3]);
            assert_eq!(no_scrim_theme.plan.alpha, 0.0);
            let no_scrim = layout_sync_patch_json("card-2", 1, 2, 3, 4, vec![], Some(no_scrim_theme));
            assert_eq!(no_scrim["hostInkRgb"], serde_json::json!([0, 0, 0]));
            assert!(no_scrim.get("hostScrimRgb").is_none());
            assert!(no_scrim.get("hostScrimAlpha").is_none());
            assert!(no_scrim.get("hostContrastLc").is_none());
            assert_eq!(no_scrim["hostBgRgb"], serde_json::json!([255, 255, 255]));
            assert_eq!(no_scrim["hostPolarity"], serde_json::json!("light"));

            let bare = layout_sync_patch_json("card-3", 1, 2, 3, 4, vec![], None);
            for key in ["hostBgRgb", "hostPolarity", "hostInkRgb", "hostScrimRgb", "hostScrimAlpha", "hostContrastLc"] {
                assert!(bare.get(key).is_none(), "unexpected {key} on unthemed patch");
            }
        }

        #[test]
        fn round90_l0_frameless_theme_uses_apca_ink_and_minimal_scrim() {
            let white = l0_text_scrim_plan([255; 3], None);
            assert_eq!(white.ink_rgb, [0, 0, 0]);
            assert_eq!(white.alpha, 0.0);
            assert!(white.meets_target);
            let black = l0_text_scrim_plan([0; 3], None);
            assert_eq!(black.ink_rgb, [255, 255, 255]);
            assert_eq!(black.alpha, 0.0);
            assert!(black.meets_target);
            let gray = l0_text_scrim_plan([128; 3], None);
            assert!(gray.alpha > 0.0 && gray.alpha <= 0.55);
            assert!(gray.meets_target);
            assert!(gray.contrast_lc.abs() >= 75.0);
            let red = l0_text_scrim_plan([255, 0, 0], None);
            assert_eq!(red.ink_rgb, [255, 255, 255]);
            assert!(red.alpha > 0.0 && red.meets_target);

            // Explicit ink is honoured when the capped scrim reaches the target.
            let requested = l0_text_scrim_plan([0; 3], Some([242, 247, 255]));
            assert_eq!(requested.ink_rgb, [242, 247, 255]);
            assert_eq!(requested.alpha, 0.0);
            assert!(requested.meets_target);
            // White ink on white is retained with a translucent dark scrim when
            // that capped scrim still reaches the APCA target.
            let white_on_white = l0_text_scrim_plan([255; 3], Some([255, 255, 255]));
            assert_eq!(white_on_white.ink_rgb, [255, 255, 255]);
            assert!(white_on_white.alpha > 0.0 && white_on_white.alpha <= 0.55);
            assert!(white_on_white.meets_target);
            // A requested mid-gray ink on mid-gray cannot meet the target within
            // the translucent cap and fails over to the accessible APCA suggestion.
            let fallback = l0_text_scrim_plan([128; 3], Some([128, 128, 128]));
            assert_eq!(fallback.ink_rgb, [255, 255, 255]);
            assert!(fallback.alpha > 0.0);
            assert!(fallback.meets_target);
        }

        #[test]
        fn round90_l0_theme_scope_is_frameless_text_only() {
            let mut text = round53_patch("round90-theme-text");
            assert_eq!(text.kind, OverlayPatchKind::Text);
            assert!(text.style.is_none());
            assert!(l0_frameless_theme_eligible(&text));
            text.kind = OverlayPatchKind::Callout;
            assert!(l0_frameless_theme_eligible(&text));
            // Explicitly styled card keeps its existing painted surface.
            text.style = Some(crate::protocol::OverlayStyle {
                background_rgb: Some([16, 16, 16]),
                ..Default::default()
            });
            assert!(!l0_frameless_theme_eligible(&text));
            text.style = None;
            text.kind = OverlayPatchKind::Outline;
            assert!(!l0_frameless_theme_eligible(&text));
            text.kind = OverlayPatchKind::Quiz;
            assert!(!l0_frameless_theme_eligible(&text));
        }

        #[test]
        fn round86_overlay_winevent_filter_ignores_own_window_feedback() {
            // SetWindowRgn on the overlay emits EVENT_OBJECT_LOCATIONCHANGE for
            // the overlay's own hwnd; forwarding it re-enters refresh forever.
            assert!(!overlay_event_is_relevant_for(0x1234, 0, 0, 0x1234));
            assert!(overlay_event_is_relevant_for(0x5678, 0, 0, 0x1234));
            assert!(!overlay_event_is_relevant_for(0x5678, 1, 0, 0x1234));
            assert!(!overlay_event_is_relevant_for(0x5678, 0, 7, 0x1234));
        }

        fn round53_patch(id: &str) -> OverlayPatch {
            patch_from_upsert(
                id.to_string(),
                crate::protocol::Rect { x: 0, y: 0, width: 256, height: 128 },
                OverlayPatchKind::Text,
                "stable text".to_string(),
                None,
                None,
                Some(1),
                None,
                None,
                None,
                None,
                None,
            )
        }

        #[test]
        fn round53_off_route_plan_is_strict_noop_for_state_and_totals() {
            let patch = round53_patch("round53-off");
            let versions = std::collections::HashMap::from([(patch.id.clone(), 4u64)]);
            let keys = overlay_patch_content_keys(&[patch.clone()], &versions);
            let mut planner = VirtualTileRoutePlanner::default();
            let mut totals = VirtualTileRoutePlanTotals::default();
            for _ in 0..3 {
                let plan = planner.prepare_frame(VirtualTileShadowMode::Off, &[patch.clone()], &keys);
                assert_eq!(plan, crate::overlay_dcomp::VirtualTileRoutePlan::default());
                totals.record(&plan);
                assert_eq!(planner, VirtualTileRoutePlanner::default(),
                    "Off must not mutate route planner or shadow counters");
                assert_eq!(totals, VirtualTileRoutePlanTotals::default(),
                    "Off must not mutate diagnostic totals");
            }
        }

        #[test]
        fn round53_overlay_content_keys_match_patch_content_key_semantics() {
            let a = round53_patch("round53-keys-a");
            let mut b = round53_patch("round53-keys-b");
            let versions = std::collections::HashMap::from([
                (a.id.clone(), 42u64),
                ("round53-stale-version".to_string(), 99u64),
            ]);
            let keys = overlay_patch_content_keys(&[a.clone(), b.clone()], &versions);
            assert_eq!(keys.len(), 2, "only live patches, no stale content_versions entry");
            assert_eq!(keys.get(&a.id), Some(&patch_content_key(&a, 42)));
            assert_eq!(keys.get(&b.id), Some(&patch_content_key(&b, 0)),
                "missing content_version uses the existing default 0");
            assert_ne!(keys.get(&a.id), keys.get(&b.id));
            // Geometry participates exactly as it does in the draw loop's key.
            b.rect.width += 1;
            let changed = overlay_patch_content_keys(&[a.clone(), b.clone()], &versions);
            assert_ne!(changed.get(&b.id), keys.get(&b.id));
            assert_eq!(changed.get(&b.id), Some(&patch_content_key(&b, 0)));
        }

        #[test]
        fn round53_shadow_route_plan_diagnostics_accumulate_all_plan_counts() {
            let id = "round53-shadow-plan";
            let mut patch = round53_patch(id);
            let mut planner = VirtualTileRoutePlanner::default();
            let mut totals = VirtualTileRoutePlanTotals::default();
            let mut versions = std::collections::HashMap::from([(id.to_string(), 1u64)]);
            let record = |planner: &mut VirtualTileRoutePlanner,
                              totals: &mut VirtualTileRoutePlanTotals,
                              patches: &[OverlayPatch],
                              versions: &std::collections::HashMap<String, u64>| {
                let keys = overlay_patch_content_keys(patches, versions);
                let plan = planner.prepare_frame(VirtualTileShadowMode::Shadow, patches, &keys);
                totals.record(&plan);
                plan
            };
            // Frame 1: unstable passthrough. Frame 2: stable => ensure.
            let one = [patch.clone()];
            let p1 = record(&mut planner, &mut totals, &one, &versions);
            assert_eq!(p1.passthrough, vec![id.to_string()]);
            let p2 = record(&mut planner, &mut totals, &one, &versions);
            assert_eq!(p2.ensure.len(), 1);
            // Content change => update; same content => no repeated work.
            versions.insert(id.to_string(), 2);
            let p3 = record(&mut planner, &mut totals, &one, &versions);
            assert_eq!(p3.update.len(), 1);
            let p4 = record(&mut planner, &mut totals, &one, &versions);
            assert!(p4.update.is_empty());
            // Ephemeral => hide once, trim signal; stays hidden => trim retry only.
            patch.ephemeral = true;
            let p5 = record(&mut planner, &mut totals, &[patch.clone()], &versions);
            assert_eq!(p5.hide, vec![id.to_string()]);
            assert!(p5.trim_hidden);
            let p6 = record(&mut planner, &mut totals, &[patch.clone()], &versions);
            assert!(p6.hide.is_empty());
            assert!(p6.trim_hidden);
            // Re-eligible => restore plus update.
            patch.ephemeral = false;
            let p7 = record(&mut planner, &mut totals, &[patch.clone()], &versions);
            assert_eq!(p7.restore, vec![id.to_string()]);
            assert_eq!(p7.update.len(), 1);
            // Gone => retire once; a second empty frame adds only a frame total.
            let p8 = record(&mut planner, &mut totals, &[], &versions);
            assert_eq!(p8.retire, vec![id.to_string()]);
            let p9 = record(&mut planner, &mut totals, &[], &versions);
            assert!(p9.retire.is_empty());
            assert_eq!(planner.routed_len(), 0);
            assert!(!planner.is_hidden(id));
            assert_eq!(totals.frames, 9);
            assert_eq!(totals.ensure, 1);
            assert_eq!(totals.update, 2);
            assert_eq!(totals.restore, 1);
            assert_eq!(totals.hide, 1);
            assert_eq!(totals.retire, 1);
            assert_eq!(totals.passthrough, 3);
            assert_eq!(totals.trim_hidden, 2);
        }
    }

    #[cfg(test)]
    mod round108_geometry_guard_tests {
        use super::*;

        fn geometry_patch(rect: Rect, leader_to: Option<LeaderPoint>) -> OverlayPatch {
            let patch = patch_from_upsert(
                "geometry".into(), rect, OverlayPatchKind::Text, "x".into(),
                None, None, None, None, None, leader_to, None, None,
            );
            patch
        }

        #[test]
        fn round108_leader_bounds_extreme_coordinates_are_checked_no_panic() {
            let mut patch = geometry_patch(
                Rect { x: i32::MAX - 100, y: i32::MAX - 5, width: 100, height: 10 },
                Some(LeaderPoint { x: i32::MIN as f32, y: i32::MIN as f32 }),
            );
            patch.leader_to = Some(LeaderPoint { x: i32::MIN as f32, y: i32::MIN as f32 });
            let bounds = leader_aware_patch_bounds(&patch);
            assert!(bounds.width > 0 && bounds.height > 0);
            assert!(bounds.width <= i32::MAX && bounds.height <= i32::MAX);
            assert_eq!(resolved_leader_point(&patch, LeaderPoint { x: f32::NAN, y: 0.0 }), None);
            assert_eq!(leader_aware_patch_bounds(&geometry_patch(
                Rect { x: 10, y: 20, width: 30, height: 40 },
                None,
            )), Rect { x: 10, y: 20, width: 30, height: 40 });
        }

        #[test]
        fn round108_region_translation_skips_overflowing_coordinates() {
            let mut region = None;
            combine_rect_into_region(
                &mut region,
                Rect { x: i32::MIN, y: 0, width: 10, height: 10 },
                i32::MAX,
                0,
            );
            assert!(region.is_none());
            let mut none = None;
            combine_rect_into_region(&mut none, Rect { x: 0, y: 0, width: 0, height: 5 }, 0, 0);
            assert!(none.is_none());
        }
    }

    #[cfg(test)]
    mod awakening_wave_rpc_tests {
        use super::*;

        #[test]
        fn awakening_region_rect_covers_wave_and_survives_origin_translation() {
            let region = AwakeningRegion {
                center_x: 640.0,
                center_y: 360.0,
                radius_px: 1500.0,
                expires_at_ms: u64::MAX,
            };
            let rect = awakening_region_rect(&region, -320, -100).unwrap();
            assert_eq!(rect.x, -320 + (640.0 - 1500.0 - 2.0f32).floor() as i32);
            assert_eq!(rect.y, -100 + (360.0 - 1500.0 - 2.0f32).floor() as i32);
            assert!(rect.width >= 3000 && rect.height >= 3000);
            assert!(rect.x <= -320 + 640 - 1500);
            assert!(rect.x + rect.width >= -320 + 640 + 1500);
            assert!(rect.y <= -100 + 360 - 1500);
            assert!(rect.y + rect.height >= -100 + 360 + 1500);
            assert!(awakening_region_rect(
                &AwakeningRegion { center_x: f32::NAN, ..region }, 0, 0
            ).is_none());
        }

        #[test]
        fn awakening_outcome_reports_shared_texture_budget_and_placement_math() {
            let plan = crate::overlay_dcomp::build_awakening_wave_plan(5, 1500.0, 0.045, 0.36).unwrap();
            let placements = crate::overlay_dcomp::build_awakening_ring_placements(&plan, 640.0, 360.0).unwrap();
            let snapshot = crate::overlay_dcomp::AwakeningWaveSnapshot {
                active: true,
                generation: 7,
                ring_count: placements.len(),
                center_x: 640.0,
                center_y: 360.0,
                max_radius_px: 1500.0,
                texture_dim_px: crate::overlay_dcomp::AWAKENING_RING_TEXTURE_DIM_PX,
                texture_bytes: crate::overlay_dcomp::AWAKENING_RING_TEXTURE_BYTES,
                texture_budget_bytes: crate::overlay_dcomp::AWAKENING_RING_TEXTURE_BUDGET_BYTES,
                duration_ms: 540,
                placements: placements.clone(),
            };
            let outcome = awakening_outcome_from_snapshot("trigger", true, Some(snapshot));
            assert_eq!(outcome.action, "trigger");
            assert!(outcome.changed && outcome.available && outcome.active);
            assert_eq!(outcome.generation, 7);
            assert_eq!(outcome.ring_count, 5);
            assert_eq!(outcome.texture_dim_px, 512);
            assert_eq!(outcome.texture_bytes, 1_048_576);
            assert!(outcome.texture_bytes <= outcome.texture_budget_bytes);
            assert!(outcome.texture_budget_bytes <= 4 * 1024 * 1024);
            assert_eq!(outcome.placements.len(), 5);
            assert!(outcome.placements.iter().all(|p| p.scale > 0.0 && p.offset_x.is_finite()));

            let unavailable = awakening_outcome_from_snapshot("status", false, None);
            assert!(!unavailable.available);
            assert!(!unavailable.changed);
            assert_eq!(unavailable.texture_bytes, 1_048_576,
                "the structural budget is reported even before DComp is available");
        }
    }

}

#[cfg(windows)]
pub use platform::{
    awakening_wave_active, overlay_capture_visible, platform_request_repaint, AwakeningOutcome,
    AwakeningRequest, OverlayCommand, OverlayCommandSender, OverlayHandle,
};

/// Parse the explicit startup escape hatch. Only truey values enable capture visibility;
/// absent/unknown values fail closed to WDA_EXCLUDEFROMCAPTURE.
pub fn overlay_capture_visible_from_env(value: Option<&str>) -> bool {
    value.is_some_and(|raw| matches!(raw.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
}

/// Initial visibility for every build: an explicit valid env value wins; absent/invalid env
/// falls back to the persisted `overlayCaptureVisible` setting (itself default false).
/// This keeps the startup path fail-closed without a release-only lockout.
pub fn overlay_capture_visible_startup(env_value: Option<&str>, persisted_enabled: bool) -> bool {
    let Some(raw) = env_value else { return persisted_enabled; };
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => true,
        "0" | "false" | "no" | "off" => false,
        _ => persisted_enabled,
    }
}

#[cfg(not(windows))]
pub fn overlay_capture_visible() -> bool { false }

#[cfg(not(windows))]
pub struct OverlayHandle;

#[cfg(not(windows))]
impl OverlayHandle {
    pub fn spawn() -> Result<Self, String> {
        Err("win-layer1 overlay is only available on Windows".into())
    }

    pub fn apply(&self, _op: PaintOperation) -> Result<(), String> {
        Err("win-layer1 overlay is only available on Windows".into())
    }

    pub fn apply_with_image(
        &self,
        _op: PaintOperation,
        _image_payload: Option<ImagePayload>,
    ) -> Result<(), String> {
        Err("win-layer1 overlay is only available on Windows".into())
    }

    pub fn set_capture_visible(&self, _visible: bool) -> Result<(), String> {
        Err("win-layer1 overlay is only available on Windows".into())
    }

    pub fn state_snapshot(&self) -> Result<OverlayStateSnapshot, String> {
        Err("win-layer1 overlay is only available on Windows".into())
    }

    pub fn shutdown(self) -> Result<(), String> {
        Ok(())
    }

    pub fn signal_shutdown(&self) {}
}
