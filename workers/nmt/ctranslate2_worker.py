#!/usr/bin/env python3
"""JSONL stdio worker for local CTranslate2 (v4.9.4) NMT.

Protocol version 1. One JSON request per stdin line; one JSON response per
stdout line. Diagnostics go to stderr only. This worker never opens a network
connection and never emits source-text echo as a fake translation.

  request  {"id":"...", "type":"translate", "protocolVersion":1,
            "text":"...", "sourceLocale":"en", "targetLocale":"ja",
            "config":{"modelPath":"...", "modelId":"...",
                      "quantization":"int8|int4-awq",
                      "computeType":"int8|...",
                      "device":"cpu|cuda|auto",
                      "intraThreads":4,"interThreads":1,
                      "tokenizerPath":"..."}}
  result   {"id":"...", "type":"result", "protocolVersion":1,
            "translatedText":"...", "backend":"ctranslate2",
            "backendVersion":"4.9.4", "depthUsed":0}
  error    {"id":"...", "type":"error", "protocolVersion":1,
            "code":"runtime-unavailable|tokenizer-unavailable|model-unavailable|...",
            "message":"..."}

CTranslate2 v4.9.4 documents these compute_type values:
  default, auto, int8, int8_float32, int8_float16, int8_bfloat16,
  int16, float16, float32, bfloat16
4-bit AWQ is a quantization scheme (NVIDIA GPU, Compute Capability >= 7.5) and
is NOT a compute_type string. CTranslate2 handles its compute type internally,
so this worker omits compute_type for quantization="int4-awq".

CTranslate2 does not tokenize or detokenize text (docs/quickstart.md):
this worker uses an optional SentencePiece .model via tokenizerPath, importing
ctranslate2 and sentencepiece lazily only when a translate request arrives.
"""

from __future__ import annotations

import json
import os
import sys
from typing import Any, Optional

PROTOCOL_VERSION = 1
MAX_LINE_CHARS = 1_048_576

COMPUTE_TYPES = {
    "default", "auto", "int8", "int8_float32", "int8_float16", "int8_bfloat16",
    "int16", "float16", "float32", "bfloat16",
}


class WorkerError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _write(message: dict[str, Any]) -> None:
    # Never print anything else on stdout: stdout is the protocol channel.
    sys.stdout.write(json.dumps(message, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def _error(request_id: Any, code: str, message: str) -> None:
    _write({
        "id": request_id,
        "type": "error",
        "protocolVersion": PROTOCOL_VERSION,
        "code": code,
        "message": str(message)[:1000],
    })


def _as_positive_int(value: Any, name: str, minimum: int, maximum: int) -> Optional[int]:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum or value > maximum:
        raise WorkerError("invalid-request", name + " must be an integer in " + str(minimum) + ".." + str(maximum))
    return value


def _validate_config(config: Any) -> dict[str, Any]:
    if not isinstance(config, dict):
        raise WorkerError("invalid-request", "config must be an object")
    model_path = config.get("modelPath")
    if not isinstance(model_path, str) or not model_path.strip():
        raise WorkerError("model-unavailable", "config.modelPath is required")
    model_path = os.path.abspath(model_path)
    if not os.path.isdir(model_path):
        raise WorkerError("model-unavailable", "modelPath is not a directory: " + model_path)
    if not os.path.isfile(os.path.join(model_path, "model.bin")) or not os.path.isfile(os.path.join(model_path, "config.json")):
        raise WorkerError("model-unavailable", "modelPath must contain model.bin and config.json")
    tokenizer_path = config.get("tokenizerPath")
    if not isinstance(tokenizer_path, str) or not tokenizer_path.strip():
        raise WorkerError("tokenizer-unavailable", "config.tokenizerPath is required (SentencePiece .model)")
    tokenizer_path = os.path.abspath(tokenizer_path)
    if not os.path.isfile(tokenizer_path):
        raise WorkerError("tokenizer-unavailable", "tokenizerPath is not a file: " + tokenizer_path)

    quantization = config.get("quantization", "int8")
    if quantization not in ("int8", "int4-awq"):
        raise WorkerError("invalid-request", "config.quantization must be int8 or int4-awq")
    device = config.get("device", "cpu")
    if device not in ("cpu", "cuda", "auto"):
        raise WorkerError("invalid-request", "config.device must be cpu, cuda or auto")
    if quantization == "int4-awq" and device != "cuda":
        raise WorkerError("invalid-request", "int4-awq requires device cuda (NVIDIA GPU, Compute Capability >= 7.5)")

    compute_type = config.get("computeType")
    if quantization == "int4-awq":
        # CTranslate2 selects the AWQ compute type internally; there is no int4
        # compute_type string in its documented compute_type table.
        compute_type = None
    else:
        if compute_type is None:
            compute_type = "int8"
        if compute_type not in COMPUTE_TYPES:
            raise WorkerError("invalid-request", "config.computeType is not a CTranslate2 4.9.4 compute_type: " + str(compute_type))

    return {
        "modelPath": model_path,
        "tokenizerPath": tokenizer_path,
        "quantization": quantization,
        "computeType": compute_type,
        "device": device,
        "intraThreads": _as_positive_int(config.get("intraThreads"), "intraThreads", 1, 256),
        "interThreads": _as_positive_int(config.get("interThreads"), "interThreads", 1, 64),
    }


_runtime: Any = None
_tokenizer: Any = None
_translator: Any = None
_loaded_signature: Optional[str] = None


def _import_ctranslate2() -> Any:
    global _runtime
    if _runtime is not None:
        return _runtime
    try:
        import ctranslate2  # type: ignore
    except Exception as exc:  # ImportError, DLL load failures on Windows, ...
        raise WorkerError("runtime-unavailable", "ctranslate2 is not importable: " + str(exc))
    if not hasattr(ctranslate2, "Translator"):
        raise WorkerError("runtime-unavailable", "ctranslate2.Translator is missing from the installed package")
    _runtime = ctranslate2
    return _runtime


def _import_sentencepiece() -> Any:
    try:
        import sentencepiece as spm  # type: ignore
    except Exception as exc:
        raise WorkerError("tokenizer-unavailable", "sentencepiece is not importable: " + str(exc))
    return spm


def _load_tokenizer(path: str) -> Any:
    spm = _import_sentencepiece()
    try:
        # docs/quickstart.md uses SentencePieceProcessor("sentencepiece.model").
        return spm.SentencePieceProcessor(path)
    except Exception as exc:
        raise WorkerError("tokenizer-unavailable", "failed to load SentencePiece model: " + str(exc))


def _get_runtime(config: dict[str, Any]) -> tuple[Any, Any]:
    """Load ctranslate2, SentencePiece and the Translator lazily on first use."""
    global _tokenizer, _translator, _loaded_signature
    ct2 = _import_ctranslate2()

    signature = json.dumps({
        "modelPath": config["modelPath"],
        "quantization": config["quantization"],
        "computeType": config["computeType"],
        "device": config["device"],
        "intraThreads": config["intraThreads"],
        "interThreads": config["interThreads"],
        "tokenizerPath": config["tokenizerPath"],
    }, sort_keys=True)
    if _translator is not None and _loaded_signature == signature and _tokenizer is not None:
        return _translator, _tokenizer

    if _tokenizer is None:
        _tokenizer = _load_tokenizer(config["tokenizerPath"])

    kwargs: dict[str, Any] = {"device": config["device"]}
    if config["quantization"] == "int8":
        kwargs["compute_type"] = config["computeType"]
    # int4-awq: CTranslate2 internally handles the compute type; do not pass one.
    if config["intraThreads"] is not None:
        kwargs["intra_threads"] = config["intraThreads"]
    if config["interThreads"] is not None:
        kwargs["inter_threads"] = config["interThreads"]

    try:
        translator = ct2.Translator(config["modelPath"], **kwargs)
    except Exception as exc:
        # A missing/incompatible native runtime or model load failure is an
        # availability problem; the TypeScript client maps this to mock-fallback.
        raise WorkerError("runtime-unavailable", "failed to load CTranslate2 Translator: " + str(exc))

    _translator = translator
    _loaded_signature = signature
    return _translator, _tokenizer


def _translate(request: dict[str, Any]) -> None:
    request_id = request.get("id")
    if not isinstance(request_id, str) or not request_id:
        return  # cannot correlate a response without a string id
    if request.get("protocolVersion") != PROTOCOL_VERSION:
        _error(request_id, "invalid-request", "unsupported protocolVersion")
        return
    text = request.get("text")
    if not isinstance(text, str) or not text.strip():
        _error(request_id, "invalid-request", "text must be a non-empty string")
        return
    if len(text) > 16384:
        _error(request_id, "invalid-request", "text exceeds the bounded 16384-character limit")
        return
    try:
        config = _validate_config(request.get("config"))
        translator, tokenizer = _get_runtime(config)
        tokens = tokenizer.encode(text, out_type=str)
        if not isinstance(tokens, list) or len(tokens) == 0:
            _error(request_id, "translation-failed", "SentencePiece produced no source tokens")
            return
        results = translator.translate_batch([tokens])
        hypothesis = results[0].hypotheses[0] if results and results[0].hypotheses else None
        if hypothesis is None:
            _error(request_id, "translation-failed", "CTranslate2 returned no hypothesis")
            return
        translated = tokenizer.decode(hypothesis)
        if not isinstance(translated, str) or not translated.strip():
            _error(request_id, "translation-failed", "CTranslate2 returned an empty translation")
            return
        _write({
            "id": request_id,
            "type": "result",
            "protocolVersion": PROTOCOL_VERSION,
            "translatedText": translated,
            "backend": "ctranslate2",
            "backendVersion": str(getattr(_runtime, "__version__", "unknown")),
            "depthUsed": 0,
        })
    except WorkerError as exc:
        _error(request_id, exc.code, exc.message)
    except Exception as exc:  # never die on a request; the next line can succeed
        _error(request_id, "translation-failed", "translation failed: " + str(exc))


def _main() -> int:
    # Do NOT import ctranslate2/sentencepiece here: the worker must start even
    # when the local runtime is absent, so the client can receive a structured
    # runtime-unavailable error and fall back to a deterministic mock.
    for raw_line in sys.stdin:
        line = raw_line.rstrip("\r\n")
        if not line.strip():
            continue
        if len(line) > MAX_LINE_CHARS:
            _write({
                "id": None, "type": "error", "protocolVersion": PROTOCOL_VERSION,
                "code": "invalid-request", "message": "request line exceeds the bounded limit",
            })
            continue
        try:
            request = json.loads(line)
        except Exception as exc:
            _write({
                "id": None, "type": "error", "protocolVersion": PROTOCOL_VERSION,
                "code": "invalid-request", "message": "invalid JSON: " + str(exc),
            })
            continue
        if not isinstance(request, dict):
            _write({
                "id": None, "type": "error", "protocolVersion": PROTOCOL_VERSION,
                "code": "invalid-request", "message": "request must be a JSON object",
            })
            continue
        if request.get("type") == "shutdown":
            request_id = request.get("id")
            _write({"id": request_id, "type": "shutdown_ack", "protocolVersion": PROTOCOL_VERSION})
            return 0
        if request.get("type") != "translate":
            _error(request.get("id"), "invalid-request", "unknown request type")
            continue
        _translate(request)
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
