#pragma once

// Pluggable detour backend abstraction shared by L4 hook subsystems (M4-2).
// Any backend can implement IDetourBackend. minhook_detours_backend.hpp is the
// opt-in adapter over m417z/minhook-detours (MH_Initialize/MH_CreateHook/
// MH_EnableHook/MH_DisableHook/MH_RemoveHook -> Install/Remove/IsInstalled).
// The default header-only build downloads/links no hook library and its tests
// use an in-memory fake backend.

#include <string>

namespace newtype::hook {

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

} // namespace newtype::hook
