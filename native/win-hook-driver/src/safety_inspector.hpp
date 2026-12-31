#pragma once

// newtype L4 Hook Safety Inspector (M4-1)
//
// Mandatory fail-closed gate executed BEFORE any L4 DirectWrite / DXGI hook is
// attached. Two layers:
//   1. Pure policy evaluation (`Evaluate(ProcessInspectionContext)`) — portable,
//      unit-tested on every platform.
//   2. Real Win32 inspection (`InspectProcess` / `EvaluatePid`) — queries the
//      target's image name, PS protection level via
//      `GetProcessInformation(ProcessProtectionLevelInfo)` and loaded modules
//      via a Toolhelp32 snapshot. Any inspection failure denies (fail-closed).

#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

#if defined(_WIN32)
#  ifndef NOMINMAX
#    define NOMINMAX
#  endif
#  ifndef WIN32_LEAN_AND_MEAN
#    define WIN32_LEAN_AND_MEAN
#  endif
#  ifndef _WIN32_WINNT
#    define _WIN32_WINNT 0x0A00
#  endif
#  ifndef WINVER
#    define WINVER 0x0A00
#  endif
#  include <windows.h>
#  include <tlhelp32.h>
#endif

#if defined(_WIN32)
namespace newtype::hook::win32_detail {

// MinGW/Wine SDKs may not expose these Windows 10 declarations yet. Resolve the
// kernel32 exports dynamically so the fail-closed inspector remains buildable
// on older SDKs; a missing export is reported as an inspection failure.
struct ProcessProtectionLevelInformation {
    DWORD ProtectionLevel = 0;
};
constexpr DWORD kProcessProtectionLevelInfoClass = 7; // Microsoft SDK enum value
using GetProcessInformationFn = BOOL(WINAPI*)(HANDLE, DWORD, LPVOID, DWORD);
using QueryFullProcessImageNameWFn = BOOL(WINAPI*)(HANDLE, DWORD, LPWSTR, PDWORD);

inline FARPROC LoadKernel32Export(const char* name) {
    return GetProcAddress(GetModuleHandleW(L"kernel32.dll"), name);
}

} // namespace newtype::hook::win32_detail
#endif

namespace newtype::hook {

enum class HookDecision : uint8_t {
    AllowWhitelisted = 0,
    DenyAntiCheatDetected = 1,
    DenyProtectedProcessLight = 2,
    DenyNotExplicitlyWhitelisted = 3,
    DenySystemCriticalProcess = 4,
    DenyInspectionFailed = 5,
    DenyProtectedProcess = 6
};

/// Decoded PS_PROTECTION byte: bits 0..2 are the protection type
/// (0 = none, 1 = ProtectedLight / PPL, 2 = Protected / PP), bits 4..7 the signer;
/// bit 3 is the audit bit and is not a protection type.
struct ProtectionLevelInfo {
    bool is_protected_process = false;
    bool is_protected_process_light = false;
    uint8_t type = 0;
    uint8_t signer = 0;
};

inline ProtectionLevelInfo DecodeProtectionLevel(uint32_t protection_level) {
    ProtectionLevelInfo info;
    info.type = static_cast<uint8_t>(protection_level & 0x07);
    info.signer = static_cast<uint8_t>((protection_level >> 4) & 0x0F);
    info.is_protected_process_light = info.type == 1;
    info.is_protected_process = info.type == 2;
    return info;
}

/// GetProcessInformation(ProcessProtectionLevelInfo) returns a
/// PROCESS_PROTECTION_LEVEL enum value, not the raw PS_PROTECTION byte. Normalize
/// it to the byte layout DecodeProtectionLevel consumes; PROTECTION_LEVEL_NONE
/// (0xFFFFFFFE) is the documented unprotected marker. Unknown nonzero values
/// are treated as full protection (fail-closed).
inline uint32_t NormalizeWin32ProtectionLevel(uint32_t level) {
    if (level == 0xFFFFFFFEu) return 0x00u;
    switch (level) {
        case 0u: return 0x01u; // WINTCB_LIGHT: PPL with type 1
        case 2u: return 0x21u; // WINDOWS_LIGHT: PPL, signer 2
        case 3u: return 0x31u; // ANTIMALWARE_LIGHT: PPL, signer 3
        case 4u: return 0x41u; // LSA_LIGHT: PPL, signer 4
        case 6u: return 0x61u; // CODEGEN_LIGHT: PPL, signer 6
        case 8u: return 0x81u; // PPL_APP: PPL, signer 8
        case 1u: case 5u: case 7u: return 0x20u; // Windows / WinTcb / Authenticode: full protected
        default: return level <= 0xFFu ? level : 0x20u;
    }
}

inline std::string ToLowerAscii(std::string_view input) {
    std::string out;
    out.reserve(input.size());
    for (const char ch : input) {
        const auto c = static_cast<unsigned char>(ch);
        out.push_back(static_cast<char>(c >= 'A' && c <= 'Z' ? c + 32 : c));
    }
    return out;
}

inline bool ContainsAsciiCaseInsensitive(std::string_view haystack, std::string_view needle) {
    if (needle.empty() || needle.size() > haystack.size()) {
        return false;
    }
    const std::string h = ToLowerAscii(haystack);
    const std::string n = ToLowerAscii(needle);
    return h.find(n) != std::string::npos;
}

struct ProcessInspectionContext {
    uint32_t pid = 0;
    std::string executable_name;
    bool is_protected_process_light = false;
    bool is_protected_process = false;
    bool is_explicitly_whitelisted = false;
    bool inspection_failed = false;
    std::string inspection_error;
    uint32_t protection_level = 0;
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
            "atvi-randgrid",
            "anticheatexpert",
            "ace-game",
            "sguard64",
            "sguardsvc"
        };
        for (const auto& mod : modules) {
            for (const auto sig : kAntiCheatSignatures) {
                if (ContainsAsciiCaseInsensitive(mod, sig)) {
                    return true;
                }
            }
        }
        return false;
    }

    /// System-critical processes are never hooked even if misconfigured as whitelisted.
    static bool IsSystemCriticalProcess(std::string_view executable_name) {
        const std::string lower = ToLowerAscii(executable_name);
        static constexpr std::string_view kSystemCritical[] = {
            "system",
            "system idle process",
            "registry",
            "memory compression",
            "secure system",
            "smss.exe",
            "csrss.exe",
            "wininit.exe",
            "services.exe",
            "lsass.exe",
            "winlogon.exe",
            "svchost.exe",
            "fontdrvhost.exe",
            "dwm.exe"
        };
        for (const auto name : kSystemCritical) {
            if (lower == name) {
                return true;
            }
        }
        return false;
    }

    /// Pure policy evaluation over a (possibly collected) inspection context.
    static HookDecision Evaluate(const ProcessInspectionContext& ctx) {
        if (ctx.inspection_failed) {
            return HookDecision::DenyInspectionFailed;
        }
        if (ctx.is_protected_process) {
            return HookDecision::DenyProtectedProcess;
        }
        if (ctx.is_protected_process_light) {
            return HookDecision::DenyProtectedProcessLight;
        }
        if (IsSystemCriticalProcess(ctx.executable_name)) {
            return HookDecision::DenySystemCriticalProcess;
        }
        if (HasAntiCheatModule(ctx.loaded_modules)) {
            return HookDecision::DenyAntiCheatDetected;
        }
        if (!ctx.is_explicitly_whitelisted) {
            return HookDecision::DenyNotExplicitlyWhitelisted;
        }
        return HookDecision::AllowWhitelisted;
    }

#if defined(_WIN32)
    static std::string WideToUtf8(const wchar_t* text, size_t length) {
        if (text == nullptr || length == 0) {
            return {};
        }
        const int needed = WideCharToMultiByte(CP_UTF8, 0, text, static_cast<int>(length), nullptr, 0, nullptr, nullptr);
        if (needed <= 0) {
            return {};
        }
        std::string out(static_cast<size_t>(needed), '\0');
        WideCharToMultiByte(CP_UTF8, 0, text, static_cast<int>(length), out.data(), needed, nullptr, nullptr);
        return out;
    }

    static std::string BasenameOfPath(std::string_view path) {
        const size_t pos = path.find_last_of("\\/");
        return pos == std::string_view::npos ? std::string(path) : std::string(path.substr(pos + 1));
    }

    /// Queries the PS protection level byte. Returns false with `error` on any failure.
    static bool QueryProtectionLevel(HANDLE process, uint32_t* level_out, std::string* error) {
        if (level_out == nullptr) {
            if (error != nullptr) *error = "QueryProtectionLevel: null output";
            return false;
        }
        if (process == nullptr || process == INVALID_HANDLE_VALUE) {
            if (error != nullptr) *error = "QueryProtectionLevel: invalid process handle";
            return false;
        }
        const auto get_information = reinterpret_cast<win32_detail::GetProcessInformationFn>(
            win32_detail::LoadKernel32Export("GetProcessInformation"));
        if (get_information == nullptr) {
            if (error != nullptr) *error = "GetProcessInformation export unavailable";
            return false;
        }
        win32_detail::ProcessProtectionLevelInformation info{};
        if (!get_information(process, win32_detail::kProcessProtectionLevelInfoClass,
                             &info, sizeof(info))) {
            if (error != nullptr) {
                *error = "GetProcessInformation(ProcessProtectionLevelInfo) failed: win32=" +
                         std::to_string(static_cast<unsigned long>(GetLastError()));
            }
            return false;
        }
        *level_out = NormalizeWin32ProtectionLevel(static_cast<uint32_t>(info.ProtectionLevel));
        return true;
    }

    /// Enumerates loaded module base names (e.g. `EasyAntiCheat_EOS.dll`).
    static bool EnumerateModules(uint32_t pid, std::vector<std::string>* modules, std::string* error) {
        if (modules == nullptr) {
            if (error != nullptr) *error = "EnumerateModules: null output";
            return false;
        }
        modules->clear();
        const HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid);
        if (snapshot == INVALID_HANDLE_VALUE) {
            if (error != nullptr) {
                *error = "CreateToolhelp32Snapshot(modules) failed: win32=" +
                         std::to_string(static_cast<unsigned long>(GetLastError()));
            }
            return false;
        }
        MODULEENTRY32W entry{};
        entry.dwSize = sizeof(entry);
        if (!Module32FirstW(snapshot, &entry)) {
            if (error != nullptr) {
                *error = "Module32FirstW failed: win32=" +
                         std::to_string(static_cast<unsigned long>(GetLastError()));
            }
            CloseHandle(snapshot);
            return false;
        }
        do {
            modules->push_back(WideToUtf8(entry.szModule, wcslen(entry.szModule)));
        } while (Module32NextW(snapshot, &entry));
        CloseHandle(snapshot);
        return true;
    }

    static bool QueryImageName(HANDLE process, std::string* image_name, std::string* error) {
        if (image_name == nullptr || process == nullptr || process == INVALID_HANDLE_VALUE) {
            if (error != nullptr) *error = "QueryImageName: invalid argument";
            return false;
        }
        std::vector<wchar_t> buffer(32768, L'\0');
        DWORD length = static_cast<DWORD>(buffer.size());
        const auto query_image_name = reinterpret_cast<win32_detail::QueryFullProcessImageNameWFn>(
            win32_detail::LoadKernel32Export("QueryFullProcessImageNameW"));
        if (query_image_name == nullptr) {
            if (error != nullptr) *error = "QueryFullProcessImageNameW export unavailable";
            return false;
        }
        if (!query_image_name(process, 0, buffer.data(), &length)) {
            if (error != nullptr) {
                *error = "QueryFullProcessImageNameW failed: win32=" +
                         std::to_string(static_cast<unsigned long>(GetLastError()));
            }
            return false;
        }
        const std::string full = WideToUtf8(buffer.data(), static_cast<size_t>(length));
        *image_name = BasenameOfPath(full);
        return true;
    }

    /// Real Win32 inspection of `pid`. Never throws; every failure is recorded in
    /// `inspection_failed` / `inspection_error` and `Evaluate()` then denies.
    static ProcessInspectionContext InspectProcess(uint32_t pid, bool explicitly_whitelisted) {
        ProcessInspectionContext ctx;
        ctx.pid = pid;
        ctx.is_explicitly_whitelisted = explicitly_whitelisted;
        if (pid == 0) {
            ctx.inspection_failed = true;
            ctx.inspection_error = "InspectProcess: invalid pid 0";
            return ctx;
        }
        const HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (process == nullptr) {
            ctx.inspection_failed = true;
            ctx.inspection_error = "OpenProcess failed: win32=" +
                                   std::to_string(static_cast<unsigned long>(GetLastError()));
            return ctx;
        }

        std::string error;
        if (!QueryImageName(process, &ctx.executable_name, &error)) {
            ctx.inspection_failed = true;
            ctx.inspection_error = error;
            CloseHandle(process);
            return ctx;
        }

        uint32_t level = 0;
        if (!QueryProtectionLevel(process, &level, &error)) {
            // Older OS or access restriction: fail closed rather than assuming unprotected.
            ctx.inspection_failed = true;
            ctx.inspection_error = error;
            CloseHandle(process);
            return ctx;
        }
        ctx.protection_level = level;
        const ProtectionLevelInfo protection = DecodeProtectionLevel(level);
        ctx.is_protected_process = protection.is_protected_process;
        ctx.is_protected_process_light = protection.is_protected_process_light;
        CloseHandle(process);

        // Protected processes already deny; module enumeration is expected to be
        // inaccessible there and must not downgrade the decision to an error path.
        if (protection.is_protected_process || protection.is_protected_process_light) {
            return ctx;
        }

        if (!EnumerateModules(pid, &ctx.loaded_modules, &error)) {
            ctx.inspection_failed = true;
            ctx.inspection_error = error;
            return ctx;
        }
        return ctx;
    }

    /// Convenience: inspect `pid` on Win32 and evaluate the whitelist decision.
    static HookDecision EvaluatePid(uint32_t pid, bool explicitly_whitelisted) {
        return Evaluate(InspectProcess(pid, explicitly_whitelisted));
    }
#endif
};

inline const char* HookDecisionName(HookDecision decision) {
    switch (decision) {
        case HookDecision::AllowWhitelisted: return "AllowWhitelisted";
        case HookDecision::DenyAntiCheatDetected: return "DenyAntiCheatDetected";
        case HookDecision::DenyProtectedProcessLight: return "DenyProtectedProcessLight";
        case HookDecision::DenyNotExplicitlyWhitelisted: return "DenyNotExplicitlyWhitelisted";
        case HookDecision::DenySystemCriticalProcess: return "DenySystemCriticalProcess";
        case HookDecision::DenyInspectionFailed: return "DenyInspectionFailed";
        case HookDecision::DenyProtectedProcess: return "DenyProtectedProcess";
    }
    return "Unknown";
}

} // namespace newtype::hook
