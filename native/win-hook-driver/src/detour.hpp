#pragma once

// Detour backend abstraction shared by L4 hook subsystems (M4-2).
// Concrete MinHook / Microsoft Detours bindings implement IDetourBackend; the
// header-only hook logic and tests use an in-memory fake backend.

#include <string>

namespace inframe::hook {

struct DetourTarget {
    std::string name;
    void* target = nullptr;
    void* detour = nullptr;
    void* original = nullptr;
    bool installed = false;
};

class IDetourBackend {
public:
    virtual ~IDetourBackend() = default;
    /// Installs a detour at `target` redirecting to `detour`; writes the callable
    /// original (trampoline) pointer to `*original_out`. Returns false + error on failure.
    virtual bool Install(void* target, void* detour, void** original_out, std::string* error) = 0;
    /// Removes the detour at `target`. Returns false + error on failure.
    virtual bool Remove(void* target, std::string* error) = 0;
    virtual bool IsInstalled(void* target) const = 0;
};

} // namespace inframe::hook
