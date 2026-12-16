//! Minimal Direct3D 11 swapchain host for the ignored live P3-2 probe
//! `live_game_overlay_dx11_inject_render_eject`.
//!
//! It owns a normal top-level window, creates a D3D11 device + DXGI swapchain
//! (hardware first, WARP fallback) and presents frames in a 16 ms loop for
//! `INFRAME_FIXTURE_MS` milliseconds (default 20000). The injector locates it
//! by executable name (`inframe-dx11-fixture.exe`), injects the `hudhook`
//! overlay DLL and drives the shared overlay mappings; this host only needs
//! to keep presenting so the hooked `Present` runs.

use std::time::{Duration, Instant};

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{HMODULE, HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP, D3D_FEATURE_LEVEL_11_0,
};
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDeviceAndSwapChain, ID3D11Device, ID3D11DeviceContext, ID3D11RenderTargetView,
    D3D11_CREATE_DEVICE_FLAG, D3D11_SDK_VERSION,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_MODE_DESC, DXGI_MODE_SCALING_UNSPECIFIED,
    DXGI_MODE_SCANLINE_ORDER_UNSPECIFIED, DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
    IDXGIAdapter, IDXGISwapChain, DXGI_SWAP_CHAIN_DESC, DXGI_SWAP_EFFECT_DISCARD,
    DXGI_USAGE_RENDER_TARGET_OUTPUT,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, PeekMessageW,
    RegisterClassW, ShowWindow, TranslateMessage, MSG, PM_REMOVE, SW_SHOW, WNDCLASSW,
    WNDCLASS_STYLES, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
};

unsafe extern "system" fn fixture_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

fn duration_ms() -> u64 {
    std::env::var("INFRAME_FIXTURE_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|v| *v >= 500)
        .unwrap_or(20_000)
}

unsafe fn create_swapchain(
    hwnd: HWND,
) -> windows::core::Result<(IDXGISwapChain, ID3D11Device, ID3D11DeviceContext)> {
    let levels = [D3D_FEATURE_LEVEL_11_0];
    let desc = DXGI_SWAP_CHAIN_DESC {
        BufferDesc: DXGI_MODE_DESC {
            Width: 0,
            Height: 0,
            RefreshRate: Default::default(),
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            ScanlineOrdering: DXGI_MODE_SCANLINE_ORDER_UNSPECIFIED,
            Scaling: DXGI_MODE_SCALING_UNSPECIFIED,
        },
        SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
        BufferUsage: DXGI_USAGE_RENDER_TARGET_OUTPUT,
        BufferCount: 2,
        OutputWindow: hwnd,
        Windowed: true.into(),
        SwapEffect: DXGI_SWAP_EFFECT_DISCARD,
        Flags: 0,
    };
    for driver in [D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP] {
        let mut swapchain: Option<IDXGISwapChain> = None;
        let mut device: Option<ID3D11Device> = None;
        let mut context: Option<ID3D11DeviceContext> = None;
        let created = D3D11CreateDeviceAndSwapChain(
            None::<&IDXGIAdapter>,
            driver,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_FLAG(0),
            Some(&levels),
            D3D11_SDK_VERSION,
            Some(&desc),
            Some(&mut swapchain),
            Some(&mut device),
            None,
            Some(&mut context),
        );
        if created.is_ok() {
            if let (Some(swapchain), Some(device), Some(context)) = (swapchain, device, context) {
                return Ok((swapchain, device, context));
            }
        }
    }
    Err(windows::core::Error::from_win32())
}

#[cfg(windows)]
fn main() {
    unsafe {
        let module = GetModuleHandleW(None).expect("GetModuleHandleW");
        let class_name = w!("InframeDx11Fixture");
        let wc = WNDCLASSW {
            style: WNDCLASS_STYLES(0),
            lpfnWndProc: Some(fixture_wnd_proc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: module.into(),
            hIcon: Default::default(),
            hCursor: Default::default(),
            hbrBackground: Default::default(),
            lpszMenuName: PCWSTR::null(),
            lpszClassName: class_name,
        };
        RegisterClassW(&wc);
        let hwnd = CreateWindowExW(
            Default::default(),
            class_name,
            w!("Inframe DX11 fixture"),
            WS_OVERLAPPEDWINDOW | WS_VISIBLE,
            80,
            80,
            320,
            240,
            None,
            None,
            HINSTANCE::from(module),
            None,
        )
        .expect("CreateWindowExW");
        let _ = ShowWindow(hwnd, SW_SHOW);

        let (swapchain, device, context) =
            create_swapchain(hwnd).expect("D3D11CreateDeviceAndSwapChain");

        let backbuffer = swapchain
            .GetBuffer::<windows::Win32::Graphics::Direct3D11::ID3D11Texture2D>(0)
            .expect("GetBuffer");
        let mut rtv: Option<ID3D11RenderTargetView> = None;
        device
            .CreateRenderTargetView(&backbuffer, None, Some(&mut rtv))
            .expect("CreateRenderTargetView");
        let rtv = rtv.expect("render target view");
        let deadline = Instant::now() + Duration::from_millis(duration_ms());
        println!("INFRAME_DX11_FIXTURE_READY hwnd={:?}", hwnd.0);
        let _ = std::io::Write::flush(&mut std::io::stdout());

        let mut msg = MSG::default();
        while Instant::now() < deadline {
            while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                if msg.message == windows::Win32::UI::WindowsAndMessaging::WM_QUIT {
                    let _ = DestroyWindow(hwnd);
                    return;
                }
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            context.ClearRenderTargetView(&rtv, &[0.05, 0.08, 0.12, 1.0]);
            let _ = swapchain.Present(0, Default::default());
            std::thread::sleep(Duration::from_millis(16));
        }
        let _ = DestroyWindow(hwnd);
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("inframe-dx11-fixture requires Windows");
}
