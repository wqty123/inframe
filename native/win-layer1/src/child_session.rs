//! Windows Child Session environment probe (issue #90 phase-1 PoC).
//!
//! Terminal Services child sessions give the SAME user a parallel kernel session
//! with its own WinSta0/cursor/focus — the zero-driver path to truly parallel
//! CUA. This module answers the environment questions the PoC needs before any
//! RDP loopback work: SKU support, policy status, current enablement.
//!
//! Probing is strictly read-only (issues #101/#115): `probe_child_sessions()` never
//! flips the machine-wide child-session switch. Changing it is a separate, explicit
//! `enable_child_sessions()` call that the runtime must opt into deliberately.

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
    /// Always false from the read-only probe. Retained for wire compatibility; call
    /// [`enable_child_sessions`] to change the setting explicitly.
    pub enable_call_succeeded: bool,
    pub notes: Vec<String>,
}

/// Result of the explicit write operation [`enable_child_sessions`].
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildSessionEnableResult {
    /// Whether child sessions are enabled after the call.
    pub child_sessions_enabled: bool,
    /// Whether `WTSEnableChildSessions(true)` itself succeeded.
    pub call_succeeded: bool,
    pub notes: Vec<String>,
}

/// Read-only environment probe. NEVER calls `WTSEnableChildSessions` (issue #101/#115):
/// a status query must not mutate a machine-wide Terminal Services policy.
#[cfg(windows)]
pub fn probe_child_sessions() -> ChildSessionProbe {
    use windows::Win32::System::RemoteDesktop::WTSIsChildSessionsEnabled;
    let mut notes = Vec::new();
    let enabled = unsafe {
        let mut flag = windows::core::BOOL(0);
        if WTSIsChildSessionsEnabled(&mut flag).as_bool() {
            flag.as_bool()
        } else {
            notes.push(
                "WTSIsChildSessionsEnabled query failed — likely Home edition or restricted TermService"
                    .into(),
            );
            false
        }
    };
    let active_sessions = active_session_count();
    if active_sessions.is_none() {
        notes.push("WTSEnumerateSessionsW failed — active session count unavailable".into());
    }
    let identity = read_windows_identity();
    if identity.is_win11 {
        notes.push(format!(
            "Windows 11 detected (CurrentBuildNumber {} >= 22000, EditionID {})",
            identity
                .build_number
                .map(|b| b.to_string())
                .unwrap_or_else(|| "?".into()),
            identity.edition_id.as_deref().unwrap_or("unknown")
        ));
    }
    if identity.is_home {
        notes.push(
            "Windows Home lacks multi-session TermService — child sessions unavailable on this SKU"
                .into(),
        );
    }
    ChildSessionProbe {
        child_sessions_enabled: enabled,
        edition: identity.edition,
        os_build: identity.os_build,
        active_sessions,
        // The probe never enables child sessions; false means "no enable call was made".
        enable_call_succeeded: false,
        notes,
    }
}

/// Explicit write operation (issue #101/#115): enables Terminal Services child
/// sessions machine-wide. Requires elevation in many configurations — only the
/// runtime's explicit opt-in path should call this, never a status probe.
#[cfg(windows)]
pub fn enable_child_sessions() -> ChildSessionEnableResult {
    use windows::Win32::System::RemoteDesktop::{WTSEnableChildSessions, WTSIsChildSessionsEnabled};
    let mut notes = Vec::new();
    let call_succeeded = unsafe { WTSEnableChildSessions(true).as_bool() };
    if !call_succeeded {
        notes.push(
            "WTSEnableChildSessions(true) refused — elevation or SKU policy may be required".into(),
        );
    }
    let enabled = unsafe {
        let mut flag = windows::core::BOOL(0);
        if WTSIsChildSessionsEnabled(&mut flag).as_bool() {
            flag.as_bool()
        } else {
            notes.push("WTSIsChildSessionsEnabled query failed after enable".into());
            false
        }
    };
    ChildSessionEnableResult {
        child_sessions_enabled: enabled,
        call_succeeded,
        notes,
    }
}

#[cfg(windows)]
fn active_session_count() -> Option<u32> {
    use windows::Win32::System::RemoteDesktop::{
        WTSEnumerateSessionsW, WTSFreeMemory, WTSActive, WTS_CURRENT_SERVER_HANDLE, WTS_SESSION_INFOW,
    };
    unsafe {
        let mut sessions: *mut WTS_SESSION_INFOW = std::ptr::null_mut();
        let mut count = 0u32;
        WTSEnumerateSessionsW(
            Some(WTS_CURRENT_SERVER_HANDLE),
            0,
            1,
            &mut sessions,
            &mut count,
        )
        .ok()?;
        let slice = if sessions.is_null() {
            &[][..]
        } else {
            std::slice::from_raw_parts(sessions, count as usize)
        };
        let active = slice
            .iter()
            .filter(|session| session.State == WTSActive)
            .count() as u32;
        if !sessions.is_null() {
            WTSFreeMemory(sessions as *mut core::ffi::c_void);
        }
        Some(active)
    }
}

#[cfg(windows)]
struct WindowsIdentity {
    edition: Option<String>,
    edition_id: Option<String>,
    os_build: Option<String>,
    build_number: Option<u32>,
    is_win11: bool,
    is_home: bool,
}

#[cfg(windows)]
fn read_windows_identity() -> WindowsIdentity {
    fn read_value(name: &str) -> Option<String> {
        use windows::Win32::System::Registry::{
            RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_LOCAL_MACHINE, KEY_READ,
            REG_SZ, REG_VALUE_TYPE,
        };
        let subkey: Vec<u16> = "SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\0"
            .encode_utf16()
            .collect();
        let value_name: Vec<u16> = format!("{name}\0").encode_utf16().collect();
        unsafe {
            let mut key = HKEY::default();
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
                let _ = RegCloseKey(key);
                return None;
            }
            let mut buf = vec![0u8; size as usize];
            let mut reg_type = REG_VALUE_TYPE(0);
            let status = RegQueryValueExW(
                key,
                windows::core::PCWSTR::from_raw(value_name.as_ptr()),
                None,
                Some(&mut reg_type),
                Some(buf.as_mut_ptr()),
                Some(&mut size),
            );
            let _ = RegCloseKey(key);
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

    let product_name = read_value("ProductName");
    let edition_id = read_value("EditionID");
    let build_raw = read_value("CurrentBuildNumber");
    let display_version = read_value("DisplayVersion");
    let build_number = build_raw
        .as_deref()
        .and_then(|value| value.trim().parse::<u32>().ok());
    // Windows 11 identification (issue #101/#115): ProductName still says "Windows 10"
    // on Windows 11; the authoritative signals are CurrentBuildNumber >= 22000 and
    // EditionID (Home == "Core").
    let is_win11 = build_number.is_some_and(|build| build >= 22_000);
    let edition = match product_name {
        Some(name) if is_win11 && name.contains("Windows 10") => {
            Some(name.replacen("Windows 10", "Windows 11", 1))
        }
        Some(name) => Some(name),
        None => edition_id.clone(),
    };
    let is_home = edition_id.as_deref().is_some_and(|id| {
        id.eq_ignore_ascii_case("Core") || id.to_ascii_lowercase().contains("home")
    }) || edition
        .as_deref()
        .is_some_and(|name| name.to_ascii_lowercase().contains("home"));
    WindowsIdentity {
        edition,
        edition_id,
        os_build: build_raw.or(display_version),
        build_number,
        is_win11,
        is_home,
    }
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

#[cfg(not(windows))]
pub fn enable_child_sessions() -> ChildSessionEnableResult {
    ChildSessionEnableResult {
        child_sessions_enabled: false,
        call_succeeded: false,
        notes: vec!["child sessions require Windows".into()],
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn probe_is_read_only_and_fills_active_sessions() {
        // Read-only contract: probing must never change the machine-wide switch.
        let before = unsafe {
            let mut flag = windows::core::BOOL(0);
            let _ = windows::Win32::System::RemoteDesktop::WTSIsChildSessionsEnabled(&mut flag);
            flag.as_bool()
        };
        let probe = probe_child_sessions();
        let after = unsafe {
            let mut flag = windows::core::BOOL(0);
            let _ = windows::Win32::System::RemoteDesktop::WTSIsChildSessionsEnabled(&mut flag);
            flag.as_bool()
        };
        assert_eq!(before, after, "probe must not enable child sessions");
        assert!(!probe.enable_call_succeeded);
        assert!(probe.active_sessions.is_some(), "WTSEnumerateSessionsW should report sessions");
        assert!(probe.os_build.is_some(), "CurrentBuildNumber should be readable");
    }
}
