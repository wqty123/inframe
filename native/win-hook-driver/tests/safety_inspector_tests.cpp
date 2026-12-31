#include "safety_inspector.hpp"
#include "test_support.hpp"

#if defined(_WIN32)
#  include <windows.h>
#endif

using namespace newtype::hook;

INF_TEST(decode_protection_level_types) {
    const ProtectionLevelInfo none = DecodeProtectionLevel(0x00);
    REQUIRE(!none.is_protected_process);
    REQUIRE(!none.is_protected_process_light);
    REQUIRE(none.type == 0);

    const ProtectionLevelInfo lsa_light = DecodeProtectionLevel(0x41);
    REQUIRE(lsa_light.is_protected_process_light);
    REQUIRE(!lsa_light.is_protected_process);
    REQUIRE(lsa_light.type == 1);
    REQUIRE(lsa_light.signer == 4); // 0x41 = LSA signer (4) in the high nibble, PPL type 1 in low bits

    const ProtectionLevelInfo antimalware_light = DecodeProtectionLevel(0x31);
    REQUIRE(antimalware_light.is_protected_process_light);
    REQUIRE(!antimalware_light.is_protected_process);

    const ProtectionLevelInfo system_pp = DecodeProtectionLevel(0x72);
    REQUIRE(system_pp.is_protected_process);
    REQUIRE(!system_pp.is_protected_process_light);
    REQUIRE(system_pp.type == 2);
}

INF_TEST(anticheat_module_signatures_are_case_insensitive) {
    REQUIRE(SafetyInspector::HasAntiCheatModule({"EasyAntiCheat_EOS.dll"}));
    REQUIRE(SafetyInspector::HasAntiCheatModule({"BEDaisy.sys"}));
    REQUIRE(SafetyInspector::HasAntiCheatModule({"driver_vgk.sys"}));
    REQUIRE(SafetyInspector::HasAntiCheatModule({"GameMon.des"}));
    REQUIRE(SafetyInspector::HasAntiCheatModule({"ACE-BASE.sys"}));
    REQUIRE(SafetyInspector::HasAntiCheatModule({"AntiCheatExpert Service.exe"}));
    REQUIRE(SafetyInspector::HasAntiCheatModule({"SGuard64.exe"}));
    REQUIRE(!SafetyInspector::HasAntiCheatModule({"ntdll.dll", "kernel32.dll", "d3d11.dll", "dwrite.dll"}));
    REQUIRE(!SafetyInspector::HasAntiCheatModule({}));
}

INF_TEST(policy_fails_closed_on_every_deny_signal) {
    ProcessInspectionContext clean;
    clean.executable_name = "game.exe";
    clean.is_explicitly_whitelisted = true;
    clean.loaded_modules = {"game.exe", "d3d11.dll"};
    REQUIRE(SafetyInspector::Evaluate(clean) == HookDecision::AllowWhitelisted);

    ProcessInspectionContext failed = clean;
    failed.inspection_failed = true;
    failed.inspection_error = "OpenProcess failed: win32=5";
    REQUIRE(SafetyInspector::Evaluate(failed) == HookDecision::DenyInspectionFailed);

    ProcessInspectionContext ppl = clean;
    ppl.is_protected_process_light = true;
    REQUIRE(SafetyInspector::Evaluate(ppl) == HookDecision::DenyProtectedProcessLight);

    ProcessInspectionContext pp = clean;
    pp.is_protected_process = true;
    REQUIRE(SafetyInspector::Evaluate(pp) == HookDecision::DenyProtectedProcess);
    // Full protection must not be downgraded to the light bucket.
    REQUIRE(HookDecisionName(SafetyInspector::Evaluate(pp)) != HookDecisionName(HookDecision::DenyProtectedProcessLight));

    ProcessInspectionContext anticheat = clean;
    anticheat.loaded_modules.push_back("EasyAntiCheat_EOS.dll");
    REQUIRE(SafetyInspector::Evaluate(anticheat) == HookDecision::DenyAntiCheatDetected);

    ProcessInspectionContext not_whitelisted = clean;
    not_whitelisted.is_explicitly_whitelisted = false;
    REQUIRE(SafetyInspector::Evaluate(not_whitelisted) == HookDecision::DenyNotExplicitlyWhitelisted);

    // System-critical processes are denied even when whitelisted and unprotected.
    ProcessInspectionContext critical = clean;
    critical.executable_name = "CSRSS.EXE";
    REQUIRE(SafetyInspector::Evaluate(critical) == HookDecision::DenySystemCriticalProcess);
    REQUIRE(SafetyInspector::IsSystemCriticalProcess("lsass.exe"));
    REQUIRE(SafetyInspector::IsSystemCriticalProcess("winlogon.exe"));
    REQUIRE(!SafetyInspector::IsSystemCriticalProcess("csrss.exe.evil"));
    REQUIRE(!SafetyInspector::IsSystemCriticalProcess("game.exe"));

    // Failure outranks a whitelist + anti-cheat mix (still a denial).
    ProcessInspectionContext mixed = anticheat;
    mixed.inspection_failed = true;
    REQUIRE(SafetyInspector::Evaluate(mixed) == HookDecision::DenyInspectionFailed);
}

INF_TEST(decision_names_are_stable) {
    REQUIRE(std::string(HookDecisionName(HookDecision::AllowWhitelisted)) == "AllowWhitelisted");
    REQUIRE(std::string(HookDecisionName(HookDecision::DenyAntiCheatDetected)) == "DenyAntiCheatDetected");
    REQUIRE(std::string(HookDecisionName(HookDecision::DenyProtectedProcessLight)) == "DenyProtectedProcessLight");
    REQUIRE(std::string(HookDecisionName(HookDecision::DenyNotExplicitlyWhitelisted)) == "DenyNotExplicitlyWhitelisted");
    REQUIRE(std::string(HookDecisionName(HookDecision::DenySystemCriticalProcess)) == "DenySystemCriticalProcess");
    REQUIRE(std::string(HookDecisionName(HookDecision::DenyInspectionFailed)) == "DenyInspectionFailed");
    REQUIRE(std::string(HookDecisionName(HookDecision::DenyProtectedProcess)) == "DenyProtectedProcess");
}

#if defined(_WIN32)
INF_TEST(win32_inspect_self_process_real_queries) {
    const DWORD self_pid = GetCurrentProcessId();
    const ProcessInspectionContext ctx = SafetyInspector::InspectProcess(self_pid, true);
    if (ctx.inspection_failed) {
        std::fprintf(stderr, "InspectProcess(self) failed: %s\n", ctx.inspection_error.c_str());
    }
    REQUIRE(!ctx.inspection_failed);
    REQUIRE(ctx.pid == self_pid);
    REQUIRE(!ctx.executable_name.empty());
    REQUIRE(ctx.protection_level == 0);
    REQUIRE(!ctx.is_protected_process);
    REQUIRE(!ctx.is_protected_process_light);
    REQUIRE(!ctx.loaded_modules.empty());
    REQUIRE(SafetyInspector::Evaluate(ctx) == HookDecision::AllowWhitelisted);
    REQUIRE(SafetyInspector::EvaluatePid(self_pid, true) == HookDecision::AllowWhitelisted);
    REQUIRE(SafetyInspector::EvaluatePid(self_pid, false) == HookDecision::DenyNotExplicitlyWhitelisted);
}

INF_TEST(win32_inspect_invalid_and_system_pids_fail_closed) {
    const ProcessInspectionContext zero = SafetyInspector::InspectProcess(0, true);
    REQUIRE(zero.inspection_failed);
    REQUIRE(!zero.inspection_error.empty());
    REQUIRE(SafetyInspector::Evaluate(zero) == HookDecision::DenyInspectionFailed);

    // PID 4 (System) must never be allowed, regardless of how it is reached
    // (access denied -> inspection failure, or protection/system-critical deny).
    const HookDecision system = SafetyInspector::EvaluatePid(4, true);
    REQUIRE(system != HookDecision::AllowWhitelisted);

    uint32_t level = 0;
    std::string error;
    REQUIRE(!SafetyInspector::QueryProtectionLevel(nullptr, &level, &error));
    REQUIRE(!error.empty());
    REQUIRE(!SafetyInspector::QueryProtectionLevel(INVALID_HANDLE_VALUE, &level, &error));
}
#endif
