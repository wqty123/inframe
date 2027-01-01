#pragma once

// Universal OS-layer capture contracts for pre-rasterization text and frame
// clock. This boundary is deliberately game-agnostic: no executable names,
// offsets, signatures, title ids or per-game rules belong here. The explicit
// whitelist/safety gate lives in safety_inspector.hpp.
//
// Data path:
//   DirectWrite CreateTextLayout / DrawTextLayout detour
//     -> PreRasterTextObservation -> IPreRasterTextSink
//   DXGI Present detour -> FrameClock::ObservePresent -> IFrameClockSink
// The host may pair a capture sequence with the latest frame index; minhook or
// another detour backend only supplies the function hooks, never policy.

#include <cstdint>
#include <optional>
#include <string>
#include <utility>

namespace newtype::hook {

enum class PreRasterTextBoundary : std::uint8_t {
    DirectWriteCreateTextLayout = 1,
    DirectWriteDrawTextLayout = 2,
};

/// Optional Client Area [0,1] geometry for a pre-rasterized text observation.
/// Mirrors the shared `NormRect` fields (x/y/w/h plus optional baseline/fontPx)
/// and marks a box intersected with the Client Area edge. `font_px` is in
/// physical pixels when the adapter received a valid dpi_scale.
struct PreRasterTextGeometry {
    float x = 0.0f;
    float y = 0.0f;
    float w = 0.0f;
    float h = 0.0f;
    std::optional<float> baseline;
    std::optional<float> font_px;
    bool clipped = false;
};

/// One pre-rasterization DirectWrite text observation. The text is the source
/// UTF-16 run before any host-owned shadow layout is drawn; no game-specific
/// extraction heuristic is involved.
struct PreRasterTextObservation {
    std::uint64_t frame_index = 0;      // latest DXGI Present boundary, 0 = none yet
    std::uint64_t capture_sequence = 0; // monotonically increasing per driver
    PreRasterTextBoundary boundary = PreRasterTextBoundary::DirectWriteDrawTextLayout;
    std::uintptr_t layout_handle = 0;
    std::u16string text;
    std::string locale;                 // optional BCP-47 hint supplied by the OS
    bool shadow = false;                // host-owned replacement; never re-capture

    /// Optional Client Area [0,1] geometry supplied by the DirectWrite
    /// selective adapter. Absent means text-only degradation; consumers must
    /// not infer a zero rect or synthesize geometry.
    std::optional<PreRasterTextGeometry> geometry;
};

class IPreRasterTextSink {
public:
    virtual ~IPreRasterTextSink() = default;
    virtual void OnPreRasterText(const PreRasterTextObservation& observation) = 0;
};

/// A frame clock sample at the universal DXGI Present / swap-chain boundary.
/// qpc_ticks and qpc_frequency are absolute monotonic counter values.
struct FrameClockSample {
    std::uint64_t frame_index = 0;
    std::uint64_t qpc_ticks = 0;
    std::uint64_t qpc_frequency = 0;
    double delta_ms = 0.0;
};

/// Pure frame-boundary clock; call ObservePresent from the DXGI Present hook.
/// It is dependency-free so it can be unit-tested on any platform and reused
/// for any swap-chain surface rather than a specific game.
class FrameClock {
public:
    explicit FrameClock(std::uint64_t qpc_frequency = 0) : qpc_frequency_(qpc_frequency) {}

    void Reset() {
        frame_index_ = 0;
        last_qpc_ticks_ = 0;
        have_last_ = false;
        delta_ms_ = 0.0;
    }

    FrameClockSample ObservePresent(std::uint64_t qpc_ticks) {
        const bool has_previous = have_last_ && qpc_frequency_ != 0;
        const std::uint64_t previous = last_qpc_ticks_;
        ++frame_index_;
        if (has_previous && qpc_ticks >= previous) {
            delta_ms_ = static_cast<double>(qpc_ticks - previous) * 1000.0 /
                        static_cast<double>(qpc_frequency_);
        } else {
            delta_ms_ = 0.0;
        }
        last_qpc_ticks_ = qpc_ticks;
        have_last_ = true;
        return FrameClockSample{frame_index_, qpc_ticks, qpc_frequency_, delta_ms_};
    }

    std::uint64_t frame_index() const { return frame_index_; }
    std::uint64_t qpc_ticks() const { return last_qpc_ticks_; }
    std::uint64_t qpc_frequency() const { return qpc_frequency_; }
    double delta_ms() const { return delta_ms_; }

private:
    std::uint64_t qpc_frequency_ = 0;
    std::uint64_t frame_index_ = 0;
    std::uint64_t last_qpc_ticks_ = 0;
    bool have_last_ = false;
    double delta_ms_ = 0.0;
};

class IFrameClockSink {
public:
    virtual ~IFrameClockSink() = default;
    virtual void OnPresentFrame(const FrameClockSample& sample) = 0;
};

} // namespace newtype::hook
