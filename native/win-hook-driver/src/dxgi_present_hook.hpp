#pragma once

// Optional whitelisted L4 DXGI `IDXGISwapChain::Present` hook subsystem (M4-2,
// Scenario B non-anti-cheat Japanese games). Installs the Present detour via an
// injected `IDetourBackend`; can render an overlay on the same frame. Detaches
// cleanly on agent stop (Scenario F) and participates in the 1-second host
// heartbeat watchdog (`IHookSubsystem`), which auto-runs
// `RollbackAll() + DetachCleanly()` on disconnect.

#include "detour.hpp"
#include "hook_watchdog.hpp"

#include <cstdint>
#include <string>

namespace inframe::hook {

enum class SwapChainApi : uint8_t {
    Unknown = 0,
    D3D11 = 1,
    D3D12 = 2
};

struct PresentHookMetrics {
    uint64_t frames_intercepted = 0;
    uint64_t overlay_draws = 0;
    uint64_t rollback_count = 0;
    uint64_t detach_count = 0;
    bool active = false;
    bool enabled = false;
    SwapChainApi api = SwapChainApi::Unknown;
};

class IDxgiPresentHook {
public:
    virtual ~IDxgiPresentHook() = default;
    virtual bool Attach(SwapChainApi api) = 0;
    virtual void SetEnabled(bool enabled) = 0;
    virtual void RollbackAll() = 0;
    virtual void DetachCleanly() = 0;
    virtual PresentHookMetrics GetMetrics() const = 0;
};

class DxgiPresentHook final : public IDxgiPresentHook, public IHookSubsystem {
public:
    DxgiPresentHook(IDetourBackend* backend, void* present_target, void* present_detour)
        : backend_(backend), target_(present_target), detour_(present_detour) {}

    // ---- IDxgiPresentHook ------------------------------------------------
    bool Attach(SwapChainApi api) override {
        std::string ignored;
        return AttachWithApi(api, &ignored);
    }

    void SetEnabled(bool enabled) override {
        enabled_ = enabled && attached_;
        metrics_.enabled = enabled_;
    }

    void RollbackAll() override {
        ClearEnabledState();
        ++metrics_.rollback_count;
    }

    void DetachCleanly() override {
        // Clear visual state without a second rollback count: watchdog Tick
        // already calls RollbackAll() before this idempotent detach step.
        ClearEnabledState();
        if (attached_ && backend_ != nullptr && target_ != nullptr) {
            std::string ignored;
            backend_->Remove(target_, &ignored);
        }
        original_ = nullptr;
        attached_ = false;
        api_ = SwapChainApi::Unknown;
        metrics_.active = false;
        metrics_.api = SwapChainApi::Unknown;
        ++metrics_.detach_count;
    }

    PresentHookMetrics GetMetrics() const override { return metrics_; }

    // ---- IHookSubsystem --------------------------------------------------
    const char* Name() const override { return "dxgi_present"; }

    bool Attach(std::string* error) override {
        const SwapChainApi api = metrics_.api == SwapChainApi::Unknown ? SwapChainApi::D3D11 : metrics_.api;
        return AttachWithApi(api, error);
    }

    bool IsAttached() const override { return attached_; }

    // ---- Concrete API ----------------------------------------------------
    bool AttachWithApi(SwapChainApi api, std::string* error) {
        if (attached_) {
            return true;
        }
        if (api != SwapChainApi::D3D11 && api != SwapChainApi::D3D12) {
            if (error != nullptr) *error = "DxgiPresentHook: unsupported SwapChain API";
            return false;
        }
        if (backend_ == nullptr) {
            if (error != nullptr) *error = "DxgiPresentHook: detour backend is null";
            return false;
        }
        if (target_ == nullptr || detour_ == nullptr) {
            if (error != nullptr) *error = "DxgiPresentHook: Present target/detour is null";
            return false;
        }
        std::string install_error;
        void* original = nullptr;
        if (!backend_->Install(target_, detour_, &original, &install_error)) {
            if (error != nullptr) *error = "DxgiPresentHook: failed to install Present detour: " + install_error;
            return false;
        }
        original_ = original;
        attached_ = true;
        api_ = api;
        enabled_ = true;
        metrics_.active = true;
        metrics_.enabled = true;
        metrics_.api = api;
        return true;
    }

    /// Called by the Present detour once per swapped frame.
    void RecordPresent(bool drew_overlay) {
        if (!attached_) {
            return;
        }
        ++metrics_.frames_intercepted;
        if (enabled_ && drew_overlay) {
            ++metrics_.overlay_draws;
        }
    }

    bool IsEnabled() const { return enabled_; }
    void* OriginalPresent() const { return original_; }

private:
    void ClearEnabledState() {
        enabled_ = false;
        metrics_.enabled = false;
    }

    IDetourBackend* backend_ = nullptr;
    void* target_ = nullptr;
    void* detour_ = nullptr;
    void* original_ = nullptr;
    bool attached_ = false;
    bool enabled_ = false;
    SwapChainApi api_ = SwapChainApi::Unknown;
    PresentHookMetrics metrics_;
};

} // namespace inframe::hook
