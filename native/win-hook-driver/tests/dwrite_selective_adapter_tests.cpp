#include "dwrite_selective_adapter.hpp"
#include "test_support.hpp"

#include <cmath>
#include <cstdint>
#include <limits>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

using namespace newtype::hook;

namespace {

bool Near(float a, float b) { return std::fabs(a - b) < 1e-5f; }
void* Ptr(std::uintptr_t value) { return reinterpret_cast<void*>(value); }

class FakeDetourBackend final : public IDetourBackend {
public:
    int install_calls = 0;
    int fail_install_at = 0;
    int remove_calls = 0;
    int fail_remove_at = 0;
    std::vector<void*> install_order;
    std::vector<void*> remove_order;
    std::unordered_map<void*, void*> installed;

    bool Install(void* target, void* detour, void** original_out, std::string* error) override {
        ++install_calls;
        if (fail_install_at != 0 && install_calls == fail_install_at) {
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
            *original_out = Ptr(0x1000u + static_cast<std::uintptr_t>(install_calls) * 0x10u);
        }
        return true;
    }

    bool Remove(void* target, std::string* error) override {
        ++remove_calls;
        if (fail_remove_at != 0 && remove_calls == fail_remove_at) {
            if (error != nullptr) *error = "injected remove failure";
            return false;
        }
        const auto found = installed.find(target);
        if (found == installed.end()) {
            if (error != nullptr) *error = "not installed";
            return false;
        }
        installed.erase(found);
        remove_order.push_back(target);
        return true;
    }

    bool IsInstalled(void* target) const override { return installed.find(target) != installed.end(); }
};

class RecordingSink final : public IPreRasterTextSink {
public:
    std::vector<PreRasterTextObservation> observations;
    bool throw_on_next = false;
    void OnPreRasterText(const PreRasterTextObservation& observation) override {
        if (throw_on_next) {
            throw_on_next = false;
            throw std::runtime_error("injected sink failure");
        }
        observations.push_back(observation);
    }
};

class ReentrantSink final : public IPreRasterTextSink {
public:
    DWriteSelectiveAdapter* adapter = nullptr;
    DWriteDrawEvent nested;
    DWriteObserveOutcome nested_outcome = DWriteObserveOutcome::CallbackFailed;
    int calls = 0;
    void OnPreRasterText(const PreRasterTextObservation&) override {
        ++calls;
        if (adapter != nullptr) nested_outcome = adapter->OnDrawTextLayout(nested);
    }
};

ProcessInspectionContext AllowedContext() {
    ProcessInspectionContext context;
    context.pid = 4242;
    context.executable_name = "notes.exe";
    context.is_explicitly_whitelisted = true;
    return context;
}

DWriteSelectiveConfig EnabledConfig() {
    DWriteSelectiveConfig config;
    config.enabled = true;
    return config;
}

DWriteLayoutRecord SampleRecord(std::uintptr_t handle = 0x900) {
    DWriteLayoutRecord record;
    record.layout_handle = handle;
    record.text = u"\u65E5\u672C\u8A9E\u30C6\u30B9\u30C8";
    record.locale = "ja-JP";
    record.metrics.left = 10.0f;
    record.metrics.top = 20.0f;
    record.metrics.width = 100.0f;
    record.metrics.height = 40.0f;
    record.metrics.baseline = 32.0f;
    record.metrics.font_size = 20.0f;
    return record;
}

DWriteDrawEvent SampleDraw(std::uintptr_t handle = 0x900) {
    DWriteDrawEvent event;
    event.layout_handle = handle;
    event.frame_index = 42;
    event.placement.origin_x = 5.0f;
    event.placement.origin_y = 10.0f;
    event.placement.client_width = 400.0f;
    event.placement.client_height = 200.0f;
    event.placement.dpi_scale = 1.25f;
    return event;
}

}  // namespace

INF_TEST(dwrite_selective_default_is_disabled_and_installs_nothing) {
    FakeDetourBackend backend;
    RecordingSink sink;
    DWriteSelectiveAdapter adapter(&backend, &sink);
    REQUIRE(adapter.State() == DWriteSelectiveState::Disabled);
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteCreateTextLayout, Ptr(0x100), Ptr(0x101)));
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x200), Ptr(0x201)));

    std::string error;
    REQUIRE(!adapter.AttachForProcess(AllowedContext(), &error));
    REQUIRE(error.find("disabled") != std::string::npos);
    REQUIRE(adapter.State() == DWriteSelectiveState::Disabled);
    REQUIRE(!adapter.IsAttached());
    REQUIRE(!adapter.IsObserving());
    REQUIRE(backend.install_calls == 0);
    REQUIRE(adapter.Metrics().policy_evaluations == 1);
    REQUIRE(adapter.Metrics().attach_attempts == 1);
    REQUIRE(adapter.Metrics().attach_failures == 1);
}

INF_TEST(dwrite_selective_requires_allowlisted_safety_gate_before_attach) {
    FakeDetourBackend backend;
    RecordingSink sink;
    DWriteSelectiveAdapter adapter(&backend, &sink, EnabledConfig());
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x200), Ptr(0x201)));

    std::string error;
    REQUIRE(!adapter.Attach(&error));
    REQUIRE(error.find("safety gate") != std::string::npos);
    REQUIRE(adapter.State() == DWriteSelectiveState::Denied);
    REQUIRE(backend.install_calls == 0);

    ProcessInspectionContext not_whitelisted = AllowedContext();
    not_whitelisted.is_explicitly_whitelisted = false;
    REQUIRE(!adapter.AttachForProcess(not_whitelisted, &error));
    REQUIRE(adapter.LastDecision() == HookDecision::DenyNotExplicitlyWhitelisted);
    REQUIRE(error.find("safety gate denied") != std::string::npos);
    REQUIRE(backend.install_calls == 0);

    ProcessInspectionContext failed_inspection = AllowedContext();
    failed_inspection.inspection_failed = true;
    failed_inspection.inspection_error = "query failed";
    REQUIRE(!adapter.AttachForProcess(failed_inspection, &error));
    REQUIRE(adapter.LastDecision() == HookDecision::DenyInspectionFailed);
    REQUIRE(backend.install_calls == 0);

    ProcessInspectionContext anti_cheat = AllowedContext();
    anti_cheat.loaded_modules.push_back("EasyAntiCheat_EOS.dll");
    REQUIRE(!adapter.AttachForProcess(anti_cheat, &error));
    REQUIRE(adapter.LastDecision() == HookDecision::DenyAntiCheatDetected);
    REQUIRE(backend.install_calls == 0);

    error.clear();
    REQUIRE(adapter.AttachForProcess(AllowedContext(), &error));
    REQUIRE(error.empty());
    REQUIRE(adapter.LastDecision() == HookDecision::AllowWhitelisted);
    REQUIRE(adapter.State() == DWriteSelectiveState::Attached);
    REQUIRE(adapter.IsAttached());
    REQUIRE(adapter.IsObserving());
    REQUIRE(backend.install_calls == 1);
    const auto& metrics = adapter.Metrics();
    REQUIRE(metrics.attach_attempts == metrics.attach_successes + metrics.attach_failures);
}

INF_TEST(dwrite_selective_attach_is_selective_and_detach_rearms_the_gate) {
    FakeDetourBackend backend;
    RecordingSink sink;
    DWriteSelectiveAdapter adapter(&backend, &sink, EnabledConfig());
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteCreateTextLayout, Ptr(0x100), Ptr(0x101)));
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x200), Ptr(0x201)));
    REQUIRE(!adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x300), Ptr(0x301)));
    REQUIRE(!adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, nullptr, Ptr(0x301)));
    REQUIRE(!adapter.AddTarget(static_cast<PreRasterTextBoundary>(99), Ptr(0x400), Ptr(0x401)));
    REQUIRE(adapter.TargetCount() == 2);

    std::string error;
    REQUIRE(adapter.AttachForProcess(AllowedContext(), &error));
    REQUIRE(backend.install_order.size() == 2);
    REQUIRE(backend.install_order[0] == Ptr(0x100));
    REQUIRE(backend.install_order[1] == Ptr(0x200));
    REQUIRE(adapter.OriginalFor(PreRasterTextBoundary::DirectWriteCreateTextLayout) != nullptr);
    REQUIRE(adapter.OriginalFor(PreRasterTextBoundary::DirectWriteDrawTextLayout) != nullptr);

    // Re-attach is idempotent; it only re-arms observation state.
    REQUIRE(adapter.Attach(&error));
    REQUIRE(backend.install_calls == 2);

    REQUIRE(adapter.OnLayoutCreated(SampleRecord()));
    REQUIRE(adapter.LayoutRecordCount() == 1);
    adapter.RollbackAll();
    REQUIRE(adapter.State() == DWriteSelectiveState::RolledBack);
    REQUIRE(adapter.IsAttached());
    REQUIRE(!adapter.IsObserving());
    REQUIRE(adapter.LayoutRecordCount() == 0);
    REQUIRE(backend.installed.size() == 2);
    adapter.RollbackAll();
    REQUIRE(adapter.Metrics().rollbacks == 1);

    REQUIRE(adapter.Attach(&error));
    REQUIRE(adapter.IsObserving());
    REQUIRE(backend.install_calls == 2);

    adapter.DetachCleanly();
    REQUIRE(adapter.State() == DWriteSelectiveState::Detached);
    REQUIRE(!adapter.IsAttached());
    REQUIRE(backend.installed.empty());
    REQUIRE(backend.remove_order.size() == 2);
    REQUIRE(backend.remove_order[0] == Ptr(0x200));
    REQUIRE(backend.remove_order[1] == Ptr(0x100));
    REQUIRE(!adapter.PolicyEvaluated());

    adapter.DetachCleanly();
    REQUIRE(backend.remove_order.size() == 2);
    REQUIRE(adapter.Metrics().detaches == 1);
    error.clear();
    REQUIRE(!adapter.Attach(&error));
    REQUIRE(error.find("safety gate") != std::string::npos);
    REQUIRE(backend.install_calls == 2);
    REQUIRE(adapter.AttachForProcess(AllowedContext(), &error));
    REQUIRE(adapter.IsAttached());
    REQUIRE(backend.installed.size() == 2);
}

INF_TEST(dwrite_selective_partial_attach_failure_rolls_back_cleanly) {
    FakeDetourBackend backend;
    backend.fail_install_at = 2;
    RecordingSink sink;
    DWriteSelectiveAdapter adapter(&backend, &sink, EnabledConfig());
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteCreateTextLayout, Ptr(0x100), Ptr(0x101)));
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x200), Ptr(0x201)));

    std::string error;
    REQUIRE(!adapter.AttachForProcess(AllowedContext(), &error));
    REQUIRE(error.find("DrawTextLayout") != std::string::npos);
    REQUIRE(adapter.State() == DWriteSelectiveState::Unavailable);
    REQUIRE(!adapter.IsAttached());
    REQUIRE(backend.installed.empty());
    REQUIRE(backend.remove_order.size() == 1);
    REQUIRE(backend.remove_order[0] == Ptr(0x100));
    REQUIRE(adapter.OriginalFor(PreRasterTextBoundary::DirectWriteCreateTextLayout) == nullptr);
    REQUIRE(adapter.Metrics().attach_failures == 1);

    backend.fail_install_at = 0;
    error.clear();
    REQUIRE(adapter.Attach(&error));
    REQUIRE(backend.installed.size() == 2);
}

INF_TEST(dwrite_selective_normalizes_and_clips_client_geometry) {
    DWriteTextMetrics metrics;
    metrics.left = 10.0f;
    metrics.top = 20.0f;
    metrics.width = 100.0f;
    metrics.height = 40.0f;
    metrics.baseline = 32.0f;
    metrics.font_size = 20.0f;

    DWriteClientPlacement placement;
    placement.origin_x = 5.0f;
    placement.origin_y = 10.0f;
    placement.client_width = 400.0f;
    placement.client_height = 200.0f;
    placement.dpi_scale = 1.25f;

    const DWriteGeometryConversion normalized = NormalizeDWriteTextGeometry(metrics, placement);
    REQUIRE(normalized.status == DWriteGeometryStatus::Normalized);
    REQUIRE(!normalized.geometry.clipped);
    REQUIRE(Near(normalized.geometry.x, 15.0f / 400.0f));
    REQUIRE(Near(normalized.geometry.y, 30.0f / 200.0f));
    REQUIRE(Near(normalized.geometry.w, 100.0f / 400.0f));
    REQUIRE(Near(normalized.geometry.h, 40.0f / 200.0f));
    REQUIRE(normalized.geometry.baseline.has_value());
    REQUIRE(Near(*normalized.geometry.baseline, (10.0f + 20.0f + 32.0f) / 200.0f));
    REQUIRE(normalized.geometry.font_px.has_value());
    REQUIRE(Near(*normalized.geometry.font_px, 25.0f));

    DWriteTextMetrics clipped_metrics;
    clipped_metrics.left = 10.0f;
    clipped_metrics.top = 15.0f;
    clipped_metrics.width = 50.0f;
    clipped_metrics.height = 40.0f;
    clipped_metrics.baseline = 8.0f;
    DWriteClientPlacement clipped_placement;
    clipped_placement.origin_x = -20.0f;
    clipped_placement.origin_y = 5.0f;
    clipped_placement.client_width = 100.0f;
    clipped_placement.client_height = 100.0f;
    const DWriteGeometryConversion clipped = NormalizeDWriteTextGeometry(clipped_metrics, clipped_placement);
    REQUIRE(clipped.status == DWriteGeometryStatus::Clipped);
    REQUIRE(clipped.geometry.clipped);
    REQUIRE(Near(clipped.geometry.x, 0.0f));
    REQUIRE(Near(clipped.geometry.y, 0.20f));
    REQUIRE(Near(clipped.geometry.w, 0.40f));
    REQUIRE(Near(clipped.geometry.h, 0.40f));
    REQUIRE(clipped.geometry.baseline.has_value());
    REQUIRE(Near(*clipped.geometry.baseline, (5.0f + 15.0f + 8.0f) / 100.0f));
    REQUIRE(clipped.geometry.font_px.has_value() == false);

    DWriteClientPlacement outside = clipped_placement;
    outside.origin_x = 200.0f;
    REQUIRE(NormalizeDWriteTextGeometry(clipped_metrics, outside).status == DWriteGeometryStatus::Unavailable);

    DWriteClientPlacement invalid_client = placement;
    invalid_client.client_width = 0.0f;
    REQUIRE(NormalizeDWriteTextGeometry(metrics, invalid_client).status == DWriteGeometryStatus::Unavailable);

    DWriteTextMetrics non_finite = metrics;
    non_finite.width = std::numeric_limits<float>::quiet_NaN();
    REQUIRE(NormalizeDWriteTextGeometry(non_finite, placement).status == DWriteGeometryStatus::Unavailable);

    DWriteTextMetrics zero_width = metrics;
    zero_width.width = 0.0f;
    REQUIRE(NormalizeDWriteTextGeometry(zero_width, placement).status == DWriteGeometryStatus::Unavailable);
}

INF_TEST(dwrite_selective_records_layout_and_emits_text_plus_geometry_at_draw) {
    FakeDetourBackend backend;
    RecordingSink sink;
    DWriteSelectiveAdapter adapter(&backend, &sink, EnabledConfig());
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteCreateTextLayout, Ptr(0x100), Ptr(0x101)));
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x200), Ptr(0x201)));
    std::string error;
    REQUIRE(adapter.AttachForProcess(AllowedContext(), &error));

    REQUIRE(adapter.OnLayoutCreated(SampleRecord()));
    REQUIRE(adapter.LayoutRecordCount() == 1);
    const DWriteObserveOutcome outcome = adapter.OnDrawTextLayout(SampleDraw());
    REQUIRE(outcome == DWriteObserveOutcome::EmittedWithGeometry);
    REQUIRE(sink.observations.size() == 1);
    const PreRasterTextObservation& observation = sink.observations[0];
    REQUIRE(observation.frame_index == 42);
    REQUIRE(observation.capture_sequence == 1);
    REQUIRE(observation.boundary == PreRasterTextBoundary::DirectWriteDrawTextLayout);
    REQUIRE(observation.layout_handle == 0x900);
    REQUIRE(observation.text == SampleRecord().text);
    REQUIRE(observation.locale == "ja-JP");
    REQUIRE(!observation.shadow);
    REQUIRE(observation.geometry.has_value());
    REQUIRE(Near(observation.geometry->x, 15.0f / 400.0f));
    REQUIRE(Near(observation.geometry->y, 30.0f / 200.0f));
    REQUIRE(Near(observation.geometry->font_px.value_or(0.0f), 25.0f));
    REQUIRE(adapter.Metrics().layouts_recorded == 1);
    REQUIRE(adapter.Metrics().observations_emitted == 1);
    REQUIRE(adapter.Metrics().geometry_emitted == 1);

    DWriteDrawEvent second = SampleDraw();
    second.frame_index = 43;
    second.placement.origin_x = 55.0f;
    REQUIRE(adapter.OnDrawTextLayout(second) == DWriteObserveOutcome::EmittedWithGeometry);
    REQUIRE(sink.observations.size() == 2);
    REQUIRE(sink.observations[1].frame_index == 43);
    REQUIRE(sink.observations[1].capture_sequence == 2);
    REQUIRE(sink.observations[1].geometry.has_value());
    REQUIRE(Near(sink.observations[1].geometry->x, 65.0f / 400.0f));
    REQUIRE(adapter.CaptureSequence() == 2);
}

INF_TEST(dwrite_selective_uses_text_only_degradation_instead_of_fake_geometry) {
    FakeDetourBackend backend;
    RecordingSink sink;
    DWriteSelectiveAdapter adapter(&backend, &sink, EnabledConfig());
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x200), Ptr(0x201)));
    std::string error;
    REQUIRE(adapter.AttachForProcess(AllowedContext(), &error));

    DWriteLayoutRecord no_metrics = SampleRecord(0x901);
    no_metrics.metrics_available = false;
    REQUIRE(adapter.OnLayoutCreated(no_metrics));
    REQUIRE(adapter.OnDrawTextLayout(SampleDraw(0x901)) == DWriteObserveOutcome::EmittedTextOnly);
    REQUIRE(sink.observations.size() == 1);
    REQUIRE(!sink.observations[0].geometry.has_value());

    REQUIRE(adapter.OnLayoutCreated(SampleRecord(0x902)));
    DWriteDrawEvent host_cannot_measure = SampleDraw(0x902);
    host_cannot_measure.geometry_available = false;
    REQUIRE(adapter.OnDrawTextLayout(host_cannot_measure) == DWriteObserveOutcome::EmittedTextOnly);
    REQUIRE(sink.observations.size() == 2);
    REQUIRE(!sink.observations[1].geometry.has_value());

    DWriteLayoutRecord invalid_metrics = SampleRecord(0x903);
    invalid_metrics.metrics.width = 0.0f;
    REQUIRE(adapter.OnLayoutCreated(invalid_metrics));
    REQUIRE(adapter.OnDrawTextLayout(SampleDraw(0x903)) == DWriteObserveOutcome::EmittedTextOnly);
    REQUIRE(sink.observations.size() == 3);
    REQUIRE(!sink.observations[2].geometry.has_value());

    REQUIRE(adapter.Metrics().geometry_emitted == 0);
    REQUIRE(adapter.Metrics().geometry_degraded == 3);
    REQUIRE(adapter.Metrics().text_only_emitted == 3);
}

INF_TEST(dwrite_selective_skips_shadow_and_missing_layout_records) {
    FakeDetourBackend backend;
    RecordingSink sink;
    DWriteSelectiveAdapter adapter(&backend, &sink, EnabledConfig());
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x200), Ptr(0x201)));

    REQUIRE(adapter.OnLayoutCreated(SampleRecord()) == false);
    REQUIRE(adapter.Metrics().unattached_skipped == 1);
    REQUIRE(adapter.OnDrawTextLayout(SampleDraw()) == DWriteObserveOutcome::SkippedNotAttached);

    std::string error;
    REQUIRE(adapter.AttachForProcess(AllowedContext(), &error));
    REQUIRE(adapter.OnDrawTextLayout(SampleDraw()) == DWriteObserveOutcome::DroppedMissingLayoutRecord);

    REQUIRE(adapter.OnLayoutCreated(SampleRecord()));
    DWriteDrawEvent shadow_draw = SampleDraw();
    shadow_draw.shadow = true;
    REQUIRE(adapter.OnDrawTextLayout(shadow_draw) == DWriteObserveOutcome::SkippedShadow);

    DWriteLayoutRecord shadow_record = SampleRecord(0x910);
    shadow_record.shadow = true;
    REQUIRE(!adapter.OnLayoutCreated(shadow_record));
    REQUIRE(adapter.LayoutRecordCount() == 1);
    REQUIRE(adapter.OnDrawTextLayout(SampleDraw(0x910)) == DWriteObserveOutcome::DroppedMissingLayoutRecord);

    REQUIRE(sink.observations.empty());
    REQUIRE(adapter.Metrics().shadow_skipped == 2);
    REQUIRE(adapter.Metrics().missing_layout_records == 2);
    REQUIRE(adapter.Metrics().observations_emitted == 0);

    adapter.DetachCleanly();
    REQUIRE(adapter.OnDrawTextLayout(SampleDraw()) == DWriteObserveOutcome::SkippedNotAttached);
}

INF_TEST(dwrite_selective_bounds_layout_records_and_text_size) {
    DWriteSelectiveConfig config = EnabledConfig();
    config.max_layout_records = 2;
    config.max_text_utf16_units = 16;
    FakeDetourBackend backend;
    RecordingSink sink;
    DWriteSelectiveAdapter adapter(&backend, &sink, config);
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x200), Ptr(0x201)));
    std::string error;
    REQUIRE(adapter.AttachForProcess(AllowedContext(), &error));

    DWriteLayoutRecord first = SampleRecord(0x1);
    first.text = u"one";
    DWriteLayoutRecord second = SampleRecord(0x2);
    second.text = u"two";
    DWriteLayoutRecord third = SampleRecord(0x3);
    third.text = u"three";
    REQUIRE(adapter.OnLayoutCreated(first));
    REQUIRE(adapter.OnLayoutCreated(second));
    REQUIRE(adapter.OnLayoutCreated(third));
    REQUIRE(adapter.LayoutRecordCount() == 2);
    REQUIRE(adapter.Metrics().layout_records_evicted == 1);
    REQUIRE(adapter.OnDrawTextLayout(SampleDraw(0x1)) == DWriteObserveOutcome::DroppedMissingLayoutRecord);

    second.text = u"replaced";
    REQUIRE(adapter.OnLayoutCreated(second));
    REQUIRE(adapter.LayoutRecordCount() == 2);
    REQUIRE(adapter.Metrics().layout_records_replaced == 1);

    DWriteLayoutRecord too_large = SampleRecord(0x4);
    too_large.text = u"this text is longer than sixteen units";
    REQUIRE(!adapter.OnLayoutCreated(too_large));
    DWriteLayoutRecord empty = SampleRecord(0x5);
    empty.text.clear();
    REQUIRE(!adapter.OnLayoutCreated(empty));
    DWriteLayoutRecord zero_handle = SampleRecord(0);
    REQUIRE(!adapter.OnLayoutCreated(zero_handle));
    REQUIRE(adapter.Metrics().layout_records_rejected == 3);
    REQUIRE(adapter.LayoutRecordCount() == 2);

    DWriteSelectiveConfig zero = EnabledConfig();
    zero.max_layout_records = 0;
    FakeDetourBackend zero_backend;
    DWriteSelectiveAdapter no_records(&zero_backend, &sink, zero);
    REQUIRE(no_records.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x300), Ptr(0x301)));
    REQUIRE(no_records.AttachForProcess(AllowedContext(), &error));
    REQUIRE(!no_records.OnLayoutCreated(SampleRecord()));
    REQUIRE(no_records.Metrics().layout_records_rejected == 1);
}

INF_TEST(dwrite_selective_contains_sink_exceptions_and_counts_the_drop) {
    FakeDetourBackend backend;
    RecordingSink sink;
    DWriteSelectiveAdapter adapter(&backend, &sink, EnabledConfig());
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x200), Ptr(0x201)));
    std::string error;
    REQUIRE(adapter.AttachForProcess(AllowedContext(), &error));
    REQUIRE(adapter.OnLayoutCreated(SampleRecord()));

    sink.throw_on_next = true;
    REQUIRE(adapter.OnDrawTextLayout(SampleDraw()) == DWriteObserveOutcome::SinkFailed);
    REQUIRE(sink.observations.empty());
    REQUIRE(adapter.IsAttached());
    REQUIRE(adapter.Metrics().sink_failures == 1);
    REQUIRE(adapter.Metrics().observations_emitted == 0);

    REQUIRE(adapter.OnDrawTextLayout(SampleDraw()) == DWriteObserveOutcome::EmittedWithGeometry);
    REQUIRE(sink.observations.size() == 1);
    REQUIRE(sink.observations[0].capture_sequence == 2);
    REQUIRE(adapter.Metrics().observations_emitted == 1);
}

INF_TEST(dwrite_selective_watchdog_rolls_back_then_detaches) {
    FakeDetourBackend backend;
    RecordingSink sink;
    DWriteSelectiveAdapter adapter(&backend, &sink, EnabledConfig());
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x200), Ptr(0x201)));
    std::string error;
    REQUIRE(adapter.AttachForProcess(AllowedContext(), &error));
    REQUIRE(adapter.OnLayoutCreated(SampleRecord()));

    HookWatchdogCoordinator coordinator;
    coordinator.Register(&adapter);
    REQUIRE(coordinator.OnHeartbeat(1'000));
    REQUIRE(!coordinator.Tick(1'999));
    REQUIRE(adapter.IsAttached());
    REQUIRE(adapter.IsObserving());
    REQUIRE(adapter.LayoutRecordCount() == 1);

    REQUIRE(coordinator.Tick(2'000));
    REQUIRE(!adapter.IsAttached());
    REQUIRE(adapter.State() == DWriteSelectiveState::Detached);
    REQUIRE(adapter.LayoutRecordCount() == 0);
    REQUIRE(backend.installed.empty());
    REQUIRE(adapter.Metrics().rollbacks == 1);
    REQUIRE(adapter.Metrics().detaches == 1);
    REQUIRE(adapter.OnDrawTextLayout(SampleDraw()) == DWriteObserveOutcome::SkippedNotAttached);
    REQUIRE(sink.observations.empty());
}

INF_TEST(dwrite_selective_authorization_revoked_after_attach_tears_down) {
    FakeDetourBackend backend;
    RecordingSink sink;
    DWriteSelectiveAdapter adapter(&backend, &sink, EnabledConfig());
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteCreateTextLayout, Ptr(0x100), Ptr(0x101)));
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x200), Ptr(0x201)));
    std::string error;
    REQUIRE(adapter.AttachForProcess(AllowedContext(), &error));

    ProcessInspectionContext revoked = AllowedContext();
    revoked.loaded_modules.push_back("EasyAntiCheat_EOS.dll");
    REQUIRE(!adapter.Authorize(revoked));
    REQUIRE(adapter.LastDecision() == HookDecision::DenyAntiCheatDetected);
    REQUIRE(adapter.State() == DWriteSelectiveState::Denied);
    REQUIRE(!adapter.IsAttached());
    REQUIRE(backend.installed.empty());
    REQUIRE(adapter.Metrics().policy_denials == 1);
    REQUIRE(adapter.Metrics().rollbacks == 1);
    REQUIRE(adapter.Metrics().detaches == 1);
    REQUIRE(adapter.PolicyEvaluated());
    REQUIRE(adapter.Metrics().attach_attempts == adapter.Metrics().attach_successes);
}

INF_TEST(dwrite_selective_rejected_replacement_never_reuses_stale_handle) {
    DWriteSelectiveConfig config = EnabledConfig();
    config.max_text_utf16_units = 12;
    FakeDetourBackend backend;
    RecordingSink sink;
    DWriteSelectiveAdapter adapter(&backend, &sink, config);
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x200), Ptr(0x201)));
    std::string error;
    REQUIRE(adapter.AttachForProcess(AllowedContext(), &error));

    REQUIRE(adapter.OnLayoutCreated(SampleRecord(0xABC)));
    REQUIRE(adapter.LayoutRecordCount() == 1);
    DWriteLayoutRecord shadow = SampleRecord(0xABC);
    shadow.shadow = true;
    REQUIRE(!adapter.OnLayoutCreated(shadow));
    REQUIRE(adapter.LayoutRecordCount() == 0);
    REQUIRE(adapter.OnDrawTextLayout(SampleDraw(0xABC)) == DWriteObserveOutcome::DroppedMissingLayoutRecord);

    REQUIRE(adapter.OnLayoutCreated(SampleRecord(0xABC)));
    DWriteLayoutRecord empty = SampleRecord(0xABC);
    empty.text.clear();
    REQUIRE(!adapter.OnLayoutCreated(empty));
    REQUIRE(adapter.LayoutRecordCount() == 0);
    REQUIRE(adapter.OnDrawTextLayout(SampleDraw(0xABC)) == DWriteObserveOutcome::DroppedMissingLayoutRecord);

    REQUIRE(adapter.OnLayoutCreated(SampleRecord(0xABC)));
    DWriteLayoutRecord oversized = SampleRecord(0xABC);
    oversized.text = std::u16string(13, u'x');
    REQUIRE(!adapter.OnLayoutCreated(oversized));
    REQUIRE(adapter.LayoutRecordCount() == 0);
    REQUIRE(adapter.OnDrawTextLayout(SampleDraw(0xABC)) == DWriteObserveOutcome::DroppedMissingLayoutRecord);

    REQUIRE(adapter.OnLayoutCreated(SampleRecord(0xABC)));
    DWriteLayoutRecord replacement = SampleRecord(0xABC);
    replacement.text = u"new";
    REQUIRE(adapter.OnLayoutCreated(replacement));
    REQUIRE(adapter.OnDrawTextLayout(SampleDraw(0xABC)) == DWriteObserveOutcome::EmittedWithGeometry);
    REQUIRE(sink.observations.size() == 1);
    REQUIRE(sink.observations[0].text == u"new");
}

INF_TEST(dwrite_selective_targets_are_frozen_once_attached_or_duplicated) {
    DWriteSelectiveConfig config = EnabledConfig();
    FakeDetourBackend backend;
    RecordingSink sink;
    DWriteSelectiveAdapter adapter(&backend, &sink, config);
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x200), Ptr(0x201)));
    REQUIRE(!adapter.AddTarget(PreRasterTextBoundary::DirectWriteCreateTextLayout, Ptr(0x200), Ptr(0x202)));
    REQUIRE(!adapter.AddTarget(PreRasterTextBoundary::DirectWriteCreateTextLayout, Ptr(0x203), Ptr(0x201)));
    REQUIRE(adapter.TargetCount() == 1);
    std::string error;
    REQUIRE(adapter.AttachForProcess(AllowedContext(), &error));
    REQUIRE(!adapter.AddTarget(PreRasterTextBoundary::DirectWriteCreateTextLayout, Ptr(0x300), Ptr(0x301)));
    REQUIRE(adapter.TargetCount() == 1);
    REQUIRE(adapter.LastError().find("after attach") != std::string::npos);
    REQUIRE(backend.install_calls == 1);
}

INF_TEST(dwrite_selective_failed_remove_keeps_cleanup_pending_until_retry) {
    FakeDetourBackend backend;
    RecordingSink sink;
    DWriteSelectiveAdapter adapter(&backend, &sink, EnabledConfig());
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteCreateTextLayout, Ptr(0x100), Ptr(0x101)));
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x200), Ptr(0x201)));
    std::string error;
    REQUIRE(adapter.AttachForProcess(AllowedContext(), &error));
    backend.fail_remove_at = backend.remove_calls + 1;

    adapter.DetachCleanly();
    REQUIRE(adapter.State() == DWriteSelectiveState::CleanupPending);
    REQUIRE(adapter.IsAttached());
    REQUIRE(!adapter.IsObserving());
    REQUIRE(adapter.Metrics().detach_failures == 1);
    REQUIRE(adapter.Metrics().detaches == 0);
    REQUIRE(!adapter.PolicyEvaluated());
    REQUIRE(adapter.LastError().find("incomplete") != std::string::npos);
    REQUIRE(!backend.installed.empty());

    error.clear();
    REQUIRE(!adapter.Attach(&error));
    REQUIRE(error.find("cleanup") != std::string::npos);
    REQUIRE(adapter.State() == DWriteSelectiveState::CleanupPending);

    backend.fail_remove_at = 0;
    adapter.DetachCleanly();
    REQUIRE(adapter.State() == DWriteSelectiveState::Detached);
    REQUIRE(!adapter.IsAttached());
    REQUIRE(backend.installed.empty());
    REQUIRE(adapter.Metrics().detaches == 1);
    REQUIRE(adapter.Metrics().detach_failures == 1);
}

INF_TEST(dwrite_selective_failed_rollback_keeps_cleanup_pending_until_retry) {
    FakeDetourBackend backend;
    backend.fail_install_at = 2;
    backend.fail_remove_at = 1;
    RecordingSink sink;
    DWriteSelectiveAdapter adapter(&backend, &sink, EnabledConfig());
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteCreateTextLayout, Ptr(0x100), Ptr(0x101)));
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x200), Ptr(0x201)));
    std::string error;
    REQUIRE(!adapter.AttachForProcess(AllowedContext(), &error));
    REQUIRE(error.find("DrawTextLayout") != std::string::npos);
    REQUIRE(error.find("rollback incomplete") != std::string::npos);
    REQUIRE(adapter.State() == DWriteSelectiveState::CleanupPending);
    REQUIRE(adapter.IsAttached());
    REQUIRE(adapter.Metrics().attach_failures == 1);
    REQUIRE(backend.installed.size() == 1);

    REQUIRE(!adapter.Attach(&error));
    REQUIRE(adapter.State() == DWriteSelectiveState::CleanupPending);
    REQUIRE(backend.install_calls == 2);

    backend.fail_remove_at = 0;
    adapter.DetachCleanly();
    REQUIRE(adapter.State() == DWriteSelectiveState::Detached);
    REQUIRE(!adapter.IsAttached());
    REQUIRE(backend.installed.empty());
    REQUIRE(adapter.Metrics().detaches == 1);
}

INF_TEST(dwrite_selective_destructor_detaches_its_installed_target) {
    FakeDetourBackend backend;
    RecordingSink sink;
    {
        DWriteSelectiveAdapter adapter(&backend, &sink, EnabledConfig());
        REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x200), Ptr(0x201)));
        REQUIRE(adapter.AttachForProcess(AllowedContext(), nullptr));
        REQUIRE(adapter.IsAttached());
        REQUIRE(backend.installed.size() == 1);
    }
    REQUIRE(backend.installed.empty());
    REQUIRE(backend.remove_order.size() == 1);
}

INF_TEST(dwrite_selective_reentrant_sink_call_is_skipped) {
    FakeDetourBackend backend;
    ReentrantSink sink;
    DWriteSelectiveAdapter adapter(&backend, &sink, EnabledConfig());
    sink.adapter = &adapter;
    sink.nested = SampleDraw();
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x200), Ptr(0x201)));
    std::string error;
    REQUIRE(adapter.AttachForProcess(AllowedContext(), &error));
    REQUIRE(adapter.OnLayoutCreated(SampleRecord()));

    REQUIRE(adapter.OnDrawTextLayout(SampleDraw()) == DWriteObserveOutcome::EmittedWithGeometry);
    REQUIRE(sink.calls == 1);
    REQUIRE(sink.nested_outcome == DWriteObserveOutcome::SkippedReentrant);
    REQUIRE(adapter.Metrics().reentrant_skipped == 1);
    REQUIRE(adapter.Metrics().observations_emitted == 1);
}

INF_TEST(dwrite_selective_bounds_total_text_and_locale_budgets) {
    DWriteSelectiveConfig config = EnabledConfig();
    config.max_layout_records = 8;
    config.max_text_utf16_units = 16;
    config.max_total_text_utf16_units = 6;
    config.max_locale_bytes = 4;
    FakeDetourBackend backend;
    RecordingSink sink;
    DWriteSelectiveAdapter adapter(&backend, &sink, config);
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x200), Ptr(0x201)));
    std::string error;
    REQUIRE(adapter.AttachForProcess(AllowedContext(), &error));

    DWriteLayoutRecord one = SampleRecord(0x21);
    one.text = u"aaa";
    one.locale = "ja";
    DWriteLayoutRecord two = SampleRecord(0x22);
    two.text = u"bbb";
    two.locale = "ja";
    REQUIRE(adapter.OnLayoutCreated(one));
    REQUIRE(adapter.OnLayoutCreated(two));
    REQUIRE(adapter.LayoutRecordCount() == 2);

    DWriteLayoutRecord three = SampleRecord(0x23);
    three.text = u"cccc";
    three.locale = "ja";
    REQUIRE(adapter.OnLayoutCreated(three));
    REQUIRE(adapter.LayoutRecordCount() == 1);
    REQUIRE(adapter.Metrics().layout_records_evicted == 2);
    REQUIRE(adapter.OnDrawTextLayout(SampleDraw(0x21)) == DWriteObserveOutcome::DroppedMissingLayoutRecord);

    DWriteLayoutRecord over_total = SampleRecord(0x24);
    over_total.text = u"1234567";
    over_total.locale = "ja";
    REQUIRE(!adapter.OnLayoutCreated(over_total));
    REQUIRE(adapter.LayoutRecordCount() == 1);

    DWriteLayoutRecord long_locale = SampleRecord(0x25);
    long_locale.text = u"x";
    long_locale.locale = "ja-JP";
    REQUIRE(!adapter.OnLayoutCreated(long_locale));
    REQUIRE(adapter.LayoutRecordCount() == 1);
    REQUIRE(adapter.Metrics().layout_records_rejected == 2);
}

#if defined(_WIN32)
INF_TEST(dwrite_selective_win32_self_inspection_requires_explicit_whitelist) {
    FakeDetourBackend backend;
    RecordingSink sink;
    DWriteSelectiveAdapter adapter(&backend, &sink, EnabledConfig());
    REQUIRE(adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, Ptr(0x200), Ptr(0x201)));
    std::string error;
    REQUIRE(!adapter.AuthorizeCurrentProcess(false, &error));
    REQUIRE(adapter.LastDecision() == HookDecision::DenyNotExplicitlyWhitelisted);
    REQUIRE(adapter.State() == DWriteSelectiveState::Denied);
    REQUIRE(backend.install_calls == 0);
    REQUIRE(!error.empty());
    error.clear();
    REQUIRE(adapter.AttachCurrentProcess(true, &error));
    REQUIRE(adapter.IsAttached());
    REQUIRE(adapter.LastDecision() == HookDecision::AllowWhitelisted);
    adapter.DetachCleanly();
    REQUIRE(!adapter.IsAttached());
}
#endif
