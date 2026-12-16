//! P2-2 — sherpa-onnx style streaming ASR pipeline with word-level timestamps
//! feeding the runtime's ~200 ms Eye-Voice Span (`DeicticTimeline`).
//!
//! ## Signal flow
//! `PCM16 mono 16 kHz chunks` → 20 ms framing → [`VadGate`] (deterministic
//! [`EnergyVad`] by default) → pre-roll + onset confirmation → segment buffer
//! (bounded by `max_segment_ms`) → [`ModelHost`] `MODEL_ASR` inference on the
//! voiced buffer → word-level [`WordTimestamp`]s → [`TranscriptHypothesis`]
//! events (`Partial` while speech continues, `Final` once the segment closes)
//! → [`UtteranceWord`] records via [`StreamingAsr::bindable_words`].
//!
//! ## Model adapter contract
//! The host receives one `f32` tensor `pcm` `[1, n]` (samples normalized to
//! `[-1, 1]`; `n` spans from the pre-roll/segment audio origin up to the
//! voiced end) and returns four 1-D tensors with equal length:
//! `token_ids` `i64`, `word_starts_ms` `f32`, `word_ends_ms` `f32`,
//! `word_scores` `f32`. Offsets are milliseconds **relative to the start of
//! the supplied `pcm` buffer**. Token ids index `config.vocab` (one entry per
//! word; BPE/subword merging is part of the deferred sherpa-onnx graph
//! wiring). All timestamps are converted to absolute stream milliseconds
//! (stream origin = first ingested sample), clamped to the closed segment and
//! forced to be monotonically non-decreasing.
//!
//! ## Eye-Voice Span binding
//! Each finalized word becomes an [`UtteranceWord`] whose `spoken_ts_ms` is the
//! midpoint of its acoustic span. `@inframe/runtime`'s deictic timeline looks
//! back `eyeVoiceLeadMs` (200 ms) from `spokenTs`, so
//! [`UtteranceWord::to_attention_signal_json`] emits the exact
//! `{ kind: "utterance", phrase, spokenTs }` attention signal it consumes.
//!
//! ## Silero VAD
//! The energy gate implements [`VadGate`]; a Silero ONNX VAD can be dropped in
//! by implementing `VadGate::is_speech` on top of a [`ModelHost`] (run the
//! 512-sample window through the VAD model and threshold its speech
//! probability) without touching the segmenting/timing code below.

use std::collections::VecDeque;

use serde::Serialize;

use super::error::AiError;
use super::host::{ModelHost, MODEL_ASR};
use super::tensor::{Inputs, Outputs, Tensor};

/// The only sample rate accepted by the streaming pipeline.
pub const ASR_SAMPLE_RATE_HZ: u32 = 16_000;
/// Host output tensor names of the ASR adapter contract.
pub const ASR_OUT_TOKEN_IDS: &str = "token_ids";
/// Per-word start offsets in ms relative to the supplied PCM buffer.
pub const ASR_OUT_WORD_STARTS_MS: &str = "word_starts_ms";
/// Per-word end offsets in ms relative to the supplied PCM buffer.
pub const ASR_OUT_WORD_ENDS_MS: &str = "word_ends_ms";
/// Per-word confidence scores in `[0, 1]`.
pub const ASR_OUT_WORD_SCORES: &str = "word_scores";

/// Tunable parameters for [`StreamingAsr`].
#[derive(Debug, Clone, PartialEq)]
pub struct StreamingAsrConfig {
    /// Host model id (default [`MODEL_ASR`]).
    pub model_id: String,
    /// Input tensor name (default `"pcm"`).
    pub pcm_input_name: String,
    /// PCM sample rate; must be [`ASR_SAMPLE_RATE_HZ`] (16 kHz mono PCM16).
    pub sample_rate_hz: u32,
    /// VAD frame length in ms (must divide 1000/... evenly; 16 kHz × any integer ms is integral).
    pub frame_ms: u32,
    /// Normalized RMS energy threshold for [`EnergyVad`] (`0 < t < 1`).
    pub speech_rms_threshold: f32,
    /// Consecutive voiced frames required to confirm speech onset.
    pub speech_start_frames: u32,
    /// Trailing silence required to close a segment; must be a multiple of `frame_ms`.
    pub end_silence_ms: u32,
    /// Audio kept before the confirmed onset; must be a multiple of `frame_ms`.
    pub pre_roll_ms: u32,
    /// Hard upper bound on one segment's voiced duration; must be a multiple of `frame_ms`.
    pub max_segment_ms: u32,
    /// Segments with less voiced audio than this are dropped without inference.
    pub min_speech_ms: u32,
    /// Emit `Partial` hypotheses every this many ms of voiced audio (`None` disables).
    pub partial_interval_ms: Option<u32>,
    /// Token id → word text table (one entry per word-level token).
    pub vocab: Vec<String>,
    /// Maximum number of words accepted in a single hypothesis.
    pub max_words_per_hypothesis: usize,
    /// Capacity of the bindable-word buffer (oldest entries are dropped first).
    pub max_bindable_words: usize,
}

impl StreamingAsrConfig {
    /// Default configuration for the given vocabulary.
    pub fn new(vocab: Vec<String>) -> Self {
        Self {
            model_id: MODEL_ASR.to_string(),
            pcm_input_name: "pcm".to_string(),
            sample_rate_hz: ASR_SAMPLE_RATE_HZ,
            frame_ms: 20,
            speech_rms_threshold: 0.02,
            speech_start_frames: 2,
            end_silence_ms: 300,
            pre_roll_ms: 60,
            max_segment_ms: 8_000,
            min_speech_ms: 60,
            partial_interval_ms: Some(200),
            vocab,
            max_words_per_hypothesis: 64,
            max_bindable_words: 512,
        }
    }

    /// Validates all configuration invariants.
    pub fn validate(&self) -> Result<(), AiError> {
        let bad = |detail: String| AiError::invalid("asr.config", detail);
        if self.model_id.trim().is_empty() {
            return Err(bad("model_id must not be empty".into()));
        }
        if self.pcm_input_name.trim().is_empty() {
            return Err(bad("pcm_input_name must not be empty".into()));
        }
        if self.sample_rate_hz != ASR_SAMPLE_RATE_HZ {
            return Err(bad(format!(
                "sample_rate_hz {} is unsupported; PCM16 mono {ASR_SAMPLE_RATE_HZ} Hz is required",
                self.sample_rate_hz
            )));
        }
        if self.frame_ms == 0 || self.frame_ms > 100 {
            return Err(bad(format!("frame_ms {} must be within 1..=100", self.frame_ms)));
        }
        if (self.sample_rate_hz as u64 * self.frame_ms as u64) % 1000 != 0 {
            return Err(bad(format!(
                "frame_ms {} does not yield an integral number of samples",
                self.frame_ms
            )));
        }
        if !self.speech_rms_threshold.is_finite()
            || self.speech_rms_threshold <= 0.0
            || self.speech_rms_threshold >= 1.0
        {
            return Err(bad(format!(
                "speech_rms_threshold {} must be within (0, 1)",
                self.speech_rms_threshold
            )));
        }
        if self.speech_start_frames == 0 || self.speech_start_frames > 50 {
            return Err(bad("speech_start_frames must be within 1..=50".into()));
        }
        if self.end_silence_ms < self.frame_ms || self.end_silence_ms % self.frame_ms != 0 {
            return Err(bad(format!(
                "end_silence_ms {} must be a positive multiple of frame_ms {}",
                self.end_silence_ms, self.frame_ms
            )));
        }
        if self.pre_roll_ms % self.frame_ms != 0 || self.pre_roll_ms / self.frame_ms > 50 {
            return Err(bad(format!(
                "pre_roll_ms {} must be a multiple of frame_ms {} and at most 50 frames",
                self.pre_roll_ms, self.frame_ms
            )));
        }
        if self.max_segment_ms % self.frame_ms != 0
            || self.max_segment_ms < self.frame_ms * self.speech_start_frames * 2
        {
            return Err(bad(format!(
                "max_segment_ms {} must be a multiple of frame_ms {} and >= {} (2× onset frames)",
                self.max_segment_ms,
                self.frame_ms,
                self.frame_ms * self.speech_start_frames * 2
            )));
        }
        if self.min_speech_ms > self.max_segment_ms {
            return Err(bad("min_speech_ms must be <= max_segment_ms".into()));
        }
        if let Some(interval) = self.partial_interval_ms {
            if interval == 0 {
                return Err(bad("partial_interval_ms must be > 0 when enabled".into()));
            }
        }
        if self.vocab.is_empty() {
            return Err(bad("vocab must not be empty".into()));
        }
        if self.vocab.iter().any(|w| w.trim().is_empty()) {
            return Err(bad("vocab entries must not be empty".into()));
        }
        if self.max_words_per_hypothesis == 0 || self.max_words_per_hypothesis > 1024 {
            return Err(bad("max_words_per_hypothesis must be within 1..=1024".into()));
        }
        if self.max_bindable_words == 0 {
            return Err(bad("max_bindable_words must be >= 1".into()));
        }
        Ok(())
    }

    /// Samples per VAD frame (validated config only).
    pub fn frame_samples(&self) -> usize {
        (self.sample_rate_hz as u64 * self.frame_ms as u64 / 1000) as usize
    }
}

/// Frame-level voice activity classifier.
///
/// Implementations must be deterministic and side-effect free apart from their
/// own state. A Silero ONNX VAD can implement this trait using a [`ModelHost`].
pub trait VadGate {
    /// Classifies one fixed-length frame; `true` means speech.
    fn is_speech(&mut self, frame_pcm: &[i16]) -> bool;
    /// Clears any internal state.
    fn reset(&mut self);
}

/// Deterministic RMS-energy VAD (default gate).
#[derive(Debug, Clone)]
pub struct EnergyVad {
    threshold_rms: f32,
}

impl EnergyVad {
    /// Creates a gate with normalized RMS threshold `0 < t < 1`.
    pub fn new(threshold_rms: f32) -> Result<Self, AiError> {
        if !threshold_rms.is_finite() || threshold_rms <= 0.0 || threshold_rms >= 1.0 {
            return Err(AiError::invalid(
                "asr.vad",
                format!("threshold_rms {threshold_rms} must be within (0, 1)"),
            ));
        }
        Ok(Self { threshold_rms })
    }

    /// Normalized RMS of a PCM16 frame (`0.0` for an empty frame).
    pub fn rms(frame_pcm: &[i16]) -> f32 {
        if frame_pcm.is_empty() {
            return 0.0;
        }
        let sum_sq: f64 = frame_pcm
            .iter()
            .map(|&s| {
                let v = s as f64 / 32768.0;
                v * v
            })
            .sum();
        (sum_sq / frame_pcm.len() as f64).sqrt() as f32
    }

    /// Configured threshold.
    pub fn threshold_rms(&self) -> f32 {
        self.threshold_rms
    }
}

impl VadGate for EnergyVad {
    fn is_speech(&mut self, frame_pcm: &[i16]) -> bool {
        Self::rms(frame_pcm) >= self.threshold_rms
    }

    fn reset(&mut self) {}
}

/// VAD state transitions reported in the event stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VadEvent {
    /// Speech onset confirmed; timestamp is the start of the first voiced sample.
    SpeechStart {
        /// Absolute stream time in ms.
        ts_ms: u64,
    },
    /// Speech segment closed; timestamp is the voiced end of the segment.
    SpeechEnd {
        /// Absolute stream time in ms.
        ts_ms: u64,
    },
}

/// One recognized word with absolute stream timing.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WordTimestamp {
    /// Word text (from the pipeline vocabulary).
    pub word: String,
    /// Absolute start time in ms (inclusive).
    pub start_ms: u64,
    /// Absolute end time in ms (>= `start_ms`).
    pub end_ms: u64,
    /// Word confidence in `[0, 1]`.
    pub confidence: f32,
}

/// A partial or final transcript for one speech segment.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TranscriptHypothesis {
    /// Monotonic utterance identifier (shared by all partials and the final).
    pub utterance_id: u64,
    /// 1-based hypothesis revision within the utterance.
    pub revision: u32,
    /// `true` for the final transcript of the utterance.
    pub is_final: bool,
    /// Absolute time (ms) of the first voiced sample of the segment.
    pub segment_start_ms: u64,
    /// Absolute time (ms) of the last voiced sample covered by this hypothesis.
    pub segment_end_ms: u64,
    /// Word-level timestamps, monotonically non-decreasing and clamped to the segment.
    pub words: Vec<WordTimestamp>,
    /// Space-joined word text.
    pub text: String,
}

/// Events produced by [`StreamingAsr::push_pcm16`] / [`StreamingAsr::flush`].
///
/// When a segment closes, `Final` is emitted immediately followed by
/// `Vad(VadEvent::SpeechEnd { .. })`.
#[derive(Debug, Clone, PartialEq)]
pub enum AsrEvent {
    /// VAD transition.
    Vad(VadEvent),
    /// In-progress hypothesis (speech continues).
    Partial(TranscriptHypothesis),
    /// Final hypothesis for a closed segment.
    Final(TranscriptHypothesis),
}

/// A finalized word shaped for the runtime's 200 ms Eye-Voice Span deictic
/// timeline (`DeicticTimeline.bindUtterance(phrase, spokenTs)`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct UtteranceWord {
    /// Utterance the word belongs to.
    pub utterance_id: u64,
    /// Word text.
    pub word: String,
    /// Absolute acoustic start in ms.
    pub start_ms: u64,
    /// Absolute acoustic end in ms.
    pub end_ms: u64,
    /// Midpoint of `[start_ms, end_ms]`; the runtime looks back 200 ms from it.
    pub spoken_ts_ms: u64,
    /// Word confidence in `[0, 1]`.
    pub confidence: f32,
    /// Always `true` for bindable words (partial words are never bound).
    pub is_final: bool,
}

impl UtteranceWord {
    /// Midpoint of an acoustic span (`start + (end - start) / 2`).
    pub fn midpoint_ms(start_ms: u64, end_ms: u64) -> u64 {
        start_ms + end_ms.saturating_sub(start_ms) / 2
    }

    fn from_word(utterance_id: u64, w: &WordTimestamp) -> Self {
        Self {
            utterance_id,
            word: w.word.clone(),
            start_ms: w.start_ms,
            end_ms: w.end_ms,
            spoken_ts_ms: Self::midpoint_ms(w.start_ms, w.end_ms),
            confidence: w.confidence,
            is_final: true,
        }
    }

    /// Runtime `AttentionSignal` JSON: `{ "kind": "utterance", "phrase": word, "spokenTs": spoken_ts_ms }`.
    pub fn to_attention_signal_json(&self) -> serde_json::Value {
        serde_json::json!({
            "kind": "utterance",
            "phrase": self.word,
            "spokenTs": self.spoken_ts_ms,
        })
    }
}

#[derive(Debug, Clone)]
struct Frame {
    first_sample: u64,
    pcm: Vec<i16>,
}

#[derive(Debug)]
struct ActiveSegment {
    utterance_id: u64,
    voiced_start_sample: u64,
    last_voiced_end_sample: u64,
    audio_start_sample: u64,
    pcm: Vec<i16>,
    silence_run: u32,
    last_partial_speech_ms: u32,
    revision: u32,
}

#[derive(Debug)]
enum SegmentState {
    Idle,
    Active(ActiveSegment),
}

/// Streaming ASR pipeline. See the module docs for the contract.
pub struct StreamingAsr {
    config: StreamingAsrConfig,
    vad: Box<dyn VadGate>,
    frame_samples: usize,
    end_silence_frames: u32,
    preroll_capacity: usize,
    pending: Vec<i16>,
    frames_consumed: u64,
    preroll: VecDeque<Frame>,
    voiced_run: Vec<Frame>,
    state: SegmentState,
    next_utterance_id: u64,
    bindable: Vec<UtteranceWord>,
    last_final: Option<TranscriptHypothesis>,
    last_partial: Option<TranscriptHypothesis>,
}

impl StreamingAsr {
    /// Creates a pipeline with an explicit [`VadGate`] (e.g. a Silero ONNX adapter).
    pub fn new(config: StreamingAsrConfig, vad: Box<dyn VadGate>) -> Result<Self, AiError> {
        config.validate()?;
        let frame_samples = config.frame_samples();
        let end_silence_frames = config.end_silence_ms / config.frame_ms;
        let preroll_capacity = (config.pre_roll_ms / config.frame_ms) as usize;
        Ok(Self {
            config,
            vad,
            frame_samples,
            end_silence_frames,
            preroll_capacity,
            pending: Vec::new(),
            frames_consumed: 0,
            preroll: VecDeque::with_capacity(preroll_capacity),
            voiced_run: Vec::new(),
            state: SegmentState::Idle,
            next_utterance_id: 0,
            bindable: Vec::new(),
            last_final: None,
            last_partial: None,
        })
    }

    /// Creates a pipeline using the built-in [`EnergyVad`] configured from `config`.
    pub fn with_energy_vad(config: StreamingAsrConfig) -> Result<Self, AiError> {
        config.validate()?;
        let vad = EnergyVad::new(config.speech_rms_threshold)?;
        Self::new(config, Box::new(vad))
    }

    /// The validated configuration.
    pub fn config(&self) -> &StreamingAsrConfig {
        &self.config
    }

    /// Whether a speech segment is currently open.
    pub fn is_speaking(&self) -> bool {
        matches!(self.state, SegmentState::Active(_))
    }

    /// Finalized words available for Eye-Voice Span binding, in stream order
    /// (bounded by `max_bindable_words`, oldest dropped first).
    pub fn bindable_words(&self) -> &[UtteranceWord] {
        &self.bindable
    }

    /// Most recent final transcript, if any.
    pub fn last_final(&self) -> Option<&TranscriptHypothesis> {
        self.last_final.as_ref()
    }

    /// Most recent partial transcript of the currently open segment, if any.
    pub fn last_partial(&self) -> Option<&TranscriptHypothesis> {
        self.last_partial.as_ref()
    }

    /// Resets all stream state. Utterance ids keep increasing so identifiers
    /// never collide across resets; bindable words are cleared.
    pub fn reset(&mut self) {
        self.pending.clear();
        self.frames_consumed = 0;
        self.preroll.clear();
        self.voiced_run.clear();
        self.state = SegmentState::Idle;
        self.bindable.clear();
        self.last_final = None;
        self.last_partial = None;
        self.vad.reset();
    }

    /// Ingests a PCM16 mono 16 kHz chunk and returns every event it produced.
    ///
    /// Samples shorter than one frame stay buffered until the next chunk.
    /// On `Err` the stream state may be partially updated; call [`Self::reset`]
    /// before reusing the pipeline.
    pub fn push_pcm16(&mut self, host: &dyn ModelHost, pcm: &[i16]) -> Result<Vec<AsrEvent>, AiError> {
        self.pending.extend_from_slice(pcm);
        let mut events = Vec::new();
        while self.pending.len() >= self.frame_samples {
            let frame_pcm: Vec<i16> = self.pending.drain(..self.frame_samples).collect();
            let first_sample = self.frames_consumed * self.frame_samples as u64;
            self.frames_consumed += 1;
            self.process_frame(host, Frame { first_sample, pcm: frame_pcm }, &mut events)?;
        }
        Ok(events)
    }

    /// Flushes the stream at end-of-audio: closes any open speech segment
    /// (emitting its `Final` transcript and `SpeechEnd`), discards sub-frame
    /// leftovers. Calling `flush` on an idle stream returns no events.
    pub fn flush(&mut self, host: &dyn ModelHost) -> Result<Vec<AsrEvent>, AiError> {
        let mut events = Vec::new();
        let state = std::mem::replace(&mut self.state, SegmentState::Idle);
        if let SegmentState::Active(seg) = state {
            let end_sample = seg.last_voiced_end_sample;
            self.finalize_segment(host, &seg, end_sample, &mut events)?;
            events.push(AsrEvent::Vad(VadEvent::SpeechEnd {
                ts_ms: self.samples_to_ms(end_sample),
            }));
        }
        self.pending.clear();
        self.preroll.clear();
        self.voiced_run.clear();
        self.vad.reset();
        Ok(events)
    }

    fn samples_to_ms(&self, samples: u64) -> u64 {
        samples.saturating_mul(1000) / self.config.sample_rate_hz as u64
    }

    fn ms_to_samples(&self, ms: u32) -> u64 {
        ms as u64 * self.config.sample_rate_hz as u64 / 1000
    }

    fn process_frame(
        &mut self,
        host: &dyn ModelHost,
        frame: Frame,
        events: &mut Vec<AsrEvent>,
    ) -> Result<(), AiError> {
        let voiced = self.vad.is_speech(&frame.pcm);
        let frame_end = frame.first_sample + frame.pcm.len() as u64;
        let state = std::mem::replace(&mut self.state, SegmentState::Idle);
        match state {
            SegmentState::Idle => {
                if voiced {
                    self.voiced_run.push(frame);
                    if self.voiced_run.len() >= self.config.speech_start_frames as usize {
                        let voiced_frames = std::mem::take(&mut self.voiced_run);
                        let voiced_start_sample = voiced_frames[0].first_sample;
                        let last_voiced_end_sample = voiced_frames
                            .last()
                            .map(|f| f.first_sample + f.pcm.len() as u64)
                            .unwrap_or(frame_end);
                        let take = self.preroll.len().min(self.preroll_capacity);
                        let skip = self.preroll.len() - take;
                        let mut pcm = Vec::with_capacity((take + voiced_frames.len()) * self.frame_samples);
                        for f in self.preroll.iter().skip(skip) {
                            pcm.extend_from_slice(&f.pcm);
                        }
                        for f in &voiced_frames {
                            pcm.extend_from_slice(&f.pcm);
                        }
                        let audio_start_sample = voiced_start_sample
                            .saturating_sub((take * self.frame_samples) as u64);
                        self.preroll.clear();
                        self.next_utterance_id += 1;
                        let seg = ActiveSegment {
                            utterance_id: self.next_utterance_id,
                            voiced_start_sample,
                            last_voiced_end_sample,
                            audio_start_sample,
                            pcm,
                            silence_run: 0,
                            last_partial_speech_ms: 0,
                            revision: 0,
                        };
                        events.push(AsrEvent::Vad(VadEvent::SpeechStart {
                            ts_ms: self.samples_to_ms(voiced_start_sample),
                        }));
                        self.state = SegmentState::Active(seg);
                        self.maybe_partial(host, events)?;
                    }
                } else {
                    self.voiced_run.clear();
                    if self.preroll_capacity > 0 {
                        self.preroll.push_back(frame);
                        while self.preroll.len() > self.preroll_capacity {
                            self.preroll.pop_front();
                        }
                    }
                }
            }
            SegmentState::Active(mut seg) => {
                seg.pcm.extend_from_slice(&frame.pcm);
                if voiced {
                    seg.last_voiced_end_sample = frame_end;
                    seg.silence_run = 0;
                } else {
                    seg.silence_run += 1;
                }
                let voiced_span = frame_end.saturating_sub(seg.voiced_start_sample);
                let max_segment_samples = self.ms_to_samples(self.config.max_segment_ms);

                if seg.silence_run >= self.end_silence_frames {
                    // Trailing silence closed the segment at its last voiced sample.
                    let end_sample = seg.last_voiced_end_sample;
                    self.finalize_segment(host, &seg, end_sample, events)?;
                    events.push(AsrEvent::Vad(VadEvent::SpeechEnd {
                        ts_ms: self.samples_to_ms(end_sample),
                    }));
                    self.preroll.clear();
                    if !voiced && self.preroll_capacity > 0 {
                        self.preroll.push_back(frame);
                    }
                    // State is already Idle.
                } else if voiced_span >= max_segment_samples {
                    // Hard segment bound reached: finalize now and continue listening.
                    let end_sample = if voiced {
                        frame_end
                    } else {
                        seg.last_voiced_end_sample.max(seg.voiced_start_sample)
                    };
                    self.finalize_segment(host, &seg, end_sample, events)?;
                    events.push(AsrEvent::Vad(VadEvent::SpeechEnd {
                        ts_ms: self.samples_to_ms(end_sample),
                    }));
                    self.preroll.clear();
                    self.voiced_run.clear();
                    if voiced {
                        // The cut frame seeds the next onset window.
                        self.voiced_run.push(frame);
                    }
                    // State is already Idle.
                } else {
                    self.state = SegmentState::Active(seg);
                    self.maybe_partial(host, events)?;
                }
            }
        }
        Ok(())
    }

    fn maybe_partial(&mut self, host: &dyn ModelHost, events: &mut Vec<AsrEvent>) -> Result<(), AiError> {
        let Some(interval) = self.config.partial_interval_ms else {
            return Ok(());
        };
        let Some((utterance_id, voiced_start, audio_start, end_sample, voiced_ms, revision)) =
            (match &self.state {
                SegmentState::Active(seg) => {
                    let voiced_ms = self
                        .samples_to_ms(seg.last_voiced_end_sample.saturating_sub(seg.voiced_start_sample));
                    if voiced_ms >= interval as u64 + seg.last_partial_speech_ms as u64 {
                        Some((
                            seg.utterance_id,
                            seg.voiced_start_sample,
                            seg.audio_start_sample,
                            seg.last_voiced_end_sample,
                            voiced_ms,
                            seg.revision + 1,
                        ))
                    } else {
                        None
                    }
                }
                SegmentState::Idle => None,
            })
        else {
            return Ok(());
        };

        if let SegmentState::Active(seg) = &mut self.state {
            seg.last_partial_speech_ms = voiced_ms as u32;
            seg.revision = revision;
        }
        let hypothesis = match &self.state {
            SegmentState::Active(seg) => self.run_model(
                host,
                utterance_id,
                &seg.pcm,
                voiced_start,
                audio_start,
                end_sample,
                false,
                revision,
            )?,
            SegmentState::Idle => None,
        };
        if let Some(h) = hypothesis {
            self.last_partial = Some(h.clone());
            events.push(AsrEvent::Partial(h));
        }
        Ok(())
    }

    fn finalize_segment(
        &mut self,
        host: &dyn ModelHost,
        seg: &ActiveSegment,
        end_sample: u64,
        events: &mut Vec<AsrEvent>,
    ) -> Result<(), AiError> {
        let voiced_samples = end_sample.saturating_sub(seg.voiced_start_sample);
        let voiced_ms = self.samples_to_ms(voiced_samples);
        if voiced_ms < self.config.min_speech_ms as u64 {
            // Too short to be a meaningful utterance: drop without inference.
            return Ok(());
        }
        let revision = seg.revision + 1;
        let Some(hyp) = self.run_model(
            host,
            seg.utterance_id,
            &seg.pcm,
            seg.voiced_start_sample,
            seg.audio_start_sample,
            end_sample,
            true,
            revision,
        )?
        else {
            return Ok(());
        };
        for w in &hyp.words {
            self.push_bindable(UtteranceWord::from_word(hyp.utterance_id, w));
        }
        self.last_final = Some(hyp.clone());
        events.push(AsrEvent::Final(hyp));
        Ok(())
    }

    fn push_bindable(&mut self, word: UtteranceWord) {
        self.bindable.push(word);
        while self.bindable.len() > self.config.max_bindable_words {
            self.bindable.remove(0);
        }
    }

    /// Runs the ASR model on the segment audio `[audio_start_sample, end_sample)`
    /// and converts its outputs into a clamped, monotonic hypothesis.
    #[allow(clippy::too_many_arguments)]
    fn run_model(
        &self,
        host: &dyn ModelHost,
        utterance_id: u64,
        pcm: &[i16],
        voiced_start_sample: u64,
        audio_start_sample: u64,
        end_sample: u64,
        is_final: bool,
        revision: u32,
    ) -> Result<Option<TranscriptHypothesis>, AiError> {
        let model_id = self.config.model_id.as_str();
        let valid_len = end_sample.saturating_sub(audio_start_sample) as usize;
        if valid_len == 0 || valid_len > pcm.len() {
            return Err(AiError::invalid(
                "asr.segment",
                format!(
                    "inconsistent segment buffer: need {valid_len} samples from origin {audio_start_sample}, buffer holds {}",
                    pcm.len()
                ),
            ));
        }
        let samples: Vec<f32> = pcm[..valid_len].iter().map(|&s| s as f32 / 32768.0).collect();
        let tensor = Tensor::f32(vec![1, valid_len], samples)?;
        let mut inputs = Inputs::new();
        inputs.push(self.config.pcm_input_name.clone(), tensor);
        let outputs = host.run(model_id, inputs)?;
        self.hypothesis_from_outputs(
            model_id,
            &outputs,
            utterance_id,
            voiced_start_sample,
            audio_start_sample,
            end_sample,
            is_final,
            revision,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn hypothesis_from_outputs(
        &self,
        model_id: &str,
        outputs: &Outputs,
        utterance_id: u64,
        voiced_start_sample: u64,
        audio_start_sample: u64,
        end_sample: u64,
        is_final: bool,
        revision: u32,
    ) -> Result<Option<TranscriptHypothesis>, AiError> {
        let (_, ids) = outputs.require_i64(model_id, ASR_OUT_TOKEN_IDS)?;
        let (_, starts) = outputs.require_f32(model_id, ASR_OUT_WORD_STARTS_MS)?;
        let (_, ends) = outputs.require_f32(model_id, ASR_OUT_WORD_ENDS_MS)?;
        let (_, scores) = outputs.require_f32(model_id, ASR_OUT_WORD_SCORES)?;
        let n = ids.len();
        if starts.len() != n || ends.len() != n || scores.len() != n {
            return Err(AiError::bad_output(
                model_id,
                format!(
                    "output lengths differ: token_ids={n}, word_starts_ms={}, word_ends_ms={}, word_scores={}",
                    starts.len(),
                    ends.len(),
                    scores.len()
                ),
            ));
        }
        if n > self.config.max_words_per_hypothesis {
            return Err(AiError::bad_output(
                model_id,
                format!(
                    "model emitted {n} words, exceeding max_words_per_hypothesis={}",
                    self.config.max_words_per_hypothesis
                ),
            ));
        }
        if n == 0 {
            return Ok(None);
        }

        let segment_start_ms = self.samples_to_ms(voiced_start_sample);
        let audio_start_ms = self.samples_to_ms(audio_start_sample);
        let segment_end_ms = self.samples_to_ms(end_sample);

        let mut words = Vec::with_capacity(n);
        let mut prev_end = segment_start_ms;
        for i in 0..n {
            let token = ids[i];
            if token < 0 || token as usize >= self.config.vocab.len() {
                return Err(AiError::bad_output(
                    model_id,
                    format!(
                        "token id {token} at index {i} is outside vocabulary of size {}",
                        self.config.vocab.len()
                    ),
                ));
            }
            let (rel_start, rel_end, score) = (starts[i], ends[i], scores[i]);
            for (label, v) in [
                (ASR_OUT_WORD_STARTS_MS, rel_start),
                (ASR_OUT_WORD_ENDS_MS, rel_end),
                (ASR_OUT_WORD_SCORES, score),
            ] {
                if !v.is_finite() {
                    return Err(AiError::non_finite(
                        "asr.postprocess",
                        format!("{label}[{i}] is {v}"),
                    ));
                }
            }
            if rel_start < 0.0 || rel_end < 0.0 {
                return Err(AiError::bad_output(
                    model_id,
                    format!("word {i} has negative timing ({rel_start}, {rel_end}) ms"),
                ));
            }
            if rel_end < rel_start {
                return Err(AiError::bad_output(
                    model_id,
                    format!("word {i} ends before it starts ({rel_start} > {rel_end} ms)"),
                ));
            }
            let abs_start = audio_start_ms.saturating_add(rel_start.round() as u64);
            let abs_end = audio_start_ms.saturating_add(rel_end.round() as u64);
            // Clamp into the closed segment and force monotonic starts.
            let start_ms = abs_start.max(segment_start_ms).max(prev_end).min(segment_end_ms);
            let end_ms = abs_end.max(start_ms).min(segment_end_ms).max(start_ms);
            prev_end = end_ms;
            words.push(WordTimestamp {
                word: self.config.vocab[token as usize].clone(),
                start_ms,
                end_ms,
                confidence: score.clamp(0.0, 1.0),
            });
        }
        let text = words
            .iter()
            .map(|w| w.word.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        Ok(Some(TranscriptHypothesis {
            utterance_id,
            revision,
            is_final,
            segment_start_ms,
            segment_end_ms,
            words,
            text,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::host::{outputs_from_i64, FakeModelHost};
    use crate::ai::tensor::Outputs;

    const VOCAB: [&str; 6] = ["open", "the", "file", "please", "save", "it"];

    fn vocab() -> Vec<String> {
        VOCAB.iter().map(|s| s.to_string()).collect()
    }

    fn base_cfg() -> StreamingAsrConfig {
        let mut cfg = StreamingAsrConfig::new(vocab());
        cfg.pre_roll_ms = 0;
        cfg.partial_interval_ms = None;
        cfg
    }

    /// Builds ASR adapter outputs from `(token_id, start_ms, end_ms, score)` rows.
    fn asr_rows(rows: &[(i64, f32, f32, f32)]) -> Outputs {
        let ids: Vec<i64> = rows.iter().map(|r| r.0).collect();
        let starts: Vec<f32> = rows.iter().map(|r| r.1).collect();
        let ends: Vec<f32> = rows.iter().map(|r| r.2).collect();
        let scores: Vec<f32> = rows.iter().map(|r| r.3).collect();
        let n = rows.len();
        let mut out = outputs_from_i64(vec![(ASR_OUT_TOKEN_IDS, vec![n], ids)]);
        out.push(ASR_OUT_WORD_STARTS_MS, Tensor::f32(vec![n], starts).unwrap());
        out.push(ASR_OUT_WORD_ENDS_MS, Tensor::f32(vec![n], ends).unwrap());
        out.push(ASR_OUT_WORD_SCORES, Tensor::f32(vec![n], scores).unwrap());
        out
    }

    fn speech(ms: u32) -> Vec<i16> {
        vec![3000i16; (ASR_SAMPLE_RATE_HZ as u64 * ms as u64 / 1000) as usize]
    }

    fn silence(ms: u32) -> Vec<i16> {
        vec![0i16; (ASR_SAMPLE_RATE_HZ as u64 * ms as u64 / 1000) as usize]
    }

    fn close(a: f32, b: f32, eps: f32) -> bool {
        (a - b).abs() <= eps
    }

    fn vad_events(events: &[AsrEvent]) -> Vec<VadEvent> {
        events
            .iter()
            .filter_map(|e| match e {
                AsrEvent::Vad(v) => Some(v.clone()),
                _ => None,
            })
            .collect()
    }

    fn finals(events: &[AsrEvent]) -> Vec<&TranscriptHypothesis> {
        events
            .iter()
            .filter_map(|e| match e {
                AsrEvent::Final(h) => Some(h),
                _ => None,
            })
            .collect()
    }

    fn partials(events: &[AsrEvent]) -> Vec<&TranscriptHypothesis> {
        events
            .iter()
            .filter_map(|e| match e {
                AsrEvent::Partial(h) => Some(h),
                _ => None,
            })
            .collect()
    }

    /// Runs one utterance (default: 200 ms speech + 300 ms silence) with a
    /// single scripted final response.
    fn run_single_final(cfg: StreamingAsrConfig, response: Outputs) -> (Result<Vec<AsrEvent>, AiError>, usize) {
        let host = FakeModelHost::new();
        host.push_outputs(&cfg.model_id, response);
        let model_id = cfg.model_id.clone();
        let mut asr = StreamingAsr::with_energy_vad(cfg).unwrap();
        let mut events = Vec::new();
        let res = (|| -> Result<(), AiError> {
            events.extend(asr.push_pcm16(&host, &speech(200))?);
            events.extend(asr.push_pcm16(&host, &silence(300))?);
            Ok(())
        })();
        (res.map(|_| events), host.call_count(&model_id))
    }

    #[test]
    fn default_config_is_valid_and_rejects_bad_values() {
        assert!(StreamingAsrConfig::new(vocab()).validate().is_ok());

        let mut cfg = base_cfg();
        cfg.sample_rate_hz = 8_000;
        assert!(cfg.validate().is_err());
        let mut cfg = base_cfg();
        cfg.frame_ms = 0;
        assert!(cfg.validate().is_err());
        let mut cfg = base_cfg();
        cfg.frame_ms = 101;
        assert!(cfg.validate().is_err());
        let mut cfg = base_cfg();
        cfg.speech_rms_threshold = 0.0;
        assert!(cfg.validate().is_err());
        let mut cfg = base_cfg();
        cfg.speech_rms_threshold = f32::NAN;
        assert!(cfg.validate().is_err());
        let mut cfg = base_cfg();
        cfg.speech_start_frames = 0;
        assert!(cfg.validate().is_err());
        let mut cfg = base_cfg();
        cfg.end_silence_ms = 310; // not a multiple of 20 ms
        assert!(cfg.validate().is_err());
        let mut cfg = base_cfg();
        cfg.pre_roll_ms = 30;
        assert!(cfg.validate().is_err());
        let mut cfg = base_cfg();
        cfg.max_segment_ms = 60; // < 20 * 2 * 2
        assert!(cfg.validate().is_err());
        let mut cfg = base_cfg();
        cfg.max_segment_ms = 110; // not a multiple of 20
        assert!(cfg.validate().is_err());
        let mut cfg = base_cfg();
        cfg.min_speech_ms = 9_000;
        assert!(cfg.validate().is_err());
        let mut cfg = base_cfg();
        cfg.partial_interval_ms = Some(0);
        assert!(cfg.validate().is_err());
        let mut cfg = base_cfg();
        cfg.vocab = vec!["ok".into(), "  ".into()];
        assert!(cfg.validate().is_err());
        let mut cfg = base_cfg();
        cfg.vocab.clear();
        assert!(cfg.validate().is_err());
        let mut cfg = base_cfg();
        cfg.max_words_per_hypothesis = 0;
        assert!(cfg.validate().is_err());
        let mut cfg = base_cfg();
        cfg.max_bindable_words = 0;
        assert!(cfg.validate().is_err());
        assert!(StreamingAsr::with_energy_vad(cfg).is_err());
    }

    #[test]
    fn energy_vad_measures_normalized_rms() {
        assert_eq!(EnergyVad::rms(&[]), 0.0);
        assert_eq!(EnergyVad::rms(&silence(20)), 0.0);
        assert!(close(EnergyVad::rms(&speech(20)), 3000.0 / 32768.0, 1e-4));
        let full = vec![i16::MIN; 320];
        assert!(close(EnergyVad::rms(&full), 1.0, 1e-3));
        let mut gate = EnergyVad::new(0.02).unwrap();
        assert!(!gate.is_speech(&silence(20)));
        assert!(gate.is_speech(&speech(20)));
        assert!(!gate.is_speech(&vec![300i16; 320])); // low-level noise 0.009 < 0.02
        assert_eq!(gate.threshold_rms(), 0.02);
        assert!(EnergyVad::new(0.0).is_err());
        assert!(EnergyVad::new(1.0).is_err());
        assert!(EnergyVad::new(f32::NAN).is_err());
    }

    #[test]
    fn silence_and_low_level_noise_never_invoke_the_model() {
        let cfg = base_cfg();
        let host = FakeModelHost::new();
        let mut asr = StreamingAsr::with_energy_vad(cfg).unwrap();
        let ev = asr.push_pcm16(&host, &silence(1_000)).unwrap();
        assert!(ev.is_empty());
        let ev = asr.push_pcm16(&host, &vec![300i16; 16_000]).unwrap();
        assert!(ev.is_empty());
        assert_eq!(host.calls().len(), 0);
        assert!(!asr.is_speaking());
        assert!(asr.bindable_words().is_empty());
        assert!(asr.flush(&host).unwrap().is_empty());
    }

    #[test]
    fn partial_and_final_word_timestamps_are_monotonic_and_clamped() {
        let mut cfg = base_cfg();
        cfg.partial_interval_ms = Some(200);
        let host = FakeModelHost::new();
        // Partial #1 at 200 ms of voiced audio.
        host.push_outputs(MODEL_ASR, asr_rows(&[(0, 0.0, 120.0, 0.6)]));
        // Partial #2 at 400 ms of voiced audio.
        host.push_outputs(MODEL_ASR, asr_rows(&[
            (0, 0.0, 120.0, 0.7),
            (1, 150.0, 260.0, 0.6),
        ]));
        // Final when the segment closes at 400 ms (third word ends past the
        // segment end and must be clamped to 400 ms).
        host.push_outputs(MODEL_ASR, asr_rows(&[
            (0, 0.0, 120.0, 0.9),
            (1, 150.0, 250.0, 0.8),
            (2, 260.0, 460.0, 0.7),
        ]));
        let mut asr = StreamingAsr::with_energy_vad(cfg).unwrap();

        let ev1 = asr.push_pcm16(&host, &speech(400)).unwrap();
        assert_eq!(
            vad_events(&ev1),
            vec![VadEvent::SpeechStart { ts_ms: 0 }]
        );
        let p = partials(&ev1);
        assert_eq!(p.len(), 2);
        assert!(!p[0].is_final);
        assert_eq!((p[0].utterance_id, p[0].revision), (1, 1));
        assert_eq!(p[0].text, "open");
        assert_eq!((p[0].segment_start_ms, p[0].segment_end_ms), (0, 200));
        assert_eq!(
            p[0].words,
            vec![WordTimestamp { word: "open".into(), start_ms: 0, end_ms: 120, confidence: 0.6 }]
        );
        assert_eq!((p[1].revision, p[1].text.as_str()), (2, "open the"));
        assert_eq!((p[1].segment_start_ms, p[1].segment_end_ms), (0, 400));
        assert!(finals(&ev1).is_empty());
        assert!(asr.is_speaking());

        let ev2 = asr.push_pcm16(&host, &silence(300)).unwrap();
        assert_eq!(
            vad_events(&ev2),
            vec![VadEvent::SpeechEnd { ts_ms: 400 }]
        );
        let f = finals(&ev2);
        assert_eq!(f.len(), 1);
        let fin = f[0];
        assert!(fin.is_final);
        assert_eq!((fin.utterance_id, fin.revision), (1, 3));
        assert_eq!(fin.text, "open the file");
        assert_eq!((fin.segment_start_ms, fin.segment_end_ms), (0, 400));
        assert_eq!(
            fin.words,
            vec![
                WordTimestamp { word: "open".into(), start_ms: 0, end_ms: 120, confidence: 0.9 },
                WordTimestamp { word: "the".into(), start_ms: 150, end_ms: 250, confidence: 0.8 },
                WordTimestamp { word: "file".into(), start_ms: 260, end_ms: 400, confidence: 0.7 },
            ]
        );
        // Final is emitted before SpeechEnd.
        assert!(matches!(ev2[0], AsrEvent::Final(_)));
        assert!(matches!(ev2[1], AsrEvent::Vad(VadEvent::SpeechEnd { .. })));
        assert!(!asr.is_speaking());

        // Host call shapes: partials and final carry the voiced buffer only.
        let calls = host.calls();
        assert_eq!(calls.len(), 3);
        assert_eq!(calls[0].inputs.get("pcm").unwrap().shape(), &[1, 3_200]);
        assert_eq!(calls[1].inputs.get("pcm").unwrap().shape(), &[1, 6_400]);
        assert_eq!(calls[2].inputs.get("pcm").unwrap().shape(), &[1, 6_400]);
        let pcm = calls[2].inputs.get("pcm").unwrap().as_f32().unwrap();
        assert!(close(pcm[0], 3000.0 / 32768.0, 1e-6));
        assert!(pcm.iter().all(|v| v.is_finite()));

        // Bindable words come from the final hypothesis only.
        let bw = asr.bindable_words();
        assert_eq!(bw.len(), 3);
        assert_eq!(
            bw.iter().map(|w| (w.word.as_str(), w.start_ms, w.end_ms, w.spoken_ts_ms)).collect::<Vec<_>>(),
            vec![
                ("open", 0, 120, 60),
                ("the", 150, 250, 200),
                ("file", 260, 400, 330),
            ]
        );
        assert!(bw.iter().all(|w| w.is_final && w.utterance_id == 1));
        assert_eq!(asr.last_final().unwrap().text, "open the file");
        assert_eq!(asr.last_partial().unwrap().revision, 2);

        // Flushing an idle stream emits nothing and does not call the model.
        assert!(asr.flush(&host).unwrap().is_empty());
        assert_eq!(host.calls().len(), 3);
    }

    #[test]
    fn partials_can_be_disabled() {
        let cfg = base_cfg(); // partial_interval_ms = None
        let host = FakeModelHost::new();
        host.push_outputs(MODEL_ASR, asr_rows(&[(0, 0.0, 60.0, 0.9)]));
        let mut asr = StreamingAsr::with_energy_vad(cfg).unwrap();
        let ev1 = asr.push_pcm16(&host, &speech(400)).unwrap();
        assert_eq!(vad_events(&ev1), vec![VadEvent::SpeechStart { ts_ms: 0 }]);
        assert!(partials(&ev1).is_empty());
        assert_eq!(host.calls().len(), 0);
        let ev2 = asr.push_pcm16(&host, &silence(300)).unwrap();
        assert_eq!(finals(&ev2).len(), 1);
        assert_eq!(host.calls().len(), 1);
    }

    #[test]
    fn pre_roll_audio_is_included_and_offsets_are_relative_to_the_buffer() {
        let mut cfg = base_cfg();
        cfg.pre_roll_ms = 60; // 3 frames
        let host = FakeModelHost::new();
        host.push_outputs(MODEL_ASR, asr_rows(&[(0, 0.0, 100.0, 0.8)]));
        let mut asr = StreamingAsr::with_energy_vad(cfg).unwrap();

        // 60 ms of silence fills the pre-roll, then 100 ms of speech.
        let ev1 = asr.push_pcm16(&host, &silence(60)).unwrap();
        assert!(ev1.is_empty());
        let ev2 = asr.push_pcm16(&host, &speech(100)).unwrap();
        assert_eq!(vad_events(&ev2), vec![VadEvent::SpeechStart { ts_ms: 60 }]);
        let ev3 = asr.push_pcm16(&host, &silence(300)).unwrap();
        assert_eq!(vad_events(&ev3), vec![VadEvent::SpeechEnd { ts_ms: 160 }]);

        let f = finals(&ev3);
        assert_eq!(f.len(), 1);
        assert_eq!((f[0].segment_start_ms, f[0].segment_end_ms), (60, 160));
        // Model offset 0 ms refers to the buffer origin (t = 0 ms, inside the
        // pre-roll), so the word is clamped to the voiced start at 60 ms.
        assert_eq!(
            f[0].words,
            vec![WordTimestamp { word: "open".into(), start_ms: 60, end_ms: 100, confidence: 0.8 }]
        );
        let calls = host.calls();
        assert_eq!(calls.len(), 1);
        let pcm = calls[0].inputs.get("pcm").unwrap();
        // 960 silence samples + 1600 speech samples = 2560 samples = 160 ms.
        assert_eq!(pcm.shape(), &[1, 2_560]);
        let data = pcm.as_f32().unwrap();
        assert!(data[..960].iter().all(|&v| v == 0.0));
        assert!(data[960..].iter().all(|&v| close(v, 3000.0 / 32768.0, 1e-6)));
    }

    #[test]
    fn overlapping_or_negative_model_timings_are_handled_deterministically() {
        let cfg = base_cfg();
        // Second word starts before the first ends and has zero length; third
        // word starts entirely before the segment and is clamped to its start.
        let (res, calls) = run_single_final(
            cfg,
            asr_rows(&[
                (0, 40.0, 80.0, 0.9),
                (1, 50.0, 70.0, 0.8),
                (2, 0.0, 10.0, 0.7),
            ]),
        );
        let events = res.unwrap();
        let f = finals(&events);
        assert_eq!(f.len(), 1);
        assert_eq!(calls, 1);
        let words = &f[0].words;
        assert_eq!((words[0].start_ms, words[0].end_ms), (40, 80));
        // Starts at previous end (80), end (80) collapses to a zero-length span.
        assert_eq!((words[1].start_ms, words[1].end_ms), (80, 80));
        // Clamped to the previous end (cannot move backwards in time).
        assert_eq!((words[2].start_ms, words[2].end_ms), (80, 80));
        for w in words {
            assert!(w.start_ms <= w.end_ms);
        }
        for pair in words.windows(2) {
            assert!(pair[0].end_ms <= pair[1].start_ms);
        }
    }

    #[test]
    fn malformed_model_outputs_fail_closed() {
        let cfg = base_cfg();

        // NaN start offset.
        let (res, _) = run_single_final(cfg.clone(), asr_rows(&[(0, f32::NAN, 50.0, 0.9)]));
        assert!(matches!(res, Err(AiError::NonFiniteValue { .. })));

        // Infinite end offset.
        let (res, _) = run_single_final(cfg.clone(), asr_rows(&[(0, 0.0, f32::INFINITY, 0.9)]));
        assert!(matches!(res, Err(AiError::NonFiniteValue { .. })));

        // NaN score.
        let (res, _) = run_single_final(cfg.clone(), asr_rows(&[(0, 0.0, 50.0, f32::NAN)]));
        assert!(matches!(res, Err(AiError::NonFiniteValue { .. })));

        // Negative offset.
        let (res, _) = run_single_final(cfg.clone(), asr_rows(&[(0, -5.0, 50.0, 0.9)]));
        assert!(matches!(res, Err(AiError::InvalidModelOutput { .. })));

        // End before start.
        let (res, _) = run_single_final(cfg.clone(), asr_rows(&[(0, 60.0, 20.0, 0.9)]));
        assert!(matches!(res, Err(AiError::InvalidModelOutput { .. })));

        // Token id outside the vocabulary.
        let (res, _) = run_single_final(cfg.clone(), asr_rows(&[(99, 0.0, 50.0, 0.9)]));
        assert!(matches!(res, Err(AiError::InvalidModelOutput { .. })));
        let (res, _) = run_single_final(cfg.clone(), asr_rows(&[(-1, 0.0, 50.0, 0.9)]));
        assert!(matches!(res, Err(AiError::InvalidModelOutput { .. })));

        // Mismatched tensor lengths.
        let mut bad = outputs_from_i64(vec![(ASR_OUT_TOKEN_IDS, vec![2], vec![0, 1])]);
        bad.push(ASR_OUT_WORD_STARTS_MS, Tensor::f32(vec![2], vec![0.0, 100.0]).unwrap());
        bad.push(ASR_OUT_WORD_ENDS_MS, Tensor::f32(vec![1], vec![50.0]).unwrap());
        bad.push(ASR_OUT_WORD_SCORES, Tensor::f32(vec![2], vec![0.9, 0.9]).unwrap());
        let (res, _) = run_single_final(cfg.clone(), bad);
        assert!(matches!(res, Err(AiError::InvalidModelOutput { .. })));

        // Wrong dtype for token ids.
        let mut bad = Outputs::new();
        bad.push(ASR_OUT_TOKEN_IDS, Tensor::f32(vec![1], vec![0.0]).unwrap());
        bad.push(ASR_OUT_WORD_STARTS_MS, Tensor::f32(vec![1], vec![0.0]).unwrap());
        bad.push(ASR_OUT_WORD_ENDS_MS, Tensor::f32(vec![1], vec![50.0]).unwrap());
        bad.push(ASR_OUT_WORD_SCORES, Tensor::f32(vec![1], vec![0.9]).unwrap());
        let (res, _) = run_single_final(cfg.clone(), bad);
        assert!(matches!(res, Err(AiError::DtypeMismatch { .. })));

        // Missing output tensor.
        let mut bad = outputs_from_i64(vec![(ASR_OUT_TOKEN_IDS, vec![1], vec![0])]);
        bad.push(ASR_OUT_WORD_STARTS_MS, Tensor::f32(vec![1], vec![0.0]).unwrap());
        bad.push(ASR_OUT_WORD_ENDS_MS, Tensor::f32(vec![1], vec![50.0]).unwrap());
        let (res, _) = run_single_final(cfg.clone(), bad);
        assert!(matches!(res, Err(AiError::MissingOutput { .. })));

        // Word count above the configured cap.
        let mut capped = cfg.clone();
        capped.max_words_per_hypothesis = 2;
        let rows = [(0, 0.0, 20.0, 0.9), (1, 20.0, 40.0, 0.9), (2, 40.0, 60.0, 0.9)];
        let (res, _) = run_single_final(capped, asr_rows(&rows));
        assert!(matches!(res, Err(AiError::InvalidModelOutput { .. })));

        // Empty token output is a valid "nothing recognized" result, not an error.
        let (res, calls) = run_single_final(cfg, asr_rows(&[]));
        let events = res.unwrap();
        assert_eq!(calls, 1);
        assert!(finals(&events).is_empty());
        assert_eq!(
            vad_events(&events),
            vec![
                VadEvent::SpeechStart { ts_ms: 0 },
                VadEvent::SpeechEnd { ts_ms: 200 },
            ]
        );
    }

    #[test]
    fn host_errors_propagate() {
        let cfg = base_cfg();
        let host = FakeModelHost::new();
        let mut asr = StreamingAsr::with_energy_vad(cfg).unwrap();
        asr.push_pcm16(&host, &speech(200)).unwrap();
        let err = asr.push_pcm16(&host, &silence(300)).unwrap_err();
        assert!(matches!(err, AiError::Backend { .. }));
        // Pipeline is recoverable via reset().
        asr.reset();
        assert!(!asr.is_speaking());
        assert!(asr.push_pcm16(&host, &silence(100)).unwrap().is_empty());
    }

    #[test]
    fn short_bursts_below_min_speech_are_dropped_without_inference() {
        let mut cfg = base_cfg();
        cfg.min_speech_ms = 100;
        let host = FakeModelHost::new();
        let mut asr = StreamingAsr::with_energy_vad(cfg).unwrap();
        let ev1 = asr.push_pcm16(&host, &speech(40)).unwrap();
        assert_eq!(vad_events(&ev1), vec![VadEvent::SpeechStart { ts_ms: 0 }]);
        let ev2 = asr.push_pcm16(&host, &silence(300)).unwrap();
        assert_eq!(vad_events(&ev2), vec![VadEvent::SpeechEnd { ts_ms: 40 }]);
        assert!(finals(&ev2).is_empty());
        assert_eq!(host.calls().len(), 0);
        assert!(asr.bindable_words().is_empty());
    }

    #[test]
    fn onset_requires_consecutive_voiced_frames_and_handles_pre_roll() {
        let mut cfg = base_cfg();
        cfg.pre_roll_ms = 40; // 2 frames
        let host = FakeModelHost::new();
        host.push_outputs(MODEL_ASR, asr_rows(&[(0, 0.0, 80.0, 0.8)]));
        let mut asr = StreamingAsr::with_energy_vad(cfg).unwrap();
        // 100 ms silence, then a single 20 ms voiced blip (below onset), then silence.
        let ev = asr.push_pcm16(&host, &silence(100)).unwrap();
        assert!(ev.is_empty());
        let ev = asr.push_pcm16(&host, &speech(20)).unwrap();
        assert!(ev.is_empty());
        let ev = asr.push_pcm16(&host, &silence(100)).unwrap();
        assert!(ev.is_empty());
        // Real speech: the stream is at 220 ms (100 + 20 + 100) and onset is
        // confirmed on the second consecutive voiced frame (still at 220 ms).
        let ev = asr.push_pcm16(&host, &speech(100)).unwrap();
        assert_eq!(vad_events(&ev), vec![VadEvent::SpeechStart { ts_ms: 220 }]);
        // Multi-frame chunks that are not frame-aligned are buffered correctly.
        let mut tail = silence(300);
        tail.extend_from_slice(&[0i16; 7]); // sub-frame remainder
        let ev = asr.push_pcm16(&host, &tail).unwrap();
        let f = finals(&ev);
        assert_eq!(f.len(), 1);
        assert!(matches!(vad_events(&ev)[0], VadEvent::SpeechEnd { ts_ms: 320 }));
        assert_eq!((f[0].segment_start_ms, f[0].segment_end_ms), (220, 320));
        // Pre-roll: buffer starts 40 ms before the voiced start at 220 ms.
        let calls = host.calls();
        let pcm = calls[0].inputs.get("pcm").unwrap();
        // 40 ms pre-roll + 100 ms voiced = 140 ms = 2240 samples.
        assert_eq!(pcm.shape(), &[1, 2_240]);
        assert_eq!(pcm.as_f32().unwrap()[..640].iter().filter(|&&v| v != 0.0).count(), 0);
        // Buffer origin is 180 ms; word [0, 80] => 180..260, start clamped to
        // the first voiced sample at 220 ms.
        assert_eq!(
            f[0].words,
            vec![WordTimestamp { word: "open".into(), start_ms: 220, end_ms: 260, confidence: 0.8 }]
        );
    }

    #[test]
    fn max_segment_bound_force_cuts_and_continues() {
        let mut cfg = base_cfg();
        cfg.max_segment_ms = 200;
        cfg.min_speech_ms = 60;
        let host = FakeModelHost::new();
        for _ in 0..3 {
            host.push_outputs(MODEL_ASR, asr_rows(&[(0, 10.0, 50.0, 0.9)]));
        }
        let mut asr = StreamingAsr::with_energy_vad(cfg).unwrap();
        let ev = asr.push_pcm16(&host, &speech(500)).unwrap();
        // 25 voiced frames of 20 ms: the span bound is measured from each
        // segment's first voiced frame, so cuts land at 200 ms (frames 0..9),
        // 380 ms (frames 9..18, reusing the cut frame) and 500 ms via flush.
        let kinds: Vec<String> = ev
            .iter()
            .map(|e| match e {
                AsrEvent::Vad(VadEvent::SpeechStart { ts_ms }) => format!("start@{ts_ms}"),
                AsrEvent::Vad(VadEvent::SpeechEnd { ts_ms }) => format!("end@{ts_ms}"),
                AsrEvent::Partial(_) => "partial".to_string(),
                AsrEvent::Final(h) => format!("final#{}({}..{})", h.utterance_id, h.segment_start_ms, h.segment_end_ms),
            })
            .collect();
        assert_eq!(
            kinds,
            vec![
                "start@0", "final#1(0..200)", "end@200",
                "start@180", "final#2(180..380)", "end@380",
                "start@360",
            ]
        );
        assert_eq!(host.calls().len(), 2);
        assert!(asr.is_speaking());

        let f = finals(&ev);
        assert_eq!(f[0].words[0].start_ms, 10);
        assert_eq!(f[0].words[0].end_ms, 50);
        // Segment 2's audio origin is its first voiced frame at 180 ms.
        assert_eq!(f[1].words[0].start_ms, 190);
        assert_eq!(f[1].words[0].end_ms, 230);

        // End of audio: flush closes the third segment (opened at 360 ms) at 500 ms.
        let ev_flush = asr.flush(&host).unwrap();
        assert_eq!(
            vad_events(&ev_flush),
            vec![VadEvent::SpeechEnd { ts_ms: 500 }]
        );
        let f3 = finals(&ev_flush);
        assert_eq!(f3.len(), 1);
        assert_eq!((f3[0].utterance_id, f3[0].segment_start_ms, f3[0].segment_end_ms), (3, 360, 500));
        assert_eq!((f3[0].words[0].start_ms, f3[0].words[0].end_ms), (370, 410));
        assert_eq!(host.calls().len(), 3);
        assert!(!asr.is_speaking());

        // Bindable words across the three utterances stay monotonic.
        let bw = asr.bindable_words();
        assert_eq!(bw.len(), 3);
        for pair in bw.windows(2) {
            assert!(pair[0].end_ms <= pair[1].start_ms);
            assert!(pair[0].spoken_ts_ms <= pair[1].spoken_ts_ms);
        }
        assert_eq!(asr.next_utterance_id, 3);
    }

    #[test]
    fn flush_finalizes_open_segment_at_last_voiced_sample() {
        let cfg = base_cfg();
        let host = FakeModelHost::new();
        host.push_outputs(MODEL_ASR, asr_rows(&[(3, 0.0, 140.0, 0.75)]));
        let mut asr = StreamingAsr::with_energy_vad(cfg).unwrap();
        let ev = asr.push_pcm16(&host, &speech(200)).unwrap();
        assert!(ev.iter().all(|e| matches!(e, AsrEvent::Vad(VadEvent::SpeechStart { .. }))));
        let ev = asr.flush(&host).unwrap();
        assert_eq!(vad_events(&ev), vec![VadEvent::SpeechEnd { ts_ms: 200 }]);
        let f = finals(&ev);
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].text, "please");
        assert_eq!((f[0].words[0].start_ms, f[0].words[0].end_ms), (0, 140));
        // Idempotent second flush.
        assert!(asr.flush(&host).unwrap().is_empty());
        assert_eq!(host.calls().len(), 1);
        assert_eq!(asr.bindable_words().len(), 1);
        assert_eq!(asr.bindable_words()[0].spoken_ts_ms, 70);
    }

    #[test]
    fn bindable_buffer_is_bounded_oldest_first() {
        let mut cfg = base_cfg();
        cfg.max_bindable_words = 3;
        cfg.max_words_per_hypothesis = 8;
        let host = FakeModelHost::new();
        // Utterance 1: words "save","it"; utterance 2: words "open","the".
        host.push_outputs(MODEL_ASR, asr_rows(&[(4, 0.0, 40.0, 0.8), (5, 50.0, 90.0, 0.8)]));
        host.push_outputs(MODEL_ASR, asr_rows(&[(0, 0.0, 40.0, 0.9), (1, 50.0, 90.0, 0.9)]));
        let mut asr = StreamingAsr::with_energy_vad(cfg).unwrap();
        for _ in 0..2 {
            let ev = asr.push_pcm16(&host, &speech(120)).unwrap();
            assert!(partials(&ev).is_empty());
            let ev = asr.push_pcm16(&host, &silence(300)).unwrap();
            assert_eq!(finals(&ev).len(), 1);
        }
        let bw = asr.bindable_words();
        assert_eq!(bw.len(), 3);
        assert_eq!(
            bw.iter().map(|w| (w.utterance_id, w.word.as_str())).collect::<Vec<_>>(),
            vec![(1, "it"), (2, "open"), (2, "the")]
        );
        assert_eq!(asr.last_final().unwrap().utterance_id, 2);
        // Second utterance starts right after the first 120 ms + 300 ms silence.
        assert_eq!(asr.last_final().unwrap().segment_start_ms, 420);
    }

    #[test]
    fn utterance_word_maps_to_runtime_attention_signal() {
        let w = UtteranceWord {
            utterance_id: 1,
            word: "file".into(),
            start_ms: 100,
            end_ms: 300,
            spoken_ts_ms: UtteranceWord::midpoint_ms(100, 300),
            confidence: 0.9,
            is_final: true,
        };
        assert_eq!(w.spoken_ts_ms, 200);
        let json = w.to_attention_signal_json();
        assert_eq!(json["kind"], "utterance");
        assert_eq!(json["phrase"], "file");
        assert_eq!(json["spokenTs"], 200);
        assert_eq!(UtteranceWord::midpoint_ms(0, 101), 50);
        assert_eq!(UtteranceWord::midpoint_ms(50, 50), 50);
        assert_eq!(UtteranceWord::midpoint_ms(10, 4), 10);
        // Serialized record carries the snake_case fields used by the bridge.
        let value = serde_json::to_value(&w).unwrap();
        assert_eq!(value["spoken_ts_ms"], 200);
        assert_eq!(value["is_final"], true);
    }

    #[test]
    fn reset_clears_state_but_keeps_utterance_ids_monotonic() {
        let cfg = base_cfg();
        let host = FakeModelHost::new();
        host.push_outputs(MODEL_ASR, asr_rows(&[(0, 0.0, 60.0, 0.9)]));
        host.push_outputs(MODEL_ASR, asr_rows(&[(0, 0.0, 60.0, 0.9)]));
        let mut asr = StreamingAsr::with_energy_vad(cfg).unwrap();
        asr.push_pcm16(&host, &speech(100)).unwrap();
        asr.push_pcm16(&host, &silence(300)).unwrap();
        assert_eq!(asr.bindable_words().len(), 1);
        asr.reset();
        assert!(asr.bindable_words().is_empty());
        assert!(asr.last_final().is_none());
        assert!(!asr.is_speaking());
        // Fresh stream: timestamps restart from 0, utterance id continues at 2.
        let ev = asr.push_pcm16(&host, &speech(100)).unwrap();
        assert_eq!(vad_events(&ev), vec![VadEvent::SpeechStart { ts_ms: 0 }]);
        let ev = asr.push_pcm16(&host, &silence(300)).unwrap();
        let f = finals(&ev);
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].utterance_id, 2);
        assert_eq!(asr.bindable_words()[0].utterance_id, 2);
    }
}
