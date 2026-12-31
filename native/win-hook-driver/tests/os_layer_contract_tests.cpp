#include "local_nmt_interface.hpp"
#include "os_layer_capture.hpp"
#include "test_support.hpp"

#include <string>
#include <utility>
#include <vector>

using namespace newtype::hook;

namespace {

class RecordingTextSink final : public IPreRasterTextSink {
public:
    std::vector<PreRasterTextObservation> observations;
    void OnPreRasterText(const PreRasterTextObservation& observation) override {
        observations.push_back(observation);
    }
};

class RecordingFrameSink final : public IFrameClockSink {
public:
    std::vector<FrameClockSample> samples;
    void OnPresentFrame(const FrameClockSample& sample) override { samples.push_back(sample); }
};

class FakeLocalNmtBackend final : public ILocalQuantizedNmtBackend {
public:
    LocalNmtBackendKind backend_kind = LocalNmtBackendKind::CTranslate2;
    bool ready = true;
    int translate_calls = 0;

    LocalNmtBackendDescriptor Describe() const override {
        return LocalNmtBackendDescriptor{backend_kind, "local-test", "tiny-q4", "int8", true};
    }
    bool IsReady(std::string* error) const override {
        if (!ready && error != nullptr) *error = "model not installed";
        return ready;
    }
    bool TranslateBatch(const NmtBatchRequest& request,
                        NmtBatchResponse* response,
                        std::string* error) override {
        ++translate_calls;
        if (!ready) {
            if (error != nullptr) *error = "model not installed";
            return false;
        }
        if (response == nullptr) {
            if (error != nullptr) *error = "null response";
            return false;
        }
        response->translations.clear();
        for (const auto& item : request.items) {
            response->translations.push_back(NmtTranslation{item.id, "local:" + item.text});
        }
        return true;
    }
};

} // namespace

INF_TEST(frame_clock_tracks_15ms_present_boundaries) {
    FrameClock clock(10'000'000);
    const FrameClockSample first = clock.ObservePresent(100'000);
    REQUIRE(first.frame_index == 1);
    REQUIRE(first.qpc_ticks == 100'000);
    REQUIRE(first.qpc_frequency == 10'000'000);
    REQUIRE(first.delta_ms == 0.0);

    const FrameClockSample second = clock.ObservePresent(250'000);
    REQUIRE(second.frame_index == 2);
    REQUIRE(second.delta_ms > 14.9);
    REQUIRE(second.delta_ms < 15.1);
    REQUIRE(clock.frame_index() == 2);
    REQUIRE(clock.qpc_ticks() == 250'000);

    const FrameClockSample backwards = clock.ObservePresent(200'000);
    REQUIRE(backwards.frame_index == 3);
    REQUIRE(backwards.delta_ms == 0.0);

    clock.Reset();
    const FrameClockSample reset = clock.ObservePresent(42);
    REQUIRE(reset.frame_index == 1);
    REQUIRE(reset.delta_ms == 0.0);
    REQUIRE(clock.ObservePresent(43).delta_ms > 0.0);
    FrameClock unknown_frequency(0);
    REQUIRE(unknown_frequency.ObservePresent(100).delta_ms == 0.0);
    REQUIRE(unknown_frequency.ObservePresent(200).delta_ms == 0.0);
}

INF_TEST(pre_raster_text_and_frame_sinks_are_interface_only) {
    RecordingTextSink text_sink;
    RecordingFrameSink frame_sink;
    FrameClock clock(10'000'000);
    const FrameClockSample frame = clock.ObservePresent(50'000);
    frame_sink.OnPresentFrame(frame);

    PreRasterTextObservation observation;
    observation.frame_index = frame.frame_index;
    observation.capture_sequence = 7;
    observation.boundary = PreRasterTextBoundary::DirectWriteCreateTextLayout;
    observation.layout_handle = 0x1234;
    observation.text = u"pre-rasterized text";
    observation.locale = "ja-JP";
    observation.shadow = false;
    text_sink.OnPreRasterText(observation);

    REQUIRE(frame_sink.samples.size() == 1);
    REQUIRE(frame_sink.samples[0].frame_index == 1);
    REQUIRE(text_sink.observations.size() == 1);
    REQUIRE(text_sink.observations[0].capture_sequence == 7);
    REQUIRE(text_sink.observations[0].text == u"pre-rasterized text");
    REQUIRE(text_sink.observations[0].locale == "ja-JP");
}

INF_TEST(local_nmt_boundary_accepts_ctranslate2_and_opus_mt) {
    FakeLocalNmtBackend ctranslate;
    FakeLocalNmtBackend opus;
    opus.backend_kind = LocalNmtBackendKind::OpusMt;

    REQUIRE(ctranslate.Describe().kind == LocalNmtBackendKind::CTranslate2);
    REQUIRE(opus.Describe().kind == LocalNmtBackendKind::OpusMt);
    REQUIRE(ctranslate.Describe().local_only);
    REQUIRE(ctranslate.IsReady(nullptr));

    std::string error;
    ctranslate.ready = false;
    REQUIRE(!ctranslate.IsReady(&error));
    REQUIRE(!error.empty());
    NmtBatchResponse response;
    NmtBatchRequest request;
    request.request_id = "req-1";
    request.items.push_back(NmtTextItem{"line-1", "source text", "en", "zh-CN", "game_dialogue"});
    REQUIRE(!ctranslate.TranslateBatch(request, &response, &error));
    REQUIRE(response.translations.empty());

    ctranslate.ready = true;
    REQUIRE(ctranslate.TranslateBatch(request, &response, nullptr));
    REQUIRE(response.translations.size() == 1);
    REQUIRE(response.translations[0].id == "line-1");
    REQUIRE(response.translations[0].text == "local:source text");
    REQUIRE(ctranslate.translate_calls == 2);
}

INF_TEST(local_nmt_batch_request_preserves_source_items) {
    FakeLocalNmtBackend backend;
    NmtBatchRequest request;
    request.request_id = "batch-2";
    request.items = {
        NmtTextItem{"a", "first", "ja", "zh-CN", "ui"},
        NmtTextItem{"b", "second", "ja", "zh-CN", ""},
    };
    NmtBatchResponse response;
    REQUIRE(backend.TranslateBatch(request, &response, nullptr));
    REQUIRE(response.translations.size() == 2);
    REQUIRE(response.translations[0].id == "a");
    REQUIRE(response.translations[1].id == "b");
    REQUIRE(backend.translate_calls == 1);
}
