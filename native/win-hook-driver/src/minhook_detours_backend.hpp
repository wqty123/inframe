#pragma once

// Opt-in adapter over m417z/minhook-detours (MinHook-like API, Detours-like
// implementation; x86/x64/ARM64). The upstream library is fetched only when
// NEWTYPE_WIN_HOOK_DRIVER_ENABLE_MINHOOK_DETOURS is enabled; the default
// header-only test build stays entirely offline.
//
// This class implements both IDetourBackend (detour.hpp) and IHookSubsystem
// (hook_watchdog.hpp):
//   - Attach() maps to MH_Initialize().
//   - Install() maps MH_CreateHook + MH_EnableHook -> returned trampoline.
//   - Remove() maps MH_DisableHook + MH_RemoveHook.
//   - RollbackAll() disables every detour this backend installed (no arbitrary
//     hooks are touched; MH_ALL_HOOKS is deliberately never used).
//   - DetachCleanly() removes all owned detours and calls MH_Uninitialize().
//
// Register the backend with HookWatchdogCoordinator *after* all real hook
// subsystems: RollbackAll runs in registration order, then DetachCleanly runs
// in the same order. Hook subsystems first call backend.Remove(target) while
// the backend is still initialized; the backend's own DetachCleanly then
// releases the remaining hooks and MinHook-Detours itself.
//
// Not thread-safe for concurrent lifecycle mutation; hook dispatch itself is
// handled by the upstream library. Use one process-wide backend instance for
// the MinHook-Detours initialization epoch (MH_Initialize is process-global).

#if defined(NEWTYPE_WIN_HOOK_DRIVER_HAVE_MINHOOK_DETOURS)
#  if !defined(_WIN32)
#    error "minhook_detours_backend.hpp requires Windows (MinHook-Detours is a Win32 library)"
#  endif
#  include <MinHook.h>
#  include "detour.hpp"
#  include "hook_watchdog.hpp"

#include <algorithm>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

namespace newtype::hook {

class MinHookDetoursBackend final : public IDetourBackend, public IHookSubsystem {
public:
    MinHookDetoursBackend() = default;
    ~MinHookDetoursBackend() override {
        try {
            DetachCleanly();
        } catch (...) {
            // A destructor must never throw; best-effort teardown only.
        }
    }

    MinHookDetoursBackend(const MinHookDetoursBackend&) = delete;
    MinHookDetoursBackend& operator=(const MinHookDetoursBackend&) = delete;

    // ---- IHookSubsystem --------------------------------------------------
    const char* Name() const override { return "minhook_detours"; }
    bool IsAttached() const override { return initialized_; }

    bool Attach(std::string* error) override { return Initialize(error); }

    /// Disables every detour this backend installed. Created hook records stay
    /// alive for the watchdog's immediate DetachCleanly phase; only
    /// DetachCleanly removes them. This method is not a re-enable API.
    void RollbackAll() override {
        for (auto it = hook_order_.rbegin(); it != hook_order_.rend(); ++it) {
            auto found = hooks_.find(*it);
            if (found == hooks_.end() || !found->second.enabled) {
                continue;
            }
            const MH_STATUS status = MH_DisableHook(*it);
            if (status == MH_OK || status == MH_ERROR_DISABLED) {
                found->second.enabled = false;
            }
        }
    }

    /// Idempotent teardown. Removes hooks in reverse installation order and
    /// uninitializes MinHook-Detours only after no owned hooks remain.
    void DetachCleanly() override {
        for (auto it = hook_order_.rbegin(); it != hook_order_.rend(); ++it) {
            auto found = hooks_.find(*it);
            if (found == hooks_.end()) {
                continue;
            }
            if (found->second.enabled) {
                (void)MH_DisableHook(*it);
                found->second.enabled = false;
            }
            const MH_STATUS removed = MH_RemoveHook(*it);
            if (removed == MH_OK || removed == MH_ERROR_NOT_CREATED) {
                hooks_.erase(found);
            }
        }
        std::vector<void*> remaining;
        remaining.reserve(hook_order_.size());
        for (void* target : hook_order_) {
            if (hooks_.find(target) != hooks_.end()) {
                remaining.push_back(target);
            }
        }
        hook_order_.swap(remaining);

        if (initialized_ && hooks_.empty()) {
            const MH_STATUS status = MH_Uninitialize();
            if (status == MH_OK || status == MH_ERROR_NOT_INITIALIZED) {
                initialized_ = false;
            }
        }
    }

    // ---- IDetourBackend --------------------------------------------------
    /// Initializes the process-wide MinHook-Detours state. Idempotent for this
    /// instance. A second live owner gets MH_ERROR_ALREADY_INITIALIZED rather
    /// than silently sharing MH_Uninitialize ownership.
    bool Initialize(std::string* error) {
        if (initialized_) {
            return true;
        }
        const MH_STATUS status = MH_Initialize();
        if (status != MH_OK) {
            SetError(error, "MinHookDetoursBackend: MH_Initialize failed: " + StatusText(status));
            return false;
        }
        initialized_ = true;
        return true;
    }

    /// Create + enable a detour. On failure the partially created hook is
    /// removed, so IDetourBackend::Install never leaves a disabled stray hook.
    bool Install(void* target, void* detour, void** original_out, std::string* error) override {
        if (target == nullptr || detour == nullptr) {
            SetError(error, "MinHookDetoursBackend: target/detour is null");
            return false;
        }
        if (!initialized_) {
            std::string init_error;
            if (!Initialize(&init_error)) {
                SetError(error, init_error);
                return false;
            }
        }
        if (hooks_.find(target) != hooks_.end()) {
            SetError(error, "MinHookDetoursBackend: target is already installed");
            return false;
        }

        // MinHook-Detours stores this ppOriginal pointer inside its global hook
        // entry and dereferences it later (MH_DisableHook -> SlimDetoursDetachEx).
        // It must therefore outlive Install(): a stack local would dangle and the
        // detach would read a stale trampoline pointer (0xC0000005). Store it in
        // the node-based map record (references stay stable across rehash).
        auto inserted = hooks_.emplace(target, HookRecord{});
        HookRecord& record = inserted.first->second;
        record.detour = detour;
        const MH_STATUS created = MH_CreateHook(target, detour, &record.original);
        if (created != MH_OK) {
            hooks_.erase(inserted.first);
            SetError(error, "MinHookDetoursBackend: MH_CreateHook failed: " + StatusText(created));
            return false;
        }
        const MH_STATUS enabled = MH_EnableHook(target);
        if (enabled != MH_OK) {
            const MH_STATUS cleanup = MH_RemoveHook(target);
            std::string message = "MinHookDetoursBackend: MH_EnableHook failed: " + StatusText(enabled);
            message += "; rollback MH_RemoveHook=" + StatusText(cleanup);
            if (cleanup == MH_OK) {
                hooks_.erase(inserted.first);
            } else {
                // Keep the record while MinHook still owns the ppOriginal pointer.
                hook_order_.push_back(target);
            }
            SetError(error, message);
            return false;
        }

        record.enabled = true;
        hook_order_.push_back(target);
        if (original_out != nullptr) {
            *original_out = record.original;
        }
        return true;
    }

    bool Remove(void* target, std::string* error) override {
        if (!initialized_) {
            SetError(error, "MinHookDetoursBackend: not initialized");
            return false;
        }
        auto found = hooks_.find(target);
        if (found == hooks_.end()) {
            SetError(error, "MinHookDetoursBackend: target is not installed");
            return false;
        }
        if (found->second.enabled) {
            const MH_STATUS disabled = MH_DisableHook(target);
            if (disabled != MH_OK && disabled != MH_ERROR_DISABLED) {
                SetError(error, "MinHookDetoursBackend: MH_DisableHook failed: " + StatusText(disabled));
                return false;
            }
            found->second.enabled = false;
        }
        const MH_STATUS removed = MH_RemoveHook(target);
        if (removed != MH_OK) {
            SetError(error, "MinHookDetoursBackend: MH_RemoveHook failed: " + StatusText(removed));
            return false;
        }
        hooks_.erase(found);
        hook_order_.erase(std::remove(hook_order_.begin(), hook_order_.end(), target), hook_order_.end());
        return true;
    }

    bool IsInstalled(void* target) const override {
        return hooks_.find(target) != hooks_.end();
    }

    // ---- Introspection (for host diagnostics/tests) -----------------------
    bool IsInitialized() const { return initialized_; }
    size_t HookCount() const { return hooks_.size(); }
    bool IsEnabled(void* target) const {
        const auto found = hooks_.find(target);
        return found != hooks_.end() && found->second.enabled;
    }

private:
    struct HookRecord {
        void* detour = nullptr;
        void* original = nullptr;
        bool enabled = false;
    };

    static std::string StatusText(MH_STATUS status) {
        const char* name = MH_StatusToString(status);
        return std::string(name != nullptr ? name : "MH_UNKNOWN") + " (" +
               std::to_string(static_cast<int>(status)) + ")";
    }

    static void SetError(std::string* error, const std::string& message) {
        if (error != nullptr) {
            *error = message;
        }
    }

    bool initialized_ = false;
    std::unordered_map<void*, HookRecord> hooks_;
    std::vector<void*> hook_order_;
};

} // namespace newtype::hook

#endif // NEWTYPE_WIN_HOOK_DRIVER_HAVE_MINHOOK_DETOURS
