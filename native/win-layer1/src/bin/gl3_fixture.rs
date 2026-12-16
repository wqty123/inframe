//! Minimal WGL/OpenGL window host for the ignored live P3-2 probe
//! `live_game_overlay_opengl3_inject_render_eject`.
//!
//! It creates a normal top-level window, selects a double-buffered RGBA pixel
//! format, creates a WGL context and calls `opengl32!wglSwapBuffers` in a 16 ms
//! loop for `INFRAME_FIXTURE_MS` milliseconds (default 20000). The injector
//! locates it by executable name (`inframe-gl3-fixture.exe`), selects the
//! `opengl3` backend from the loaded `opengl32.dll` and injects the `hudhook`
//! overlay DLL, which detours `wglSwapBuffers`.

use std::time::{Duration, Instant};

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Graphics::Gdi::{GetDC, ReleaseDC};
use windows::Win32::Graphics::OpenGL::{
    ChoosePixelFormat, SetPixelFormat, wglCreateContext, wglDeleteContext, wglMakeCurrent,
    PFD_DOUBLEBUFFER, PFD_DRAW_TO_WINDOW, PFD_MAIN_PLANE, PFD_SUPPORT_OPENGL, PFD_TYPE_RGBA,
    PIXELFORMATDESCRIPTOR,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, PeekMessageW,
    RegisterClassW, ShowWindow, TranslateMessage, MSG, PM_REMOVE, SW_SHOW, WNDCLASSW,
    WNDCLASS_STYLES, WM_QUIT, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
};

#[link(name = "opengl32")]
extern "system" {
    fn wglSwapBuffers(hdc: windows::Win32::Graphics::Gdi::HDC) -> i32;
    fn glGetString(name: u32) -> *const u8;
}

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

unsafe fn gl_version() -> String {
    let ptr = glGetString(0x1f02); // GL_VERSION
    if ptr.is_null() {
        return "unknown".into();
    }
    let mut len = 0usize;
    while *ptr.add(len) != 0 && len < 128 {
        len += 1;
    }
    String::from_utf8_lossy(std::slice::from_raw_parts(ptr, len)).into_owned()
}

#[cfg(windows)]
fn main() {
    unsafe {
        let module = GetModuleHandleW(None).expect("GetModuleHandleW");
        let class_name = w!("InframeGl3Fixture");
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
            w!("Inframe GL3 fixture"),
            WS_OVERLAPPEDWINDOW | WS_VISIBLE,
            120,
            120,
            320,
            240,
            None,
            None,
            HINSTANCE::from(module),
            None,
        )
        .expect("CreateWindowExW");
        let _ = ShowWindow(hwnd, SW_SHOW);

        let hdc = GetDC(hwnd);
        let pfd = PIXELFORMATDESCRIPTOR {
            nSize: std::mem::size_of::<PIXELFORMATDESCRIPTOR>() as u16,
            nVersion: 1,
            dwFlags: PFD_DRAW_TO_WINDOW | PFD_SUPPORT_OPENGL | PFD_DOUBLEBUFFER,
            iPixelType: PFD_TYPE_RGBA,
            cColorBits: 32,
            cDepthBits: 24,
            iLayerType: PFD_MAIN_PLANE.0 as u8,
            ..Default::default()
        };
        let format = ChoosePixelFormat(hdc, &pfd);
        assert!(format != 0, "ChoosePixelFormat failed");
        SetPixelFormat(hdc, format, &pfd).expect("SetPixelFormat");
        let hglrc = wglCreateContext(hdc).expect("wglCreateContext");
        wglMakeCurrent(hdc, hglrc).expect("wglMakeCurrent");
        println!(
            "INFRAME_GL3_FIXTURE_READY hwnd={:?} gl_version={}",
            hwnd.0,
            gl_version()
        );
        let _ = std::io::Write::flush(&mut std::io::stdout());

        let deadline = Instant::now() + Duration::from_millis(duration_ms());
        let mut msg = MSG::default();
        while Instant::now() < deadline {
            while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                if msg.message == WM_QUIT {
                    let _ = wglMakeCurrent(hdc, None);
                    let _ = wglDeleteContext(hglrc);
                    let _ = ReleaseDC(hwnd, hdc);
                    let _ = DestroyWindow(hwnd);
                    return;
                }
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            wglSwapBuffers(hdc);
            std::thread::sleep(Duration::from_millis(16));
        }
        let _ = wglMakeCurrent(hdc, None);
        let _ = wglDeleteContext(hglrc);
        let _ = ReleaseDC(hwnd, hdc);
        let _ = DestroyWindow(hwnd);
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("inframe-gl3-fixture requires Windows");
}
