//! `ort`-backed ONNX Runtime DirectML host.
//!
//! The real implementation is compiled only with the non-default
//! `onnx-directml` cargo feature (`ort = "2.0.0-rc.9"`, feature `directml`,
//! which downloads the official ONNX Runtime DirectML native build at compile
//! time). Without the feature a fail-closed stub with the identical API is
//! compiled instead, so callers can link uniformly and surface a typed
//! [`AiError::BackendUnavailable`] over IPC instead of failing to build.
//!
//! Build notes (verified in the authoring sandbox):
//! - `ort = "=2.0.0-rc.9"` is pinned exactly. A caret requirement resolves to
//!   newer `2.0.0-rc.x` releases whose `ort-sys` requires an explicit TLS
//!   feature for `download-binaries`; `ort-sys` is pinned to `=2.0.0-rc.9` too.
//! - `ort-sys` 2.0.0-rc.9 only ships prebuilt ONNX Runtime binaries for
//!   `*-windows-msvc` targets. The authoring machine's Rust host toolchain is
//!   `x86_64-pc-windows-gnu`, so a real build stops in `ort-sys`'s build script
//!   with `downloaded binaries not available for target x86_64-pc-windows-gnu`.
//! - The code in this file *has* been type-checked against the real `ort`
//!   2.0.0-rc.9 crate with `cargo check --all-targets --features onnx-directml`
//!   and `ORT_LIB_LOCATION=<stub dir>` (which makes `ort-sys` generate its
//!   bindings without downloading natives; `cargo check` does not link).
//! - It has NOT been linked against ONNX Runtime or executed. A real build
//!   needs either an `x86_64-pc-windows-msvc` toolchain (prebuilt binaries) or
//!   a local ONNX Runtime 1.20 DirectML build via `ORT_LIB_LOCATION`.

#[cfg(feature = "onnx-directml")]
use std::collections::HashMap;
#[cfg(feature = "onnx-directml")]
use std::path::Path;

use super::error::AiError;
use super::host::{ModelHost, ModelRegistry};
use super::tensor::{Inputs, Outputs};
#[cfg(not(feature = "onnx-directml"))]
use std::path::Path;

#[cfg(not(feature = "onnx-directml"))]
const UNAVAILABLE: &str = "win-layer1 was built without the `onnx-directml` cargo feature; rebuild with `cargo build --features onnx-directml` on Windows with access to the ONNX Runtime DirectML native binaries";

/// DirectML model host.
///
/// When built without `onnx-directml` every operation fails closed with
/// [`AiError::BackendUnavailable`].
#[cfg(not(feature = "onnx-directml"))]
#[derive(Debug)]
pub struct DirectMlModelHost {
    device_id: i32,
    registry: ModelRegistry,
}

#[cfg(not(feature = "onnx-directml"))]
impl DirectMlModelHost {
    /// Creates a host with no loaded models.
    pub fn new(device_id: i32) -> Self {
        Self::with_registry(device_id, ModelRegistry::builtin())
    }

    /// Creates a host with a custom registry.
    pub fn with_registry(device_id: i32, registry: ModelRegistry) -> Self {
        Self { device_id, registry }
    }

    /// DirectML adapter index this host would target.
    pub fn device_id(&self) -> i32 {
        self.device_id
    }

    /// Model registry used for input/output validation.
    pub fn registry(&self) -> &ModelRegistry {
        &self.registry
    }

    /// Always fails with [`AiError::BackendUnavailable`] in this build (after
    /// validating the model id against the registry).
    pub fn load_model(&mut self, model_id: &str, _model_path: &Path) -> Result<(), AiError> {
        let _ = self.registry.require(model_id)?;
        Err(AiError::BackendUnavailable {
            detail: UNAVAILABLE.to_string(),
        })
    }

    /// Ids of models loaded into this host (always empty without the feature).
    pub fn loaded_models(&self) -> Vec<String> {
        Vec::new()
    }
}

#[cfg(not(feature = "onnx-directml"))]
impl ModelHost for DirectMlModelHost {
    fn run(&self, _model_id: &str, _inputs: Inputs) -> Result<Outputs, AiError> {
        Err(AiError::BackendUnavailable {
            detail: UNAVAILABLE.to_string(),
        })
    }
}

#[cfg(feature = "onnx-directml")]
use ort::execution_providers::DirectMLExecutionProvider;
#[cfg(feature = "onnx-directml")]
use ort::session::Session;
#[cfg(feature = "onnx-directml")]
use ort::value::{DynValue, Tensor as OrtTensor};

#[cfg(feature = "onnx-directml")]
use super::tensor::{DType, Tensor};

/// DirectML model host backed by `ort` sessions (one session per loaded model).
#[cfg(feature = "onnx-directml")]
pub struct DirectMlModelHost {
    device_id: i32,
    registry: ModelRegistry,
    sessions: HashMap<String, Session>,
}

#[cfg(feature = "onnx-directml")]
fn backend(model_id: &str, what: &str, err: ort::Error) -> AiError {
    AiError::Backend {
        model_id: model_id.to_string(),
        detail: format!("{what}: {err}"),
    }
}

#[cfg(feature = "onnx-directml")]
impl DirectMlModelHost {
    /// Creates a host with no loaded models.
    pub fn new(device_id: i32) -> Self {
        Self::with_registry(device_id, ModelRegistry::builtin())
    }

    /// Creates a host with a custom registry.
    pub fn with_registry(device_id: i32, registry: ModelRegistry) -> Self {
        Self {
            device_id,
            registry,
            sessions: HashMap::new(),
        }
    }

    /// DirectML adapter index this host targets.
    pub fn device_id(&self) -> i32 {
        self.device_id
    }

    /// Model registry used for input/output validation.
    pub fn registry(&self) -> &ModelRegistry {
        &self.registry
    }

    /// Loads `model_path` (an ONNX file) as `model_id`, binding the DirectML
    /// execution provider on adapter `device_id`.
    pub fn load_model(&mut self, model_id: &str, model_path: &Path) -> Result<(), AiError> {
        let _spec = self.registry.require(model_id)?;
        if !model_path.is_file() {
            return Err(AiError::invalid(
                "directml.load_model",
                format!("model file not found: {}", model_path.display()),
            ));
        }
        let session = Session::builder()
            .map_err(|e| backend(model_id, "create session builder", e))?
            .with_memory_pattern(false)
            .map_err(|e| backend(model_id, "disable memory pattern (required by DirectML)", e))?
            .with_execution_providers([DirectMLExecutionProvider::default()
                .with_device_id(self.device_id)
                .build()])
            .map_err(|e| backend(model_id, "register DirectML execution provider", e))?
            .with_intra_threads(1)
            .map_err(|e| backend(model_id, "set intra-op threads", e))?
            .commit_from_file(model_path)
            .map_err(|e| backend(model_id, "load ONNX model", e))?;
        self.sessions.insert(model_id.to_string(), session);
        Ok(())
    }

    /// Ids of models loaded into this host, sorted.
    pub fn loaded_models(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.sessions.keys().cloned().collect();
        ids.sort();
        ids
    }
}

#[cfg(feature = "onnx-directml")]
fn to_ort_value(tensor: &Tensor) -> Result<DynValue, String> {
    match tensor {
        Tensor::F32 { shape, data } => OrtTensor::<f32>::from_array((shape.clone(), data.clone()))
            .map(|t| t.into_dyn())
            .map_err(|e| format!("pack f32 input: {e}")),
        Tensor::I64 { shape, data } => OrtTensor::<i64>::from_array((shape.clone(), data.clone()))
            .map(|t| t.into_dyn())
            .map_err(|e| format!("pack i64 input: {e}")),
    }
}

#[cfg(feature = "onnx-directml")]
fn from_ort_value(value: &DynValue, dtype: DType) -> Result<Tensor, String> {
    match dtype {
        DType::F32 => {
            let (shape, data) = value
                .try_extract_raw_tensor::<f32>()
                .map_err(|e| format!("extract f32 output: {e}"))?;
            let dims: Vec<usize> = shape.iter().map(|&d| d.max(0) as usize).collect();
            Tensor::f32(dims, data.to_vec()).map_err(|e| e.to_string())
        }
        DType::I64 => {
            let (shape, data) = value
                .try_extract_raw_tensor::<i64>()
                .map_err(|e| format!("extract i64 output: {e}"))?;
            let dims: Vec<usize> = shape.iter().map(|&d| d.max(0) as usize).collect();
            Tensor::i64(dims, data.to_vec()).map_err(|e| e.to_string())
        }
    }
}

#[cfg(feature = "onnx-directml")]
impl ModelHost for DirectMlModelHost {
    fn run(&self, model_id: &str, inputs: Inputs) -> Result<Outputs, AiError> {
        let spec = self.registry.require(model_id)?;
        let session = self.sessions.get(model_id).ok_or_else(|| AiError::ModelNotFound {
            model_id: format!("{model_id} (not loaded; call load_model first)"),
        })?;
        spec.validate_inputs(&inputs)?;

        let mut ort_inputs: Vec<(String, DynValue)> = Vec::with_capacity(inputs.len());
        for (name, tensor) in inputs.iter() {
            let value = to_ort_value(tensor).map_err(|detail| AiError::Backend {
                model_id: model_id.to_string(),
                detail,
            })?;
            ort_inputs.push((name.to_string(), value));
        }

        let ort_outputs = session
            .run(ort_inputs)
            .map_err(|e| backend(model_id, "inference failed", e))?;

        let mut outputs = Outputs::new();
        for out_spec in &spec.outputs {
            let value = ort_outputs
                .get(out_spec.name.as_str())
                .ok_or_else(|| AiError::MissingOutput {
                    model_id: model_id.to_string(),
                    name: out_spec.name.clone(),
                })?;
            let tensor = from_ort_value(value, out_spec.dtype).map_err(|detail| AiError::Backend {
                model_id: model_id.to_string(),
                detail,
            })?;
            outputs.push(out_spec.name.clone(), tensor);
        }
        spec.validate_outputs(&outputs)?;
        Ok(outputs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::host::{ModelRegistry, MODEL_GAZE};

    #[test]
    fn unknown_model_id_is_rejected_before_backend_access() {
        let mut host = DirectMlModelHost::new(0);
        assert_eq!(host.device_id(), 0);
        assert!(host.registry().get(MODEL_GAZE).is_some());
        assert!(matches!(
            host.load_model("no/such-model", Path::new("missing.onnx")),
            Err(AiError::ModelNotFound { .. })
        ));
        assert!(host.loaded_models().is_empty());
    }

    #[cfg(not(feature = "onnx-directml"))]
    #[test]
    fn stub_fails_closed_with_backend_unavailable() {
        let mut host = DirectMlModelHost::new(1);
        assert_eq!(host.device_id(), 1);
        let err = host.load_model(MODEL_GAZE, Path::new("lm_model.onnx")).unwrap_err();
        assert!(matches!(err, AiError::BackendUnavailable { .. }));
        assert_eq!(err.code(), "backend_unavailable");
        let err = host.run(MODEL_GAZE, Inputs::new()).unwrap_err();
        assert!(matches!(err, AiError::BackendUnavailable { .. }));
        let custom = DirectMlModelHost::with_registry(0, ModelRegistry::new());
        assert_eq!(custom.registry().len(), 0);
    }

    #[cfg(feature = "onnx-directml")]
    #[test]
    fn missing_model_file_is_invalid_input() {
        let mut host = DirectMlModelHost::new(0);
        let err = host.load_model(MODEL_GAZE, Path::new("definitely-missing.onnx")).unwrap_err();
        assert!(matches!(err, AiError::InvalidInput { .. }));
        // A custom (empty) registry is accepted and reports no specs.
        let mut custom = DirectMlModelHost::with_registry(0, ModelRegistry::new());
        assert_eq!(custom.registry().len(), 0);
        assert!(matches!(
            custom.load_model(MODEL_GAZE, Path::new("missing.onnx")),
            Err(AiError::ModelNotFound { .. })
        ));
    }
}
