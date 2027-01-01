#pragma once

// DirectWrite L4 text hook subsystem (M4-2).
//
// DirectWrite `IDWriteTextLayout` instances are immutable once created.
// Therefore L4 in-place text replacement intercepts
// `IDWriteFactory::CreateTextLayout` to map original layout handles to shadow
// translated clones, and swaps them dynamically inside
// `ID2D1RenderTarget::DrawTextLayout`. Dropping the shadow map restores
// original rendering immediately with zero memory corruption.
//
// Detours are installed through an injected `IDetourBackend` (MinHook/Detours
// binding supplied by the host). `DWriteHook` implements `IHookSubsystem` so
// the 1-second `HookWatchdogCoordinator` can auto-run `RollbackAll()` then
// `DetachCleanly()` on host disconnect.

#include "detour.hpp"
#include "hook_watchdog.hpp"

#include <cstdint>
#include <cstddef>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

namespace newtype::hook {

struct ShadowLayoutEntry {
    uintptr_t original_layout_ptr = 0;
    uintptr_t shadow_layout_ptr = 0;
    std::u16string original_text;
    std::u16string replaced_text;
};

class DirectWriteShadowCache {
public:
    void RegisterReplacement(ShadowLayoutEntry entry) {
        entries_[entry.original_layout_ptr] = std::move(entry);
    }

    uintptr_t ResolveForDraw(uintptr_t original_layout_ptr, bool policy_active) const {
        if (!policy_active) {
            return original_layout_ptr;
        }
        const auto it = entries_.find(original_layout_ptr);
        if (it == entries_.end() || it->second.shadow_layout_ptr == 0) {
            return original_layout_ptr;
        }
        return it->second.shadow_layout_ptr;
    }

    bool Find(uintptr_t original_layout_ptr, ShadowLayoutEntry* out) const {
        const auto it = entries_.find(original_layout_ptr);
        if (it == entries_.end() || out == nullptr) {
            return false;
        }
        *out = it->second;
        return true;
    }

    void RollbackAll() { entries_.clear(); }

    size_t Size() const { return entries_.size(); }

private:
    std::unordered_map<uintptr_t, ShadowLayoutEntry> entries_;
};

struct DWriteHookMetrics {
    bool attached = false;
    bool policy_active = false;
    uint64_t layouts_registered = 0;
    uint64_t draws_redirected = 0;
    uint64_t rollbacks = 0;
    uint64_t detach_count = 0;
};

class DWriteHook final : public IHookSubsystem {
public:
    /// `cache` is borrowed when non-null; otherwise the hook owns an internal one.
    explicit DWriteHook(IDetourBackend* backend, DirectWriteShadowCache* cache = nullptr)
        : backend_(backend), cache_(cache != nullptr ? cache : &owned_cache_) {}

    const char* Name() const override { return "dwrite"; }

    /// Registers a target/detour pair (e.g. CreateTextLayout, DrawTextLayout).
    void AddTarget(std::string name, void* target, void* detour) {
        DetourTarget entry;
        entry.name = std::move(name);
        entry.target = target;
        entry.detour = detour;
        targets_.push_back(std::move(entry));
    }

    bool Attach(std::string* error) override {
        if (attached_ && AllTargetsInstalled()) {
            return true;
        }
        if (attached_ || HasInstalledTargets()) {
            if (error != nullptr) *error = "DWriteHook: previous cleanup is incomplete; retry DetachCleanly()";
            return false;
        }
        if (backend_ == nullptr) {
            if (error != nullptr) *error = "DWriteHook: detour backend is null";
            return false;
        }
        if (targets_.empty()) {
            if (error != nullptr) *error = "DWriteHook: no hook targets registered";
            return false;
        }
        size_t installed_count = 0;
        for (auto& entry : targets_) {
            if (entry.target == nullptr || entry.detour == nullptr) {
                const bool rolled_back = RollbackInstalled(installed_count);
                if (error != nullptr) {
                    *error = "DWriteHook: target/detour is null for " + entry.name;
                    if (!rolled_back) *error += "; rollback incomplete: " + last_detach_error_;
                }
                return false;
            }
            std::string install_error;
            void* original = nullptr;
            if (!backend_->Install(entry.target, entry.detour, &original, &install_error)) {
                const bool rolled_back = RollbackInstalled(installed_count);
                if (error != nullptr) {
                    *error = "DWriteHook: failed to install detour " + entry.name + ": " + install_error;
                    if (!rolled_back) *error += "; rollback incomplete: " + last_detach_error_;
                }
                return false;
            }
            entry.original = original;
            entry.installed = true;
            ++installed_count;
        }
        attached_ = true;
        metrics_.attached = true;
        return true;
    }

    void SetPolicyActive(bool active) {
        policy_active_ = active && attached_;
        metrics_.policy_active = policy_active_;
    }

    void RegisterReplacement(ShadowLayoutEntry entry) {
        cache_->RegisterReplacement(std::move(entry));
        ++metrics_.layouts_registered;
    }

    /// Returns the shadow layout pointer when the policy is active and a
    /// replacement exists; otherwise the original pointer.
    uintptr_t ResolveDrawLayout(uintptr_t original_layout_ptr) {
        const uintptr_t resolved = cache_->ResolveForDraw(original_layout_ptr, policy_active_);
        if (resolved != original_layout_ptr) {
            ++metrics_.draws_redirected;
        }
        return resolved;
    }

    /// Drops every shadow layout so the next DrawTextLayout renders the original
    /// text. Detours stay installed until `DetachCleanly()`.
    void RollbackAll() override {
        ClearVisualState();
        ++metrics_.rollbacks;
    }

    /// Removes installed detours in reverse order and clears visual state.
    /// Returns false and records the first backend failure when any target may
    /// remain installed; the failed target stays marked installed for retry.
    /// Does not count as a second rollback: the watchdog calls RollbackAll
    /// first and this is the idempotent cleanup half of that teardown.
    bool DetachCleanlyReported(std::string* error = nullptr) {
        ClearVisualState();
        std::string first_error;
        bool failed = false;
        for (auto it = targets_.rbegin(); it != targets_.rend(); ++it) {
            if (!it->installed) continue;
            if (backend_ == nullptr) {
                failed = true;
                if (first_error.empty()) first_error = "DWriteHook: detour backend is null during detach";
                continue;
            }
            std::string remove_error;
            if (!backend_->Remove(it->target, &remove_error)) {
                failed = true;
                if (first_error.empty()) {
                    first_error = "DWriteHook: failed to remove detour " + it->name;
                    if (!remove_error.empty()) first_error += ": " + remove_error;
                }
                continue;
            }
            it->installed = false;
            it->original = nullptr;
        }
        attached_ = HasInstalledTargets();
        metrics_.attached = attached_;
        ++metrics_.detach_count;
        last_detach_error_ = failed ? first_error : "";
        if (error != nullptr) *error = last_detach_error_;
        return !failed;
    }

    void DetachCleanly() override {
        std::string ignored;
        (void)DetachCleanlyReported(&ignored);
    }

    bool IsAttached() const override { return attached_; }
    bool IsPolicyActive() const { return policy_active_; }
    const DWriteHookMetrics& Metrics() const { return metrics_; }
    const DirectWriteShadowCache& Cache() const { return *cache_; }

    /// The callable trampoline recorded by the backend for `target`, or null
    /// before Attach() succeeds. Host detours use this to forward to the
    /// original DirectWrite function.
    void* OriginalForTarget(void* target) const {
        for (const auto& entry : targets_) {
            if (entry.target == target) return entry.original;
        }
        return nullptr;
    }

    /// True if any target is still marked installed. This also covers a
    /// cleanup failure after a partial attach or detach; retry DetachCleanly().
    bool HasInstalledTargets() const {
        for (const auto& entry : targets_) {
            if (entry.installed) return true;
        }
        return false;
    }

    const std::string& LastDetachError() const { return last_detach_error_; }

private:
    void ClearVisualState() {
        cache_->RollbackAll();
        policy_active_ = false;
        metrics_.policy_active = false;
    }

    bool RollbackInstalled(size_t installed_count) {
        std::string first_error;
        bool failed = false;
        size_t index = installed_count;
        while (index > 0) {
            --index;
            auto& entry = targets_[index];
            if (!entry.installed) continue;
            if (backend_ == nullptr) {
                failed = true;
                if (first_error.empty()) first_error = "DWriteHook: detour backend is null during rollback";
                continue;
            }
            std::string remove_error;
            if (!backend_->Remove(entry.target, &remove_error)) {
                failed = true;
                if (first_error.empty()) {
                    first_error = "DWriteHook: failed to roll back " + entry.name;
                    if (!remove_error.empty()) first_error += ": " + remove_error;
                }
                continue;
            }
            entry.installed = false;
            entry.original = nullptr;
        }
        attached_ = HasInstalledTargets();
        metrics_.attached = attached_;
        last_detach_error_ = failed ? first_error : "";
        return !failed;
    }

    bool AllTargetsInstalled() const {
        if (targets_.empty()) return false;
        for (const auto& entry : targets_) {
            if (!entry.installed) return false;
        }
        return true;
    }

    IDetourBackend* backend_ = nullptr;
    DirectWriteShadowCache owned_cache_;
    DirectWriteShadowCache* cache_ = nullptr;
    std::vector<DetourTarget> targets_;
    bool attached_ = false;
    bool policy_active_ = false;
    DWriteHookMetrics metrics_;
    std::string last_detach_error_;
};

} // namespace newtype::hook
