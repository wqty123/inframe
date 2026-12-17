//! Optional real sherpa-onnx streaming ASR backend (P2-2 / issue #35).
//!
//! The builtin `StreamingAsr` pipeline runs against the generic `ModelHost`
//! single-graph contract. Upstream sherpa-onnx releases ship multi-file model
//! bundles (encoder/decoder/joiner/tokens) and their own native runtime, so
//! this module dynamically loads `sherpa-onnx-c-api.dll` (from
//! `INFRAME_SHERPA_ONNX_DLL`) and runs the real streaming transducer model
//! found in `INFRAME_SHERPA_ONNX_MODEL_DIR`.
//!
//! `ai/asr/start` + `ai/asr/push` transparently use this backend when both
//! environment variables are set; otherwise the builtin pipeline is used and
//! all existing behaviour/tests are unchanged. The C ABI struct layouts mirror
//! `sherpa-onnx/c-api/c-api.h` (verified against the 2.0.x headers shipped in
//! the wheel that also provides the DLL).
//!
//! Verified locally on Windows 11 build 26200 with the upstream
//! `sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23` Chinese model:
//! 16 kHz PCM16 speech → Chinese token stream with per-token timestamps →
//! `bindableWords` (`start_ms`/`end_ms`/`spoken_ts_ms`) consumed by the
//! runtime's `ReferenceFusion` (`t_word - 200ms` eye-voice span).

use std::ffi::{c_char, c_float, c_int, c_void, CStr, CString};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::error::AiError;

/// Env var pointing at `sherpa-onnx-c-api.dll` (plus its sibling DLLs on PATH).
pub const SHERPA_DLL_ENV: &str = "INFRAME_SHERPA_ONNX_DLL";
/// Env var pointing at an extracted sherpa-onnx streaming model directory.
pub const SHERPA_MODEL_DIR_ENV: &str = "INFRAME_SHERPA_ONNX_MODEL_DIR";
/// Optional env var pointing at `silero_vad.onnx` (enables real Silero VAD).
pub const SHERPA_VAD_MODEL_ENV: &str = "INFRAME_SHERPA_ONNX_VAD_MODEL";

// ---- C ABI mirrors of sherpa-onnx/c-api/c-api.h -------------------------

#[repr(C)]
struct OnlineTransducerModelConfig {
    encoder: *const c_char,
    decoder: *const c_char,
    joiner: *const c_char,
}

#[repr(C)]
struct OnlineParaformerModelConfig {
    encoder: *const c_char,
    decoder: *const c_char,
}

#[repr(C)]
struct OnlineZipformer2CtcModelConfig {
    model: *const c_char,
}

#[repr(C)]
struct OnlineNemoCtcModelConfig {
    model: *const c_char,
}

#[repr(C)]
struct OnlineToneCtcModelConfig {
    model: *const c_char,
}

#[repr(C)]
struct KaldiModelConfig {
    model_dir: *const c_char,
}

#[repr(C)]
struct OnlineModelConfig {
    transducer: OnlineTransducerModelConfig,
    paraformer: OnlineParaformerModelConfig,
    zipformer2_ctc: OnlineZipformer2CtcModelConfig,
    tokens: *const c_char,
    num_threads: c_int,
    provider: *const c_char,
    debug: c_int,
    model_type: *const c_char,
    modeling_unit: *const c_char,
    bpe_vocab: *const c_char,
    tokens_buf: *const c_char,
    tokens_buf_size: c_int,
    nemo_ctc: OnlineNemoCtcModelConfig,
    t_one_ctc: OnlineToneCtcModelConfig,
    kaldi: KaldiModelConfig,
}

#[repr(C)]
struct FeatureConfig {
    sample_rate: c_int,
    feature_dim: c_int,
}

#[repr(C)]
struct OnlineCtcFstDecoderConfig {
    graph: *const c_char,
    max_active: c_int,
}

#[repr(C)]
struct HomophoneReplacerConfig {
    dict_dir: *const c_char,
    lexicon: *const c_char,
    rule_fsts: *const c_char,
}

#[repr(C)]
struct SileroVadModelConfig {
    model: *const c_char,
    threshold: c_float,
    min_silence_duration: c_float,
    min_speech_duration: c_float,
    window_size: c_int,
    max_speech_duration: c_float,
}

#[repr(C)]
struct TenVadModelConfig {
    model: *const c_char,
    threshold: c_float,
    min_silence_duration: c_float,
    min_speech_duration: c_float,
    window_size: c_int,
    max_speech_duration: c_float,
}

#[repr(C)]
struct VadModelConfig {
    silero_vad: SileroVadModelConfig,
    sample_rate: c_int,
    num_threads: c_int,
    provider: *const c_char,
    debug: c_int,
    ten_vad: TenVadModelConfig,
}

#[repr(C)]
struct SpeechSegment {
    start: i64,
    samples: *mut c_float,
    n: c_int,
}

enum VoiceActivityDetector {}

#[repr(C)]
struct OnlineRecognizerConfig {
    feat_config: FeatureConfig,
    model_config: OnlineModelConfig,
    decoding_method: *const c_char,
    max_active_paths: c_int,
    enable_endpoint: c_int,
    rule1_min_trailing_silence: c_float,
    rule2_min_trailing_silence: c_float,
    rule3_min_utterance_length: c_float,
    hotwords_file: *const c_char,
    hotwords_score: c_float,
    ctc_fst_decoder_config: OnlineCtcFstDecoderConfig,
    rule_fsts: *const c_char,
    rule_fars: *const c_char,
    blank_penalty: c_float,
    hotwords_buf: *const c_char,
    hotwords_buf_size: c_int,
    hr: HomophoneReplacerConfig,
}

#[repr(C)]
struct OnlineRecognizerResultRaw {
    text: *const c_char,
    tokens: *const c_char,
    tokens_arr: *const *const c_char,
    timestamps: *mut c_float,
    count: c_int,
    json: *const c_char,
}

enum OnlineRecognizer {}
enum OnlineStream {}

type CreateRecognizerFn =
    unsafe extern "C" fn(*const OnlineRecognizerConfig) -> *const OnlineRecognizer;
type DestroyRecognizerFn = unsafe extern "C" fn(*const OnlineRecognizer);
type CreateStreamFn = unsafe extern "C" fn(*const OnlineRecognizer) -> *const OnlineStream;
type DestroyStreamFn = unsafe extern "C" fn(*const OnlineStream);
type AcceptWaveformFn = unsafe extern "C" fn(*const OnlineStream, c_int, *const c_float, c_int);
type IsReadyFn = unsafe extern "C" fn(*const OnlineRecognizer, *const OnlineStream) -> c_int;
type DecodeFn = unsafe extern "C" fn(*const OnlineRecognizer, *const OnlineStream);
type GetResultFn = unsafe extern "C" fn(
    *const OnlineRecognizer,
    *const OnlineStream,
) -> *const OnlineRecognizerResultRaw;
type DestroyResultFn = unsafe extern "C" fn(*const OnlineRecognizerResultRaw);
type IsEndpointFn = unsafe extern "C" fn(*const OnlineRecognizer, *const OnlineStream) -> c_int;
type ResetFn = unsafe extern "C" fn(*const OnlineRecognizer, *const OnlineStream);
type InputFinishedFn = unsafe extern "C" fn(*const OnlineStream);
type VersionFn = unsafe extern "C" fn() -> *const c_char;
type CreateVadFn = unsafe extern "C" fn(*const VadModelConfig, c_float) -> *const VoiceActivityDetector;
type DestroyVadFn = unsafe extern "C" fn(*const VoiceActivityDetector);
type VadAcceptFn = unsafe extern "C" fn(*const VoiceActivityDetector, *const c_float, c_int);
type VadEmptyFn = unsafe extern "C" fn(*const VoiceActivityDetector) -> c_int;
type VadDetectedFn = unsafe extern "C" fn(*const VoiceActivityDetector) -> c_int;
type VadFrontFn = unsafe extern "C" fn(*const VoiceActivityDetector) -> *const SpeechSegment;
type VadPopFn = unsafe extern "C" fn(*const VoiceActivityDetector);
type VadDestroySegmentFn = unsafe extern "C" fn(*const SpeechSegment);
type VadResetFn = unsafe extern "C" fn(*const VoiceActivityDetector);
type VadFlushFn = unsafe extern "C" fn(*const VoiceActivityDetector);

struct SherpaApi {
    create_recognizer: CreateRecognizerFn,
    destroy_recognizer: DestroyRecognizerFn,
    create_stream: CreateStreamFn,
    destroy_stream: DestroyStreamFn,
    accept_waveform: AcceptWaveformFn,
    is_ready: IsReadyFn,
    decode: DecodeFn,
    get_result: GetResultFn,
    destroy_result: DestroyResultFn,
    is_endpoint: IsEndpointFn,
    reset: ResetFn,
    input_finished: InputFinishedFn,
    version: Option<VersionFn>,
    create_vad: Option<CreateVadFn>,
    destroy_vad: Option<DestroyVadFn>,
    vad_accept: Option<VadAcceptFn>,
    vad_empty: Option<VadEmptyFn>,
    vad_detected: Option<VadDetectedFn>,
    vad_front: Option<VadFrontFn>,
    vad_pop: Option<VadPopFn>,
    vad_destroy_segment: Option<VadDestroySegmentFn>,
    vad_reset: Option<VadResetFn>,
    vad_flush: Option<VadFlushFn>,
}

impl SherpaApi {
    fn load(dll_path: &Path) -> Result<Arc<Self>, AiError> {
        #[cfg(not(windows))]
        {
            let _ = dll_path;
            return Err(AiError::BackendUnavailable {
                detail: "sherpa-onnx native backend requires Windows".into(),
            });
        }
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            use windows::core::{PCSTR, PCWSTR};
            use windows::Win32::Foundation::{HANDLE, HMODULE};
            use windows::Win32::System::LibraryLoader::{
                GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_FLAGS,
            };

            let wide: Vec<u16> = dll_path
                .as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            // LOAD_WITH_ALTERED_SEARCH_PATH: resolve sibling DLLs (onnxruntime.dll)
            // from the sherpa-onnx DLL's own directory first, never from PATH or
            // an unrelated onnxruntime already installed on the machine.
            const LOAD_WITH_ALTERED_SEARCH_PATH: LOAD_LIBRARY_FLAGS = LOAD_LIBRARY_FLAGS(0x0000_0008);
            let module = unsafe {
                LoadLibraryExW(
                    PCWSTR(wide.as_ptr()),
                    HANDLE::default(),
                    LOAD_WITH_ALTERED_SEARCH_PATH,
                )
            }
            .map_err(|e| AiError::BackendUnavailable {
                detail: format!("LoadLibraryExW({}) failed: {e}", dll_path.display()),
            })?;
            let hmodule = HMODULE(module.0);
            let sym = |name: &str| -> Result<*const c_void, AiError> {
                let c = CString::new(name).expect("symbol name");
                let proc = unsafe { GetProcAddress(hmodule, PCSTR(c.as_ptr() as *const u8)) };
                match proc {
                    Some(p) => Ok(p as *const c_void),
                    None => Err(AiError::Backend {
                        model_id: "sherpa-onnx/streaming-asr".into(),
                        detail: format!("missing sherpa-onnx C API symbol `{name}`"),
                    }),
                }
            };
            macro_rules! load_fn {
                ($name:literal, $ty:ty) => {{
                    let p = sym($name)?;
                    unsafe { std::mem::transmute::<*const c_void, $ty>(p) }
                }};
            }
            Ok(Arc::new(Self {
                create_recognizer: load_fn!("SherpaOnnxCreateOnlineRecognizer", CreateRecognizerFn),
                destroy_recognizer: load_fn!("SherpaOnnxDestroyOnlineRecognizer", DestroyRecognizerFn),
                create_stream: load_fn!("SherpaOnnxCreateOnlineStream", CreateStreamFn),
                destroy_stream: load_fn!("SherpaOnnxDestroyOnlineStream", DestroyStreamFn),
                accept_waveform: load_fn!(
                    "SherpaOnnxOnlineStreamAcceptWaveform",
                    AcceptWaveformFn
                ),
                is_ready: load_fn!("SherpaOnnxIsOnlineStreamReady", IsReadyFn),
                decode: load_fn!("SherpaOnnxDecodeOnlineStream", DecodeFn),
                get_result: load_fn!("SherpaOnnxGetOnlineStreamResult", GetResultFn),
                destroy_result: load_fn!("SherpaOnnxDestroyOnlineRecognizerResult", DestroyResultFn),
                is_endpoint: load_fn!("SherpaOnnxOnlineStreamIsEndpoint", IsEndpointFn),
                reset: load_fn!("SherpaOnnxOnlineStreamReset", ResetFn),
                input_finished: load_fn!("SherpaOnnxOnlineStreamInputFinished", InputFinishedFn),
                version: {
                    let p = sym("SherpaOnnxGetVersionStr")?;
                    Some(unsafe { std::mem::transmute::<*const c_void, VersionFn>(p) })
                },
                create_vad: load_optional(&sym, "SherpaOnnxCreateVoiceActivityDetector"),
                destroy_vad: load_optional(&sym, "SherpaOnnxDestroyVoiceActivityDetector"),
                vad_accept: load_optional(&sym, "SherpaOnnxVoiceActivityDetectorAcceptWaveform"),
                vad_empty: load_optional(&sym, "SherpaOnnxVoiceActivityDetectorEmpty"),
                vad_detected: load_optional(&sym, "SherpaOnnxVoiceActivityDetectorDetected"),
                vad_front: load_optional(&sym, "SherpaOnnxVoiceActivityDetectorFront"),
                vad_pop: load_optional(&sym, "SherpaOnnxVoiceActivityDetectorPop"),
                vad_destroy_segment: load_optional(&sym, "SherpaOnnxDestroySpeechSegment"),
                vad_reset: load_optional(&sym, "SherpaOnnxVoiceActivityDetectorReset"),
                vad_flush: load_optional(&sym, "SherpaOnnxVoiceActivityDetectorFlush"),
            }))
        }
    }
}

#[cfg(windows)]
fn load_optional<T: Copy>(sym: &impl Fn(&str) -> Result<*const c_void, AiError>, name: &str) -> Option<T> {
    let p = sym(name).ok()?;
    Some(unsafe { std::mem::transmute_copy::<*const c_void, T>(&p) })
}

// ---- public session -----------------------------------------------------

/// One recognized token with absolute stream timing.
#[derive(Debug, Clone, PartialEq)]
pub struct SherpaToken {
    pub text: String,
    pub start_ms: u64,
    pub end_ms: u64,
}

/// Result of one `push` call against the real sherpa-onnx streaming model.
#[derive(Debug, Clone, PartialEq)]
pub struct SherpaPushResult {
    pub text: String,
    pub tokens: Vec<SherpaToken>,
    pub endpoint: bool,
    pub is_final: bool,
    pub utterance_id: u64,
    pub revision: u32,
    pub segment_start_ms: u64,
    pub segment_end_ms: u64,
    /// Real Silero VAD state after this push (`None` when VAD is not configured).
    pub vad_speech: Option<bool>,
    /// Completed Silero VAD speech segments drained during this push.
    pub vad_completed_segments: u32,
}

/// Real sherpa-onnx streaming recognizer + stream (+ optional Silero VAD).
pub struct SherpaAsr {
    api: Arc<SherpaApi>,
    recognizer: *const OnlineRecognizer,
    stream: *const OnlineStream,
    vad: *const VoiceActivityDetector,
    vad_speech: bool,
    utterance_id: u64,
    revision: u32,
    fed_samples: u64,
    utterance_offset_ms: u64,
}

// The recognizer/stream handles are only used from the single daemon thread
// that owns AiService; the raw pointers do not escape it.
unsafe impl Send for SherpaAsr {}

impl SherpaAsr {
    /// True when both env vars selecting the real sherpa-onnx backend are set.
    pub fn configured() -> bool {
        env_nonempty(SHERPA_DLL_ENV) && env_nonempty(SHERPA_MODEL_DIR_ENV)
    }

    /// Human-readable configuration status for `ai/status`.
    pub fn status_json() -> serde_json::Value {
        let dll = std::env::var(SHERPA_DLL_ENV).ok().filter(|v| !v.trim().is_empty());
        let dir = std::env::var(SHERPA_MODEL_DIR_ENV)
            .ok()
            .filter(|v| !v.trim().is_empty());
        let present = dir.as_deref().map(|d| resolve_bundle_files(Path::new(d)).ok()).flatten();
        let vad = std::env::var(SHERPA_VAD_MODEL_ENV)
            .ok()
            .filter(|v| !v.trim().is_empty());
        serde_json::json!({
            "configured": dll.is_some() && dir.is_some(),
            "dll": dll,
            "modelDir": dir,
            "vadModel": vad,
            "vadConfigured": vad.is_some(),
            "files": present.map(|f| serde_json::json!({
                "encoder": f.encoder.display().to_string(),
                "decoder": f.decoder.display().to_string(),
                "joiner": f.joiner.display().to_string(),
                "tokens": f.tokens.display().to_string(),
            })),
        })
    }

    /// Loads the C API DLL and creates an online streaming recognizer.
    pub fn open() -> Result<Self, AiError> {
        let dll = std::env::var(SHERPA_DLL_ENV).map_err(|_| AiError::BackendUnavailable {
            detail: format!("{SHERPA_DLL_ENV} is not set"),
        })?;
        let dir = std::env::var(SHERPA_MODEL_DIR_ENV).map_err(|_| AiError::BackendUnavailable {
            detail: format!("{SHERPA_MODEL_DIR_ENV} is not set"),
        })?;
        let files = resolve_bundle_files(Path::new(&dir))?;
        let api = SherpaApi::load(Path::new(&dll))?;

        // Keep all CStrings alive until CreateOnlineRecognizer returns.
        let c_encoder = cstring(&files.encoder)?;
        let c_decoder = cstring(&files.decoder)?;
        let c_joiner = cstring(&files.joiner)?;
        let c_tokens = cstring(&files.tokens)?;
        let c_provider = CString::new("cpu").unwrap();
        let c_decoding = CString::new("greedy_search").unwrap();
        let null_c = std::ptr::null::<c_char>();

        let config = OnlineRecognizerConfig {
            feat_config: FeatureConfig { sample_rate: 16_000, feature_dim: 80 },
            model_config: OnlineModelConfig {
                transducer: OnlineTransducerModelConfig {
                    encoder: c_encoder.as_ptr(),
                    decoder: c_decoder.as_ptr(),
                    joiner: c_joiner.as_ptr(),
                },
                paraformer: OnlineParaformerModelConfig {
                    encoder: null_c,
                    decoder: null_c,
                },
                zipformer2_ctc: OnlineZipformer2CtcModelConfig { model: null_c },
                tokens: c_tokens.as_ptr(),
                num_threads: 2,
                provider: c_provider.as_ptr(),
                debug: 0,
                model_type: null_c,
                modeling_unit: null_c,
                bpe_vocab: null_c,
                tokens_buf: null_c,
                tokens_buf_size: 0,
                nemo_ctc: OnlineNemoCtcModelConfig { model: null_c },
                t_one_ctc: OnlineToneCtcModelConfig { model: null_c },
                kaldi: KaldiModelConfig { model_dir: null_c },
            },
            decoding_method: c_decoding.as_ptr(),
            max_active_paths: 4,
            enable_endpoint: 1,
            rule1_min_trailing_silence: 2.4,
            rule2_min_trailing_silence: 1.2,
            rule3_min_utterance_length: 20.0,
            hotwords_file: null_c,
            hotwords_score: 1.5,
            ctc_fst_decoder_config: OnlineCtcFstDecoderConfig { graph: null_c, max_active: 0 },
            rule_fsts: null_c,
            rule_fars: null_c,
            blank_penalty: 0.0,
            hotwords_buf: null_c,
            hotwords_buf_size: 0,
            hr: HomophoneReplacerConfig {
                dict_dir: null_c,
                lexicon: null_c,
                rule_fsts: null_c,
            },
        };
        let recognizer = unsafe { (api.create_recognizer)(&config) };
        if recognizer.is_null() {
            return Err(AiError::Backend {
                model_id: "sherpa-onnx/streaming-asr".into(),
                detail: format!(
                    "SherpaOnnxCreateOnlineRecognizer returned null for {}",
                    Path::new(&dir).display()
                ),
            });
        }
        let stream = unsafe { (api.create_stream)(recognizer) };
        if stream.is_null() {
            unsafe { (api.destroy_recognizer)(recognizer) };
            return Err(AiError::Backend {
                model_id: "sherpa-onnx/streaming-asr".into(),
                detail: "SherpaOnnxCreateOnlineStream returned null".into(),
            });
        }
        // Optional real Silero VAD: enabled when INFRAME_SHERPA_ONNX_VAD_MODEL
        // points at silero_vad.onnx. It gates `isSpeaking` and finalizes the
        // utterance when a speech segment completes (trailing silence).
        let mut vad: *const VoiceActivityDetector = std::ptr::null();
        if let Some(vad_path) = vad_model_path()? {
            let c_vad = cstring(&vad_path)?;
            let create = api.create_vad.ok_or_else(|| AiError::Backend {
                model_id: "sherpa-onnx/streaming-asr".into(),
                detail: "sherpa-onnx DLL does not export the Silero VAD C API".into(),
            })?;
            let vad_cfg = VadModelConfig {
                silero_vad: SileroVadModelConfig {
                    model: c_vad.as_ptr(),
                    threshold: 0.25,
                    min_silence_duration: 0.5,
                    min_speech_duration: 0.25,
                    window_size: 512,
                    max_speech_duration: 10.0,
                },
                sample_rate: 16_000,
                num_threads: 1,
                provider: c_provider.as_ptr(),
                debug: 0,
                ten_vad: TenVadModelConfig {
                    model: null_c,
                    threshold: 0.0,
                    min_silence_duration: 0.0,
                    min_speech_duration: 0.0,
                    window_size: 0,
                    max_speech_duration: 0.0,
                },
            };
            let created = unsafe { create(&vad_cfg, 30.0) };
            if created.is_null() {
                unsafe { (api.destroy_stream)(stream) };
                unsafe { (api.destroy_recognizer)(recognizer) };
                return Err(AiError::Backend {
                    model_id: "sherpa-onnx/streaming-asr".into(),
                    detail: format!("SherpaOnnxCreateVoiceActivityDetector returned null for {}", vad_path.display()),
                });
            }
            vad = created;
        }
        Ok(Self {
            api,
            recognizer,
            stream,
            vad,
            vad_speech: false,
            utterance_id: 1,
            revision: 0,
            fed_samples: 0,
            utterance_offset_ms: 0,
        })
    }

    /// Version string reported by the loaded sherpa-onnx library.
    pub fn library_version(&self) -> Option<String> {
        self.api.version.and_then(|f| unsafe {
            let p = f();
            if p.is_null() {
                None
            } else {
                Some(CStr::from_ptr(p).to_string_lossy().into_owned())
            }
        })
    }

    /// Feeds PCM16 mono 16 kHz samples and decodes incrementally.
    pub fn push_pcm16(&mut self, pcm: &[i16], flush: bool) -> Result<SherpaPushResult, AiError> {
        let samples: Vec<f32> = pcm.iter().map(|&s| s as f32 / 32768.0).collect();
        let vad_segments = if !self.vad.is_null() && (!samples.is_empty() || flush) {
            self.vad_push(&samples, flush)
        } else {
            0
        };
        let vad_ended = vad_segments > 0;
        let vad_speech = if self.vad.is_null() { None } else { Some(self.vad_speech && !vad_ended) };
        if !samples.is_empty() {
            unsafe {
                (self.api.accept_waveform)(
                    self.stream,
                    16_000,
                    samples.as_ptr(),
                    samples.len() as c_int,
                );
            }
            self.fed_samples += pcm.len() as u64;
        }
        if flush {
            // Only caller EOS seals the stream; a Silero VAD segment boundary
            // finalizes the utterance by resetting the stream below (reusing a
            // stream after input_finished is not supported by sherpa-onnx).
            unsafe { (self.api.input_finished)(self.stream) };
        }
        while unsafe { (self.api.is_ready)(self.recognizer, self.stream) } != 0 {
            unsafe { (self.api.decode)(self.recognizer, self.stream) };
        }
        let endpoint = unsafe { (self.api.is_endpoint)(self.recognizer, self.stream) } != 0;
        let offset = self.utterance_offset_ms;
        let mut tokens: Vec<SherpaToken> = self
            .read_tokens()?
            .into_iter()
            .map(|t| SherpaToken {
                text: t.text,
                start_ms: t.start_ms + offset,
                end_ms: t.end_ms + offset,
            })
            .collect();
        let text: String = tokens.iter().map(|t| t.text.as_str()).collect();
        let is_final = flush || endpoint || vad_ended;
        let segment_start_ms = self.utterance_offset_ms;
        let segment_end_ms = (self.fed_samples / 16).max(segment_start_ms);
        // Normalize per-token timestamps into absolute stream ms and make the
        // last token end at the fed-audio end (bounded by at least +160 ms).
        let next_starts: Vec<u64> = tokens.iter().skip(1).map(|t| t.start_ms).collect();
        for (i, tok) in tokens.iter_mut().enumerate() {
            tok.start_ms = tok.start_ms.max(segment_start_ms);
            if let Some(next) = next_starts.get(i) {
                tok.end_ms = (*next).max(tok.start_ms + 20);
            } else {
                tok.end_ms = segment_end_ms.max(tok.start_ms + 120).min(tok.start_ms + 600);
            }
        }
        self.revision = if tokens.is_empty() { 0 } else { self.revision + 1 };
        let result = SherpaPushResult {
            text,
            tokens,
            endpoint,
            is_final,
            utterance_id: self.utterance_id,
            revision: self.revision.max(1),
            segment_start_ms,
            segment_end_ms,
            vad_speech,
            vad_completed_segments: vad_segments,
        };
        if is_final {
            self.utterance_offset_ms = segment_end_ms;
            self.utterance_id += 1;
            self.revision = 0;
            self.fed_samples = 0;
            unsafe { (self.api.reset)(self.recognizer, self.stream) };
            if !self.vad.is_null() {
                if let Some(reset) = self.api.vad_reset {
                    unsafe { reset(self.vad) };
                }
            }
            self.vad_speech = false;
        }
        Ok(result)
    }

    /// Feeds real Silero VAD: updates `vad_speech`, flushes at EOS and drains
    /// completed speech segments. Returns how many segments completed.
    fn vad_push(&mut self, samples: &[f32], flush: bool) -> u32 {
        let accept = self.api.vad_accept;
        if !samples.is_empty() {
            if let Some(accept) = accept {
                unsafe { accept(self.vad, samples.as_ptr(), samples.len() as c_int) };
            }
        }
        if flush {
            if let Some(f) = self.api.vad_flush {
                unsafe { f(self.vad) };
            }
        }
        self.vad_speech = self.api.vad_detected.map(|f| unsafe { f(self.vad) != 0 }).unwrap_or(false);
        let mut completed = 0u32;
        loop {
            let is_empty = self.api.vad_empty.map(|f| unsafe { f(self.vad) != 0 }).unwrap_or(true);
            if is_empty || completed >= 64 {
                break;
            }
            if let Some(front) = self.api.vad_front {
                let seg = unsafe { front(self.vad) };
                if !seg.is_null() {
                    completed += 1;
                    if let Some(destroy) = self.api.vad_destroy_segment {
                        unsafe { destroy(seg) };
                    }
                }
            }
            if let Some(pop) = self.api.vad_pop {
                unsafe { pop(self.vad) };
            } else {
                break;
            }
        }
        completed
    }

    fn read_tokens(&self) -> Result<Vec<SherpaToken>, AiError> {
        let raw = unsafe { (self.api.get_result)(self.recognizer, self.stream) };
        if raw.is_null() {
            return Ok(Vec::new());
        }
        let out = unsafe {
            let count = (*raw).count.max(0) as usize;
            let mut tokens = Vec::with_capacity(count);
            if !(*raw).tokens_arr.is_null() {
                for i in 0..count {
                    let ptr = *(*raw).tokens_arr.add(i);
                    let text = if ptr.is_null() {
                        String::new()
                    } else {
                        CStr::from_ptr(ptr).to_string_lossy().into_owned()
                    };
                    let ts_ms = if (*raw).timestamps.is_null() {
                        (i as f32) * 160.0
                    } else {
                        *(*raw).timestamps.add(i) * 1000.0
                    }
                    .max(0.0) as u64;
                    tokens.push(SherpaToken {
                        text,
                        start_ms: ts_ms,
                        end_ms: ts_ms,
                    });
                }
            }
            tokens
        };
        unsafe { (self.api.destroy_result)(raw) };
        Ok(out.retain_nonempty())
    }
}

trait RetainNonEmpty {
    fn retain_nonempty(self) -> Self;
}

impl RetainNonEmpty for Vec<SherpaToken> {
    fn retain_nonempty(mut self) -> Self {
        self.retain(|t| !t.text.is_empty());
        self
    }
}

impl Drop for SherpaAsr {
    fn drop(&mut self) {
        unsafe {
            if !self.vad.is_null() {
                if let Some(destroy) = self.api.destroy_vad {
                    destroy(self.vad);
                }
            }
            (self.api.destroy_stream)(self.stream);
            (self.api.destroy_recognizer)(self.recognizer);
        }
    }
}

struct BundleFiles {
    encoder: PathBuf,
    decoder: PathBuf,
    joiner: PathBuf,
    tokens: PathBuf,
}

fn env_nonempty(name: &str) -> bool {
    std::env::var(name).map(|v| !v.trim().is_empty()).unwrap_or(false)
}

fn vad_model_path() -> Result<Option<PathBuf>, AiError> {
    let Ok(raw) = std::env::var(SHERPA_VAD_MODEL_ENV) else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let path = PathBuf::from(trimmed);
    if !path.is_file() {
        return Err(AiError::Backend {
            model_id: "sherpa-onnx/streaming-asr".into(),
            detail: format!("{SHERPA_VAD_MODEL_ENV} points to missing file {}", path.display()),
        });
    }
    Ok(Some(path))
}

fn cstring(path: &Path) -> Result<CString, AiError> {
    CString::new(path.to_string_lossy().as_bytes()).map_err(|_| AiError::invalid(
        "sherpa.path",
        format!("path contains NUL: {}", path.display()),
    ))
}

/// Locates encoder/decoder/joiner/tokens in an extracted sherpa-onnx bundle.
fn resolve_bundle_files(dir: &Path) -> Result<BundleFiles, AiError> {
    let entries = std::fs::read_dir(dir).map_err(|e| AiError::Backend {
        model_id: "sherpa-onnx/streaming-asr".into(),
        detail: format!("cannot read model dir {}: {e}", dir.display()),
    })?;
    let mut names: Vec<String> = entries
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    let pick = |prefix: &str, prefer_int8: bool| -> Option<PathBuf> {
        let mut candidates: Vec<&String> = names
            .iter()
            .filter(|n| n.starts_with(prefix) && n.ends_with(".onnx"))
            .collect();
        if candidates.is_empty() {
            return None;
        }
        candidates.sort_by_key(|n| {
            let is_int8 = n.contains(".int8.");
            if prefer_int8 {
                if is_int8 { 0 } else { 1 }
            } else if is_int8 { 1 } else { 0 }
        });
        Some(dir.join(candidates[0]))
    };
    let encoder = pick("encoder-", true).ok_or_else(|| AiError::Backend {
        model_id: "sherpa-onnx/streaming-asr".into(),
        detail: format!("no encoder-*.onnx in {}", dir.display()),
    })?;
    let decoder = pick("decoder-", false).ok_or_else(|| AiError::Backend {
        model_id: "sherpa-onnx/streaming-asr".into(),
        detail: format!("no decoder-*.onnx in {}", dir.display()),
    })?;
    let joiner = pick("joiner-", true).ok_or_else(|| AiError::Backend {
        model_id: "sherpa-onnx/streaming-asr".into(),
        detail: format!("no joiner-*.onnx in {}", dir.display()),
    })?;
    let tokens = dir.join("tokens.txt");
    if !tokens.is_file() {
        return Err(AiError::Backend {
            model_id: "sherpa-onnx/streaming-asr".into(),
            detail: format!("no tokens.txt in {}", dir.display()),
        });
    }
    Ok(BundleFiles { encoder, decoder, joiner, tokens })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_and_open_fail_closed_without_env() {
        // CI/unit tests run without the optional DLL/model env; the backend
        // must report unconfigured and never claim a session.
        assert!(!SherpaAsr::configured());
        let status = SherpaAsr::status_json();
        assert_eq!(status["configured"], false);
        assert_eq!(status["vadConfigured"], false);
        let err = match SherpaAsr::open() {
            Ok(_) => panic!("open() must fail closed without env"),
            Err(e) => e,
        };
        assert_eq!(err.code(), "backend_unavailable");
    }

    #[test]
    fn resolves_upstream_bundle_files_with_preferred_precision() {
        let dir = std::env::temp_dir().join(format!("inframe-sherpa-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for name in [
            "encoder-epoch-99-avg-1.int8.onnx",
            "encoder-epoch-99-avg-1.onnx",
            "decoder-epoch-99-avg-1.int8.onnx",
            "decoder-epoch-99-avg-1.onnx",
            "joiner-epoch-99-avg-1.int8.onnx",
            "joiner-epoch-99-avg-1.onnx",
            "tokens.txt",
        ] {
            std::fs::write(dir.join(name), b"x").unwrap();
        }
        let files = resolve_bundle_files(&dir).unwrap();
        assert_eq!(files.encoder.file_name().unwrap(), "encoder-epoch-99-avg-1.int8.onnx");
        assert_eq!(files.decoder.file_name().unwrap(), "decoder-epoch-99-avg-1.onnx");
        assert_eq!(files.joiner.file_name().unwrap(), "joiner-epoch-99-avg-1.int8.onnx");
        assert_eq!(files.tokens.file_name().unwrap(), "tokens.txt");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
