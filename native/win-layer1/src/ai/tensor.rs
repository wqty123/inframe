//! Tensor value types shared by every model adapter.
//!
//! The pipelines only ever exchange [`Tensor`] / [`Inputs`] / [`Outputs`] with a
//! [`ModelHost`](super::ModelHost), so the exact same pre/post-processing code
//! is exercised by the deterministic [`FakeModelHost`](super::FakeModelHost) in
//! unit tests and by the `ort`-backed DirectML host in production.

use super::error::AiError;

/// Element type of an ONNX tensor.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DType {
    /// 32-bit IEEE float.
    F32,
    /// 64-bit signed integer.
    I64,
}

impl DType {
    /// Canonical name used in error messages.
    pub const fn name(self) -> &'static str {
        match self {
            Self::F32 => "f32",
            Self::I64 => "i64",
        }
    }
}

/// Number of elements described by `shape`, or `None` on overflow.
pub fn numel(shape: &[usize]) -> Option<usize> {
    shape.iter().try_fold(1usize, |acc, &d| acc.checked_mul(d))
}

/// A dense, contiguous, row-major tensor.
#[derive(Debug, Clone, PartialEq)]
pub enum Tensor {
    /// Float tensor.
    F32 {
        /// Dimensions, row-major.
        shape: Vec<usize>,
        /// Contiguous data with `data.len() == shape.iter().product()`.
        data: Vec<f32>,
    },
    /// Signed 64-bit integer tensor.
    I64 {
        /// Dimensions, row-major.
        shape: Vec<usize>,
        /// Contiguous data with `data.len() == shape.iter().product()`.
        data: Vec<i64>,
    },
}

impl Tensor {
    /// Builds a validated `f32` tensor.
    pub fn f32(shape: impl Into<Vec<usize>>, data: Vec<f32>) -> Result<Self, AiError> {
        let shape = shape.into();
        check_len("f32", &shape, data.len())?;
        Ok(Self::F32 { shape, data })
    }

    /// Builds a validated `i64` tensor.
    pub fn i64(shape: impl Into<Vec<usize>>, data: Vec<i64>) -> Result<Self, AiError> {
        let shape = shape.into();
        check_len("i64", &shape, data.len())?;
        Ok(Self::I64 { shape, data })
    }

    /// Builds a 0-dimensional `f32` scalar.
    pub fn scalar_f32(value: f32) -> Self {
        Self::F32 {
            shape: Vec::new(),
            data: vec![value],
        }
    }

    /// Element type of this tensor.
    pub fn dtype(&self) -> DType {
        match self {
            Self::F32 { .. } => DType::F32,
            Self::I64 { .. } => DType::I64,
        }
    }

    /// Dimensions of this tensor.
    pub fn shape(&self) -> &[usize] {
        match self {
            Self::F32 { shape, .. } | Self::I64 { shape, .. } => shape,
        }
    }

    /// Number of elements.
    pub fn numel(&self) -> usize {
        match self {
            Self::F32 { data, .. } => data.len(),
            Self::I64 { data, .. } => data.len(),
        }
    }

    /// Borrows `f32` data, if this tensor is `f32`.
    pub fn as_f32(&self) -> Option<&[f32]> {
        match self {
            Self::F32 { data, .. } => Some(data),
            Self::I64 { .. } => None,
        }
    }

    /// Borrows `i64` data, if this tensor is `i64`.
    pub fn as_i64(&self) -> Option<&[i64]> {
        match self {
            Self::I64 { data, .. } => Some(data),
            Self::F32 { .. } => None,
        }
    }

    /// Fails with [`AiError::NonFiniteValue`] if any `f32` element is NaN/±inf.
    pub fn ensure_finite(&self, stage: &'static str, tensor_name: &str) -> Result<(), AiError> {
        if let Self::F32 { data, .. } = self {
            for (i, v) in data.iter().enumerate() {
                if !v.is_finite() {
                    return Err(AiError::non_finite(
                        stage,
                        format!("tensor `{tensor_name}` element {i} is {v}"),
                    ));
                }
            }
        }
        Ok(())
    }
}

fn check_len(kind: &str, shape: &[usize], len: usize) -> Result<(), AiError> {
    let expected = numel(shape).ok_or_else(|| AiError::ShapeMismatch {
        tensor: kind.to_string(),
        expected: "shape product without overflow".to_string(),
        got: shape.to_vec(),
    })?;
    if expected != len {
        return Err(AiError::ShapeMismatch {
            tensor: kind.to_string(),
            expected: format!("{expected} elements for shape {shape:?}"),
            got: vec![len],
        });
    }
    Ok(())
}

/// A tensor tagged with its ONNX graph input/output name.
#[derive(Debug, Clone, PartialEq)]
pub struct NamedTensor {
    /// Graph tensor name.
    pub name: String,
    /// Tensor payload.
    pub tensor: Tensor,
}

impl NamedTensor {
    /// Pairs a name with a tensor.
    pub fn new(name: impl Into<String>, tensor: Tensor) -> Self {
        Self {
            name: name.into(),
            tensor,
        }
    }
}

/// Named inputs for a single [`ModelHost::run`](super::ModelHost::run) call.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Inputs {
    tensors: Vec<NamedTensor>,
}

impl Inputs {
    /// Empty input set.
    pub fn new() -> Self {
        Self::default()
    }

    /// Appends a named tensor.
    pub fn push(&mut self, name: impl Into<String>, tensor: Tensor) {
        self.tensors.push(NamedTensor::new(name, tensor));
    }

    /// Builder-style append.
    pub fn with(mut self, name: impl Into<String>, tensor: Tensor) -> Self {
        self.push(name, tensor);
        self
    }

    /// Borrows a tensor by name.
    pub fn get(&self, name: &str) -> Option<&Tensor> {
        self.tensors
            .iter()
            .find(|t| t.name == name)
            .map(|t| &t.tensor)
    }

    /// Iterates over `(name, tensor)` pairs in insertion order.
    pub fn iter(&self) -> impl Iterator<Item = (&str, &Tensor)> {
        self.tensors.iter().map(|t| (t.name.as_str(), &t.tensor))
    }

    /// Number of inputs.
    pub fn len(&self) -> usize {
        self.tensors.len()
    }

    /// Whether there are no inputs.
    pub fn is_empty(&self) -> bool {
        self.tensors.is_empty()
    }

    /// Consumes the set into its named tensors.
    pub fn into_vec(self) -> Vec<NamedTensor> {
        self.tensors
    }
}

/// Named outputs returned by a single [`ModelHost::run`](super::ModelHost::run) call.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Outputs {
    tensors: Vec<NamedTensor>,
}

impl Outputs {
    /// Empty output set.
    pub fn new() -> Self {
        Self::default()
    }

    /// Appends a named tensor.
    pub fn push(&mut self, name: impl Into<String>, tensor: Tensor) {
        self.tensors.push(NamedTensor::new(name, tensor));
    }

    /// Builder-style append.
    pub fn with(mut self, name: impl Into<String>, tensor: Tensor) -> Self {
        self.push(name, tensor);
        self
    }

    /// Borrows a tensor by name.
    pub fn get(&self, name: &str) -> Option<&Tensor> {
        self.tensors
            .iter()
            .find(|t| t.name == name)
            .map(|t| &t.tensor)
    }

    /// Iterates over `(name, tensor)` pairs in insertion order.
    pub fn iter(&self) -> impl Iterator<Item = (&str, &Tensor)> {
        self.tensors.iter().map(|t| (t.name.as_str(), &t.tensor))
    }

    /// Number of outputs.
    pub fn len(&self) -> usize {
        self.tensors.len()
    }

    /// Whether there are no outputs.
    pub fn is_empty(&self) -> bool {
        self.tensors.is_empty()
    }

    /// Requires the named tensor to exist, returning [`AiError::MissingOutput`] otherwise.
    pub fn require(&self, model_id: &str, name: &str) -> Result<&Tensor, AiError> {
        self.get(name).ok_or_else(|| AiError::MissingOutput {
            model_id: model_id.to_string(),
            name: name.to_string(),
        })
    }

    /// Requires the named tensor to exist and be `f32`.
    pub fn require_f32<'a>(
        &'a self,
        model_id: &str,
        name: &str,
    ) -> Result<(&'a [usize], &'a [f32]), AiError> {
        let tensor = self.require(model_id, name)?;
        match tensor {
            Tensor::F32 { shape, data } => Ok((shape, data)),
            Tensor::I64 { .. } => Err(AiError::DtypeMismatch {
                tensor: name.to_string(),
                expected: "f32",
                got: tensor.dtype().name(),
            }),
        }
    }

    /// Requires the named tensor to exist and be `i64`.
    pub fn require_i64<'a>(
        &'a self,
        model_id: &str,
        name: &str,
    ) -> Result<(&'a [usize], &'a [i64]), AiError> {
        let tensor = self.require(model_id, name)?;
        match tensor {
            Tensor::I64 { shape, data } => Ok((shape, data)),
            Tensor::F32 { .. } => Err(AiError::DtypeMismatch {
                tensor: name.to_string(),
                expected: "i64",
                got: tensor.dtype().name(),
            }),
        }
    }
}

/// Declarative description of one ONNX graph tensor.
///
/// A dimension of `0` means "dynamic / any size" (for example the sequence
/// length of an ASR chunk or the prompt count of the SAM decoder).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TensorSpec {
    /// Graph tensor name.
    pub name: String,
    /// Expected element type.
    pub dtype: DType,
    /// Expected dimensions (`0` = dynamic).
    pub shape: Vec<usize>,
}

impl TensorSpec {
    /// Builds a tensor spec.
    pub fn new(name: impl Into<String>, dtype: DType, shape: impl Into<Vec<usize>>) -> Self {
        Self {
            name: name.into(),
            dtype,
            shape: shape.into(),
        }
    }

    /// Shorthand for an `f32` tensor spec.
    pub fn f32(name: impl Into<String>, shape: impl Into<Vec<usize>>) -> Self {
        Self::new(name, DType::F32, shape)
    }

    /// Shorthand for an `i64` tensor spec.
    pub fn i64(name: impl Into<String>, shape: impl Into<Vec<usize>>) -> Self {
        Self::new(name, DType::I64, shape)
    }

    /// Returns `true` when `tensor` satisfies this spec (dtype, rank and non-dynamic dims).
    pub fn accepts(&self, tensor: &Tensor) -> bool {
        if tensor.dtype() != self.dtype {
            return false;
        }
        let shape = tensor.shape();
        if shape.len() != self.shape.len() {
            return false;
        }
        self.shape
            .iter()
            .zip(shape.iter())
            .all(|(want, got)| *want == 0 || want == got)
    }

    /// Human-readable expected shape, e.g. `[1, 3, 224, 224]` (`*` for dynamic dims).
    pub fn describe_shape(&self) -> String {
        let dims: Vec<String> = self
            .shape
            .iter()
            .map(|d| if *d == 0 { "*".to_string() } else { d.to_string() })
            .collect();
        format!("[{}] {}", dims.join(", "), self.dtype.name())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tensor_length_is_validated() {
        let ok = Tensor::f32(vec![1, 2, 2], vec![0.0; 4]).unwrap();
        assert_eq!(ok.numel(), 4);
        let err = Tensor::f32(vec![1, 2, 2], vec![0.0; 3]).unwrap_err();
        assert!(matches!(err, AiError::ShapeMismatch { .. }));
    }

    #[test]
    fn scalar_has_empty_shape() {
        let s = Tensor::scalar_f32(1.5);
        assert_eq!(s.shape(), &[] as &[usize]);
        assert_eq!(s.numel(), 1);
        assert_eq!(s.as_f32(), Some(&[1.5f32][..]));
    }

    #[test]
    fn outputs_require_reports_missing_and_dtype() {
        let out = Outputs::new()
            .with("ids", Tensor::i64(vec![2], vec![1, 2]).unwrap())
            .with("scores", Tensor::f32(vec![2], vec![0.5, 0.5]).unwrap());
        assert!(matches!(
            out.require("m", "nope"),
            Err(AiError::MissingOutput { .. })
        ));
        assert!(matches!(
            out.require_f32("m", "ids"),
            Err(AiError::DtypeMismatch { .. })
        ));
        let (shape, data) = out.require_f32("m", "scores").unwrap();
        assert_eq!(shape, &[2]);
        assert_eq!(data.len(), 2);
        let (_, ids) = out.require_i64("m", "ids").unwrap();
        assert_eq!(ids, &[1, 2]);
    }

    #[test]
    fn inputs_are_named_and_ordered() {
        let inputs = Inputs::new()
            .with("a", Tensor::scalar_f32(1.0))
            .with("b", Tensor::i64(vec![1], vec![7]).unwrap());
        assert_eq!(inputs.len(), 2);
        assert_eq!(
            inputs.iter().map(|(n, _)| n).collect::<Vec<_>>(),
            vec!["a", "b"]
        );
        assert!(inputs.get("b").is_some());
        assert!(inputs.get("c").is_none());
    }

    #[test]
    fn tensor_spec_accepts_dynamic_dims() {
        let spec = TensorSpec::f32("pcm", vec![1, 0]);
        assert!(spec.accepts(&Tensor::f32(vec![1, 5], vec![0.0; 5]).unwrap()));
        assert!(!spec.accepts(&Tensor::f32(vec![2, 5], vec![0.0; 10]).unwrap()));
        assert!(!spec.accepts(&Tensor::i64(vec![1, 5], vec![0; 5]).unwrap()));
        assert_eq!(spec.describe_shape(), "[1, *] f32");
        assert!(numel(&[usize::MAX, 2]).is_none());
    }

    #[test]
    fn ensure_finite_flags_nan_and_inf() {
        let t = Tensor::f32(vec![2], vec![1.0, f32::NAN]).unwrap();
        assert!(matches!(
            t.ensure_finite("test", "t"),
            Err(AiError::NonFiniteValue { .. })
        ));
        let ok = Tensor::f32(vec![2], vec![1.0, f32::INFINITY]).unwrap();
        assert!(ok.ensure_finite("test", "t").is_err());
        let good = Tensor::f32(vec![1], vec![0.0]).unwrap();
        assert!(good.ensure_finite("test", "t").is_ok());
    }
}
