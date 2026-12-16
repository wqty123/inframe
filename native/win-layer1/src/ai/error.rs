//! Typed, fail-closed error surface for the local AI host and pipelines.
//!
//! Every failure path in `ai` returns one of these variants instead of
//! panicking or silently emitting degraded data; callers (the `win-layer1`
//! IPC layer) can forward `code()` / `to_json()` to `@inframe/runtime`
//! without string matching.

use std::fmt;

/// Machine-readable error category returned by [`AiError::code`].
#[derive(Debug, Clone, PartialEq)]
pub enum AiError {
    /// A caller-supplied argument (frame, config, prompt, PCM chunk) is invalid.
    InvalidInput {
        /// Logical field or call site, e.g. `"gaze.frame"`.
        context: String,
        /// Human-readable reason.
        detail: String,
    },
    /// The host has no model registered under this id.
    ModelNotFound {
        /// Requested model id.
        model_id: String,
    },
    /// A model registry entry is malformed.
    InvalidModelSpec {
        /// Model id whose spec is invalid.
        model_id: String,
        /// What is wrong with the spec.
        detail: String,
    },
    /// A tensor's element count does not match its shape.
    ShapeMismatch {
        /// Tensor or model-io name.
        tensor: String,
        /// Expected shape/rank description.
        expected: String,
        /// Shape that was actually observed.
        got: Vec<usize>,
    },
    /// A tensor's element type is not the one the contract requires.
    DtypeMismatch {
        /// Tensor name.
        tensor: String,
        /// Expected dtype name.
        expected: &'static str,
        /// Observed dtype name.
        got: &'static str,
    },
    /// A required model output tensor is missing from the host response.
    MissingOutput {
        /// Model id that was executed.
        model_id: String,
        /// Output tensor name that was not returned.
        name: String,
    },
    /// An ONNX file exists but its graph I/O does not match the adapter contract.
    ModelContractMismatch {
        /// Model id whose contract was checked.
        model_id: String,
        /// What differs from the registered `ModelSpec`.
        detail: String,
    },
    /// A NaN or infinite value appeared where only finite values are allowed.
    NonFiniteValue {
        /// Pipeline stage, e.g. `"gaze.postprocess"`.
        stage: &'static str,
        /// Which value was non-finite.
        detail: String,
    },
    /// The model produced well-typed but semantically invalid output.
    InvalidModelOutput {
        /// Model id that produced the output.
        model_id: String,
        /// What is wrong with the output.
        detail: String,
    },
    /// A segmentation result contained no mask pixel above the acceptance bar.
    EmptyMask {
        /// Prompt count / multimask index context.
        detail: String,
    },
    /// More prompts were supplied than the configured cap allows.
    TooManyPrompts {
        /// Configured maximum.
        max: usize,
        /// Number supplied.
        got: usize,
    },
    /// A point prompt fell outside the source image bounds.
    PromptOutOfBounds {
        /// Zero-based prompt index.
        index: usize,
        /// X coordinate supplied by the caller.
        x: f32,
        /// Y coordinate supplied by the caller.
        y: f32,
    },
    /// The caller supplied a buffer that is too small for its declared shape.
    BufferTooSmall {
        /// Minimum number of bytes/elements required.
        needed: usize,
        /// Number actually supplied.
        got: usize,
    },
    /// The requested backend is not compiled into this build.
    BackendUnavailable {
        /// Why the backend is unavailable and how to enable it.
        detail: String,
    },
    /// The backend failed while loading or executing a model.
    Backend {
        /// Model id involved (empty when not model-specific).
        model_id: String,
        /// Backend-supplied diagnostic.
        detail: String,
    },
}

impl AiError {
    /// Convenience constructor for [`AiError::InvalidInput`].
    pub fn invalid(context: impl Into<String>, detail: impl Into<String>) -> Self {
        Self::InvalidInput {
            context: context.into(),
            detail: detail.into(),
        }
    }

    /// Convenience constructor for [`AiError::NonFiniteValue`].
    pub fn non_finite(stage: &'static str, detail: impl Into<String>) -> Self {
        Self::NonFiniteValue {
            stage,
            detail: detail.into(),
        }
    }

    /// Convenience constructor for [`AiError::InvalidModelOutput`].
    pub fn bad_output(model_id: impl Into<String>, detail: impl Into<String>) -> Self {
        Self::InvalidModelOutput {
            model_id: model_id.into(),
            detail: detail.into(),
        }
    }

    /// Stable, `snake_case` code suitable for structured logs and IPC replies.
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidInput { .. } => "invalid_input",
            Self::ModelNotFound { .. } => "model_not_found",
            Self::InvalidModelSpec { .. } => "invalid_model_spec",
            Self::ShapeMismatch { .. } => "shape_mismatch",
            Self::DtypeMismatch { .. } => "dtype_mismatch",
            Self::MissingOutput { .. } => "missing_output",
            Self::ModelContractMismatch { .. } => "model_contract_mismatch",
            Self::NonFiniteValue { .. } => "non_finite_value",
            Self::InvalidModelOutput { .. } => "invalid_model_output",
            Self::EmptyMask { .. } => "empty_mask",
            Self::TooManyPrompts { .. } => "too_many_prompts",
            Self::PromptOutOfBounds { .. } => "prompt_out_of_bounds",
            Self::BufferTooSmall { .. } => "buffer_too_small",
            Self::BackendUnavailable { .. } => "backend_unavailable",
            Self::Backend { .. } => "backend_error",
        }
    }

    /// Structured JSON form `{ "code": ..., "message": ... }` for IPC replies.
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "code": self.code(),
            "message": self.to_string(),
        })
    }
}

impl fmt::Display for AiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidInput { context, detail } => {
                write!(f, "invalid input ({context}): {detail}")
            }
            Self::ModelNotFound { model_id } => {
                write!(f, "model `{model_id}` is not registered on this host")
            }
            Self::InvalidModelSpec { model_id, detail } => {
                write!(f, "model spec `{model_id}` is invalid: {detail}")
            }
            Self::ShapeMismatch {
                tensor,
                expected,
                got,
            } => write!(
                f,
                "tensor `{tensor}` shape mismatch: expected {expected}, got {got:?}"
            ),
            Self::DtypeMismatch {
                tensor,
                expected,
                got,
            } => write!(
                f,
                "tensor `{tensor}` dtype mismatch: expected {expected}, got {got}"
            ),
            Self::MissingOutput { model_id, name } => {
                write!(f, "model `{model_id}` did not return required output `{name}`")
            }
            Self::ModelContractMismatch { model_id, detail } => {
                write!(f, "ONNX graph for model `{model_id}` violates its contract: {detail}")
            }
            Self::NonFiniteValue { stage, detail } => {
                write!(f, "non-finite value at {stage}: {detail}")
            }
            Self::InvalidModelOutput { model_id, detail } => {
                write!(f, "model `{model_id}` produced invalid output: {detail}")
            }
            Self::EmptyMask { detail } => write!(f, "empty segmentation mask: {detail}"),
            Self::TooManyPrompts { max, got } => {
                write!(f, "too many prompts: max {max}, got {got}")
            }
            Self::PromptOutOfBounds { index, x, y } => {
                write!(f, "prompt #{index} ({x}, {y}) is outside the source image")
            }
            Self::BufferTooSmall { needed, got } => {
                write!(f, "buffer too small: needed {needed}, got {got}")
            }
            Self::BackendUnavailable { detail } => {
                write!(f, "AI backend unavailable: {detail}")
            }
            Self::Backend { model_id, detail } => {
                if model_id.is_empty() {
                    write!(f, "AI backend error: {detail}")
                } else {
                    write!(f, "AI backend error for `{model_id}`: {detail}")
                }
            }
        }
    }
}

impl std::error::Error for AiError {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_and_json_are_stable() {
        let e = AiError::invalid("gaze.frame", "width must be positive");
        assert_eq!(e.code(), "invalid_input");
        let json = e.to_json();
        assert_eq!(json["code"], "invalid_input");
        assert!(json["message"].as_str().unwrap().contains("gaze.frame"));
    }

    #[test]
    fn display_includes_model_id() {
        let e = AiError::ModelNotFound {
            model_id: "openseeface/track".into(),
        };
        assert!(e.to_string().contains("openseeface/track"));
    }
}
