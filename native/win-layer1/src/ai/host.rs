//! Shared model-host abstraction, declarative model registry and the
//! deterministic [`FakeModelHost`] used by every pipeline unit test.
//!
//! One [`ModelHost`] instance fronts every local model (gaze, streaming ASR,
//! MobileSAM encoder/decoder, OmniParser detection) so the pipelines never talk
//! to `ort`/DirectML directly. The production implementation is
//! [`DirectMlModelHost`](super::directml::DirectMlModelHost) (behind the
//! non-default `onnx-directml` cargo feature).

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, VecDeque};

use super::error::AiError;
use super::tensor::{DType, Inputs, Outputs, Tensor, TensorSpec};

/// Model ids used by the built-in registry entries. These are Inframe adapter
/// ids (not upstream file names); the wrapper graphs / exported weights that
/// satisfy each contract are wired in the deferred ONNX model step.
pub const MODEL_GAZE: &str = "openseeface/track";
/// Streaming acoustic model adapter id (sherpa-onnx Zipformer/Parakeet export).
pub const MODEL_ASR: &str = "sherpa-onnx/streaming-asr";
/// MobileSAM image encoder adapter id.
pub const MODEL_SEGMENT_ENCODER: &str = "mobilesam/encoder";
/// MobileSAM prompt decoder adapter id.
pub const MODEL_SEGMENT_DECODER: &str = "mobilesam/decoder";
/// OmniParser v2 detection adapter id (spec-only; post-processing lives in
/// [`ElementDetector`](super::ElementDetector)).
pub const MODEL_UI_DETECTOR: &str = "omniparser-v2/detect";

/// Logical family of a model, used for registry introspection and diagnostics.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ModelFamily {
    /// Webcam face/gaze tracker (OpenSeeFace contract).
    Gaze,
    /// Streaming speech recogniser with word timestamps.
    Asr,
    /// Voice activity detector (Silero ONNX plug-in point).
    Vad,
    /// Segmentation image encoder (MobileSAM encoder).
    SegmentationEncoder,
    /// Segmentation prompt decoder (MobileSAM decoder).
    SegmentationDecoder,
    /// UI element detector (OmniParser v2).
    UiDetection,
}

impl ModelFamily {
    /// Stable `snake_case` name.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Gaze => "gaze",
            Self::Asr => "asr",
            Self::Vad => "vad",
            Self::SegmentationEncoder => "segmentation_encoder",
            Self::SegmentationDecoder => "segmentation_decoder",
            Self::UiDetection => "ui_detection",
        }
    }
}

/// Declarative contract for one model: id, family, and the input/output tensors
/// every [`ModelHost`] must accept/return for it.
#[derive(Debug, Clone, PartialEq)]
pub struct ModelSpec {
    /// Registry id (see `MODEL_*` constants).
    pub id: String,
    /// Logical family.
    pub family: ModelFamily,
    /// Required inputs (validated before execution).
    pub inputs: Vec<TensorSpec>,
    /// Required outputs (validated after execution).
    pub outputs: Vec<TensorSpec>,
    /// Whether the model is expected to run on the DirectML execution provider.
    pub requires_directml: bool,
    /// Human-readable notes about the provenance/status of this contract.
    pub notes: &'static str,
}

impl ModelSpec {
    /// Validates the spec itself (non-empty id/names, unique names, no zero-rank surprises).
    pub fn validate(&self) -> Result<(), AiError> {
        let bad = |detail: String| AiError::InvalidModelSpec {
            model_id: self.id.clone(),
            detail,
        };
        if self.id.trim().is_empty() {
            return Err(bad("model id must not be empty".into()));
        }
        if self.inputs.is_empty() {
            return Err(bad("model must declare at least one input".into()));
        }
        if self.outputs.is_empty() {
            return Err(bad("model must declare at least one output".into()));
        }
        let mut seen_inputs = BTreeMap::new();
        for spec in &self.inputs {
            if spec.name.trim().is_empty() {
                return Err(bad("input tensor name must not be empty".into()));
            }
            if seen_inputs.insert(spec.name.clone(), ()).is_some() {
                return Err(bad(format!("duplicate input tensor `{}`", spec.name)));
            }
            if spec.shape.iter().any(|&d| d > 1_000_000) {
                return Err(bad(format!("input `{}` has an implausible dimension", spec.name)));
            }
        }
        let mut seen_outputs = BTreeMap::new();
        for spec in &self.outputs {
            if spec.name.trim().is_empty() {
                return Err(bad("output tensor name must not be empty".into()));
            }
            if seen_outputs.insert(spec.name.clone(), ()).is_some() {
                return Err(bad(format!("duplicate output tensor `{}`", spec.name)));
            }
            if spec.shape.iter().any(|&d| d > 1_000_000) {
                return Err(bad(format!("output `{}` has an implausible dimension", spec.name)));
            }
        }
        Ok(())
    }

    /// Validates a concrete input set against this spec (fail closed: missing,
    /// unexpected, wrong-dtype or wrong-shape tensors are all rejected).
    pub fn validate_inputs(&self, inputs: &Inputs) -> Result<(), AiError> {
        let mut seen: BTreeMap<&str, ()> = BTreeMap::new();
        for (name, _) in inputs.iter() {
            if seen.insert(name, ()).is_some() {
                return Err(AiError::invalid(
                    "host.inputs",
                    format!("duplicate input `{name}` for model `{}`", self.id),
                ));
            }
            if !self.inputs.iter().any(|s| s.name == name) {
                return Err(AiError::invalid(
                    "host.inputs",
                    format!("unexpected input `{name}` for model `{}`", self.id),
                ));
            }
        }
        for spec in &self.inputs {
            let tensor = inputs.get(&spec.name).ok_or_else(|| {
                AiError::invalid(
                    "host.inputs",
                    format!("missing required input `{}` for model `{}`", spec.name, self.id),
                )
            })?;
            check_against(spec, tensor)?;
        }
        Ok(())
    }

    /// Validates host outputs against this spec.
    pub fn validate_outputs(&self, outputs: &Outputs) -> Result<(), AiError> {
        for spec in &self.outputs {
            let tensor = outputs.require(&self.id, &spec.name)?;
            check_against(spec, tensor)?;
        }
        Ok(())
    }
}

fn check_against(spec: &TensorSpec, tensor: &Tensor) -> Result<(), AiError> {
    if tensor.dtype() != spec.dtype {
        return Err(AiError::DtypeMismatch {
            tensor: spec.name.clone(),
            expected: spec.dtype.name(),
            got: tensor.dtype().name(),
        });
    }
    if !spec.accepts(tensor) {
        return Err(AiError::ShapeMismatch {
            tensor: spec.name.clone(),
            expected: spec.describe_shape(),
            got: tensor.shape().to_vec(),
        });
    }
    Ok(())
}

/// Registry of [`ModelSpec`]s known to a host.
#[derive(Debug, Clone, Default)]
pub struct ModelRegistry {
    specs: BTreeMap<String, ModelSpec>,
}

impl ModelRegistry {
    /// Empty registry.
    pub fn new() -> Self {
        Self::default()
    }

    /// Registry pre-populated with the built-in P2 adapter contracts.
    pub fn builtin() -> Self {
        let mut reg = Self::new();
        for spec in builtin_specs() {
            // Built-in specs are statically valid.
            reg.insert(spec).expect("builtin model spec must be valid");
        }
        reg
    }

    /// Inserts (or replaces) a validated spec.
    pub fn insert(&mut self, spec: ModelSpec) -> Result<(), AiError> {
        spec.validate()?;
        self.specs.insert(spec.id.clone(), spec);
        Ok(())
    }

    /// Looks up a spec by id.
    pub fn get(&self, model_id: &str) -> Option<&ModelSpec> {
        self.specs.get(model_id)
    }

    /// Looks up a spec by id or fails with [`AiError::ModelNotFound`].
    pub fn require(&self, model_id: &str) -> Result<&ModelSpec, AiError> {
        self.get(model_id).ok_or_else(|| AiError::ModelNotFound {
            model_id: model_id.to_string(),
        })
    }

    /// Iterates over specs in id order.
    pub fn iter(&self) -> impl Iterator<Item = &ModelSpec> {
        self.specs.values()
    }

    /// Number of registered specs.
    pub fn len(&self) -> usize {
        self.specs.len()
    }

    /// Whether the registry is empty.
    pub fn is_empty(&self) -> bool {
        self.specs.is_empty()
    }
}

/// The built-in P2 adapter contracts.
///
/// NOTE (status): these describe the tensor boundary each pipeline drives.
/// Exporting the upstream open-source weights (OpenSeeFace, sherpa-onnx
/// Zipformer, MobileSAM, OmniParser v2) into graphs that match these names and
/// shapes — and validating them on real DirectML hardware — is the explicitly
/// deferred step tracked in `docs/roadmap.md`.
pub fn builtin_specs() -> Vec<ModelSpec> {
    vec![
        ModelSpec {
            id: MODEL_GAZE.into(),
            family: ModelFamily::Gaze,
            inputs: vec![TensorSpec::f32("input", vec![1, 3, 224, 224])],
            outputs: vec![
                TensorSpec::f32("gaze", vec![1, 2]),
                TensorSpec::f32("confidence", vec![1]),
                TensorSpec::f32("uncertainty", vec![1]),
                TensorSpec::f32("landmarks", vec![1, 68, 3]),
            ],
            requires_directml: true,
            notes: "OpenSeeFace adapter: RGB face crop [1,3,224,224] (letterboxed) -> gaze offset xy, face confidence (logit), uncertainty scalar and 68 3D landmarks in input-canvas pixels. Landmark jitter across frames and the uncertainty output feed sigma_px.",
        },
        ModelSpec {
            id: MODEL_ASR.into(),
            family: ModelFamily::Asr,
            inputs: vec![TensorSpec::f32("pcm", vec![1, 0])],
            outputs: vec![
                TensorSpec::i64("token_ids", vec![0]),
                TensorSpec::f32("word_starts_ms", vec![0]),
                TensorSpec::f32("word_ends_ms", vec![0]),
                TensorSpec::f32("word_scores", vec![0]),
            ],
            requires_directml: true,
            notes: "sherpa-onnx adapter: one VAD-gated PCM segment (mono 16 kHz, normalized to [-1,1]) -> word-level token ids with start/end offsets in ms relative to the segment buffer and per-word probabilities. Transducer encoder/decoder/joiner wiring is deferred.",
        },
        ModelSpec {
            id: MODEL_SEGMENT_ENCODER.into(),
            family: ModelFamily::SegmentationEncoder,
            inputs: vec![TensorSpec::f32("image", vec![1, 3, 1024, 1024])],
            outputs: vec![TensorSpec::f32("image_embeddings", vec![1, 256, 64, 64])],
            requires_directml: true,
            notes: "MobileSAM image encoder (ViT-T): RGB image [1,3,1024,1024] (letterboxed, half-range norm) -> 256x64x64 embedding.",
        },
        ModelSpec {
            id: MODEL_SEGMENT_DECODER.into(),
            family: ModelFamily::SegmentationDecoder,
            inputs: vec![
                TensorSpec::f32("image_embeddings", vec![1, 256, 64, 64]),
                TensorSpec::f32("point_coords", vec![1, 0, 2]),
                TensorSpec::f32("point_labels", vec![1, 0]),
            ],
            outputs: vec![
                TensorSpec::f32("masks", vec![1, 0, 0, 0]),
                TensorSpec::f32("iou_predictions", vec![1, 0]),
            ],
            requires_directml: true,
            notes: "MobileSAM prompt decoder: embedding + point prompts in 1024-canvas pixels (label 1 = foreground, 0 = background) -> K low-resolution mask logits and predicted IoU logits.",
        },
        ModelSpec {
            id: MODEL_UI_DETECTOR.into(),
            family: ModelFamily::UiDetection,
            inputs: vec![TensorSpec::f32("image", vec![1, 3, 640, 640])],
            outputs: vec![
                TensorSpec::f32("boxes", vec![1, 0, 4]),
                TensorSpec::f32("scores", vec![1, 0]),
                TensorSpec::i64("labels", vec![1, 0]),
            ],
            requires_directml: true,
            notes: "OmniParser v2 adapter (spec only; not executed by ElementDetector): RGB screenshot -> icon boxes (corner format, model pixels), scores and class ids. Caption/OCR model fusion into RawDetection is deferred.",
        },
    ]
}

/// Shared inference host contract: executes a registered model on named tensors.
///
/// Implementations must be fail-closed: unknown model ids, malformed inputs and
/// backend failures are reported as [`AiError`], never as empty/zero outputs.
pub trait ModelHost {
    /// Runs `model_id` on `inputs` and returns its named outputs.
    fn run(&self, model_id: &str, inputs: Inputs) -> Result<Outputs, AiError>;
}

/// A recorded [`FakeModelHost`] invocation.
#[derive(Debug, Clone, PartialEq)]
pub struct HostCall {
    /// Model id requested.
    pub model_id: String,
    /// Inputs supplied by the pipeline.
    pub inputs: Inputs,
}

/// Deterministic scripted host for tests and offline pipeline validation.
///
/// Responses are popped FIFO per model id; a model with no remaining scripted
/// response fails closed with [`AiError::Backend`]. All calls are recorded so
/// tests can assert on the exact tensors the pipeline sent.
#[derive(Debug, Default)]
pub struct FakeModelHost {
    scripted: RefCell<HashMap<String, VecDeque<Result<Outputs, AiError>>>>,
    calls: RefCell<Vec<HostCall>>,
}

impl FakeModelHost {
    /// Creates an empty scripted host.
    pub fn new() -> Self {
        Self::default()
    }

    /// Enqueues a raw result (outputs or an error) for the next call to `model_id`.
    pub fn push_response(&self, model_id: &str, result: Result<Outputs, AiError>) {
        self.scripted
            .borrow_mut()
            .entry(model_id.to_string())
            .or_default()
            .push_back(result);
    }

    /// Enqueues successful outputs for the next call to `model_id`.
    pub fn push_outputs(&self, model_id: &str, outputs: Outputs) {
        self.push_response(model_id, Ok(outputs));
    }

    /// Returns a snapshot of every recorded call in invocation order.
    pub fn calls(&self) -> Vec<HostCall> {
        self.calls.borrow().clone()
    }

    /// Number of recorded calls for `model_id`.
    pub fn call_count(&self, model_id: &str) -> usize {
        self.calls.borrow().iter().filter(|c| c.model_id == model_id).count()
    }

    /// Number of scripted responses still queued for `model_id`.
    pub fn pending(&self, model_id: &str) -> usize {
        self.scripted
            .borrow()
            .get(model_id)
            .map(|q| q.len())
            .unwrap_or(0)
    }
}

impl ModelHost for FakeModelHost {
    fn run(&self, model_id: &str, inputs: Inputs) -> Result<Outputs, AiError> {
        self.calls.borrow_mut().push(HostCall {
            model_id: model_id.to_string(),
            inputs,
        });
        let next = self
            .scripted
            .borrow_mut()
            .get_mut(model_id)
            .and_then(|q| q.pop_front());
        match next {
            Some(result) => result,
            None => Err(AiError::Backend {
                model_id: model_id.to_string(),
                detail: "FakeModelHost has no scripted response left for this model".to_string(),
            }),
        }
    }
}

/// Convenience: builds `Outputs` from `(name, shape, data)` float triples.
pub fn outputs_from_f32(items: Vec<(&str, Vec<usize>, Vec<f32>)>) -> Outputs {
    let mut out = Outputs::new();
    for (name, shape, data) in items {
        out.push(name, Tensor::F32 { shape, data });
    }
    out
}

/// Convenience: builds `Outputs` from `(name, shape, data)` i64 triples.
pub fn outputs_from_i64(items: Vec<(&str, Vec<usize>, Vec<i64>)>) -> Outputs {
    let mut out = Outputs::new();
    for (name, shape, data) in items {
        out.push(name, Tensor::I64 { shape, data });
    }
    out
}

/// Dtype-aware helper used by [`FakeModelHost`] callers that want a typed
/// reference to the expected dtype of a named spec tensor.
pub fn spec_dtype(registry: &ModelRegistry, model_id: &str, tensor: &str) -> Option<DType> {
    let spec = registry.get(model_id)?;
    spec.inputs
        .iter()
        .chain(spec.outputs.iter())
        .find(|s| s.name == tensor)
        .map(|s| s.dtype)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_registry_covers_all_pipelines() {
        let reg = ModelRegistry::builtin();
        assert_eq!(reg.len(), 5);
        for id in [
            MODEL_GAZE,
            MODEL_ASR,
            MODEL_SEGMENT_ENCODER,
            MODEL_SEGMENT_DECODER,
            MODEL_UI_DETECTOR,
        ] {
            let spec = reg.require(id).unwrap();
            assert!(!spec.notes.is_empty());
        }
        assert_eq!(reg.require(MODEL_GAZE).unwrap().family, ModelFamily::Gaze);
        assert!(matches!(
            reg.require("missing/model"),
            Err(AiError::ModelNotFound { .. })
        ));
    }

    #[test]
    fn spec_validation_rejects_missing_unexpected_and_bad_shapes() {
        let reg = ModelRegistry::builtin();
        let gaze = reg.require(MODEL_GAZE).unwrap();
        let ok = Inputs::new().with(
            "input",
            Tensor::f32(vec![1, 3, 224, 224], vec![0.0; 3 * 224 * 224]).unwrap(),
        );
        gaze.validate_inputs(&ok).unwrap();

        // Missing input.
        let missing = Inputs::new();
        assert!(matches!(
            gaze.validate_inputs(&missing),
            Err(AiError::InvalidInput { .. })
        ));
        // Unexpected extra input.
        let extra = Inputs::new()
            .with("input", Tensor::f32(vec![1, 3, 224, 224], vec![0.0; 3 * 224 * 224]).unwrap())
            .with("bonus", Tensor::scalar_f32(0.0));
        assert!(matches!(
            gaze.validate_inputs(&extra),
            Err(AiError::InvalidInput { .. })
        ));
        // Wrong dtype.
        let wrong_dtype = Inputs::new().with("input", Tensor::f32(vec![1, 3, 224, 112], vec![0.0; 3 * 224 * 112]).unwrap());
        assert!(matches!(
            gaze.validate_inputs(&wrong_dtype),
            Err(AiError::ShapeMismatch { .. })
        ));
        // Wrong rank for ASR output.
        let asr = reg.require(MODEL_ASR).unwrap();
        let bad_outputs = Outputs::new()
            .with("token_ids", Tensor::i64(vec![1, 2], vec![1, 2]).unwrap())
            .with("word_starts_ms", Tensor::f32(vec![2], vec![0.0, 10.0]).unwrap())
            .with("word_ends_ms", Tensor::f32(vec![2], vec![10.0, 20.0]).unwrap())
            .with("word_scores", Tensor::f32(vec![2], vec![0.9, 0.9]).unwrap());
        assert!(matches!(
            asr.validate_outputs(&bad_outputs),
            Err(AiError::ShapeMismatch { .. })
        ));
    }

    #[test]
    fn spec_rejects_duplicate_or_empty_names() {
        let mut spec = builtin_specs().remove(0);
        spec.inputs.push(TensorSpec::f32("input", vec![1]));
        assert!(matches!(
            ModelRegistry::new().insert(spec),
            Err(AiError::InvalidModelSpec { .. })
        ));
        let mut spec = builtin_specs().remove(0);
        spec.id = "  ".into();
        assert!(spec.validate().is_err());
        assert!(ModelRegistry::new().is_empty());
    }

    #[test]
    fn fake_host_pops_fifo_and_fails_closed_when_exhausted() {
        let host = FakeModelHost::new();
        host.push_outputs("m", outputs_from_f32(vec![("y", vec![1], vec![1.0])]));
        let out = host.run("m", Inputs::new()).unwrap();
        assert_eq!(out.require_f32("m", "y").unwrap().1, &[1.0]);
        assert_eq!(host.pending("m"), 0);
        assert_eq!(host.call_count("m"), 1);
        let err = host.run("m", Inputs::new()).unwrap_err();
        assert!(matches!(err, AiError::Backend { .. }));
        assert_eq!(host.calls().len(), 2);
        // Unscripted model also fails closed.
        assert!(host.run("other", Inputs::new()).is_err());
    }

    #[test]
    fn fake_host_can_return_scripted_errors() {
        let host = FakeModelHost::new();
        host.push_response("m", Err(AiError::Backend { model_id: "m".into(), detail: "boom".into() }));
        let err = host.run("m", Inputs::new()).unwrap_err();
        assert_eq!(err.code(), "backend_error");
    }

    #[test]
    fn helper_accessors_agree() {
        let reg = ModelRegistry::builtin();
        assert_eq!(spec_dtype(&reg, MODEL_ASR, "token_ids"), Some(DType::I64));
        assert_eq!(spec_dtype(&reg, MODEL_ASR, "pcm"), Some(DType::F32));
        assert_eq!(spec_dtype(&reg, MODEL_ASR, "nope"), None);
        let out = outputs_from_i64(vec![("ids", vec![2], vec![3, 4])]);
        assert_eq!(out.require_i64("m", "ids").unwrap().1, &[3, 4]);
    }
}
