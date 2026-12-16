//! Inframe in-game overlay DLL (P3-2, `hudhook`).
//!
//! Injected by the `win-layer1` daemon only into whitelisted game processes.
//! One DLL hooks DirectX 11, DirectX 12 and OpenGL 3 render loops; whichever
//! API the host process presents through draws the HUD.
//!
//! The daemon owns the overlay content: it publishes a small `OverlayState`
//! record (text line + optional highlight box) into the named file mapping
//! `Local\\InframeOverlayState`. The DLL only reads that mapping and renders
//! it with dear imgui. Setting the named event `Local\\InframeOverlayStop`
//! makes the render loop request `hudhook::eject()`.

use hudhook::imgui::{Condition, Ui};
use hudhook::windows::core::PCWSTR;
use hudhook::windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0};
use hudhook::windows::Win32::System::Memory::{
    MapViewOfFile, OpenFileMappingW, UnmapViewOfFile, FILE_MAP_READ, FILE_MAP_WRITE,
    MEMORY_MAPPED_VIEW_ADDRESS,
};
use hudhook::windows::Win32::System::Threading::{
    OpenEventW, WaitForSingleObject, SYNCHRONIZATION_ACCESS_RIGHTS,
};
use hudhook::ImguiRenderLoop;

/// `Local\InframeOverlayState` — file mapping published by the daemon.
pub const STATE_MAPPING_NAME: &str = "Local\\InframeOverlayState";
/// `Local\InframeOverlayStop` — auto-reset event that requests DLL ejection.
pub const STOP_EVENT_NAME: &str = "Local\\InframeOverlayStop";
/// `Local\\InframeOverlayHeartbeat` — render-loop counters published by the DLL
/// so the daemon can prove the hook actually runs inside the host process.
pub const HEARTBEAT_MAPPING_NAME: &str = "Local\\InframeOverlayHeartbeat";
/// `Local\\InframeOverlayConfig` — graphics API selected by the daemon before
/// injection (hudhook 0.9.x can only detour one DXGI Present graph per process).
pub const CONFIG_MAPPING_NAME: &str = "Local\\InframeOverlayConfig";

/// Must stay byte-identical with `hook::OverlayState` in `native/win-layer1`.
pub const STATE_MAGIC: u32 = 0x494E_4652; // "INFR"
pub const STATE_VERSION: u32 = 1;
pub const TEXT_CAPACITY: usize = 240;

const SYNCHRONIZE: u32 = 0x0010_0000;

pub const CONFIG_MAGIC: u32 = 0x494E_4643; // "INFC"
pub const CONFIG_VERSION: u32 = 1;
pub const API_NONE: u32 = 0;
pub const API_DX11: u32 = 1;
pub const API_DX12: u32 = 2;
pub const API_OPENGL3: u32 = 3;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct OverlayConfig {
    pub magic: u32,
    pub version: u32,
    pub api: u32,
}

impl OverlayConfig {
    pub const SIZE: usize = std::mem::size_of::<Self>();
}

/// Reads the daemon-selected backend from `Local\\InframeOverlayConfig`.
fn selected_api() -> u32 {
    unsafe {
        let name = wide(CONFIG_MAPPING_NAME);
        let Ok(mapping) = OpenFileMappingW(FILE_MAP_READ.0, false, PCWSTR(name.as_ptr())) else {
            return API_NONE;
        };
        let view = MapViewOfFile(mapping, FILE_MAP_READ, 0, 0, OverlayConfig::SIZE);
        if view.Value.is_null() {
            let _ = CloseHandle(mapping);
            return API_NONE;
        }
        let cfg = std::ptr::read_volatile(view.Value as *const OverlayConfig);
        let _ = UnmapViewOfFile(view);
        let _ = CloseHandle(mapping);
        if cfg.magic == CONFIG_MAGIC && cfg.version == CONFIG_VERSION {
            cfg.api
        } else {
            API_NONE
        }
    }
}

/// Heartbeat payload written by the injected DLL on every hooked render pass.
/// Must stay byte-identical with `hook::OverlayHeartbeat` in `native/win-layer1`.
pub const HEARTBEAT_MAGIC: u32 = 0x494E_4648; // "INFH"
pub const HEARTBEAT_VERSION: u32 = 1;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct OverlayHeartbeat {
    pub magic: u32,
    pub version: u32,
    pub render_frames: u32,
    pub visible_frames: u32,
    pub text_len: u32,
    pub box_x: i32,
    pub box_y: i32,
    pub box_w: i32,
    pub box_h: i32,
}

impl OverlayHeartbeat {
    pub const SIZE: usize = std::mem::size_of::<Self>();
}

/// Shared overlay payload. `repr(C)` so both processes agree on every offset.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct OverlayState {
    pub magic: u32,
    pub version: u32,
    /// 0 hides the overlay, non-zero shows it.
    pub enabled: u32,
    pub text_len: u32,
    pub text: [u8; TEXT_CAPACITY],
    pub box_x: i32,
    pub box_y: i32,
    pub box_w: i32,
    pub box_h: i32,
}

impl OverlayState {
    pub const SIZE: usize = std::mem::size_of::<Self>();

    fn text(&self) -> Option<&str> {
        if self.magic != STATE_MAGIC || self.version != STATE_VERSION {
            return None;
        }
        let len = (self.text_len as usize).min(TEXT_CAPACITY);
        std::str::from_utf8(&self.text[..len]).ok()
    }
}

/// Handles are stored as `usize` so `OverlayHooks` stays `Send + Sync`.
struct Mapping {
    mapping: usize,
    view: usize,
}

impl Mapping {
    fn open() -> Option<Self> {
        unsafe {
            let name = wide(STATE_MAPPING_NAME);
            let mapping = OpenFileMappingW(FILE_MAP_READ.0, false, PCWSTR(name.as_ptr())).ok()?;
            let view = MapViewOfFile(mapping, FILE_MAP_READ, 0, 0, OverlayState::SIZE);
            if view.Value.is_null() {
                let _ = CloseHandle(mapping);
                return None;
            }
            Some(Self { mapping: mapping.0 as usize, view: view.Value as usize })
        }
    }

    fn read(&self) -> OverlayState {
        unsafe { std::ptr::read_volatile(self.view as *const OverlayState) }
    }
}

impl Drop for Mapping {
    fn drop(&mut self) {
        unsafe {
            let _ = UnmapViewOfFile(MEMORY_MAPPED_VIEW_ADDRESS { Value: self.view as *mut _ });
            let _ = CloseHandle(HANDLE(self.mapping as *mut _));
        }
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Write-side mapping of `Local\\InframeOverlayHeartbeat`, opened lazily so the
/// DLL can start rendering before the daemon creates the section.
struct Heartbeat {
    mapping: usize,
    view: usize,
}

impl Heartbeat {
    fn open() -> Option<Self> {
        unsafe {
            let name = wide(HEARTBEAT_MAPPING_NAME);
            let mapping = OpenFileMappingW(FILE_MAP_WRITE.0, false, PCWSTR(name.as_ptr())).ok()?;
            let view = MapViewOfFile(mapping, FILE_MAP_WRITE, 0, 0, OverlayHeartbeat::SIZE);
            if view.Value.is_null() {
                let _ = CloseHandle(mapping);
                return None;
            }
            Some(Self { mapping: mapping.0 as usize, view: view.Value as usize })
        }
    }

    fn update(&mut self, f: impl FnOnce(&mut OverlayHeartbeat)) {
        unsafe {
            let ptr = self.view as *mut OverlayHeartbeat;
            let mut hb = std::ptr::read_volatile(ptr);
            if hb.magic != HEARTBEAT_MAGIC || hb.version != HEARTBEAT_VERSION {
                return;
            }
            f(&mut hb);
            std::ptr::write_volatile(ptr, hb);
        }
    }
}

impl Drop for Heartbeat {
    fn drop(&mut self) {
        unsafe {
            let _ = UnmapViewOfFile(MEMORY_MAPPED_VIEW_ADDRESS { Value: self.view as *mut _ });
            let _ = CloseHandle(HANDLE(self.mapping as *mut _));
        }
    }
}

/// Emits one 1x1 essentially-transparent quad while the overlay is hidden.
///
/// hudhook 0.9.3's OpenGL3 backend iterates `draw_data.draw_lists()` without
/// the DX11 backend's `total_vtx_count == 0` early return; with zero geometry
/// `ImDrawData::CmdLists` is null and imgui-rs's debug slice precondition
/// aborts the host. Dear ImGui culls fully transparent primitives, so the
/// idle quad keeps a non-zero alpha (1/255 → imperceptible).
fn draw_idle_placeholder(ui: &mut Ui) {
    ui.get_background_draw_list()
        .add_rect([0.0, 0.0], [1.0, 1.0], [0.0, 0.0, 0.0, 0.01])
        .build();
}

#[derive(Default)]
pub struct OverlayHooks {
    reader: Option<Mapping>,
    stop_event: Option<usize>,
    heartbeat: Option<Heartbeat>,
}

impl OverlayHooks {
    fn stop_requested(&mut self) -> bool {
        if self.stop_event.is_none() {
            unsafe {
                let name = wide(STOP_EVENT_NAME);
                self.stop_event = OpenEventW(SYNCHRONIZATION_ACCESS_RIGHTS(SYNCHRONIZE), false, PCWSTR(name.as_ptr()))
                    .ok()
                    .map(|h| h.0 as usize);
            }
        }
        match self.stop_event {
            Some(event) => unsafe { WaitForSingleObject(HANDLE(event as *mut _), 0) == WAIT_OBJECT_0 },
            None => false,
        }
    }

    fn state(&mut self) -> Option<OverlayState> {
        if self.reader.is_none() {
            self.reader = Mapping::open();
        }
        let state = self.reader.as_ref()?.read();
        if state.enabled == 0 || state.text().is_none() {
            return None;
        }
        Some(state)
    }
}

impl ImguiRenderLoop for OverlayHooks {
    fn render(&mut self, ui: &mut Ui) {
        if self.heartbeat.is_none() {
            self.heartbeat = Heartbeat::open();
        }
        let state = self.state();
        if let Some(hb) = self.heartbeat.as_mut() {
            hb.update(|h| {
                h.render_frames = h.render_frames.saturating_add(1);
                if let Some(s) = state {
                    h.visible_frames = h.visible_frames.saturating_add(1);
                    h.text_len = s.text_len;
                    h.box_x = s.box_x;
                    h.box_y = s.box_y;
                    h.box_w = s.box_w;
                    h.box_h = s.box_h;
                }
            });
        }
        if self.stop_requested() {
            // Ejection completes after this frame returns; still emit non-empty
            // draw data so the OpenGL3 renderer cannot see a null draw-list list.
            draw_idle_placeholder(ui);
            hudhook::eject();
            return;
        }
        let Some(state) = state else {
            draw_idle_placeholder(ui);
            return;
        };
        let Some(text) = state.text() else { return };

        if state.box_h != 0 && state.box_w != 0 {
            let draw = ui.get_background_draw_list();
            let [w, h] = [state.box_w as f32, state.box_h as f32];
            let [x, y] = [state.box_x as f32, state.box_y as f32];
            draw.add_rect([x, y], [x + w, y + h], [0.25, 0.75, 1.0, 0.9])
                .thickness(2.0)
                .build();
        }

        ui.window("Inframe")
            .position([16.0, 16.0], Condition::FirstUseEver)
            .size([360.0, 0.0], Condition::FirstUseEver)
            .flags(
                hudhook::imgui::WindowFlags::NO_TITLE_BAR
                    | hudhook::imgui::WindowFlags::NO_RESIZE
                    | hudhook::imgui::WindowFlags::NO_MOVE
                    | hudhook::imgui::WindowFlags::NO_INPUTS
                    | hudhook::imgui::WindowFlags::NO_FOCUS_ON_APPEARING
                    | hudhook::imgui::WindowFlags::ALWAYS_AUTO_RESIZE,
            )
            .build(|| {
                ui.text(text);
            });
    }
}

#[no_mangle]
pub unsafe extern "system" fn DllMain(
    hmodule: hudhook::windows::Win32::Foundation::HINSTANCE,
    reason: u32,
    _: *mut std::ffi::c_void,
) -> i32 {
    use hudhook::windows::Win32::System::SystemServices::DLL_PROCESS_ATTACH;

    // The loader treats a zero DllMain return as ERROR_DLL_INIT_FAILED even
    // when the hook thread was spawned correctly, so return TRUE explicitly.
    if reason != DLL_PROCESS_ATTACH {
        return 1;
    }
    let hmodule_raw = hmodule.0 as usize;
    std::thread::spawn(move || {
        let hmodule = hudhook::windows::Win32::Foundation::HINSTANCE(hmodule_raw as *mut _);
        // hudhook 0.9.x's DX11 and DX12 backends both detour the shared
        // `IDXGISwapChain::Present` slot, so applying more than one backend in
        // the same process trips MinHook's MH_ERROR_ALREADY_CREATED. The daemon
        // inspects the target's loaded modules before injection and selects a
        // single backend through `Local\\InframeOverlayConfig`.
        let api = selected_api();
        let mut builder = hudhook::Hudhook::builder().with_hmodule(hmodule);
        match api {
            #[cfg(feature = "dx12")]
            API_DX12 => {
                builder = builder.with::<hudhook::hooks::dx12::ImguiDx12Hooks>(OverlayHooks::default());
            }
            #[cfg(feature = "dx11")]
            API_DX11 => {
                builder = builder.with::<hudhook::hooks::dx11::ImguiDx11Hooks>(OverlayHooks::default());
            }
            #[cfg(feature = "opengl3")]
            API_OPENGL3 => {
                builder = builder.with::<hudhook::hooks::opengl3::ImguiOpenGl3Hooks>(OverlayHooks::default());
            }
            _ => {
                // No compatible render loop is present in this process: leave it untouched.
                return;
            }
        }
        if let Err(err) = builder.build().apply() {
            let _ = err;
        }
    });
    1
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlay_state_layout_is_stable() {
        // 4 header words + 240 text bytes + 4 box ints.
        assert_eq!(OverlayState::SIZE, 272);
        assert_eq!(std::mem::offset_of!(OverlayState, text), 16);
        assert_eq!(std::mem::offset_of!(OverlayState, box_x), 256);
    }

    #[test]
    fn heartbeat_layout_matches_the_daemon() {
        assert_eq!(OverlayHeartbeat::SIZE, 36);
        assert_eq!(std::mem::offset_of!(OverlayHeartbeat, render_frames), 8);
        assert_eq!(std::mem::offset_of!(OverlayHeartbeat, box_x), 20);
    }

    #[test]
    fn text_is_rejected_when_magic_or_version_or_utf8_is_wrong() {
        let mut state = OverlayState {
            magic: STATE_MAGIC,
            version: STATE_VERSION,
            enabled: 1,
            text_len: 5,
            text: [0; TEXT_CAPACITY],
            box_x: 0,
            box_y: 0,
            box_w: 0,
            box_h: 0,
        };
        state.text[..5].copy_from_slice(b"hello");
        assert_eq!(state.text(), Some("hello"));

        state.magic = 0;
        assert!(state.text().is_none());
        state.magic = STATE_MAGIC;
        state.version = 2;
        assert!(state.text().is_none());
        state.version = STATE_VERSION;
        state.text[0] = 0xFF;
        assert!(state.text().is_none());
    }

    #[test]
    fn idle_placeholder_yields_non_empty_draw_data() {
        let mut ctx = hudhook::imgui::Context::create();
        ctx.set_ini_filename(None);
        {
            let io = ctx.io_mut();
            io.display_size = [320.0, 240.0];
            io.display_framebuffer_scale = [1.0, 1.0];
        }
        let _tex = ctx.fonts().build_rgba32_texture();
        let ui = ctx.frame();
        draw_idle_placeholder(ui);
        let data = ctx.render();
        assert!(data.total_vtx_count > 0, "idle placeholder must emit vertices");
        assert_eq!(data.draw_lists().count(), 1, "idle placeholder must yield one draw list");
    }
}
