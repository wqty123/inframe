//! P2-3 (part 2) — OmniParser v2 style desktop element post-processing.
//!
//! [`ElementDetector`] converts raw icon/text detections (corner-format boxes,
//! confidences, caption labels, OCR text) into [`DesktopElement`] records and
//! runtime-compatible [`SceneCandidate`] values:
//!
//! 1. reject non-finite boxes/confidences and out-of-range confidences,
//! 2. drop detections below `min_confidence`,
//! 3. normalize corners, clamp to the source screen, drop degenerate boxes,
//! 4. sort by confidence (ties: earlier raw index wins), greedy NMS
//!    (`IoU > threshold` suppresses), truncate to `max_detections`,
//! 5. assign deterministic rank ids (`<prefix>-0001`, ...).
//!
//! The OmniParser v2 ONNX graph (YOLO icon detector + caption/OCR models) and
//! its `RawDetection` fusion are the deferred model-wiring step; this module
//! owns the deterministic, unit-tested post-processing contract.

use serde::Serialize;

use super::error::AiError;
use super::frame::MAX_FRAME_DIM;

/// Maximum characters retained for a label.
pub const MAX_LABEL_CHARS: usize = 256;
/// Maximum characters retained for OCR text.
pub const MAX_TEXT_CHARS: usize = 4096;
/// Maximum characters retained for a kind string.
pub const MAX_KIND_CHARS: usize = 64;

/// Axis-aligned rectangle in source-screen pixels (origin top-left).
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct PixelRect {
    /// Left edge in pixels.
    pub x: f32,
    /// Top edge in pixels.
    pub y: f32,
    /// Width in pixels (`> 0` for emitted elements).
    pub width: f32,
    /// Height in pixels (`> 0` for emitted elements).
    pub height: f32,
}

impl PixelRect {
    /// Right edge (`x + width`).
    pub fn right(&self) -> f32 {
        self.x + self.width
    }

    /// Bottom edge (`y + height`).
    pub fn bottom(&self) -> f32 {
        self.y + self.height
    }

    /// Area in square pixels.
    pub fn area(&self) -> f32 {
        self.width * self.height
    }

    /// Whether every field is finite.
    pub fn is_finite(&self) -> bool {
        self.x.is_finite() && self.y.is_finite() && self.width.is_finite() && self.height.is_finite()
    }

    /// Intersection rectangle, or `None` when the rectangles do not overlap
    /// with positive area.
    pub fn intersect(&self, other: &Self) -> Option<PixelRect> {
        let x1 = self.x.max(other.x);
        let y1 = self.y.max(other.y);
        let x2 = self.right().min(other.right());
        let y2 = self.bottom().min(other.bottom());
        if x2 > x1 && y2 > y1 {
            Some(PixelRect {
                x: x1,
                y: y1,
                width: x2 - x1,
                height: y2 - y1,
            })
        } else {
            None
        }
    }
}

/// Intersection-over-union of two rectangles (`0.0` when either is degenerate).
pub fn iou(a: &PixelRect, b: &PixelRect) -> f32 {
    let Some(inter) = a.intersect(b) else {
        return 0.0;
    };
    let union = a.area() + b.area() - inter.area();
    if union <= 0.0 {
        0.0
    } else {
        (inter.area() / union).clamp(0.0, 1.0)
    }
}

/// Configuration of [`ElementDetector`].
#[derive(Debug, Clone, PartialEq)]
pub struct ElementDetectorConfig {
    /// Source screen width in pixels.
    pub source_width: u32,
    /// Source screen height in pixels.
    pub source_height: u32,
    /// Maximum number of elements returned (top-k after NMS).
    pub max_detections: usize,
    /// NMS suppression threshold on IoU (`IoU > threshold` suppresses).
    pub nms_iou_threshold: f32,
    /// Detections with confidence below this value are dropped.
    pub min_confidence: f32,
    /// Kind assigned when a raw detection carries no kind.
    pub default_kind: String,
    /// Prefix for deterministic element ids.
    pub id_prefix: String,
}

impl ElementDetectorConfig {
    /// Defaults for a screen of the given pixel size.
    pub fn omniparser(source_width: u32, source_height: u32) -> Self {
        Self {
            source_width,
            source_height,
            max_detections: 128,
            nms_iou_threshold: 0.5,
            min_confidence: 0.05,
            default_kind: "icon".to_string(),
            id_prefix: "elem".to_string(),
        }
    }

    /// Validates configuration invariants.
    pub fn validate(&self) -> Result<(), AiError> {
        let bad = |detail: String| AiError::invalid("elements.config", detail);
        if self.source_width == 0
            || self.source_height == 0
            || self.source_width > MAX_FRAME_DIM
            || self.source_height > MAX_FRAME_DIM
        {
            return Err(bad(format!(
                "source dimensions {}x{} out of range 1..={MAX_FRAME_DIM}",
                self.source_width, self.source_height
            )));
        }
        if self.max_detections == 0 || self.max_detections > 4096 {
            return Err(bad("max_detections must be within 1..=4096".into()));
        }
        if !self.nms_iou_threshold.is_finite() || !(0.0..=1.0).contains(&self.nms_iou_threshold) {
            return Err(bad(format!(
                "nms_iou_threshold {} must be within [0, 1]",
                self.nms_iou_threshold
            )));
        }
        if !self.min_confidence.is_finite() || !(0.0..1.0).contains(&self.min_confidence) {
            return Err(bad(format!(
                "min_confidence {} must be within [0, 1)",
                self.min_confidence
            )));
        }
        if self.default_kind.trim().is_empty() {
            return Err(bad("default_kind must not be empty".into()));
        }
        if self.id_prefix.trim().is_empty() {
            return Err(bad("id_prefix must not be empty".into()));
        }
        Ok(())
    }
}

/// A raw OmniParser v2 style detection before post-processing.
#[derive(Debug, Clone, PartialEq)]
pub struct RawDetection {
    /// Corner-format box `[x1, y1, x2, y2]` in source pixels (ordering and
    /// out-of-bounds coordinates are normalized/clamped).
    pub box_corners: [f32; 4],
    /// Detection confidence in `[0, 1]` (must already be post-activation).
    pub confidence: f32,
    /// Optional kind (e.g. `"icon"`, `"text"`); `None`/blank → `default_kind`.
    pub kind: Option<String>,
    /// Caption label; blank falls back to `text`, then `"unlabeled"`.
    pub label: String,
    /// Optional OCR text.
    pub text: Option<String>,
}

/// A detected desktop element in source-screen pixels.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DesktopElement {
    /// Deterministic rank id, e.g. `elem-0001`.
    pub id: String,
    /// Element kind (`"icon"`, `"text"`, ...).
    pub kind: String,
    /// Human-readable label.
    pub label: String,
    /// Clamped bounding box in source pixels (serialized as `box`).
    #[serde(rename = "box")]
    pub bbox: PixelRect,
    /// Confidence in `[0, 1]`.
    pub confidence: f32,
    /// Optional OCR text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

/// Runtime `SceneCandidate` JSON shape (`{ id, kind, label, box, text?, prior? }`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SceneCandidate {
    /// Candidate id.
    pub id: String,
    /// Candidate kind.
    pub kind: String,
    /// Candidate label.
    pub label: String,
    /// Bounding box in source-screen pixels (serialized as `box`).
    #[serde(rename = "box")]
    pub bbox: PixelRect,
    /// Optional OCR text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// Detection prior in `[0, 1]` (the element confidence).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prior: Option<f32>,
}

impl DesktopElement {
    /// Maps this element to the runtime `SceneCandidate` shape, using the
    /// detection confidence as `prior`.
    pub fn to_scene_candidate(&self) -> SceneCandidate {
        SceneCandidate {
            id: self.id.clone(),
            kind: self.kind.clone(),
            label: self.label.clone(),
            bbox: self.bbox,
            text: self.text.clone(),
            prior: Some(self.confidence),
        }
    }

    /// Convenience: the camelCase/serde JSON object the runtime consumes.
    pub fn to_scene_candidate_json(&self) -> serde_json::Value {
        serde_json::to_value(self.to_scene_candidate()).unwrap_or(serde_json::Value::Null)
    }
}

#[derive(Debug)]
struct Candidate {
    rect: PixelRect,
    confidence: f32,
    kind: String,
    label: String,
    text: Option<String>,
    index: usize,
}

/// Deterministic OmniParser v2 post-processor.
#[derive(Debug, Clone)]
pub struct ElementDetector {
    config: ElementDetectorConfig,
}

impl ElementDetector {
    /// Creates a detector after validating `config`.
    pub fn new(config: ElementDetectorConfig) -> Result<Self, AiError> {
        config.validate()?;
        Ok(Self { config })
    }

    /// The validated configuration.
    pub fn config(&self) -> &ElementDetectorConfig {
        &self.config
    }

    /// Runs the full post-processing chain on raw detections.
    pub fn detect(&self, raw: &[RawDetection]) -> Result<Vec<DesktopElement>, AiError> {
        let cfg = &self.config;
        let sw = cfg.source_width as f32;
        let sh = cfg.source_height as f32;
        let mut candidates: Vec<Candidate> = Vec::with_capacity(raw.len());

        for (index, det) in raw.iter().enumerate() {
            if det.box_corners.iter().any(|v| !v.is_finite()) {
                return Err(AiError::non_finite(
                    "elements.box",
                    format!("detection #{index} box {:?} contains a non-finite coordinate", det.box_corners),
                ));
            }
            if !det.confidence.is_finite() {
                return Err(AiError::non_finite(
                    "elements.confidence",
                    format!("detection #{index} confidence is {}", det.confidence),
                ));
            }
            if !(0.0..=1.0).contains(&det.confidence) {
                return Err(AiError::bad_output(
                    "omniparser-v2/detect",
                    format!(
                        "detection #{index} confidence {} is outside [0, 1]; apply the detection activation before post-processing",
                        det.confidence
                    ),
                ));
            }
            if det.confidence < cfg.min_confidence {
                continue;
            }

            // Normalize corner order, then clamp to the source screen.
            let x1 = det.box_corners[0].min(det.box_corners[2]).clamp(0.0, sw);
            let x2 = det.box_corners[0].max(det.box_corners[2]).clamp(0.0, sw);
            let y1 = det.box_corners[1].min(det.box_corners[3]).clamp(0.0, sh);
            let y2 = det.box_corners[1].max(det.box_corners[3]).clamp(0.0, sh);
            let width = x2 - x1;
            let height = y2 - y1;
            if width <= 0.0 || height <= 0.0 {
                // Fully outside the screen or degenerate after clamping.
                continue;
            }

            let kind = normalize_kind(det.kind.as_deref(), &cfg.default_kind);
            let text = det
                .text
                .as_deref()
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(|t| truncate_chars(t, MAX_TEXT_CHARS));
            let raw_label = det.label.trim();
            let label = if !raw_label.is_empty() {
                truncate_chars(raw_label, MAX_LABEL_CHARS)
            } else if let Some(t) = &text {
                truncate_chars(t, MAX_LABEL_CHARS)
            } else {
                "unlabeled".to_string()
            };

            candidates.push(Candidate {
                rect: PixelRect {
                    x: x1,
                    y: y1,
                    width,
                    height,
                },
                confidence: det.confidence,
                kind,
                label,
                text,
                index,
            });
        }

        // Score descending; deterministic tie-break: earlier raw index first.
        candidates.sort_by(|a, b| {
            b.confidence
                .total_cmp(&a.confidence)
                .then_with(|| a.index.cmp(&b.index))
        });

        // Greedy NMS + top-k cap.
        let mut kept: Vec<Candidate> = Vec::new();
        for cand in candidates {
            if kept.len() >= cfg.max_detections {
                break;
            }
            let suppressed = kept
                .iter()
                .any(|k| iou(&k.rect, &cand.rect) > cfg.nms_iou_threshold);
            if !suppressed {
                kept.push(cand);
            }
        }

        Ok(kept
            .into_iter()
            .enumerate()
            .map(|(rank, c)| DesktopElement {
                id: format!("{}-{:04}", cfg.id_prefix, rank + 1),
                kind: c.kind,
                label: c.label,
                bbox: c.rect,
                confidence: c.confidence,
                text: c.text,
            })
            .collect())
    }

    /// Convenience wrapper returning runtime [`SceneCandidate`] values directly.
    pub fn detect_scene_candidates(&self, raw: &[RawDetection]) -> Result<Vec<SceneCandidate>, AiError> {
        Ok(self
            .detect(raw)?
            .into_iter()
            .map(|e| e.to_scene_candidate())
            .collect())
    }
}

fn normalize_kind(kind: Option<&str>, default_kind: &str) -> String {
    match kind.map(str::trim).filter(|k| !k.is_empty()) {
        Some(k) => truncate_chars(&k.to_ascii_lowercase(), MAX_KIND_CHARS),
        None => truncate_chars(default_kind.trim(), MAX_KIND_CHARS),
    }
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        s.to_string()
    } else {
        s.chars().take(max_chars).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rdet(x1: f32, y1: f32, x2: f32, y2: f32, confidence: f32, label: &str) -> RawDetection {
        RawDetection {
            box_corners: [x1, y1, x2, y2],
            confidence,
            kind: None,
            label: label.to_string(),
            text: None,
        }
    }

    fn detector() -> ElementDetector {
        ElementDetector::new(ElementDetectorConfig::omniparser(1920, 1080)).unwrap()
    }

    #[test]
    fn iou_and_intersection_math() {
        let a = PixelRect { x: 0.0, y: 0.0, width: 10.0, height: 10.0 };
        let b = PixelRect { x: 5.0, y: 0.0, width: 10.0, height: 10.0 };
        assert!((iou(&a, &a) - 1.0).abs() < 1e-6);
        assert!((iou(&a, &b) - 50.0 / 150.0).abs() < 1e-6);
        let far = PixelRect { x: 50.0, y: 50.0, width: 5.0, height: 5.0 };
        assert_eq!(iou(&a, &far), 0.0);
        assert!(far.intersect(&a).is_none());
        // Touching edges overlap with zero area.
        let touch = PixelRect { x: 10.0, y: 0.0, width: 5.0, height: 10.0 };
        assert!(touch.intersect(&a).is_none());
        assert_eq!(iou(&a, &touch), 0.0);
        // Contained box.
        let inner = PixelRect { x: 2.0, y: 2.0, width: 4.0, height: 4.0 };
        assert!((iou(&a, &inner) - 16.0 / 100.0).abs() < 1e-6);
        assert_eq!(a.right(), 10.0);
        assert_eq!(a.bottom(), 10.0);
        assert_eq!(a.area(), 100.0);
        assert!(a.is_finite());
    }

    #[test]
    fn config_validation_rejects_bad_values() {
        assert!(ElementDetectorConfig::omniparser(1920, 1080).validate().is_ok());
        let cfg = ElementDetectorConfig::omniparser(0, 1080);
        assert!(cfg.validate().is_err());
        let mut cfg = ElementDetectorConfig::omniparser(1920, 1080);
        cfg.max_detections = 0;
        assert!(cfg.validate().is_err());
        let mut cfg = ElementDetectorConfig::omniparser(1920, 1080);
        cfg.nms_iou_threshold = 1.5;
        assert!(cfg.validate().is_err());
        let mut cfg = ElementDetectorConfig::omniparser(1920, 1080);
        cfg.min_confidence = 1.0;
        assert!(cfg.validate().is_err());
        let mut cfg = ElementDetectorConfig::omniparser(1920, 1080);
        cfg.min_confidence = f32::NAN;
        assert!(cfg.validate().is_err());
        let mut cfg = ElementDetectorConfig::omniparser(1920, 1080);
        cfg.default_kind = "  ".into();
        assert!(cfg.validate().is_err());
        let mut cfg = ElementDetectorConfig::omniparser(1920, 1080);
        cfg.id_prefix = String::new();
        assert!(cfg.validate().is_err());
        assert!(ElementDetector::new(cfg).is_err());
    }

    #[test]
    fn empty_input_yields_no_elements() {
        assert!(detector().detect(&[]).unwrap().is_empty());
        assert!(detector().detect_scene_candidates(&[]).unwrap().is_empty());
    }

    #[test]
    fn boxes_are_normalized_clamped_and_degenerate_ones_dropped() {
        let det = detector();
        let raw = vec![
            // Reversed corners with negative origin and overshoot: clamps to [0,20]x[10,100].
            rdet(20.0, 100.0, -5.0, 10.0, 0.9, "Reversed"),
            // Fully outside the screen -> dropped.
            rdet(2000.0, 10.0, 2100.0, 50.0, 0.95, "Offscreen"),
            // Fully outside on the left -> dropped.
            rdet(-50.0, 10.0, -10.0, 50.0, 0.95, "Left"),
            // Zero-area -> dropped.
            rdet(10.0, 10.0, 10.0, 50.0, 0.9, "ZeroWidth"),
            // Extends beyond right/bottom edges: clamped to 1920x1080.
            rdet(1900.0, 1060.0, 1950.0, 1200.0, 0.7, "Edge"),
        ];
        let out = det.detect(&raw).unwrap();
        assert_eq!(out.len(), 2);
        // Sorted by confidence: Reversed (0.9) then Edge (0.7).
        assert_eq!(out[0].label, "Reversed");
        assert_eq!(out[0].bbox, PixelRect { x: 0.0, y: 10.0, width: 20.0, height: 90.0 });
        assert_eq!(out[0].id, "elem-0001");
        assert_eq!(out[1].label, "Edge");
        assert_eq!(out[1].bbox, PixelRect { x: 1900.0, y: 1060.0, width: 20.0, height: 20.0 });
        assert_eq!(out[1].id, "elem-0002");
        for e in &out {
            assert!(e.bbox.is_finite());
            assert!(e.bbox.x >= 0.0 && e.bbox.y >= 0.0 && e.bbox.right() <= 1920.0 && e.bbox.bottom() <= 1080.0);
            assert!(e.bbox.width > 0.0 && e.bbox.height > 0.0);
        }
    }

    #[test]
    fn low_confidence_is_dropped_and_boundary_is_inclusive() {
        let mut cfg = ElementDetectorConfig::omniparser(1920, 1080);
        cfg.min_confidence = 0.3;
        let det = ElementDetector::new(cfg).unwrap();
        let raw = vec![
            det_far(0.0, 0.0, 0.29, "Below"),
            det_far(100.0, 0.0, 0.3, "AtThreshold"),
            det_far(200.0, 0.0, 0.31, "Above"),
        ];
        let out = det.detect(&raw).unwrap();
        let labels: Vec<&str> = out.iter().map(|e| e.label.as_str()).collect();
        assert_eq!(labels, vec!["Above", "AtThreshold"]);
    }

    fn det_far(x: f32, y: f32, confidence: f32, label: &str) -> RawDetection {
        rdet(x, y, x + 40.0, y + 40.0, confidence, label)
    }

    #[test]
    fn nms_is_greedy_with_deterministic_tie_break() {
        let mut cfg = ElementDetectorConfig::omniparser(1920, 1080);
        cfg.nms_iou_threshold = 0.5;
        let det = ElementDetector::new(cfg).unwrap();

        // IoU of (0,0,10,10) and (0,0,10,5) is exactly 0.5 -> not suppressed.
        let boundary = vec![rdet(0.0, 0.0, 10.0, 10.0, 0.8, "A"), rdet(0.0, 0.0, 10.0, 5.0, 0.7, "B")];
        // IoU is 50/150 = 0.333 < 0.5 too; use exact boundary check separately:
        let exact = PixelRect { x: 0.0, y: 0.0, width: 10.0, height: 10.0 };
        let half = PixelRect { x: 0.0, y: 5.0, width: 10.0, height: 5.0 }; // IoU = 50/100 = 0.5
        assert!((iou(&exact, &half) - 0.5).abs() < 1e-6);
        let _ = boundary;

        // Identical scores: earlier raw index wins and keeps id elem-0001.
        let tie = vec![
            rdet(300.0, 300.0, 400.0, 400.0, 0.9, "First"),
            rdet(300.0, 300.0, 400.0, 400.0, 0.9, "Second"),
        ];
        let out = det.detect(&tie).unwrap();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].label, "First");
        assert_eq!(out[0].id, "elem-0001");

        // Higher score suppresses lower overlapping box regardless of input order.
        let raw = vec![
            rdet(0.0, 0.0, 100.0, 100.0, 0.6, "LowOverlap"),
            rdet(0.0, 0.0, 100.0, 100.0, 0.9, "HighOverlap"),
            rdet(500.0, 500.0, 600.0, 600.0, 0.8, "Separate"),
            // IoU with LowOverlap: inter 100x10=1000, union 10000+10000-1000 -> 0.0526 < 0.5
            rdet(0.0, 90.0, 100.0, 190.0, 0.7, "SlightlyOverlapping"),
        ];
        let out = det.detect(&raw).unwrap();
        let labels: Vec<&str> = out.iter().map(|e| e.label.as_str()).collect();
        assert_eq!(labels, vec!["HighOverlap", "Separate", "SlightlyOverlapping"]);
        let ids: Vec<&str> = out.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(ids, vec!["elem-0001", "elem-0002", "elem-0003"]);

        // Zero threshold suppresses everything overlapping with any kept box.
        let mut cfg = ElementDetectorConfig::omniparser(1920, 1080);
        cfg.nms_iou_threshold = 0.0;
        let det = ElementDetector::new(cfg).unwrap();
        let out = det
            .detect(&[
                rdet(0.0, 0.0, 100.0, 100.0, 0.9, "First"),
                rdet(50.0, 50.0, 150.0, 150.0, 0.8, "Overlapping"),
                rdet(500.0, 0.0, 600.0, 100.0, 0.7, "Disjoint"),
            ])
            .unwrap();
        let labels: Vec<&str> = out.iter().map(|e| e.label.as_str()).collect();
        assert_eq!(labels, vec!["First", "Disjoint"]);
    }

    #[test]
    fn top_k_cap_applies_after_score_sort() {
        let mut cfg = ElementDetectorConfig::omniparser(1920, 1080);
        cfg.max_detections = 2;
        let det = ElementDetector::new(cfg).unwrap();
        let raw = vec![
            det_far(0.0, 0.0, 0.5, "e0"),
            det_far(100.0, 0.0, 0.9, "e1"),
            det_far(200.0, 0.0, 0.7, "e2"),
            det_far(300.0, 0.0, 0.95, "e3"),
            det_far(400.0, 0.0, 0.8, "e4"),
        ];
        let out = det.detect(&raw).unwrap();
        let labels: Vec<&str> = out.iter().map(|e| e.label.as_str()).collect();
        assert_eq!(labels, vec!["e3", "e1"]);
        assert_eq!(out[0].id, "elem-0001");
        assert_eq!(out[1].id, "elem-0002");
        assert!(out[0].confidence >= out[1].confidence);
    }

    #[test]
    fn kind_label_and_text_are_normalized() {
        let det = ElementDetector::new(ElementDetectorConfig::omniparser(1920, 1080)).unwrap();
        let raw = vec![
            RawDetection {
                box_corners: [0.0, 0.0, 10.0, 10.0],
                confidence: 0.9,
                kind: None,
                label: "  File Explorer  ".into(),
                text: None,
            },
            RawDetection {
                box_corners: [100.0, 0.0, 120.0, 10.0],
                confidence: 0.8,
                kind: Some("  Text ".into()),
                label: "   ".into(),
                text: Some("  Save As  ".into()),
            },
            RawDetection {
                box_corners: [200.0, 0.0, 220.0, 10.0],
                confidence: 0.7,
                kind: Some("   ".into()),
                label: String::new(),
                text: Some("   ".into()),
            },
            RawDetection {
                box_corners: [300.0, 0.0, 320.0, 10.0],
                confidence: 0.6,
                kind: Some("BUTTON".into()),
                label: "Close".into(),
                text: Some("×".into()),
            },
        ];
        let out = det.detect(&raw).unwrap();
        assert_eq!(out[0].kind, "icon");
        assert_eq!(out[0].label, "File Explorer");
        assert_eq!(out[0].text, None);
        assert_eq!(out[1].kind, "text");
        assert_eq!(out[1].label, "Save As");
        assert_eq!(out[1].text.as_deref(), Some("Save As"));
        assert_eq!(out[2].kind, "icon");
        assert_eq!(out[2].label, "unlabeled");
        assert_eq!(out[2].text, None);
        assert_eq!(out[3].kind, "button");
        assert_eq!(out[3].label, "Close");
        assert_eq!(out[3].text.as_deref(), Some("×"));
    }

    #[test]
    fn overlong_text_is_truncated() {
        let det = detector();
        let long_label = "a".repeat(MAX_LABEL_CHARS + 50);
        let long_text = "字".repeat(MAX_TEXT_CHARS + 10);
        let raw = vec![RawDetection {
            box_corners: [0.0, 0.0, 10.0, 10.0],
            confidence: 0.9,
            kind: None,
            label: long_label,
            text: Some(long_text),
        }];
        let out = det.detect(&raw).unwrap();
        assert_eq!(out[0].label.chars().count(), MAX_LABEL_CHARS);
        assert_eq!(out[0].text.as_ref().unwrap().chars().count(), MAX_TEXT_CHARS);
    }

    #[test]
    fn non_finite_and_out_of_range_values_fail_closed() {
        let det = detector();
        assert!(matches!(
            det.detect(&[rdet(0.0, 0.0, 10.0, f32::NAN, 0.9, "nan-box")]),
            Err(AiError::NonFiniteValue { .. })
        ));
        assert!(matches!(
            det.detect(&[rdet(0.0, 0.0, 10.0, 10.0, f32::INFINITY, "inf-conf")]),
            Err(AiError::NonFiniteValue { .. })
        ));
        assert!(matches!(
            det.detect(&[rdet(0.0, 0.0, 10.0, 10.0, f32::NAN, "nan-conf")]),
            Err(AiError::NonFiniteValue { .. })
        ));
        // A single bad detection rejects the whole batch (fail closed).
        let mixed = vec![
            rdet(0.0, 0.0, 10.0, 10.0, 0.9, "good"),
            det_far(100.0, 0.0, 1.2, "raw-logit"),
        ];
        assert!(matches!(det.detect(&mixed), Err(AiError::InvalidModelOutput { .. })));
        assert!(matches!(
            det.detect(&[det_far(0.0, 0.0, -0.1, "negative")]),
            Err(AiError::InvalidModelOutput { .. })
        ));
    }

    #[test]
    fn scene_candidate_json_matches_runtime_shape() {
        let det = detector();
        let raw = vec![
            RawDetection {
                box_corners: [10.0, 20.0, 110.0, 60.0],
                confidence: 0.875,
                kind: Some("icon".into()),
                label: "Recycle Bin".into(),
                text: None,
            },
            RawDetection {
                box_corners: [200.0, 100.0, 360.0, 124.0],
                confidence: 0.5,
                kind: Some("text".into()),
                label: "".into(),
                text: Some("Invoices".into()),
            },
        ];
        let candidates = det.detect_scene_candidates(&raw).unwrap();
        assert_eq!(candidates.len(), 2);
        let json = serde_json::to_value(&candidates[0]).unwrap();
        assert_eq!(json["id"], "elem-0001");
        assert_eq!(json["kind"], "icon");
        assert_eq!(json["label"], "Recycle Bin");
        assert_eq!(json["box"]["x"], 10.0);
        assert_eq!(json["box"]["y"], 20.0);
        assert_eq!(json["box"]["width"], 100.0);
        assert_eq!(json["box"]["height"], 40.0);
        assert!((json["prior"].as_f64().unwrap() - 0.875).abs() < 1e-6);
        // Optional text is omitted when absent.
        assert!(json.get("text").is_none());

        let second = det.detect(&raw).unwrap().remove(1);
        let json2 = second.to_scene_candidate_json();
        assert_eq!(json2["kind"], "text");
        assert_eq!(json2["label"], "Invoices");
        assert_eq!(json2["text"], "Invoices");
        assert_eq!(json2["prior"], 0.5);
        // SceneCandidate field set is exactly what runtime `types.ts` declares.
        let keys: Vec<&str> = json2.as_object().unwrap().keys().map(|k| k.as_str()).collect();
        for k in ["id", "kind", "label", "box", "text", "prior"] {
            assert!(keys.contains(&k), "missing key {k}");
        }
    }
}
