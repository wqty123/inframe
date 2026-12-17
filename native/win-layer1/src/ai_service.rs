//! Daemon-side adapter that wires the P2 local AI subsystem ([`crate::ai`]) into
//! the `win-layer1` NDJSON IPC surface.
//!
//! The host owns a [`DirectMlModelHost`] (a fail-closed stub unless the
//! `onnx-directml` feature is enabled), one stateful [`GazeStream`] and one
//! stateful [`StreamingAsr`] session. Every method returns typed [`AiError`]s;
//! the IPC layer maps them to `{ code: UPPER_SNAKE, message }`.
//!
//! Model weights are not bundled: `ai/load-model` accepts an explicit ONNX path
//! for a registry model id, and on startup [`AiService::new`] optionally scans
//! `INFRAME_AI_MODEL_DIR` for `<model_id>.onnx` (e.g. `openseeface/track.onnx`)
//! or `<model_id with '/' as '_'>.onnx` files and loads them, reporting the
//! outcome under `ai/status.autoload`. Inference methods fail closed with
//! `BACKEND_UNAVAILABLE` (default build) / `MODEL_NOT_FOUND` (no weights
//! loaded) until the operator supplies the ONNX files described in
//! `docs/ai/model-weights.md`. `ai/elements` post-processing and `ai/asr/*` VAD
//! segmentation operate without a model.

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

use crate::ai::{
    AsrEvent, DesktopElement, DirectMlModelHost, ElementDetector, ElementDetectorConfig, FrameView,
    GazeConfig, GazeStream, ModelRegistry, PixelFormat, PointPrompt, RawDetection,
    SegmentationConfig, SegmentationPipeline, StreamingAsr, StreamingAsrConfig, VadEvent,
    validate_onnx_contract,
};
use crate::ai::AiError;
use crate::ai::sherpa::{SherpaAsr, SherpaPushResult};

/// Parameter for `ai/load-model`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadModelParams {
    pub model_id: String,
    pub model_path: String,
}

/// Shared frame payload accepted by `ai/gaze` and `ai/segment`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameParams {
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub format: Option<String>,
    #[serde(default)]
    pub stride: Option<usize>,
    pub data_base64: String,
}

impl FrameParams {
    fn decode(&self) -> Result<(Vec<u8>, PixelFormat, usize), AiError> {
        let format = match self.format.as_deref().unwrap_or("bgra8") {
            "bgra8" | "bgra" => PixelFormat::Bgra8,
            "rgb8" | "rgb" => PixelFormat::Rgb8,
            other => {
                return Err(AiError::invalid(
                    "frame.format",
                    format!("unsupported pixel format `{other}` (expected bgra8 or rgb8)"),
                ))
            }
        };
        let data = BASE64
            .decode(self.data_base64.trim())
            .map_err(|e| AiError::invalid("frame.dataBase64", format!("invalid base64: {e}")))?;
        let stride = self
            .stride
            .unwrap_or_else(|| self.width as usize * format.bytes_per_pixel());
        Ok((data, format, stride))
    }
}

/// Parameter for `ai/gaze`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GazeParams {
    pub frame: FrameParams,
    #[serde(default)]
    pub ts_ms: Option<u64>,
}

/// A point prompt in `ai/segment`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PointPromptParams {
    pub x: f32,
    pub y: f32,
    #[serde(default = "default_true")]
    pub foreground: bool,
}

fn default_true() -> bool {
    true
}

/// Parameter for `ai/segment`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentParams {
    pub frame: FrameParams,
    pub points: Vec<PointPromptParams>,
}

/// A raw OmniParser-style detection in `ai/elements`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawDetectionParams {
    #[serde(rename = "box")]
    pub box_corners: [f32; 4],
    pub confidence: f32,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub text: Option<String>,
}

/// Parameter for `ai/elements`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElementsParams {
    pub source_width: u32,
    pub source_height: u32,
    #[serde(default)]
    pub detections: Vec<RawDetectionParams>,
}

/// Parameter for `ai/asr/start`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AsrStartParams {
    pub vocab: Vec<String>,
    pub speech_rms_threshold: Option<f32>,
}

/// Parameter for `ai/asr/push`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AsrPushParams {
    pub pcm_base64: String,
    #[serde(default)]
    pub flush: bool,
}

/// Environment variable holding the directory scanned for ONNX weights at
/// startup (empty / unset disables autoload).
pub const MODEL_DIR_ENV: &str = "INFRAME_AI_MODEL_DIR";

/// Outcome of the startup weight-directory scan.
#[derive(Debug, Clone, Default)]
pub struct ModelAutoload {
    /// Directory that was scanned (`None` when autoload did not run).
    pub dir: Option<String>,
    /// Model ids whose ONNX file was found and loaded successfully.
    pub loaded: Vec<String>,
    /// `(model_id, error_code, message)` for files that were found but rejected.
    pub errors: Vec<(String, String, String)>,
    /// Registry model ids with no matching ONNX file in the directory.
    pub missing: Vec<String>,
}

impl ModelAutoload {
    fn to_json(&self) -> Value {
        json!({
            "envVar": MODEL_DIR_ENV,
            "dir": self.dir,
            "loaded": self.loaded,
            "errors": self.errors.iter().map(|(id, code, message)| json!({
                "modelId": id,
                "code": code,
                "message": message,
            })).collect::<Vec<_>>(),
            "missing": self.missing,
        })
    }
}

/// Stateful daemon-side AI service.
pub struct AiService {
    device_id: i32,
    host: DirectMlModelHost,
    gaze: Option<GazeStream>,
    asr: Option<StreamingAsr>,
    /// Optional real sherpa-onnx streaming backend (env-configured).
    sherpa_asr: Option<SherpaAsr>,
    autoload: ModelAutoload,
}

impl Default for AiService {
    fn default() -> Self {
        Self::new(0)
    }
}

impl AiService {
    pub fn new(device_id: i32) -> Self {
        let mut svc = Self {
            device_id,
            host: DirectMlModelHost::new(device_id),
            gaze: None,
            asr: None,
            sherpa_asr: None,
            autoload: ModelAutoload::default(),
        };
        if let Ok(dir) = std::env::var(MODEL_DIR_ENV) {
            let dir = dir.trim();
            if !dir.is_empty() {
                svc.autoload_from_dir(Path::new(dir));
            }
        }
        svc
    }

    /// Scans `dir` for ONNX weights matching the builtin registry and tries to
    /// load each one, recording the outcome (replaces any previous result).
    ///
    /// Accepted layouts per model id: `dir/<id>.onnx` (nested directories, e.g.
    /// `dir/openseeface/track.onnx`) or `dir/<id with '/' as '_'>.onnx` (flat,
    /// e.g. `dir/openseeface_track.onnx`).
    pub fn autoload_from_dir(&mut self, dir: &Path) -> &ModelAutoload {
        let registry = ModelRegistry::builtin();
        let mut scan = ModelAutoload {
            dir: Some(dir.display().to_string()),
            ..ModelAutoload::default()
        };
        for spec in registry.iter() {
            let Some(path) = Self::model_path_candidates(dir, &spec.id)
                .into_iter()
                .find(|p| p.is_file())
            else {
                scan.missing.push(spec.id.clone());
                continue;
            };
            if let Err(err) = validate_onnx_contract(&path, spec) {
                scan.errors
                    .push((spec.id.clone(), err.code().to_string(), err.to_string()));
                continue;
            }
            match self.host.load_model(&spec.id, &path) {
                Ok(()) => scan.loaded.push(spec.id.clone()),
                Err(err) => scan
                    .errors
                    .push((spec.id.clone(), err.code().to_string(), err.to_string())),
            }
        }
        self.autoload = scan;
        &self.autoload
    }

    /// Result of the startup weight scan (`ai/status.autoload`).
    pub fn autoload(&self) -> &ModelAutoload {
        &self.autoload
    }

    /// Candidate ONNX paths for `model_id` inside `dir` (first existing wins).
    pub fn model_path_candidates(dir: &Path, model_id: &str) -> Vec<PathBuf> {
        vec![
            dir.join(format!("{model_id}.onnx")),
            dir.join(format!("{}.onnx", model_id.replace('/', "_"))),
        ]
    }

    /// `"directml"` when compiled with the real `ort` backend, otherwise `"stub"`.
    pub fn backend(&self) -> &'static str {
        if cfg!(feature = "onnx-directml") {
            "directml"
        } else {
            "stub"
        }
    }

    /// `ai/status` — registry contracts + backend availability.
    pub fn status(&self) -> Value {
        let registry = ModelRegistry::builtin();
        let models: Vec<Value> = registry
            .iter()
            .map(|spec| {
                json!({
                    "id": spec.id,
                    "family": spec.family.as_str(),
                    "requiresDirectml": spec.requires_directml,
                    "inputs": spec.inputs.iter().map(|t| json!({
                        "name": t.name,
                        "dtype": t.dtype.name(),
                        "shape": t.shape,
                    })).collect::<Vec<_>>(),
                    "outputs": spec.outputs.iter().map(|t| json!({
                        "name": t.name,
                        "dtype": t.dtype.name(),
                        "shape": t.shape,
                    })).collect::<Vec<_>>(),
                    "notes": spec.notes,
                })
            })
            .collect();
        json!({
            "backend": self.backend(),
            "onnxDirectmlCompiled": cfg!(feature = "onnx-directml"),
            "deviceId": self.device_id,
            "modelCount": models.len(),
            "models": models,
            "loadedModels": self.host.loaded_models(),
            "autoload": self.autoload.to_json(),
            "sherpaAsr": SherpaAsr::status_json(),
            "sherpaAsrActive": self.sherpa_asr.is_some(),
            "gazeStreamActive": self.gaze.is_some(),
            "asrSessionActive": self.asr.is_some() || self.sherpa_asr.is_some(),
        })
    }

    /// `ai/load-model` — validate the ONNX graph contract, then load the file.
    pub fn load_model(&mut self, p: LoadModelParams) -> Result<Value, AiError> {
        let path = std::path::Path::new(&p.model_path);
        let registry = ModelRegistry::builtin();
        let spec = registry.require(&p.model_id)?;
        validate_onnx_contract(path, spec)?;
        self.host.load_model(&p.model_id, path)?;
        Ok(json!({
            "modelId": p.model_id,
            "loadedModels": self.host.loaded_models(),
        }))
    }

    /// `ai/validate-model` — inspect an ONNX file's graph I/O against a
    /// registered adapter contract without loading it into the backend.
    pub fn validate_model(&self, p: LoadModelParams) -> Result<Value, AiError> {
        let path = std::path::Path::new(&p.model_path);
        let registry = ModelRegistry::builtin();
        let spec = registry.require(&p.model_id)?;
        let graph = validate_onnx_contract(path, spec)?;
        let describe = |io: &crate::ai::OnnxTensorIo| {
            json!({
                "name": io.name,
                "dtype": io.dtype_label(),
                "shape": io.dims.iter().map(|d| match d {
                    crate::ai::OnnxDim::Param(name) => Value::String(name.clone()),
                    crate::ai::OnnxDim::Value(v) => json!(v),
                }).collect::<Vec<_>>(),
                "description": io.describe(),
            })
        };
        Ok(json!({
            "modelId": p.model_id,
            "contractValid": true,
            "inputs": graph.inputs.iter().map(describe).collect::<Vec<_>>(),
            "outputs": graph.outputs.iter().map(describe).collect::<Vec<_>>(),
        }))
    }

    /// `ai/gaze` — run one frame through the OpenSeeFace adapter stream.
    pub fn gaze(&mut self, p: GazeParams) -> Result<Value, AiError> {
        let (data, format, stride) = p.frame.decode()?;
        let frame = FrameView::with_stride(p.frame.width, p.frame.height, stride, format, &data)?;
        let ts_ms = p.ts_ms.unwrap_or_else(crate::overlay::monotonic_ms);
        let Self { host, gaze, .. } = self;
        if gaze.is_none() {
            *gaze = Some(GazeStream::new(GazeConfig::openseeface())?);
        }
        let stream = gaze.as_mut().expect("gaze stream initialized");
        let sample = stream.push(host, &frame, ts_ms)?;
        Ok(json!({
            "tsMs": ts_ms,
            "sample": sample.map(|s| s.to_runtime_json()),
            "lastTsMs": stream.last_ts_ms(),
        }))
    }

    /// `ai/segment` — point-prompted MobileSAM segmentation.
    pub fn segment(&mut self, p: SegmentParams) -> Result<Value, AiError> {
        let (data, format, stride) = p.frame.decode()?;
        let frame = FrameView::with_stride(p.frame.width, p.frame.height, stride, format, &data)?;
        let pipeline = SegmentationPipeline::new(SegmentationConfig::mobilesam())?;
        let prompts: Vec<PointPrompt> = p
            .points
            .iter()
            .map(|pt| PointPrompt { x: pt.x, y: pt.y, foreground: pt.foreground })
            .collect();
        let result = pipeline.segment(&self.host, &frame, &prompts)?;
        serde_json::to_value(&result).map_err(|e| AiError::invalid("segment.serialize", e.to_string()))
    }

    /// `ai/elements` — OmniParser v2 post-processing (pure CPU, no model needed).
    pub fn elements(&self, p: ElementsParams) -> Result<Value, AiError> {
        let detector = ElementDetector::new(ElementDetectorConfig::omniparser(
            p.source_width,
            p.source_height,
        ))?;
        let raw: Vec<RawDetection> = p
            .detections
            .iter()
            .map(|d| RawDetection {
                box_corners: d.box_corners,
                confidence: d.confidence,
                kind: d.kind.clone(),
                label: d.label.clone(),
                text: d.text.clone(),
            })
            .collect();
        let elements = detector.detect(&raw)?;
        let json_elements: Vec<Value> = elements
            .iter()
            .map(|e: &DesktopElement| e.to_scene_candidate_json())
            .collect();
        Ok(json!({
            "count": json_elements.len(),
            "elements": json_elements,
        }))
    }

    /// `ai/asr/start` — create a fresh streaming ASR session with a token vocab.
    ///
    /// When `INFRAME_SHERPA_ONNX_DLL` + `INFRAME_SHERPA_ONNX_MODEL_DIR` are set,
    /// this opens the real sherpa-onnx streaming transducer bundle instead of
    /// the builtin single-graph adapter.
    pub fn asr_start(&mut self, p: AsrStartParams) -> Result<Value, AiError> {
        self.asr = None;
        self.sherpa_asr = None;
        if SherpaAsr::configured() {
            let session = SherpaAsr::open()?;
            let version = session.library_version();
            self.sherpa_asr = Some(session);
            let mut out = json!({ "active": true, "backend": "sherpa-onnx" });
            if let Some(v) = version {
                out["libraryVersion"] = json!(v);
            }
            return Ok(out);
        }
        let mut cfg = StreamingAsrConfig::new(p.vocab);
        if let Some(t) = p.speech_rms_threshold {
            cfg.speech_rms_threshold = t;
        }
        let stream = StreamingAsr::with_energy_vad(cfg)?;
        self.asr = Some(stream);
        Ok(json!({ "active": true, "backend": "builtin" }))
    }

    /// `ai/asr/push` — feed PCM16 mono 16 kHz audio; optionally flush at EOS.
    pub fn asr_push(&mut self, p: AsrPushParams) -> Result<Value, AiError> {
        let bytes = BASE64
            .decode(p.pcm_base64.trim())
            .map_err(|e| AiError::invalid("asr.pcmBase64", format!("invalid base64: {e}")))?;
        if bytes.len() % 2 != 0 {
            return Err(AiError::invalid(
                "asr.pcmBase64",
                format!("PCM16 byte length {} must be even", bytes.len()),
            ));
        }
        let pcm: Vec<i16> = bytes
            .chunks_exact(2)
            .map(|c| i16::from_le_bytes([c[0], c[1]]))
            .collect();
        if let Some(sherpa) = self.sherpa_asr.as_mut() {
            let result = sherpa.push_pcm16(&pcm, p.flush)?;
            return Ok(sherpa_result_json(result, !pcm.is_empty()));
        }
        let Self { host, asr, .. } = self;
        let stream = asr
            .as_mut()
            .ok_or_else(|| AiError::invalid("asr.session", "no active ASR session; call ai/asr/start first"))?;
        let mut events = stream.push_pcm16(host, &pcm)?;
        if p.flush {
            events.extend(stream.flush(host)?);
        }
        let json_events: Vec<Value> = events.iter().map(asr_event_json).collect();
        let words: Vec<Value> = stream
            .bindable_words()
            .iter()
            .map(|w| serde_json::to_value(w).unwrap_or(Value::Null))
            .collect();
        Ok(json!({
            "events": json_events,
            "bindableWords": words,
            "isSpeaking": stream.is_speaking(),
        }))
    }
}

fn sherpa_result_json(result: SherpaPushResult, had_audio: bool) -> Value {
    const CONF: f32 = 0.9;
    let words: Vec<Value> = result
        .tokens
        .iter()
        .map(|t| {
            json!({
                "word": t.text,
                "start_ms": t.start_ms,
                "end_ms": t.end_ms,
                "confidence": CONF,
            })
        })
        .collect();
    let mut events = Vec::new();
    if !result.tokens.is_empty() {
        events.push(json!({
            "type": if result.is_final { "final" } else { "partial" },
            "hypothesis": {
                "utterance_id": result.utterance_id,
                "revision": result.revision,
                "is_final": result.is_final,
                "segment_start_ms": result.segment_start_ms,
                "segment_end_ms": result.segment_end_ms,
                "words": words,
                "text": result.text,
            },
        }));
    }
    let bindable: Vec<Value> = if result.is_final {
        result
            .tokens
            .iter()
            .map(|t| {
                json!({
                    "utterance_id": result.utterance_id,
                    "word": t.text,
                    "start_ms": t.start_ms,
                    "end_ms": t.end_ms,
                    "spoken_ts_ms": t.start_ms + t.end_ms.saturating_sub(t.start_ms) / 2,
                    "confidence": CONF,
                    "is_final": true,
                })
            })
            .collect()
    } else {
        Vec::new()
    };
    let is_speaking = match result.vad_speech {
        Some(speech) => speech,
        None => had_audio && !result.endpoint,
    };
    let mut out = json!({
        "events": events,
        "bindableWords": bindable,
        "isSpeaking": is_speaking,
        "backend": "sherpa-onnx",
        "text": result.text,
    });
    if let Some(speech) = result.vad_speech {
        out["vad"] = json!({
            "enabled": true,
            "speaking": speech,
            "completedSegments": result.vad_completed_segments,
        });
    }
    out
}

fn asr_event_json(event: &AsrEvent) -> Value {
    match event {
        AsrEvent::Vad(VadEvent::SpeechStart { ts_ms }) => {
            json!({ "type": "vad", "event": "speech_start", "tsMs": ts_ms })
        }
        AsrEvent::Vad(VadEvent::SpeechEnd { ts_ms }) => {
            json!({ "type": "vad", "event": "speech_end", "tsMs": ts_ms })
        }
        AsrEvent::Partial(h) => {
            json!({ "type": "partial", "hypothesis": serde_json::to_value(h).unwrap_or(Value::Null) })
        }
        AsrEvent::Final(h) => {
            json!({ "type": "final", "hypothesis": serde_json::to_value(h).unwrap_or(Value::Null) })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn b64(bytes: &[u8]) -> String {
        BASE64.encode(bytes)
    }

    #[test]
    fn status_reports_registry_and_backend() {
        let svc = AiService::new(0);
        let s = svc.status();
        assert_eq!(s["deviceId"], 0);
        assert_eq!(s["onnxDirectmlCompiled"], cfg!(feature = "onnx-directml"));
        assert_eq!(s["backend"], if cfg!(feature = "onnx-directml") { "directml" } else { "stub" });
        assert_eq!(s["modelCount"], 5);
        assert_eq!(s["models"].as_array().unwrap().len(), 5);
        assert!(s["loadedModels"].as_array().unwrap().is_empty());
    }

    #[test]
    fn elements_postprocesses_without_model() {
        let svc = AiService::new(0);
        let out = svc
            .elements(ElementsParams {
                source_width: 100,
                source_height: 50,
                detections: vec![
                    RawDetectionParams {
                        box_corners: [10.0, 10.0, 30.0, 20.0],
                        confidence: 0.9,
                        kind: Some("button".into()),
                        label: "OK".into(),
                        text: Some("OK".into()),
                    },
                    RawDetectionParams {
                        box_corners: [12.0, 11.0, 29.0, 19.0],
                        confidence: 0.4,
                        kind: None,
                        label: "dup".into(),
                        text: None,
                    },
                ],
            })
            .unwrap();
        assert_eq!(out["count"], 1);
        let el = &out["elements"][0];
        assert_eq!(el["id"], "elem-0001");
        assert_eq!(el["kind"], "button");
        assert_eq!(el["label"], "OK");
        assert_eq!(el["box"]["x"], 10.0);
        assert_eq!(el["box"]["width"], 20.0);
    }

    #[test]
    fn frame_errors_are_typed() {
        let mut svc = AiService::new(0);
        let err = svc
            .gaze(GazeParams {
                frame: FrameParams {
                    width: 2,
                    height: 2,
                    format: Some("rgb8".into()),
                    stride: None,
                    data_base64: "!!!not-base64!!!".into(),
                },
                ts_ms: Some(1),
            })
            .unwrap_err();
        assert_eq!(err.code(), "invalid_input");

        let err = svc
            .gaze(GazeParams {
                frame: FrameParams {
                    width: 2,
                    height: 2,
                    format: Some("cmyk".into()),
                    stride: None,
                    data_base64: b64(&[0u8; 12]),
                },
                ts_ms: Some(1),
            })
            .unwrap_err();
        assert_eq!(err.code(), "invalid_input");

        let err = svc
            .gaze(GazeParams {
                frame: FrameParams {
                    width: 2,
                    height: 2,
                    format: None,
                    stride: None,
                    data_base64: b64(&[0u8; 4]),
                },
                ts_ms: Some(1),
            })
            .unwrap_err();
        assert_eq!(err.code(), "buffer_too_small");
    }

    #[test]
    fn gaze_and_segment_fail_closed_without_backend_or_weights() {
        let mut svc = AiService::new(0);
        let rgb = vec![128u8; 8 * 8 * 3];
        let err = svc
            .gaze(GazeParams {
                frame: FrameParams {
                    width: 8,
                    height: 8,
                    format: Some("rgb8".into()),
                    stride: None,
                    data_base64: b64(&rgb),
                },
                ts_ms: Some(1),
            })
            .unwrap_err();
        assert!(
            matches!(err.code(), "backend_unavailable" | "model_not_found" | "backend_error"),
            "unexpected code {}",
            err.code()
        );

        let err = svc
            .segment(SegmentParams {
                frame: FrameParams {
                    width: 8,
                    height: 8,
                    format: Some("rgb8".into()),
                    stride: None,
                    data_base64: b64(&rgb),
                },
                points: vec![PointPromptParams { x: 4.0, y: 4.0, foreground: true }],
            })
            .unwrap_err();
        assert!(
            matches!(err.code(), "backend_unavailable" | "model_not_found" | "backend_error"),
            "unexpected code {}",
            err.code()
        );
    }

    #[test]
    fn asr_session_requires_start_and_handles_silence() {
        let mut svc = AiService::new(0);
        let err = svc
            .asr_push(AsrPushParams { pcm_base64: b64(&[0u8; 640]), flush: false })
            .unwrap_err();
        assert_eq!(err.code(), "invalid_input");

        let started = svc.asr_start(AsrStartParams { vocab: vec!["x".into()], speech_rms_threshold: None }).unwrap();
        assert_eq!(started["active"], true);
        // 20 ms of silence at 16 kHz = 320 samples = 640 bytes; stays below VAD threshold.
        let out = svc.asr_push(AsrPushParams { pcm_base64: b64(&[0u8; 640]), flush: false }).unwrap();
        assert_eq!(out["events"].as_array().unwrap().len(), 0);
        assert_eq!(out["isSpeaking"], false);

        let odd = svc.asr_push(AsrPushParams { pcm_base64: b64(&[0u8; 3]), flush: false }).unwrap_err();
        assert_eq!(odd.code(), "invalid_input");
    }

    #[test]
    fn autoload_from_dir_reports_loaded_errors_and_missing() {
        let dir = std::env::temp_dir().join(format!("inframe-ai-autoload-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("openseeface")).expect("create model dir");
        std::fs::write(dir.join("openseeface").join("track.onnx"), b"not-a-real-onnx")
            .expect("write nested model file");
        std::fs::write(dir.join("mobilesam_encoder.onnx"), b"also-not-real")
            .expect("write flat model file");

        let mut svc = AiService::new(0);
        let scan = svc.autoload_from_dir(&dir).clone();
        assert_eq!(scan.dir, Some(dir.display().to_string()));
        // 5 builtin models, 2 files present (one nested, one flat).
        assert_eq!(scan.missing.len(), 3, "missing: {:?}", scan.missing);
        assert!(scan.missing.iter().any(|id| id == "sherpa-onnx/streaming-asr"));
        assert!(!scan.missing.iter().any(|id| id == "openseeface/track"));
        assert!(!scan.missing.iter().any(|id| id == "mobilesam/encoder"));
        assert!(scan.loaded.is_empty(), "garbage files must not load: {:?}", scan.loaded);
        assert_eq!(scan.errors.len(), 2, "errors: {:?}", scan.errors);
        // Garbage files are rejected by the ONNX graph contract check before the
        // backend is touched, in both stub and DirectML builds.
        assert!(
            scan.errors.iter().all(|(_, code, _)| code == "invalid_input"),
            "errors: {:?}",
            scan.errors
        );
        // Registry iteration is sorted: mobilesam/encoder before openseeface/track.
        assert_eq!(scan.errors[0].0, "mobilesam/encoder");
        assert_eq!(scan.errors[1].0, "openseeface/track");

        let status = svc.status();
        assert_eq!(status["autoload"]["envVar"], MODEL_DIR_ENV);
        assert_eq!(status["autoload"]["dir"], dir.display().to_string());
        assert_eq!(status["autoload"]["errors"].as_array().unwrap().len(), 2);
        assert_eq!(status["autoload"]["missing"].as_array().unwrap().len(), 3);
        assert_eq!(status["loadedModels"].as_array().unwrap().len(), 0);

        let candidates = AiService::model_path_candidates(&dir, "mobilesam/encoder");
        assert_eq!(candidates.len(), 2);
        assert!(candidates[0].ends_with("mobilesam/encoder.onnx") || candidates[0].ends_with("mobilesam\\encoder.onnx"));
        assert!(candidates[1].ends_with("mobilesam_encoder.onnx"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
