//! PDF text-layer direct extraction (issue #89 P2, original #69 Upgrade B).
//!
//! Reading the embedded text/vector layer of a PDF beats OCR on every axis:
//! exact characters, CJK-correct, zero inference latency. `lopdf` is the mature
//! pure-Rust parser (issue #63 policy: no homegrown PDF parsing).
//!
//! Issue #132 evaluation — open-source engine upgrade:
//!   * `pdfium-render` (MIT OR Apache-2.0; wraps PDFium, BSD-3-Clause plus its
//!     bundled font/parser licenses): excellent CMap/malformed-PDF coverage and
//!     simple dynamic loading of `pdfium.dll`, so the feature needs no native
//!     SDK at build time. Costs a native runtime DLL (tens of MB) and takes a
//!     process-wide mutex under its `thread_safe` feature, which is fine for
//!     document text extraction on the blocking pool.
//!   * MuPDF (AGPL-3.0, allowed by the #63 policy): strong layout fidelity too,
//!     but its Rust bindings need a native C build/link step and add a much
//!     heavier build-matrix dependency; it is the natural next backend behind
//!     the same trait if pdfium's text quality proves insufficient.
//!   * Chosen first: `pdfium-render` is enabled by default through the
//!     `pdfium` cargo feature (dynamic libloading, so no native SDK is needed
//!     to build). `NEWTYPE_PDF_ENGINE=auto` (default) probes the runtime
//!     library; absent `pdfium.dll` or a probe failure falls back to lopdf
//!     cleanly. `NEWTYPE_PDF_ENGINE=lopdf` is the pure-Rust kill switch and
//!     `NEWTYPE_PDFIUM_LIBRARY` overrides the DLL path. `--no-default-features`
//!     remains a valid offline build.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};

use crate::protocol::{Rect, TablePayload};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentTextResult {
    pub path: String,
    pub page_count: u32,
    /// 1-based pages actually extracted.
    pub pages: Vec<u32>,
    pub text: String,
    /// True when the text layer was empty (scanned/image-only PDF) — the caller
    /// should fall back to the OCR path instead of treating this as a failure.
    pub text_layer_empty: bool,
    /// Optional deterministic geometric tables extracted from positioned document
    /// text fragments (Round82 extractor). Omitted when no table was detected /
    /// no geometry is available, keeping older payloads and consumers unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tables: Option<Vec<DocumentTable>>,
}

/// Hard input bound: a page with more fragments than this is rejected fail-open
/// before any sorting/clustering, bounding CPU and allocations for malformed input.
pub const DOCUMENT_TABLE_MAX_FRAGMENTS: usize = 4096;
/// Maximum physical rows (header + data) emitted for one table.
pub const DOCUMENT_TABLE_MAX_ROWS: usize = 128;
/// Maximum aligned columns emitted for one table.
pub const DOCUMENT_TABLE_MAX_COLUMNS: usize = 32;
/// Maximum characters kept in one extracted cell/header (matches table_edit's cap).
pub const DOCUMENT_TABLE_MAX_CELL_CHARS: usize = 4096;

/// One positioned text run from a document text layer or OCR pass: a glyph,
/// word, or span rectangle. Generic geometry only; no document/app-specific
/// assumptions are encoded in this type.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DocumentTextFragment {
    pub text: String,
    pub rect: Rect,
}

impl DocumentTextFragment {
    pub fn new(text: impl Into<String>, rect: Rect) -> Self {
        Self {
            text: text.into(),
            rect,
        }
    }
}

/// Deterministic geometric table extraction result. The first aligned physical
/// row is the header (`columns`); `rows` and `cell_rects` contain data rows only
/// and share the same `[row][col]` shape so a `table_edit` row/col maps directly.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentTable {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<String>>,
    /// `cell_rects[row][col]` is the full column/row grid rectangle for the
    /// matching `rows[row][col]` cell (empty cells still receive a grid rect).
    pub cell_rects: Vec<Vec<Rect>>,
    /// Union of the header + data table region in document coordinates.
    pub bounds: Rect,
}

impl DocumentTable {
    /// Convert the extracted structure into the existing protocol table payload
    /// for the overlay/`table_edit` closed loop. Extraction leaves mutability
    /// policy to the caller (`sortable`/`editable` are unset).
    pub fn to_table_payload(&self) -> TablePayload {
        TablePayload {
            columns: self.columns.clone(),
            rows: self.rows.clone(),
            sortable: None,
            editable: None,
        }
    }
}

#[derive(Debug, Clone)]
struct FragmentToken {
    text: String,
    x0: i64,
    y0: i64,
    x1: i64,
    y1: i64,
}

impl FragmentToken {
    fn center2(&self) -> i64 {
        self.y0 + self.y1
    }

}

#[derive(Debug, Clone)]
struct TableRow {
    tokens: Vec<FragmentToken>,
    top: i64,
    bottom: i64,
    center2_sum: i64,
}

impl TableRow {
    fn center2(&self) -> i64 {
        self.center2_sum / self.tokens.len().max(1) as i64
    }
}

#[derive(Debug, Clone)]
struct TableCell {
    text: String,
    x0: i64,
    x1: i64,
}

fn table_rect_bounds(rect: &Rect) -> Option<(i64, i64, i64, i64)> {
    if rect.width <= 0 || rect.height <= 0 {
        return None;
    }
    let x0 = i64::from(rect.x);
    let y0 = i64::from(rect.y);
    Some((
        x0,
        y0,
        x0 + i64::from(rect.width),
        y0 + i64::from(rect.height),
    ))
}

fn table_rect_from_bounds(x0: i64, y0: i64, x1: i64, y1: i64) -> Option<Rect> {
    let x0 = x0.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32;
    let y0 = y0.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32;
    let x1 = x1.clamp(i64::from(i32::MIN), i64::from(i32::MAX));
    let y1 = y1.clamp(i64::from(i32::MIN), i64::from(i32::MAX));
    let width = (x1 - i64::from(x0)).clamp(1, i64::from(i32::MAX)) as i32;
    let height = (y1 - i64::from(y0)).clamp(1, i64::from(i32::MAX)) as i32;
    Some(Rect {
        x: x0,
        y: y0,
        width,
        height,
    })
}

fn table_median(mut values: Vec<i64>) -> i64 {
    if values.is_empty() {
        return 0;
    }
    values.sort_unstable();
    values[values.len() / 2]
}

/// Normalize one fragment to bounded, control-free plain text; whitespace runs
/// become a single space and CJK characters are preserved verbatim.
fn normalize_fragment_text(text: &str) -> String {
    let mut out = String::new();
    let mut chars = 0usize;
    let mut pending_space = false;
    for ch in text.chars() {
        if ch.is_whitespace() || ch.is_control() {
            if !out.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if pending_space {
            if chars >= DOCUMENT_TABLE_MAX_CELL_CHARS {
                break;
            }
            out.push(' ');
            chars += 1;
            pending_space = false;
        }
        if chars >= DOCUMENT_TABLE_MAX_CELL_CHARS {
            break;
        }
        out.push(ch);
        chars += 1;
    }
    out
}

fn join_row_token_text(
    tokens: &[FragmentToken],
    start: usize,
    end: usize,
    join_gap: i64,
) -> String {
    let mut out = String::new();
    let mut chars = 0usize;
    for index in start..end {
        let token = &tokens[index];
        if index > start {
            let gap = token.x0 - tokens[index - 1].x1;
            if gap > join_gap && chars < DOCUMENT_TABLE_MAX_CELL_CHARS {
                out.push(' ');
                chars += 1;
            }
        }
        for ch in token.text.chars() {
            if chars >= DOCUMENT_TABLE_MAX_CELL_CHARS {
                break;
            }
            out.push(ch);
            chars += 1;
        }
        if chars >= DOCUMENT_TABLE_MAX_CELL_CHARS {
            break;
        }
    }
    out
}

fn build_row_cells(tokens: &[FragmentToken], split_gap: i64, join_gap: i64) -> Vec<TableCell> {
    let mut cells = Vec::new();
    if tokens.is_empty() {
        return cells;
    }
    let mut start = 0usize;
    for index in 1..=tokens.len() {
        let split = index == tokens.len()
            || tokens[index].x0 - tokens[index - 1].x1 > split_gap;
        if !split {
            continue;
        }
        let slice = &tokens[start..index];
        let text = join_row_token_text(tokens, start, index, join_gap);
        if !text.is_empty() {
            let x0 = slice.iter().map(|token| token.x0).min().unwrap_or(0);
            let x1 = slice.iter().map(|token| token.x1).max().unwrap_or(x0);
            cells.push(TableCell { text, x0, x1 });
        }
        start = index;
    }
    cells
}

fn cluster_document_rows(mut tokens: Vec<FragmentToken>, median_height: i64) -> Vec<TableRow> {
    tokens.sort_by(|a, b| {
        (a.center2(), a.x0, a.y0, a.x1, a.text.as_str()).cmp(&(
            b.center2(),
            b.x0,
            b.y0,
            b.x1,
            b.text.as_str(),
        ))
    });
    let tolerance = median_height.max(1);
    let mut rows: Vec<TableRow> = Vec::new();
    for token in tokens {
        let joins_last = rows.last().is_some_and(|row| {
            (token.center2() - row.center2()).abs() <= tolerance
        });
        if joins_last {
            let row = rows.last_mut().expect("checked above");
            row.top = row.top.min(token.y0);
            row.bottom = row.bottom.max(token.y1);
            row.center2_sum += token.center2();
            row.tokens.push(token);
        } else {
            rows.push(TableRow {
                top: token.y0,
                bottom: token.y1,
                center2_sum: token.center2(),
                tokens: vec![token],
            });
        }
    }
    for row in &mut rows {
        row.tokens
            .sort_by(|a, b| (a.x0, a.x1, a.y0, a.text.as_str()).cmp(&(b.x0, b.x1, b.y0, b.text.as_str())));
    }
    rows.sort_by_key(|row| {
        (
            row.center2(),
            row.top,
            row.tokens.first().map(|token| token.x0).unwrap_or(0),
        )
    });
    rows
}

fn map_cell_to_column(cell: &TableCell, clusters: &[(i64, i64)]) -> Option<usize> {
    let mut best: Option<(usize, i64)> = None;
    for (index, &(left, right)) in clusters.iter().enumerate() {
        let overlap = (cell.x1.min(right) - cell.x0.max(left)).max(0);
        if overlap > 0 && best.map_or(true, |(_, best_overlap)| overlap > best_overlap) {
            best = Some((index, overlap));
        }
    }
    if let Some((index, _)) = best {
        return Some(index);
    }
    // A very narrow cell between touching clusters: fall back to the nearest
    // cluster center so deterministic alignment still works at integer bounds.
    let center = cell.x0 + (cell.x1 - cell.x0) / 2;
    clusters
        .iter()
        .enumerate()
        .min_by_key(|(index, &(left, right))| {
            let cluster_center = left + (right - left) / 2;
            ((cluster_center - center).abs(), *index)
        })
        .map(|(index, _)| index)
}

fn map_row_cells<'a>(
    cells: &'a [TableCell],
    clusters: &[(i64, i64)],
    column_count: usize,
) -> Option<Vec<Option<&'a TableCell>>> {
    let mut mapped = vec![None; column_count];
    for cell in cells {
        let column = map_cell_to_column(cell, clusters)?;
        if column >= column_count || mapped[column].is_some() {
            return None;
        }
        mapped[column] = Some(cell);
    }
    Some(mapped)
}

fn extract_table_from_band(
    rows: &[TableRow],
    row_cells: &[Vec<TableCell>],
    band: &[usize],
    columns_cap: usize,
    rows_cap: usize,
) -> Option<DocumentTable> {
    let first_row = *band.first()?;
    let last_row = *band.last()?;
    if last_row.saturating_sub(first_row) + 1 > rows_cap {
        return None;
    }
    let mut intervals: Vec<(i64, i64)> = band
        .iter()
        .flat_map(|&row_index| row_cells[row_index].iter().map(|cell| (cell.x0, cell.x1)))
        .collect();
    intervals.sort_unstable();
    let mut clusters: Vec<(i64, i64)> = Vec::new();
    for (x0, x1) in intervals {
        if let Some(last) = clusters.last_mut() {
            if x0 < last.1 {
                last.0 = last.0.min(x0);
                last.1 = last.1.max(x1);
                continue;
            }
        }
        clusters.push((x0, x1));
    }
    if clusters.len() < 2 || clusters.len() > columns_cap {
        return None;
    }
    // Every anchor row must align cleanly and use distinct columns.
    for &row_index in band {
        let mapped = map_row_cells(&row_cells[row_index], &clusters, clusters.len())?;
        if mapped.iter().filter(|cell| cell.is_some()).count() < 2 {
            return None;
        }
    }
    let header_cells = &row_cells[first_row];
    let header_mapped = map_row_cells(header_cells, &clusters, clusters.len())?;
    let columns: Vec<String> = header_mapped
        .iter()
        .map(|cell| cell.map(|cell| cell.text.clone()).unwrap_or_default())
        .collect();
    let mut column_bounds = Vec::with_capacity(clusters.len());
    for index in 0..clusters.len() {
        let left = if index == 0 {
            clusters[index].0
        } else {
            (clusters[index - 1].1 + clusters[index].0) / 2
        };
        let right = if index + 1 == clusters.len() {
            clusters[index].1
        } else {
            (clusters[index].1 + clusters[index + 1].0) / 2
        };
        if right <= left {
            return None;
        }
        column_bounds.push((left, right));
    }
    let mut data_rows: Vec<Vec<String>> = Vec::new();
    let mut cell_rects: Vec<Vec<Rect>> = Vec::new();
    let mut data_top: Option<i64> = None;
    let mut data_bottom: Option<i64> = None;
    for row_index in (first_row + 1)..=last_row {
        let cells = &row_cells[row_index];
        if cells.is_empty() {
            continue;
        }
        let Some(mapped) = map_row_cells(cells, &clusters, clusters.len()) else {
            continue;
        };
        let mut text_row = vec![String::new(); columns.len()];
        for (column, cell) in mapped.iter().enumerate() {
            if let Some(cell) = cell {
                text_row[column] = cell.text.clone();
            }
        }
        let row = &rows[row_index];
        let mut rects = Vec::with_capacity(columns.len());
        for &(left, right) in &column_bounds {
            rects.push(table_rect_from_bounds(left, row.top, right, row.bottom)?);
        }
        data_rows.push(text_row);
        cell_rects.push(rects);
        data_top = Some(data_top.map_or(row.top, |top| top.min(row.top)));
        data_bottom = Some(data_bottom.map_or(row.bottom, |bottom| bottom.max(row.bottom)));
    }
    if data_rows.is_empty() || 1 + data_rows.len() > rows_cap {
        return None;
    }
    let table_bounds = table_rect_from_bounds(
        column_bounds.first().map(|bounds| bounds.0)?,
        rows[first_row].top.min(data_top?),
        column_bounds.last().map(|bounds| bounds.1)?,
        rows[first_row].bottom.max(data_bottom?),
    )?;
    Some(DocumentTable {
        columns,
        rows: data_rows,
        cell_rects,
        bounds: table_bounds,
    })
}

/// Extract deterministic geometric tables from positioned text fragments. Pure
/// offline and on-demand: callers pass fragments only when document extraction
/// actually needs structure, so idle/capture/UI threads pay zero cost. No table
/// (or sparse prose) returns an empty `Vec` quickly and fail-open.
pub fn extract_document_tables(fragments: &[DocumentTextFragment]) -> Vec<DocumentTable> {
    if fragments.is_empty() || fragments.len() > DOCUMENT_TABLE_MAX_FRAGMENTS {
        return Vec::new();
    }
    let mut tokens = Vec::new();
    let mut heights = Vec::new();
    for fragment in fragments {
        let Some((x0, y0, x1, y1)) = table_rect_bounds(&fragment.rect) else {
            continue;
        };
        let text = normalize_fragment_text(&fragment.text);
        if text.is_empty() {
            continue;
        }
        heights.push(y1 - y0);
        tokens.push(FragmentToken {
            text,
            x0,
            y0,
            x1,
            y1,
        });
    }
    // At least two rows with two cells are needed for a table; this fast path
    // keeps sparse prose and malformed tiny inputs allocation-light.
    if tokens.len() < 4 {
        return Vec::new();
    }
    let median_height = table_median(heights);
    let rows = cluster_document_rows(tokens, median_height);
    if rows.len() < 2 {
        return Vec::new();
    }
    let split_gap = (median_height * 3 / 4).max(2);
    let join_gap = (median_height / 5).max(1);
    let row_cells: Vec<Vec<TableCell>> = rows
        .iter()
        .map(|row| build_row_cells(&row.tokens, split_gap, join_gap))
        .collect();
    let anchors: Vec<usize> = row_cells
        .iter()
        .enumerate()
        .filter(|(_, cells)| cells.len() >= 2)
        .map(|(index, _)| index)
        .collect();
    if anchors.len() < 2 {
        return Vec::new();
    }
    let band_gap_limit = (median_height * 4).max(4);
    let mut bands: Vec<Vec<usize>> = Vec::new();
    for anchor in anchors {
        let joins_last = bands
            .last()
            .and_then(|band| band.last())
            .is_some_and(|&previous| {
                rows[anchor].top - rows[previous].bottom <= band_gap_limit
            });
        if joins_last {
            bands
                .last_mut()
                .expect("checked above")
                .push(anchor);
        } else {
            bands.push(vec![anchor]);
        }
    }
    let mut tables = Vec::new();
    for band in bands {
        if band.len() < 2 {
            continue;
        }
        if let Some(table) = extract_table_from_band(
            &rows,
            &row_cells,
            &band,
            DOCUMENT_TABLE_MAX_COLUMNS,
            DOCUMENT_TABLE_MAX_ROWS,
        ) {
            tables.push(table);
        }
    }
    tables
}

/// Convenience for callers that only consume the first detected table.
pub fn extract_document_table(fragments: &[DocumentTextFragment]) -> Option<DocumentTable> {
    extract_document_tables(fragments).into_iter().next()
}

/// One open PDF document behind the text-extraction boundary. Implementations
/// are kept behind the cache's `Arc` so visited versions reuse the parsed
/// handle (issue #139) instead of reopening the file per page.
trait PdfDocumentHandle: Send + Sync {
    fn page_count(&self) -> u32;
    /// Extracts one 1-based page as plain text.
    fn extract_page_text(&self, page: u32) -> Result<String, String>;

    /// Optional positioned glyph/word/span fragments for geometric table
    /// extraction. Backends without layout metadata (e.g. pure lopdf fallback)
    /// return an empty list; geometry errors are non-fatal for text extraction.
    fn extract_page_fragments(&self, _page: u32) -> Result<Vec<DocumentTextFragment>, String> {
        Ok(Vec::new())
    }
}

/// Pluggable PDF text engine boundary (issue #132). The default backend is
/// lopdf; the optional `pdfium` feature adds a pdfium-render backend that
/// falls back to lopdf through `FallbackBackend` whenever it cannot open a
/// file. Both engines sit behind this small trait so the cache and public
/// result types do not depend on either engine.
trait PdfBackend: Send + Sync {
    fn name(&self) -> &'static str;
    fn open(&self, path: &str) -> Result<Arc<dyn PdfDocumentHandle>, String>;
}

/// Default pure-Rust engine: the pre-#132 lopdf text path, unchanged.
struct LopdfBackend;

struct LopdfDocument {
    document: lopdf::Document,
}

impl PdfDocumentHandle for LopdfDocument {
    fn page_count(&self) -> u32 {
        self.document.get_pages().len() as u32
    }

    fn extract_page_text(&self, page: u32) -> Result<String, String> {
        self.document
            .extract_text(&[page])
            .map_err(|err| format!("pdf text extraction failed: {err}"))
    }
}

impl PdfBackend for LopdfBackend {
    fn name(&self) -> &'static str {
        "lopdf"
    }

    fn open(&self, path: &str) -> Result<Arc<dyn PdfDocumentHandle>, String> {
        let document =
            lopdf::Document::load(path).map_err(|err| format!("pdf load failed: {err}"))?;
        Ok(Arc::new(LopdfDocument { document }))
    }
}

/// Tries `primary` (pdfium) and falls back to `fallback` (lopdf) when the
/// primary engine cannot open a document — e.g. a missing `pdfium.dll` on a
/// feature-enabled build, or a PDF the primary parser rejects. A feature
/// build never fails just because the optional native library is absent.
#[cfg(any(feature = "pdfium", test))]
struct FallbackBackend {
    primary: Arc<dyn PdfBackend>,
    fallback: Arc<dyn PdfBackend>,
}

#[cfg(any(feature = "pdfium", test))]
impl FallbackBackend {
    fn new(primary: Arc<dyn PdfBackend>, fallback: Arc<dyn PdfBackend>) -> Self {
        Self { primary, fallback }
    }
}

#[cfg(any(feature = "pdfium", test))]
impl PdfBackend for FallbackBackend {
    fn name(&self) -> &'static str {
        "auto"
    }

    fn open(&self, path: &str) -> Result<Arc<dyn PdfDocumentHandle>, String> {
        match self.primary.open(path) {
            Ok(document) => Ok(document),
            Err(primary_error) => {
                tracing::warn!(
                    backend = self.primary.name(),
                    error = %primary_error,
                    "pdf backend unavailable for this document; falling back to {}",
                    self.fallback.name()
                );
                self.fallback.open(path).map_err(|fallback_error| {
                    format!(
                        "{} failed: {primary_error}; {} fallback failed: {fallback_error}",
                        self.primary.name(),
                        self.fallback.name()
                    )
                })
            }
        }
    }
}

/// `NEWTYPE_PDF_ENGINE` override for the PDF text backend.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PdfEngineChoice {
    /// pdfium when this build has it and it loads, otherwise lopdf.
    Auto,
    Lopdf,
    Pdfium,
}

impl PdfEngineChoice {
    fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Lopdf => "lopdf",
            Self::Pdfium => "pdfium",
        }
    }
}

/// Stable code carried by the one-time degraded-backend warning and status.
pub const PDF_BACKEND_UNAVAILABLE_CODE: &str = "pdf_backend_unavailable";

/// Optional, degraded-only observe observability (#132). Healthy observe
/// responses carry no `pdfBackend` field; see `observe_pdf_backend_status`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct PdfBackendStatus {
    /// `NEWTYPE_PDF_ENGINE` selection after default/unknown normalization.
    pub requested: String,
    /// The engine actually serving document text now: `pdfium` or `lopdf`.
    pub active: String,
    /// True only when PDFium's dynamic library loaded successfully.
    pub loaded: bool,
    /// Present when a requested/auto PDFium path degraded to lopdf.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl PdfBackendStatus {
    /// A fallback from auto/pdfium to lopdf is the only degraded state; an
    /// explicit `lopdf` kill-switch choice is healthy and stays off the wire.
    pub fn is_degraded(&self) -> bool {
        self.active == "lopdf" && self.requested != "lopdf"
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PdfActiveBackend {
    Lopdf,
    Pdfium,
}

impl PdfActiveBackend {
    fn as_str(self) -> &'static str {
        match self {
            Self::Lopdf => "lopdf",
            Self::Pdfium => "pdfium",
        }
    }
}

/// Pure engine-choice decision, separated from the OS/DLL probe so the
/// auto-fallback truth table is unit-testable without a real pdfium.dll.
/// `probe_ok` is ignored for an explicit lopdf kill switch (no probe).
fn choose_pdf_backend(
    choice: PdfEngineChoice,
    probe_ok: bool,
) -> (PdfActiveBackend, PdfBackendStatus) {
    let requested = choice.as_str().to_string();
    if choice == PdfEngineChoice::Lopdf {
        return (
            PdfActiveBackend::Lopdf,
            PdfBackendStatus {
                requested,
                active: PdfActiveBackend::Lopdf.as_str().to_string(),
                loaded: false,
                reason: None,
            },
        );
    }
    if probe_ok {
        (
            PdfActiveBackend::Pdfium,
            PdfBackendStatus {
                requested,
                active: PdfActiveBackend::Pdfium.as_str().to_string(),
                loaded: true,
                reason: None,
            },
        )
    } else {
        (
            PdfActiveBackend::Lopdf,
            PdfBackendStatus {
                requested,
                active: PdfActiveBackend::Lopdf.as_str().to_string(),
                loaded: false,
                reason: Some(format!(
                    "{PDF_BACKEND_UNAVAILABLE_CODE}: pdfium library unavailable; using lopdf"
                )),
            },
        )
    }
}

/// Parses `NEWTYPE_PDF_ENGINE`: "lopdf" / "pdfium" / "auto" (case-insensitive,
/// surrounding whitespace ignored). Absent or unknown values mean auto so a
/// typo never breaks text extraction.
fn pdf_engine_choice(raw: Option<&str>) -> PdfEngineChoice {
    match raw.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) if value.eq_ignore_ascii_case("lopdf") => PdfEngineChoice::Lopdf,
        Some(value) if value.eq_ignore_ascii_case("pdfium") => PdfEngineChoice::Pdfium,
        _ => PdfEngineChoice::Auto,
    }
}

struct SelectedPdfBackend {
    backend: Box<dyn PdfBackend>,
    status: PdfBackendStatus,
}

/// Process-wide selected backend + the first-probe status. The environment
/// override is read once; restart the daemon to switch engines.
static PDF_BACKEND_SELECTION: OnceLock<SelectedPdfBackend> = OnceLock::new();

fn selected_pdf_backend() -> &'static SelectedPdfBackend {
    PDF_BACKEND_SELECTION.get_or_init(select_pdf_backend)
}

/// Process-wide backend selection for builds without the pdfium feature.
#[cfg(not(feature = "pdfium"))]
fn select_pdf_backend() -> SelectedPdfBackend {
    let choice = pdf_engine_choice(std::env::var("NEWTYPE_PDF_ENGINE").ok().as_deref());
    let (_, mut status) = choose_pdf_backend(choice, false);
    if choice != PdfEngineChoice::Lopdf {
        status.reason = Some(format!(
            "{PDF_BACKEND_UNAVAILABLE_CODE}: this build has no `pdfium` feature; using lopdf"
        ));
        tracing::warn!(
            code = PDF_BACKEND_UNAVAILABLE_CODE,
            "pdf backend unavailable (build has no `pdfium` feature); using lopdf"
        );
    }
    SelectedPdfBackend { backend: Box::new(LopdfBackend), status }
}

/// Process-wide backend selection for feature-enabled builds. pdfium is
/// probed first (and the library is loaded once); if it is missing the plain
/// lopdf backend is used. A successfully loaded pdfium still falls back per
/// document through `FallbackBackend`.
#[cfg(feature = "pdfium")]
fn select_pdf_backend() -> SelectedPdfBackend {
    let choice = pdf_engine_choice(std::env::var("NEWTYPE_PDF_ENGINE").ok().as_deref());
    if choice == PdfEngineChoice::Lopdf {
        let (_, status) = choose_pdf_backend(choice, false);
        return SelectedPdfBackend { backend: Box::new(LopdfBackend), status };
    }
    match pdfium_backend::PdfiumBackend::new() {
        Ok(pdfium) => {
            let (_, status) = choose_pdf_backend(choice, true);
            SelectedPdfBackend {
                backend: Box::new(FallbackBackend::new(
                    Arc::new(pdfium),
                    Arc::new(LopdfBackend),
                )),
                status,
            }
        }
        Err(error) => {
            let (_, mut status) = choose_pdf_backend(choice, false);
            status.reason = Some(format!("{PDF_BACKEND_UNAVAILABLE_CODE}: {error}"));
            tracing::warn!(
                code = PDF_BACKEND_UNAVAILABLE_CODE,
                error = %error,
                "pdfium backend unavailable; using lopdf"
            );
            SelectedPdfBackend { backend: Box::new(LopdfBackend), status }
        }
    }
}

/// Process-wide selected PDF backend. The `NEWTYPE_PDF_ENGINE` override is
/// read once; restart the daemon to switch engines.
fn default_pdf_backend() -> &'static dyn PdfBackend {
    selected_pdf_backend().backend.as_ref()
}

/// Snapshot of the first-probe backend choice. Calling this initializes the
/// process-wide selection; healthy choices are not copied to observe.
pub fn pdf_backend_status() -> &'static PdfBackendStatus {
    &selected_pdf_backend().status
}

/// Optional observe attachment: only a real auto/pdfium->lopdf degradation is
/// copied onto the wire. Returns None before any PDF text call initializes the
/// selection, and None for healthy/auto/pdfium or explicit lopdf.
pub fn observe_pdf_backend_status() -> Option<PdfBackendStatus> {
    let selection = PDF_BACKEND_SELECTION.get()?;
    selection
        .status
        .is_degraded()
        .then(|| selection.status.clone())
}

/// pdfium-render backend (issue #132), compiled only with `--features pdfium`.
/// The crate dynamically loads PDFium, so enabling the feature needs no native
/// SDK at build time; if `pdfium.dll` is absent the backend is never selected.
#[cfg(feature = "pdfium")]
mod pdfium_backend {
    use super::{PdfBackend, PdfDocumentHandle};
    use pdfium_render::prelude::{PdfDocument, Pdfium};
    use std::sync::{Arc, OnceLock};

    /// pdfium-render's `thread_safe` feature (mandatory in Cargo.toml)
    /// serializes every PDFium call behind one global mutex. Its handles own
    /// raw pointers and do not auto-implement Send/Sync, so these wrappers
    /// assert those traits under that lock.
    struct PdfiumHandle(Pdfium);

    // SAFETY: Cargo.toml enables pdfium-render's `thread_safe` feature, which
    // serializes all PDFium access; no raw handle escapes this module.
    unsafe impl Send for PdfiumHandle {}
    unsafe impl Sync for PdfiumHandle {}

    pub(super) fn shared_pdfium() -> Result<&'static Pdfium, String> {
        static PDFIUM: OnceLock<Result<PdfiumHandle, String>> = OnceLock::new();
        match PDFIUM.get_or_init(|| {
            let configured = std::env::var("NEWTYPE_PDFIUM_LIBRARY")
                .ok()
                .filter(|path| !path.trim().is_empty());
            let bindings = match configured {
                Some(path) => Pdfium::bind_to_library(path.trim())
                    .map_err(|err| format!("pdfium library load failed ({path}): {err}")),
                None => Pdfium::bind_to_system_library()
                    .map_err(|err| format!("pdfium library load failed: {err}")),
            }?;
            Ok(PdfiumHandle(Pdfium::new(bindings)))
        }) {
            Ok(handle) => Ok(&handle.0),
            Err(err) => Err(err.clone()),
        }
    }

    /// pdfium-render backed engine. Construction probes (and memoizes) the
    /// native library so `select_pdf_backend` can choose pure lopdf cleanly
    /// when `pdfium.dll` is absent.
    pub(super) struct PdfiumBackend;

    impl PdfiumBackend {
        pub(super) fn new() -> Result<Self, String> {
            shared_pdfium().map(|_| Self)
        }
    }

    struct PdfiumDocument {
        document: PdfDocument<'static>,
    }

    // SAFETY: see PdfiumHandle — all calls into the raw PDFium handles are
    // serialized by pdfium-render's thread_safe global lock.
    unsafe impl Send for PdfiumDocument {}
    unsafe impl Sync for PdfiumDocument {}

    impl PdfDocumentHandle for PdfiumDocument {
        fn page_count(&self) -> u32 {
            self.document.pages().len().max(0) as u32
        }

        fn extract_page_text(&self, page: u32) -> Result<String, String> {
            let index = page.saturating_sub(1) as i32;
            let page = self
                .document
                .pages()
                .get(index)
                .map_err(|err| format!("pdfium page load failed: {err}"))?;
            let text = page
                .text()
                .map_err(|err| format!("pdfium text extraction failed: {err}"))?;
            Ok(text.all())
        }

        fn extract_page_fragments(&self, page: u32) -> Result<Vec<super::DocumentTextFragment>, String> {
            let index = page.saturating_sub(1) as i32;
            let page = self
                .document
                .pages()
                .get(index)
                .map_err(|err| format!("pdfium page load failed: {err}"))?;
            let page_height = page.height().value;
            if !page_height.is_finite() || page_height <= 0.0 {
                return Ok(Vec::new());
            }
            let text = page
                .text()
                .map_err(|err| format!("pdfium text extraction failed: {err}"))?;
            let mut fragments = Vec::new();
            for segment in text.segments().iter() {
                let segment_text = segment.text();
                if segment_text.trim().is_empty() {
                    continue;
                }
                let bounds = segment.bounds();
                let left = bounds.left().value.min(bounds.right().value);
                let right = bounds.left().value.max(bounds.right().value);
                // PDF coordinates are bottom-up; convert to deterministic
                // top-down document pixels so table row order matches reading order.
                let top = page_height
                    - bounds.top().value.max(bounds.bottom().value);
                let bottom = page_height
                    - bounds.top().value.min(bounds.bottom().value);
                if !left.is_finite()
                    || !right.is_finite()
                    || !top.is_finite()
                    || !bottom.is_finite()
                {
                    continue;
                }
                let x0 = left.round().clamp(i32::MIN as f32, i32::MAX as f32) as i32;
                let y0 = top.round().clamp(i32::MIN as f32, i32::MAX as f32) as i32;
                let x1 = right.round().clamp(i32::MIN as f32, i32::MAX as f32) as i32;
                let y1 = bottom.round().clamp(i32::MIN as f32, i32::MAX as f32) as i32;
                if x1 <= x0 || y1 <= y0 {
                    continue;
                }
                fragments.push(super::DocumentTextFragment::new(
                    segment_text,
                    super::Rect {
                        x: x0,
                        y: y0,
                        width: x1 - x0,
                        height: y1 - y0,
                    },
                ));
                // Bound geometry ingestion; extraction fails open if above the
                // shared table fragment cap.
                if fragments.len() > super::DOCUMENT_TABLE_MAX_FRAGMENTS {
                    break;
                }
            }
            Ok(fragments)
        }
    }

    impl PdfBackend for PdfiumBackend {
        fn name(&self) -> &'static str {
            "pdfium"
        }

        fn open(&self, path: &str) -> Result<Arc<dyn PdfDocumentHandle>, String> {
            let pdfium = shared_pdfium()?;
            let document = pdfium
                .load_pdf_from_file(path, None)
                .map_err(|err| format!("pdfium load failed: {err}"))?;
            Ok(Arc::new(PdfiumDocument { document }))
        }
    }
}

/// Shared PDFium handle for other native PDF producers (for example
/// `document_vectors`).  Reusing the one process-wide `Pdfium` instance is
/// required because pdfium-render refuses a second binding initialisation.
#[cfg(feature = "pdfium")]
pub(crate) fn shared_pdfium() -> Result<&'static pdfium_render::prelude::Pdfium, String> {
    pdfium_backend::shared_pdfium()
}

/// Extracts the text layer of a local PDF. `pages` are 1-based; an empty list
/// extracts the whole document (capped at 200 pages to bound memory).
pub fn extract_pdf_text(path: &str, pages: &[u32]) -> Result<String, String> {
    pdf_text_result(path, pages).map(|result| result.text)
}

pub fn pdf_text_result(path: &str, pages: &[u32]) -> Result<DocumentTextResult, String> {
    pdf_text_result_with_backend(default_pdf_backend(), path, pages)
}

/// Uncached extraction through a specific backend (also the seam mocked by
/// the backend-boundary tests).
fn pdf_text_result_with_backend(
    backend: &dyn PdfBackend,
    path: &str,
    pages: &[u32],
) -> Result<DocumentTextResult, String> {
    let document = backend.open(path)?;
    let page_count = document.page_count();
    let selected = selected_pages(page_count, pages);
    if selected.is_empty() {
        return Err(format!(
            "no valid pages in selection (document has {page_count} pages)"
        ));
    }
    let mut text = String::new();
    let mut tables = Vec::new();
    for page in &selected {
        text.push_str(&document.extract_page_text(*page)?);
        tables.extend(extract_page_tables(&document, *page));
    }
    Ok(DocumentTextResult {
        path: path.to_string(),
        page_count,
        pages: selected,
        text_layer_empty: text.trim().is_empty(),
        text,
        tables: if tables.is_empty() { None } else { Some(tables) },
    })
}

fn ascii_starts_with_ignore_case(value: &str, prefix: &str) -> bool {
    value.len() >= prefix.len()
        && value.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
}

fn strip_fragment(value: &str) -> &str {
    match value.find(['#', '?']) {
        Some(idx) => &value[..idx],
        None => value,
    }
}

/// Extracts the local filesystem path from a document URI when it is one.
/// Returns None for URLs and non-PDF documents.
///
/// Supports RFC 8089 `file:///C:/...`, `file://localhost/C:/...` and
/// `file://server/share/...` (authority becomes a UNC path), plus bare
/// Windows/WSL UNC paths such as `\\wsl$\Ubuntu\...` (issue #94/#104/#119).
pub fn local_pdf_path(uri: &str) -> Option<String> {
    let trimmed = uri.trim();
    if ascii_starts_with_ignore_case(trimmed, "file:") {
        let after = strip_fragment(&trimmed["file:".len()..]);
        let raw_path = if let Some(after_slashes) = after.strip_prefix("//") {
            let (authority, tail) = match after_slashes.find('/') {
                Some(idx) => (&after_slashes[..idx], &after_slashes[idx..]),
                None => (after_slashes, ""),
            };
            if authority.is_empty() || authority.eq_ignore_ascii_case("localhost") {
                tail.to_string()
            } else {
                // RFC 8089 file://server/share/... maps to a UNC path.
                let mut unc = format!("\\\\{}", authority);
                unc.push_str(&tail.replace('/', "\\"));
                unc
            }
        } else {
            after.to_string()
        };
        let mut decoded = percent_decode(&raw_path);
        // Trim a leading slash before a Windows drive letter (`file:///C:/x` -> `C:/x`).
        let bytes = decoded.as_bytes();
        if bytes.len() >= 3
            && bytes[0] == b'/'
            && bytes[1].is_ascii_alphabetic()
            && bytes[2] == b':'
        {
            decoded.remove(0);
        }
        return decoded.to_lowercase().ends_with(".pdf").then_some(decoded);
    }
    let nofrag = strip_fragment(trimmed);
    let lower = nofrag.to_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return None;
    }
    if lower.ends_with(".pdf") && (nofrag.contains('\\') || nofrag.contains(":/") || nofrag.contains('/')) {
        return Some(nofrag.to_string());
    }
    None
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(v) = u8::from_str_radix(&input[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Small true-LRU cache: a hit moves the entry to the most-recent position and an
/// insert evicts the least-recently-used entry (issue #94/#104/#119/#139).
struct LruCache<K, V> {
    capacity: usize,
    entries: Vec<(K, V)>,
}

impl<K: PartialEq, V: Clone> LruCache<K, V> {
    fn new(capacity: usize) -> Self {
        Self { capacity: capacity.max(1), entries: Vec::new() }
    }

    fn get(&mut self, key: &K) -> Option<V> {
        let index = self.entries.iter().position(|(candidate, _)| candidate == key)?;
        let entry = self.entries.remove(index);
        let value = entry.1.clone();
        self.entries.push(entry);
        Some(value)
    }

    fn insert(&mut self, key: K, value: V) {
        if let Some(index) = self.entries.iter().position(|(candidate, _)| *candidate == key) {
            self.entries.remove(index);
        }
        while self.entries.len() >= self.capacity {
            self.entries.remove(0);
        }
        self.entries.push((key, value));
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }
}

/// Maximum number of parsed PDF documents (book handles) kept in the LRU.
/// Issue #139 proposal 18 asks for 4-8 books; six covers alternating between a
/// handful of open papers while bounding retained memory.
const DOCUMENT_CACHE_CAPACITY: usize = 6;

/// Per-page text strings are much smaller than a parsed book, but still bounded:
/// 512 pages spans two 200-page documents plus page-turn/overlap traffic.
const PAGE_CACHE_CAPACITY: usize = 512;

/// Identity of one parsed PDF version: canonical path + size + nanosecond mtime.
/// Rewriting the file on disk changes `size`/`mtime_ns`, which starts a new
/// version automatically (issue #139 - document-handle LRU).
#[derive(Debug, Clone, PartialEq, Eq)]
struct FileVersion {
    path: String,
    size: u64,
    mtime_ns: u128,
}

/// Cache identity of one parsed document: backend name + file version.
#[derive(Debug, Clone, PartialEq, Eq)]
struct DocumentCacheKey {
    backend: &'static str,
    file_version: FileVersion,
}

/// Identity of one cached single page: backend + file version + 1-based page.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PageCacheKey {
    backend: &'static str,
    file_version: FileVersion,
    page: u32,
}

/// Bounded cache of parsed document handles plus per-page text fragments.
///
/// Previously one whole result was keyed by (file, page selection), so turning
/// from page 1 to page 2 re-parsed the PDF and a [1, 2] request missed a [1]
/// hit. Now one parsed document handle (behind `PdfBackend`) is kept per
/// backend + file version (LRU, 4-8 books) and each page's text is cached on
/// its own (bounded LRU). Keying by backend keeps a pdfium result from being
/// served for a lopdf request (and vice versa).
struct PdfTextCache {
    documents: Mutex<LruCache<DocumentCacheKey, Arc<dyn PdfDocumentHandle>>>,
    pages: Mutex<LruCache<PageCacheKey, Arc<str>>>,
    /// Per-page geometric tables (only pages that produced at least one table);
    /// bounded by the same page LRU capacity as text.
    page_tables: Mutex<LruCache<PageCacheKey, Arc<Vec<DocumentTable>>>>,
    /// Cache-miss observability for tests: parsing/extraction only happen here.
    document_loads: AtomicU64,
    page_extractions: AtomicU64,
}

/// Optional geometry extraction for one page. Geometry is additive and must
/// never turn a previously successful text read into an error (fail-open).
fn extract_page_tables(document: &Arc<dyn PdfDocumentHandle>, page: u32) -> Vec<DocumentTable> {
    match document.extract_page_fragments(page) {
        Ok(fragments) => extract_document_tables(&fragments),
        Err(err) => {
            tracing::warn!(
                page,
                error = %err,
                "document geometry extraction failed; tables omitted"
            );
            Vec::new()
        }
    }
}

impl PdfTextCache {
    fn new(document_capacity: usize, page_capacity: usize) -> Self {
        Self {
            documents: Mutex::new(LruCache::new(document_capacity)),
            pages: Mutex::new(LruCache::new(page_capacity)),
            page_tables: Mutex::new(LruCache::new(page_capacity)),
            document_loads: AtomicU64::new(0),
            page_extractions: AtomicU64::new(0),
        }
    }

    fn new_default() -> Self {
        Self::new(DOCUMENT_CACHE_CAPACITY, PAGE_CACHE_CAPACITY)
    }

    /// Returns the cached handle for the file's current version, opening it
    /// through `backend` only on a miss. Cache locks are never held across
    /// `PdfBackend::open`.
    fn document_for(
        &self,
        backend: &dyn PdfBackend,
        path: &str,
    ) -> Result<(FileVersion, Arc<dyn PdfDocumentHandle>), String> {
        let version = file_version_of(path)?;
        let key = DocumentCacheKey { backend: backend.name(), file_version: version.clone() };
        if let Ok(mut guard) = self.documents.lock() {
            if let Some(document) = guard.get(&key) {
                return Ok((version, document));
            }
        }
        let document = backend.open(path)?;
        self.document_loads.fetch_add(1, Ordering::Relaxed);
        // Only memoize if the file did not change while it was being parsed;
        // otherwise the next call reloads under the new version.
        if file_version_of(path).ok().as_ref() == Some(&version) {
            if let Ok(mut guard) = self.documents.lock() {
                guard.insert(key, document.clone());
            }
        }
        Ok((version, document))
    }

    /// Extracts one page's text, hitting the per-version page cache when
    /// possible. The cache lock is never held across the backend call.
    fn page_text(
        &self,
        backend: &'static str,
        file_version: &FileVersion,
        document: &Arc<dyn PdfDocumentHandle>,
        page: u32,
    ) -> Result<Arc<str>, String> {
        let key = PageCacheKey { backend, file_version: file_version.clone(), page };
        if let Ok(mut guard) = self.pages.lock() {
            if let Some(hit) = guard.get(&key) {
                return Ok(hit);
            }
        }
        let text: Arc<str> = document.extract_page_text(page)?.into();
        self.page_extractions.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut guard) = self.pages.lock() {
            guard.insert(key, text.clone());
        }
        Ok(text)
    }

    /// Extracts and caches one page's geometric tables. Missing geometry or
    /// malformed fragments fail open to an empty list; the text path is untouched.
    fn page_tables(
        &self,
        backend: &'static str,
        file_version: &FileVersion,
        document: &Arc<dyn PdfDocumentHandle>,
        page: u32,
    ) -> Arc<Vec<DocumentTable>> {
        let key = PageCacheKey { backend, file_version: file_version.clone(), page };
        if let Ok(mut guard) = self.page_tables.lock() {
            if let Some(hit) = guard.get(&key) {
                return hit;
            }
        }
        let tables = Arc::new(extract_page_tables(document, page));
        if let Ok(mut guard) = self.page_tables.lock() {
            guard.insert(key, tables.clone());
        }
        tables
    }
}

/// Resolves a requested page selection against `page_count`: an empty list means
/// the whole document (capped at 200 pages); otherwise keep only valid 1-based
/// pages in caller order.
fn selected_pages(page_count: u32, pages: &[u32]) -> Vec<u32> {
    if pages.is_empty() {
        (1..=page_count.min(200)).collect()
    } else {
        pages.iter().copied().filter(|page| *page >= 1 && *page <= page_count).collect()
    }
}

fn file_version_of(path: &str) -> Result<FileVersion, String> {
    let metadata = std::fs::metadata(path).map_err(|err| format!("pdf stat failed: {err}"))?;
    let mtime_ns = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let canonical = std::fs::canonicalize(path)
        .map(|canonical| canonical.to_string_lossy().into_owned())
        .unwrap_or_else(|_| path.to_string());
    Ok(FileVersion { path: canonical, size: metadata.len(), mtime_ns })
}

fn pdf_text_result_with_backend_in(
    cache: &PdfTextCache,
    backend: &dyn PdfBackend,
    path: &str,
    pages: &[u32],
) -> Result<DocumentTextResult, String> {
    let (file_version, document) = cache.document_for(backend, path)?;
    let page_count = document.page_count();
    // Preserve the pre-#139 cached semantics: [3, 1, 3] is the same request as
    // [1, 3] (ascending, deduplicated), independent of the per-page cache keys.
    let mut selected = selected_pages(page_count, pages);
    selected.sort_unstable();
    selected.dedup();
    if selected.is_empty() {
        return Err(format!(
            "no valid pages in selection (document has {page_count} pages)"
        ));
    }
    // Compose the requested selection from per-page cache entries. A page turn
    // (`[1]` -> `[2]`) reuses the parsed handle; an overlapping range (`[1]` ->
    // `[1, 2]`) extracts only the page that is not cached yet.
    let mut text = String::new();
    let mut tables = Vec::new();
    for page in &selected {
        text.push_str(&cache.page_text(backend.name(), &file_version, &document, *page)?);
        tables.extend(
            cache
                .page_tables(backend.name(), &file_version, &document, *page)
                .iter()
                .cloned(),
        );
    }
    Ok(DocumentTextResult {
        path: path.to_string(),
        page_count,
        pages: selected,
        text_layer_empty: text.trim().is_empty(),
        text,
        tables: if tables.is_empty() { None } else { Some(tables) },
    })
}

fn pdf_text_result_cached_in(
    cache: &PdfTextCache,
    path: &str,
    pages: &[u32],
) -> Result<DocumentTextResult, String> {
    pdf_text_result_with_backend_in(cache, default_pdf_backend(), path, pages)
}

/// Memoized PDF extraction (issue #94/#139): parse each file version at most
/// once (bounded document-handle LRU) and cache single-page text per file
/// version so page turns and overlapping page ranges avoid re-parsing the PDF.
pub fn pdf_text_result_cached(path: &str, pages: &[u32]) -> Result<DocumentTextResult, String> {
    static CACHE: OnceLock<PdfTextCache> = OnceLock::new();
    let cache = CACHE.get_or_init(PdfTextCache::new_default);
    pdf_text_result_cached_in(cache, path, pages)
}

/// Async wrapper for IPC handlers (issue #94/#104/#119): lopdf parsing and page
/// extraction run on Tokio's blocking pool so the single control loop can keep
/// serving observe/paint/act while a 200-page PDF is parsed. Callers should await
/// this instead of calling the synchronous variant on the IPC thread.
pub async fn pdf_text_result_cached_async(
    path: String,
    pages: Vec<u32>,
) -> Result<DocumentTextResult, String> {
    tokio::task::spawn_blocking(move || pdf_text_result_cached(&path, &pages))
        .await
        .map_err(|err| format!("pdf text extraction task failed: {err}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn df(text: &str, x: i32, y: i32, width: i32, height: i32) -> DocumentTextFragment {
        DocumentTextFragment::new(
            text,
            Rect {
                x,
                y,
                width,
                height,
            },
        )
    }

    #[test]
    fn document_table_extracts_standard_multiline_multicolumn_grid() {
        let fragments = vec![
            df("Name", 20, 10, 40, 14),
            df("Role", 180, 10, 40, 14),
            df("Score", 340, 10, 50, 14),
            df("Ada", 20, 40, 24, 14),
            df("Lovelace", 50, 40, 56, 14),
            df("Engineer", 180, 40, 56, 14),
            df("95", 340, 40, 14, 14),
            df("Grace", 20, 70, 36, 14),
            df("Admiral", 180, 70, 48, 14),
            df("89", 340, 70, 14, 14),
            df("Linus", 20, 100, 36, 14),
            df("Maintainer", 180, 100, 72, 14),
            df("77", 340, 100, 14, 14),
        ];
        let table = extract_document_table(&fragments).expect("standard table");
        assert_eq!(table.columns, vec!["Name", "Role", "Score"]);
        assert_eq!(
            table.rows,
            vec![
                vec!["Ada Lovelace", "Engineer", "95"],
                vec!["Grace", "Admiral", "89"],
                vec!["Linus", "Maintainer", "77"],
            ]
        );
        assert_eq!(table.cell_rects.len(), table.rows.len());
        assert!(table.cell_rects.iter().all(|row| row.len() == table.columns.len()));
        let first = table.cell_rects[0][0];
        assert_eq!(first.x, 20);
        assert_eq!(first.y, 40);
        assert_eq!(first.height, 14);
        assert!(first.width > 0);
        assert_eq!(table.cell_rects[1][2].x, table.cell_rects[0][2].x);
        assert!(table.bounds.x <= 20 && table.bounds.y <= 10);
        assert!(table.bounds.x + table.bounds.width >= 390);
        assert!(table.bounds.y + table.bounds.height >= 114);
        let payload = table.to_table_payload();
        assert_eq!(payload.columns, table.columns);
        assert_eq!(payload.rows, table.rows);
        assert_eq!(payload.sortable, None);
        assert_eq!(payload.editable, None);
        // Deterministic repeated extraction.
        assert_eq!(extract_document_tables(&fragments), vec![table]);
    }

    #[test]
    fn document_table_aligns_missing_and_empty_cells_to_inferred_columns() {
        let fragments = vec![
            // Header intentionally has no token for the middle column.
            df("Name", 20, 10, 40, 14),
            df("Score", 340, 10, 50, 14),
            // Missing middle cell.
            df("Alice", 20, 40, 36, 14),
            df("10", 340, 40, 14, 14),
            // Single-cell row between anchors, aligned to the middle column.
            df("Lead", 180, 55, 32, 14),
            // Trailing empty cell.
            df("Bob", 20, 70, 28, 14),
            df("QA", 180, 70, 20, 14),
        ];
        let table = extract_document_table(&fragments).expect("sparse cells table");
        assert_eq!(table.columns, vec!["Name", "", "Score"]);
        assert_eq!(
            table.rows,
            vec![
                vec!["Alice", "", "10"],
                vec!["", "Lead", ""],
                vec!["Bob", "QA", ""],
            ]
        );
        assert_eq!(table.cell_rects.len(), 3);
        assert!(table.cell_rects.iter().all(|row| row.len() == 3));
        // Empty cells still receive positive, row-aligned editable grid rects.
        let empty = table.cell_rects[0][1];
        assert_eq!(empty.y, 40);
        assert_eq!(empty.height, 14);
        assert!(empty.width > 0);
        assert_eq!(table.cell_rects[1][1].y, 55);
        let trailing = table.cell_rects[2][2];
        assert_eq!(trailing.y, 70);
        assert!(trailing.width > 0);
    }

    #[test]
    fn document_table_fails_open_for_prose_and_sparse_fragments() {
        let prose = vec![
            df("The", 20, 10, 20, 12),
            df("quick", 43, 10, 30, 12),
            df("brown", 76, 10, 30, 12),
            df("fox", 109, 10, 18, 12),
            df("jumps", 20, 26, 30, 12),
            df("over", 53, 26, 24, 12),
            df("the", 80, 26, 18, 12),
            df("lazy", 101, 26, 24, 12),
            df("dog", 20, 42, 20, 12),
            df("without", 43, 42, 38, 12),
            df("any", 84, 42, 22, 12),
            df("columns", 109, 42, 42, 12),
        ];
        assert!(extract_document_tables(&prose).is_empty());
        assert!(extract_document_table(&prose).is_none());
        assert!(extract_document_tables(&[df("One", 20, 10, 24, 12)]).is_empty());
        assert!(extract_document_tables(&[
            df("   ", 20, 10, 24, 12),
            df("ignored", 20, 10, 0, 12),
            df("ignored", 20, 10, 24, -4),
        ])
        .is_empty());
    }

    #[test]
    fn document_table_preserves_english_japanese_and_chinese_cells() {
        let fragments = vec![
            df("Item", 20, 10, 32, 16),
            df("数量", 180, 10, 32, 16),
            df("备注", 340, 10, 32, 16),
            df("Total", 20, 40, 36, 16),
            df("合計", 180, 40, 32, 16),
            df("总计", 340, 40, 32, 16),
            // CJK glyph fragments inside one cell must not gain artificial spaces.
            df("合", 20, 70, 14, 16),
            df("計", 34, 70, 14, 16),
            df("3", 180, 70, 10, 16),
            df("总", 340, 70, 14, 16),
            df("计", 354, 70, 14, 16),
        ];
        let table = extract_document_table(&fragments).expect("multilingual table");
        assert_eq!(table.columns, vec!["Item", "数量", "备注"]);
        assert_eq!(
            table.rows,
            vec![
                vec!["Total", "合計", "总计"],
                vec!["合計", "3", "总计"],
            ]
        );
    }

    #[test]
    fn document_table_bounds_huge_fragment_rows_columns_and_cell_text() {
        // Oversized input fails open before sorting.
        let mut huge = Vec::with_capacity(DOCUMENT_TABLE_MAX_FRAGMENTS + 1);
        for index in 0..=DOCUMENT_TABLE_MAX_FRAGMENTS {
            let column = index % 2;
            huge.push(df(
                if column == 0 { "a" } else { "b" },
                20 + column as i32 * 160,
                (index / 2) as i32 * 20,
                20,
                12,
            ));
        }
        assert!(extract_document_tables(&huge).is_empty());

        // More than 32 aligned columns is rejected as a whole band.
        let mut wide = Vec::new();
        for column in 0..=DOCUMENT_TABLE_MAX_COLUMNS {
            wide.push(df("H", 20 + column as i32 * 60, 10, 20, 14));
            wide.push(df("v", 20 + column as i32 * 60, 40, 20, 14));
        }
        assert!(extract_document_tables(&wide).is_empty());

        // More than 128 physical rows is rejected instead of growing unbounded.
        let mut tall = Vec::new();
        for row in 0..=DOCUMENT_TABLE_MAX_ROWS {
            let y = row as i32 * 24;
            tall.push(df("A", 20, y, 20, 14));
            tall.push(df("B", 180, y, 20, 14));
        }
        assert!(extract_document_tables(&tall).is_empty());

        // A giant cell is clipped to the cell/table_edit character cap.
        let giant = "x".repeat(DOCUMENT_TABLE_MAX_CELL_CHARS + 100);
        let fragments = vec![
            df("A", 20, 10, 20, 14),
            df("B", 180, 10, 20, 14),
            df(&giant, 20, 40, 20, 14),
            df("1", 180, 40, 10, 14),
        ];
        let table = extract_document_table(&fragments).expect("bounded giant cell");
        assert_eq!(table.rows[0][0].chars().count(), DOCUMENT_TABLE_MAX_CELL_CHARS);
        assert!(table.columns.iter().all(|column| column.chars().count() <= DOCUMENT_TABLE_MAX_CELL_CHARS));

        // Extreme i32 coordinates clamp instead of overflowing.
        let extreme = vec![
            df("A", i32::MAX - 200, i32::MAX - 100, 20, 14),
            df("B", i32::MAX - 60, i32::MAX - 100, 20, 14),
            df("1", i32::MAX - 200, i32::MAX - 60, 20, 14),
            df("2", i32::MAX - 60, i32::MAX - 60, 20, 14),
        ];
        let table = extract_document_table(&extreme).expect("extreme coords bounded");
        assert!(table.bounds.width > 0 && table.bounds.height > 0);
        assert!(table.cell_rects.iter().flatten().all(|rect| rect.width > 0 && rect.height > 0));
    }



    #[test]
    fn local_pdf_path_handles_rfc8089_localhost_and_drive_urls() {
        assert_eq!(
            local_pdf_path("file:///C:/Users/me/My%20Paper.pdf#page=3").as_deref(),
            Some("C:/Users/me/My Paper.pdf")
        );
        assert_eq!(
            local_pdf_path("file://localhost/C:/Users/me/paper.pdf").as_deref(),
            Some("C:/Users/me/paper.pdf")
        );
        assert_eq!(
            local_pdf_path("file://localhost/D:/docs/a.pdf?x=1").as_deref(),
            Some("D:/docs/a.pdf")
        );
    }

    #[test]
    fn local_pdf_path_handles_unc_and_wsl_paths() {
        assert_eq!(
            local_pdf_path("file://fileserver/share/reports/a.pdf").as_deref(),
            Some("\\\\fileserver\\share\\reports\\a.pdf")
        );
        assert_eq!(
            local_pdf_path("\\\\wsl$\\Ubuntu\\home\\me\\paper.pdf").as_deref(),
            Some("\\\\wsl$\\Ubuntu\\home\\me\\paper.pdf")
        );
        assert_eq!(
            local_pdf_path("\\\\wsl.localhost\\Ubuntu\\home\\me\\paper.pdf#page=2").as_deref(),
            Some("\\\\wsl.localhost\\Ubuntu\\home\\me\\paper.pdf")
        );
        assert_eq!(local_pdf_path("https://example.com/a.pdf"), None);
        assert_eq!(local_pdf_path("file:///tmp/notes.txt"), None);
    }

    fn file_version(path: &str) -> FileVersion {
        FileVersion { path: path.to_string(), size: 1, mtime_ns: 2 }
    }

    #[test]
    fn file_version_distinguishes_path_size_and_mtime() {
        let base = file_version("p");
        assert_ne!(base, FileVersion { size: 2, ..base.clone() });
        assert_ne!(base, FileVersion { mtime_ns: 3, ..base.clone() });
        assert_ne!(base, FileVersion { path: "q".into(), ..base.clone() });
    }

    #[test]
    fn document_handle_cache_is_true_lru() {
        let mut cache: LruCache<FileVersion, Arc<str>> = LruCache::new(2);
        cache.insert(file_version("a"), Arc::from("a"));
        cache.insert(file_version("b"), Arc::from("b"));
        assert!(cache.get(&file_version("a")).is_some());
        cache.insert(file_version("c"), Arc::from("c"));
        assert!(
            cache.get(&file_version("b")).is_none(),
            "least recently used document must be evicted"
        );
        assert!(cache.get(&file_version("a")).is_some());
        assert!(cache.get(&file_version("c")).is_some());
        assert_eq!(cache.len(), 2);
    }

    #[test]
    fn document_cache_capacity_is_in_requested_four_to_eight_range() {
        assert!((4..=8).contains(&DOCUMENT_CACHE_CAPACITY));
        assert_eq!(DOCUMENT_CACHE_CAPACITY, 6);
    }

    /// Builds a tiny valid PDF with one text line per page. Tests never rely on
    /// real PDFs outside the repo: every fixture is generated into the temp dir.
    fn build_test_pdf(page_texts: &[&str]) -> Vec<u8> {
        let page_count = page_texts.len();
        let first_page_id = 3usize;
        let first_content_id = first_page_id + page_count;
        let font_id = first_content_id + page_count;
        let mut objects: Vec<String> = Vec::new();
        let kids = (0..page_count)
            .map(|index| format!("{} 0 R", first_page_id + index))
            .collect::<Vec<_>>()
            .join(" ");
        objects.push("<< /Type /Catalog /Pages 2 0 R >>".to_string());
        objects.push(format!("<< /Type /Pages /Kids [{kids}] /Count {page_count} >>"));
        for index in 0..page_count {
            objects.push(format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 {font_id} 0 R >> >> /Contents {} 0 R >>",
                first_content_id + index
            ));
        }
        for text in page_texts {
            let content = format!("BT /F1 12 Tf 72 720 Td ({text}) Tj ET");
            objects.push(format!(
                "<< /Length {} >>\nstream\n{}\nendstream",
                content.len(),
                content
            ));
        }
        objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string());

        let mut pdf = Vec::new();
        pdf.extend_from_slice(b"%PDF-1.4\n");
        let mut offsets = vec![0usize; objects.len() + 1];
        for (index, body) in objects.iter().enumerate() {
            offsets[index + 1] = pdf.len();
            pdf.extend_from_slice(format!("{} 0 obj\n{}\nendobj\n", index + 1, body).as_bytes());
        }
        let xref_offset = pdf.len();
        pdf.extend_from_slice(format!("xref\n0 {}\n", objects.len() + 1).as_bytes());
        pdf.extend_from_slice(b"0000000000 65535 f \n");
        for offset in &offsets[1..] {
            pdf.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        pdf.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n",
                objects.len() + 1
            )
            .as_bytes(),
        );
        pdf
    }

    fn temp_pdf_path(tag: &str) -> std::path::PathBuf {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let sequence = NEXT.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "newtype-doctext-{}-{tag}-{sequence}.pdf",
            std::process::id()
        ))
    }

    #[test]
    fn page_turn_and_overlapping_range_reuse_cache() {
        let path = temp_pdf_path("turns");
        std::fs::write(&path, build_test_pdf(&["alpha", "beta", "gamma"])).unwrap();
        let path_str = path.to_string_lossy().into_owned();
        let cache = PdfTextCache::new(2, 8);

        let page_one = pdf_text_result_cached_in(&cache, &path_str, &[1]).unwrap();
        assert_eq!(page_one.page_count, 3);
        assert_eq!(page_one.pages, vec![1]);
        assert_eq!(page_one.text.trim(), "alpha");
        assert_eq!(cache.document_loads.load(Ordering::Relaxed), 1);
        assert_eq!(cache.page_extractions.load(Ordering::Relaxed), 1);

        // Page turn: same document handle, only page 2's text is extracted.
        let page_two = pdf_text_result_cached_in(&cache, &path_str, &[2]).unwrap();
        assert_eq!(page_two.text.trim(), "beta");
        assert_eq!(
            cache.document_loads.load(Ordering::Relaxed),
            1,
            "page turn must reuse the parsed handle"
        );
        assert_eq!(cache.page_extractions.load(Ordering::Relaxed), 2);

        // Repeating page 1 is a single-page cache hit.
        let page_one_again = pdf_text_result_cached_in(&cache, &path_str, &[1]).unwrap();
        assert_eq!(page_one_again.text, page_one.text);
        assert_eq!(cache.page_extractions.load(Ordering::Relaxed), 2);
        assert_eq!(cache.document_loads.load(Ordering::Relaxed), 1);

        // Overlapping range [1, 2, 3] only extracts the missing page 3.
        let all = pdf_text_result_cached_in(&cache, &path_str, &[1, 2, 3]).unwrap();
        assert_eq!(all.text, "alpha\nbeta\ngamma\n");
        assert_eq!(cache.page_extractions.load(Ordering::Relaxed), 3);
        assert_eq!(cache.document_loads.load(Ordering::Relaxed), 1);
        assert_eq!(
            all.text,
            lopdf::Document::load(&path).unwrap().extract_text(&[1, 2, 3]).unwrap()
        );
        assert_eq!(cache.pages.lock().unwrap().len(), 3);

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn cached_result_invalidates_when_size_or_mtime_changes() {
        let path = temp_pdf_path("version");
        let path_str = path.to_string_lossy().into_owned();
        let cache = PdfTextCache::new(2, 8);

        std::fs::write(&path, build_test_pdf(&["alpha", "omega"])).unwrap();
        let before = pdf_text_result_cached_in(&cache, &path_str, &[1]).unwrap();
        assert_eq!(before.text.trim(), "alpha");
        let before_version = file_version_of(&path_str).unwrap();
        assert_eq!(cache.document_loads.load(Ordering::Relaxed), 1);
        assert_eq!(cache.page_extractions.load(Ordering::Relaxed), 1);

        // Same-size rewrite: both words are five bytes, so only content/mtime
        // changes. Force a later mtime to avoid filesystem timestamp granularity.
        std::fs::write(&path, build_test_pdf(&["omega", "alpha"])).unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(30))
            .unwrap();
        let after_version = file_version_of(&path_str).unwrap();
        assert_eq!(
            after_version.size, before_version.size,
            "the same-size rewrite must only change mtime"
        );
        assert_ne!(after_version.mtime_ns, before_version.mtime_ns);
        let after = pdf_text_result_cached_in(&cache, &path_str, &[1]).unwrap();
        assert_eq!(after.text.trim(), "omega");
        assert_eq!(
            cache.document_loads.load(Ordering::Relaxed),
            2,
            "mtime change must reload the document"
        );
        assert_eq!(cache.page_extractions.load(Ordering::Relaxed), 2);

        // Size change: a different document (1 page) is loaded and cached under
        // its own version instead of serving the stale page text.
        std::fs::write(&path, build_test_pdf(&["beta"])).unwrap();
        let resized = pdf_text_result_cached_in(&cache, &path_str, &[1]).unwrap();
        assert_eq!(resized.page_count, 1);
        assert_eq!(resized.text.trim(), "beta");
        assert_eq!(cache.document_loads.load(Ordering::Relaxed), 3);
        assert_eq!(cache.page_extractions.load(Ordering::Relaxed), 3);

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn page_text_cache_is_true_lru_and_only_extracts_misses() {
        let path = temp_pdf_path("page-lru");
        std::fs::write(&path, build_test_pdf(&["alpha", "beta", "gamma"])).unwrap();
        let path_str = path.to_string_lossy().into_owned();
        let cache = PdfTextCache::new(2, 2);

        for page in [1u32, 2] {
            pdf_text_result_cached_in(&cache, &path_str, &[page]).unwrap();
        }
        // Touch page 1 so page 2 becomes the LRU entry, then insert page 3.
        pdf_text_result_cached_in(&cache, &path_str, &[1]).unwrap();
        pdf_text_result_cached_in(&cache, &path_str, &[3]).unwrap();
        assert_eq!(cache.page_extractions.load(Ordering::Relaxed), 3);
        assert_eq!(cache.pages.lock().unwrap().len(), 2);
        assert_eq!(cache.document_loads.load(Ordering::Relaxed), 1);
        // Page 2 was evicted: asking for it again must extract it again.
        pdf_text_result_cached_in(&cache, &path_str, &[2]).unwrap();
        assert_eq!(cache.page_extractions.load(Ordering::Relaxed), 4);

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn cached_selection_filters_and_normalizes_pages() {
        let path = temp_pdf_path("selection");
        std::fs::write(&path, build_test_pdf(&["alpha", "beta"])).unwrap();
        let path_str = path.to_string_lossy().into_owned();
        let cache = PdfTextCache::new(2, 8);

        let selected = pdf_text_result_cached_in(&cache, &path_str, &[2, 0, 9]).unwrap();
        assert_eq!(selected.pages, vec![2]);
        assert_eq!(selected.text.trim(), "beta");
        assert!(pdf_text_result_cached_in(&cache, &path_str, &[0, 9]).is_err());
        // [3, 1, 3] and [1, 3] stay the same extraction request, as before #139.
        let normalized = pdf_text_result_cached_in(&cache, &path_str, &[2, 1, 2]).unwrap();
        assert_eq!(normalized.pages, vec![1, 2]);
        assert_eq!(normalized.text, "alpha\nbeta\n");
        // Empty selection means the whole document (same rule as uncached).
        let whole = pdf_text_result_cached_in(&cache, &path_str, &[]).unwrap();
        assert_eq!(whole.pages, vec![1, 2]);
        assert_eq!(whole.text, "alpha\nbeta\n");
        assert!(!whole.text_layer_empty);

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn pdf_engine_choice_is_case_insensitive_and_defaults_to_auto() {
        assert_eq!(pdf_engine_choice(None), PdfEngineChoice::Auto);
        assert_eq!(pdf_engine_choice(Some("")), PdfEngineChoice::Auto);
        assert_eq!(pdf_engine_choice(Some("   ")), PdfEngineChoice::Auto);
        assert_eq!(pdf_engine_choice(Some("lopdf")), PdfEngineChoice::Lopdf);
        assert_eq!(pdf_engine_choice(Some("  LOPDF ")), PdfEngineChoice::Lopdf);
        assert_eq!(pdf_engine_choice(Some("pdfium")), PdfEngineChoice::Pdfium);
        assert_eq!(pdf_engine_choice(Some("Pdfium")), PdfEngineChoice::Pdfium);
        assert_eq!(
            pdf_engine_choice(Some("mupdf")),
            PdfEngineChoice::Auto,
            "unknown names must not break extraction"
        );
    }

    #[test]
    fn choose_pdf_backend_truth_table_covers_auto_success_fallback_and_explicit_choices() {
        let (active, auto_fallback) = choose_pdf_backend(PdfEngineChoice::Auto, false);
        assert_eq!(active, PdfActiveBackend::Lopdf);
        assert_eq!(auto_fallback.requested, "auto");
        assert_eq!(auto_fallback.active, "lopdf");
        assert!(!auto_fallback.loaded);
        assert!(auto_fallback.is_degraded());
        assert!(auto_fallback.reason.as_deref().unwrap().contains(PDF_BACKEND_UNAVAILABLE_CODE));

        let (active, auto_ok) = choose_pdf_backend(PdfEngineChoice::Auto, true);
        assert_eq!(active, PdfActiveBackend::Pdfium);
        assert_eq!(auto_ok.requested, "auto");
        assert_eq!(auto_ok.active, "pdfium");
        assert!(auto_ok.loaded);
        assert!(!auto_ok.is_degraded());
        assert!(auto_ok.reason.is_none());

        // An explicit lopdf kill switch ignores `probe_ok`: it must not probe PDFium.
        for probe_ok in [true, false] {
            let (active, status) = choose_pdf_backend(PdfEngineChoice::Lopdf, probe_ok);
            assert_eq!(active, PdfActiveBackend::Lopdf);
            assert_eq!(status.requested, "lopdf");
            assert_eq!(status.active, "lopdf");
            assert!(!status.loaded);
            assert!(!status.is_degraded());
            assert!(status.reason.is_none());
        }

        let (active, explicit_missing) = choose_pdf_backend(PdfEngineChoice::Pdfium, false);
        assert_eq!(active, PdfActiveBackend::Lopdf);
        assert_eq!(explicit_missing.requested, "pdfium");
        assert_eq!(explicit_missing.active, "lopdf");
        assert!(explicit_missing.is_degraded());
        assert!(explicit_missing.reason.as_deref().unwrap().contains(PDF_BACKEND_UNAVAILABLE_CODE));
    }

    #[test]
    fn pdf_backend_status_roundtrips_camel_case_and_omits_reason_when_healthy() {
        let (_, degraded) = choose_pdf_backend(PdfEngineChoice::Auto, false);
        let value = serde_json::to_value(&degraded).unwrap();
        assert_eq!(value["requested"], "auto");
        assert_eq!(value["active"], "lopdf");
        assert_eq!(value["loaded"], false);
        assert!(value["reason"].as_str().unwrap().contains(PDF_BACKEND_UNAVAILABLE_CODE));
        let roundtrip: PdfBackendStatus = serde_json::from_value(value).unwrap();
        assert_eq!(roundtrip, degraded);

        let (_, healthy) = choose_pdf_backend(PdfEngineChoice::Auto, true);
        let value = serde_json::to_value(&healthy).unwrap();
        assert_eq!(value["requested"], "auto");
        assert_eq!(value["active"], "pdfium");
        assert_eq!(value["loaded"], true);
        assert!(value.get("reason").is_none(), "healthy status serializes no reason field");
    }

    struct StubDocument {
        pages: Vec<&'static str>,
        extractions: Arc<AtomicU64>,
    }

    impl PdfDocumentHandle for StubDocument {
        fn page_count(&self) -> u32 {
            self.pages.len() as u32
        }

        fn extract_page_text(&self, page: u32) -> Result<String, String> {
            self.extractions.fetch_add(1, Ordering::Relaxed);
            self.pages
                .get(page.saturating_sub(1) as usize)
                .map(|text| (*text).to_string())
                .ok_or_else(|| format!("stub page {page} missing"))
        }
    }

    struct StubBackend {
        name: &'static str,
        pages: Vec<&'static str>,
        opens: AtomicU64,
        extractions: Arc<AtomicU64>,
    }

    impl StubBackend {
        fn new(name: &'static str, pages: &[&'static str]) -> Self {
            Self {
                name,
                pages: pages.to_vec(),
                opens: AtomicU64::new(0),
                extractions: Arc::new(AtomicU64::new(0)),
            }
        }
    }

    impl PdfBackend for StubBackend {
        fn name(&self) -> &'static str {
            self.name
        }

        fn open(&self, _path: &str) -> Result<Arc<dyn PdfDocumentHandle>, String> {
            self.opens.fetch_add(1, Ordering::Relaxed);
            Ok(Arc::new(StubDocument {
                pages: self.pages.clone(),
                extractions: self.extractions.clone(),
            }))
        }
    }

    struct GeometryStubDocument {
        pages: Vec<&'static str>,
        fragments: Vec<Vec<DocumentTextFragment>>,
        fragment_error: bool,
        fragment_extractions: Arc<AtomicU64>,
    }

    impl PdfDocumentHandle for GeometryStubDocument {
        fn page_count(&self) -> u32 {
            self.pages.len() as u32
        }

        fn extract_page_text(&self, page: u32) -> Result<String, String> {
            self.pages
                .get(page.saturating_sub(1) as usize)
                .map(|text| (*text).to_string())
                .ok_or_else(|| format!("geometry stub page {page} missing"))
        }

        fn extract_page_fragments(&self, page: u32) -> Result<Vec<DocumentTextFragment>, String> {
            self.fragment_extractions.fetch_add(1, Ordering::Relaxed);
            if self.fragment_error {
                return Err("geometry stub unavailable".to_string());
            }
            Ok(self
                .fragments
                .get(page.saturating_sub(1) as usize)
                .cloned()
                .unwrap_or_default())
        }
    }

    struct GeometryStubBackend {
        name: &'static str,
        pages: Vec<&'static str>,
        fragments: Vec<Vec<DocumentTextFragment>>,
        fragment_error: bool,
        opens: AtomicU64,
        fragment_extractions: Arc<AtomicU64>,
    }

    impl GeometryStubBackend {
        fn new(
            name: &'static str,
            pages: &[&'static str],
            fragments: Vec<Vec<DocumentTextFragment>>,
        ) -> Self {
            Self {
                name,
                pages: pages.to_vec(),
                fragments,
                fragment_error: false,
                opens: AtomicU64::new(0),
                fragment_extractions: Arc::new(AtomicU64::new(0)),
            }
        }

        fn with_fragment_error(mut self) -> Self {
            self.fragment_error = true;
            self
        }
    }

    impl PdfBackend for GeometryStubBackend {
        fn name(&self) -> &'static str {
            self.name
        }

        fn open(&self, _path: &str) -> Result<Arc<dyn PdfDocumentHandle>, String> {
            self.opens.fetch_add(1, Ordering::Relaxed);
            Ok(Arc::new(GeometryStubDocument {
                pages: self.pages.clone(),
                fragments: self.fragments.clone(),
                fragment_error: self.fragment_error,
                fragment_extractions: self.fragment_extractions.clone(),
            }))
        }
    }

    fn table_geometry_fragments(y_offset: i32) -> Vec<DocumentTextFragment> {
        let at = |text: &str, x: i32, y: i32, width: i32, height: i32| {
            DocumentTextFragment::new(
                text,
                Rect {
                    x,
                    y: y + y_offset,
                    width,
                    height,
                },
            )
        };
        vec![
            at("Name", 20, 10, 40, 14),
            at("Role", 180, 10, 40, 14),
            at("Score", 340, 10, 50, 14),
            at("Ada", 20, 40, 24, 14),
            at("Engineer", 180, 40, 56, 14),
            at("95", 340, 40, 14, 14),
            at("Grace", 20, 70, 36, 14),
            at("Admiral", 180, 70, 48, 14),
            at("89", 340, 70, 14, 14),
        ]
    }

    struct FailingBackend {
        name: &'static str,
        opens: AtomicU64,
    }

    impl FailingBackend {
        fn new(name: &'static str) -> Self {
            Self { name, opens: AtomicU64::new(0) }
        }
    }

    impl PdfBackend for FailingBackend {
        fn name(&self) -> &'static str {
            self.name
        }

        fn open(&self, _path: &str) -> Result<Arc<dyn PdfDocumentHandle>, String> {
            self.opens.fetch_add(1, Ordering::Relaxed);
            Err(format!("{} is unavailable (stub)", self.name))
        }
    }

    #[test]
    fn cache_drives_the_pdf_backend_trait_and_keys_pages_by_backend() {
        let path = temp_pdf_path("backend-boundary");
        std::fs::write(&path, b"stub backend ignores the file bytes").unwrap();
        let path_str = path.to_string_lossy().into_owned();
        let cache = PdfTextCache::new(2, 8);
        let first_backend = StubBackend::new("stub-a", &["one", "two"]);

        let first = pdf_text_result_with_backend_in(&cache, &first_backend, &path_str, &[1]).unwrap();
        assert_eq!(first.page_count, 2);
        assert_eq!(first.pages, vec![1]);
        assert_eq!(first.text, "one");
        assert_eq!(first_backend.opens.load(Ordering::Relaxed), 1);
        assert_eq!(first_backend.extractions.load(Ordering::Relaxed), 1);

        // Page turn: same trait-provided handle, only the new page is extracted.
        let second = pdf_text_result_with_backend_in(&cache, &first_backend, &path_str, &[2]).unwrap();
        assert_eq!(second.text, "two");
        assert_eq!(first_backend.opens.load(Ordering::Relaxed), 1);
        assert_eq!(first_backend.extractions.load(Ordering::Relaxed), 2);

        let repeated = pdf_text_result_with_backend_in(&cache, &first_backend, &path_str, &[1]).unwrap();
        assert_eq!(repeated.text, "one");
        assert_eq!(first_backend.extractions.load(Ordering::Relaxed), 2);

        // Another backend over the same file version must not reuse stub-a's
        // cached handle or page text: the backend name is part of both keys.
        let other_backend = StubBackend::new("stub-b", &["three"]);
        let other = pdf_text_result_with_backend_in(&cache, &other_backend, &path_str, &[1]).unwrap();
        assert_eq!(other.text, "three");
        assert_eq!(other_backend.opens.load(Ordering::Relaxed), 1);
        assert_eq!(other_backend.extractions.load(Ordering::Relaxed), 1);
        assert_eq!(first_backend.extractions.load(Ordering::Relaxed), 2);
        assert_eq!(first_backend.opens.load(Ordering::Relaxed), 1);

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn geometry_tables_flow_through_document_text_result_and_cache() {
        let path = temp_pdf_path("geometry-tables");
        std::fs::write(&path, b"geometry stub ignores bytes").unwrap();
        let path_str = path.to_string_lossy().into_owned();
        let cache = PdfTextCache::new(2, 8);
        let backend = GeometryStubBackend::new(
            "geometry-stub",
            &["page one", "page two"],
            vec![table_geometry_fragments(0), Vec::new()],
        );

        let first = pdf_text_result_with_backend_in(&cache, &backend, &path_str, &[1]).unwrap();
        assert_eq!(first.text, "page one");
        let tables = first.tables.as_ref().expect("page 1 table is exposed");
        assert_eq!(tables.len(), 1);
        let table = &tables[0];
        assert_eq!(table.columns, vec!["Name", "Role", "Score"]);
        assert_eq!(
            table.rows,
            vec![
                vec!["Ada", "Engineer", "95"],
                vec!["Grace", "Admiral", "89"],
            ]
        );
        assert_eq!(table.cell_rects.len(), 2);
        assert!(table.cell_rects.iter().all(|row| row.len() == 3));
        assert_eq!(table.cell_rects[0][0].x, 20);
        assert_eq!(table.cell_rects[0][0].y, 40);
        assert_eq!(table.cell_rects[0][0].height, 14);
        assert!(table.cell_rects[0][0].width > 0);
        assert_eq!(table.cell_rects[1][2].x, table.cell_rects[0][2].x);
        assert!(table.bounds.width > 0 && table.bounds.height > 0);

        // The wire shape uses camelCase and exposes the optional tables matrix.
        let wire = serde_json::to_value(&first).unwrap();
        assert_eq!(wire["tables"][0]["columns"][0], "Name");
        assert_eq!(wire["tables"][0]["rows"][0][1], "Engineer");
        assert_eq!(wire["tables"][0]["cellRects"][0][0]["x"], 20);
        assert_eq!(wire["text"], "page one");
        assert_eq!(wire["textLayerEmpty"], false);

        // A cached repeat reuses both text and geometry (no extra fragment extraction).
        let repeated = pdf_text_result_with_backend_in(&cache, &backend, &path_str, &[1]).unwrap();
        assert_eq!(repeated.tables, first.tables);
        assert_eq!(backend.fragment_extractions.load(Ordering::Relaxed), 1);

        // A page with no table omits tables; mixed page selection keeps only tables.
        let second = pdf_text_result_with_backend_in(&cache, &backend, &path_str, &[2]).unwrap();
        assert_eq!(second.text, "page two");
        assert!(second.tables.is_none());
        let second_wire = serde_json::to_value(&second).unwrap();
        assert!(second_wire.get("tables").is_none());
        let both = pdf_text_result_with_backend_in(&cache, &backend, &path_str, &[1, 2]).unwrap();
        assert_eq!(both.text, "page onepage two");
        assert_eq!(both.tables.as_ref().map(Vec::len), Some(1));
        assert_eq!(backend.fragment_extractions.load(Ordering::Relaxed), 2);

        // Uncached backend path uses the same optional geometry wiring.
        let uncached = pdf_text_result_with_backend(&backend, "ignored.pdf", &[1]).unwrap();
        assert_eq!(uncached.tables.as_ref().map(Vec::len), Some(1));
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn geometry_tables_are_omitted_for_prose_malformed_and_unavailable_fragments() {
        let path = temp_pdf_path("geometry-omission");
        std::fs::write(&path, b"geometry stub ignores bytes").unwrap();
        let path_str = path.to_string_lossy().into_owned();
        let cache = PdfTextCache::new(2, 8);

        // Sparse prose fragments do not form a table and must omit the field.
        let prose = vec![
            DocumentTextFragment::new("The", Rect { x: 20, y: 10, width: 20, height: 12 }),
            DocumentTextFragment::new("quick", Rect { x: 43, y: 10, width: 30, height: 12 }),
            DocumentTextFragment::new("brown", Rect { x: 76, y: 10, width: 30, height: 12 }),
            DocumentTextFragment::new("fox", Rect { x: 109, y: 10, width: 18, height: 12 }),
            DocumentTextFragment::new("jumps", Rect { x: 20, y: 26, width: 30, height: 12 }),
            DocumentTextFragment::new("over", Rect { x: 53, y: 26, width: 24, height: 12 }),
            DocumentTextFragment::new("the", Rect { x: 80, y: 26, width: 18, height: 12 }),
            DocumentTextFragment::new("lazy", Rect { x: 101, y: 26, width: 24, height: 12 }),
            DocumentTextFragment::new("dog", Rect { x: 20, y: 42, width: 20, height: 12 }),
            DocumentTextFragment::new("without", Rect { x: 43, y: 42, width: 38, height: 12 }),
            DocumentTextFragment::new("columns", Rect { x: 84, y: 42, width: 42, height: 12 }),
        ];
        let prose_backend = GeometryStubBackend::new(
            "geometry-prose",
            &["prose only"],
            vec![prose],
        );
        let prose_result =
            pdf_text_result_with_backend_in(&cache, &prose_backend, &path_str, &[1]).unwrap();
        assert_eq!(prose_result.text, "prose only");
        assert!(prose_result.tables.is_none());
        let prose_wire = serde_json::to_value(&prose_result).unwrap();
        assert!(prose_wire.get("tables").is_none());
        assert_eq!(
            prose_wire.as_object().unwrap().keys().cloned().collect::<Vec<_>>(),
            vec!["pageCount", "pages", "path", "text", "textLayerEmpty"]
        );
        let legacy: DocumentTextResult = serde_json::from_value(serde_json::json!({
            "path": "legacy.pdf", "pageCount": 1, "pages": [1],
            "text": "old payload", "textLayerEmpty": false
        }))
        .unwrap();
        assert!(legacy.tables.is_none());

        // Empty, zero/negative-extent and blank fragments all fail open with no tables.
        let malformed = vec![
            DocumentTextFragment::new("", Rect { x: 0, y: 0, width: 0, height: 0 }),
            DocumentTextFragment::new("negative", Rect { x: 10, y: 10, width: -4, height: 14 }),
            DocumentTextFragment::new("zero", Rect { x: 10, y: 10, width: 10, height: 0 }),
            DocumentTextFragment::new("   ", Rect { x: 10, y: 10, width: 10, height: 14 }),
        ];
        let malformed_backend = GeometryStubBackend::new(
            "geometry-malformed",
            &["malformed fragments"],
            vec![malformed],
        );
        let malformed_result = pdf_text_result_with_backend_in(
            &cache,
            &malformed_backend,
            &path_str,
            &[1],
        )
        .unwrap();
        assert_eq!(malformed_result.text, "malformed fragments");
        assert!(malformed_result.tables.is_none());
        assert!(serde_json::to_value(&malformed_result).unwrap().get("tables").is_none());

        // A backend geometry failure must never break the previously successful text path.
        let error_backend = GeometryStubBackend::new(
            "geometry-error",
            &["text survives"],
            vec![Vec::new()],
        )
        .with_fragment_error();
        let error_result =
            pdf_text_result_with_backend_in(&cache, &error_backend, &path_str, &[1]).unwrap();
        assert_eq!(error_result.text, "text survives");
        assert!(error_result.tables.is_none());
        assert_eq!(error_backend.fragment_extractions.load(Ordering::Relaxed), 1);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn uncached_extraction_uses_the_backend_trait() {
        let stub = StubBackend::new("stub", &["only"]);
        let result = pdf_text_result_with_backend(&stub, "ignored-because-stub.pdf", &[]).unwrap();
        assert_eq!(result.page_count, 1);
        assert_eq!(result.pages, vec![1]);
        assert_eq!(result.text, "only");
        assert!(!result.text_layer_empty);
        assert_eq!(stub.opens.load(Ordering::Relaxed), 1);
        assert_eq!(stub.extractions.load(Ordering::Relaxed), 1);
        assert!(pdf_text_result_with_backend(&stub, "ignored-because-stub.pdf", &[9]).is_err());
    }

    #[test]
    fn fallback_backend_uses_the_fallback_when_primary_open_fails() {
        let path = temp_pdf_path("fallback");
        std::fs::write(&path, build_test_pdf(&["alpha", "beta"])).unwrap();
        let path_str = path.to_string_lossy().into_owned();
        let primary = Arc::new(FailingBackend::new("pdfium"));
        let backend = FallbackBackend::new(primary.clone(), Arc::new(LopdfBackend));

        let result = pdf_text_result_with_backend(&backend, &path_str, &[2]).unwrap();
        assert_eq!(result.page_count, 2);
        assert_eq!(result.text.trim(), "beta");
        assert_eq!(primary.opens.load(Ordering::Relaxed), 1, "the primary is tried first");
        assert_eq!(backend.name(), "auto");

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn fallback_backend_prefers_the_primary_when_open_succeeds() {
        let primary = Arc::new(StubBackend::new("primary", &["from-primary"]));
        let fallback = Arc::new(FailingBackend::new("fallback"));
        let backend = FallbackBackend::new(primary.clone(), fallback.clone());

        let result = pdf_text_result_with_backend(&backend, "ignored.pdf", &[1]).unwrap();
        assert_eq!(result.text, "from-primary");
        assert_eq!(primary.opens.load(Ordering::Relaxed), 1);
        assert_eq!(fallback.opens.load(Ordering::Relaxed), 0, "fallback must not be touched");
    }

    #[test]
    fn fallback_backend_reports_both_errors_when_both_fail() {
        let primary = Arc::new(FailingBackend::new("pdfium"));
        let fallback = Arc::new(FailingBackend::new("lopdf"));
        let backend = FallbackBackend::new(primary, fallback);

        let error = pdf_text_result_with_backend(&backend, "missing.pdf", &[1]).unwrap_err();
        assert!(error.contains("pdfium failed"), "{error}");
        assert!(error.contains("lopdf fallback failed"), "{error}");
    }

    #[test]
    fn default_backend_matches_the_pdfium_feature_gate() {
        let name = default_pdf_backend().name();
        if cfg!(feature = "pdfium") {
            assert!(
                matches!(name, "lopdf" | "auto"),
                "feature build must be lopdf or the pdfium+lopdf fallback, got {name}"
            );
        } else {
            assert_eq!(name, "lopdf");
        }
    }

    #[test]
    fn uncached_public_result_keeps_the_legacy_selection_contract() {
        let path = temp_pdf_path("uncached-public");
        std::fs::write(&path, build_test_pdf(&["alpha", "beta"])).unwrap();
        let path_str = path.to_string_lossy().into_owned();

        let result = pdf_text_result(&path_str, &[2, 1]).unwrap();
        assert_eq!(result.page_count, 2);
        assert_eq!(result.pages, vec![2, 1], "uncached keeps caller page order");
        assert_eq!(result.text, "beta\nalpha\n");
        assert_eq!(extract_pdf_text(&path_str, &[1]).unwrap().trim(), "alpha");
        assert!(pdf_text_result(&path_str, &[0]).is_err());

        let _ = std::fs::remove_file(&path);
    }
}
