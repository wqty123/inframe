#pragma once

// Macro adapter 3: Win32/DirectWrite selective pre-raster text and geometry
// extraction (Refs #374).
//
// This is a host-injected, process-selective adapter, not a global
// interceptor and not an injector:
//   - config.enabled defaults to false; Attach performs zero installs until
//     the host explicitly opts in;
//   - every attach requires an explicit SafetyInspector::Evaluate(context)
//     decision of HookDecision::AllowWhitelisted; authorization is never
//     inferred from config;
//   - the host supplies already-resolved target/detour addresses and the
//     DirectWrite measurements. This header composes DWriteHook/
//     IDetourBackend and never scans modules, patches vtable slots or
//     injects a process;
//   - the host supplies the explicit whitelist data out-of-band.
//   - Authorize(context) is the pure policy gate: it evaluates
//     SafetyInspector::Evaluate(context) but cannot prove how that context was
//     produced. Win32 hosts should call AuthorizeCurrentProcess()/
//     AttachCurrentProcess(), which run the real
//     SafetyInspector::InspectProcess(GetCurrentProcessId(), ...) first. The
//     context-taking entries are for already-inspected host contexts and
//     deterministic tests.
//   - once installed, the DWrite target is process-wide; per-window filtering
//     stays host work. The adapter gives a same-thread reentry guard but no
//     global TLS suppression: host detours must still mark host-owned layouts
//     through DWriteLayoutRecord::shadow / DWriteDrawEvent::shadow.
//
// Host detour data path:
//   successful CreateTextLayout -> OnLayoutCreated(DWriteLayoutRecord)
//   DrawTextLayout              -> OnDrawTextLayout(DWriteDrawEvent)
//       -> one PreRasterTextObservation (boundary=DirectWriteDrawTextLayout)
//          with optional Client Area-normalized geometry, to the existing
//          IPreRasterTextSink.
//
// Scope honesty: this covers only the two registered DirectWrite boundaries.
// DrawGlyphRun, custom text renderers, GDI and DXGI are out of scope. A live
// Windows attach and display validation remain host tasks; the unit tests
// exercise the deterministic contract with fake backends and metrics only.

#include "dwrite_hook.hpp"
#include "hook_watchdog.hpp"
#include "os_layer_capture.hpp"
#include "safety_inspector.hpp"

#include <cmath>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <optional>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

namespace newtype::hook {

inline const char* PreRasterTextBoundaryName(PreRasterTextBoundary boundary) {
    switch (boundary) {
        case PreRasterTextBoundary::DirectWriteCreateTextLayout: return "CreateTextLayout";
        case PreRasterTextBoundary::DirectWriteDrawTextLayout: return "DrawTextLayout";
    }
    return "Unknown";
}

/// DirectWrite measurements in DIPs. `left` and `top` are relative to the
/// DrawTextLayout origin, `width`/`height` are the layout text bounds reported
/// by DWRITE_TEXT_METRICS (not glyph overhang/ink bounds), `baseline` (when
/// available) is the first-line baseline offset from the layout top, and
/// `font_size` is a DIP size. The host reads these from IDWriteTextLayout;
/// this portable layer validates them before converting.
struct DWriteTextMetrics {
    float left = 0.0f;
    float top = 0.0f;
    float width = 0.0f;
    float height = 0.0f;
    std::optional<float> baseline;
    float font_size = 0.0f;
};

/// Client-space placement in DIPs. Callers with a non-identity render-target
/// transform must pass the already-transformed client-DIP origin; this header
/// deliberately does not guess Direct2D transform/DPI ordering.
struct DWriteClientPlacement {
    float origin_x = 0.0f;
    float origin_y = 0.0f;
    float client_width = 0.0f;
    float client_height = 0.0f;
    float dpi_scale = 1.0f;  // physical pixels per DIP; used only for font_px
};

/// A text layout captured at successful CreateTextLayout. layout_handle is a
/// weak observation key, never a nodeId: a later layout may reuse the address,
/// so OnLayoutCreated replaces the old record and Draw misses are dropped.
struct DWriteLayoutRecord {
    std::uintptr_t layout_handle = 0;
    std::u16string text;
    std::string locale;
    DWriteTextMetrics metrics;
    bool metrics_available = true;
    bool shadow = false;  // host-owned replacement layout: never re-capture
};

/// One DrawTextLayout call. frame_index is the host's latest DXGI frame (0 when
/// none); geometry_available=false means the host could not obtain trusted
/// metrics for this draw, which degrades to a text-only observation.
struct DWriteDrawEvent {
    std::uintptr_t layout_handle = 0;
    std::uint64_t frame_index = 0;
    DWriteClientPlacement placement;
    bool geometry_available = true;
    bool shadow = false;
};

enum class DWriteGeometryStatus : std::uint8_t {
    Normalized = 0,
    Clipped = 1,
    Unavailable = 2,
};

struct DWriteGeometryConversion {
    DWriteGeometryStatus status = DWriteGeometryStatus::Unavailable;
    PreRasterTextGeometry geometry;
};

/// Convert DirectWrite layout metrics + a DrawTextLayout origin into the shared
/// Client Area [0,1] geometry. Fully outside the client area or any non-finite
/// input returns Unavailable. A partially visible box is intersected with the
/// client area and marked clipped; no zero-size or guessed rect is fabricated.
/// baseline (when retained) is a Client Area absolute normalized y coordinate;
/// font_px is font_size * dpi_scale (physical pixels) when both are valid.
inline DWriteGeometryConversion NormalizeDWriteTextGeometry(
    const DWriteTextMetrics& metrics,
    const DWriteClientPlacement& placement) {
    DWriteGeometryConversion result;
    if (!std::isfinite(placement.origin_x) || !std::isfinite(placement.origin_y) ||
        !std::isfinite(placement.client_width) || !std::isfinite(placement.client_height) ||
        !(placement.client_width > 0.0f) || !(placement.client_height > 0.0f)) {
        return result;
    }
    if (!std::isfinite(metrics.left) || !std::isfinite(metrics.top) ||
        !std::isfinite(metrics.width) || !std::isfinite(metrics.height) ||
        !(metrics.width > 0.0f) || !(metrics.height > 0.0f)) {
        return result;
    }

    const double client_w = static_cast<double>(placement.client_width);
    const double client_h = static_cast<double>(placement.client_height);
    const double left = static_cast<double>(placement.origin_x) + metrics.left;
    const double top = static_cast<double>(placement.origin_y) + metrics.top;
    const double right = left + metrics.width;
    const double bottom = top + metrics.height;
    if (!std::isfinite(left) || !std::isfinite(top) ||
        !std::isfinite(right) || !std::isfinite(bottom)) {
        return result;
    }
    if (right <= 0.0 || bottom <= 0.0 || left >= client_w || top >= client_h) {
        return result;
    }

    const bool clipped = left < 0.0 || top < 0.0 || right > client_w || bottom > client_h;
    const double clipped_left = left < 0.0 ? 0.0 : (left > client_w ? client_w : left);
    const double clipped_top = top < 0.0 ? 0.0 : (top > client_h ? client_h : top);
    const double clipped_right = right < 0.0 ? 0.0 : (right > client_w ? client_w : right);
    const double clipped_bottom = bottom < 0.0 ? 0.0 : (bottom > client_h ? client_h : bottom);
    if (!(clipped_right > clipped_left) || !(clipped_bottom > clipped_top)) {
        return result;
    }

    PreRasterTextGeometry geometry;
    geometry.x = static_cast<float>(clipped_left / client_w);
    geometry.y = static_cast<float>(clipped_top / client_h);
    geometry.w = static_cast<float>((clipped_right - clipped_left) / client_w);
    geometry.h = static_cast<float>((clipped_bottom - clipped_top) / client_h);
    geometry.x = geometry.x < 0.0f ? 0.0f : (geometry.x > 1.0f ? 1.0f : geometry.x);
    geometry.y = geometry.y < 0.0f ? 0.0f : (geometry.y > 1.0f ? 1.0f : geometry.y);
    geometry.w = geometry.w < 0.0f ? 0.0f : (geometry.w > 1.0f ? 1.0f : geometry.w);
    geometry.h = geometry.h < 0.0f ? 0.0f : (geometry.h > 1.0f ? 1.0f : geometry.h);
    if (geometry.x + geometry.w > 1.0f) geometry.w = 1.0f - geometry.x;
    if (geometry.y + geometry.h > 1.0f) geometry.h = 1.0f - geometry.y;
    if (!(geometry.w > 0.0f) || !(geometry.h > 0.0f)) return result;
    geometry.clipped = clipped;

    if (metrics.baseline.has_value() && std::isfinite(*metrics.baseline) &&
        *metrics.baseline >= 0.0f) {
        const double absolute_baseline =
            static_cast<double>(placement.origin_y) + metrics.top + *metrics.baseline;
        if (std::isfinite(absolute_baseline) && absolute_baseline >= 0.0 &&
            absolute_baseline <= client_h) {
            geometry.baseline = static_cast<float>(absolute_baseline / client_h);
        }
    }
    if (std::isfinite(metrics.font_size) && metrics.font_size > 0.0f &&
        std::isfinite(placement.dpi_scale) && placement.dpi_scale > 0.0f) {
        const float font_px = metrics.font_size * placement.dpi_scale;
        if (std::isfinite(font_px) && font_px > 0.0f) geometry.font_px = font_px;
    }

    result.geometry = geometry;
    result.status = clipped ? DWriteGeometryStatus::Clipped : DWriteGeometryStatus::Normalized;
    return result;
}

struct DWriteSelectiveConfig {
    bool enabled = false;  // explicit opt-in; default performs zero installs
    std::size_t max_layout_records = 1024;
    std::size_t max_text_utf16_units = 32768;
    std::size_t max_total_text_utf16_units = 524288;  // sum over stored records
    std::size_t max_locale_bytes = 256;
};

enum class DWriteSelectiveState : std::uint8_t {
    Disabled = 0,
    Ready = 1,
    Denied = 2,
    Unavailable = 3,
    Attached = 4,
    RolledBack = 5,
    Detached = 6,
    CleanupPending = 7,  // a Remove failed; retry DetachCleanly
};

inline const char* DWriteSelectiveStateName(DWriteSelectiveState state) {
    switch (state) {
        case DWriteSelectiveState::Disabled: return "Disabled";
        case DWriteSelectiveState::Ready: return "Ready";
        case DWriteSelectiveState::Denied: return "Denied";
        case DWriteSelectiveState::Unavailable: return "Unavailable";
        case DWriteSelectiveState::Attached: return "Attached";
        case DWriteSelectiveState::RolledBack: return "RolledBack";
        case DWriteSelectiveState::Detached: return "Detached";
        case DWriteSelectiveState::CleanupPending: return "CleanupPending";
    }
    return "Unknown";
}

enum class DWriteObserveOutcome : std::uint8_t {
    EmittedWithGeometry = 0,
    EmittedTextOnly = 1,
    SkippedNotAttached = 2,
    SkippedShadow = 3,
    SkippedReentrant = 4,
    DroppedInvalidLayoutHandle = 5,
    DroppedMissingLayoutRecord = 6,
    SinkFailed = 7,
    CallbackFailed = 8,
};

inline const char* DWriteObserveOutcomeName(DWriteObserveOutcome outcome) {
    switch (outcome) {
        case DWriteObserveOutcome::EmittedWithGeometry: return "EmittedWithGeometry";
        case DWriteObserveOutcome::EmittedTextOnly: return "EmittedTextOnly";
        case DWriteObserveOutcome::SkippedNotAttached: return "SkippedNotAttached";
        case DWriteObserveOutcome::SkippedShadow: return "SkippedShadow";
        case DWriteObserveOutcome::SkippedReentrant: return "SkippedReentrant";
        case DWriteObserveOutcome::DroppedInvalidLayoutHandle: return "DroppedInvalidLayoutHandle";
        case DWriteObserveOutcome::DroppedMissingLayoutRecord: return "DroppedMissingLayoutRecord";
        case DWriteObserveOutcome::SinkFailed: return "SinkFailed";
        case DWriteObserveOutcome::CallbackFailed: return "CallbackFailed";
    }
    return "Unknown";
}

struct DWriteSelectiveMetrics {
    std::uint64_t policy_evaluations = 0;
    std::uint64_t policy_denials = 0;
    std::uint64_t attach_attempts = 0;
    std::uint64_t attach_successes = 0;
    std::uint64_t attach_failures = 0;
    std::uint64_t rollbacks = 0;
    std::uint64_t detaches = 0;
    std::uint64_t detach_failures = 0;
    std::uint64_t callback_exceptions = 0;
    std::uint64_t reentrant_skipped = 0;
    std::uint64_t layouts_recorded = 0;
    std::uint64_t layout_records_replaced = 0;
    std::uint64_t layout_records_evicted = 0;
    std::uint64_t layout_records_rejected = 0;
    std::uint64_t draw_events = 0;
    std::uint64_t observations_emitted = 0;
    std::uint64_t geometry_emitted = 0;
    std::uint64_t geometry_clipped = 0;
    std::uint64_t text_only_emitted = 0;
    std::uint64_t geometry_degraded = 0;
    std::uint64_t shadow_skipped = 0;
    std::uint64_t unattached_skipped = 0;
    std::uint64_t missing_layout_records = 0;
    std::uint64_t sink_failures = 0;
};

namespace dwrite_selective_detail {
struct CaptureDepthScope {
    std::uint32_t& depth;
    explicit CaptureDepthScope(std::uint32_t& value) : depth(value) { ++depth; }
    ~CaptureDepthScope() { --depth; }
    CaptureDepthScope(const CaptureDepthScope&) = delete;
    CaptureDepthScope& operator=(const CaptureDepthScope&) = delete;
};
}  // namespace dwrite_selective_detail

/// Composition adapter for a host-injected DirectWrite detour. It owns a
/// DWriteHook (lifecycle + failure rollback) and one optional geometry
/// conversion stage. It is single-writer / not thread-safe, like DWriteHook.
class DWriteSelectiveAdapter final : public IHookSubsystem {
public:
    DWriteSelectiveAdapter(IDetourBackend* backend,
                          IPreRasterTextSink* sink,
                          DWriteSelectiveConfig config = DWriteSelectiveConfig{})
        : config_(config), hook_(backend), sink_(sink),
          state_(config.enabled ? DWriteSelectiveState::Ready : DWriteSelectiveState::Disabled) {}

    ~DWriteSelectiveAdapter() override {
        try {
            if (hook_.IsAttached() || hook_.HasInstalledTargets()) {
                RollbackAll();
                DetachCleanly();
            }
        } catch (...) {
            // Best-effort only: a destructor must never let cleanup escape.
        }
    }

    DWriteSelectiveAdapter(const DWriteSelectiveAdapter&) = delete;
    DWriteSelectiveAdapter& operator=(const DWriteSelectiveAdapter&) = delete;
    DWriteSelectiveAdapter(DWriteSelectiveAdapter&&) = delete;
    DWriteSelectiveAdapter& operator=(DWriteSelectiveAdapter&&) = delete;

    const char* Name() const override { return "dwrite_selective"; }

    // Only the two supported DirectWrite capture boundaries can be registered
    // before attach. The same target or detour cannot be reused for both.
    bool AddTarget(PreRasterTextBoundary boundary, void* target, void* detour) {
        if (boundary != PreRasterTextBoundary::DirectWriteCreateTextLayout &&
            boundary != PreRasterTextBoundary::DirectWriteDrawTextLayout) {
            last_error_ = "DWriteSelectiveAdapter: unsupported boundary";
            return false;
        }
        if (hook_.IsAttached() || hook_.HasInstalledTargets() ||
            state_ == DWriteSelectiveState::CleanupPending) {
            last_error_ = "DWriteSelectiveAdapter: cannot add a target after attach";
            return false;
        }
        if (target == nullptr || detour == nullptr) {
            last_error_ = "DWriteSelectiveAdapter: target/detour is null";
            return false;
        }
        for (const auto& binding : bindings_) {
            if (binding.boundary == boundary) {
                last_error_ = "DWriteSelectiveAdapter: boundary already registered";
                return false;
            }
            if (binding.target == target) {
                last_error_ = "DWriteSelectiveAdapter: target already registered";
                return false;
            }
            if (binding.detour == detour) {
                last_error_ = "DWriteSelectiveAdapter: detour already registered";
                return false;
            }
        }
        hook_.AddTarget(PreRasterTextBoundaryName(boundary), target, detour);
        bindings_.push_back(TargetBinding{boundary, target, detour});
        return true;
    }

    /// Pure policy-evaluation entry point for an already-inspected host
    /// context. It intentionally does not call InspectProcess, so synthetic
    /// test contexts are accepted here; Win32 hosts use
    /// AuthorizeCurrentProcess() for the real self-process inspection.
    bool Authorize(const ProcessInspectionContext& context) {
        const HookDecision decision = SafetyInspector::Evaluate(context);
        last_decision_ = decision;
        ++metrics_.policy_evaluations;
        if (decision != HookDecision::AllowWhitelisted) {
            ++metrics_.policy_denials;
            if (hook_.IsAttached() || hook_.HasInstalledTargets()) {
                RollbackAll();
                DetachCleanly();
            }
            if (state_ == DWriteSelectiveState::CleanupPending) {
                policy_evaluated_ = false;
            } else {
                policy_evaluated_ = true;
                state_ = DWriteSelectiveState::Denied;
            }
            return false;
        }
        policy_evaluated_ = true;
        if (state_ != DWriteSelectiveState::CleanupPending &&
            !hook_.IsAttached() && !hook_.HasInstalledTargets()) {
            state_ = config_.enabled ? DWriteSelectiveState::Ready : DWriteSelectiveState::Disabled;
        }
        return true;
    }

    /// Convenience for an already-inspected context. It does not perform live
    /// Win32 inspection; production hosts should prefer AttachCurrentProcess().
    bool AttachForProcess(const ProcessInspectionContext& context, std::string* error) {
        if (!Authorize(context)) {
            SetError(error, std::string("DWriteSelectiveAdapter: safety gate denied: ") +
                               HookDecisionName(last_decision_));
            return false;
        }
        return Attach(error);
    }

#if defined(_WIN32)
    /// Real Win32 path: inspect the current process with the existing
    /// SafetyInspector (protection, loaded modules, image name), then apply
    /// the same pure gate. The host still supplies the explicit whitelist
    /// decision; this header embeds no executable allowlist.
    bool AuthorizeCurrentProcess(bool explicitly_whitelisted,
                                 std::string* error = nullptr) {
        const ProcessInspectionContext context = SafetyInspector::InspectProcess(
            static_cast<std::uint32_t>(GetCurrentProcessId()), explicitly_whitelisted);
        if (!Authorize(context)) {
            std::string message =
                std::string("DWriteSelectiveAdapter: safety gate denied: ") +
                HookDecisionName(last_decision_);
            if (!context.inspection_error.empty()) {
                message += " (" + context.inspection_error + ")";
            }
            last_error_ = message;
            SetError(error, message);
            return false;
        }
        last_error_.clear();
        return true;
    }

    /// Real Win32 convenience: inspect + authorize the current process, then
    /// attach only if the existing safety gate returns AllowWhitelisted.
    bool AttachCurrentProcess(bool explicitly_whitelisted,
                              std::string* error = nullptr) {
        if (!AuthorizeCurrentProcess(explicitly_whitelisted, error)) return false;
        return Attach(error);
    }
#endif

    bool Attach(std::string* error) override {
        ++metrics_.attach_attempts;
        if (!config_.enabled) {
            state_ = DWriteSelectiveState::Disabled;
            ++metrics_.attach_failures;
            return Fail(error, "DWriteSelectiveAdapter: disabled by config");
        }
        if (state_ == DWriteSelectiveState::CleanupPending ||
            (hook_.HasInstalledTargets() && !hook_.IsAttached())) {
            state_ = DWriteSelectiveState::CleanupPending;
            ++metrics_.attach_failures;
            return Fail(error, "DWriteSelectiveAdapter: previous cleanup is incomplete; retry DetachCleanly()");
        }
        if (!policy_evaluated_) {
            state_ = DWriteSelectiveState::Denied;
            ++metrics_.attach_failures;
            return Fail(error, "DWriteSelectiveAdapter: safety gate was not evaluated");
        }
        if (last_decision_ != HookDecision::AllowWhitelisted) {
            state_ = DWriteSelectiveState::Denied;
            ++metrics_.attach_failures;
            return Fail(error, std::string("DWriteSelectiveAdapter: safety gate denied: ") +
                               HookDecisionName(last_decision_));
        }
        if (sink_ == nullptr) {
            state_ = DWriteSelectiveState::Unavailable;
            ++metrics_.attach_failures;
            return Fail(error, "DWriteSelectiveAdapter: pre-raster sink is null");
        }
        if (bindings_.empty()) {
            state_ = DWriteSelectiveState::Unavailable;
            ++metrics_.attach_failures;
            return Fail(error, "DWriteSelectiveAdapter: no hook targets registered");
        }
        if (hook_.IsAttached()) {
            hook_.SetPolicyActive(true);
            state_ = DWriteSelectiveState::Attached;
            ++metrics_.attach_successes;
            last_error_.clear();
            return true;
        }
        if (!hook_.Attach(error)) {
            ++metrics_.attach_failures;
            if (hook_.HasInstalledTargets() || hook_.IsAttached()) {
                state_ = DWriteSelectiveState::CleanupPending;
            } else {
                state_ = DWriteSelectiveState::Unavailable;
            }
            if (error != nullptr && !error->empty()) {
                last_error_ = *error;
            } else {
                last_error_ = "DWriteSelectiveAdapter: attach failed";
            }
            return false;
        }
        hook_.SetPolicyActive(true);
        state_ = DWriteSelectiveState::Attached;
        ++metrics_.attach_successes;
        last_error_.clear();
        return true;
    }

    void RollbackAll() override {
        if (hook_.IsAttached() && hook_.IsPolicyActive()) {
            hook_.RollbackAll();
            ClearCapturedState();
            state_ = DWriteSelectiveState::RolledBack;
            ++metrics_.rollbacks;
        }
    }

    void DetachCleanly() override {
        if (!hook_.IsAttached() && !hook_.HasInstalledTargets() &&
            state_ != DWriteSelectiveState::CleanupPending) {
            return;
        }
        std::string cleanup_error;
        const bool reported_clean = hook_.DetachCleanlyReported(&cleanup_error);
        ClearCapturedState();
        policy_evaluated_ = false;
        if (!reported_clean || hook_.HasInstalledTargets() || hook_.IsAttached()) {
            state_ = DWriteSelectiveState::CleanupPending;
            ++metrics_.detach_failures;
            last_error_ = "DWriteSelectiveAdapter: detach incomplete";
            if (!cleanup_error.empty()) last_error_ += ": " + cleanup_error;
            return;
        }
        state_ = DWriteSelectiveState::Detached;
        ++metrics_.detaches;
        last_error_.clear();
    }

    bool IsAttached() const override { return hook_.IsAttached(); }
    bool IsObserving() const { return hook_.IsAttached() && hook_.IsPolicyActive(); }
    DWriteSelectiveState State() const { return state_; }
    bool PolicyEvaluated() const { return policy_evaluated_; }
    HookDecision LastDecision() const { return last_decision_; }
    const DWriteSelectiveConfig& Config() const { return config_; }
    const std::string& LastError() const { return last_error_; }
    std::size_t LayoutRecordCount() const { return layouts_.size(); }
    std::uint64_t CaptureSequence() const { return capture_sequence_; }
    std::size_t TargetCount() const { return bindings_.size(); }
    const DWriteSelectiveMetrics& Metrics() const { return metrics_; }

    /// The trampoline recorded by the backend for a registered boundary, or
    /// null before a successful Attach. Host detours call this original.
    void* OriginalFor(PreRasterTextBoundary boundary) const {
        for (const auto& binding : bindings_) {
            if (binding.boundary == boundary) return hook_.OriginalForTarget(binding.target);
        }
        return nullptr;
    }

    /// Record a successful CreateTextLayout result. This is a detour callback
    /// boundary: noexcept and contained. The bounded registry invalidates an
    /// existing handle before rejecting its replacement, so pointer reuse can
    /// never emit the old layout's text.
    bool OnLayoutCreated(const DWriteLayoutRecord& record) noexcept {
        if (capture_depth_ != 0) {
            ++metrics_.reentrant_skipped;
            return false;
        }
        try {
            dwrite_selective_detail::CaptureDepthScope depth(capture_depth_);
            return OnLayoutCreatedImpl(record);
        } catch (...) {
            ++metrics_.callback_exceptions;
            return false;
        }
    }

    /// Emit one pre-raster observation for a DrawTextLayout call. This is a
    /// detour callback boundary: noexcept, with same-instance reentry and all
    /// exceptions contained. Geometry is normalized only when both metrics and
    /// placement are trusted; otherwise text is emitted with no geometry.
    DWriteObserveOutcome OnDrawTextLayout(const DWriteDrawEvent& event) noexcept {
        if (capture_depth_ != 0) {
            ++metrics_.reentrant_skipped;
            return DWriteObserveOutcome::SkippedReentrant;
        }
        try {
            dwrite_selective_detail::CaptureDepthScope depth(capture_depth_);
            return OnDrawTextLayoutImpl(event);
        } catch (...) {
            ++metrics_.callback_exceptions;
            return DWriteObserveOutcome::CallbackFailed;
        }
    }

private:
    struct TargetBinding {
        PreRasterTextBoundary boundary;
        void* target;
        void* detour;
    };

    bool OnLayoutCreatedImpl(const DWriteLayoutRecord& record) {
        if (!IsObserving()) {
            ++metrics_.unattached_skipped;
            return false;
        }
        if (record.layout_handle == 0) {
            ++metrics_.layout_records_rejected;
            last_error_ = "DWriteSelectiveAdapter: invalid layout handle";
            return false;
        }
        if (record.shadow) {
            ++metrics_.shadow_skipped;
            // A shadow layout may reuse a live normal layout's handle. Never
            // leave the old text record addressable for this handle.
            ForgetLayoutRecord(record.layout_handle);
            return false;
        }
        if (record.text.empty()) {
            ++metrics_.layout_records_rejected;
            ForgetLayoutRecord(record.layout_handle);
            last_error_ = "DWriteSelectiveAdapter: empty text";
            return false;
        }
        if (record.text.size() > config_.max_text_utf16_units ||
            record.locale.size() > config_.max_locale_bytes) {
            ++metrics_.layout_records_rejected;
            ForgetLayoutRecord(record.layout_handle);
            last_error_ = "DWriteSelectiveAdapter: record exceeds configured text/locale limit";
            return false;
        }

        const auto existing = layouts_.find(record.layout_handle);
        const std::size_t old_units =
            existing != layouts_.end() ? existing->second.text.size() : 0;
        const std::size_t total_without_old =
            total_text_units_ >= old_units ? total_text_units_ - old_units : 0;
        if (record.text.size() > config_.max_total_text_utf16_units) {
            ++metrics_.layout_records_rejected;
            ForgetLayoutRecord(record.layout_handle);
            last_error_ = "DWriteSelectiveAdapter: text exceeds total budget";
            return false;
        }
        if (existing != layouts_.end() &&
            total_without_old > config_.max_total_text_utf16_units - record.text.size()) {
            ++metrics_.layout_records_rejected;
            ForgetLayoutRecord(record.layout_handle);
            last_error_ = "DWriteSelectiveAdapter: total text budget exceeded";
            return false;
        }
        if (existing != layouts_.end()) {
            existing->second = record;
            total_text_units_ = total_without_old + record.text.size();
            ++metrics_.layouts_recorded;
            ++metrics_.layout_records_replaced;
            last_error_.clear();
            return true;
        }
        if (config_.max_layout_records == 0) {
            ++metrics_.layout_records_rejected;
            last_error_ = "DWriteSelectiveAdapter: layout record capacity is zero";
            return false;
        }

        while (!layout_order_.empty() &&
               (layouts_.size() >= config_.max_layout_records ||
                total_text_units_ + record.text.size() > config_.max_total_text_utf16_units)) {
            const std::uintptr_t victim = layout_order_.front();
            layout_order_.pop_front();
            const auto found = layouts_.find(victim);
            if (found == layouts_.end()) continue;
            total_text_units_ -= found->second.text.size();
            layouts_.erase(found);
            ++metrics_.layout_records_evicted;
        }
        if (layouts_.size() >= config_.max_layout_records ||
            total_text_units_ + record.text.size() > config_.max_total_text_utf16_units) {
            ++metrics_.layout_records_rejected;
            last_error_ = "DWriteSelectiveAdapter: layout record capacity unavailable";
            return false;
        }
        layout_order_.push_back(record.layout_handle);
        try {
            layouts_.emplace(record.layout_handle, record);
        } catch (...) {
            layout_order_.pop_back();
            throw;
        }
        total_text_units_ += record.text.size();
        ++metrics_.layouts_recorded;
        last_error_.clear();
        return true;
    }

    DWriteObserveOutcome OnDrawTextLayoutImpl(const DWriteDrawEvent& event) {
        ++metrics_.draw_events;
        if (!IsObserving()) {
            ++metrics_.unattached_skipped;
            return DWriteObserveOutcome::SkippedNotAttached;
        }
        if (event.shadow) {
            ++metrics_.shadow_skipped;
            return DWriteObserveOutcome::SkippedShadow;
        }
        if (event.layout_handle == 0) {
            last_error_ = "DWriteSelectiveAdapter: invalid draw layout handle";
            return DWriteObserveOutcome::DroppedInvalidLayoutHandle;
        }
        const auto found = layouts_.find(event.layout_handle);
        if (found == layouts_.end()) {
            ++metrics_.missing_layout_records;
            return DWriteObserveOutcome::DroppedMissingLayoutRecord;
        }
        const DWriteLayoutRecord& record = found->second;
        if (record.shadow) {
            ++metrics_.shadow_skipped;
            return DWriteObserveOutcome::SkippedShadow;
        }

        PreRasterTextObservation observation;
        observation.frame_index = event.frame_index;
        observation.capture_sequence = ++capture_sequence_;
        observation.boundary = PreRasterTextBoundary::DirectWriteDrawTextLayout;
        observation.layout_handle = record.layout_handle;
        observation.text = record.text;
        observation.locale = record.locale;
        observation.shadow = false;

        bool geometry_emitted = false;
        if (event.geometry_available && record.metrics_available) {
            DWriteGeometryConversion conversion =
                NormalizeDWriteTextGeometry(record.metrics, event.placement);
            if (conversion.status != DWriteGeometryStatus::Unavailable) {
                observation.geometry = conversion.geometry;
                geometry_emitted = true;
                ++metrics_.geometry_emitted;
                if (conversion.geometry.clipped) ++metrics_.geometry_clipped;
            }
        }
        if (!geometry_emitted) ++metrics_.geometry_degraded;

        try {
            sink_->OnPreRasterText(observation);
        } catch (...) {
            // A detour callback must never let a sink exception cross the OS
            // boundary. Drop this observation and let the host pick its
            // explicit fallback (for example UIA or WGC OCR).
            ++metrics_.sink_failures;
            return DWriteObserveOutcome::SinkFailed;
        }
        ++metrics_.observations_emitted;
        if (!geometry_emitted) ++metrics_.text_only_emitted;
        last_error_.clear();
        return geometry_emitted ? DWriteObserveOutcome::EmittedWithGeometry
                                : DWriteObserveOutcome::EmittedTextOnly;
    }

    void ForgetLayoutRecord(std::uintptr_t handle) {
        const auto found = layouts_.find(handle);
        if (found == layouts_.end()) return;
        const std::size_t units = found->second.text.size();
        if (total_text_units_ >= units) {
            total_text_units_ -= units;
        } else {
            total_text_units_ = 0;
        }
        layouts_.erase(found);
        for (auto it = layout_order_.begin(); it != layout_order_.end(); ++it) {
            if (*it == handle) {
                layout_order_.erase(it);
                break;
            }
        }
    }

    void ClearCapturedState() {
        layouts_.clear();
        layout_order_.clear();
        total_text_units_ = 0;
    }

    bool Fail(std::string* error, const std::string& message) {
        last_error_ = message;
        if (error != nullptr) *error = last_error_;
        return false;
    }

    static void SetError(std::string* error, const std::string& message) {
        if (error != nullptr) *error = message;
    }

    DWriteSelectiveConfig config_;
    DWriteHook hook_;
    IPreRasterTextSink* sink_ = nullptr;
    std::vector<TargetBinding> bindings_;
    std::unordered_map<std::uintptr_t, DWriteLayoutRecord> layouts_;
    std::deque<std::uintptr_t> layout_order_;
    std::size_t total_text_units_ = 0;
    std::uint32_t capture_depth_ = 0;
    DWriteSelectiveState state_ = DWriteSelectiveState::Disabled;
    HookDecision last_decision_ = HookDecision::DenyInspectionFailed;
    bool policy_evaluated_ = false;
    std::uint64_t capture_sequence_ = 0;
    DWriteSelectiveMetrics metrics_;
    std::string last_error_;
};

} // namespace newtype::hook
