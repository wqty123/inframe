#pragma once

#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

namespace inframe::hook {

enum class HookDecision : uint8_t {
    AllowWhitelisted = 0,
    DenyAntiCheatDetected = 1,
    DenyProtectedProcessLight = 2,
    DenyNotExplicitlyWhitelisted = 3,
    DenySystemCriticalProcess = 4
};

struct ProcessInspectionContext {
    uint32_t pid = 0;
    std::string executable_name;
    bool is_protected_process_light = false;
    bool is_explicitly_whitelisted = false;
    std::vector<std::string> loaded_modules;
};

/// Mandatory fail-closed gate executed BEFORE any L4 DirectWrite / DXGI hook is attached.
class SafetyInspector {
public:
    static bool HasAntiCheatModule(const std::vector<std::string>& modules) {
        static constexpr std::string_view kAntiCheatSignatures[] = {
            "easyanticheat",
            "bedaisy",
            "vgk.sys",
            "vgc.exe",
            "gamemon",
            "ace-base",
            "atvi-randgrid"
        };
        for (const auto& mod : modules) {
            std::string lower;
            lower.reserve(mod.size());
            for (unsigned char ch : mod) {
                lower.push_back(static_cast<char>(ch >= 'A' && ch <= 'Z' ? ch + 32 : ch));
            }
            for (const auto sig : kAntiCheatSignatures) {
                if (lower.find(sig) != std::string::npos) {
                    return true;
                }
            }
        }
        return false;
    }

    static HookDecision Evaluate(const ProcessInspectionContext& ctx) {
        if (ctx.is_protected_process_light) {
            return HookDecision::DenyProtectedProcessLight;
        }
        if (HasAntiCheatModule(ctx.loaded_modules)) {
            return HookDecision::DenyAntiCheatDetected;
        }
        if (!ctx.is_explicitly_whitelisted) {
            return HookDecision::DenyNotExplicitlyWhitelisted;
        }
        return HookDecision::AllowWhitelisted;
    }
};

} // namespace inframe::hook
