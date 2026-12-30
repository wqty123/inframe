//! Scenario B: Japanese game / Galgame in-place translation (issue #323).
//!
//! Strictly separate from Scenario G (`IDesktopWallpaper` / inpainting). This
//! module defines the Rust side of the native L3/L4 hook-driver boundary and a
//! local quantized NMT worker adapter. It never reports an attached hook or a
//! translation when the host lacks the driver, target, runtime, model or
//! quantization configuration; every missing dependency is a typed error.
//!
//! Native layout: `native/win-hook-driver/src/` owns the header-only safety
//! inspector, DirectWrite/DXGI hook subsystems, detour backend abstraction and
//! 1s hook watchdog. This module owns the host preflight, IPC wire shapes and
//! the local NMT worker boundary; no stub starts a visible window or echoes the
//! source text as a fake translation.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

pub const ENV_HOOK_DRIVER_DLL: &str = "INFRAME_HOOK_DRIVER_DLL";
pub const ENV_HOOK_TARGET_PID: &str = "INFRAME_HOOK_TARGET_PID";
pub const ENV_HOOK_TARGET_EXE: &str = "INFRAME_HOOK_TARGET_EXE";
pub const ENV_HOOK_BOUNDARY: &str = "INFRAME_HOOK_BOUNDARY";
pub const ENV_NMT_RUNTIME: &str = "INFRAME_LOCAL_NMT_RUNTIME";
pub const ENV_NMT_MODEL: &str = "INFRAME_LOCAL_NMT_MODEL";
pub const ENV_NMT_MODEL_ID: &str = "INFRAME_LOCAL_NMT_MODEL_ID";
pub const ENV_NMT_QUANTIZATION: &str = "INFRAME_LOCAL_NMT_QUANTIZATION";

pub const SUPPORTED_LANGUAGE_PAIRS: &[&str] = &["ja->zh-CN", "en->zh-CN"];
pub const MAX_NMT_ITEMS: usize = 64;
pub const MAX_NMT_TEXT_BYTES: usize = 16 * 1024;
const MAX_DIAGNOSTIC_BYTES: usize = 512;

static NMT_REQUEST_SEQUENCE: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScenarioBErrorCode {
    HookDriverNotConfigured,
    HookDriverUnavailable,
    HookTargetNotConfigured,
    HookTargetInvalid,
    HookBoundaryNotConfigured,
    HookBoundaryUnsupported,
    NmtRuntimeNotConfigured,
    NmtRuntimeUnavailable,
    NmtModelNotConfigured,
    NmtModelUnavailable,
    NmtModelIdNotConfigured,
    NmtQuantizationNotConfigured,
    NmtModelNotQuantized,
    NmtUnsupportedLanguagePair,
    NmtInvalidRequest,
    NmtWorkerSpawnFailed,
    NmtWorkerFailed,
    NmtWorkerProtocolError,
    UnknownMethod,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioBError {
    pub code: ScenarioBErrorCode,
    pub message: String,
}

impl ScenarioBError {
    fn new(code: ScenarioBErrorCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

impl std::fmt::Display for ScenarioBError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}: {}", self.code, self.message)
    }
}

impl std::error::Error for ScenarioBError {}

/// L3 engine-text and L4 render/text boundary requested from the native driver.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HookBoundary {
    /// L3 game-engine text hook boundary (Unity/Unreal text path).
    EngineTextL3,
    /// L4 DirectWrite `CreateTextLayout` / `DrawTextLayout` shadow boundary.
    DirectWriteTextL4,
    /// L4 DXGI `IDXGISwapChain::Present` same-frame overlay boundary.
    DxgiPresentL4,
}

impl HookBoundary {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().replace('-', "_").as_str() {
            "engine_text_l3" | "l3" | "engine" => Some(Self::EngineTextL3),
            "direct_write_text_l4" | "directwrite_text_l4" | "directwrite" | "l4" => {
                Some(Self::DirectWriteTextL4)
            }
            "dxgi_present_l4" | "dxgi_present" | "present" => Some(Self::DxgiPresentL4),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::EngineTextL3 => "engine_text_l3",
            Self::DirectWriteTextL4 => "direct_write_text_l4",
            Self::DxgiPresentL4 => "dxgi_present_l4",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct HookDriverConfig {
    pub driver_dll: Option<String>,
    pub target_pid: Option<String>,
    pub target_executable: Option<String>,
    pub boundary: Option<String>,
}

impl HookDriverConfig {
    pub fn from_env() -> Self {
        fn non_empty(name: &str) -> Option<String> {
            std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
        }
        Self {
            driver_dll: non_empty(ENV_HOOK_DRIVER_DLL),
            target_pid: non_empty(ENV_HOOK_TARGET_PID),
            target_executable: non_empty(ENV_HOOK_TARGET_EXE),
            boundary: non_empty(ENV_HOOK_BOUNDARY),
        }
    }

    /// Every missing/invalid field is reported rather than silently defaulted.
    pub fn validation_errors(&self) -> Vec<ScenarioBError> {
        let mut errors = Vec::new();
        match self.driver_dll.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            None => errors.push(ScenarioBError::new(
                ScenarioBErrorCode::HookDriverNotConfigured,
                "host hook driver DLL is not configured: set INFRAME_HOOK_DRIVER_DLL to the verified native win-hook-driver build (L3/L4)",
            )),
            Some(path) if !Path::new(path).is_file() => errors.push(ScenarioBError::new(
                ScenarioBErrorCode::HookDriverUnavailable,
                format!("host hook driver DLL is unavailable at {path}"),
            )),
            _ => {}
        }
        match self.target_pid.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            None => errors.push(ScenarioBError::new(
                ScenarioBErrorCode::HookTargetNotConfigured,
                "host hook target is not configured: set INFRAME_HOOK_TARGET_PID to an explicit non-system game pid",
            )),
            Some(raw) => match raw.parse::<u32>() {
                Ok(pid) if pid > 0 => {}
                _ => errors.push(ScenarioBError::new(
                    ScenarioBErrorCode::HookTargetInvalid,
                    format!("INFRAME_HOOK_TARGET_PID must be a positive integer, got {raw:?}"),
                )),
            },
        }
        if self.target_executable.as_deref().map(str::trim).filter(|s| !s.is_empty()).is_none() {
            errors.push(ScenarioBError::new(
                ScenarioBErrorCode::HookTargetNotConfigured,
                "host hook target executable is not explicitly whitelisted: set INFRAME_HOOK_TARGET_EXE to the game image basename",
            ));
        }
        match self.boundary.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            None => errors.push(ScenarioBError::new(
                ScenarioBErrorCode::HookBoundaryNotConfigured,
                "host hook boundary is not configured: set INFRAME_HOOK_BOUNDARY to engine_text_l3, direct_write_text_l4 or dxgi_present_l4",
            )),
            Some(raw) if HookBoundary::parse(raw).is_none() => errors.push(ScenarioBError::new(
                ScenarioBErrorCode::HookBoundaryUnsupported,
                format!("unsupported INFRAME_HOOK_BOUNDARY value {raw:?}; expected engine_text_l3, direct_write_text_l4 or dxgi_present_l4"),
            )),
            _ => {}
        }
        errors
    }

    pub fn validate(&self) -> Result<HookDriverPlan, ScenarioBError> {
        let errors = self.validation_errors();
        if let Some(first) = errors.into_iter().next() {
            return Err(first);
        }
        let driver_path = PathBuf::from(self.driver_dll.as_deref().unwrap_or_default().trim());
        let target_pid = self.target_pid.as_deref().unwrap_or_default().trim().parse::<u32>()
            .map_err(|_| ScenarioBError::new(ScenarioBErrorCode::HookTargetInvalid, "invalid hook target pid"))?;
        let boundary = HookBoundary::parse(self.boundary.as_deref().unwrap_or_default()).ok_or_else(|| {
            ScenarioBError::new(ScenarioBErrorCode::HookBoundaryUnsupported, "unsupported hook boundary")
        })?;
        Ok(HookDriverPlan {
            driver_path,
            target_pid,
            target_executable: self.target_executable.clone().unwrap_or_default(),
            boundary,
        })
    }

    pub fn status(&self) -> HookDriverStatus {
        let errors = self.validation_errors();
        let target_pid = self.target_pid.as_deref().and_then(|raw| raw.trim().parse::<u32>().ok()).filter(|pid| *pid > 0);
        let boundary = self.boundary.as_deref().and_then(HookBoundary::parse);
        HookDriverStatus {
            preflight_ready: errors.is_empty(),
            attached: false, // real attach requires the native driver + safety gate + minhook backend
            boundary,
            driver_dll: self.driver_dll.clone(),
            target_pid,
            target_executable: self.target_executable.clone(),
            errors,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HookDriverPlan {
    pub driver_path: PathBuf,
    pub target_pid: u32,
    pub target_executable: String,
    pub boundary: HookBoundary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookDriverStatus {
    /// Config preflight only: the DLL and target are configured, not attached.
    pub preflight_ready: bool,
    /// Always false here: attaching without the native safety gate would lie.
    pub attached: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub boundary: Option<HookBoundary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub driver_dll: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_executable: Option<String>,
    pub errors: Vec<ScenarioBError>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LocalNmtConfig {
    pub runtime_path: Option<String>,
    pub model_path: Option<String>,
    pub model_id: Option<String>,
    pub quantization: Option<String>,
}

impl LocalNmtConfig {
    pub fn from_env() -> Self {
        fn non_empty(name: &str) -> Option<String> {
            std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
        }
        Self {
            runtime_path: non_empty(ENV_NMT_RUNTIME),
            model_path: non_empty(ENV_NMT_MODEL),
            model_id: non_empty(ENV_NMT_MODEL_ID),
            quantization: non_empty(ENV_NMT_QUANTIZATION),
        }
    }

    fn is_quantized_descriptor(value: &str) -> bool {
        let lower = value.trim().to_ascii_lowercase();
        ["q4", "q5", "q6", "q8", "int4", "int8"].iter().any(|tag| lower.contains(tag))
    }

    pub fn validation_errors(&self) -> Vec<ScenarioBError> {
        let mut errors = Vec::new();
        match self.runtime_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            None => errors.push(ScenarioBError::new(
                ScenarioBErrorCode::NmtRuntimeNotConfigured,
                "local NMT runtime is not configured: set INFRAME_LOCAL_NMT_RUNTIME to the quantized NMT worker executable",
            )),
            Some(path) if !Path::new(path).is_file() => errors.push(ScenarioBError::new(
                ScenarioBErrorCode::NmtRuntimeUnavailable,
                format!("local NMT runtime is unavailable at {path}"),
            )),
            _ => {}
        }
        match self.model_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            None => errors.push(ScenarioBError::new(
                ScenarioBErrorCode::NmtModelNotConfigured,
                "local quantized NMT model is not configured: set INFRAME_LOCAL_NMT_MODEL to the installed model file/directory",
            )),
            Some(path) if !Path::new(path).exists() => errors.push(ScenarioBError::new(
                ScenarioBErrorCode::NmtModelUnavailable,
                format!("local quantized NMT model is unavailable at {path}"),
            )),
            _ => {}
        }
        if self.model_id.as_deref().map(str::trim).filter(|s| !s.is_empty()).is_none() {
            errors.push(ScenarioBError::new(
                ScenarioBErrorCode::NmtModelIdNotConfigured,
                "local NMT cache identity is not configured: set INFRAME_LOCAL_NMT_MODEL_ID to the stable model/quantization id",
            ));
        }
        match self.quantization.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            None => errors.push(ScenarioBError::new(
                ScenarioBErrorCode::NmtQuantizationNotConfigured,
                "local NMT quantization is not configured: set INFRAME_LOCAL_NMT_QUANTIZATION (for example q4_k_m or int8)",
            )),
            Some(value) if !Self::is_quantized_descriptor(value) => errors.push(ScenarioBError::new(
                ScenarioBErrorCode::NmtModelNotQuantized,
                format!("INFRAME_LOCAL_NMT_QUANTIZATION {value:?} does not describe a supported quantized model (q4/q5/q6/q8/int4/int8)"),
            )),
            _ => {}
        }
        errors
    }

    fn validated(&self) -> Result<ValidatedLocalNmt, ScenarioBError> {
        if let Some(first) = self.validation_errors().into_iter().next() {
            return Err(first);
        }
        Ok(ValidatedLocalNmt {
            runtime_path: PathBuf::from(self.runtime_path.as_deref().unwrap_or_default().trim()),
            model_path: self.model_path.clone().unwrap_or_default(),
            model_id: self.model_id.clone().unwrap_or_default(),
            quantization: self.quantization.clone().unwrap_or_default(),
        })
    }

    pub fn status(&self) -> LocalNmtStatus {
        let errors = self.validation_errors();
        LocalNmtStatus {
            available: errors.is_empty(),
            model_id: self.model_id.clone(),
            quantization: self.quantization.clone(),
            runtime_path: self.runtime_path.clone(),
            model_path: self.model_path.clone(),
            errors,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ValidatedLocalNmt {
    runtime_path: PathBuf,
    model_path: String,
    model_id: String,
    quantization: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalNmtStatus {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quantization: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_path: Option<String>,
    pub errors: Vec<ScenarioBError>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NmtTranslationItem {
    pub id: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_lang: Option<String>,
    pub target_lang: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub domain_hint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NmtTranslationResult {
    pub id: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NmtTranslateRequest {
    pub items: Vec<NmtTranslationItem>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct NmtWorkerRequest<'a> {
    id: &'a str,
    #[serde(rename = "type")]
    kind: &'static str,
    model_id: &'a str,
    items: &'a [NmtTranslationItem],
}

#[derive(Debug, Deserialize)]
struct NmtWorkerResponse {
    #[serde(default)]
    id: Option<String>,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    translations: Option<BTreeMap<String, String>>,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    message: Option<String>,
}

fn pair_supported(item: &NmtTranslationItem) -> bool {
    let source = item.source_lang.as_deref().unwrap_or("");
    SUPPORTED_LANGUAGE_PAIRS.iter().any(|pair| *pair == format!("{source}->{}", item.target_lang))
}

fn truncated_diagnostic(raw: &[u8]) -> String {
    let text = String::from_utf8_lossy(raw);
    let text = text.trim();
    text.chars().take(MAX_DIAGNOSTIC_BYTES).collect()
}

fn parse_worker_stdout(
    stdout: &str,
    request_id: &str,
    items: &[NmtTranslationItem],
) -> Result<Vec<NmtTranslationResult>, ScenarioBError> {
    let mut matched: Option<NmtWorkerResponse> = None;
    let mut malformed: Option<String> = None;
    for line in stdout.lines().map(str::trim).filter(|line| !line.is_empty()) {
        match serde_json::from_str::<NmtWorkerResponse>(line) {
            Ok(response) if response.id.as_deref() == Some(request_id) => {
                matched = Some(response);
                break;
            }
            Ok(_) => {}
            Err(error) => malformed = Some(error.to_string()),
        }
    }
    let response = matched.ok_or_else(|| ScenarioBError::new(
        ScenarioBErrorCode::NmtWorkerProtocolError,
        malformed.map(|error| format!("local NMT worker returned no matching result frame: {error}"))
            .unwrap_or_else(|| format!("local NMT worker returned no result frame for request {request_id}")),
    ))?;
    match response.kind.as_str() {
        "result" => {
            let translations = response.translations.ok_or_else(|| ScenarioBError::new(
                ScenarioBErrorCode::NmtWorkerProtocolError,
                "local NMT worker result frame has no translations map",
            ))?;
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let text = translations.get(&item.id).filter(|text| !text.is_empty()).ok_or_else(|| {
                    ScenarioBError::new(
                        ScenarioBErrorCode::NmtWorkerProtocolError,
                        format!("local NMT worker omitted a translation for item id {:?}", item.id),
                    )
                })?;
                out.push(NmtTranslationResult { id: item.id.clone(), text: text.clone() });
            }
            Ok(out)
        }
        "error" => {
            let code = response.code.unwrap_or_else(|| "WORKER_ERROR".into());
            let message = response.message.unwrap_or_else(|| "local NMT worker reported an error".into());
            Err(ScenarioBError::new(
                ScenarioBErrorCode::NmtWorkerFailed,
                format!("local NMT worker error {code}: {message}"),
            ))
        }
        other => Err(ScenarioBError::new(
            ScenarioBErrorCode::NmtWorkerProtocolError,
            format!("local NMT worker returned unknown frame type {other:?}"),
        )),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalNmtFastPath {
    config: LocalNmtConfig,
}

impl LocalNmtFastPath {
    pub fn from_env() -> Self { Self { config: LocalNmtConfig::from_env() } }
    pub fn with_config(config: LocalNmtConfig) -> Self { Self { config } }
    pub fn config(&self) -> &LocalNmtConfig { &self.config }
    pub fn status(&self) -> LocalNmtStatus { self.config.status() }

    /// Translation batch over the local worker NDJSON protocol. Missing runtime/
    /// model/quantization or any worker error returns a typed error; the source
    /// text is never echoed as a fake translation.
    pub fn translate_batch(&self, items: &[NmtTranslationItem]) -> Result<Vec<NmtTranslationResult>, ScenarioBError> {
        let validated = self.config.validated()?;
        if items.is_empty() || items.len() > MAX_NMT_ITEMS {
            return Err(ScenarioBError::new(
                ScenarioBErrorCode::NmtInvalidRequest,
                format!("local NMT batch must contain 1..={MAX_NMT_ITEMS} items"),
            ));
        }
        let mut seen_ids = std::collections::BTreeSet::new();
        for item in items {
            if item.id.trim().is_empty() || item.text.trim().is_empty() || item.text.len() > MAX_NMT_TEXT_BYTES {
                return Err(ScenarioBError::new(
                    ScenarioBErrorCode::NmtInvalidRequest,
                    "local NMT item requires a non-empty id/text and bounded text bytes",
                ));
            }
            if !seen_ids.insert(item.id.clone()) {
                return Err(ScenarioBError::new(
                    ScenarioBErrorCode::NmtInvalidRequest,
                    format!("duplicate local NMT item id {:?}", item.id),
                ));
            }
            if !pair_supported(item) {
                return Err(ScenarioBError::new(
                    ScenarioBErrorCode::NmtUnsupportedLanguagePair,
                    format!("unsupported local NMT pair {:?}->{:?}; supported: {}", item.source_lang.as_deref().unwrap_or("auto"), item.target_lang, SUPPORTED_LANGUAGE_PAIRS.join(", ")),
                ));
            }
        }

        let sequence = NMT_REQUEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let request_id = format!("scenario-b-{sequence}");
        let request = NmtWorkerRequest {
            id: &request_id,
            kind: "translate_batch",
            model_id: &validated.model_id,
            items,
        };
        let payload = serde_json::to_vec(&request).map_err(|error| {
            ScenarioBError::new(ScenarioBErrorCode::NmtWorkerProtocolError, format!("serialize local NMT request failed: {error}"))
        })?;
        let mut command = Command::new(&validated.runtime_path);
        command
            .arg("--model").arg(&validated.model_path)
            .arg("--model-id").arg(&validated.model_id)
            .arg("--quantization").arg(&validated.quantization)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: local fast path never flashes a console
        }
        let mut child = command.spawn().map_err(|error| ScenarioBError::new(
            ScenarioBErrorCode::NmtWorkerSpawnFailed,
            format!("local NMT worker spawn failed for {}: {error}", validated.runtime_path.display()),
        ))?;
        {
            let Some(mut stdin) = child.stdin.take() else {
                let _ = child.kill();
                let _ = child.wait();
                return Err(ScenarioBError::new(ScenarioBErrorCode::NmtWorkerSpawnFailed, "local NMT worker stdin unavailable"));
            };
            if let Err(error) = stdin.write_all(&payload).and_then(|()| stdin.write_all(b"\n")).and_then(|()| stdin.flush()) {
                drop(stdin);
                let _ = child.kill();
                let _ = child.wait();
                return Err(ScenarioBError::new(ScenarioBErrorCode::NmtWorkerFailed, format!("writing local NMT worker request failed: {error}")));
            }
        }
        let output = child.wait_with_output().map_err(|error| ScenarioBError::new(
            ScenarioBErrorCode::NmtWorkerFailed,
            format!("waiting for local NMT worker failed: {error}"),
        ))?;
        if !output.status.success() {
            let diagnostic = truncated_diagnostic(&output.stderr);
            return Err(ScenarioBError::new(
                ScenarioBErrorCode::NmtWorkerFailed,
                format!("local NMT worker exited with {:?}; stderr: {diagnostic}", output.status.code()),
            ));
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        parse_worker_stdout(&stdout, &request_id, items)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioBStatus {
    pub scenario: String,
    pub hook_driver: HookDriverStatus,
    pub local_nmt: LocalNmtStatus,
}

pub fn scenario_b_status_from_configs(hook: &HookDriverConfig, nmt: &LocalNmtConfig) -> ScenarioBStatus {
    ScenarioBStatus {
        scenario: "B".into(),
        hook_driver: hook.status(),
        local_nmt: nmt.status(),
    }
}

pub fn scenario_b_status() -> ScenarioBStatus {
    scenario_b_status_from_configs(&HookDriverConfig::from_env(), &LocalNmtConfig::from_env())
}

/// IPC contract for `layer1.scenarioB.*` RPC methods. Returns structured errors;
/// token parsing/worker failures are never converted into a fake translation.
pub fn dispatch_rpc(method: &str, params: &Value) -> Result<Value, ScenarioBError> {
    use crate::protocol::{METHOD_SCENARIO_B_HOOK_DRIVER_PREFLIGHT, METHOD_SCENARIO_B_STATUS, METHOD_SCENARIO_B_TRANSLATE};
    match method {
        METHOD_SCENARIO_B_STATUS => serde_json::to_value(scenario_b_status()).map_err(|error| {
            ScenarioBError::new(ScenarioBErrorCode::NmtWorkerProtocolError, format!("serialize Scenario B status failed: {error}"))
        }),
        METHOD_SCENARIO_B_HOOK_DRIVER_PREFLIGHT => {
            let plan = HookDriverConfig::from_env().validate()?;
            Ok(serde_json::json!({
                "preflightReady": true,
                "attached": false,
                "boundary": plan.boundary.as_str(),
                "targetPid": plan.target_pid,
                "targetExecutable": plan.target_executable,
                "driverPath": plan.driver_path.to_string_lossy(),
            }))
        }
        METHOD_SCENARIO_B_TRANSLATE => {
            let request: NmtTranslateRequest = serde_json::from_value(params.clone()).map_err(|error| {
                ScenarioBError::new(ScenarioBErrorCode::NmtInvalidRequest, format!("invalid scenarioB.translate params: {error}"))
            })?;
            let translations = LocalNmtFastPath::from_env().translate_batch(&request.items)?;
            Ok(serde_json::json!({ "translations": translations }))
        }
        other => Err(ScenarioBError::new(ScenarioBErrorCode::UnknownMethod, format!("unknown Scenario B method {other:?}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_workspace() -> tempfile::TempDir { tempfile::tempdir().unwrap() }

    fn ready_hook(driver: &Path) -> HookDriverConfig {
        HookDriverConfig {
            driver_dll: Some(driver.to_string_lossy().to_string()),
            target_pid: Some("4242".into()),
            target_executable: Some("sample_vn.exe".into()),
            boundary: Some("direct_write_text_l4".into()),
        }
    }

    fn ready_nmt(runtime: &Path, model: &Path) -> LocalNmtConfig {
        LocalNmtConfig {
            runtime_path: Some(runtime.to_string_lossy().to_string()),
            model_path: Some(model.to_string_lossy().to_string()),
            model_id: Some("nmt-ja-zh-int8-v1".into()),
            quantization: Some("int8".into()),
        }
    }

    #[test]
    fn hook_driver_preflight_fails_closed_for_every_missing_field() {
        let empty = HookDriverConfig::default();
        let errors = empty.validation_errors();
        assert_eq!(errors.len(), 4, "driver/target pid/exe/boundary all missing must be explicit");
        let codes: Vec<_> = errors.iter().map(|error| error.code).collect();
        assert!(codes.contains(&ScenarioBErrorCode::HookDriverNotConfigured));
        assert!(codes.contains(&ScenarioBErrorCode::HookTargetNotConfigured));
        assert!(codes.contains(&ScenarioBErrorCode::HookBoundaryNotConfigured));
        assert_eq!(empty.validate().unwrap_err().code, ScenarioBErrorCode::HookDriverNotConfigured);
        let status = empty.status();
        assert!(!status.preflight_ready);
        assert!(!status.attached);
        assert_eq!(status.errors.len(), 4);
    }

    #[test]
    fn hook_driver_preflight_requires_existing_dll_and_known_l3_l4_boundary() {
        let dir = temp_workspace();
        let missing = ready_hook(&dir.path().join("missing-driver.dll"));
        let error = missing.validate().unwrap_err();
        assert_eq!(error.code, ScenarioBErrorCode::HookDriverUnavailable);
        let dll = dir.path().join("inframe-hook-driver.dll");
        std::fs::write(&dll, b"fixture").unwrap();
        let plan = ready_hook(&dll).validate().unwrap();
        assert_eq!(plan.target_pid, 4242);
        assert_eq!(plan.boundary, HookBoundary::DirectWriteTextL4);
        for (raw, expected) in [
            ("engine_text_l3", HookBoundary::EngineTextL3),
            ("directwrite_text_l4", HookBoundary::DirectWriteTextL4),
            ("dxgi_present_l4", HookBoundary::DxgiPresentL4),
        ] {
            assert_eq!(HookBoundary::parse(raw), Some(expected));
        }
        let mut bad_pid = ready_hook(&dll);
        bad_pid.target_pid = Some("zero-or-negative".into());
        assert_eq!(bad_pid.validate().unwrap_err().code, ScenarioBErrorCode::HookTargetInvalid);
        let mut bad_boundary = ready_hook(&dll);
        bad_boundary.boundary = Some("scenario_g_wallpaper".into());
        assert_eq!(bad_boundary.validate().unwrap_err().code, ScenarioBErrorCode::HookBoundaryUnsupported);
        let status = ready_hook(&dll).status();
        assert!(status.preflight_ready);
        assert!(!status.attached, "config preflight never claims an attached hook");
    }

    #[test]
    fn local_nmt_preflight_reports_missing_runtime_model_identity_and_quantization() {
        let dir = temp_workspace();
        let model = dir.path().join("ja-zh-q4.gguf");
        let runtime = dir.path().join("nmt-worker.exe");
        let empty = LocalNmtConfig::default();
        let codes: Vec<_> = empty.validation_errors().into_iter().map(|error| error.code).collect();
        assert!(codes.contains(&ScenarioBErrorCode::NmtRuntimeNotConfigured));
        assert!(codes.contains(&ScenarioBErrorCode::NmtModelNotConfigured));
        assert!(codes.contains(&ScenarioBErrorCode::NmtModelIdNotConfigured));
        assert!(codes.contains(&ScenarioBErrorCode::NmtQuantizationNotConfigured));
        assert!(!empty.status().available);

        let mut valid = ready_nmt(&runtime, &model);
        let error = valid.validation_errors();
        assert!(error.iter().any(|e| e.code == ScenarioBErrorCode::NmtRuntimeUnavailable));
        assert!(error.iter().any(|e| e.code == ScenarioBErrorCode::NmtModelUnavailable));
        std::fs::write(&runtime, b"fixture").unwrap();
        std::fs::write(&model, b"fixture").unwrap();
        assert!(valid.validation_errors().is_empty());
        assert!(LocalNmtFastPath::with_config(valid.clone()).status().available);
        valid.quantization = Some("fp32".into());
        assert_eq!(valid.validation_errors().single_code(), ScenarioBErrorCode::NmtModelNotQuantized);
    }

    trait ErrorVecExt { fn single_code(&self) -> ScenarioBErrorCode; }
    impl ErrorVecExt for Vec<ScenarioBError> {
        fn single_code(&self) -> ScenarioBErrorCode {
            assert_eq!(self.len(), 1, "expected exactly one error: {self:?}");
            self[0].code
        }
    }

    #[test]
    fn unsupported_pair_and_empty_batch_fail_before_any_worker_spawn() {
        let dir = temp_workspace();
        let runtime = dir.path().join("nmt-worker.exe");
        let model = dir.path().join("ja-zh-q4.gguf");
        std::fs::write(&runtime, b"fixture").unwrap();
        std::fs::write(&model, b"fixture").unwrap();
        let fast = LocalNmtFastPath::with_config(ready_nmt(&runtime, &model));
        let error = fast.translate_batch(&[]).unwrap_err();
        assert_eq!(error.code, ScenarioBErrorCode::NmtInvalidRequest);
        let item = NmtTranslationItem {
            id: "a".into(), text: "おはよう".into(), source_lang: Some("fr".into()),
            target_lang: "zh-CN".into(), domain_hint: None,
        };
        let error = fast.translate_batch(&[item]).unwrap_err();
        assert_eq!(error.code, ScenarioBErrorCode::NmtUnsupportedLanguagePair);
    }

    #[test]
    fn worker_response_requires_matching_id_and_every_translation_never_identity_fallback() {
        let item = NmtTranslationItem {
            id: "line-1".into(), text: "おはよう".into(), source_lang: Some("ja".into()),
            target_lang: "zh-CN".into(), domain_hint: Some("game_dialogue".into()),
        };
        let ok = r#"{"id":"scenario-b-7","type":"result","translations":{"line-1":"早上好"}}"#;
        let result = parse_worker_stdout(ok, "scenario-b-7", std::slice::from_ref(&item)).unwrap();
        assert_eq!(result[0].text, "早上好");
        assert_ne!(result[0].text, item.text, "worker result is not an identity fallback");
        let missing = r#"{"id":"scenario-b-7","type":"result","translations":{}}"#;
        assert_eq!(parse_worker_stdout(missing, "scenario-b-7", std::slice::from_ref(&item)).unwrap_err().code, ScenarioBErrorCode::NmtWorkerProtocolError);
        let wrong_id = r#"{"id":"another","type":"result","translations":{"line-1":"早上好"}}"#;
        assert_eq!(parse_worker_stdout(wrong_id, "scenario-b-7", std::slice::from_ref(&item)).unwrap_err().code, ScenarioBErrorCode::NmtWorkerProtocolError);
        let worker_error = r#"{"id":"scenario-b-7","type":"error","code":"MODEL_LOAD_FAILED","message":"bad weights"}"#;
        let error = parse_worker_stdout(worker_error, "scenario-b-7", &[item]).unwrap_err();
        assert_eq!(error.code, ScenarioBErrorCode::NmtWorkerFailed);
        assert!(error.message.contains("MODEL_LOAD_FAILED"));
    }

    #[test]
    fn ipc_status_shape_reports_both_boundaries_and_never_fakes_attached() {
        let status = scenario_b_status_from_configs(&HookDriverConfig::default(), &LocalNmtConfig::default());
        let wire = serde_json::to_value(&status).unwrap();
        assert_eq!(wire["scenario"], "B");
        assert_eq!(wire["hookDriver"]["attached"], false);
        assert_eq!(wire["hookDriver"]["preflightReady"], false);
        assert_eq!(wire["localNmt"]["available"], false);
        assert!(!wire["localNmt"]["errors"].as_array().unwrap().is_empty());
        let error = dispatch_rpc("layer1.scenarioB.unknown", &json!({})).unwrap_err();
        assert_eq!(error.code, ScenarioBErrorCode::UnknownMethod);
        let error = dispatch_rpc("layer1.scenarioB.translate", &json!({})).unwrap_err();
        assert_eq!(error.code, ScenarioBErrorCode::NmtInvalidRequest, "malformed request fails before any env-dependent spawn");
    }

    #[test]
    fn unconfigured_local_nmt_translate_fails_loudly_without_echoing_source() {
        let fast = LocalNmtFastPath::with_config(LocalNmtConfig::default());
        let item = NmtTranslationItem {
            id: "line-1".into(), text: "おはよう".into(), source_lang: Some("ja".into()),
            target_lang: "zh-CN".into(), domain_hint: None,
        };
        let error = fast.translate_batch(&[item]).unwrap_err();
        assert_eq!(error.code, ScenarioBErrorCode::NmtRuntimeNotConfigured);
        assert!(!error.message.contains("おはよう"), "errors must not echo source text as a fake translation");
    }
}
