use libloading::Library;
use serde::{Deserialize, Serialize};
use std::collections::{HashSet, VecDeque};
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

/// `SherpaOnnxOnlineRecognizerResult` from sherpa-onnx's `c-api.h`.
///
/// `tokens_arr` is an array of `count` pointers into the contiguous `tokens`
/// block; `timestamps` (when non-NULL) holds `count` parallel entries in
/// seconds. The C API allocates this snapshot; free it with
/// `SherpaOnnxDestroyOnlineRecognizerResult`.
#[repr(C)]
#[derive(Copy, Clone)]
#[allow(dead_code)]
pub(crate) struct SysOnlineRecognizerResult {
    pub(crate) text: *const c_char,
    pub(crate) tokens: *const c_char,
    pub(crate) tokens_arr: *const *const c_char,
    pub(crate) timestamps: *mut c_float,
    pub(crate) count: c_int,
    pub(crate) json: *const c_char,
}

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
type GetOnlineStreamResult = unsafe extern "C" fn(
    *const SysOnlineRecognizer,
    *const SysOnlineStream,
) -> *const SysOnlineRecognizerResult;
type DestroyOnlineRecognizerResult = unsafe extern "C" fn(*const SysOnlineRecognizerResult);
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
    /// Optional direct-result accessors. Older sherpa-onnx DLLs do not export
    /// them; `current_events` then falls back to the JSON API.
    pub(crate) get_online_stream_result: Option<GetOnlineStreamResult>,
    pub(crate) destroy_online_recognizer_result: Option<DestroyOnlineRecognizerResult>,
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
            get_online_stream_result: unsafe {
                library.get::<GetOnlineStreamResult>(b"SherpaOnnxGetOnlineStreamResult\0")
            }
            .ok()
            .map(|symbol| *symbol),
            destroy_online_recognizer_result: unsafe {
                library.get::<DestroyOnlineRecognizerResult>(
                    b"SherpaOnnxDestroyOnlineRecognizerResult\0",
                )
            }
            .ok()
            .map(|symbol| *symbol),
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

type AsrEventKey = (String, String, u64, u64);

/// Cap for the drift-tolerant deictic dedupe set (kind, text, start_ms).
const MAX_EMITTED_EVENT_KEYS: usize = 256;


/// Per-utterance emission state. `emitted_event_key_order` mirrors
/// `emitted_event_keys` so the oldest key can be evicted once the cap is
/// reached; without it a long utterance could grow the set without bound.
/// Endpoint and stream reset clear the dedupe state.
#[derive(Default)]
struct EmissionState {
    emitted_token_cursor: usize,
    emitted_event_keys: HashSet<AsrEventKey>,
    emitted_event_key_order: VecDeque<AsrEventKey>,
}

impl EmissionState {
    fn reset(&mut self) {
        self.emitted_token_cursor = 0;
        self.clear_event_keys();
    }

    fn clear_event_keys(&mut self) {
        self.emitted_event_keys.clear();
        self.emitted_event_key_order.clear();
    }

    /// True when `key` has not been emitted yet (and remembers it); false for
    /// a duplicate. Evicts the oldest key once the cap would be exceeded.
    fn remember(&mut self, key: AsrEventKey) -> bool {
        if self.emitted_event_keys.contains(&key) {
            return false;
        }
        while self.emitted_event_keys.len() >= MAX_EMITTED_EVENT_KEYS {
            let Some(oldest) = self.emitted_event_key_order.pop_front() else {
                self.emitted_event_keys.clear();
                break;
            };
            self.emitted_event_keys.remove(&oldest);
        }
        self.emitted_event_keys.insert(key.clone());
        self.emitted_event_key_order.push_back(key);
        true
    }
}

/// Builds the incremental slice from a parsed JSON result (fallback path for
/// older sherpa-onnx DLLs that do not export the direct result accessors).
fn incremental_slice_from_json(json: &str, cursor: usize) -> AiResult<IncrementalSlice> {
    let result: SherpaResultJson = serde_json::from_str(json)
        .map_err(|err| AiError::Sherpa(format!("invalid recognizer JSON result: {err}")))?;
    let timestamps_all = result.timestamps.unwrap_or_default();
    let total = result.tokens.len().min(timestamps_all.len());
    let start = overlapping_start(cursor, total);
    Ok(IncrementalSlice {
        text: result.text,
        tokens: result.tokens[start..total].to_vec(),
        timestamps: timestamps_all[start..total].to_vec(),
        total,
        first_timestamp: timestamps_all.first().copied(),
        last_timestamp: timestamps_all.get(total.saturating_sub(1)).copied(),
        is_final: result.is_final,
    })
}

/// Reads `is_final` out of the result's embedded JSON string without allocating
/// or deserializing. The C struct has no dedicated field for it, so this is the
/// only place we touch the string; only the flag is recovered.
unsafe fn embedded_json_is_final(json: *const c_char) -> bool {
    if json.is_null() {
        return false;
    }
    let bytes = CStr::from_ptr(json).to_bytes();
    let key = b"\"is_final\"";
    let Some(pos) = bytes.windows(key.len()).position(|window| window == key) else {
        return false;
    };
    let rest = &bytes[pos + key.len()..];
    let Some(colon) = rest.iter().position(|byte| *byte == b':') else {
        return false;
    };
    rest[colon + 1..]
        .iter()
        .find(|byte| !byte.is_ascii_whitespace())
        .is_some_and(|byte| *byte == b't')
}

/// Direct C struct fast path (`SherpaOnnxGetOnlineStreamResult`): reads
/// `tokens_arr`/`timestamps` for only the newly relevant slice instead of
/// allocating and serde-parsing the full JSON snapshot on every push.
unsafe fn incremental_slice_from_c_result(
    result: *const SysOnlineRecognizerResult,
    cursor: usize,
) -> IncrementalSlice {
    let r = &*result;
    let count = r.count.max(0) as usize;
    let has_timestamps = !r.timestamps.is_null();
    // Without timestamps there is nothing `extract_deictic_events` can time;
    // the JSON path treats a missing timestamps array the same way (total = 0).
    let total = if has_timestamps { count } else { 0 };
    let start = overlapping_start(cursor, total);
    let text = if r.text.is_null() {
        String::new()
    } else {
        CStr::from_ptr(r.text).to_string_lossy().into_owned()
    };
    let mut tokens = Vec::new();
    let mut timestamps = Vec::new();
    if total > cursor {
        tokens.reserve(total - start);
        timestamps.reserve(total - start);
        for index in start..total {
            let token = if r.tokens_arr.is_null() {
                std::ptr::null()
            } else {
                *r.tokens_arr.add(index)
            };
            tokens.push(if token.is_null() {
                String::new()
            } else {
                CStr::from_ptr(token).to_string_lossy().into_owned()
            });
            timestamps.push(*r.timestamps.add(index));
        }
    }
    IncrementalSlice {
        text,
        tokens,
        timestamps,
        total,
        first_timestamp: (has_timestamps && count > 0).then(|| *r.timestamps),
        last_timestamp: (has_timestamps && total > 0).then(|| *r.timestamps.add(total - 1)),
        is_final: embedded_json_is_final(r.json),
    }
}

/// One recognizer snapshot reduced to the token slice that can still yield new
/// events: the 3-token overlap plus every token after the emitted cursor.
/// Only this slice is materialized on the direct C struct path.
#[derive(Debug)]
struct IncrementalSlice {
    text: String,
    tokens: Vec<String>,
    timestamps: Vec<f32>,
    total: usize,
    first_timestamp: Option<f32>,
    last_timestamp: Option<f32>,
    is_final: bool,
}

fn overlapping_start(cursor: usize, total: usize) -> usize {
    if total > cursor {
        cursor.saturating_sub(3)
    } else {
        total
    }
}

/// Applies one incremental snapshot to the emission state and returns the newly
/// emitted events. This is the shared core of the direct C struct fast path and
/// the JSON fallback.
fn emit_incremental(
    state: &mut EmissionState,
    slice: &IncrementalSlice,
    utterance_complete: bool,
) -> Vec<AsrWordEvent> {
    let start = slice.total.saturating_sub(slice.tokens.len());
    let mut events = Vec::new();
    if slice.total > state.emitted_token_cursor {
        // Keep a small overlap so a phrase split across the previous emission
        // boundary is still detected. `extract_deictic_events_with_offset`
        // needs the absolute token offset to respect word boundaries (issue #89).
        events.extend(extract_deictic_events_with_offset(
            &slice.tokens,
            &slice.timestamps,
            slice.is_final,
            start,
        ));
        state.emitted_token_cursor = slice.total;
    }
    let transcript_text = slice.text.trim();
    if utterance_complete && !transcript_text.is_empty() {
        let start_ms = slice
            .first_timestamp
            .map(|ts| (ts * 1000.0).max(0.0) as u64)
            .unwrap_or(0);
        let end_ms = slice
            .last_timestamp
            .map(|ts| ((ts + 0.2) * 1000.0).max(0.0) as u64)
            .unwrap_or(start_ms + 200);
        events.push(AsrWordEvent {
            text: transcript_text.to_string(),
            kind: "transcript".into(),
            start_ms,
            end_ms,
            is_final: true,
            emitted_ts_ms: None,
            end_to_emit_ms: None,
            vad_end_to_emit_ms: None,
        });
    }
    let mut emitted = Vec::with_capacity(events.len());
    for event in events {
        // Drift-tolerant dedupe (issue #89 P1): streaming re-decodes shift
        // end_ms slightly, so keying on the exact end timestamp re-emitted
        // the same deictic word twice. Token onsets are stable across
        // passes — kind+text+start identifies the event.
        if state.remember((event.kind.clone(), event.text.clone(), event.start_ms, 0u64)) {
            emitted.push(event);
        }
    }
    if utterance_complete {
        // A new utterance restarts at token 0; stale keys from the finished
        // utterance must not suppress its identical phrases.
        state.clear_event_keys();
    }
    emitted
}

/// Streaming sherpa-onnx ASR session. Audio is pushed in small chunks; every call decodes all
/// currently available frames and returns newly observed deictic word events with token timing.
pub struct SherpaStreamingAsr {
    pub(crate) api: &'static SherpaApi,
    pub(crate) recognizer: *const SysOnlineRecognizer,
    pub(crate) stream: *const SysOnlineStream,
    pub(crate) sample_rate: i32,
    emission: EmissionState,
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
            emission: EmissionState::default(),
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
        self.emission.reset();
    }

    pub(crate) fn current_events(&mut self, utterance_complete: bool) -> AiResult<Vec<AsrWordEvent>> {
        if let (Some(get_result), Some(destroy_result)) = (
            self.api.get_online_stream_result,
            self.api.destroy_online_recognizer_result,
        ) {
            // Direct C struct fast path: slice tokens_arr/timestamps instead of
            // allocating and serde-parsing the whole JSON snapshot every push.
            let result = unsafe { get_result(self.recognizer, self.stream) };
            if result.is_null() {
                return Ok(Vec::new());
            }
            let slice = unsafe {
                incremental_slice_from_c_result(result, self.emission.emitted_token_cursor)
            };
            unsafe { destroy_result(result) };
            return Ok(emit_incremental(&mut self.emission, &slice, utterance_complete));
        }
        // Older sherpa-onnx DLLs do not export the direct accessors: keep the
        // JSON result path as a smooth fallback.
        let ptr = unsafe { (self.api.get_result_json)(self.recognizer, self.stream) };
        if ptr.is_null() {
            return Ok(Vec::new());
        }
        let json = unsafe { CStr::from_ptr(ptr) }.to_string_lossy().into_owned();
        unsafe { (self.api.destroy_result_json)(ptr) };
        let slice = incremental_slice_from_json(&json, self.emission.emitted_token_cursor)?;
        Ok(emit_incremental(&mut self.emission, &slice, utterance_complete))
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

#[cfg(test)]
mod tests {
    use super::*;

    fn json_result(tokens: &[&str], timestamps: &[f32], text: &str, is_final: bool) -> String {
        serde_json::json!({
            "text": text,
            "tokens": tokens,
            "timestamps": timestamps,
            "is_final": is_final,
        })
        .to_string()
    }

    /// Builds a `SherpaOnnxOnlineRecognizerResult` over temporary C buffers.
    fn direct_slice(
        tokens: &[&str],
        timestamps: &[f32],
        text: &str,
        json: &str,
        cursor: usize,
    ) -> IncrementalSlice {
        let text = CString::new(text).unwrap();
        let json = CString::new(json).unwrap();
        let token_strings: Vec<CString> = tokens
            .iter()
            .map(|token| CString::new(*token).unwrap())
            .collect();
        let token_ptrs: Vec<*const c_char> = token_strings.iter().map(|token| token.as_ptr()).collect();
        let mut timestamps = timestamps.to_vec();
        let result = SysOnlineRecognizerResult {
            text: text.as_ptr(),
            tokens: std::ptr::null(),
            tokens_arr: if token_ptrs.is_empty() {
                std::ptr::null()
            } else {
                token_ptrs.as_ptr()
            },
            timestamps: if timestamps.is_empty() {
                std::ptr::null_mut()
            } else {
                timestamps.as_mut_ptr()
            },
            count: token_ptrs.len() as c_int,
            json: json.as_ptr(),
        };
        unsafe { incremental_slice_from_c_result(&result, cursor) }
    }

    #[test]
    fn direct_c_result_fast_path_matches_the_json_fallback() {
        let tokens = ["▁move", "▁this", "▁button", "▁click", "▁that"];
        let timestamps = [0.1f32, 0.2, 0.3, 0.4, 0.5];
        let text = "move this button click that";
        let json = json_result(&tokens, &timestamps, text, false);

        let direct = direct_slice(&tokens, &timestamps, text, &json, 0);
        let fallback = incremental_slice_from_json(&json, 0).unwrap();
        assert_eq!(direct.tokens, fallback.tokens);
        assert_eq!(direct.timestamps, fallback.timestamps);
        assert_eq!(direct.total, 5);
        assert_eq!(direct.first_timestamp, Some(0.1));
        assert_eq!(direct.last_timestamp, Some(0.5));

        let mut direct_state = EmissionState::default();
        let mut json_state = EmissionState::default();
        let direct_events = emit_incremental(&mut direct_state, &direct, false);
        let json_events = emit_incremental(&mut json_state, &fallback, false);
        assert_eq!(direct_events, json_events);
        assert!(direct_events.iter().any(|event| event.text == "this"));
        assert!(direct_events.iter().any(|event| event.text == "that"));
        assert_eq!(direct_state.emitted_token_cursor, 5);
    }

    #[test]
    fn incremental_slices_materialize_only_the_overlap_and_new_tokens() {
        let first = ["▁move", "▁this", "▁button", "▁click", "▁that"];
        let first_ts = [0.1f32, 0.2, 0.3, 0.4, 0.5];
        let first_json = json_result(&first, &first_ts, "move this button click that", false);
        let mut state = EmissionState::default();
        let slice = direct_slice(&first, &first_ts, "move this button click that", &first_json, 0);
        let events = emit_incremental(&mut state, &slice, false);
        assert!(events.iter().any(|event| event.text == "this"));
        assert_eq!(state.emitted_token_cursor, 5);

        let second = [
            "▁move",
            "▁this",
            "▁button",
            "▁click",
            "▁that",
            "▁one",
            "▁now",
        ];
        let second_ts = [0.1f32, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7];
        let second_json = json_result(&second, &second_ts, "move this button click that one now", false);
        let slice = direct_slice(&second, &second_ts, "move this button click that one now", &second_json, 5);
        assert_eq!(slice.total, 7);
        assert_eq!(slice.tokens.len(), 5);
        assert_eq!(slice.tokens[0], "▁button");
        let events = emit_incremental(&mut state, &slice, false);
        assert_eq!(state.emitted_token_cursor, 7);
        let texts: Vec<&str> = events.iter().map(|event| event.text.as_str()).collect();
        assert_eq!(texts, vec!["thatone"]);
    }

    #[test]
    fn emitted_event_keys_are_bounded_and_cleared_at_endpoint() {
        let tokens: Vec<&str> = (0..600)
            .map(|index| if index % 2 == 0 { "▁this" } else { "▁word" })
            .collect();
        let timestamps: Vec<f32> = (0..600).map(|index| index as f32).collect();
        let json = json_result(&tokens, &timestamps, "", false);
        let mut state = EmissionState::default();
        let slice = incremental_slice_from_json(&json, 0).unwrap();
        let events = emit_incremental(&mut state, &slice, false);
        assert_eq!(events.len(), 300);
        assert_eq!(state.emitted_event_keys.len(), MAX_EMITTED_EVENT_KEYS);
        assert_eq!(state.emitted_event_key_order.len(), MAX_EMITTED_EVENT_KEYS);

        // An endpoint clears the per-utterance dedupe set.
        let end = direct_slice(&[], &[], "", r#"{"is_final": false}"#, 600);
        assert!(emit_incremental(&mut state, &end, true).is_empty());
        assert!(state.emitted_event_keys.is_empty());
        assert!(state.emitted_event_key_order.is_empty());

        // The same phrase at the same onset in a later utterance emits again.
        let utterance = json_result(&["▁this", "▁button"], &[0.1, 0.2], "this button", false);
        for _ in 0..5 {
            state.reset();
            let slice = incremental_slice_from_json(&utterance, 0).unwrap();
            let events = emit_incremental(&mut state, &slice, true);
            assert!(events
                .iter()
                .any(|event| event.kind == "deictic" && event.text == "this"));
            assert!(state.emitted_event_keys.is_empty());
        }
    }

    #[test]
    fn json_fallback_parses_results_and_reports_invalid_json() {
        let json = json_result(&["▁this", "▁button"], &[0.1, 0.2], "this button", false);
        let slice = incremental_slice_from_json(&json, 0).unwrap();
        let mut state = EmissionState::default();
        let events = emit_incremental(&mut state, &slice, true);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].text, "this");
        assert_eq!(events[1].kind, "transcript");
        assert_eq!(events[1].start_ms, 100);
        assert_eq!(events[1].end_ms, 400);

        let error = incremental_slice_from_json("{not json", 0).unwrap_err();
        assert!(error.to_string().contains("invalid recognizer JSON result"));

        let legacy = r#"{"text":"hello","tokens":["▁hello"]}"#;
        let slice = incremental_slice_from_json(legacy, 0).unwrap();
        assert_eq!(slice.total, 0);
        let mut state = EmissionState::default();
        let events = emit_incremental(&mut state, &slice, true);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, "transcript");
        assert_eq!(events[0].start_ms, 0);
        assert_eq!(events[0].end_ms, 200);
    }

    #[test]
    fn direct_c_result_reads_is_final_from_its_embedded_json() {
        let final_json = json_result(&["▁this"], &[0.1], "this", true);
        assert!(direct_slice(&["▁this"], &[0.1], "this", &final_json, 0).is_final);
        let partial_json = json_result(&["▁this"], &[0.1], "this", false);
        assert!(!direct_slice(&["▁this"], &[0.1], "this", &partial_json, 0).is_final);
        assert!(!unsafe { embedded_json_is_final(std::ptr::null()) });
        let no_ts = direct_slice(&["▁this"], &[], "this", &final_json, 0);
        assert_eq!(no_ts.total, 0);
        assert!(no_ts.tokens.is_empty());
    }
}
