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
    MapViewOfFile, OpenFileMappingW, UnmapViewOfFile, FILE_MAP_READ, MEMORY_MAPPED_VIEW_ADDRESS,
};
use hudhook::windows::Win32::System::Threading::{
    OpenEventW, WaitForSingleObject, SYNCHRONIZATION_ACCESS_RIGHTS,
};
use hudhook::ImguiRenderLoop;

/// `Local\InframeOverlayState` — file mapping published by the daemon.
pub const STATE_MAPPING_NAME: &str = "Local\\InframeOverlayState";
/// `Local\InframeOverlayStop` — auto-reset event that requests DLL ejection.
pub const STOP_EVENT_NAME: &str = "Local\\InframeOverlayStop";

/// Must stay byte-identical with `hook::OverlayState` in `native/win-layer1`.
pub const STATE_MAGIC: u32 = 0x494E_4652; // "INFR"
pub const STATE_VERSION: u32 = 1;
pub const TEXT_CAPACITY: usize = 240;

const SYNCHRONIZE: u32 = 0x0010_0000;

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

#[derive(Default)]
pub struct OverlayHooks {
    reader: Option<Mapping>,
    stop_event: Option<usize>,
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
        if self.stop_requested() {
            hudhook::eject();
            return;
        }
        let Some(state) = self.state() else { return };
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
) {
    use hudhook::windows::Win32::System::SystemServices::DLL_PROCESS_ATTACH;

    if reason != DLL_PROCESS_ATTACH {
        return;
    }
    let hmodule_raw = hmodule.0 as usize;
    std::thread::spawn(move || {
        let hmodule = hudhook::windows::Win32::Foundation::HINSTANCE(hmodule_raw as *mut _);
        let mut builder = hudhook::Hudhook::builder().with_hmodule(hmodule);
        #[cfg(feature = "dx11")]
        {
            builder = builder.with::<hudhook::hooks::dx11::ImguiDx11Hooks>(OverlayHooks::default());
        }
        #[cfg(feature = "dx12")]
        {
            builder = builder.with::<hudhook::hooks::dx12::ImguiDx12Hooks>(OverlayHooks::default());
        }
        #[cfg(feature = "opengl3")]
        {
            builder = builder.with::<hudhook::hooks::opengl3::ImguiOpenGl3Hooks>(OverlayHooks::default());
        }
        if let Err(err) = builder.build().apply() {
            // No compatible render loop is present in this process: leave it untouched.
            let _ = err;
        }
    });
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
}
