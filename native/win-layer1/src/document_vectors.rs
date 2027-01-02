//! Native pdfium-render producer for the PDF source vector stream (Refs #374, Refs #323).
//!
//! PR #392 defines the pure-TypeScript `PdfVectorPageSource` contract in
//! `runtime/src/pdf-vector-adapter.ts`: raw PDF user-space points (bottom-left),
//! media/crop boxes, display rotation, and an ordered page-object list.  This
//! module produces that exact source shape from pdfium-render's `PdfPage`
//! object model for the internal `layer1.documentVectors` RPC.  CropBox and
//! rotation normalization, top-left coordinates, content hashing and render
//! planning stay in the PR #392 runtime adapter.
//!
//! The producer is read-only and fail-closed: it never renders pixels, never
//! invents geometry for a fallback object, and never claims glyph outlines were
//! extracted (text objects are text/metadata commands).  Images, shading,
//! XObject forms and unsupported objects are kept as explicit source records
//! for the runtime's raster/OCR fallback.  Clip paths, group transparency and
//! blend modes are not represented by `PdfVectorPageSource`; that remains a
//! documented gap for a future canvas sink.
//!
//! PDFium is dynamically loaded at call time by the optional `pdfium` cargo
//! feature (the default).  Compilation and the unit tests never require a
//! `pdfium.dll`: the feature-gated backend owns every library call, while the
//! contract builder is exercised through neutral `RawVectorPage` fixtures.

use serde::{Deserialize, Serialize};

/// Default page-object budget, matching PR #392's `PDF_VECTOR_DEFAULT_EXTRACTION_LIMITS`.
pub const PDF_VECTOR_DEFAULT_MAX_OBJECTS: usize = 16_384;
/// Default page-total path-segment budget, matching PR #392.
pub const PDF_VECTOR_DEFAULT_MAX_SEGMENTS: usize = 262_144;
/// Default cumulative page text/reason character budget, matching PR #392.
pub const PDF_VECTOR_DEFAULT_MAX_TEXT_CHARS: usize = 1_048_576;

/// Native extraction budgets.  The RPC accepts only values at or below these
/// defaults; callers may lower them for stricter low-latency pages.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PdfVectorExtractionLimits {
    pub max_objects: usize,
    pub max_segments: usize,
    pub max_text_chars: usize,
}

impl Default for PdfVectorExtractionLimits {
    fn default() -> Self {
        Self {
            max_objects: PDF_VECTOR_DEFAULT_MAX_OBJECTS,
            max_segments: PDF_VECTOR_DEFAULT_MAX_SEGMENTS,
            max_text_chars: PDF_VECTOR_DEFAULT_MAX_TEXT_CHARS,
        }
    }
}

/// PDF user-space rectangle in points (left/bottom/right/top).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfVectorRect {
    pub left: f64,
    pub bottom: f64,
    pub right: f64,
    pub top: f64,
}

/// RGBA color in [0,1], matching the PR #392 `DocumentVectorColor` wire shape.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PdfVectorColor {
    pub r: f64,
    pub g: f64,
    pub b: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alpha: Option<f64>,
}

impl PdfVectorColor {
    /// Convert PDFium's 8-bit RGBA channels without inventing a color.
    pub fn from_rgba8(red: u8, green: u8, blue: u8, alpha: u8) -> Self {
        Self {
            r: red as f64 / 255.0,
            g: green as f64 / 255.0,
            b: blue as f64 / 255.0,
            // The runtime contract treats an absent alpha as fully opaque.
            alpha: (alpha != u8::MAX).then_some(alpha as f64 / 255.0),
        }
    }
}

/// Fill rule names exactly as accepted by the runtime's `PdfVectorPageSource`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PdfVectorFillRule {
    #[default]
    Nonzero,
    Evenodd,
}

/// One pdfium-style path segment in PDF user space.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum PdfVectorPathSegment {
    Move { x: f64, y: f64 },
    Line { x: f64, y: f64 },
    Cubic {
        x1: f64,
        y1: f64,
        x2: f64,
        y2: f64,
        x: f64,
        y: f64,
    },
    Close,
}

/// Path object source data.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfVectorPathObject {
    pub object_index: u32,
    pub bounds: PdfVectorRect,
    pub segments: Vec<PdfVectorPathSegment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fill_color: Option<PdfVectorColor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fill_rule: Option<PdfVectorFillRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stroke_color: Option<PdfVectorColor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stroke_width_pt: Option<f64>,
}

/// Text object source data.  This is a text/metadata command, not glyph outlines.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfVectorTextObject {
    pub object_index: u32,
    pub bounds: PdfVectorRect,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fill_color: Option<PdfVectorColor>,
}

/// Image object source data; the runtime keeps it in `unresolved[]` for raster/OCR fallback.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfVectorImageObject {
    pub object_index: u32,
    pub bounds: PdfVectorRect,
}

/// Unsupported object source data, kept visible instead of silently dropped.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfVectorUnsupportedObject {
    pub object_index: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<PdfVectorRect>,
    pub source_kind: String,
    pub reason: String,
}

/// Tagged union matching the PR #392 `PdfVectorObjectSource` JSON shape.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum PdfVectorObjectSource {
    Path(PdfVectorPathObject),
    Text(PdfVectorTextObject),
    Image(PdfVectorImageObject),
    Unsupported(PdfVectorUnsupportedObject),
}

/// One page of `PdfVectorPageSource`; all coordinates are raw PDF user-space points.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfVectorPageSource {
    pub document_hash: String,
    pub page_index: u32,
    pub page_count: u32,
    pub media_box: PdfVectorRect,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crop_box: Option<PdfVectorRect>,
    pub rotation: u16,
    pub objects: Vec<PdfVectorObjectSource>,
}

/// Feature-independent PDFium path point kind used by the pure builder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RawPathPointKind {
    Move,
    Line,
    Bezier,
}

/// One raw PDFium path point after the object's path matrix has been applied.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct RawPathPoint {
    pub kind: RawPathPointKind,
    pub x: f64,
    pub y: f64,
    pub closes_subpath: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct RawPathObject {
    pub bounds: PdfVectorRect,
    pub points: Vec<RawPathPoint>,
    pub fill_color: Option<PdfVectorColor>,
    pub fill_rule: PdfVectorFillRule,
    pub stroke_color: Option<PdfVectorColor>,
    pub stroke_width_pt: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum RawVectorObject {
    Path(RawPathObject),
    Text {
        bounds: PdfVectorRect,
        text: String,
        fill_color: Option<PdfVectorColor>,
    },
    Image {
        bounds: PdfVectorRect,
    },
    Unsupported {
        bounds: Option<PdfVectorRect>,
        source_kind: String,
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct RawVectorPage {
    pub page_count: u32,
    pub media_box: PdfVectorRect,
    pub crop_box: Option<PdfVectorRect>,
    pub rotation: u16,
    pub objects: Vec<RawVectorObject>,
}

fn finite_number(value: f64, label: &str) -> Result<(), String> {
    if !value.is_finite() {
        return Err(format!("{label} must be a finite number, got {value}"));
    }
    Ok(())
}

fn validate_rect(rect: &PdfVectorRect, label: &str, positive: bool) -> Result<(), String> {
    finite_number(rect.left, &format!("{label}.left"))?;
    finite_number(rect.bottom, &format!("{label}.bottom"))?;
    finite_number(rect.right, &format!("{label}.right"))?;
    finite_number(rect.top, &format!("{label}.top"))?;
    if rect.right < rect.left || rect.top < rect.bottom {
        return Err(format!("{label} must satisfy left<=right and bottom<=top"));
    }
    if positive && (rect.right <= rect.left || rect.top <= rect.bottom) {
        return Err(format!("{label} must have positive width and height"));
    }
    if !(rect.right - rect.left).is_finite() || !(rect.top - rect.bottom).is_finite() {
        return Err(format!("{label} spans overflow the finite number range"));
    }
    Ok(())
}

fn validate_color(color: &PdfVectorColor, label: &str) -> Result<(), String> {
    for (name, amount) in [("r", color.r), ("g", color.g), ("b", color.b)] {
        finite_number(amount, &format!("{label}.{name}"))?;
        if !(0.0..=1.0).contains(&amount) {
            return Err(format!("{label}.{name} must be within [0,1], got {amount}"));
        }
    }
    if let Some(alpha) = color.alpha {
        finite_number(alpha, &format!("{label}.alpha"))?;
        if !(0.0..=1.0).contains(&alpha) {
            return Err(format!("{label}.alpha must be within [0,1], got {alpha}"));
        }
    }
    Ok(())
}

fn validate_non_negative(value: f64, label: &str) -> Result<(), String> {
    finite_number(value, label)?;
    if value < 0.0 {
        return Err(format!("{label} must be non-negative, got {value}"));
    }
    Ok(())
}

fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

/// Convert PDFium's consecutive `BezierTo` point runs (three points per curve)
/// into the PR #392 `cubic` segment shape.  A close flag is emitted after the
/// segment that ends its sub-path, matching PDFium's `FPDFPathSegment_GetClose`
/// representation.
pub(crate) fn build_pdf_path_segments(points: &[RawPathPoint]) -> Result<Vec<PdfVectorPathSegment>, String> {
    if points.is_empty() {
        return Err("path segments must be non-empty".to_string());
    }
    let mut out = Vec::with_capacity(points.len());
    let mut index = 0usize;
    while index < points.len() {
        let point = points[index];
        finite_number(point.x, "path segment x")?;
        finite_number(point.y, "path segment y")?;
        match point.kind {
            RawPathPointKind::Move => {
                out.push(PdfVectorPathSegment::Move { x: point.x, y: point.y });
                if point.closes_subpath {
                    out.push(PdfVectorPathSegment::Close);
                }
                index += 1;
            }
            RawPathPointKind::Line => {
                out.push(PdfVectorPathSegment::Line { x: point.x, y: point.y });
                if point.closes_subpath {
                    out.push(PdfVectorPathSegment::Close);
                }
                index += 1;
            }
            RawPathPointKind::Bezier => {
                if index + 2 >= points.len() {
                    return Err("PDFium Bezier path run is not a multiple of three points".to_string());
                }
                let first = points[index];
                let second = points[index + 1];
                let end = points[index + 2];
                if second.kind != RawPathPointKind::Bezier || end.kind != RawPathPointKind::Bezier {
                    return Err("PDFium Bezier path run is not a multiple of three points".to_string());
                }
                finite_number(first.x, "path segment x1")?;
                finite_number(first.y, "path segment y1")?;
                finite_number(second.x, "path segment x2")?;
                finite_number(second.y, "path segment y2")?;
                finite_number(end.x, "path segment x")?;
                finite_number(end.y, "path segment y")?;
                out.push(PdfVectorPathSegment::Cubic {
                    x1: first.x,
                    y1: first.y,
                    x2: second.x,
                    y2: second.y,
                    x: end.x,
                    y: end.y,
                });
                if first.closes_subpath || second.closes_subpath || end.closes_subpath {
                    out.push(PdfVectorPathSegment::Close);
                }
                index += 3;
            }
        }
    }
    if !matches!(out.first(), Some(PdfVectorPathSegment::Move { .. })) {
        return Err("path segments must begin with a move segment".to_string());
    }
    Ok(out)
}

fn push_text_chars(total: &mut usize, count: usize, limit: usize) -> Result<(), String> {
    *total = total
        .checked_add(count)
        .ok_or_else(|| "page text-character count overflow".to_string())?;
    if *total > limit {
        return Err(format!("page text and unresolved-reason characters exceed maxTextChars ({limit})"));
    }
    Ok(())
}

fn build_path_object(raw: RawPathObject, object_index: u32) -> Result<PdfVectorPathObject, String> {
    validate_rect(&raw.bounds, "path.bounds", false)?;
    let segments = build_pdf_path_segments(&raw.points)?;
    if let Some(fill_color) = raw.fill_color.as_ref() {
        validate_color(fill_color, "path.fillColor")?;
    };
    let fill_rule = raw.fill_color.as_ref().map(|_| raw.fill_rule);
    if let Some(stroke_color) = raw.stroke_color.as_ref() {
        validate_color(stroke_color, "path.strokeColor")?;
    }
    if let Some(width) = raw.stroke_width_pt {
        validate_non_negative(width, "path.strokeWidthPt")?;
    }
    Ok(PdfVectorPathObject {
        object_index,
        bounds: raw.bounds,
        segments,
        fill_color: raw.fill_color,
        fill_rule,
        stroke_color: raw.stroke_color,
        stroke_width_pt: raw.stroke_width_pt,
    })
}

/// Build a validated `PdfVectorPageSource` from a neutral raw page.  This is
/// the contract seam used by PDFium in production and by unit-test mocks without
/// any native library.
pub(crate) fn build_pdf_vector_page_source(
    document_hash: &str,
    page_index: u32,
    raw: RawVectorPage,
    limits: &PdfVectorExtractionLimits,
) -> Result<PdfVectorPageSource, String> {
    if document_hash.is_empty() {
        return Err("documentHash must be a non-empty raw content hash".to_string());
    }
    if document_hash.starts_with("pdf:") || document_hash.starts_with("hash:") {
        return Err("documentHash must be a raw content hash, not a host-key prefixed value".to_string());
    }
    if raw.page_count == 0 {
        return Err("pageCount must be positive".to_string());
    }
    if page_index >= raw.page_count {
        return Err(format!(
            "pageIndex must be less than pageCount ({}), got {page_index}",
            raw.page_count
        ));
    }
    validate_rect(&raw.media_box, "mediaBox", true)?;
    if let Some(crop_box) = raw.crop_box.as_ref() {
        validate_rect(crop_box, "cropBox", true)?;
    }
    if !matches!(raw.rotation, 0 | 90 | 180 | 270) {
        return Err(format!(
            "rotation must be one of 0, 90, 180, or 270, got {}",
            raw.rotation
        ));
    }
    if raw.objects.len() > limits.max_objects {
        return Err(format!(
            "page objects exceed maxObjects ({}), got {}",
            limits.max_objects,
            raw.objects.len()
        ));
    }

    let mut objects = Vec::with_capacity(raw.objects.len());
    let mut total_segments = 0usize;
    let mut total_text_chars = 0usize;

    for (index, object) in raw.objects.into_iter().enumerate() {
        let object_index = u32::try_from(index)
            .map_err(|_| "page object index exceeds u32".to_string())?;
        match object {
            RawVectorObject::Path(path) => {
                let path = build_path_object(path, object_index)?;
                total_segments = total_segments
                    .checked_add(path.segments.len())
                    .ok_or_else(|| "page path-segment count overflow".to_string())?;
                if total_segments > limits.max_segments {
                    return Err(format!(
                        "page path segments exceed maxSegments ({}), got {total_segments}",
                        limits.max_segments
                    ));
                }
                objects.push(PdfVectorObjectSource::Path(path));
            }
            RawVectorObject::Text { bounds, text, fill_color } => {
                validate_rect(&bounds, "text.bounds", false)?;
                if utf16_len(&text) > limits.max_text_chars {
                    return Err(format!(
                        "text exceeds maxTextChars ({})",
                        limits.max_text_chars
                    ));
                }
                push_text_chars(&mut total_text_chars, utf16_len(&text), limits.max_text_chars)?;
                if let Some(color) = fill_color.as_ref() {
                    validate_color(color, "text.fillColor")?;
                }
                objects.push(PdfVectorObjectSource::Text(PdfVectorTextObject {
                    object_index,
                    bounds,
                    text,
                    fill_color,
                }));
            }
            RawVectorObject::Image { bounds } => {
                validate_rect(&bounds, "image.bounds", false)?;
                objects.push(PdfVectorObjectSource::Image(PdfVectorImageObject {
                    object_index,
                    bounds,
                }));
            }
            RawVectorObject::Unsupported { bounds, source_kind, reason } => {
                if let Some(bounds) = bounds.as_ref() {
                    validate_rect(bounds, "unsupported.bounds", false)?;
                }
                let source_kind = if source_kind.is_empty() {
                    "unsupported".to_string()
                } else {
                    source_kind
                };
                let reason = if reason.is_empty() {
                    "unsupported PDF page object; use a raster/OCR fallback".to_string()
                } else {
                    reason
                };
                let kind_chars = utf16_len(&source_kind);
                let reason_chars = utf16_len(&reason);
                if kind_chars > limits.max_text_chars {
                    return Err(format!(
                        "unsupported sourceKind exceeds maxTextChars ({})",
                        limits.max_text_chars
                    ));
                }
                if reason_chars > limits.max_text_chars {
                    return Err(format!(
                        "unsupported reason exceeds maxTextChars ({})",
                        limits.max_text_chars
                    ));
                }
                push_text_chars(&mut total_text_chars, kind_chars, limits.max_text_chars)?;
                push_text_chars(&mut total_text_chars, reason_chars, limits.max_text_chars)?;
                objects.push(PdfVectorObjectSource::Unsupported(PdfVectorUnsupportedObject {
                    object_index,
                    bounds,
                    source_kind,
                    reason,
                }));
            }
        }
    }

    Ok(PdfVectorPageSource {
        document_hash: document_hash.to_string(),
        page_index,
        page_count: raw.page_count,
        media_box: raw.media_box,
        crop_box: raw.crop_box,
        rotation: raw.rotation,
        objects,
    })
}

/// Extract one 0-based page from a local PDF as a `PdfVectorPageSource`.
///
/// With the `pdfium` feature this reads the file once, hashes those exact bytes
/// with SHA-256 (`sha256:<hex>` raw content hash), loads the same bytes through
/// pdfium-render, and converts the page during the call.  Without the feature it
/// fails explicitly instead of pretending a lopdf text backend can emit vectors.
pub fn pdf_vector_page_source(
    path: &str,
    page_index: u32,
    limits: PdfVectorExtractionLimits,
) -> Result<PdfVectorPageSource, String> {
    #[cfg(feature = "pdfium")]
    {
        pdfium_backend::extract_page(path, page_index, limits)
    }
    #[cfg(not(feature = "pdfium"))]
    {
        let _ = (path, page_index, limits);
        Err("layer1.documentVectors requires the `pdfium` feature; this build was compiled without it".to_string())
    }
}

/// Async wrapper for the IPC handler: PDFium loading and page enumeration run
/// on Tokio's blocking pool instead of occupying the control loop.
pub async fn pdf_vector_page_source_async(
    path: String,
    page_index: u32,
    limits: PdfVectorExtractionLimits,
) -> Result<PdfVectorPageSource, String> {
    tokio::task::spawn_blocking(move || pdf_vector_page_source(&path, page_index, limits))
        .await
        .map_err(|err| format!("pdf vector extraction task failed: {err}"))?
}

#[cfg(feature = "pdfium")]
mod pdfium_backend {
    use super::*;
    use pdfium_render::prelude::*;
    use sha2::{Digest, Sha256};
    use std::fmt::Write as _;

    pub(super) fn extract_page(
        path: &str,
        page_index: u32,
        limits: PdfVectorExtractionLimits,
    ) -> Result<PdfVectorPageSource, String> {
        let bytes = std::fs::read(path).map_err(|err| format!("pdf read failed: {err}"))?;
        let document_hash = content_hash(&bytes);
        let pdfium = crate::document_text::shared_pdfium()?;
        let document = pdfium
            .load_pdf_from_byte_vec(bytes, None)
            .map_err(|err| format!("pdfium load failed: {err}"))?;
        let page_count = document.pages().len();
        if page_count <= 0 {
            return Err("pdf document has no pages".to_string());
        }
        let page_count = u32::try_from(page_count)
            .map_err(|_| "pdf page count exceeds u32".to_string())?;
        if page_index >= page_count {
            return Err(format!(
                "pageIndex {page_index} is out of range (document has {page_count} pages)"
            ));
        }
        let page = document
            .pages()
            .get(page_index as i32)
            .map_err(|err| format!("pdfium page load failed: {err}"))?;
        let raw = raw_page_for_pdfium_page(&page, page_count, &limits)?;
        build_pdf_vector_page_source(&document_hash, page_index, raw, &limits)
    }

    fn content_hash(bytes: &[u8]) -> String {
        let digest = Sha256::digest(bytes);
        let mut hash = String::with_capacity(7 + 64);
        hash.push_str("sha256:");
        for byte in digest {
            let _ = write!(&mut hash, "{byte:02x}");
        }
        hash
    }

    fn rect_from_pdf_rect(rect: &PdfRect) -> PdfVectorRect {
        PdfVectorRect {
            left: rect.left().value as f64,
            bottom: rect.bottom().value as f64,
            right: rect.right().value as f64,
            top: rect.top().value as f64,
        }
    }

    fn rect_from_quad(points: &PdfQuadPoints) -> PdfVectorRect {
        PdfVectorRect {
            left: points.left().value as f64,
            bottom: points.bottom().value as f64,
            right: points.right().value as f64,
            top: points.top().value as f64,
        }
    }

    fn color_from_pdf(color: &PdfColor) -> PdfVectorColor {
        PdfVectorColor::from_rgba8(color.red(), color.green(), color.blue(), color.alpha())
    }

    fn unsupported(bounds: Option<PdfVectorRect>, source_kind: &str, reason: String) -> RawVectorObject {
        RawVectorObject::Unsupported {
            bounds,
            source_kind: source_kind.to_string(),
            reason,
        }
    }

    fn raw_page_for_pdfium_page(
        page: &PdfPage<'_>,
        page_count: u32,
        limits: &PdfVectorExtractionLimits,
    ) -> Result<RawVectorPage, String> {
        let media = page
            .boundaries()
            .media()
            .map_err(|err| format!("pdfium media box read failed: {err}"))?;
        let crop_box = page.boundaries().crop().ok().map(|boundary| rect_from_pdf_rect(&boundary.bounds));
        let rotation = match page.rotation() {
            Ok(PdfPageRenderRotation::None) => 0,
            Ok(PdfPageRenderRotation::Degrees90) => 90,
            Ok(PdfPageRenderRotation::Degrees180) => 180,
            Ok(PdfPageRenderRotation::Degrees270) => 270,
            Err(err) => return Err(format!("pdfium page rotation read failed: {err}")),
        };
        let page_objects = page.objects();
        let object_count = page_objects.len();
        if object_count > limits.max_objects {
            return Err(format!(
                "page objects exceed maxObjects ({}), got {object_count}",
                limits.max_objects
            ));
        }
        let page_text = page.text().ok();
        let mut objects = Vec::with_capacity(object_count);
        for index in 0..object_count {
            let object = page_objects
                .get(index)
                .map_err(|err| format!("pdfium page object {index} read failed: {err}"))?;
            objects.push(raw_object_for_pdfium_object(&object, page_text.as_ref()));
        }
        Ok(RawVectorPage {
            page_count,
            media_box: rect_from_pdf_rect(&media.bounds),
            crop_box,
            rotation,
            objects,
        })
    }

    fn raw_object_for_pdfium_object(
        object: &PdfPageObject<'_>,
        page_text: Option<&PdfPageText<'_>>,
    ) -> RawVectorObject {
        let bounds = object.bounds().ok().map(|quad| rect_from_quad(&quad));
        match object.object_type() {
            PdfPageObjectType::Path => {
                // PDFium returns a non-null clip handle for every page object,
                // including an empty clip path.  Only a non-empty clip path means
                // this object has a clipping mask that PdfVectorPageSource cannot
                // represent; treating an empty handle as clipped marks every path
                // as unsupported.
                if object.get_clip_path().is_some_and(|clip| !clip.is_empty()) {
                    return unsupported(
                        bounds,
                        "path",
                        "clipping path is not represented by PdfVectorPageSource; use a raster fallback".to_string(),
                    );
                }
                let Some(bounds) = bounds else {
                    return unsupported(
                        None,
                        "path",
                        "pdfium could not provide path bounds".to_string(),
                    );
                };
                match raw_path_for_pdfium_object(object, bounds.clone()) {
                    Ok(path) => RawVectorObject::Path(path),
                    Err(err) => unsupported(
                        Some(bounds),
                        "path",
                        format!("pdfium path extraction failed: {err}"),
                    ),
                }
            }
            PdfPageObjectType::Text => {
                let Some(bounds) = bounds else {
                    return unsupported(
                        None,
                        "text",
                        "pdfium could not provide text bounds".to_string(),
                    );
                };
                let Some(text_object) = object.as_text_object() else {
                    return unsupported(
                        Some(bounds),
                        "text",
                        "pdfium object type did not expose a text object".to_string(),
                    );
                };
                let text = match page_text {
                    Some(text_page) => text_page.for_object(text_object),
                    None => text_object.text(),
                };
                let fill_color = object.fill_color().ok().map(|color| color_from_pdf(&color));
                RawVectorObject::Text { bounds, text, fill_color }
            }
            PdfPageObjectType::Image => match bounds {
                Some(bounds) => RawVectorObject::Image { bounds },
                None => unsupported(
                    None,
                    "image",
                    "pdfium could not provide image bounds; use a raster/OCR fallback".to_string(),
                ),
            },
            PdfPageObjectType::Shading => unsupported(
                bounds,
                "shading",
                "shading object is not source-vector geometry; use a raster/OCR fallback".to_string(),
            ),
            PdfPageObjectType::XObjectForm => unsupported(
                bounds,
                "xobject-form",
                "XObject form object is not flattened into page-object indices; use a raster/OCR fallback".to_string(),
            ),
            PdfPageObjectType::Unsupported => unsupported(
                bounds,
                "unsupported",
                "unsupported PDF page object; use a raster/OCR fallback".to_string(),
            ),
        }
    }

    fn raw_path_for_pdfium_object(
        object: &PdfPageObject<'_>,
        bounds: PdfVectorRect,
    ) -> Result<RawPathObject, String> {
        let path = object.as_path_object().ok_or_else(|| "not a path object".to_string())?;
        let matrix = object
            .matrix()
            .map_err(|err| format!("path matrix read failed: {err}"))?;
        let segments = path.segments().transform(matrix);
        let count = segments.len();
        let mut points = Vec::with_capacity(count as usize);
        for index in 0..count {
            let segment = segments
                .get(index)
                .map_err(|err| format!("path segment {index} read failed: {err}"))?;
            let kind = match segment.segment_type() {
                PdfPathSegmentType::MoveTo => RawPathPointKind::Move,
                PdfPathSegmentType::LineTo => RawPathPointKind::Line,
                PdfPathSegmentType::BezierTo => RawPathPointKind::Bezier,
                PdfPathSegmentType::Unknown => {
                    return Err(format!("path segment {index} has unknown type"));
                }
            };
            let (x, y) = segment.point();
            points.push(RawPathPoint {
                kind,
                x: x.value as f64,
                y: y.value as f64,
                closes_subpath: segment.is_close(),
            });
        }
        let (fill_color, fill_rule) = match path
            .fill_mode()
            .map_err(|err| format!("path fill mode read failed: {err}"))?
        {
            PdfPathFillMode::None => (None, PdfVectorFillRule::Nonzero),
            PdfPathFillMode::EvenOdd => (
                Some(color_from_pdf(
                    &object
                        .fill_color()
                        .map_err(|err| format!("path fill color read failed: {err}"))?,
                )),
                PdfVectorFillRule::Evenodd,
            ),
            PdfPathFillMode::Winding => (
                Some(color_from_pdf(
                    &object
                        .fill_color()
                        .map_err(|err| format!("path fill color read failed: {err}"))?,
                )),
                PdfVectorFillRule::Nonzero,
            ),
        };
        let (stroke_color, stroke_width_pt) = if path
            .is_stroked()
            .map_err(|err| format!("path stroke mode read failed: {err}"))?
        {
            let color = object
                .stroke_color()
                .map_err(|err| format!("path stroke color read failed: {err}"))?;
            let width = object
                .stroke_width()
                .map_err(|err| format!("path stroke width read failed: {err}"))?;
            (Some(color_from_pdf(&color)), Some(width.value as f64))
        } else {
            (None, None)
        };
        Ok(RawPathObject {
            bounds,
            points,
            fill_color,
            fill_rule,
            stroke_color,
            stroke_width_pt,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HASH: &str = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn rect(left: f64, bottom: f64, right: f64, top: f64) -> PdfVectorRect {
        PdfVectorRect { left, bottom, right, top }
    }

    fn color(r: f64, g: f64, b: f64) -> PdfVectorColor {
        PdfVectorColor { r, g, b, alpha: None }
    }

    fn point(kind: RawPathPointKind, x: f64, y: f64, closes_subpath: bool) -> RawPathPoint {
        RawPathPoint { kind, x, y, closes_subpath }
    }

    fn empty_page(objects: Vec<RawVectorObject>) -> RawVectorPage {
        RawVectorPage {
            page_count: 3,
            media_box: rect(0.0, 0.0, 200.0, 100.0),
            crop_box: Some(rect(10.0, 20.0, 190.0, 90.0)),
            rotation: 0,
            objects,
        }
    }

    fn default_path() -> RawPathObject {
        RawPathObject {
            bounds: rect(20.0, 30.0, 120.0, 80.0),
            points: vec![
                point(RawPathPointKind::Move, 20.0, 30.0, false),
                point(RawPathPointKind::Line, 120.0, 30.0, false),
            ],
            fill_color: None,
            fill_rule: PdfVectorFillRule::Nonzero,
            stroke_color: None,
            stroke_width_pt: None,
        }
    }

    #[test]
    fn builds_ts_source_shape_and_groups_pdfium_bezier_runs() {
        let path = RawPathObject {
            bounds: rect(20.0, 30.0, 120.0, 80.0),
            points: vec![
                point(RawPathPointKind::Move, 20.0, 30.0, false),
                point(RawPathPointKind::Line, 120.0, 30.0, false),
                point(RawPathPointKind::Bezier, 120.0, 50.0, false),
                point(RawPathPointKind::Bezier, 120.0, 70.0, false),
                point(RawPathPointKind::Bezier, 80.0, 80.0, true),
            ],
            fill_color: Some(PdfVectorColor { r: 0.1, g: 0.2, b: 0.3, alpha: Some(0.5) }),
            fill_rule: PdfVectorFillRule::Evenodd,
            stroke_color: Some(color(0.9, 0.0, 0.0)),
            stroke_width_pt: Some(2.5),
        };
        let source = build_pdf_vector_page_source(
            HASH,
            1,
            empty_page(vec![RawVectorObject::Path(path)]),
            &PdfVectorExtractionLimits::default(),
        )
        .expect("valid source");
        assert_eq!(source.document_hash, HASH);
        assert_eq!(source.page_index, 1);
        assert_eq!(source.page_count, 3);
        assert_eq!(source.rotation, 0);
        assert_eq!(source.media_box, rect(0.0, 0.0, 200.0, 100.0));
        assert_eq!(source.crop_box, Some(rect(10.0, 20.0, 190.0, 90.0)));
        let PdfVectorObjectSource::Path(path) = &source.objects[0] else {
            panic!("expected path object");
        };
        assert_eq!(path.object_index, 0);
        assert_eq!(path.segments, vec![
            PdfVectorPathSegment::Move { x: 20.0, y: 30.0 },
            PdfVectorPathSegment::Line { x: 120.0, y: 30.0 },
            PdfVectorPathSegment::Cubic { x1: 120.0, y1: 50.0, x2: 120.0, y2: 70.0, x: 80.0, y: 80.0 },
            PdfVectorPathSegment::Close,
        ]);
        assert_eq!(path.fill_rule, Some(PdfVectorFillRule::Evenodd));
        assert_eq!(path.stroke_width_pt, Some(2.5));
        assert_eq!(path.fill_color.as_ref().unwrap().alpha, Some(0.5));

        let json = serde_json::to_value(&source).expect("source serializes");
        assert_eq!(json["objects"][0]["kind"], "path");
        assert_eq!(json["objects"][0]["objectIndex"], 0);
        assert_eq!(json["objects"][0]["segments"][2]["type"], "cubic");
        assert_eq!(json["objects"][0]["segments"][3]["type"], "close");
        assert_eq!(json["objects"][0]["fillRule"], "evenodd");
        assert_eq!(json["objects"][0]["fillColor"]["alpha"].as_f64(), Some(0.5));
        assert!(json["objects"][0]["strokeColor"].is_object());
        assert!(json["objects"][0].get("bounds").is_some());
        let roundtrip: PdfVectorPageSource =
            serde_json::from_value(json).expect("source JSON round-trips");
        assert_eq!(roundtrip, source);
    }

    #[test]
    fn emits_text_image_and_unsupported_records_and_omits_absent_styles() {
        let path = RawPathObject {
            points: vec![
                point(RawPathPointKind::Move, 20.0, 30.0, false),
                point(RawPathPointKind::Line, 30.0, 30.0, true),
            ],
            fill_rule: PdfVectorFillRule::Evenodd,
            ..default_path()
        };
        let source = build_pdf_vector_page_source(
            HASH,
            0,
            empty_page(vec![
                RawVectorObject::Path(path),
                RawVectorObject::Text {
                    bounds: rect(5.0, 5.0, 60.0, 20.0),
                    text: "Hello 世界".to_string(),
                    fill_color: Some(color(0.0, 0.0, 1.0)),
                },
                RawVectorObject::Image { bounds: rect(10.0, 40.0, 90.0, 90.0) },
                RawVectorObject::Unsupported {
                    bounds: None,
                    source_kind: "shading".to_string(),
                    reason: "shading needs a raster fallback".to_string(),
                },
                RawVectorObject::Unsupported {
                    bounds: Some(rect(1.0, 2.0, 3.0, 4.0)),
                    source_kind: String::new(),
                    reason: String::new(),
                },
            ]),
            &PdfVectorExtractionLimits::default(),
        )
        .expect("valid mixed page");
        assert_eq!(source.objects.len(), 5);
        let json = serde_json::to_value(&source).unwrap();
        assert_eq!(json["objects"][0]["kind"], "path");
        assert_eq!(json["objects"][0]["segments"][2]["type"], "close");
        assert!(json["objects"][0].get("fillColor").is_none());
        assert!(json["objects"][0].get("fillRule").is_none());
        assert!(json["objects"][0].get("strokeColor").is_none());
        assert_eq!(json["objects"][1]["kind"], "text");
        assert_eq!(json["objects"][1]["text"], "Hello 世界");
        assert_eq!(json["objects"][2]["kind"], "image");
        assert_eq!(json["objects"][2]["objectIndex"], 2);
        assert_eq!(json["objects"][3]["kind"], "unsupported");
        assert_eq!(json["objects"][3]["sourceKind"], "shading");
        assert!(json["objects"][3].get("bounds").is_none());
        assert_eq!(json["objects"][4]["sourceKind"], "unsupported");
        assert_eq!(
            json["objects"][4]["reason"],
            "unsupported PDF page object; use a raster/OCR fallback"
        );
        assert!(json["objects"][4]["bounds"].is_object());
    }

    #[test]
    fn rejects_malformed_path_point_runs() {
        assert!(build_pdf_path_segments(&[])
            .unwrap_err()
            .contains("non-empty"));
        assert!(build_pdf_path_segments(&[point(RawPathPointKind::Line, 1.0, 2.0, false)])
            .unwrap_err()
            .contains("begin with a move"));
        assert!(build_pdf_path_segments(&[
            point(RawPathPointKind::Move, 0.0, 0.0, false),
            point(RawPathPointKind::Bezier, 1.0, 1.0, false),
            point(RawPathPointKind::Bezier, 2.0, 2.0, false),
        ])
        .unwrap_err()
        .contains("multiple of three"));
        assert!(build_pdf_path_segments(&[
            point(RawPathPointKind::Move, 0.0, 0.0, false),
            point(RawPathPointKind::Bezier, 1.0, 1.0, false),
            point(RawPathPointKind::Line, 2.0, 2.0, false),
            point(RawPathPointKind::Bezier, 3.0, 3.0, false),
        ])
        .unwrap_err()
        .contains("multiple of three"));
        assert!(build_pdf_path_segments(&[
            point(RawPathPointKind::Move, 0.0, 0.0, false),
            point(RawPathPointKind::Line, f64::NAN, 1.0, false),
        ])
        .unwrap_err()
        .contains("finite"));
    }

    #[test]
    fn enforces_object_segment_and_utf16_text_budgets() {
        assert_eq!(PDF_VECTOR_DEFAULT_MAX_OBJECTS, 16_384);
        assert_eq!(PDF_VECTOR_DEFAULT_MAX_SEGMENTS, 262_144);
        assert_eq!(PDF_VECTOR_DEFAULT_MAX_TEXT_CHARS, 1_048_576);

        let two_images = empty_page(vec![
            RawVectorObject::Image { bounds: rect(0.0, 0.0, 1.0, 1.0) },
            RawVectorObject::Image { bounds: rect(1.0, 1.0, 2.0, 2.0) },
        ]);
        let mut limits = PdfVectorExtractionLimits::default();
        limits.max_objects = 1;
        let err = build_pdf_vector_page_source(HASH, 0, two_images, &limits).unwrap_err();
        assert!(err.contains("maxObjects"), "{err}");

        let path_page = empty_page(vec![RawVectorObject::Path(default_path())]);
        let mut limits = PdfVectorExtractionLimits::default();
        limits.max_segments = 1;
        let err = build_pdf_vector_page_source(HASH, 0, path_page, &limits).unwrap_err();
        assert!(err.contains("maxSegments"), "{err}");

        let text_page = |text: &str| {
            empty_page(vec![RawVectorObject::Text {
                bounds: rect(0.0, 0.0, 50.0, 20.0),
                text: text.to_string(),
                fill_color: None,
            }])
        };
        let mut limits = PdfVectorExtractionLimits::default();
        limits.max_text_chars = 3;
        let err = build_pdf_vector_page_source(HASH, 0, text_page("abcd"), &limits).unwrap_err();
        assert!(err.contains("maxTextChars"), "{err}");
        assert!(build_pdf_vector_page_source(HASH, 0, text_page("abc"), &limits).is_ok());

        let mut unicode_limits = PdfVectorExtractionLimits::default();
        unicode_limits.max_text_chars = 1;
        let err = build_pdf_vector_page_source(HASH, 0, text_page("😀"), &unicode_limits).unwrap_err();
        assert!(err.contains("maxTextChars"), "{err}");

        let cumulative = empty_page(vec![
            RawVectorObject::Text {
                bounds: rect(0.0, 0.0, 50.0, 20.0),
                text: "ab".to_string(),
                fill_color: None,
            },
            RawVectorObject::Unsupported {
                bounds: None,
                source_kind: "x".to_string(),
                reason: "y".to_string(),
            },
        ]);
        let mut cumulative_limits = PdfVectorExtractionLimits::default();
        cumulative_limits.max_text_chars = 3;
        let err = build_pdf_vector_page_source(HASH, 0, cumulative, &cumulative_limits).unwrap_err();
        assert!(err.contains("maxTextChars"), "{err}");

        let mut zero_limits = PdfVectorExtractionLimits::default();
        zero_limits.max_objects = 0;
        zero_limits.max_segments = 0;
        zero_limits.max_text_chars = 0;
        assert!(build_pdf_vector_page_source(HASH, 0, empty_page(Vec::new()), &zero_limits).is_ok());
    }

    #[test]
    fn validates_identity_boxes_rotation_colors_and_allows_zero_thickness_path_bounds() {
        let raw = empty_page(Vec::new());
        assert!(build_pdf_vector_page_source("pdf:abc", 0, raw.clone(), &Default::default())
            .unwrap_err()
            .contains("raw content hash"));
        assert!(build_pdf_vector_page_source("hash:abc", 0, raw.clone(), &Default::default())
            .unwrap_err()
            .contains("raw content hash"));
        assert!(build_pdf_vector_page_source("", 0, raw.clone(), &Default::default())
            .unwrap_err()
            .contains("non-empty"));
        assert!(build_pdf_vector_page_source(HASH, 3, raw.clone(), &Default::default())
            .unwrap_err()
            .contains("less than pageCount"));

        let mut bad_count = raw.clone();
        bad_count.page_count = 0;
        assert!(build_pdf_vector_page_source(HASH, 0, bad_count, &Default::default())
            .unwrap_err()
            .contains("pageCount"));

        let mut bad_rotation = raw.clone();
        bad_rotation.rotation = 45;
        assert!(build_pdf_vector_page_source(HASH, 0, bad_rotation, &Default::default())
            .unwrap_err()
            .contains("rotation"));

        let mut bad_media = raw.clone();
        bad_media.media_box = rect(0.0, 0.0, 0.0, 100.0);
        assert!(build_pdf_vector_page_source(HASH, 0, bad_media, &Default::default())
            .unwrap_err()
            .contains("positive width"));

        let mut bad_crop = raw.clone();
        bad_crop.crop_box = Some(rect(50.0, 0.0, 10.0, 10.0));
        assert!(build_pdf_vector_page_source(HASH, 0, bad_crop, &Default::default())
            .unwrap_err()
            .contains("left<=right"));

        let zero_thickness = RawPathObject {
            bounds: rect(10.0, 10.0, 10.0, 50.0),
            points: vec![
                point(RawPathPointKind::Move, 10.0, 10.0, false),
                point(RawPathPointKind::Line, 10.0, 50.0, false),
            ],
            ..default_path()
        };
        assert!(build_pdf_vector_page_source(
            HASH,
            0,
            empty_page(vec![RawVectorObject::Path(zero_thickness)]),
            &Default::default(),
        )
        .is_ok());

        let invalid_color = RawPathObject {
            fill_color: Some(PdfVectorColor { r: 1.2, g: 0.0, b: 0.0, alpha: None }),
            ..default_path()
        };
        assert!(build_pdf_vector_page_source(
            HASH,
            0,
            empty_page(vec![RawVectorObject::Path(invalid_color)]),
            &Default::default(),
        )
        .unwrap_err()
        .contains("fillColor.r"));
    }

    #[test]
    fn pdfium_rgba8_conversion_matches_runtime_color_range() {
        let opaque = PdfVectorColor::from_rgba8(255, 128, 0, 255);
        assert_eq!(opaque.r, 1.0);
        assert_eq!(opaque.g, 128.0 / 255.0);
        assert_eq!(opaque.b, 0.0);
        assert_eq!(opaque.alpha, None);
        let translucent = PdfVectorColor::from_rgba8(0, 0, 255, 128);
        assert_eq!(translucent.alpha, Some(128.0 / 255.0));
        let json = serde_json::to_value(&opaque).unwrap();
        assert!(json.get("alpha").is_none());
        let json = serde_json::to_value(&translucent).unwrap();
        assert_eq!(json["alpha"].as_f64(), Some(128.0 / 255.0));
    }

    #[cfg(feature = "pdfium")]
    #[test]
    fn missing_pdf_fails_before_pdfium_library_load() {
        let path = std::env::temp_dir().join(format!(
            "newtype-document-vectors-missing-{}.pdf",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        let err = pdf_vector_page_source(
            &path.to_string_lossy(),
            0,
            PdfVectorExtractionLimits::default(),
        )
        .unwrap_err();
        assert!(err.starts_with("pdf read failed:"), "{err}");
    }
}
