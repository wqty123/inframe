# Local quantized NMT worker (CTranslate2 v4.9.4)

Scenario B/C local EN/JA/ZH text translation boundary for issue #342. The
TypeScript side is [runtime/src/nmt-worker-client.ts](../../runtime/src/nmt-worker-client.ts);
this directory contains the JSONL stdio worker and its operator notes.

The worker is **local-only**: no network client, no API key and no remote BYOK
(DeepSeek/OpenAI/...) endpoint exists in either the TypeScript module or the
Python worker. Remote BYOK providers are separate `TransformTranslationProvider`
objects with separate `providerId` cache namespaces and must never be invoked
as a fallback here.

## Upstream facts (fetched 2026-12-31)

| Fact | Verified value | Source |
| --- | --- | --- |
| Repository | `OpenNMT/CTranslate2` (default `master`), a C++ + Python inference runtime | GitHub REST repo API |
| License | **MIT** (`OpenNMT/CTranslate2` LICENSE, GitHub license API spdx `MIT`) | GitHub API + raw LICENSE |
| Release | **v4.9.4**, published **2026-12-17T21:44:07Z** | GitHub releases API |
| Version context | v4.9.4 adds optimized Whisper timestamp rules and many Gemma/T5Gemma/ROCm fixes | v4.9.4 release notes |
| Stars / forks / open issues | 4,822 / 580 / 284 (snapshot at fetch time) | GitHub REST repo API |

CTranslate2 is not something this repository vendors; the Python package is an
external, optional runtime. Nothing is downloaded or installed by this worker.
See [https://github.com/OpenNMT/CTranslate2](https://github.com/OpenNMT/CTranslate2),
`docs/quantization.md`, `docs/quickstart.md` and the v4.9.4 release at
[https://github.com/OpenNMT/CTranslate2/releases/tag/v4.9.4](https://github.com/OpenNMT/CTranslate2/releases/tag/v4.9.4).

### Quantization: v4.9.4 uses exact `compute_type` strings, not an "int4" string

From the v4.9.4 `docs/quantization.md`:

- Conversion-time `--quantization`: `int8`, `int8_float32`, `int8_float16`,
  `int8_bfloat16`, `int16`, `float16`, `bfloat16`, `float32`.
- Runtime `compute_type`: `default`, `auto`, `int8`, `int8_float32`,
  `int8_float16`, `int8_bfloat16`, `int16`, `float16`, `float32`, `bfloat16`.
- **4-bit AWQ** is a separate weight quantization: documented as supported on
  NVIDIA GPU (Compute Capability >= 7.5) and not on MPS. The docs say
  "CTranslate2 internally handles the compute type for AWQ quantization."
  Therefore there is **no `int4` / `int4-awq` compute_type string** to pass;
  configure an AWQ-quantized model (for example a Hugging Face AWQ checkpoint)
  through the converter, then load it with `device="cuda"`. This adapter sets
  `quantization: "int4-awq"` in its own config, requires `device: "cuda"`, and
  omits `compute_type` when it calls CTranslate2.
- The adapter's `quantization: "int8"` path passes
  `compute_type: "int8"` by default. A documented `computeType` override is
  allowed (for example `int8_float16`).
- Converters and their CLI entry points in v4.9.4 include
  `ct2-transformers-converter`, `ct2-opennmt-py-converter`,
  `ct2-opennmt-tf-converter`, `ct2-fairseq-converter`,
  `ct2-marian-converter`, `ct2-opus-mt-converter`, and
  `ct2-eole-converter`. Example from the docs:
  `ct2-transformers-converter --model Helsinki-NLP/opus-mt-en-de --output_dir opus-mt-en-de`
  (add `--quantization int8` to quantize at conversion).
- The Python `Translator` constructor (v4.9.4 `python/cpp/translator.cc`)
  accepts `device`, `device_index`, `compute_type`, `inter_threads`,
  `intra_threads` and `max_queued_batches`; defaults are `device="cpu"`,
  `compute_type="default"`, `inter_threads=1`, `intra_threads=0` (0 = default).
  Possible `device` values documented there are `cpu`, `cuda`, `mps`, `auto`.
  This adapter exposes `cpu`, `cuda` and `auto`.

### Tokenization is outside CTranslate2

The v4.9.4 quickstart says: **"(De)tokenisation is handled outside of
CTranslate2"** and uses `sentencepiece.SentencePieceProcessor` to encode source
text before `translator.translate_batch([tokens])` and decode the returned
hypotheses tokens. CTranslate2 operates on token sequences. Consequently:

- The worker requires `tokenizerPath` pointing at a SentencePiece `.model`
  matching the converted NMT model, and lazily imports `sentencepiece` only on
  the first translate (an import failure is reported as `tokenizer-unavailable`
  and the client falls back to its deterministic mock).
- A real local run therefore needs: `ctranslate2` Python package (v4.9.4 or
  compatible), `sentencepiece`, a converted CTranslate2 model directory with
  `model.bin` + `config.json` (confirmed in `docs/conversion.md`), and the
  matching SentencePiece tokenizer file.
- No weights or tokenizer are downloaded by this repository.

### Windows notes

- The worker is spawned headlessly: Node `spawn(..., { windowsHide: true,
  shell: false, stdio: ['pipe','pipe','pipe'] })` with `PYTHONUNBUFFERED=1`;
  no console window is created and no PowerShell is involved.
- CTranslate2's own Python `__init__.py` at v4.9.4 has a `sys.platform ==
  "win32"` block that calls `os.add_dll_directory` and loads the package's
  `.dll` files, i.e. Windows is an upstream-supported target. This repository
  does not claim a local Windows runtime was exercised in this change.

## Adapter configuration

`LocalNmtWorkerClient` (`runtime/src/nmt-worker-client.ts`) options:

| Option | Meaning |
| --- | --- |
| `modelPath` | Converted CTranslate2 model directory (`model.bin`, `config.json`) |
| `modelId` | Stable internal cache identity; defaults to the model directory basename (sanitised) |
| `quantization` | `int8` (default) or `int4-awq` (case-insensitive; `int4_awq` accepted) |
| `computeType` | A documented CTranslate2 `compute_type`. For `int4-awq`, omit it (or use `default`/`auto`/`int4-awq` alias; CTranslate2 picks the AWQ type) |
| `device` | `cpu` (default), `cuda`, or `auto`. `int4-awq` requires `cuda` |
| `intraThreads` | Optional CTranslate2 `intra_threads` (1..256) |
| `interThreads` | Optional CTranslate2 `inter_threads` (1..64) |
| `timeoutMs` | Per-request timeout (default 15000ms, max 120000ms) |
| `tokenizerPath` | SentencePiece `.model` file (required for a real worker run) |
| `pythonExe` | Python executable (defaults to `NEWTYPE_NMT_PYTHON` or `python`) |
| `workerScriptPath` | Defaults to this directory's `ctranslate2_worker.py` (source and compiled layouts are resolved) |
| `stopGraceMs` | Grace before a stopped worker is force-killed (default 500ms) |

### Lazy load, fallback, lifecycle

- **Lazy:** constructing the client only validates/canonicalises configuration.
  No child process is spawned, no Python import runs, and no model/tokenizer is
  loaded until the first `translate()` that passes the local preflight.
- **Deterministic mock fallback:** `translate()` first checks `modelPath` /
  `model.bin` / `config.json`, `tokenizerPath`, and the worker script with
  Node `fs`. A missing artifact returns (without spawning) a labelled result:
  `backend: "mock-fallback"`, `fallbackReason: "model-not-found"` (or
  `model-path-missing`, `model-incomplete`, `tokenizer-missing`,
  `worker-script-missing`), `model: "mock-fallback:<reason>"` and
  `translatedText: "[mock-fallback:<reason>] " + text`. The same input and
  reason always produces the same result; nothing is downloaded.
- **Runtime absence:** a spawn failure (`ENOENT`/spawn error), an early worker
  exit, or a worker `error` frame with `runtime-unavailable` /
  `tokenizer-unavailable` is mapped to a mock fallback with `fallbackReason`
  `worker-spawn-failed`, `worker-exited` or `runtime-unavailable`. Errors
  such as timeout, cancellation, protocol corruption, or an explicit worker
  translation error reject with a structured `NmtWorkerError` rather than
  silently returning a fake translation.
- **Stop / dispose:** `stop()` is idempotent, rejects all pending requests with
  `NMT_WORKER_STOPPED`, closes stdin for a graceful exit, waits up to
  `stopGraceMs`, then force-kills the child. `dispose()` is an alias.
  A later `translate()` lazily spawns a fresh worker after stop (safe
  re-initialisation). Per-request timeout and cancellation also reject the
  pending promise and kill the worker so the next request re-initialises cleanly.
- **Bounds:** stdout is parsed as line-delimited JSON with a 1,048,576-character
  line cap; stderr is kept only as a bounded diagnostic tail and never printed.

## Wire protocol (version 1, JSONL over stdio)

Request (one line on stdin, sent by `LocalNmtWorkerClient`):

    {"id":"nmt-1","type":"translate","protocolVersion":1,"text":"Hello","sourceLocale":"en","targetLocale":"ja",
     "config":{"modelPath":"C:\\models\\en-ja-ct2","modelId":"en-ja-ct2","quantization":"int8",
               "computeType":"int8","device":"cpu","intraThreads":4,"interThreads":1,
               "tokenizerPath":"C:\\models\\en-ja.spm"}}

Success response (one line on stdout):

    {"id":"nmt-1","type":"result","protocolVersion":1,"translatedText":"こんにちは","backend":"ctranslate2",
     "backendVersion":"4.9.4","depthUsed":0}

Error response (stdout, never a source-text echo):

    {"id":"nmt-1","type":"error","protocolVersion":1,"code":"runtime-unavailable","message":"ctranslate2 is not importable: ..."}

An optional `{"id":"...","type":"shutdown"}` returns `type:"shutdown_ack"` and exits.
EOF on stdin also exits gracefully. Diagnostics must use stderr only.

## transform_cache integration

`LocalNmtTransformAdapter` wraps the existing `TransformTranslationPipeline`
(no edits to `runtime/src/bridge.ts`):

- The existing `TransformCachePort` owns the content-addressed key
  (`createTransformCacheKey`: normalized-text SHA-256 + source/target locale +
  policyId + providerId), LRU/TTL semantics, store metadata and lookup stats.
- This client is a `TransformTranslationProvider`: `id` is the deterministic
  providerId `local-ctranslate2:<quantization>:<computeType|auto>:<modelId>`, so
  INT8/AWQ and different models never collide in `transform_cache`, and a
  remote BYOK provider's id cannot collide with it. `providerModel` is
  `ctranslate2:<quantization>:<computeType|auto>:<modelId>` on real results and
  `mock-fallback:<reason>` on fallbacks.
- `LocalNmtTransformAdapter.translate()` returns the normal
  `TransformTranslationResult` plus `backend`, optional `fallbackReason`,
  `quantization` and `modelId`. `cacheHit`, `providerCalled`, cacheKey,
  latency stats and cache invalidate/clear remain those of the existing
  pipeline. Mock-fallback entries are evicted immediately after the call so a
  later real model install cannot be masked by a cached mock for the TTL.

## Tests (Node only; no Cargo)

From the repository root after `npm ci`:

    npm run build
    node --test runtime/dist/test/nmt-worker-client.test.js

The focused suite uses a temporary Node-based fake worker script and temporary
model/tokenizer placeholders; it never installs or downloads CTranslate2.