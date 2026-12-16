//! Two owned top-level windows for the live issue #35 desktop E2E
//! (`runtime/test/overlay-live-e2e.test.ts`).
//!
//! The fixture creates a warm-white "document" host window and a blue
//! "browser" window, prints their HWNDs as one JSON line, then accepts plain
//! text commands on stdin to focus, move, raise, minimize and restore them.
//! Window messages are pumped on the main thread while a reader thread turns
//! stdin lines into commands.

use std::io::{BufRead, Write};
use std::sync::mpsc;

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, CreateSolidBrush, DeleteObject, EndPaint, FillRect, UpdateWindow, HBRUSH, PAINTSTRUCT,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::AttachThreadInput;
use windows::Win32::UI::Input::KeyboardAndMouse::SetFocus;
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW,
    GetClientRect, GetForegroundWindow, GetWindowRect, GetWindowThreadProcessId, PeekMessageW,
    RegisterClassW, SetForegroundWindow, SetWindowPos, ShowWindow, TranslateMessage,
    HWND_NOTOPMOST, HWND_TOPMOST, HWND_TOP, MSG, PM_REMOVE, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW, SW_RESTORE, SW_SHOW,
    SW_SHOWMINIMIZED, WNDCLASSW, WNDCLASS_STYLES, WS_EX_TOOLWINDOW, WS_POPUP, WS_VISIBLE,
};

#[link(name = "user32")]
extern "system" {
    fn SwitchToThisWindow(hwnd: *mut core::ffi::c_void, alt_tab: i32);
}

static mut HOST_HWND: HWND = HWND(std::ptr::null_mut());
static mut OTHER_HWND: HWND = HWND(std::ptr::null_mut());
static mut HOST_COLOR: COLORREF = COLORREF(0);
static mut OTHER_COLOR: COLORREF = COLORREF(0);

unsafe extern "system" fn fixture_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == windows::Win32::UI::WindowsAndMessaging::WM_PAINT {
        let mut ps = PAINTSTRUCT::default();
        let hdc = BeginPaint(hwnd, &mut ps);
        let mut rc = RECT::default();
        let _ = GetClientRect(hwnd, &mut rc);
        let color = if hwnd == HOST_HWND { HOST_COLOR } else { OTHER_COLOR };
        let brush = CreateSolidBrush(color);
        let _ = FillRect(hdc, &rc, HBRUSH(brush.0));
        let _ = DeleteObject(brush);
        let _ = EndPaint(hwnd, &ps);
        return LRESULT(0);
    }
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

struct RectOut {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

unsafe fn window_rect(hwnd: HWND) -> RectOut {
    let mut r = RECT::default();
    let _ = GetWindowRect(hwnd, &mut r);
    RectOut { x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top }
}

unsafe fn force_foreground(hwnd: HWND) {
    let fg = GetForegroundWindow();
    let cur_tid = windows::Win32::System::Threading::GetCurrentThreadId();
    let fg_tid = if fg.0.is_null() {
        0
    } else {
        GetWindowThreadProcessId(fg, None)
    };
    let attached = fg_tid != 0 && fg_tid != cur_tid && AttachThreadInput(cur_tid, fg_tid, true).as_bool();
    let _ = ShowWindow(hwnd, SW_SHOW);
    let _ = BringWindowToTop(hwnd);
    let _ = SetForegroundWindow(hwnd);
    let _ = SetFocus(hwnd);
    if attached {
        let _ = AttachThreadInput(cur_tid, fg_tid, false);
    }
    // Fallback for the foreground lock: SwitchToThisWindow is what Alt+Tab
    // itself uses to hand the foreground to a chosen top-level window.
    if GetForegroundWindow() != hwnd {
        SwitchToThisWindow(hwnd.0, 1);
    }
}

fn register_class(module: HINSTANCE, name: PCWSTR) -> bool {
    unsafe {
        let wc = WNDCLASSW {
            style: WNDCLASS_STYLES(0),
            lpfnWndProc: Some(fixture_wnd_proc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: module,
            hIcon: Default::default(),
            hCursor: Default::default(),
            hbrBackground: HBRUSH(std::ptr::null_mut()),
            lpszMenuName: PCWSTR::null(),
            lpszClassName: name,
        };
        RegisterClassW(&wc) != 0
    }
}

fn main() {
    // Match the daemon's physical-pixel coordinate space before creating windows.
    let _ = win_layer1::host::enable_dpi_awareness();
    unsafe {
        let module = GetModuleHandleW(None).expect("GetModuleHandleW");
        let host_class = w!("InframeAnchorHost");
        let other_class = w!("InframeAnchorOther");
        assert!(register_class(HINSTANCE::from(module), host_class), "register host class");
        assert!(register_class(HINSTANCE::from(module), other_class), "register other class");
        // Document page: warm paper white (250,246,238); browser: light blue.
        HOST_COLOR = COLORREF(250 | (246 << 8) | (238 << 16));
        OTHER_COLOR = COLORREF(205 | (220 << 8) | (240 << 16));
        let host = CreateWindowExW(
            WS_EX_TOOLWINDOW,
            host_class,
            w!("Inframe document surface"),
            WS_POPUP | WS_VISIBLE,
            80,
            80,
            360,
            240,
            None,
            None,
            HINSTANCE::from(module),
            None,
        )
        .expect("create host window");
        let other = CreateWindowExW(
            WS_EX_TOOLWINDOW,
            other_class,
            w!("Inframe browser surface"),
            WS_POPUP | WS_VISIBLE,
            520,
            80,
            260,
            200,
            None,
            None,
            HINSTANCE::from(module),
            None,
        )
        .expect("create other window");
        HOST_HWND = host;
        OTHER_HWND = other;
        let _ = ShowWindow(host, SW_SHOW);
        let _ = ShowWindow(other, SW_SHOW);
        let _ = UpdateWindow(host);
        let _ = UpdateWindow(other);
        force_foreground(host);
        let hr = window_rect(host);
        let or = window_rect(other);
        println!(
            "{{\"event\":\"ready\",\"host\":{},\"other\":{},\"foreground\":{},\"hostRect\":{{\"x\":{},\"y\":{},\"width\":{},\"height\":{}}},\"otherRect\":{{\"x\":{},\"y\":{},\"width\":{},\"height\":{}}}}}",
            host.0 as isize,
            other.0 as isize,
            GetForegroundWindow().0 as isize,
            hr.x, hr.y, hr.width, hr.height,
            or.x, or.y, or.width, or.height
        );
        let _ = std::io::stdout().flush();

        let (tx, rx) = mpsc::channel::<String>();
        std::thread::spawn(move || {
            let stdin = std::io::stdin();
            for line in stdin.lock().lines() {
                match line {
                    Ok(l) => {
                        if tx.send(l).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });

        let mut running = true;
        while running {
            let mut msg = MSG::default();
            while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            while let Ok(line) = rx.try_recv() {
                let parts: Vec<&str> = line.split_whitespace().collect();
                if parts.is_empty() {
                    continue;
                }
                let pick = |name: &str| -> HWND {
                    if name == "host" { HOST_HWND } else { OTHER_HWND }
                };
                match parts[0] {
                    "quit" => {
                        running = false;
                        break;
                    }
                    "focus" if parts.len() >= 2 => {
                        let target = pick(parts[1]);
                        force_foreground(target);
                        let fg = GetForegroundWindow();
                        println!(
                            "{{\"ok\":true,\"cmd\":\"focus\",\"target\":{},\"foreground\":{}}}",
                            target.0 as isize,
                            fg.0 as isize
                        );
                    }
                    "move" if parts.len() >= 6 => {
                        let target = pick(parts[1]);
                        let x: i32 = parts[2].parse().unwrap_or(0);
                        let y: i32 = parts[3].parse().unwrap_or(0);
                        let w: i32 = parts[4].parse().unwrap_or(100);
                        let h: i32 = parts[5].parse().unwrap_or(100);
                        let _ = SetWindowPos(
                            target,
                            HWND_TOP,
                            x,
                            y,
                            w,
                            h,
                            SWP_NOACTIVATE | SWP_NOZORDER | SWP_SHOWWINDOW,
                        );
                        let r = window_rect(target);
                        println!(
                            "{{\"ok\":true,\"cmd\":\"move\",\"target\":{},\"rect\":{{\"x\":{},\"y\":{},\"width\":{},\"height\":{}}}}}",
                            target.0 as isize,
                            r.x, r.y, r.width, r.height
                        );
                    }
                    "raise" if parts.len() >= 2 => {
                        let target = pick(parts[1]);
                        let _ = SetWindowPos(
                            target,
                            HWND_TOPMOST,
                            0,
                            0,
                            0,
                            0,
                            SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
                        );
                        println!("{{\"ok\":true,\"cmd\":\"raise\",\"target\":{}}}", target.0 as isize);
                    }
                    "lower" if parts.len() >= 2 => {
                        let target = pick(parts[1]);
                        let _ = SetWindowPos(
                            target,
                            HWND_NOTOPMOST,
                            0,
                            0,
                            0,
                            0,
                            SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
                        );
                        println!("{{\"ok\":true,\"cmd\":\"lower\",\"target\":{}}}", target.0 as isize);
                    }
                    "minimize" if parts.len() >= 2 => {
                        let target = pick(parts[1]);
                        let _ = ShowWindow(target, SW_SHOWMINIMIZED);
                        println!("{{\"ok\":true,\"cmd\":\"minimize\",\"target\":{}}}", target.0 as isize);
                    }
                    "restore" if parts.len() >= 2 => {
                        let target = pick(parts[1]);
                        let _ = ShowWindow(target, SW_RESTORE);
                        println!("{{\"ok\":true,\"cmd\":\"restore\",\"target\":{}}}", target.0 as isize);
                    }
                    _ => {
                        println!("{{\"ok\":false,\"cmd\":\"unknown\"}}");
                    }
                }
                let _ = std::io::stdout().flush();
            }
            std::thread::sleep(std::time::Duration::from_millis(4));
        }
        let _ = DestroyWindow(other);
        let _ = DestroyWindow(host);
    }
}
