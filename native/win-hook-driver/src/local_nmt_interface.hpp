#pragma once

// Local quantized NMT interface boundary for the universal text pipeline.
//
// This is intentionally only a boundary: CTranslate2, OPUS-MT, ONNX/llama.cpp
// or similar local runtimes supply an implementation on the host. No remote or
// cloud model is implied, and callers must never treat a missing worker or
// translation as an identity echo. The Scenario B NDJSON worker protocol is
// owned by the host boundary; this header keeps the pure C++ contract small.
//
// No game identifiers or prompts belong here. Game/domain context is only an
// optional data field in NmtTextItem, never compiled-in code.

#include <cstdint>
#include <string>
#include <vector>

namespace newtype::hook {

enum class LocalNmtBackendKind : std::uint8_t {
    Unknown = 0,
    CTranslate2 = 1,
    OpusMt = 2,
};

struct NmtTextItem {
    std::string id;
    std::string text;
    std::string source_lang;
    std::string target_lang;
    std::string domain_hint;
};

struct NmtBatchRequest {
    std::string request_id;
    std::vector<NmtTextItem> items;
};

struct NmtTranslation {
    std::string id;
    std::string text;
};

struct NmtBatchResponse {
    std::vector<NmtTranslation> translations;
};

struct LocalNmtBackendDescriptor {
    LocalNmtBackendKind kind = LocalNmtBackendKind::Unknown;
    std::string backend_id;
    std::string model_id;
    std::string quantization; // e.g. int8/int4/q4/q5/q6/q8 descriptor
    bool local_only = true;
};

/// Implemented by a CTranslate2/OPUS-MT-backed worker adapter (or a test fake).
/// Implementations must be honest about readiness and errors; returning an
/// empty/missing translation must not be converted to source-text echo here.
class ILocalQuantizedNmtBackend {
public:
    virtual ~ILocalQuantizedNmtBackend() = default;
    virtual LocalNmtBackendDescriptor Describe() const = 0;
    virtual bool IsReady(std::string* error) const = 0;
    virtual bool TranslateBatch(const NmtBatchRequest& request,
                                NmtBatchResponse* response,
                                std::string* error) = 0;
};

} // namespace newtype::hook
