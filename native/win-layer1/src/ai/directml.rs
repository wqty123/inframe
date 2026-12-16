//! `ort`-backed ONNX Runtime DirectML host.
//!
//! The real implementation is compiled only with the non-default
//! `onnx-directml` cargo feature (`ort = "2.0.0-rc.9"`, feature `directml`,
//! which downloads the official ONNX Runtime DirectML native build at compile
//! time). Without the feature a fail-closed stub with the identical API is
//! compiled instead, so callers can link uniformly and surface a typed
//! [`AiError::BackendUnavailable`] over IPC instead of failing to build.
//!
//! Build notes (verified on Windows 11 build 26200, `x86_64-pc-windows-gnu`):
//! - `ort = "=2.0.0-rc.9"` is pinned exactly. A caret requirement resolves to
//!   newer `2.0.0-rc.x` releases whose `ort-sys` requires an explicit TLS
//!   feature for `download-binaries`; `ort-sys` is pinned to `=2.0.0-rc.9` too.
//! - `ort-sys` 2.0.0-rc.9 only ships prebuilt ONNX Runtime binaries for
//!   `*-windows-msvc` targets. On a `x86_64-pc-windows-gnu` host, point
//!   `ORT_LIB_LOCATION` at a directory holding the ONNX Runtime 1.20.1 DirectML
//!   native files (`onnxruntime.dll` + the MSVC import library copied as
//!   `libonnxruntime.a`, so the directory has no `onnxruntime.lib`, otherwise
//!   `ort-sys` emits a static link that GNU ld cannot satisfy) and set
//!   `ORT_PREFER_DYNAMIC_LINK=1`; the exe then imports `onnxruntime.dll`.
//! - Linking and execution are verified: `cargo test --features onnx-directml
//!   -- --ignored executes_tiny_gaze` loads a hand-encoded minimal ONNX graph
//!   (see `tests::tiny_onnx`), commits the session with the DirectML execution
//!   provider registered on adapter 0 and checks the returned tensors.
//! - Runtime caveat: the exe imports `onnxruntime.dll` by name and Windows
//!   resolves System32 before PATH, where Windows 11 ships an inbox ORT 1.17.1
//!   (API 17, while `ort` rc.9 requests API 20). Deployments must place the
//!   1.20.1 DirectML `onnxruntime.dll` next to `win-layer1.exe` (or in the
//!   application directory) so it wins the search order.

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

#[cfg(all(test, feature = "onnx-directml"))]
mod tiny_onnx {
    //! Hand-encoded minimal ONNX protobuf (no `onnx`/`prost` dependency) so the
    //! `onnx-directml` build can exercise a real ONNX Runtime DirectML session
    //! end to end without shipping model weights: a tiny graph whose input is
    //! the gaze tracker's `input [1,3,224,224]` tensor and whose outputs are
    //! `gaze [1,2]`, `confidence [1]`, `uncertainty [1]`, `landmarks [1,68,3]`.

    fn varint(mut v: u64, out: &mut Vec<u8>) {
        loop {
            let byte = (v & 0x7f) as u8;
            v >>= 7;
            if v == 0 {
                out.push(byte);
                break;
            }
            out.push(byte | 0x80);
        }
    }

    fn key(field: u32, wire: u32, out: &mut Vec<u8>) {
        varint(((field as u64) << 3) | wire as u64, out);
    }

    fn v_int(field: u32, v: i64, out: &mut Vec<u8>) {
        key(field, 0, out);
        varint(v as u64, out);
    }

    fn bytes_field(field: u32, bytes: &[u8], out: &mut Vec<u8>) {
        key(field, 2, out);
        varint(bytes.len() as u64, out);
        out.extend_from_slice(bytes);
    }

    fn str_field(field: u32, s: &str, out: &mut Vec<u8>) {
        bytes_field(field, s.as_bytes(), out);
    }

    fn value_info(name: &str, elem_type: i32, dims: &[i64]) -> Vec<u8> {
        let mut shape = Vec::new();
        for &d in dims {
            let mut dim = Vec::new();
            v_int(1, d, &mut dim);
            bytes_field(1, &dim, &mut shape);
        }
        let mut tensor_type = Vec::new();
        v_int(1, elem_type as i64, &mut tensor_type);
        bytes_field(2, &shape, &mut tensor_type);
        let mut type_proto = Vec::new();
        bytes_field(1, &tensor_type, &mut type_proto);
        let mut vi = Vec::new();
        str_field(1, name, &mut vi);
        bytes_field(2, &type_proto, &mut vi);
        vi
    }

    fn node(op: &str, name: &str, inputs: &[&str], outputs: &[&str]) -> Vec<u8> {
        let mut n = Vec::new();
        for i in inputs {
            str_field(1, i, &mut n);
        }
        for o in outputs {
            str_field(2, o, &mut n);
        }
        str_field(3, name, &mut n);
        str_field(4, op, &mut n);
        n
    }

    fn initializer_i64(name: &str, dims: &[i64], data: &[i64]) -> Vec<u8> {
        let mut t = Vec::new();
        for &d in dims {
            v_int(1, d, &mut t);
        }
        v_int(2, 7, &mut t); // TensorProto.DataType.INT64
        let mut packed = Vec::new();
        for &v in data {
            varint(v as u64, &mut packed);
        }
        bytes_field(7, &packed, &mut t); // int64_data (packed)
        str_field(8, name, &mut t);
        t
    }

    fn initializer_f32(name: &str, dims: &[i64], data: &[f32]) -> Vec<u8> {
        let mut t = Vec::new();
        for &d in dims {
            v_int(1, d, &mut t);
        }
        v_int(2, 1, &mut t); // TensorProto.DataType.FLOAT
        let mut packed = Vec::new();
        for &v in data {
            packed.extend_from_slice(&v.to_le_bytes());
        }
        bytes_field(4, &packed, &mut t); // float_data (packed)
        str_field(8, name, &mut t);
        t
    }

    /// Builds a valid ONNX (IR 7, opset 13) model computing the gaze adapter's
    /// outputs from `input [1,3,224,224]`:
    /// `flat = Reshape(input, [1, 150528])`; `gaze = Slice(flat, [0:2])`;
    /// `confidence`/`uncertainty = Reshape(Slice(flat, [0:1]), [1])`;
    /// `landmarks = Identity(constant 0.5 [1,68,3])`.
    pub fn gaze_model() -> Vec<u8> {
        let mut graph = Vec::new();
        for n in [
            node("Reshape", "flat", &["input", "flat_shape"], &["flat"]),
            node("Slice", "slice_gaze", &["flat", "idx0", "idx2", "axis1"], &["gaze"]),
            node("Slice", "slice_stat", &["flat", "idx0", "idx1", "axis1"], &["stat"]),
            node("Reshape", "reshape_conf", &["stat", "shape1"], &["confidence"]),
            node("Reshape", "reshape_unc", &["stat", "shape1"], &["uncertainty"]),
            node("Identity", "id_landmarks", &["landmarks_const"], &["landmarks"]),
        ] {
            bytes_field(1, &n, &mut graph);
        }
        str_field(2, "tiny_gaze", &mut graph);
        for init in [
            initializer_i64("flat_shape", &[2], &[1, 150528]),
            initializer_i64("idx0", &[1], &[0]),
            initializer_i64("idx1", &[1], &[1]),
            initializer_i64("idx2", &[1], &[2]),
            initializer_i64("axis1", &[1], &[1]),
            initializer_i64("shape1", &[1], &[1]),
            initializer_f32("landmarks_const", &[1, 68, 3], &vec![0.5f32; 68 * 3]),
        ] {
            bytes_field(5, &init, &mut graph);
        }
        bytes_field(11, &value_info("input", 1, &[1, 3, 224, 224]), &mut graph);
        bytes_field(12, &value_info("gaze", 1, &[1, 2]), &mut graph);
        bytes_field(12, &value_info("confidence", 1, &[1]), &mut graph);
        bytes_field(12, &value_info("uncertainty", 1, &[1]), &mut graph);
        bytes_field(12, &value_info("landmarks", 1, &[1, 68, 3]), &mut graph);

        let mut model = Vec::new();
        v_int(1, 7, &mut model); // ir_version
        str_field(2, "inframe-test", &mut model); // producer_name
        bytes_field(7, &graph, &mut model);
        let mut opset = Vec::new();
        v_int(2, 13, &mut opset); // domain "" (default), version 13
        bytes_field(8, &opset, &mut model);
        model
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

    // Requires ONNX Runtime >= 1.20 as `onnxruntime.dll` next to the test
    // binary: this exe imports `onnxruntime.dll` by name, and Windows resolves
    // System32 before PATH, where Windows 11 ships an inbox ORT 1.17.1 whose
    // API version (17) does not satisfy `ort` rc.9 (needs API 20). Copy the
    // 1.20.1 DirectML `onnxruntime.dll` beside the test exe and run
    // `cargo test --features onnx-directml -- --ignored executes_tiny_gaze`.
    #[cfg(feature = "onnx-directml")]
    #[test]
    #[ignore = "needs ONNX Runtime >= 1.20 onnxruntime.dll next to the test binary (System32 inbox ORT 1.17 shadows PATH)"]
    fn executes_tiny_gaze_model_on_the_directml_provider() {
        use crate::ai::tensor::{Inputs, Tensor};

        let mut host = DirectMlModelHost::new(0);
        let path = std::env::temp_dir().join(format!("inframe-tiny-gaze-{}.onnx", std::process::id()));
        std::fs::write(&path, tiny_onnx::gaze_model()).expect("write tiny ONNX model");
        let loaded = host.load_model(MODEL_GAZE, &path);
        let _ = std::fs::remove_file(&path);
        loaded.expect("load tiny ONNX model with the DirectML execution provider");
        assert_eq!(host.loaded_models(), vec![MODEL_GAZE.to_string()]);

        let mut pixels = vec![0.0f32; 3 * 224 * 224];
        pixels[0] = 0.25;
        pixels[1] = 0.5;
        let inputs = Inputs::new().with("input", Tensor::f32(vec![1, 3, 224, 224], pixels).unwrap());
        let outputs = host.run(MODEL_GAZE, inputs).expect("run inference on DirectML");

        let (shape, gaze) = outputs.require_f32(MODEL_GAZE, "gaze").unwrap();
        assert_eq!(shape, &[1, 2]);
        assert!((gaze[0] - 0.25).abs() < 1e-6, "gaze[0] = {}", gaze[0]);
        assert!((gaze[1] - 0.5).abs() < 1e-6, "gaze[1] = {}", gaze[1]);
        let (shape, confidence) = outputs.require_f32(MODEL_GAZE, "confidence").unwrap();
        assert_eq!(shape, &[1]);
        assert!((confidence[0] - 0.25).abs() < 1e-6);
        let (shape, uncertainty) = outputs.require_f32(MODEL_GAZE, "uncertainty").unwrap();
        assert_eq!(shape, &[1]);
        assert!((uncertainty[0] - 0.25).abs() < 1e-6);
        let (shape, landmarks) = outputs.require_f32(MODEL_GAZE, "landmarks").unwrap();
        assert_eq!(shape, &[1, 68, 3]);
        assert!(landmarks.iter().all(|v| (*v - 0.5).abs() < 1e-6));
    }
}
