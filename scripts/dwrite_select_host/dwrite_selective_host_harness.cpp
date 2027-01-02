// #374 dwrite_selective_adapter real Win32/Direct2D host harness.
// Offscreen real DirectWrite + ID2D1DCRenderTarget. No visible window, no Cargo,
// no injector: it mounts the adapter on its own process via the pinned
// MinHook-Detours backend and the adapter's mandatory SafetyInspector gate.
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif

#include <windows.h>
#include <dwrite.h>
#include <d2d1.h>
#include "dwrite_selective_adapter.hpp"
#include "minhook_detours_backend.hpp"

#include <cmath>
#include <cstdint>
#include <cstring>
#include <cwchar>
#include <iomanip>
#include <iostream>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

using namespace newtype::hook;

namespace {

constexpr std::size_t kCreateTextLayoutVtableIndex = 18;
constexpr std::size_t kDrawTextLayoutVtableIndex = 28;
constexpr UINT32 kDibWidth = 512;
constexpr UINT32 kDibHeight = 256;

static_assert(sizeof(void*) == 8, "this MinGW harness is x64 only");
static_assert(sizeof(WCHAR) == 2, "Windows WCHAR must be UTF-16");

template <typename T>
class ComPtr {
public:
    ComPtr() = default;
    ~ComPtr() { Reset(); }
    ComPtr(const ComPtr&) = delete;
    ComPtr& operator=(const ComPtr&) = delete;

    T* Get() const { return p_; }
    T* operator->() const { return p_; }
    explicit operator bool() const { return p_ != nullptr; }
    T** Put() { Reset(); return &p_; }
    void Reset() { if (p_ != nullptr) { p_->Release(); p_ = nullptr; } }

private:
    T* p_ = nullptr;
};

using CreateTextLayoutFn = HRESULT (STDMETHODCALLTYPE*)(
    IDWriteFactory*, WCHAR const*, UINT32, IDWriteTextFormat*, FLOAT, FLOAT, IDWriteTextLayout**);
using DrawTextLayoutFn = void (STDMETHODCALLTYPE*)(
    ID2D1RenderTarget*, D2D1_POINT_2F, IDWriteTextLayout*, ID2D1Brush*, D2D1_DRAW_TEXT_OPTIONS);

DWriteSelectiveAdapter* g_adapter = nullptr;
CreateTextLayoutFn g_createTextLayout_original = nullptr;
DrawTextLayoutFn g_drawTextLayout_original = nullptr;
std::uint64_t g_frame_index = 0;
const wchar_t kSampleText[] = L"Selective DWrite host 123";

void* VtableSlot(void* object, std::size_t index) {
    if (object == nullptr) return nullptr;
    void** vtbl = *reinterpret_cast<void***>(object);
    return vtbl == nullptr ? nullptr : vtbl[index];
}

std::string WideToUtf8(const std::wstring& text) {
    if (text.empty()) return {};
    const int needed = WideCharToMultiByte(
        CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0, nullptr, nullptr);
    if (needed <= 0) return {};
    std::string result(static_cast<std::size_t>(needed), '\0');
    WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()),
                        result.data(), needed, nullptr, nullptr);
    return result;
}

std::string LocaleOf(IDWriteTextLayout* layout) {
    if (layout == nullptr) return {};
    UINT32 length = 0;
    if (FAILED(layout->GetLocaleNameLength(0, &length, nullptr)) || length == 0) return {};
    std::wstring buffer(static_cast<std::size_t>(length) + 1, L'\0');
    if (FAILED(layout->GetLocaleName(0, buffer.data(), static_cast<UINT32>(buffer.size()), nullptr))) return {};
    buffer.resize(std::wcslen(buffer.c_str()));
    return WideToUtf8(buffer);
}

void FillMetrics(IDWriteTextLayout* layout, DWriteLayoutRecord& record) {
    DWRITE_TEXT_METRICS tm{};
    if (FAILED(layout->GetMetrics(&tm))) {
        record.metrics_available = false;
        return;
    }
    record.metrics_available = true;
    record.metrics.left = tm.left;
    record.metrics.top = tm.top;
    record.metrics.width = tm.width;
    record.metrics.height = tm.height;

    if (tm.lineCount > 0) {
        std::vector<DWRITE_LINE_METRICS> lines(static_cast<std::size_t>(tm.lineCount));
        UINT32 actual = 0;
        if (SUCCEEDED(layout->GetLineMetrics(lines.data(), static_cast<UINT32>(lines.size()), &actual)) &&
            actual > 0) {
            record.metrics.baseline = lines[0].baseline;
        }
    }
    FLOAT fontSize = 0.0f;
    if (SUCCEEDED(layout->GetFontSize(0, &fontSize, nullptr)) && std::isfinite(fontSize) && fontSize > 0.0f) {
        record.metrics.font_size = fontSize;
    }
}

HRESULT STDMETHODCALLTYPE HookCreateTextLayout(
    IDWriteFactory* self, WCHAR const* text, UINT32 textLength, IDWriteTextFormat* format,
    FLOAT maxWidth, FLOAT maxHeight, IDWriteTextLayout** outLayout) {
    if (g_createTextLayout_original == nullptr) return E_FAIL;
    const HRESULT hr = g_createTextLayout_original(
        self, text, textLength, format, maxWidth, maxHeight, outLayout);
    if (SUCCEEDED(hr) && outLayout != nullptr && *outLayout != nullptr && g_adapter != nullptr) {
        DWriteLayoutRecord record;
        record.layout_handle = reinterpret_cast<std::uintptr_t>(*outLayout);
        if (text != nullptr && textLength > 0) {
            record.text.resize(static_cast<std::size_t>(textLength));
            for (UINT32 i = 0; i < textLength; ++i) record.text[i] = static_cast<char16_t>(text[i]);
        }
        record.locale = LocaleOf(*outLayout);
        FillMetrics(*outLayout, record);
        record.shadow = false;
        g_adapter->OnLayoutCreated(record);
    }
    return hr;
}

void STDMETHODCALLTYPE HookDrawTextLayout(
    ID2D1RenderTarget* self, D2D1_POINT_2F origin, IDWriteTextLayout* textLayout,
    ID2D1Brush* brush, D2D1_DRAW_TEXT_OPTIONS options) {
    if (g_adapter != nullptr && self != nullptr && textLayout != nullptr) {
        DWriteDrawEvent event;
        event.layout_handle = reinterpret_cast<std::uintptr_t>(textLayout);
        event.frame_index = g_frame_index;
        event.placement.origin_x = origin.x;
        event.placement.origin_y = origin.y;
        const D2D1_SIZE_F size = self->GetSize();
        event.placement.client_width = size.width;
        event.placement.client_height = size.height;
        FLOAT dpiX = 96.0f;
        FLOAT dpiY = 96.0f;
        self->GetDpi(&dpiX, &dpiY);
        event.placement.dpi_scale = dpiX > 0.0f ? dpiX / 96.0f : 1.0f;
        event.geometry_available = true;
        event.shadow = false;
        g_adapter->OnDrawTextLayout(event);
    }
    if (g_drawTextLayout_original != nullptr) {
        g_drawTextLayout_original(self, origin, textLayout, brush, options);
    }
}

class RecordingSink final : public IPreRasterTextSink {
public:
    std::vector<PreRasterTextObservation> observations;
    void OnPreRasterText(const PreRasterTextObservation& observation) override {
        observations.push_back(observation);
    }
};

int Fail(const char* stage, HRESULT hr) {
    std::cerr << "FAIL stage=" << stage << " hr=0x"
              << std::hex << static_cast<unsigned long>(hr) << std::dec << "\n";
    return 1;
}
int FailText(const char* stage, const std::string& message) {
    std::cerr << "FAIL stage=" << stage << " message=" << message << "\n";
    return 1;
}

}  // namespace

int main() {
    // The Python validator compares these tokens with JSON-style booleans; the
    // default ostream spelling (1/0) otherwise makes all observation booleans
    // look false even when the mount succeeded.
    std::cout << std::boolalpha;
    HRESULT hr = S_OK;

    ComPtr<IDWriteFactory> dwfactory;
    hr = DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory),
                             reinterpret_cast<IUnknown**>(dwfactory.Put()));
    if (FAILED(hr)) return Fail("DWriteCreateFactory", hr);

    ComPtr<ID2D1Factory> d2dfactory;
    hr = D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED,
                           __uuidof(ID2D1Factory), nullptr,
                           reinterpret_cast<void**>(d2dfactory.Put()));
    if (FAILED(hr)) return Fail("D2D1CreateFactory", hr);

    ComPtr<IDWriteTextFormat> textformat;
    hr = dwfactory->CreateTextFormat(
        L"Segoe UI", nullptr, DWRITE_FONT_WEIGHT_NORMAL, DWRITE_FONT_STYLE_NORMAL,
        DWRITE_FONT_STRETCH_NORMAL, 24.0f, L"en-US", textformat.Put());
    if (FAILED(hr)) return Fail("CreateTextFormat", hr);
    hr = textformat->SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP);
    if (FAILED(hr)) return Fail("SetWordWrapping", hr);

    // Offscreen real Win32 D2D host: a DIB-backed ID2D1DCRenderTarget avoids any
    // visible popup/console window while exercising the real Direct2D vtable.
    HDC screenDc = GetDC(nullptr);
    HDC memoryDc = screenDc != nullptr ? CreateCompatibleDC(screenDc) : nullptr;
    if (memoryDc == nullptr) return FailText("GDI devices", "could not create memory DC");
    BITMAPINFO bmi{};
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = static_cast<LONG>(kDibWidth);
    bmi.bmiHeader.biHeight = -static_cast<LONG>(kDibHeight);
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;
    void* dibBits = nullptr;
    HBITMAP dib = CreateDIBSection(memoryDc, &bmi, DIB_RGB_COLORS, &dibBits, nullptr, 0);
    if (dib == nullptr) return FailText("CreateDIBSection", "could not allocate DIB");
    HGDIOBJ oldBitmap = SelectObject(memoryDc, dib);
    RECT boundRect{0, 0, static_cast<LONG>(kDibWidth), static_cast<LONG>(kDibHeight)};

    ComPtr<ID2D1DCRenderTarget> dcTarget;
    D2D1_RENDER_TARGET_PROPERTIES targetProps{};
    targetProps.type = D2D1_RENDER_TARGET_TYPE_DEFAULT;
    targetProps.pixelFormat.format = DXGI_FORMAT_B8G8R8A8_UNORM;
    targetProps.pixelFormat.alphaMode = D2D1_ALPHA_MODE_PREMULTIPLIED;
    targetProps.dpiX = 96.0f;
    targetProps.dpiY = 96.0f;
    targetProps.usage = D2D1_RENDER_TARGET_USAGE_NONE;
    targetProps.minLevel = D2D1_FEATURE_LEVEL_DEFAULT;
    hr = d2dfactory->CreateDCRenderTarget(&targetProps, dcTarget.Put());
    if (FAILED(hr)) return Fail("CreateDCRenderTarget", hr);
    hr = dcTarget->BindDC(memoryDc, &boundRect);
    if (FAILED(hr)) return Fail("BindDC", hr);
    ID2D1RenderTarget* renderTarget = dcTarget.Get();

    D2D1_COLOR_F black{0.0f, 0.0f, 0.0f, 1.0f};
    ComPtr<ID2D1SolidColorBrush> brush;
    hr = renderTarget->CreateSolidColorBrush(&black, nullptr, brush.Put());
    if (FAILED(hr)) return Fail("CreateSolidColorBrush", hr);

    void* createTarget = VtableSlot(dwfactory.Get(), kCreateTextLayoutVtableIndex);
    void* drawTarget = VtableSlot(renderTarget, kDrawTextLayoutVtableIndex);
    if (createTarget == nullptr || drawTarget == nullptr) {
        return FailText("vtable resolution", "CreateTextLayout/DrawTextLayout slot was null");
    }

    DWriteSelectiveConfig config;
    config.enabled = true;
    RecordingSink sink;
    MinHookDetoursBackend backend;
    DWriteSelectiveAdapter adapter(&backend, &sink, config);
    if (!adapter.AddTarget(PreRasterTextBoundary::DirectWriteCreateTextLayout, createTarget,
                           reinterpret_cast<void*>(&HookCreateTextLayout))) {
        return FailText("AddTarget(CreateTextLayout)", adapter.LastError());
    }
    if (!adapter.AddTarget(PreRasterTextBoundary::DirectWriteDrawTextLayout, drawTarget,
                           reinterpret_cast<void*>(&HookDrawTextLayout))) {
        return FailText("AddTarget(DrawTextLayout)", adapter.LastError());
    }

    std::string error;
    if (!adapter.AuthorizeCurrentProcess(true, &error)) {
        return FailText("AuthorizeCurrentProcess", error + " state=" + DWriteSelectiveStateName(adapter.State()));
    }
    if (!adapter.Attach(&error)) return FailText("Attach", error);
    g_adapter = &adapter;
    g_createTextLayout_original = reinterpret_cast<CreateTextLayoutFn>(
        adapter.OriginalFor(PreRasterTextBoundary::DirectWriteCreateTextLayout));
    g_drawTextLayout_original = reinterpret_cast<DrawTextLayoutFn>(
        adapter.OriginalFor(PreRasterTextBoundary::DirectWriteDrawTextLayout));
    if (g_createTextLayout_original == nullptr || g_drawTextLayout_original == nullptr) {
        return FailText("OriginalFor", "one of the trampolines was null");
    }

    HookWatchdogCoordinator watchdog;
    watchdog.Register(&adapter);
    watchdog.Register(&backend);
    watchdog.Arm(GetTickCount64());

    ComPtr<IDWriteTextLayout> layout;
    hr = dwfactory->CreateTextLayout(
        kSampleText, static_cast<UINT32>(std::wcslen(kSampleText)), textformat.Get(),
        400.0f, 120.0f, layout.Put());
    if (FAILED(hr)) return Fail("hooked CreateTextLayout", hr);
    if (layout.Get() == nullptr) return FailText("hooked CreateTextLayout", "null layout on success");

    g_frame_index = 1;
    renderTarget->BeginDraw();
    renderTarget->DrawTextLayout(D2D1_POINT_2F{10.0f, 20.0f}, layout.Get(), brush.Get(),
                                 D2D1_DRAW_TEXT_OPTIONS_NONE);
    hr = renderTarget->EndDraw();
    if (FAILED(hr)) return Fail("EndDraw", hr);

    bool shape_ok = false;
    const bool one_observation = sink.observations.size() == 1;
    if (one_observation) {
        const PreRasterTextObservation& observation = sink.observations.front();
        const std::u16string expected(reinterpret_cast<const char16_t*>(kSampleText),
                                      std::wcslen(kSampleText));
        const bool text_ok = observation.text == expected;
        // IDWriteTextLayout::GetLocaleName on this host returns BCP-47 in
        // lowercase ("en-us"); locale matching is ASCII case-insensitive.
        const bool locale_ok = _stricmp(observation.locale.c_str(), "en-US") == 0;
        const bool geometry_ok = observation.geometry.has_value() &&
            observation.geometry->x >= 0.0f && observation.geometry->y >= 0.0f &&
            observation.geometry->x + observation.geometry->w <= 1.0001f &&
            observation.geometry->y + observation.geometry->h <= 1.0001f &&
            observation.geometry->w > 0.0f && observation.geometry->h > 0.0f;
        const bool boundary_ok = observation.boundary == PreRasterTextBoundary::DirectWriteDrawTextLayout;
        const bool handle_ok = observation.layout_handle == reinterpret_cast<std::uintptr_t>(layout.Get());
        shape_ok = text_ok && locale_ok && geometry_ok && boundary_ok && handle_ok;
        std::cout << std::fixed << std::setprecision(4)
                  << "OBSERVATION boundary=" << PreRasterTextBoundaryName(observation.boundary)
                  << " text_ok=" << text_ok << " locale=\"" << observation.locale
                  << "\" handle_ok=" << handle_ok << " sequence=" << observation.capture_sequence
                  << " frame=" << observation.frame_index << " geometry=" << geometry_ok
                  << " x=" << observation.geometry->x << " y=" << observation.geometry->y
                  << " w=" << observation.geometry->w << " h=" << observation.geometry->h
                  << " baseline=" << (observation.geometry->baseline.has_value() ? 1 : 0)
                  << " font_px=" << (observation.geometry->font_px.has_value() ? 1 : 0)
                  << "\n";
    }

    const bool teardown_ok = watchdog.Teardown();
    const bool detached = !adapter.IsAttached() && adapter.State() == DWriteSelectiveState::Detached;
    const bool backend_clean = !backend.IsInitialized() && backend.HookCount() == 0;
    g_adapter = nullptr;

    std::cout << "RESULT pass=" << (one_observation && shape_ok && teardown_ok && detached && backend_clean ? "true" : "false")
              << " observation_count=" << sink.observations.size()
              << " layouts_recorded=" << adapter.Metrics().layouts_recorded
              << " observations_emitted=" << adapter.Metrics().observations_emitted
              << " geometry_emitted=" << adapter.Metrics().geometry_emitted
              << " teardown=" << teardown_ok << " detached=" << detached
              << " backend_clean=" << backend_clean
              << " state=" << DWriteSelectiveStateName(adapter.State()) << "\n";

    dcTarget.Reset();
    brush.Reset();
    layout.Reset();
    textformat.Reset();
    dwfactory.Reset();
    d2dfactory.Reset();
    if (oldBitmap != nullptr) SelectObject(memoryDc, oldBitmap);
    if (dib != nullptr) DeleteObject(dib);
    if (memoryDc != nullptr) DeleteDC(memoryDc);
    if (screenDc != nullptr) ReleaseDC(nullptr, screenDc);
    return (one_observation && shape_ok && teardown_ok && detached && backend_clean) ? 0 : 1;
}
