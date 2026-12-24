use libloading::Library;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::ffi::{c_char, c_float, c_int, CStr, CString};
use std::path::{Path, PathBuf};
use super::onnx::*;



#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AsrWordEvent {
    pub text: String,
    /// `deictic` events are word-level attention triggers; `transcript` carries the final
    /// utterance text so an external model can understand the command around the deictic word.
    #[serde(default = "default_asr_event_kind")]
    pub kind: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub is_final: bool,
    /// Wall-clock emission time after local decode. `end_to_emit_ms` is signed because
    /// streaming decode can emit a word slightly before the conservative next-token onset
    /// used as its end timestamp; negative means the event led the nominal word end.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emitted_ts_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_to_emit_ms: Option<i64>,
    /// Local decode/finalization overhead measured from the VAD utterance boundary.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vad_end_to_emit_ms: Option<i64>,
}

pub(crate) fn default_asr_event_kind() -> String {
    "deictic".into()
}

pub fn is_deictic_word(text: &str) -> bool {
    matches!(
        text.trim().to_ascii_lowercase().replace(' ', "").as_str(),
        "this"
            | "that"
            | "here"
            | "there"
            | "it"
            | "thisone"
            | "thatone"
            | "middleone"
            | "这个"
            | "那个"
            | "这里"
            | "那里"
            | "这"
            | "那"
            | "中间那个"
            | "中间这个"
            | "左边那个"
            | "右边那个"
            | "上面那个"
            | "下面那个"
    )
}

pub(crate) fn clean_token(token: &str) -> String {
    token.replace('▁', " ").trim().to_string()
}

/// True when a candidate phrase is a whole SentencePiece word, not a substring of a
/// longer ASCII word (issue #107). A match must start at a `▁` word boundary (checked
/// by the caller) and end before a continuation piece — the next piece starts with an
/// ASCII alphanumeric character and has no `▁` marker. CJK pieces carry no marker, so
/// the end-boundary rule applies only to matches that contain ASCII letters.
fn ends_on_word_boundary(tokens: &[String], end: usize, text: &str) -> bool {
    if !text.chars().any(|c| c.is_ascii_alphabetic()) {
        return true;
    }
    match tokens.get(end + 1).map(String::as_str) {
        None => true,
        Some(next) => {
            next.starts_with('▁')
                || !next
                    .chars()
                    .next()
                    .is_some_and(|c| c.is_ascii_alphanumeric())
        }
    }
}

/// Extracts deictic phrases from sherpa token streams. This intentionally scans short token
/// windows because BPE/CJK tokenization does not map one-to-one to spoken deictic words.
pub fn extract_deictic_events(
    tokens: &[String],
    timestamps: &[f32],
    is_final: bool,
) -> Vec<AsrWordEvent> {
    extract_deictic_events_with_offset(tokens, timestamps, is_final, 0)
}

/// `global_offset` is the absolute token index of `tokens[0]` in the full utterance
/// stream. Streaming decode passes an overlap slice, so the ▁ word-boundary guard must
/// use the absolute index: a continuation token at slice index 0 is still a
/// continuation of the previous word (issue #89 P1).
pub fn extract_deictic_events_with_offset(
    tokens: &[String],
    timestamps: &[f32],
    is_final: bool,
    global_offset: usize,
) -> Vec<AsrWordEvent> {
    let mut events = Vec::new();
    let mut occupied_until = 0usize;
    for start in 0..tokens.len() {
        if start < occupied_until {
            continue;
        }
        // SentencePiece word boundary (issue #89 P1): pieces not prefixed with
        // ▁ are CONTINUATIONS of the previous word — starting a scan there
        // matches substrings inside larger English words (false deictic
        // triggers). CJK pieces carry no such marker, so the guard only applies
        // to ASCII word pieces after the first token.
        if start + global_offset > 0 {
            let piece = tokens.get(start).map(String::as_str).unwrap_or("");
            let ascii_piece = piece.chars().any(|c| c.is_ascii_alphabetic());
            if ascii_piece && !piece.starts_with('▁') {
                continue;
            }
        }
        let mut phrase = String::new();
        let mut matched: Option<(String, usize)> = None;
        for (end, token) in tokens
            .iter()
            .enumerate()
            .take((start + 4).min(tokens.len()))
            .skip(start)
        {
            let part = clean_token(token);
            if part.is_empty() {
                continue;
            }
            if !phrase.is_empty()
                && phrase
                    .chars()
                    .last()
                    .is_some_and(|c| c.is_ascii_alphanumeric())
            {
                phrase.push(' ');
            }
            phrase.push_str(&part);
            let compact = phrase.replace(' ', "");
            let spaced = phrase.trim().to_string();
            if is_deictic_word(&compact) && ends_on_word_boundary(tokens, end, &compact) {
                matched = Some((compact, end));
            } else if is_deictic_word(&spaced) && ends_on_word_boundary(tokens, end, &spaced) {
                matched = Some((spaced, end));
            }
        }
        if let Some((text, end)) = matched {
            let start_sec = timestamps.get(start).copied().unwrap_or_default();
            // sherpa exposes token onset times. A matched word therefore ends at the next
            // token onset; the final token receives a conservative 200ms duration so the
            // Eye-Voice Span resolver does not collapse every word to its onset instant.
            let end_sec = timestamps.get(end + 1).copied().unwrap_or(start_sec + 0.2);
            events.push(AsrWordEvent {
                text,
                kind: "deictic".into(),
                start_ms: (start_sec * 1000.0).max(0.0) as u64,
                end_ms: (end_sec * 1000.0).max(0.0) as u64,
                is_final,
                emitted_ts_ms: None,
                end_to_emit_ms: None,
                vad_end_to_emit_ms: None,
            });
            occupied_until = end + 1;
        }
    }
    events
}

#[repr(C)]
#[derive(Copy, Clone)]
pub(crate) struct SysOnlineTransducerModelConfig {
    pub(crate) encoder: *const c_char,
    pub(crate) decoder: *const c_char,
    pub(crate) joiner: *const c_char,
}

#[repr(C)]
#[derive(Copy, Clone)]
pub(crate) struct SysOnlineParaformerModelConfig {
    pub(crate) encoder: *const c_char,
    pub(crate) decoder: *const c_char,
}

#[repr(C)]
#[derive(Copy, Clone)]
pub(crate) struct SysOnlineZipformer2CtcModelConfig {
    pub(crate) model: *const c_char,
}

#[repr(C)]
#[derive(Copy, Clone)]
pub(crate) struct SysOnlineNemoCtcModelConfig {
    pub(crate) model: *const c_char,
}

#[repr(C)]
#[derive(Copy, Clone)]
pub(crate) struct SysOnlineToneCtcModelConfig {
    pub(crate) model: *const c_char,
}

#[repr(C)]
#[derive(Copy, Clone)]
pub(crate) struct SysKaldiModelConfig {
    pub(crate) model_dir: *const c_char,
}

#[repr(C)]
#[derive(Copy, Clone)]
pub(crate) struct SysOnlineModelConfigV1 {
    pub(crate) transducer: SysOnlineTransducerModelConfig,
    pub(crate) paraformer: SysOnlineParaformerModelConfig,
    pub(crate) zipformer2_ctc: SysOnlineZipformer2CtcModelConfig,
    pub(crate) tokens: *const c_char,
    pub(crate) num_threads: c_int,
    pub(crate) provider: *const c_char,
    pub(crate) debug: c_int,
    pub(crate) model_type: *const c_char,
    pub(crate) modeling_unit: *const c_char,
    pub(crate) bpe_vocab: *const c_char,
    pub(crate) tokens_buf: *const u8,
    pub(crate) tokens_buf_size: c_int,
    pub(crate) nemo_ctc: SysOnlineNemoCtcModelConfig,
    pub(crate) t_one_ctc: SysOnlineToneCtcModelConfig,
}

#[repr(C)]
#[derive(Copy, Clone)]
pub(crate) struct SysOnlineModelConfigV2 {
    pub(crate) transducer: SysOnlineTransducerModelConfig,
    pub(crate) paraformer: SysOnlineParaformerModelConfig,
    pub(crate) zipformer2_ctc: SysOnlineZipformer2CtcModelConfig,
    pub(crate) tokens: *const c_char,
    pub(crate) num_threads: c_int,
    pub(crate) provider: *const c_char,
    pub(crate) debug: c_int,
    pub(crate) model_type: *const c_char,
    pub(crate) modeling_unit: *const c_char,
    pub(crate) bpe_vocab: *const c_char,
    pub(crate) tokens_buf: *const u8,
    pub(crate) tokens_buf_size: c_int,
    pub(crate) nemo_ctc: SysOnlineNemoCtcModelConfig,
    pub(crate) t_one_ctc: SysOnlineToneCtcModelConfig,
    pub(crate) kaldi: SysKaldiModelConfig,
}

#[repr(C)]
#[derive(Copy, Clone)]
pub(crate) struct SysFeatureConfig {
    pub(crate) sample_rate: c_int,
    pub(crate) feature_dim: c_int,
}

#[repr(C)]
#[derive(Copy, Clone)]
pub(crate) struct SysOnlineCtcFstDecoderConfig {
    pub(crate) graph: *const c_char,
    pub(crate) max_active: c_int,
}

#[repr(C)]
#[derive(Copy, Clone)]
pub(crate) struct SysHomophoneReplacerConfig {
    pub(crate) dict_dir: *const c_char,
    pub(crate) lexicon: *const c_char,
    pub(crate) rule_fsts: *const c_char,
}

#[repr(C)]
#[derive(Copy, Clone)]
pub(crate) struct SysOnlineRecognizerConfigV1 {
    pub(crate) feat_config: SysFeatureConfig,
    pub(crate) model_config: SysOnlineModelConfigV1,
    pub(crate) decoding_method: *const c_char,
    pub(crate) max_active_paths: c_int,
    pub(crate) enable_endpoint: c_int,
    pub(crate) rule1_min_trailing_silence: c_float,
    pub(crate) rule2_min_trailing_silence: c_float,
    pub(crate) rule3_min_utterance_length: c_float,
    pub(crate) hotwords_file: *const c_char,
    pub(crate) hotwords_score: c_float,
    pub(crate) ctc_fst_decoder_config: SysOnlineCtcFstDecoderConfig,
    pub(crate) rule_fsts: *const c_char,
    pub(crate) rule_fars: *const c_char,
    pub(crate) blank_penalty: c_float,
    pub(crate) hotwords_buf: *const u8,
    pub(crate) hotwords_buf_size: c_int,
    pub(crate) hr: SysHomophoneReplacerConfig,
}

#[repr(C)]
#[derive(Copy, Clone)]
pub(crate) struct SysOnlineRecognizerConfigV2 {
    pub(crate) feat_config: SysFeatureConfig,
    pub(crate) model_config: SysOnlineModelConfigV2,
    pub(crate) decoding_method: *const c_char,
    pub(crate) max_active_paths: c_int,
    pub(crate) enable_endpoint: c_int,
    pub(crate) rule1_min_trailing_silence: c_float,
    pub(crate) rule2_min_trailing_silence: c_float,
    pub(crate) rule3_min_utterance_length: c_float,
    pub(crate) hotwords_file: *const c_char,
    pub(crate) hotwords_score: c_float,
    pub(crate) ctc_fst_decoder_config: SysOnlineCtcFstDecoderConfig,
    pub(crate) rule_fsts: *const c_char,
    pub(crate) rule_fars: *const c_char,
    pub(crate) blank_penalty: c_float,
    pub(crate) hotwords_buf: *const u8,
    pub(crate) hotwords_buf_size: c_int,
    pub(crate) hr: SysHomophoneReplacerConfig,
}

#[repr(C)]
#[derive(Copy, Clone)]
pub(crate) struct SysSileroVadModelConfig {
    pub(crate) model: *const c_char,
    pub(crate) threshold: c_float,
    pub(crate) min_silence_duration: c_float,
    pub(crate) min_speech_duration: c_float,
    pub(crate) window_size: c_int,
    pub(crate) max_speech_duration: c_float,
}

#[repr(C)]
#[derive(Copy, Clone)]
pub(crate) struct SysTenVadModelConfig {
    pub(crate) model: *const c_char,
    pub(crate) threshold: c_float,
    pub(crate) min_silence_duration: c_float,
    pub(crate) min_speech_duration: c_float,
    pub(crate) window_size: c_int,
    pub(crate) max_speech_duration: c_float,
}

#[repr(C)]
#[derive(Copy, Clone)]
pub(crate) struct SysVadModelConfig {
    pub(crate) silero_vad: SysSileroVadModelConfig,
    pub(crate) sample_rate: c_int,
    pub(crate) num_threads: c_int,
    pub(crate) provider: *const c_char,
    pub(crate) debug: c_int,
    pub(crate) ten_vad: SysTenVadModelConfig,
}

#[repr(C)]
#[derive(Copy, Clone)]
pub(crate) struct SysSpeechSegment {
    // sherpa-onnx c-api declares `int32_t start`: the trailing 4 bytes before the
    // 8-byte-aligned samples pointer are uninitialized padding. Declaring this field i64
    // swallowed that padding into the value's high bits, producing garbage-large segment
    // starts and the observed multiply-overflow panic in drain_segments.
    pub(crate) start: c_int,
    pub(crate) samples: *mut f32,
    pub(crate) n: c_int,
}

pub(crate) enum SysOnlineRecognizer {}
pub(crate) enum SysOnlineStream {}
pub(crate) enum SysVoiceActivityDetector {}

type CreateRecognizer = unsafe extern "C" fn(*const std::ffi::c_void) -> *const SysOnlineRecognizer;
type DestroyRecognizer = unsafe extern "C" fn(*const SysOnlineRecognizer);
type CreateStream = unsafe extern "C" fn(*const SysOnlineRecognizer) -> *const SysOnlineStream;
type DestroyStream = unsafe extern "C" fn(*const SysOnlineStream);
type AcceptWaveform = unsafe extern "C" fn(*const SysOnlineStream, c_int, *const f32, c_int);
type IsReady = unsafe extern "C" fn(*const SysOnlineRecognizer, *const SysOnlineStream) -> c_int;
type Decode = unsafe extern "C" fn(*const SysOnlineRecognizer, *const SysOnlineStream);
type GetResultJson =
    unsafe extern "C" fn(*const SysOnlineRecognizer, *const SysOnlineStream) -> *const c_char;
type DestroyResultJson = unsafe extern "C" fn(*const c_char);
type InputFinished = unsafe extern "C" fn(*const SysOnlineStream);
type IsEndpoint = unsafe extern "C" fn(*const SysOnlineRecognizer, *const SysOnlineStream) -> c_int;
type ResetStream = unsafe extern "C" fn(*const SysOnlineRecognizer, *const SysOnlineStream);
type GetVersionString = unsafe extern "C" fn() -> *const c_char;
type CreateVoiceActivityDetector =
    unsafe extern "C" fn(*const SysVadModelConfig, c_float) -> *const SysVoiceActivityDetector;
type DestroyVoiceActivityDetector = unsafe extern "C" fn(*const SysVoiceActivityDetector);
type VadAcceptWaveform = unsafe extern "C" fn(*const SysVoiceActivityDetector, *const f32, c_int);
type VadEmpty = unsafe extern "C" fn(*const SysVoiceActivityDetector) -> c_int;
type VadDetected = unsafe extern "C" fn(*const SysVoiceActivityDetector) -> c_int;
type VadPop = unsafe extern "C" fn(*const SysVoiceActivityDetector);
type VadClear = unsafe extern "C" fn(*const SysVoiceActivityDetector);
type VadFront = unsafe extern "C" fn(*const SysVoiceActivityDetector) -> *const SysSpeechSegment;
type DestroySpeechSegment = unsafe extern "C" fn(*const SysSpeechSegment);
type VadReset = unsafe extern "C" fn(*const SysVoiceActivityDetector);
type VadFlush = unsafe extern "C" fn(*const SysVoiceActivityDetector);

pub struct SherpaApi {
    pub(crate) _library: Library,
    pub(crate) create_recognizer: CreateRecognizer,
    pub(crate) destroy_recognizer: DestroyRecognizer,
    pub(crate) create_stream: CreateStream,
    pub(crate) destroy_stream: DestroyStream,
    pub(crate) accept_waveform: AcceptWaveform,
    pub(crate) is_ready: IsReady,
    pub(crate) decode: Decode,
    pub(crate) get_result_json: GetResultJson,
    pub(crate) destroy_result_json: DestroyResultJson,
    pub(crate) input_finished: InputFinished,
    pub(crate) is_endpoint: IsEndpoint,
    pub(crate) reset_stream: ResetStream,
    pub(crate) get_version_string: Option<GetVersionString>,
    pub(crate) get_onnxruntime_version_string: Option<GetVersionString>,
    pub(crate) create_vad: Option<CreateVoiceActivityDetector>,
    pub(crate) destroy_vad: Option<DestroyVoiceActivityDetector>,
    pub(crate) vad_accept_waveform: Option<VadAcceptWaveform>,
    pub(crate) vad_empty: Option<VadEmpty>,
    pub(crate) vad_detected: Option<VadDetected>,
    pub(crate) vad_pop: Option<VadPop>,
    pub(crate) vad_clear: Option<VadClear>,
    pub(crate) vad_front: Option<VadFront>,
    pub(crate) destroy_speech_segment: Option<DestroySpeechSegment>,
    pub(crate) vad_reset: Option<VadReset>,
    pub(crate) vad_flush: Option<VadFlush>,
}

impl SherpaApi {
    pub fn version(&self) -> Option<String> {
        self.get_version_string.and_then(|version| unsafe {
            let ptr = version();
            (!ptr.is_null()).then(|| CStr::from_ptr(ptr).to_string_lossy().into_owned())
        })
    }

    pub fn onnxruntime_version(&self) -> Option<String> {
        self.get_onnxruntime_version_string
            .and_then(|version| unsafe {
                let ptr = version();
                (!ptr.is_null()).then(|| CStr::from_ptr(ptr).to_string_lossy().into_owned())
            })
    }

    pub(crate) fn load(path: impl AsRef<Path>) -> AiResult<Self> {
        let path = path.as_ref();
        let library = unsafe { Library::new(path) }
            .map_err(|err| AiError::Sherpa(format!("failed to load {}: {err}", path.display())))?;
        macro_rules! symbol {
            ($name:literal, $ty:ty) => {{
                let symbol: libloading::Symbol<'_, $ty> =
                    unsafe { library.get($name) }.map_err(|err| {
                        AiError::Sherpa(format!(
                            "missing sherpa-onnx symbol {}: {err}",
                            String::from_utf8_lossy($name)
                        ))
                    })?;
                *symbol
            }};
        }
        Ok(Self {
            create_recognizer: symbol!(b"SherpaOnnxCreateOnlineRecognizer\0", CreateRecognizer),
            destroy_recognizer: symbol!(b"SherpaOnnxDestroyOnlineRecognizer\0", DestroyRecognizer),
            create_stream: symbol!(b"SherpaOnnxCreateOnlineStream\0", CreateStream),
            destroy_stream: symbol!(b"SherpaOnnxDestroyOnlineStream\0", DestroyStream),
            accept_waveform: symbol!(b"SherpaOnnxOnlineStreamAcceptWaveform\0", AcceptWaveform),
            is_ready: symbol!(b"SherpaOnnxIsOnlineStreamReady\0", IsReady),
            decode: symbol!(b"SherpaOnnxDecodeOnlineStream\0", Decode),
            get_result_json: symbol!(b"SherpaOnnxGetOnlineStreamResultAsJson\0", GetResultJson),
            destroy_result_json: symbol!(
                b"SherpaOnnxDestroyOnlineStreamResultJson\0",
                DestroyResultJson
            ),
            input_finished: symbol!(b"SherpaOnnxOnlineStreamInputFinished\0", InputFinished),
            is_endpoint: symbol!(b"SherpaOnnxOnlineStreamIsEndpoint\0", IsEndpoint),
            reset_stream: symbol!(b"SherpaOnnxOnlineStreamReset\0", ResetStream),
            get_version_string: unsafe {
                library.get::<GetVersionString>(b"SherpaOnnxGetVersionStr\0")
            }
            .ok()
            .map(|symbol| *symbol),
            get_onnxruntime_version_string: unsafe {
                library.get::<GetVersionString>(b"SherpaOnnxGetOnnxruntimeVersionStr\0")
            }
            .ok()
            .map(|symbol| *symbol),
            create_vad: unsafe {
                library
                    .get::<CreateVoiceActivityDetector>(b"SherpaOnnxCreateVoiceActivityDetector\0")
            }
            .ok()
            .map(|symbol| *symbol),
            destroy_vad: unsafe {
                library.get::<DestroyVoiceActivityDetector>(
                    b"SherpaOnnxDestroyVoiceActivityDetector\0",
                )
            }
            .ok()
            .map(|symbol| *symbol),
            vad_accept_waveform: unsafe {
                library.get::<VadAcceptWaveform>(b"SherpaOnnxVoiceActivityDetectorAcceptWaveform\0")
            }
            .ok()
            .map(|symbol| *symbol),
            vad_empty: unsafe {
                library.get::<VadEmpty>(b"SherpaOnnxVoiceActivityDetectorEmpty\0")
            }
            .ok()
            .map(|symbol| *symbol),
            vad_detected: unsafe {
                library.get::<VadDetected>(b"SherpaOnnxVoiceActivityDetectorDetected\0")
            }
            .ok()
            .map(|symbol| *symbol),
            vad_pop: unsafe { library.get::<VadPop>(b"SherpaOnnxVoiceActivityDetectorPop\0") }
                .ok()
                .map(|symbol| *symbol),
            vad_clear: unsafe {
                library.get::<VadClear>(b"SherpaOnnxVoiceActivityDetectorClear\0")
            }
            .ok()
            .map(|symbol| *symbol),
            vad_front: unsafe {
                library.get::<VadFront>(b"SherpaOnnxVoiceActivityDetectorFront\0")
            }
            .ok()
            .map(|symbol| *symbol),
            destroy_speech_segment: unsafe {
                library.get::<DestroySpeechSegment>(b"SherpaOnnxDestroySpeechSegment\0")
            }
            .ok()
            .map(|symbol| *symbol),
            vad_reset: unsafe {
                library.get::<VadReset>(b"SherpaOnnxVoiceActivityDetectorReset\0")
            }
            .ok()
            .map(|symbol| *symbol),
            vad_flush: unsafe {
                library.get::<VadFlush>(b"SherpaOnnxVoiceActivityDetectorFlush\0")
            }
            .ok()
            .map(|symbol| *symbol),
            _library: library,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SherpaAsrConfig {
    /// Path to `sherpa-onnx-c-api.dll` (Windows) or the equivalent shared library.
    pub library_path: PathBuf,
    pub encoder_path: PathBuf,
    pub decoder_path: PathBuf,
    pub joiner_path: PathBuf,
    pub tokens_path: PathBuf,
    pub sample_rate: i32,
    /// sherpa-onnx provider string. Use `directml` when the shared ONNX Runtime build supports it.
    pub provider: String,
    pub enable_endpoint: bool,
}

impl Default for SherpaAsrConfig {
    fn default() -> Self {
        Self {
            library_path: PathBuf::from("sherpa-onnx-c-api.dll"),
            encoder_path: PathBuf::from("encoder.onnx"),
            decoder_path: PathBuf::from("decoder.onnx"),
            joiner_path: PathBuf::from("joiner.onnx"),
            tokens_path: PathBuf::from("tokens.txt"),
            sample_rate: 16_000,
            provider: "directml".into(),
            enable_endpoint: true,
        }
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct SherpaResultJson {
    #[serde(default)]
    pub(crate) text: String,
    #[serde(default)]
    pub(crate) tokens: Vec<String>,
    #[serde(default)]
    pub(crate) timestamps: Option<Vec<f32>>,
    #[serde(default)]
    pub(crate) is_final: bool,
}

/// Streaming sherpa-onnx ASR session. Audio is pushed in small chunks; every call decodes all
/// currently available frames and returns newly observed deictic word events with token timing.
pub struct SherpaStreamingAsr {
    pub(crate) api: &'static SherpaApi,
    pub(crate) recognizer: *const SysOnlineRecognizer,
    pub(crate) stream: *const SysOnlineStream,
    pub(crate) sample_rate: i32,
    pub(crate) emitted_token_cursor: usize,
    pub(crate) emitted_event_keys: HashSet<(String, String, u64, u64)>,
}

impl SherpaStreamingAsr {
    pub fn create(api: &'static SherpaApi, config: &SherpaAsrConfig) -> AiResult<Self> {
        for path in [
            &config.encoder_path,
            &config.decoder_path,
            &config.joiner_path,
            &config.tokens_path,
        ] {
            if !path.is_file() {
                return Err(AiError::InvalidConfig(format!(
                    "sherpa model file does not exist: {}",
                    path.display()
                )));
            }
        }
        let mut strings = Vec::new();
        let c = |value: &str, strings: &mut Vec<CString>| -> AiResult<*const c_char> {
            strings.push(
                CString::new(value)
                    .map_err(|_| AiError::InvalidConfig("path contains NUL byte".into()))?,
            );
            Ok(strings.last().unwrap().as_ptr())
        };
        let encoder = c(&config.encoder_path.to_string_lossy(), &mut strings)?;
        let decoder = c(&config.decoder_path.to_string_lossy(), &mut strings)?;
        let joiner = c(&config.joiner_path.to_string_lossy(), &mut strings)?;
        let tokens = c(&config.tokens_path.to_string_lossy(), &mut strings)?;
        let provider = c(&config.provider, &mut strings)?;
        let decoding_method = c("greedy_search", &mut strings)?;
        let null = std::ptr::null();
        let feat_config = SysFeatureConfig {
            sample_rate: config.sample_rate,
            feature_dim: 80,
        };
        let ctc_fst_decoder_config = SysOnlineCtcFstDecoderConfig {
            graph: null,
            max_active: 4,
        };
        let hr = SysHomophoneReplacerConfig {
            dict_dir: null,
            lexicon: null,
            rule_fsts: null,
        };
        let transducer = SysOnlineTransducerModelConfig {
            encoder,
            decoder,
            joiner,
        };
        let paraformer = SysOnlineParaformerModelConfig {
            encoder: null,
            decoder: null,
        };
        let zipformer2_ctc = SysOnlineZipformer2CtcModelConfig { model: null };
        let nemo_ctc = SysOnlineNemoCtcModelConfig { model: null };
        let t_one_ctc = SysOnlineToneCtcModelConfig { model: null };
        let major_version = api
            .version()
            .and_then(|version| version.split('.').next()?.parse::<u32>().ok());
        let recognizer = if major_version == Some(1) {
            let sys_config = SysOnlineRecognizerConfigV1 {
                feat_config,
                model_config: SysOnlineModelConfigV1 {
                    transducer,
                    paraformer,
                    zipformer2_ctc,
                    tokens,
                    num_threads: 1,
                    provider,
                    debug: 0,
                    model_type: null,
                    modeling_unit: null,
                    bpe_vocab: null,
                    tokens_buf: std::ptr::null(),
                    tokens_buf_size: 0,
                    nemo_ctc,
                    t_one_ctc,
                },
                decoding_method,
                max_active_paths: 0,
                enable_endpoint: config.enable_endpoint as c_int,
                rule1_min_trailing_silence: 2.4,
                rule2_min_trailing_silence: 1.2,
                rule3_min_utterance_length: 20.0,
                hotwords_file: null,
                hotwords_score: 0.0,
                ctc_fst_decoder_config,
                rule_fsts: null,
                rule_fars: null,
                blank_penalty: 0.0,
                hotwords_buf: std::ptr::null(),
                hotwords_buf_size: 0,
                hr,
            };
            unsafe { (api.create_recognizer)(&sys_config as *const _ as *const std::ffi::c_void) }
        } else {
            let sys_config = SysOnlineRecognizerConfigV2 {
                feat_config,
                model_config: SysOnlineModelConfigV2 {
                    transducer,
                    paraformer,
                    zipformer2_ctc,
                    tokens,
                    num_threads: 1,
                    provider,
                    debug: 0,
                    model_type: null,
                    modeling_unit: null,
                    bpe_vocab: null,
                    tokens_buf: std::ptr::null(),
                    tokens_buf_size: 0,
                    nemo_ctc,
                    t_one_ctc,
                    kaldi: SysKaldiModelConfig { model_dir: null },
                },
                decoding_method,
                max_active_paths: 0,
                enable_endpoint: config.enable_endpoint as c_int,
                rule1_min_trailing_silence: 2.4,
                rule2_min_trailing_silence: 1.2,
                rule3_min_utterance_length: 20.0,
                hotwords_file: null,
                hotwords_score: 0.0,
                ctc_fst_decoder_config,
                rule_fsts: null,
                rule_fars: null,
                blank_penalty: 0.0,
                hotwords_buf: std::ptr::null(),
                hotwords_buf_size: 0,
                hr,
            };
            unsafe { (api.create_recognizer)(&sys_config as *const _ as *const std::ffi::c_void) }
        };
        if recognizer.is_null() {
            return Err(AiError::Sherpa(
                "SherpaOnnxCreateOnlineRecognizer returned null".into(),
            ));
        }
        let stream = unsafe { (api.create_stream)(recognizer) };
        if stream.is_null() {
            unsafe { (api.destroy_recognizer)(recognizer) };
            return Err(AiError::Sherpa(
                "SherpaOnnxCreateOnlineStream returned null".into(),
            ));
        }
        Ok(Self {
            api,
            recognizer,
            stream,
            sample_rate: config.sample_rate,
            emitted_token_cursor: 0,
            emitted_event_keys: HashSet::new(),
        })
    }

    pub fn push_audio(&mut self, samples: &[f32]) -> AiResult<Vec<AsrWordEvent>> {
        unsafe {
            (self.api.accept_waveform)(
                self.stream,
                self.sample_rate,
                samples.as_ptr(),
                samples.len() as c_int,
            )
        };
        while unsafe { (self.api.is_ready)(self.recognizer, self.stream) } != 0 {
            unsafe { (self.api.decode)(self.recognizer, self.stream) };
        }
        let utterance_complete = self.is_endpoint();
        self.current_events(utterance_complete)
    }

    pub fn finish_input(&mut self) -> AiResult<Vec<AsrWordEvent>> {
        unsafe { (self.api.input_finished)(self.stream) };
        while unsafe { (self.api.is_ready)(self.recognizer, self.stream) } != 0 {
            unsafe { (self.api.decode)(self.recognizer, self.stream) };
        }
        self.current_events(true)
    }

    pub fn is_endpoint(&self) -> bool {
        unsafe { (self.api.is_endpoint)(self.recognizer, self.stream) != 0 }
    }

    pub fn reset(&mut self) {
        unsafe { (self.api.reset_stream)(self.recognizer, self.stream) };
        self.emitted_token_cursor = 0;
        self.emitted_event_keys.clear();
    }

    pub(crate) fn current_events(&mut self, utterance_complete: bool) -> AiResult<Vec<AsrWordEvent>> {
        let ptr = unsafe { (self.api.get_result_json)(self.recognizer, self.stream) };
        if ptr.is_null() {
            return Ok(Vec::new());
        }
        let json = unsafe { CStr::from_ptr(ptr) }
            .to_string_lossy()
            .into_owned();
        unsafe { (self.api.destroy_result_json)(ptr) };
        let result: SherpaResultJson = serde_json::from_str(&json)
            .map_err(|err| AiError::Sherpa(format!("invalid recognizer JSON result: {err}")))?;
        let transcript_text = result.text.trim().to_string();
        let timestamps = result.timestamps.unwrap_or_default();
        let total = result.tokens.len().min(timestamps.len());
        let mut events = Vec::new();
        if total > self.emitted_token_cursor {
            // Keep a small overlap so a phrase split across the previous emission boundary is still detected.
            let overlap = 3usize.min(self.emitted_token_cursor);
            let start = self.emitted_token_cursor - overlap;
            events.extend(extract_deictic_events_with_offset(
                &result.tokens[start..total],
                &timestamps[start..total],
                result.is_final,
                start,
            ));
            self.emitted_token_cursor = total;
        }
        if utterance_complete && !transcript_text.is_empty() {
            let start_ms = timestamps
                .first()
                .map(|ts| (ts * 1000.0).max(0.0) as u64)
                .unwrap_or(0);
            let end_ms = timestamps
                .get(total.saturating_sub(1))
                .map(|ts| ((ts + 0.2) * 1000.0).max(0.0) as u64)
                .unwrap_or(start_ms + 200);
            events.push(AsrWordEvent {
                text: transcript_text,
                kind: "transcript".into(),
                start_ms,
                end_ms,
                is_final: true,
                emitted_ts_ms: None,
                end_to_emit_ms: None,
                vad_end_to_emit_ms: None,
            });
        }
        Ok(events
            .into_iter()
            .filter(|event| {
                // Drift-tolerant dedupe (issue #89 P1): streaming re-decodes shift
                // end_ms slightly, so keying on the exact end timestamp re-emitted
                // the same deictic word twice. Token onsets are stable across
                // passes — kind+text+start identifies the event.
                self.emitted_event_keys.insert((
                    event.kind.clone(),
                    event.text.clone(),
                    event.start_ms,
                    0u64,
                ))
            })
            .collect())
    }
}

impl Drop for SherpaStreamingAsr {
    fn drop(&mut self) {
        unsafe {
            (self.api.destroy_stream)(self.stream);
            (self.api.destroy_recognizer)(self.recognizer);
        }
    }
}

/// Loads sherpa-onnx once for the process and caches it in a `OnceLock` (issue #107)
/// instead of leaking each call's `Box` (which re-loaded the DLL on every call). ASR
/// sessions borrow the returned `'static` reference for their lifetime.
pub fn load_sherpa_api(path: impl AsRef<Path>) -> AiResult<&'static SherpaApi> {
    static SHERPA_API: std::sync::OnceLock<SherpaApi> = std::sync::OnceLock::new();
    if let Some(api) = SHERPA_API.get() {
        return Ok(api);
    }
    let loaded = SherpaApi::load(path)?;
    // Another thread may have won the race; keep the first loaded instance and drop ours.
    let _ = SHERPA_API.set(loaded);
    SHERPA_API
        .get()
        .ok_or_else(|| AiError::Sherpa("sherpa-onnx API cache unavailable".into()))
}
