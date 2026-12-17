//! Minimal Direct3D 12 swapchain host for the ignored live P3-2 probe
//! `live_game_overlay_dx12_inject_render_eject`.
//!
//! It owns a normal top-level window, creates a D3D12 device + direct command
//! queue + flip-model DXGI swapchain and calls `IDXGISwapChain::Present` in a
//! 16 ms loop for `INFRAME_FIXTURE_MS` milliseconds (default 20000). The
//! injector locates it by executable name (`inframe-dx12-fixture.exe`),
//! selects the DX12 backend because the process has loaded `d3d12.dll`,
//! injects the `hudhook` overlay DLL and drives the shared overlay mappings;
//! this host only needs to keep presenting so the hooked `Present` runs.

use std::time::{Duration, Instant};

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Graphics::Direct3D::D3D_FEATURE_LEVEL_11_0;
use windows::Win32::Graphics::Direct3D12::{
    D3D12CreateDevice, ID3D12CommandQueue, ID3D12Device, D3D12_COMMAND_LIST_TYPE_DIRECT,
    D3D12_COMMAND_QUEUE_DESC, D3D12_COMMAND_QUEUE_FLAG_NONE,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_ALPHA_MODE_UNSPECIFIED, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory2, IDXGIFactory4, IDXGIOutput, IDXGISwapChain1, DXGI_CREATE_FACTORY_FLAGS,
    DXGI_PRESENT, DXGI_SCALING_STRETCH, DXGI_SWAP_CHAIN_DESC1, DXGI_SWAP_EFFECT_FLIP_DISCARD,
    DXGI_USAGE_RENDER_TARGET_OUTPUT,
};
use windows::Win32::Graphics::Gdi::UpdateWindow;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, PeekMessageW,
    RegisterClassW, ShowWindow, TranslateMessage, MSG, PM_REMOVE, SW_SHOW,
    WNDCLASSW, WNDCLASS_STYLES, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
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

unsafe fn create_swapchain(hwnd: HWND) -> windows::core::Result<(IDXGISwapChain1, ID3D12CommandQueue)> {
    let factory: IDXGIFactory4 = CreateDXGIFactory2(DXGI_CREATE_FACTORY_FLAGS(0))?;
    let mut device: Option<ID3D12Device> = None;
    D3D12CreateDevice(None::<&windows::core::IUnknown>, D3D_FEATURE_LEVEL_11_0, &mut device)?;
    let device = device.expect("D3D12CreateDevice returned no device");
    let queue: ID3D12CommandQueue = device.CreateCommandQueue(&D3D12_COMMAND_QUEUE_DESC {
        Type: D3D12_COMMAND_LIST_TYPE_DIRECT,
        Priority: 0,
        Flags: D3D12_COMMAND_QUEUE_FLAG_NONE,
        NodeMask: 0,
    })?;
    let desc = DXGI_SWAP_CHAIN_DESC1 {
        Width: 0,
        Height: 0,
        Format: DXGI_FORMAT_B8G8R8A8_UNORM,
        Stereo: false.into(),
        SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
        BufferUsage: DXGI_USAGE_RENDER_TARGET_OUTPUT,
        BufferCount: 2,
        Scaling: DXGI_SCALING_STRETCH,
        SwapEffect: DXGI_SWAP_EFFECT_FLIP_DISCARD,
        AlphaMode: DXGI_ALPHA_MODE_UNSPECIFIED,
        Flags: 0,
    };
    let swapchain = factory.CreateSwapChainForHwnd(&queue, hwnd, &desc, None, None::<&IDXGIOutput>)?;
    // Keep the device alive for the whole process: the queue keeps the device alive.
    std::mem::forget(device);
    Ok((swapchain, queue))
}

#[cfg(windows)]
fn main() {
    unsafe {
        let module = GetModuleHandleW(None).expect("GetModuleHandleW");
        let class_name = w!("InframeDx12Fixture");
        let wc = WNDCLASSW {
            style: WNDCLASS_STYLES(0),
            lpfnWndProc: Some(fixture_wnd_proc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: HINSTANCE::from(module),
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
            w!("Inframe DX12 fixture"),
            WS_OVERLAPPEDWINDOW | WS_VISIBLE,
            100,
            100,
            640,
            360,
            None,
            None,
            HINSTANCE::from(module),
            None,
        )
        .expect("create window");
        let _ = ShowWindow(hwnd, SW_SHOW);
        let _ = UpdateWindow(hwnd);
        let (swapchain, queue) = create_swapchain(hwnd).expect("create D3D12 swapchain");
        println!("INFRAME_DX12_FIXTURE_READY hwnd=0x{:x}", hwnd.0 as usize);
        use std::io::Write;
        let _ = std::io::stdout().flush();

        let deadline = Instant::now() + Duration::from_millis(duration_ms());
        while Instant::now() < deadline {
            let mut msg = MSG::default();
            while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            // hudhook's DX12 hook associates the present queue with the
            // swapchain by observing a real ExecuteCommandLists call.
            queue.ExecuteCommandLists(&[]);
            let _ = swapchain.Present(1, DXGI_PRESENT(0));
            std::thread::sleep(Duration::from_millis(16));
        }
        let _ = DestroyWindow(hwnd);
    }
}

#[cfg(not(windows))]
fn main() {}
