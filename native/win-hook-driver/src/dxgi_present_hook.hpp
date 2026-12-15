#pragma once

#include <cstdint>

namespace inframe::hook {

enum class SwapChainApi : uint8_t {
    D3D11 = 1,
    D3D12 = 2
};

struct PresentHookMetrics {
    uint64_t frames_intercepted = 0;
    uint64_t overlay_draws = 0;
    bool active = false;
};

/// Contract for optional whitelisted L4 DXGI `IDXGISwapChain::Present` hook
/// (Scenario B non-anti-cheat Japanese games). Must detach cleanly on agent stop (Scenario F).
class IDxgiPresentHook {
public:
    virtual ~IDxgiPresentHook() = default;
    virtual bool Attach(SwapChainApi api) = 0;
    virtual void SetEnabled(bool enabled) = 0;
    virtual void DetachCleanly() = 0;
    virtual PresentHookMetrics GetMetrics() const = 0;
};

} // namespace inframe::hook
