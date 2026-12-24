#include "dwrite_hook.hpp"
#include "dxgi_present_hook.hpp"
#include "hook_watchdog.hpp"
#include "test_support.hpp"

#include <cstdint>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

using namespace inframe::hook;

namespace {

class FakeDetourBackend final : public IDetourBackend {
public:
    int install_calls = 0;
    size_t fail_install_at = 0;
    std::vector<void*> install_order;
    std::vector<void*> remove_order;
    std::unordered_map<void*, void*> installed;

    bool Install(void* target, void* detour, void** original_out, std::string* error) override {
        ++install_calls;
        if (fail_install_at != 0 && static_cast<size_t>(install_calls) == fail_install_at) {
            if (error != nullptr) *error = "injected install failure";
            return false;
        }
        if (installed.find(target) != installed.end()) {
            if (error != nullptr) *error = "already installed";
            return false;
        }
        installed[target] = detour;
        install_order.push_back(target);
        if (original_out != nullptr) {
            *original_out = reinterpret_cast<void*>(static_cast<uintptr_t>(0x1000) + static_cast<uintptr_t>(install_calls));
        }
        return true;
    }

    bool Remove(void* target, std::string* error) override {
        const auto it = installed.find(target);
        if (it == installed.end()) {
            if (error != nullptr) *error = "not installed";
            return false;
        }
        installed.erase(it);
        remove_order.push_back(target);
        return true;
    }

    bool IsInstalled(void* target) const override { return installed.find(target) != installed.end(); }
};

class RecordingSubsystem final : public IHookSubsystem {
public:
    RecordingSubsystem(std::string subsystem_name, std::vector<std::string>* trace)
        : name_(std::move(subsystem_name)), trace_(trace) {}

    const char* Name() const override { return name_.c_str(); }
    bool Attach(std::string*) override {
        attached_ = true;
        return true;
    }
    void RollbackAll() override {
        ++rollback_calls;
        if (trace_ != nullptr) trace_->push_back(name_ + ":rollback");
    }
    void DetachCleanly() override {
        ++detach_calls;
        attached_ = false;
        if (trace_ != nullptr) trace_->push_back(name_ + ":detach");
    }
    bool IsAttached() const override { return attached_; }

    int rollback_calls = 0;
    int detach_calls = 0;

private:
    std::string name_;
    std::vector<std::string>* trace_ = nullptr;
    bool attached_ = false;
};

void* fake_ptr(uintptr_t value) { return reinterpret_cast<void*>(value); }

} // namespace

INF_TEST(heartbeat_watchdog_default_one_second_boundary) {
    HeartbeatWatchdog watchdog;
    REQUIRE(watchdog.TimeoutMs() == 1000);
    REQUIRE(!watchdog.IsArmed());
    REQUIRE(!watchdog.IsExpired(10'000));

    watchdog.Arm(1'000);
    REQUIRE(watchdog.IsArmed());
    REQUIRE(!watchdog.IsExpired(1'999));
    REQUIRE(watchdog.IsExpired(2'000));
    REQUIRE(watchdog.IsExpired(5'000));

    // Heartbeat refreshes the deadline.
    watchdog.Heartbeat(1'500);
    REQUIRE(!watchdog.IsExpired(2'499));
    REQUIRE(watchdog.IsExpired(2'500));

    // A stale/backwards timestamp never expires early.
    watchdog.Heartbeat(1'400);
    REQUIRE(watchdog.LastHeartbeatMs() == 1'500);
    REQUIRE(!watchdog.IsExpired(1'600));

    watchdog.Disarm();
    REQUIRE(!watchdog.IsExpired(1'000'000));

    // Heartbeat re-arms a disarmed watchdog.
    watchdog.Heartbeat(10);
    REQUIRE(watchdog.IsArmed());
    REQUIRE(!watchdog.IsExpired(1'009));
    REQUIRE(watchdog.IsExpired(1'010));

    // Zero timeout falls back to the 1s default.
    HeartbeatWatchdog zero(0);
    REQUIRE(zero.TimeoutMs() == 1000);
    HeartbeatWatchdog custom(250);
    custom.Arm(0);
    REQUIRE(!custom.IsExpired(249));
    REQUIRE(custom.IsExpired(250));
}

INF_TEST(coordinator_runs_rollback_then_detach_on_stale_heartbeat) {
    std::vector<std::string> trace;
    RecordingSubsystem first("dwrite", &trace);
    RecordingSubsystem second("dxgi", &trace);
    HookWatchdogCoordinator coordinator;
    REQUIRE(coordinator.TimeoutMs() == 1000);
    coordinator.Register(&first);
    coordinator.Register(&second);
    coordinator.Register(nullptr);
    REQUIRE(coordinator.RegisteredCount() == 2);

    // Not armed: Tick never tears down.
    REQUIRE(!coordinator.Tick(5'000));
    REQUIRE(trace.empty());

    coordinator.Arm(0);
    coordinator.OnHeartbeat(400);
    REQUIRE(!coordinator.Tick(1'399));
    REQUIRE(trace.empty());
    REQUIRE(!coordinator.Triggered());

    REQUIRE(coordinator.Tick(1'400));
    REQUIRE(coordinator.Triggered());
    REQUIRE(trace.size() == 4);
    // ALL rollbacks run before ANY detach.
    REQUIRE(trace[0] == "dwrite:rollback");
    REQUIRE(trace[1] == "dxgi:rollback");
    REQUIRE(trace[2] == "dwrite:detach");
    REQUIRE(trace[3] == "dxgi:detach");
    REQUIRE(first.rollback_calls == 1);
    REQUIRE(first.detach_calls == 1);
    REQUIRE(second.rollback_calls == 1);
    REQUIRE(second.detach_calls == 1);

    // Idempotent: a second expired tick must not run teardown again.
    REQUIRE(!coordinator.Tick(5'000));
    REQUIRE(trace.size() == 4);
    REQUIRE(first.rollback_calls == 1);
    REQUIRE(second.detach_calls == 1);
}

INF_TEST(coordinator_heartbeat_keeps_hooks_alive) {
    std::vector<std::string> trace;
    RecordingSubsystem subsystem("dwrite", &trace);
    HookWatchdogCoordinator coordinator;
    coordinator.Register(&subsystem);

    REQUIRE(coordinator.OnHeartbeat(0));
    REQUIRE(!coordinator.Tick(999));
    REQUIRE(coordinator.OnHeartbeat(900));
    REQUIRE(!coordinator.Tick(1'899));
    REQUIRE(coordinator.Tick(1'900));
    REQUIRE(subsystem.rollback_calls == 1);
    REQUIRE(subsystem.detach_calls == 1);

    // After teardown, heartbeats do not resurrect the watchdog.
    coordinator.OnHeartbeat(2'000);
    REQUIRE(!coordinator.Tick(10'000));
}

INF_TEST(coordinator_explicit_teardown_runs_once_and_disarms) {
    std::vector<std::string> trace;
    RecordingSubsystem subsystem("dwrite", &trace);
    HookWatchdogCoordinator coordinator(500);
    coordinator.Register(&subsystem);
    coordinator.Arm(0);
    REQUIRE(coordinator.Teardown());
    REQUIRE(trace.size() == 2);
    REQUIRE(trace[0] == "dwrite:rollback");
    REQUIRE(trace[1] == "dwrite:detach");
    REQUIRE(!coordinator.Teardown());
    REQUIRE(!coordinator.Tick(10'000));
    REQUIRE(subsystem.rollback_calls == 1);
}

INF_TEST(dwrite_hook_attaches_redirects_rolls_back_and_detaches) {
    FakeDetourBackend backend;
    DWriteHook hook(&backend);
    void* create_target = fake_ptr(0x200);
    void* create_detour = fake_ptr(0x201);
    void* draw_target = fake_ptr(0x300);
    void* draw_detour = fake_ptr(0x301);
    hook.AddTarget("CreateTextLayout", create_target, create_detour);
    hook.AddTarget("DrawTextLayout", draw_target, draw_detour);

    std::string error;
    REQUIRE(hook.Attach(&error));
    REQUIRE(error.empty());
    REQUIRE(hook.IsAttached());
    REQUIRE(hook.Metrics().attached);
    REQUIRE(backend.install_order.size() == 2);
    REQUIRE(backend.IsInstalled(create_target));
    REQUIRE(backend.IsInstalled(draw_target));
    REQUIRE(backend.install_order[0] == create_target);

    // Re-attaching is idempotent (no extra installs).
    REQUIRE(hook.Attach(&error));
    REQUIRE(backend.install_order.size() == 2);

    ShadowLayoutEntry entry;
    entry.original_layout_ptr = 0x55;
    entry.shadow_layout_ptr = 0x77;
    entry.original_text = u"original";
    entry.replaced_text = u"translated";
    hook.RegisterReplacement(entry);
    REQUIRE(hook.Cache().Size() == 1);

    // Inactive policy returns the original layout.
    REQUIRE(hook.ResolveDrawLayout(0x55) == 0x55);
    REQUIRE(hook.Metrics().draws_redirected == 0);

    hook.SetPolicyActive(true);
    REQUIRE(hook.IsPolicyActive());
    REQUIRE(hook.ResolveDrawLayout(0x55) == 0x77);
    REQUIRE(hook.Metrics().draws_redirected == 1);
    REQUIRE(hook.ResolveDrawLayout(0x56) == 0x56);
    REQUIRE(hook.Metrics().draws_redirected == 1);

    hook.SetPolicyActive(false);
    REQUIRE(hook.ResolveDrawLayout(0x55) == 0x55);

    // RollbackAll drops the shadow layouts but keeps detours installed.
    hook.SetPolicyActive(true);
    hook.RollbackAll();
    REQUIRE(hook.Cache().Size() == 0);
    REQUIRE(hook.ResolveDrawLayout(0x55) == 0x55);
    REQUIRE(!hook.IsPolicyActive());
    REQUIRE(hook.Metrics().rollbacks == 1);
    REQUIRE(hook.IsAttached());
    REQUIRE(backend.IsInstalled(create_target));

    // DetachCleanly removes detours in reverse order and is idempotent.
    hook.DetachCleanly();
    REQUIRE(!hook.IsAttached());
    REQUIRE(!hook.Metrics().attached);
    REQUIRE(backend.installed.empty());
    REQUIRE(backend.remove_order.size() == 2);
    REQUIRE(backend.remove_order[0] == draw_target);
    REQUIRE(backend.remove_order[1] == create_target);
    REQUIRE(hook.Metrics().detach_count == 1);

    hook.DetachCleanly();
    REQUIRE(backend.remove_order.size() == 2);
    REQUIRE(hook.Metrics().detach_count == 2);
}

INF_TEST(dwrite_hook_partial_attach_failure_cleans_up) {
    FakeDetourBackend backend;
    backend.fail_install_at = 2;
    DWriteHook hook(&backend);
    hook.AddTarget("CreateTextLayout", fake_ptr(0x200), fake_ptr(0x201));
    hook.AddTarget("DrawTextLayout", fake_ptr(0x300), fake_ptr(0x301));

    std::string error;
    REQUIRE(!hook.Attach(&error));
    REQUIRE(error.find("DrawTextLayout") != std::string::npos);
    REQUIRE(!hook.IsAttached());
    REQUIRE(!hook.Metrics().attached);
    REQUIRE(backend.installed.empty());
    REQUIRE(backend.remove_order.size() == 1);
    REQUIRE(backend.remove_order[0] == fake_ptr(0x200));

    // A later attach can still succeed once the backend recovers.
    backend.fail_install_at = 0;
    error.clear();
    REQUIRE(hook.Attach(&error));
    REQUIRE(backend.installed.size() == 2);

    DWriteHook no_backend(nullptr);
    no_backend.AddTarget("CreateTextLayout", fake_ptr(0x200), fake_ptr(0x201));
    error.clear();
    REQUIRE(!no_backend.Attach(&error));
    REQUIRE(error.find("backend") != std::string::npos);

    DWriteHook no_targets(&backend);
    error.clear();
    REQUIRE(!no_targets.Attach(&error));
    REQUIRE(error.find("no hook targets") != std::string::npos);
}

INF_TEST(dxgi_present_hook_metrics_enable_rollback_and_detach) {
    FakeDetourBackend backend;
    DxgiPresentHook hook(&backend, fake_ptr(0x400), fake_ptr(0x401));

    std::string error;
    REQUIRE(!hook.AttachWithApi(SwapChainApi::Unknown, &error));
    REQUIRE(error.find("unsupported") != std::string::npos);
    REQUIRE(!hook.IsAttached());

    REQUIRE(hook.Attach(SwapChainApi::D3D11));
    REQUIRE(hook.IsAttached());
    REQUIRE(hook.IsEnabled());
    REQUIRE(backend.IsInstalled(fake_ptr(0x400)));
    PresentHookMetrics metrics = hook.GetMetrics();
    REQUIRE(metrics.active);
    REQUIRE(metrics.enabled);
    REQUIRE(metrics.api == SwapChainApi::D3D11);

    hook.RecordPresent(false);
    hook.RecordPresent(true);
    metrics = hook.GetMetrics();
    REQUIRE(metrics.frames_intercepted == 2);
    REQUIRE(metrics.overlay_draws == 1);

    hook.SetEnabled(false);
    hook.RecordPresent(true);
    metrics = hook.GetMetrics();
    REQUIRE(metrics.frames_intercepted == 3);
    REQUIRE(metrics.overlay_draws == 1);
    REQUIRE(!hook.IsEnabled());

    hook.SetEnabled(true);
    hook.RollbackAll();
    REQUIRE(!hook.IsEnabled());
    REQUIRE(hook.GetMetrics().rollback_count == 1);
    REQUIRE(hook.IsAttached());
    REQUIRE(backend.IsInstalled(fake_ptr(0x400)));

    hook.DetachCleanly();
    REQUIRE(!hook.IsAttached());
    REQUIRE(!hook.GetMetrics().active);
    REQUIRE(hook.GetMetrics().api == SwapChainApi::Unknown);
    REQUIRE(hook.GetMetrics().detach_count == 1);
    REQUIRE(backend.installed.empty());

    // Idempotent detach.
    hook.DetachCleanly();
    REQUIRE(backend.remove_order.size() == 1);

    // RecordPresent after detach is ignored.
    const uint64_t frames_before = hook.GetMetrics().frames_intercepted;
    hook.RecordPresent(true);
    REQUIRE(hook.GetMetrics().frames_intercepted == frames_before);

    // D3D12 explicit attach works.
    DxgiPresentHook d3d12(&backend, fake_ptr(0x500), fake_ptr(0x501));
    REQUIRE(d3d12.AttachWithApi(SwapChainApi::D3D12, &error));
    REQUIRE(d3d12.GetMetrics().api == SwapChainApi::D3D12);

    DxgiPresentHook null_target(&backend, nullptr, fake_ptr(0x601));
    REQUIRE(!null_target.Attach(SwapChainApi::D3D11));
}

INF_TEST(watchdog_coordinator_tears_down_real_hook_subsystems) {
    FakeDetourBackend backend;

    DWriteHook dwrite(&backend);
    dwrite.AddTarget("CreateTextLayout", fake_ptr(0x700), fake_ptr(0x701));
    dwrite.AddTarget("DrawTextLayout", fake_ptr(0x710), fake_ptr(0x711));
    REQUIRE(dwrite.Attach(nullptr));
    dwrite.SetPolicyActive(true);
    ShadowLayoutEntry entry;
    entry.original_layout_ptr = 0x900;
    entry.shadow_layout_ptr = 0x910;
    dwrite.RegisterReplacement(entry);

    DxgiPresentHook dxgi(&backend, fake_ptr(0x800), fake_ptr(0x801));
    REQUIRE(dxgi.Attach(SwapChainApi::D3D11));

    HookWatchdogCoordinator coordinator(1000);
    coordinator.Register(&dwrite);
    coordinator.Register(&dxgi);

    coordinator.OnHeartbeat(1'000);
    REQUIRE(!coordinator.Tick(1'999));
    REQUIRE(backend.installed.size() == 3);
    REQUIRE(dwrite.Cache().Size() == 1);

    REQUIRE(coordinator.Tick(2'000));
    REQUIRE(backend.installed.empty());
    REQUIRE(backend.remove_order.size() == 3);
    REQUIRE(dwrite.Cache().Size() == 0);
    REQUIRE(!dwrite.IsAttached());
    REQUIRE(!dxgi.IsAttached());
    REQUIRE(dwrite.Metrics().rollbacks == 1);
    REQUIRE(dxgi.GetMetrics().rollback_count == 1);
    REQUIRE(!coordinator.Tick(3'000));
    REQUIRE(backend.remove_order.size() == 3);
}
