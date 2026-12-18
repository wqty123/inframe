//! Windows Child Session environment probe (issue #90 phase-1 PoC).
//!
//! Terminal Services child sessions give the SAME user a parallel kernel session
//! with its own WinSta0/cursor/focus — the zero-driver path to truly parallel
//! CUA. This module answers the environment questions the PoC needs before any
//! RDP loopback work: SKU support, policy status, current enablement.

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildSessionProbe {
    /// WTSIsChildSessionsEnabled — the machine can actually host child sessions.
    pub child_sessions_enabled: bool,
    /// Windows edition string (Pro/Enterprise/Workstation support child sessions; Home does not).
    pub edition: Option<String>,
    pub os_build: Option<String>,
    /// Active session count right now (>1 suggests child/rdp sessions already exist).
    pub active_sessions: Option<u32>,
    /// True when the enable-call succeeded (or was already enabled). Enabling is
    /// a system-wide switch requiring elevation in some configurations — probe
    /// reports rather than forces.
    pub enable_call_succeeded: bool,
    pub notes: Vec<String>,
}

#[cfg(windows)]
pub fn probe_child_sessions() -> ChildSessionProbe {
    use windows::Win32::System::RemoteDesktop::{WTSEnableChildSessions, WTSIsChildSessionsEnabled};
    let mut notes = Vec::new();
    let enabled = unsafe {
        let mut flag = windows::core::BOOL(0);
        if WTSIsChildSessionsEnabled(&mut flag).as_bool() {
            flag.as_bool()
        } else {
            notes.push("WTSIsChildSessionsEnabled query failed — likely Home edition or restricted TermService".into());
            false
        }
    };
    let enable_ok = unsafe { WTSEnableChildSessions(true).as_bool() };
    if !enable_ok {
        notes.push("WTSEnableChildSessions(true) refused — elevation or SKU policy may be required".into());
    }
    let (edition, os_build) = read_edition();
    if let Some(ed) = &edition {
        if ed.to_lowercase().contains("home") {
            notes.push("Windows Home lacks multi-session TermService — child sessions unavailable on this SKU".into());
        }
    }
    ChildSessionProbe {
        child_sessions_enabled: enabled,
        edition,
        os_build,
        active_sessions: None,
        enable_call_succeeded: enable_ok,
        notes,
    }
}

#[cfg(windows)]
fn read_edition() -> (Option<String>, Option<String>) {
    use windows::Win32::System::Registry::{RegOpenKeyExW, RegQueryValueExW, HKEY_LOCAL_MACHINE, KEY_READ, REG_SZ};
    fn read_value(name: &str) -> Option<String> {
        let subkey: Vec<u16> = "SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\0".encode_utf16().collect();
        let value_name: Vec<u16> = format!("{name}\0").encode_utf16().collect();
        unsafe {
            let mut key = windows::Win32::System::Registry::HKEY::default();
            if RegOpenKeyExW(
                HKEY_LOCAL_MACHINE,
                windows::core::PCWSTR::from_raw(subkey.as_ptr()),
                Some(0),
                KEY_READ,
                &mut key,
            )
            .is_err()
            {
                return None;
            }
            let mut size = 0u32;
            let status = RegQueryValueExW(
                key,
                windows::core::PCWSTR::from_raw(value_name.as_ptr()),
                None,
                None,
                None,
                Some(&mut size),
            );
            if status.is_err() || size == 0 {
                let _ = windows::Win32::System::Registry::RegCloseKey(key);
                return None;
            }
            let mut buf = vec![0u8; size as usize];
            let mut reg_type = windows::Win32::System::Registry::REG_VALUE_TYPE(0);
            let status = RegQueryValueExW(
                key,
                windows::core::PCWSTR::from_raw(value_name.as_ptr()),
                None,
                Some(&mut reg_type),
                Some(buf.as_mut_ptr()),
                Some(&mut size),
            );
            let _ = windows::Win32::System::Registry::RegCloseKey(key);
            if status.is_err() || reg_type != REG_SZ {
                return None;
            }
            let wide: Vec<u16> = buf
                .chunks_exact(2)
                .take((size as usize) / 2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .take_while(|c| *c != 0)
                .collect();
            Some(String::from_utf16_lossy(&wide))
        }
    }
    (read_value("ProductName"), read_value("DisplayVersion").or_else(|| read_value("CurrentBuild")))
}

#[cfg(not(windows))]
pub fn probe_child_sessions() -> ChildSessionProbe {
    ChildSessionProbe {
        child_sessions_enabled: false,
        edition: None,
        os_build: None,
        active_sessions: None,
        enable_call_succeeded: false,
        notes: vec!["child sessions require Windows".into()],
    }
}
