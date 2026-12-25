//! Windows Child Session environment probe + capability routing contract (issue #90).
//!
//! Terminal Services child sessions give the SAME user a parallel kernel session
//! with its own WinSta0/cursor/focus — the zero-driver path to truly parallel
//! CUA. This module answers the environment questions the PoC needs before any
//! RDP loopback work: SKU support, policy status, current enablement.
//!
//! Probing is strictly read-only (issues #101/#115): `probe_child_sessions()` never
//! flips the machine-wide child-session switch. Changing it is a separate, explicit
//! `enable_child_sessions()` call that the runtime must opt into deliberately.
//!
//! `capability` is a classification, not a launch: `ready` only means the machine
//! reports child sessions enabled. This module never creates a child session and
//! never starts an RDP logon or WeChat. When child sessions are unavailable or not
//! enabled the structured fallback ladder is `main_session_uia` first, then the
//! pre-existing `interception.dll` backend as an explicit opt-in only. The
//! child-session route installs no third-party `.sys` driver.

use serde::{Deserialize, Serialize};

/// Minimum Windows build targeted by issue #90: Windows 10 (10240). Windows 8/8.1
/// exposed the WTS child-session API, but the PoC only claims the Windows 10/11
/// desktop surface and treats older builds as unsupported.
pub const MIN_CHILD_SESSION_BUILD: u32 = 10_240;

/// Windows edition family relevant to child-session capability (issue #90).
///
/// Only [`EditionFamily::Pro`], [`EditionFamily::Enterprise`],
/// [`EditionFamily::Workstation`] and [`EditionFamily::Education`] are on the
/// documented child-session SKU list. Server SKUs are left as `Unknown` because
/// this desktop PoC does not distinguish Server Core installation options.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EditionFamily {
    Pro,
    Enterprise,
    Workstation,
    Education,
    Home,
    Unknown,
}

/// Effective child-session capability reported by the probe (never a launch claim).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChildSessionCapability {
    /// Child sessions are reported enabled by the live probe. No session was launched.
    Ready,
    /// SKU/build looks supported but child sessions are disabled; explicit opt-in needed.
    ProbeOnly,
    /// SKU/build cannot be asserted to host child sessions; take a fallback route.
    Unsupported,
}

/// Tier-2 routing tiers for issue #90 (ordered fallback ladder).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChildSessionRouteTier {
    /// Parallel Terminal Services child session with its own input/cursor/focus.
    ChildSession,
    /// Default fallback: same-session UIA semantic actions (no focus theft).
    MainSessionUia,
    /// Optional explicit opt-in to the pre-existing interception.dll backend.
    InterceptionOptIn,
}

/// One entry of the ordered fallback ladder, always present in the probe JSON.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildSessionFallbackRoute {
    pub tier: ChildSessionRouteTier,
    /// True only when the runtime/user must explicitly opt in before use.
    pub opt_in: bool,
    pub reason: String,
}

/// Pure Tier-2 routing decision: the highest tier currently eligible.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildSessionRouteDecision {
    pub tier: ChildSessionRouteTier,
    pub reason: String,
}

/// Pure SKU/build/live-probe classification plus the structured fallback contract.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildSessionClassification {
    pub edition_family: EditionFamily,
    /// SKU-level heuristic: true only for Pro/Enterprise/Workstation/Education.
    /// Does not mean child sessions are enabled or that one has been launched.
    pub child_session_supported: bool,
    /// Whether the Windows build meets [`MIN_CHILD_SESSION_BUILD`]. Unknown build
    /// numbers do not block a supported SKU.
    pub build_supported: bool,
    pub capability: ChildSessionCapability,
    pub reason: String,
    pub next_action: Option<String>,
    /// Always `[main_session_uia, interception_opt_in]`, in that order.
    pub fallback: Vec<ChildSessionFallbackRoute>,
    /// The route the caller should take next (`child_session` only when ready).
    pub route: ChildSessionRouteDecision,
}

fn classify_edition_text(raw: &str) -> Option<EditionFamily> {
    let text = raw.trim().to_ascii_lowercase();
    if text.is_empty() {
        return None;
    }
    if text.contains("home") || text.starts_with("core") || text == "starter" {
        return Some(EditionFamily::Home);
    }
    if text.contains("workstation") {
        return Some(EditionFamily::Workstation);
    }
    if text.contains("education") {
        return Some(EditionFamily::Education);
    }
    if text.contains("enterprise") || text.contains("iot") {
        return Some(EditionFamily::Enterprise);
    }
    if text == "pro"
        || text == "pron"
        || text.starts_with("professional")
        || text.starts_with("windows 10 pro")
        || text.starts_with("windows 11 pro")
    {
        return Some(EditionFamily::Pro);
    }
    None
}

/// Classify a Windows edition from the registry `EditionID` and/or `ProductName`.
pub fn edition_family(edition_id: Option<&str>, edition: Option<&str>) -> EditionFamily {
    edition_id
        .and_then(classify_edition_text)
        .or_else(|| edition.and_then(classify_edition_text))
        .unwrap_or(EditionFamily::Unknown)
}

/// Ordered fallback ladder for issue #90. `main_session_uia` is the default;
/// `interception_opt_in` is the pre-existing optional backend and is never
/// auto-enabled. Neither route installs a third-party `.sys` for child sessions.
pub fn child_session_fallback_routes() -> Vec<ChildSessionFallbackRoute> {
    vec![
        ChildSessionFallbackRoute {
            tier: ChildSessionRouteTier::MainSessionUia,
            opt_in: false,
            reason: "Default fallback: same-session UIA semantic actions (InvokePattern/ValuePattern/SelectionItemPattern) work while a target window is occluded when it exposes accessibility patterns, without focus theft.".into(),
        },
        ChildSessionFallbackRoute {
            tier: ChildSessionRouteTier::InterceptionOptIn,
            opt_in: true,
            reason: "Optional explicit opt-in only: the pre-existing interception.dll backend (dynamic load) for self-drawn clients. Never auto-enabled and not part of the child-session path; it keeps that backend's existing driver contract. The child-session route itself loads no third-party .sys.".into(),
        },
    ]
}

/// Pure classifier for issue #90. `child_sessions_enabled` is the live
/// `WTSIsChildSessionsEnabled` reading and wins over the SKU/build heuristic when
/// it is `true` (a Home SKU has been observed reporting enabled).
pub fn classify_child_sessions(
    edition_id: Option<&str>,
    edition: Option<&str>,
    build_number: Option<u32>,
    child_sessions_enabled: bool,
) -> ChildSessionClassification {
    let family = edition_family(edition_id, edition);
    let child_session_supported = matches!(
        family,
        EditionFamily::Pro
            | EditionFamily::Enterprise
            | EditionFamily::Workstation
            | EditionFamily::Education
    );
    let build_supported = build_number.map_or(true, |build| build >= MIN_CHILD_SESSION_BUILD);

    let (capability, reason) = if child_sessions_enabled {
        let reason = if child_session_supported && build_supported {
            "WTSIsChildSessionsEnabled reports child sessions enabled; capability only — no session has been launched by this probe".to_string()
        } else {
            format!(
                "WTSIsChildSessionsEnabled reports child sessions enabled even though the SKU/build heuristic disagrees (editionFamily={family:?}, childSessionSupported={child_session_supported}, buildSupported={build_supported}); the live probe is authoritative for this machine and capability is ready (no session has been launched)"
            )
        };
        (ChildSessionCapability::Ready, reason)
    } else if !child_session_supported {
        let reason = match family {
            EditionFamily::Home => format!(
                "Windows Home edition (EditionID/edition: {}) is not on the documented child-session SKU list (issue #90), so the SKU heuristic classifies child sessions as unsupported. Graceful fallback: main_session_uia first, optional interception.dll only by explicit opt-in",
                edition_id.or(edition).unwrap_or("unknown")
            ),
            _ => format!(
                "Windows edition family is unknown (EditionID/edition: {}); child_session_supported is false by conservative default. Graceful fallback: main_session_uia first, optional interception.dll only by explicit opt-in",
                edition_id.or(edition).unwrap_or("unknown")
            ),
        };
        (ChildSessionCapability::Unsupported, reason)
    } else if !build_supported {
        (
            ChildSessionCapability::Unsupported,
            format!(
                "Windows build {} is below the minimum child-session build {} targeted by issue #90 (Windows 10+); child sessions are unsupported on this build. Fall back to main_session_uia",
                build_number.unwrap_or(0),
                MIN_CHILD_SESSION_BUILD
            ),
        )
    } else {
        (
            ChildSessionCapability::ProbeOnly,
            "The Windows SKU supports child sessions but WTSIsChildSessionsEnabled reports them disabled; enable_child_sessions() requires an explicit opt-in. This probe never enables or launches a session; use main_session_uia until then".to_string(),
        )
    };

    let next_action = match capability {
        ChildSessionCapability::Ready => Some(
            "Child-session capability reports enabled. Launching a child session/RDP logon is a separate explicit step and is not performed by this probe."
                .to_string(),
        ),
        ChildSessionCapability::ProbeOnly => Some(
            "Only after explicit user opt-in: call enable_child_sessions(), re-probe, then use the child-session launch path (not part of this probe). Until then use main_session_uia."
                .to_string(),
        ),
        ChildSessionCapability::Unsupported => Some(
            "Use the main_session_uia fallback; interception.dll remains an explicit opt-in only.".to_string(),
        ),
    };

    let route = match capability {
        ChildSessionCapability::Ready => ChildSessionRouteDecision {
            tier: ChildSessionRouteTier::ChildSession,
            reason: "child sessions are reported enabled; the child_session tier is eligible (no session has been launched by this probe)".to_string(),
        },
        _ => ChildSessionRouteDecision {
            tier: ChildSessionRouteTier::MainSessionUia,
            reason: reason.clone(),
        },
    };

    ChildSessionClassification {
        edition_family: family,
        child_session_supported,
        build_supported,
        capability,
        reason,
        next_action,
        fallback: child_session_fallback_routes(),
        route,
    }
}

/// Pure Tier-2 route classifier (convenience wrapper around [`classify_child_sessions`]).
pub fn decide_child_session_route(
    edition_id: Option<&str>,
    edition: Option<&str>,
    build_number: Option<u32>,
    child_sessions_enabled: bool,
) -> ChildSessionRouteDecision {
    classify_child_sessions(edition_id, edition, build_number, child_sessions_enabled).route
}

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
    /// SKU/build classification, structured fallback ladder and next action.
    /// Flattened on the wire: `editionFamily`, `capability`, `fallback`,
    /// `nextAction` and `route` appear at the top level of the probe JSON.
    #[serde(flatten)]
    pub classification: ChildSessionClassification,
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
    let classification = classify_child_sessions(
        identity.edition_id.as_deref(),
        identity.edition.as_deref(),
        identity.build_number,
        enabled,
    );
    ChildSessionProbe {
        child_sessions_enabled: enabled,
        edition: identity.edition,
        os_build: identity.os_build,
        active_sessions,
        // The probe never enables child sessions; false means "no enable call was made".
        enable_call_succeeded: false,
        notes,
        classification,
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
    let reason = "Child sessions require Windows; this host does not provide the Terminal Services child-session API".to_string();
    let classification = ChildSessionClassification {
        edition_family: EditionFamily::Unknown,
        child_session_supported: false,
        build_supported: false,
        capability: ChildSessionCapability::Unsupported,
        route: ChildSessionRouteDecision {
            tier: ChildSessionRouteTier::MainSessionUia,
            reason: reason.clone(),
        },
        reason,
        next_action: Some(
            "Use the host platform's native accessibility route; child sessions are unavailable on this platform."
                .to_string(),
        ),
        fallback: child_session_fallback_routes(),
    };
    ChildSessionProbe {
        child_sessions_enabled: false,
        edition: None,
        os_build: None,
        active_sessions: None,
        enable_call_succeeded: false,
        notes: vec!["child sessions require Windows".into()],
        classification,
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

#[cfg(test)]
mod classification_tests {
    use super::*;

    #[test]
    fn edition_family_covers_supported_skus_and_home() {
        assert_eq!(edition_family(Some("Professional"), None), EditionFamily::Pro);
        assert_eq!(edition_family(Some("ProfessionalN"), None), EditionFamily::Pro);
        assert_eq!(
            edition_family(Some("ProfessionalWorkstation"), None),
            EditionFamily::Workstation
        );
        assert_eq!(edition_family(Some("Enterprise"), None), EditionFamily::Enterprise);
        assert_eq!(edition_family(Some("EnterpriseS"), None), EditionFamily::Enterprise);
        assert_eq!(edition_family(Some("Education"), None), EditionFamily::Education);
        assert_eq!(
            edition_family(Some("ProfessionalEducation"), None),
            EditionFamily::Education
        );
        assert_eq!(edition_family(Some("Core"), None), EditionFamily::Home);
        assert_eq!(edition_family(Some("CoreCountrySpecific"), None), EditionFamily::Home);
        assert_eq!(edition_family(Some("CoreSingleLanguage"), None), EditionFamily::Home);
        assert_eq!(edition_family(None, Some("Windows 11 Home")), EditionFamily::Home);
        assert_eq!(edition_family(None, Some("Windows 11 Pro")), EditionFamily::Pro);
        assert_eq!(
            edition_family(None, Some("Windows 11 Pro for Workstations")),
            EditionFamily::Workstation
        );
        assert_eq!(
            edition_family(None, Some("Windows 10 Education")),
            EditionFamily::Education
        );
        assert_eq!(edition_family(Some("ServerStandard"), None), EditionFamily::Unknown);
        assert_eq!(edition_family(None, None), EditionFamily::Unknown);
    }

    #[test]
    fn home_is_unsupported_with_structured_fallback_contract() {
        let c = classify_child_sessions(Some("Core"), Some("Windows 11 Home"), Some(22_631), false);
        assert_eq!(c.edition_family, EditionFamily::Home);
        assert!(!c.child_session_supported);
        assert_eq!(c.capability, ChildSessionCapability::Unsupported);
        assert!(c.reason.to_lowercase().contains("home"));
        assert_eq!(c.route.tier, ChildSessionRouteTier::MainSessionUia);
        assert_eq!(c.fallback.len(), 2);
        assert_eq!(c.fallback[0].tier, ChildSessionRouteTier::MainSessionUia);
        assert!(!c.fallback[0].opt_in);
        assert_eq!(c.fallback[1].tier, ChildSessionRouteTier::InterceptionOptIn);
        assert!(c.fallback[1].opt_in);
        assert!(c.next_action.is_some());

        let wire = serde_json::to_value(&c).unwrap();
        assert_eq!(wire["capability"], "unsupported");
        assert_eq!(wire["editionFamily"], "home");
        assert_eq!(wire["fallback"][0]["tier"], "main_session_uia");
        assert_eq!(wire["fallback"][1]["tier"], "interception_opt_in");
        assert_eq!(wire["fallback"][1]["optIn"], true);
        assert_eq!(wire["route"]["tier"], "main_session_uia");
    }

    #[test]
    fn supported_skus_are_probe_only_until_enabled() {
        for (edition_id, expected) in [
            ("Professional", EditionFamily::Pro),
            ("Enterprise", EditionFamily::Enterprise),
            ("ProfessionalWorkstation", EditionFamily::Workstation),
            ("Education", EditionFamily::Education),
        ] {
            let off = classify_child_sessions(Some(edition_id), None, Some(22_631), false);
            assert_eq!(off.edition_family, expected);
            assert!(off.child_session_supported);
            assert!(off.build_supported);
            assert_eq!(off.capability, ChildSessionCapability::ProbeOnly);
            assert_eq!(off.route.tier, ChildSessionRouteTier::MainSessionUia);

            let on = classify_child_sessions(Some(edition_id), None, Some(22_631), true);
            assert_eq!(on.capability, ChildSessionCapability::Ready);
            assert_eq!(on.route.tier, ChildSessionRouteTier::ChildSession);
            assert!(on
                .next_action
                .as_deref()
                .is_some_and(|text| text.contains("not performed by this probe")));
            assert!(on.reason.contains("no session has been launched"));
        }
    }

    #[test]
    fn unknown_sku_is_unsupported_by_conservative_default() {
        let c = classify_child_sessions(None, None, Some(22_631), false);
        assert_eq!(c.edition_family, EditionFamily::Unknown);
        assert!(!c.child_session_supported);
        assert_eq!(c.capability, ChildSessionCapability::Unsupported);
        assert!(c.reason.contains("unknown"));
        assert_eq!(c.route.tier, ChildSessionRouteTier::MainSessionUia);
        assert_eq!(c.fallback.len(), 2);

        let s = classify_child_sessions(Some("ServerStandard"), None, Some(20_348), false);
        assert_eq!(s.edition_family, EditionFamily::Unknown);
        assert_eq!(s.capability, ChildSessionCapability::Unsupported);
    }

    #[test]
    fn build_version_gates_child_session_capability() {
        let old = classify_child_sessions(
            Some("Professional"),
            None,
            Some(MIN_CHILD_SESSION_BUILD - 1),
            false,
        );
        assert!(!old.build_supported);
        assert!(old.child_session_supported);
        assert_eq!(old.capability, ChildSessionCapability::Unsupported);
        assert!(old.reason.contains("build"));
        assert_eq!(old.route.tier, ChildSessionRouteTier::MainSessionUia);

        let floor = classify_child_sessions(Some("Professional"), None, Some(MIN_CHILD_SESSION_BUILD), false);
        assert!(floor.build_supported);
        assert_eq!(floor.capability, ChildSessionCapability::ProbeOnly);

        let win10 = classify_child_sessions(Some("Enterprise"), None, Some(19_045), false);
        assert_eq!(win10.capability, ChildSessionCapability::ProbeOnly);

        let win11 = classify_child_sessions(Some("Education"), None, Some(22_631), false);
        assert_eq!(win11.capability, ChildSessionCapability::ProbeOnly);

        // Unknown build numbers do not block a supported SKU.
        let unknown_build = classify_child_sessions(Some("Professional"), None, None, false);
        assert!(unknown_build.build_supported);
        assert_eq!(unknown_build.capability, ChildSessionCapability::ProbeOnly);
    }

    #[test]
    fn live_enabled_probe_wins_over_sku_heuristic() {
        // Windows 10 Home China here reports WTSIsChildSessionsEnabled == true; the
        // live API reading is more authoritative than the documented SKU heuristic.
        let c = classify_child_sessions(
            Some("CoreCountrySpecific"),
            Some("Windows 10 Home China"),
            Some(26_300),
            true,
        );
        assert_eq!(c.edition_family, EditionFamily::Home);
        assert!(!c.child_session_supported);
        assert_eq!(c.capability, ChildSessionCapability::Ready);
        assert_eq!(c.route.tier, ChildSessionRouteTier::ChildSession);
        assert!(c.reason.contains("WTSIsChildSessionsEnabled"));
        assert!(c.reason.contains("no session has been launched"));
    }

    #[test]
    fn route_classifier_matches_capability() {
        let off = decide_child_session_route(Some("Professional"), None, Some(22_631), false);
        assert_eq!(off.tier, ChildSessionRouteTier::MainSessionUia);
        assert!(!off.reason.is_empty());
        let on = decide_child_session_route(Some("Professional"), None, Some(22_631), true);
        assert_eq!(on.tier, ChildSessionRouteTier::ChildSession);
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

    #[test]
    fn probe_json_carries_classification_fields() {
        let probe = probe_child_sessions();
        let wire = serde_json::to_value(&probe).unwrap();
        assert!(wire.get("capability").is_some());
        assert!(wire.get("editionFamily").is_some());
        assert!(wire.get("nextAction").is_some());
        assert_eq!(wire["fallback"].as_array().map(|a| a.len()), Some(2));
        assert_eq!(wire["fallback"][0]["tier"], "main_session_uia");
        assert_eq!(wire["fallback"][1]["tier"], "interception_opt_in");
        assert_eq!(
            probe.classification.capability == ChildSessionCapability::Ready,
            probe.child_sessions_enabled
        );
    }
}
