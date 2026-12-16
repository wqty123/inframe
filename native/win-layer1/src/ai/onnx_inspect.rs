//! Dependency-free ONNX graph I/O inspection for P2 model provisioning.
//!
//! The daemon must fail closed when an operator supplies an ONNX file whose
//! tensor names, element types or ranks do not match the registered adapter
//! contract. This module reads the small subset of the ONNX protobuf wire
//! format that describes graph inputs/outputs, without pulling in `onnx`,
//! `prost`, or a Python export toolchain:
//!
//! - `ModelProto.graph` (field 7)
//! - `GraphProto.input` (field 11) / `GraphProto.output` (field 12)
//! - `ValueInfoProto.name` / `.type`
//! - `TypeProto.tensor_type` -> `elem_type` + `TensorShapeProto.dim`
//!
//! Everything else (nodes, initializers, opsets, metadata) is skipped as an
//! opaque length-delimited or fixed-width protobuf field. The inspector only
//! validates the adapter boundary; numerical accuracy of real upstream weights
//! still requires an offline export/validation run described in
//! `docs/ai/model-weights.md`.

use std::path::Path;

use super::error::AiError;
use super::host::ModelSpec;
use super::tensor::DType;

/// One dimension in an ONNX tensor shape.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OnnxDim {
    /// Symbolic dimension (`dim_param`) or a literal integer.
    Value(i64),
    /// Symbolic dimension, e.g. `batch`, `seq`, `N`. Treated as dynamic.
    Param(String),
}

impl OnnxDim {
    /// `true` for dimensions that may take any size at inference time.
    pub fn is_dynamic(&self) -> bool {
        match self {
            Self::Param(_) => true,
            Self::Value(v) => *v <= 0,
        }
    }

    /// Shape-friendly representation used in structured errors.
    pub fn as_usize(&self) -> usize {
        match self {
            Self::Value(v) if *v > 0 => *v as usize,
            _ => 0,
        }
    }
}

/// A graph input or output read from an ONNX file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OnnxTensorIo {
    /// Graph tensor name.
    pub name: String,
    /// Raw ONNX `TensorProto.DataType` value (1 = float, 7 = int64).
    pub elem_type: i32,
    /// Shape dimensions in graph order.
    pub dims: Vec<OnnxDim>,
}

impl OnnxTensorIo {
    /// Maps supported ONNX element types to the runtime tensor dtype.
    pub fn dtype(&self) -> Option<DType> {
        match self.elem_type {
            1 => Some(DType::F32),
            7 => Some(DType::I64),
            _ => None,
        }
    }

    /// Stable human-readable dtype label, including unsupported ONNX types.
    pub fn dtype_label(&self) -> String {
        match self.dtype() {
            Some(dt) => dt.name().to_string(),
            None => format!("onnx_elem_type({})", self.elem_type),
        }
    }

    /// `[1, *, 64] f32`-style description.
    pub fn describe(&self) -> String {
        let dims: Vec<String> = self
            .dims
            .iter()
            .map(|d| match d {
                OnnxDim::Param(name) => name.clone(),
                OnnxDim::Value(v) if *v > 0 => v.to_string(),
                OnnxDim::Value(_) => "*".to_string(),
            })
            .collect();
        format!("[{}] {}", dims.join(", "), self.dtype_label())
    }
}

/// Graph inputs and outputs sorted in declaration order from the ONNX file.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OnnxGraphIo {
    /// Graph inputs.
    pub inputs: Vec<OnnxTensorIo>,
    /// Graph outputs.
    pub outputs: Vec<OnnxTensorIo>,
}

#[derive(Debug, Clone, Copy)]
enum Field<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
    Fixed64,
    Fixed32,
}

struct Fields<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Fields<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    fn take(&mut self, len: usize) -> Result<&'a [u8], AiError> {
        let end = self.pos.checked_add(len).ok_or_else(|| truncated("length overflow"))?;
        if end > self.bytes.len() {
            return Err(truncated("field extends past end of protobuf message"));
        }
        let slice = &self.bytes[self.pos..end];
        self.pos = end;
        Ok(slice)
    }

    fn varint(&mut self) -> Result<u64, AiError> {
        let mut value = 0u64;
        for i in 0..10 {
            let byte = *self.take(1)?.first().expect("take(1) returns one byte");
            value |= ((byte & 0x7f) as u64) << (i * 7);
            if byte & 0x80 == 0 {
                return Ok(value);
            }
        }
        Err(truncated("varint longer than 10 bytes"))
    }

    fn next(&mut self) -> Result<Option<(u32, Field<'a>)>, AiError> {
        if self.pos >= self.bytes.len() {
            return Ok(None);
        }
        let key = self.varint()?;
        let field = (key >> 3) as u32;
        let wire = (key & 0x07) as u32;
        if field == 0 {
            return Err(truncated("protobuf field number 0 is invalid"));
        }
        let value = match wire {
            0 => Field::Varint(self.varint()?),
            1 => {
                self.take(8)?;
                Field::Fixed64
            }
            2 => {
                let len = self.varint()?;
                let len = usize::try_from(len).map_err(|_| truncated("length-delimited field too large"))?;
                Field::Bytes(self.take(len)?)
            }
            5 => {
                self.take(4)?;
                Field::Fixed32
            }
            _ => return Err(truncated(format!("unsupported protobuf wire type {wire}"))),
        };
        Ok(Some((field, value)))
    }
}

fn truncated(detail: impl Into<String>) -> AiError {
    AiError::invalid("ai.validateModel.onnx", detail)
}

fn expect_bytes(field: Field<'_>) -> Result<&[u8], AiError> {
    match field {
        Field::Bytes(bytes) => Ok(bytes),
        _ => Err(truncated("expected a length-delimited protobuf field")),
    }
}

fn parse_string(bytes: &[u8]) -> Result<String, AiError> {
    String::from_utf8(bytes.to_vec()).map_err(|e| truncated(format!("invalid UTF-8 string: {e}")))
}

fn parse_dim(bytes: &[u8]) -> Result<OnnxDim, AiError> {
    let mut fields = Fields::new(bytes);
    let mut value = None;
    let mut param = None;
    while let Some((field, raw)) = fields.next()? {
        match field {
            1 => {
                let Field::Varint(v) = raw else { return Err(truncated("dim_value must be varint")) };
                value = Some(v as i64);
            }
            2 => param = Some(parse_string(expect_bytes(raw)?)?),
            _ => {}
        }
    }
    match (param, value) {
        (Some(name), _) => Ok(OnnxDim::Param(name)),
        (None, Some(v)) => Ok(OnnxDim::Value(v)),
        (None, None) => Err(truncated("tensor dimension has neither dim_value nor dim_param")),
    }
}

fn parse_shape(bytes: &[u8]) -> Result<Vec<OnnxDim>, AiError> {
    let mut fields = Fields::new(bytes);
    let mut dims = Vec::new();
    while let Some((field, raw)) = fields.next()? {
        if field == 1 {
            dims.push(parse_dim(expect_bytes(raw)?)?);
        }
    }
    Ok(dims)
}

fn parse_tensor_type(bytes: &[u8]) -> Result<(i32, Vec<OnnxDim>), AiError> {
    let mut fields = Fields::new(bytes);
    let mut elem_type = None;
    let mut dims = Vec::new();
    while let Some((field, raw)) = fields.next()? {
        match field {
            1 => {
                let Field::Varint(v) = raw else { return Err(truncated("elem_type must be varint")) };
                elem_type = Some(v as i32);
            }
            2 => dims = parse_shape(expect_bytes(raw)?)?,
            _ => {}
        }
    }
    let elem_type = elem_type.ok_or_else(|| truncated("tensor type has no elem_type"))?;
    Ok((elem_type, dims))
}

fn parse_type_proto(bytes: &[u8]) -> Result<(i32, Vec<OnnxDim>), AiError> {
    let mut fields = Fields::new(bytes);
    while let Some((field, raw)) = fields.next()? {
        if field == 1 {
            return parse_tensor_type(expect_bytes(raw)?);
        }
    }
    Err(truncated("value info has no tensor type"))
}

fn parse_value_info(bytes: &[u8]) -> Result<OnnxTensorIo, AiError> {
    let mut fields = Fields::new(bytes);
    let mut name = None;
    let mut type_info = None;
    while let Some((field, raw)) = fields.next()? {
        match field {
            1 => name = Some(parse_string(expect_bytes(raw)?)?),
            2 => type_info = Some(parse_type_proto(expect_bytes(raw)?)?),
            _ => {}
        }
    }
    let name = name.ok_or_else(|| truncated("value info has no name"))?;
    let (elem_type, dims) = type_info.ok_or_else(|| truncated("value info has no type"))?;
    Ok(OnnxTensorIo { name, elem_type, dims })
}

fn parse_graph(bytes: &[u8]) -> Result<OnnxGraphIo, AiError> {
    let mut fields = Fields::new(bytes);
    let mut graph = OnnxGraphIo::default();
    while let Some((field, raw)) = fields.next()? {
        match field {
            11 => graph.inputs.push(parse_value_info(expect_bytes(raw)?)?),
            12 => graph.outputs.push(parse_value_info(expect_bytes(raw)?)?),
            _ => {}
        }
    }
    Ok(graph)
}

/// Reads graph inputs/outputs from in-memory ONNX protobuf bytes.
pub fn inspect_onnx_bytes(bytes: &[u8]) -> Result<OnnxGraphIo, AiError> {
    let mut fields = Fields::new(bytes);
    while let Some((field, raw)) = fields.next()? {
        if field == 7 {
            return parse_graph(expect_bytes(raw)?);
        }
    }
    Err(truncated("ONNX model has no graph field 7"))
}

/// Reads graph inputs/outputs from an ONNX file.
pub fn inspect_onnx_file(path: &Path) -> Result<OnnxGraphIo, AiError> {
    if !path.is_file() {
        return Err(AiError::invalid(
            "ai.validateModel.modelPath",
            format!("model file not found: {}", path.display()),
        ));
    }
    let bytes = std::fs::read(path).map_err(|e| {
        AiError::invalid(
            "ai.validateModel.modelPath",
            format!("cannot read {}: {e}", path.display()),
        )
    })?;
    inspect_onnx_bytes(&bytes).map_err(|e| {
        AiError::invalid(
            "ai.validateModel.onnx",
            format!("{}: {e}", path.display()),
        )
    })
}

fn mismatch(model_id: &str, detail: impl Into<String>) -> AiError {
    AiError::ModelContractMismatch {
        model_id: model_id.to_string(),
        detail: detail.into(),
    }
}

fn check_io(
    model_id: &str,
    kind: &str,
    observed: &[OnnxTensorIo],
    expected: &[super::tensor::TensorSpec],
) -> Result<(), AiError> {
    let mut matched = vec![false; observed.len()];
    for spec in expected {
        let Some(index) = observed.iter().position(|io| io.name == spec.name) else {
            return Err(mismatch(
                model_id,
                format!("missing {kind} `{}` (contract {})", spec.name, spec.describe_shape()),
            ));
        };
        if matched[index] {
            return Err(mismatch(model_id, format!("duplicate {kind} `{}`", spec.name)));
        }
        matched[index] = true;
        let io = &observed[index];
        match io.dtype() {
            Some(dt) if dt == spec.dtype => {}
            Some(dt) => {
                return Err(AiError::DtypeMismatch {
                    tensor: spec.name.clone(),
                    expected: spec.dtype.name(),
                    got: dt.name(),
                })
            }
            None => {
                return Err(mismatch(
                    model_id,
                    format!(
                        "{} `{}` has unsupported dtype {} (contract {})",
                        kind,
                        spec.name,
                        io.dtype_label(),
                        spec.describe_shape()
                    ),
                ))
            }
        }
        if io.dims.len() != spec.shape.len() {
            return Err(AiError::ShapeMismatch {
                tensor: spec.name.clone(),
                expected: spec.describe_shape(),
                got: io.dims.iter().map(OnnxDim::as_usize).collect(),
            });
        }
        for (dim_index, (want, got)) in spec.shape.iter().zip(io.dims.iter()).enumerate() {
            let compatible = *want == 0 || got.is_dynamic() || got.as_usize() == *want;
            if !compatible {
                return Err(AiError::ShapeMismatch {
                    tensor: spec.name.clone(),
                    expected: spec.describe_shape(),
                    got: io.dims.iter().map(OnnxDim::as_usize).collect(),
                });
            }
            let _ = dim_index;
        }
    }
    if let Some(index) = matched.iter().position(|seen| !seen) {
        return Err(mismatch(
            model_id,
            format!("unexpected {kind} `{}` not present in the adapter contract", observed[index].name),
        ));
    }
    Ok(())
}

/// Verifies that an ONNX file's graph I/O exactly matches `spec`.
///
/// Returns the parsed graph I/O so callers can surface it in `ai/validate-model`.
pub fn validate_onnx_contract(path: &Path, spec: &ModelSpec) -> Result<OnnxGraphIo, AiError> {
    spec.validate()?;
    let graph = inspect_onnx_file(path)?;
    check_io(&spec.id, "input", &graph.inputs, &spec.inputs)?;
    check_io(&spec.id, "output", &graph.outputs, &spec.outputs)?;
    Ok(graph)
}

/// Verifies already-parsed graph I/O against `spec` (useful in tests and tooling).
pub fn validate_graph_io(spec: &ModelSpec, graph: &OnnxGraphIo) -> Result<(), AiError> {
    spec.validate()?;
    check_io(&spec.id, "input", &graph.inputs, &spec.inputs)?;
    check_io(&spec.id, "output", &graph.outputs, &spec.outputs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::host::{ModelRegistry, MODEL_GAZE};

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
        bytes_field(1, name.as_bytes(), &mut vi);
        bytes_field(2, &type_proto, &mut vi);
        vi
    }

    fn model(input: Vec<u8>, outputs: &[(&str, i32, Vec<i64>)]) -> Vec<u8> {
        let mut graph = Vec::new();
        bytes_field(11, &input, &mut graph);
        for (name, elem_type, dims) in outputs {
            bytes_field(12, &value_info(name, *elem_type, dims), &mut graph);
        }
        let mut bytes = Vec::new();
        v_int(1, 7, &mut bytes);
        bytes_field(7, &graph, &mut bytes);
        bytes
    }

    fn gaze_model() -> Vec<u8> {
        model(
            value_info("input", 1, &[1, 3, 224, 224]),
            &[
                ("gaze", 1, vec![1, 2]),
                ("confidence", 1, vec![1]),
                ("uncertainty", 1, vec![1]),
                ("landmarks", 1, vec![1, 68, 3]),
            ],
        )
    }

    #[test]
    fn inspects_and_accepts_gaze_contract() {
        let bytes = gaze_model();
        let graph = inspect_onnx_bytes(&bytes).expect("parse tiny ONNX graph");
        assert_eq!(graph.inputs.len(), 1);
        assert_eq!(graph.inputs[0].name, "input");
        assert_eq!(graph.inputs[0].dtype(), Some(DType::F32));
        assert_eq!(graph.inputs[0].describe(), "[1, 3, 224, 224] f32");
        assert_eq!(graph.outputs.len(), 4);
        let registry = ModelRegistry::builtin();
        let spec = registry.require(MODEL_GAZE).unwrap();
        validate_graph_io(spec, &graph).expect("gaze graph matches contract");
    }

    #[test]
    fn rejects_wrong_dtype_shape_name_and_extra_output() {
        let registry = ModelRegistry::builtin();
        let spec = registry.require(MODEL_GAZE).unwrap();

        let wrong_dtype = inspect_onnx_bytes(&model(
            value_info("input", 7, &[1, 3, 224, 224]),
            &[
                ("gaze", 1, vec![1, 2]),
                ("confidence", 1, vec![1]),
                ("uncertainty", 1, vec![1]),
                ("landmarks", 1, vec![1, 68, 3]),
            ],
        ))
        .unwrap();
        let err = validate_graph_io(spec, &wrong_dtype).unwrap_err();
        assert_eq!(err.code(), "dtype_mismatch");

        let wrong_shape = inspect_onnx_bytes(&model(
            value_info("input", 1, &[1, 3, 112, 112]),
            &[
                ("gaze", 1, vec![1, 2]),
                ("confidence", 1, vec![1]),
                ("uncertainty", 1, vec![1]),
                ("landmarks", 1, vec![1, 68, 3]),
            ],
        ))
        .unwrap();
        let err = validate_graph_io(spec, &wrong_shape).unwrap_err();
        assert_eq!(err.code(), "shape_mismatch");

        let wrong_name = inspect_onnx_bytes(&model(
            value_info("frame", 1, &[1, 3, 224, 224]),
            &[
                ("gaze", 1, vec![1, 2]),
                ("confidence", 1, vec![1]),
                ("uncertainty", 1, vec![1]),
                ("landmarks", 1, vec![1, 68, 3]),
            ],
        ))
        .unwrap();
        let err = validate_graph_io(spec, &wrong_name).unwrap_err();
        assert_eq!(err.code(), "model_contract_mismatch");
        assert!(err.to_string().contains("input `input`"));

        let extra = inspect_onnx_bytes(&model(
            value_info("input", 1, &[1, 3, 224, 224]),
            &[
                ("gaze", 1, vec![1, 2]),
                ("confidence", 1, vec![1]),
                ("uncertainty", 1, vec![1]),
                ("landmarks", 1, vec![1, 68, 3]),
                ("debug", 1, vec![1]),
            ],
        ))
        .unwrap();
        let err = validate_graph_io(spec, &extra).unwrap_err();
        assert_eq!(err.code(), "model_contract_mismatch");
        assert!(err.to_string().contains("unexpected output `debug`"));
    }

    #[test]
    fn accepts_symbolic_dimensions_for_dynamic_contract_slots() {
        let registry = ModelRegistry::builtin();
        let spec = registry.require("sherpa-onnx/streaming-asr").unwrap();
        let mut asr = Vec::new();
        // Build `[1, N]` explicitly: dim_value is field 1 and dim_param is field 2
        // on TensorShapeProto.Dimension.
        let mut batch = Vec::new();
        v_int(1, 1, &mut batch);
        let mut sequence = Vec::new();
        bytes_field(2, b"N", &mut sequence);
        let mut shape = Vec::new();
        bytes_field(1, &batch, &mut shape);
        bytes_field(1, &sequence, &mut shape);
        let mut tensor_type = Vec::new();
        v_int(1, 1, &mut tensor_type);
        bytes_field(2, &shape, &mut tensor_type);
        let mut type_proto = Vec::new();
        bytes_field(1, &tensor_type, &mut type_proto);
        let mut vi = Vec::new();
        bytes_field(1, b"pcm", &mut vi);
        bytes_field(2, &type_proto, &mut vi);
        let mut graph = Vec::new();
        bytes_field(11, &vi, &mut graph);
        for (name, elem_type, dims) in [
            ("token_ids", 7, vec![0]),
            ("word_starts_ms", 1, vec![0]),
            ("word_ends_ms", 1, vec![0]),
            ("word_scores", 1, vec![0]),
        ] {
            bytes_field(12, &value_info(name, elem_type, &dims), &mut graph);
        }
        asr.clear();
        v_int(1, 7, &mut asr);
        bytes_field(7, &graph, &mut asr);
        let parsed = inspect_onnx_bytes(&asr).unwrap();
        assert_eq!(parsed.inputs[0].dims[1], OnnxDim::Param("N".to_string()));
        validate_graph_io(spec, &parsed).expect("symbolic dim satisfies dynamic contract");
    }

    #[test]
    fn validates_file_contract_without_a_backend() {
        let path = std::env::temp_dir().join(format!("inframe-contract-{}.onnx", std::process::id()));
        std::fs::write(&path, gaze_model()).unwrap();
        let registry = ModelRegistry::builtin();
        let spec = registry.require(MODEL_GAZE).unwrap();
        let graph = validate_onnx_contract(&path, spec).expect("file passes contract check");
        assert_eq!(graph.outputs.len(), 4);
        let _ = std::fs::remove_file(&path);
    }
}
