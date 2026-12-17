//! P2 — Local multimodal AI host and pipelines for `win-layer1`.
//!
//! # Layout
//! - [`host`]: [`ModelHost`] trait, [`ModelRegistry`] / [`ModelSpec`] contracts,
//!   the deterministic [`FakeModelHost`] for tests, and the `MODEL_*` ids.
//! - [`directml`]: [`DirectMlModelHost`], the `ort` + DirectML backend behind
//!   the non-default `onnx-directml` cargo feature (fail-closed stub otherwise).
//! - [`tensor`], [`frame`], [`transform`]: [`Tensor`]/[`Inputs`]/[`Outputs`],
//!   borrowed [`FrameView`] descriptors (`BGRA8`/`RGB8`), letterbox/stretch
//!   transforms and `NCHW` normalization.
//! - [`gaze`] (P2-1): [`GazePipeline`] / [`GazeStream`] — OpenSeeFace adapter
//!   producing [`ExternalGazeSample`]s for `ExternalGazeStreamAdapter`.
//! - [`asr`] (P2-2): [`StreamingAsr`] — PCM16 16 kHz ingestion, [`EnergyVad`]
//!   gate, segment bounds, partial/final word timestamps and
//!   [`UtteranceWord`]s for the runtime's 200 ms Eye-Voice Span.
//! - [`segment`] (P2-3): [`SegmentationPipeline`] — MobileSAM encode/decode,
//!   mask thresholding, multimask selection, component box, [`MaskRle`] and
//!   polygon outline.
//! - [`elements`] (P2-3): [`ElementDetector`] — OmniParser v2 post-processing
//!   into [`DesktopElement`] / [`SceneCandidate`].
//! - [`error`]: typed fail-closed [`AiError`].
//!
//! # What is verified vs. deferred
//! Verified by `cargo test` (default features): every pipeline's
//! preprocessing, post-processing, clamping, NaN/range rejection, bounds and
//! runtime-JSON mapping, driven end-to-end through [`FakeModelHost`], plus the
//! model-registry contracts and the DirectML stub's fail-closed behaviour.
//!
//! Deferred (tracked as open in `docs/roadmap.md`):
//! 1. [`DirectMlModelHost`] is gated behind the non-default `onnx-directml`
//!    feature. Its code type-checks against the real `ort` 2.0.0-rc.9 crate
//!    (`cargo check --all-targets --features onnx-directml` with a stub
//!    `ORT_LIB_LOCATION`), but it has not been linked or executed: `ort-sys`
//!    2.0.0-rc.9 only ships prebuilt ONNX Runtime binaries for
//!    `*-windows-msvc`, while this machine's Rust host toolchain is
//!    `x86_64-pc-windows-gnu`. A real build needs an msvc toolchain or a local
//!    ONNX Runtime 1.20 DirectML build.
//! 2. Exporting the upstream open-source weights (OpenSeeFace tracker,
//!    sherpa-onnx streaming ASR, MobileSAM ViT-T encoder/decoder, OmniParser
//!    v2 detector + caption models) into ONNX graphs that satisfy the
//!    documented adapter contracts, and validating accuracy on real inputs.
//! 3. GPU zero-copy texture hand-off (D3D11 shared textures into ORT
//!    DirectML) and the Silero ONNX VAD plugged into [`VadGate`].

mod asr;
mod directml;
mod elements;
mod error;
mod frame;
mod gaze;
mod host;
pub mod onnx_inspect;
mod segment;
pub mod sherpa;
mod tensor;
mod transform;

pub use asr::*;
pub use directml::*;
pub use elements::*;
pub use error::*;
pub use frame::*;
pub use gaze::*;
pub use host::*;
pub use onnx_inspect::*;
pub use segment::*;
pub use tensor::*;
pub use transform::*;

#[cfg(test)]
mod tests {
    use super::*;

    fn solid_bgra(w: u32, h: u32, bgr: [u8; 3]) -> Vec<u8> {
        bgr.iter()
            .copied()
            .chain(std::iter::once(255u8))
            .cycle()
            .take((w * h * 4) as usize)
            .collect()
    }

    #[test]
    fn registry_and_default_configs_agree() {
        let reg = ModelRegistry::builtin();

        // P2-1 gaze config matches the registered OpenSeeFace adapter contract.
        let gaze = GazeConfig::openseeface();
        let spec = reg.require(&gaze.model_id).unwrap();
        assert_eq!(spec.family, ModelFamily::Gaze);
        assert_eq!(spec.inputs[0].name, gaze.input_name);
        assert_eq!(spec.inputs[0].shape, vec![1, 3, gaze.input_height as usize, gaze.input_width as usize]);
        let out_names: Vec<&str> = spec.outputs.iter().map(|o| o.name.as_str()).collect();
        assert!(out_names.contains(&gaze.gaze_output.as_str()));
        assert!(out_names.contains(&gaze.confidence_output.as_str()));
        assert!(out_names.contains(&gaze.uncertainty_output.as_deref().unwrap()));
        assert!(out_names.contains(&gaze.landmarks_output.as_deref().unwrap()));

        // P2-2 streaming ASR config matches the registered ASR adapter contract.
        let asr = StreamingAsrConfig::new(vec!["word".to_string()]);
        let spec = reg.require(&asr.model_id).unwrap();
        assert_eq!(spec.family, ModelFamily::Asr);
        assert_eq!(spec.inputs[0].name, asr.pcm_input_name);
        assert_eq!(spec.inputs[0].dtype, DType::F32);
        let out_names: Vec<&str> = spec.outputs.iter().map(|o| o.name.as_str()).collect();
        assert_eq!(
            out_names,
            vec![ASR_OUT_TOKEN_IDS, ASR_OUT_WORD_STARTS_MS, ASR_OUT_WORD_ENDS_MS, ASR_OUT_WORD_SCORES]
        );
        assert!(spec.validate().is_ok());

        // P2-3 MobileSAM encoder/decoder contracts.
        let seg = SegmentationConfig::mobilesam();
        let enc = reg.require(&seg.encoder_model_id).unwrap();
        assert_eq!(enc.family, ModelFamily::SegmentationEncoder);
        assert_eq!(enc.inputs[0].name, seg.image_input_name);
        assert_eq!(
            enc.inputs[0].shape,
            vec![1, 3, seg.encoder_input_size as usize, seg.encoder_input_size as usize]
        );
        assert!(enc.outputs.iter().any(|o| o.name == seg.embedding_output_name));
        let dec = reg.require(&seg.decoder_model_id).unwrap();
        assert_eq!(dec.family, ModelFamily::SegmentationDecoder);
        let dec_in: Vec<&str> = dec.inputs.iter().map(|i| i.name.as_str()).collect();
        assert!(dec_in.contains(&seg.embedding_input_name.as_str()));
        assert!(dec_in.contains(&seg.point_coords_input_name.as_str()));
        assert!(dec_in.contains(&seg.point_labels_input_name.as_str()));
        let dec_out: Vec<&str> = dec.outputs.iter().map(|o| o.name.as_str()).collect();
        assert!(dec_out.contains(&seg.masks_output_name.as_str()));
        assert!(dec_out.contains(&seg.iou_output_name.as_deref().unwrap()));
        // Embedding output of the encoder feeds the decoder input with identical name/dtype/shape.
        let enc_emb = enc.outputs.iter().find(|o| o.name == seg.embedding_output_name).unwrap();
        let dec_emb = dec.inputs.iter().find(|i| i.name == seg.embedding_input_name).unwrap();
        assert_eq!(enc_emb, dec_emb);
    }

    #[test]
    fn gaze_pipeline_output_serializes_to_runtime_external_gaze_sample() {
        let mut cfg = GazeConfig::openseeface();
        cfg.input_width = 8;
        cfg.input_height = 8;
        let mut pipe = GazePipeline::new(cfg).unwrap();
        let bgra = solid_bgra(8, 8, [30, 40, 50]);
        let frame = FrameView::new(8, 8, PixelFormat::Bgra8, &bgra).unwrap();
        let host = FakeModelHost::new();
        host.push_outputs(
            MODEL_GAZE,
            outputs_from_f32(vec![
                ("gaze", vec![1, 2], vec![0.0, 0.0]),
                ("confidence", vec![1], vec![3.0]),
                ("uncertainty", vec![1], vec![0.25]),
                ("landmarks", vec![1, 68, 3], vec![4.0f32; 204]),
            ]),
        );
        let sample = pipe.infer(&host, &frame, 2000).unwrap().unwrap();
        let json = sample.to_runtime_json();
        let keys: Vec<&str> = json.as_object().unwrap().keys().map(|k| k.as_str()).collect();
        for k in ["tsMs", "xNorm", "yNorm", "confidence", "sourceSigmaPx"] {
            assert!(keys.contains(&k), "missing runtime key {k}");
        }
        assert_eq!(keys.len(), 5);
        assert_eq!(json["tsMs"], 2000);
        // calibration: gaze 0.0 in bipolar mode → 0.5, sigma = 65 + 180*0.25 = 110.
        assert!((json["xNorm"].as_f64().unwrap() - 0.5).abs() < 1e-6);
        assert!((json["sourceSigmaPx"].as_f64().unwrap() - 110.0).abs() < 1e-4);
        // The input tensor was the 3x8x8 NCHW canvas regardless of BGRA/RGB source.
        let calls = host.calls();
        let input = calls[0].inputs.get("input").unwrap();
        assert_eq!(input.shape(), &[1, 3, 8, 8]);
    }

    #[test]
    fn detector_output_serializes_to_runtime_scene_candidates() {
        let det = ElementDetector::new(ElementDetectorConfig::omniparser(1920, 1080)).unwrap();
        let raw = vec![RawDetection {
            box_corners: [100.0, 200.0, 180.0, 240.0],
            confidence: 0.9,
            kind: None,
            label: "Settings".into(),
            text: None,
        }];
        let elems = det.detect(&raw).unwrap();
        assert_eq!(elems.len(), 1);
        let json = elems[0].to_scene_candidate_json();
        let keys: Vec<&str> = json.as_object().unwrap().keys().map(|k| k.as_str()).collect();
        for k in ["id", "kind", "label", "box", "prior"] {
            assert!(keys.contains(&k), "missing SceneCandidate key {k}");
        }
        assert_eq!(json["kind"], "icon");
        assert!((json["prior"].as_f64().unwrap() - 0.9).abs() < 1e-6);
        assert_eq!(json["box"]["width"], 80.0);
        assert_eq!(json["box"]["height"], 40.0);
    }

    #[test]
    fn errors_convert_to_structured_json() {
        let err = AiError::TooManyPrompts { max: 8, got: 9 };
        let json = err.to_json();
        assert_eq!(json["code"], "too_many_prompts");
        assert!(json["message"].as_str().unwrap().contains('9'));
        let err = AiError::BackendUnavailable {
            detail: "feature off".into(),
        };
        assert_eq!(err.to_json()["code"], "backend_unavailable");
    }

    #[test]
    fn custom_vad_gate_plugs_into_streaming_asr() {
        // A custom VadGate implementation (e.g. Silero ONNX via ModelHost) plugs
        // straight into StreamingAsr::new without touching the segment logic.
        struct AlwaysSpeech;
        impl VadGate for AlwaysSpeech {
            fn is_speech(&mut self, _frame_pcm: &[i16]) -> bool {
                true
            }
            fn reset(&mut self) {}
        }
        let mut cfg = StreamingAsrConfig::new(vec!["hi".into()]);
        cfg.pre_roll_ms = 0;
        cfg.partial_interval_ms = None;
        let host = FakeModelHost::new();
        host.push_outputs(
            MODEL_ASR,
            outputs_from_f32(vec![
                ("word_starts_ms", vec![1], vec![0.0]),
                ("word_ends_ms", vec![1], vec![40.0]),
                ("word_scores", vec![1], vec![0.8]),
            ])
            .with(ASR_OUT_TOKEN_IDS, Tensor::i64(vec![1], vec![0]).unwrap()),
        );
        let mut asr = StreamingAsr::new(cfg, Box::new(AlwaysSpeech)).unwrap();
        let ev = asr.push_pcm16(&host, &vec![0i16; 16_000 * 100 / 1000]).unwrap();
        assert!(matches!(ev[0], AsrEvent::Vad(VadEvent::SpeechStart { ts_ms: 0 })));
        assert!(asr.is_speaking());
        let ev = asr.flush(&host).unwrap();
        let final_word = asr.bindable_words();
        assert_eq!(final_word.len(), 1);
        let signal = final_word[0].to_attention_signal_json();
        assert_eq!(signal["kind"], "utterance");
        assert_eq!(signal["phrase"], "hi");
        assert_eq!(signal["spokenTs"], 20);
        assert!(ev.iter().any(|e| matches!(e, AsrEvent::Final(_))));
    }
}
