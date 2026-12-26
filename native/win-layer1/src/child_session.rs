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

    let (capability, reason) = if !build_supported {
        // Hard floor: the documented minimum build is not a heuristic, so a live
        // "enabled" reading cannot override a build that cannot host the API.
        (
            ChildSessionCapability::Unsupported,
            format!(
                "Windows build {} is below the minimum child-session build {} targeted by issue #90 (Windows 10+); child sessions are unsupported on this build. Fall back to main_session_uia",
                build_number.unwrap_or(0),
                MIN_CHILD_SESSION_BUILD
            ),
        )
    } else if child_sessions_enabled {
        let reason = if child_session_supported {
            "WTSIsChildSessionsEnabled reports child sessions enabled; capability only — no session has been launched by this probe".to_string()
        } else {
            format!(
                "WTSIsChildSessionsEnabled reports child sessions enabled even though the SKU heuristic disagrees (editionFamily={family:?}, childSessionSupported={child_session_supported}); the live probe is authoritative for this machine and capability is ready (no session has been launched)"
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
    let identity = cached_windows_identity();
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
        edition: identity.edition.clone(),
        os_build: identity.os_build.clone(),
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

/// Process-lifetime cache for the Windows edition/build identity (Proposal 54).
///
/// The read-only probe used to reopen `HKLM\...\CurrentVersion` and parse four
/// registry values on every call. Edition/build identity is constant for the
/// lifetime of this process, so the first read is stored in a `OnceLock` and
/// reused. [`read_windows_identity`] stays the only registry accessor.
#[cfg(windows)]
static WINDOWS_IDENTITY_CACHE: std::sync::OnceLock<WindowsIdentity> = std::sync::OnceLock::new();

/// Cached registry identity used by [`probe_child_sessions`].
#[cfg(windows)]
fn cached_windows_identity() -> &'static WindowsIdentity {
    windows_identity_from_cache(&WINDOWS_IDENTITY_CACHE, read_windows_identity)
}

/// `OnceLock` seam: the loader runs exactly once even under racing callers.
#[cfg(windows)]
fn windows_identity_from_cache(
    cache: &std::sync::OnceLock<WindowsIdentity>,
    loader: impl FnOnce() -> WindowsIdentity,
) -> &WindowsIdentity {
    cache.get_or_init(loader)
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

        // A live "enabled" reading cannot override the hard build floor.
        let enabled_old = classify_child_sessions(
            Some("Professional"),
            None,
            Some(MIN_CHILD_SESSION_BUILD - 1),
            true,
        );
        assert_eq!(enabled_old.capability, ChildSessionCapability::Unsupported);
        assert_eq!(enabled_old.route.tier, ChildSessionRouteTier::MainSessionUia);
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

    #[test]
    fn registry_identity_cache_loads_once_and_is_shared() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::OnceLock;

        let cache: OnceLock<WindowsIdentity> = OnceLock::new();
        let loads = AtomicUsize::new(0);
        let loader = || {
            loads.fetch_add(1, Ordering::SeqCst);
            WindowsIdentity {
                edition: Some("Windows 11 Pro".into()),
                edition_id: Some("Professional".into()),
                os_build: Some("22631".into()),
                build_number: Some(22_631),
                is_win11: true,
                is_home: false,
            }
        };

        let first = windows_identity_from_cache(&cache, loader);
        let second = windows_identity_from_cache(&cache, loader);
        assert_eq!(loads.load(Ordering::SeqCst), 1, "registry loader must run once");
        assert!(std::ptr::eq(first, second), "cache must return the same allocation");
        assert_eq!(first.edition_id.as_deref(), Some("Professional"));

        // The production singleton is initialized once and shared by every probe.
        let cached_a = cached_windows_identity();
        let cached_b = cached_windows_identity();
        assert!(std::ptr::eq(cached_a, cached_b));
        assert!(cached_a.os_build.is_some());
    }

    #[test]
    fn registry_identity_cache_initializes_once_under_thread_races() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{Barrier, OnceLock};

        let cache: OnceLock<WindowsIdentity> = OnceLock::new();
        let loads = AtomicUsize::new(0);
        let barrier = Barrier::new(8);
        std::thread::scope(|scope| {
            let handles: Vec<_> = (0..8)
                .map(|_| {
                    scope.spawn(|| {
                        barrier.wait();
                        windows_identity_from_cache(&cache, || {
                            loads.fetch_add(1, Ordering::SeqCst);
                            WindowsIdentity {
                                edition: Some("Windows 11 Pro".into()),
                                edition_id: Some("Professional".into()),
                                os_build: Some("22631".into()),
                                build_number: Some(22_631),
                                is_win11: true,
                                is_home: false,
                            }
                        })
                        .edition_id
                        .clone()
                    })
                })
                .collect();
            for handle in handles {
                assert_eq!(handle.join().unwrap().as_deref(), Some("Professional"));
            }
        });
        assert_eq!(loads.load(Ordering::SeqCst), 1);
    }
}

/// Controlled hidden isolated desktop (issue #134 proposal 7 Track B / #90).
///
/// Deliberately separate from [`super::probe_child_sessions`] (which stays a
/// read-only Terminal Services probe). This creates a desktop object in the
/// current window station with `CreateDesktopW`, enumerates its top-level windows
/// with `EnumDesktopWindows`, and closes the handle exactly once through RAII.
///
/// Safety/UX contract:
/// * The desktop is **hidden**: this module never calls `SwitchDesktop`,
///   `SetThreadDesktop`, `SetForegroundWindow`, `SetCursorPos`, or any input API.
///   Creating and enumerating it cannot move the main desktop's focus or cursor.
/// * `HIDDEN_DESKTOP_ACCESS` is `DESKTOP_READOBJECTS | DESKTOP_CREATEWINDOW |
///   DESKTOP_ENUMERATE` (on this host, `CreateDesktopW` returned
///   ERROR_NOT_ENOUGH_MEMORY without `DESKTOP_CREATEWINDOW`).
///   `DESKTOP_SWITCHDESKTOP` and write/input object rights are never requested.
///   The handle is private and no window-creation or activation API is exposed.
/// * Callers may only enumerate/read. There is no way to activate the desktop.
pub mod hidden_desktop {
    use serde::{Deserialize, Serialize};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    /// Prefix for process-unique generated hidden desktop names.
    pub const HIDDEN_DESKTOP_NAME_PREFIX: &str = "InframeAgentDesktop";

    /// Maximum accepted desktop-name length in UTF-16 code units.
    pub const MAX_HIDDEN_DESKTOP_NAME_CHARS: usize = 128;

    /// Access mask requested from `CreateDesktopW`: `DESKTOP_READOBJECTS` (0x0001),
    /// `DESKTOP_CREATEWINDOW` (0x0002) and `DESKTOP_ENUMERATE` (0x0040).
    /// On this host, CreateDesktopW returned ERROR_NOT_ENOUGH_MEMORY for
    /// 0x0001|0x0040 and succeeded once DESKTOP_CREATEWINDOW was added. The
    /// handle stays private and this module never creates windows.
    /// `DESKTOP_SWITCHDESKTOP` (0x0100) and `DESKTOP_WRITEOBJECTS` are absent.
    pub const HIDDEN_DESKTOP_ACCESS: u32 = 0x0001 | 0x0002 | 0x0040;

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum HiddenDesktopErrorCode {
        InvalidName,
        CreateFailed,
        EnumerationFailed,
        Closed,
        Unsupported,
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct HiddenDesktopError {
        pub code: HiddenDesktopErrorCode,
        pub message: String,
    }

    impl HiddenDesktopError {
        fn new(code: HiddenDesktopErrorCode, message: impl Into<String>) -> Self {
            Self {
                code,
                message: message.into(),
            }
        }

        fn closed(name: &str) -> Self {
            Self::new(
                HiddenDesktopErrorCode::Closed,
                format!("hidden desktop {name:?} has been closed"),
            )
        }
    }

    impl std::fmt::Display for HiddenDesktopError {
        fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(formatter, "{:?}: {}", self.code, self.message)
        }
    }

    impl std::error::Error for HiddenDesktopError {}

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum HiddenDesktopState {
        /// The desktop handle is alive and can be enumerated.
        Open,
        /// The handle was closed (explicitly or by Drop); close is idempotent.
        Closed,
    }

    impl HiddenDesktopState {
        /// Pure RAII transition: returns the next state and whether this call
        /// performed the single open -> closed transition.
        fn closed_once(self) -> (Self, bool) {
            match self {
                Self::Open => (Self::Closed, true),
                Self::Closed => (Self::Closed, false),
            }
        }
    }

    /// One top-level window observed by `EnumDesktopWindows` on the hidden desktop.
    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct HiddenDesktopWindow {
        pub hwnd: isize,
        pub title: String,
        pub class_name: String,
        pub visible: bool,
        pub process_id: u32,
    }

    /// Safe, serializable status: never includes a raw handle.
    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct HiddenDesktopStatus {
        pub name: String,
        pub state: HiddenDesktopState,
        pub window_count: Option<usize>,
        pub error: Option<String>,
    }

    /// Structured result of [`probe_hidden_desktop_capability`]. A host without
    /// an interactive window station reports `available: false` with a reason.
    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct HiddenDesktopCapability {
        /// True only when create + enumerate + close all succeeded.
        pub available: bool,
        pub name: Option<String>,
        pub window_count: Option<usize>,
        pub error_code: Option<HiddenDesktopErrorCode>,
        pub reason: Option<String>,
        /// True when no handle was left open by the probe (also true on skip).
        pub closed_after_probe: bool,
    }

    /// Validate a hidden desktop object name before passing it to `CreateDesktopW`.
    pub fn validate_hidden_desktop_name(name: &str) -> Result<(), HiddenDesktopError> {
        if name.is_empty() {
            return Err(HiddenDesktopError::new(
                HiddenDesktopErrorCode::InvalidName,
                "hidden desktop name must not be empty",
            ));
        }
        if name.encode_utf16().count() > MAX_HIDDEN_DESKTOP_NAME_CHARS {
            return Err(HiddenDesktopError::new(
                HiddenDesktopErrorCode::InvalidName,
                format!("hidden desktop name exceeds {MAX_HIDDEN_DESKTOP_NAME_CHARS} UTF-16 code units"),
            ));
        }
        if name.contains('\\') || name.contains('/') {
            return Err(HiddenDesktopError::new(
                HiddenDesktopErrorCode::InvalidName,
                "hidden desktop name must not contain path separators",
            ));
        }
        if name.chars().any(|ch| ch.is_control()) {
            return Err(HiddenDesktopError::new(
                HiddenDesktopErrorCode::InvalidName,
                "hidden desktop name must not contain control characters",
            ));
        }
        if name != name.trim() || name == "." || name == ".." {
            return Err(HiddenDesktopError::new(
                HiddenDesktopErrorCode::InvalidName,
                "hidden desktop name must be a non-special, trimmed object name",
            ));
        }
        Ok(())
    }

    static NEXT_HIDDEN_DESKTOP_NAME: AtomicU64 = AtomicU64::new(0);

    /// A process-unique, validated desktop name below the 128-character limit.
    pub fn hidden_desktop_name() -> String {
        let sequence = NEXT_HIDDEN_DESKTOP_NAME.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos() as u64)
            .unwrap_or(0);
        format!(
            "{HIDDEN_DESKTOP_NAME_PREFIX}-{}-{nanos:x}-{sequence}",
            std::process::id()
        )
    }

    /// RAII guard for one hidden isolated desktop. `Drop` closes its handle.
    pub struct HiddenDesktop {
        name: String,
        state: HiddenDesktopState,
        handle: Option<usize>,
    }

    impl HiddenDesktop {
        /// Create and own a hidden desktop with a validated object name.
        pub fn create(name: &str) -> Result<Self, HiddenDesktopError> {
            validate_hidden_desktop_name(name)?;
            let handle = create_platform_desktop(name)?;
            Ok(Self {
                name: name.to_string(),
                state: HiddenDesktopState::Open,
                handle: Some(handle),
            })
        }

        /// Create a hidden desktop with a process-unique safe name.
        pub fn create_default() -> Result<Self, HiddenDesktopError> {
            Self::create(&hidden_desktop_name())
        }

        pub fn name(&self) -> &str {
            &self.name
        }

        pub fn state(&self) -> HiddenDesktopState {
            self.state
        }

        pub fn is_open(&self) -> bool {
            self.state == HiddenDesktopState::Open
        }

        /// Read-only enumeration of top-level windows on this hidden desktop.
        pub fn enumerate_windows(&self) -> Result<Vec<HiddenDesktopWindow>, HiddenDesktopError> {
            if self.state != HiddenDesktopState::Open {
                return Err(HiddenDesktopError::closed(&self.name));
            }
            let handle = self
                .handle
                .ok_or_else(|| HiddenDesktopError::closed(&self.name))?;
            enumerate_platform_desktop(handle)
        }

        /// Count top-level windows on this hidden desktop without allocating a
        /// descriptor per window (Proposal 54). [`Self::status`] uses this path.
        pub fn window_count(&self) -> Result<usize, HiddenDesktopError> {
            if self.state != HiddenDesktopState::Open {
                return Err(HiddenDesktopError::closed(&self.name));
            }
            let handle = self
                .handle
                .ok_or_else(|| HiddenDesktopError::closed(&self.name))?;
            count_platform_desktop(handle)
        }

        /// Safe, serializable status: counts only, never a raw handle.
        pub fn status(&self) -> HiddenDesktopStatus {
            match self.state {
                HiddenDesktopState::Closed => HiddenDesktopStatus {
                    name: self.name.clone(),
                    state: HiddenDesktopState::Closed,
                    window_count: None,
                    error: Some("hidden desktop is closed".to_string()),
                },
                HiddenDesktopState::Open => match self.window_count() {
                    Ok(window_count) => HiddenDesktopStatus {
                        name: self.name.clone(),
                        state: HiddenDesktopState::Open,
                        window_count: Some(window_count),
                        error: None,
                    },
                    Err(error) => HiddenDesktopStatus {
                        name: self.name.clone(),
                        state: HiddenDesktopState::Open,
                        window_count: None,
                        error: Some(error.message),
                    },
                },
            }
        }

        /// Idempotent open -> closed transition. The first call closes the handle;
        /// later calls and Drop are no-ops. Never switches or activates the desktop.
        pub fn close(&mut self) -> bool {
            let (next, did_close) = self.state.closed_once();
            self.state = next;
            if did_close {
                if let Some(handle) = self.handle.take() {
                    close_platform_desktop_handle(handle);
                }
            }
            did_close
        }
    }

    impl Drop for HiddenDesktop {
        fn drop(&mut self) {
            let _ = self.close();
        }
    }

    /// Probe whether this host can `CreateDesktopW` + `EnumDesktopWindows` + close.
    ///
    /// This never panics on capability loss: headless/service sessions return a
    /// structured `available: false` result with an error code and reason. Any
    /// handle opened by the probe is always closed before it returns.
    pub fn probe_hidden_desktop_capability() -> HiddenDesktopCapability {
        match HiddenDesktop::create_default() {
            Ok(mut desktop) => {
                let name = desktop.name.clone();
                let enumerated = desktop.enumerate_windows();
                let (window_count, error) = match enumerated {
                    Ok(windows) => (Some(windows.len()), None),
                    Err(error) => (None, Some(error)),
                };
                let close_transition = desktop.close();
                let closed_after_probe = !desktop.is_open();
                let error_code = error.as_ref().map(|error| error.code);
                let reason = error
                    .map(|error| error.message)
                    .or_else(|| {
                        (!close_transition)
                            .then(|| "hidden desktop was not open when closed".to_string())
                    });
                HiddenDesktopCapability {
                    available: close_transition && error_code.is_none() && closed_after_probe,
                    name: Some(name),
                    window_count,
                    error_code,
                    reason,
                    closed_after_probe,
                }
            }
            Err(error) => HiddenDesktopCapability {
                available: false,
                name: None,
                window_count: None,
                error_code: Some(error.code),
                reason: Some(error.message),
                closed_after_probe: true,
            },
        }
    }

    #[cfg(windows)]
    mod ffi {
        use core::ffi::c_void;
        use windows::core::BOOL;
        use windows::Win32::Foundation::LPARAM;
        use windows::Win32::UI::WindowsAndMessaging::WNDENUMPROC;

        #[link(name = "user32")]
        unsafe extern "system" {
            pub fn CreateDesktopW(
                lpszdesktop: *const u16,
                lpszdevice: *const u16,
                pdevmode: *const c_void,
                dwflags: u32,
                dwdesiredaccess: u32,
                lpsa: *const c_void,
            ) -> *mut c_void;

            pub fn CloseDesktop(hdesktop: *mut c_void) -> BOOL;

            pub fn EnumDesktopWindows(
                hdesktop: *mut c_void,
                lpfn: WNDENUMPROC,
                lparam: LPARAM,
            ) -> BOOL;
        }
    }

    #[cfg(windows)]
    fn create_platform_desktop(name: &str) -> Result<usize, HiddenDesktopError> {
        let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        let handle = unsafe {
            ffi::CreateDesktopW(
                wide.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                0,
                HIDDEN_DESKTOP_ACCESS,
                std::ptr::null(),
            )
        };
        if handle.is_null() || handle as isize == -1 {
            let error = windows::core::Error::from_thread();
            return Err(HiddenDesktopError::new(
                HiddenDesktopErrorCode::CreateFailed,
                format!("CreateDesktopW({name:?}) failed: {error}"),
            ));
        }
        Ok(handle as usize)
    }

    #[cfg(windows)]
    fn close_platform_desktop_handle(handle: usize) {
        unsafe {
            let _ = ffi::CloseDesktop(handle as *mut core::ffi::c_void);
        }
    }

    #[cfg(windows)]
    fn enumerate_platform_desktop(
        handle: usize,
    ) -> Result<Vec<HiddenDesktopWindow>, HiddenDesktopError> {
        let mut state = DesktopEnumState {
            windows: Vec::new(),
            panicked: false,
            #[cfg(test)]
            panic_on_visit: false,
        };
        let ok = unsafe {
            ffi::EnumDesktopWindows(
                handle as *mut core::ffi::c_void,
                Some(enum_desktop_window_proc),
                windows::Win32::Foundation::LPARAM(
                    (&mut state as *mut DesktopEnumState) as isize,
                ),
            )
        };
        finish_desktop_enumeration(state, ok)
    }

    /// Map an enumeration result (and any contained callback panic) to the
    /// structured result. Kept separate so the panic mapping is unit-testable
    /// without provoking a real callback panic.
    #[cfg(windows)]
    fn finish_desktop_enumeration(
        state: DesktopEnumState,
        ok: windows::core::BOOL,
    ) -> Result<Vec<HiddenDesktopWindow>, HiddenDesktopError> {
        if state.panicked {
            return Err(HiddenDesktopError::new(
                HiddenDesktopErrorCode::EnumerationFailed,
                "EnumDesktopWindows callback panicked; enumeration was stopped safely",
            ));
        }
        if !ok.as_bool() {
            let error = windows::core::Error::from_thread();
            // A fresh hidden desktop has zero top-level windows; on Windows 10/11
            // EnumDesktopWindows then returns FALSE with GetLastError()==0.
            // Treat that success code as an empty enumeration, but keep real
            // last-error failures as structured errors.
            if error.code().0 == 0 {
                return Ok(state.windows);
            }
            return Err(HiddenDesktopError::new(
                HiddenDesktopErrorCode::EnumerationFailed,
                format!("EnumDesktopWindows failed: {error}"),
            ));
        }
        Ok(state.windows)
    }

    /// Mutable state handed to `EnumDesktopWindows` through `lparam`.
    #[cfg(windows)]
    struct DesktopEnumState {
        windows: Vec<HiddenDesktopWindow>,
        panicked: bool,
        #[cfg(test)]
        panic_on_visit: bool,
    }

    /// Zero-allocation enumeration state: one counter on the stack.
    #[cfg(windows)]
    struct DesktopCountState {
        count: usize,
        panicked: bool,
        #[cfg(test)]
        panic_on_visit: bool,
    }

    /// Zero-allocation variant of [`enumerate_platform_desktop`] (Proposal 54).
    /// Counts top-level windows with a `usize` sink instead of allocating a
    /// `HiddenDesktopWindow` (and two `String`s) per window; same FFI guards.
    #[cfg(windows)]
    fn count_platform_desktop(handle: usize) -> Result<usize, HiddenDesktopError> {
        let mut state = DesktopCountState {
            count: 0,
            panicked: false,
            #[cfg(test)]
            panic_on_visit: false,
        };
        let ok = unsafe {
            ffi::EnumDesktopWindows(
                handle as *mut core::ffi::c_void,
                Some(count_desktop_window_proc),
                windows::Win32::Foundation::LPARAM(
                    (&mut state as *mut DesktopCountState) as isize,
                ),
            )
        };
        if state.panicked {
            return Err(HiddenDesktopError::new(
                HiddenDesktopErrorCode::EnumerationFailed,
                "EnumDesktopWindows count callback panicked; enumeration was stopped safely",
            ));
        }
        if !ok.as_bool() {
            let error = windows::core::Error::from_thread();
            if error.code().0 == 0 {
                return Ok(state.count);
            }
            return Err(HiddenDesktopError::new(
                HiddenDesktopErrorCode::EnumerationFailed,
                format!("EnumDesktopWindows count failed: {error}"),
            ));
        }
        Ok(state.count)
    }

    /// Runs the callback body inside `catch_unwind`: a panic must never unwind
    /// across the `extern "system"` FFI boundary (that would abort the process).
    /// A contained panic records `panicked` and returns FALSE to stop enumeration.
    #[cfg(windows)]
    fn contain_enum_callback(
        state: &mut DesktopEnumState,
        visit: impl FnOnce(&mut DesktopEnumState),
    ) -> windows::core::BOOL {
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| visit(state))) {
            Ok(()) => windows::core::BOOL(1),
            Err(_) => {
                state.panicked = true;
                windows::core::BOOL(0)
            }
        }
    }

    #[cfg(windows)]
    unsafe extern "system" fn enum_desktop_window_proc(
        hwnd: windows::Win32::Foundation::HWND,
        lparam: windows::Win32::Foundation::LPARAM,
    ) -> windows::core::BOOL {
        // Proposal 54: never dereference a null LPARAM supplied by a rogue caller.
        if lparam.0 == 0 {
            return windows::core::BOOL(0);
        }
        let state = &mut *(lparam.0 as *mut DesktopEnumState);
        contain_enum_callback(state, |state| {
            #[cfg(test)]
            if state.panic_on_visit {
                panic!("simulated enumeration callback panic");
            }
            state.windows.push(describe_desktop_window(hwnd));
        })
    }

    #[cfg(windows)]
    unsafe extern "system" fn count_desktop_window_proc(
        _hwnd: windows::Win32::Foundation::HWND,
        lparam: windows::Win32::Foundation::LPARAM,
    ) -> windows::core::BOOL {
        if lparam.0 == 0 {
            return windows::core::BOOL(0);
        }
        let state = &mut *(lparam.0 as *mut DesktopCountState);
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            #[cfg(test)]
            if state.panic_on_visit {
                panic!("simulated count callback panic");
            }
            state.count = state.count.saturating_add(1);
        })) {
            Ok(()) => windows::core::BOOL(1),
            Err(_) => {
                state.panicked = true;
                windows::core::BOOL(0)
            }
        }
    }

    #[cfg(windows)]
    fn describe_desktop_window(hwnd: windows::Win32::Foundation::HWND) -> HiddenDesktopWindow {
        use windows::Win32::UI::WindowsAndMessaging::{
            GetClassNameW, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible,
        };

        fn read_wide_text(len: i32, buffer: &[u16]) -> String {
            let count = (len.max(0) as usize).min(buffer.len());
            String::from_utf16_lossy(&buffer[..count])
        }

        let mut title_buffer = [0u16; 256];
        let title_len = unsafe { GetWindowTextW(hwnd, &mut title_buffer) };
        let mut class_buffer = [0u16; 256];
        let class_len = unsafe { GetClassNameW(hwnd, &mut class_buffer) };
        let mut process_id = 0u32;
        unsafe {
            let _ = GetWindowThreadProcessId(hwnd, Some(&mut process_id));
        }
        HiddenDesktopWindow {
            hwnd: hwnd.0 as isize,
            title: read_wide_text(title_len, &title_buffer),
            class_name: read_wide_text(class_len, &class_buffer),
            visible: unsafe { IsWindowVisible(hwnd).as_bool() },
            process_id,
        }
    }

    #[cfg(not(windows))]
    fn create_platform_desktop(_name: &str) -> Result<usize, HiddenDesktopError> {
        Err(HiddenDesktopError::new(
            HiddenDesktopErrorCode::Unsupported,
            "hidden isolated desktops require Windows (CreateDesktopW is unavailable on this host)",
        ))
    }

    #[cfg(not(windows))]
    fn close_platform_desktop_handle(_handle: usize) {}

    #[cfg(not(windows))]
    fn enumerate_platform_desktop(
        _handle: usize,
    ) -> Result<Vec<HiddenDesktopWindow>, HiddenDesktopError> {
        Err(HiddenDesktopError::new(
            HiddenDesktopErrorCode::Unsupported,
            "hidden isolated desktops require Windows (EnumDesktopWindows is unavailable on this host)",
        ))
    }

    #[cfg(not(windows))]
    fn count_platform_desktop(_handle: usize) -> Result<usize, HiddenDesktopError> {
        Err(HiddenDesktopError::new(
            HiddenDesktopErrorCode::Unsupported,
            "hidden isolated desktops require Windows (EnumDesktopWindows is unavailable on this host)",
        ))
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn validates_safe_desktop_names() {
            for name in ["InframeAgentDesktop", "InframeAgentDesktop-123-0", "a b", "桌面-1"] {
                assert_eq!(validate_hidden_desktop_name(name), Ok(()), "valid: {name:?}");
            }
            for name in [
                "",
                "has\\backslash",
                "has/slash",
                "line\nbreak",
                " leading",
                "trailing ",
                ".",
                "..",
            ] {
                let error = validate_hidden_desktop_name(name).expect_err(name);
                assert_eq!(error.code, HiddenDesktopErrorCode::InvalidName);
            }
            let too_long = "a".repeat(MAX_HIDDEN_DESKTOP_NAME_CHARS + 1);
            assert_eq!(
                validate_hidden_desktop_name(&too_long).unwrap_err().code,
                HiddenDesktopErrorCode::InvalidName
            );
            assert_eq!(
                validate_hidden_desktop_name(&"a".repeat(MAX_HIDDEN_DESKTOP_NAME_CHARS)),
                Ok(())
            );
        }

        #[test]
        fn generated_desktop_names_are_valid_and_unique() {
            let mut names = std::collections::HashSet::new();
            for _ in 0..64 {
                let name = hidden_desktop_name();
                validate_hidden_desktop_name(&name).unwrap();
                assert!(name.starts_with(HIDDEN_DESKTOP_NAME_PREFIX));
                assert!(name.encode_utf16().count() <= MAX_HIDDEN_DESKTOP_NAME_CHARS);
                assert!(names.insert(name), "generated hidden desktop name must be unique");
            }
        }

        #[test]
        fn raii_state_machine_transitions_closed_exactly_once() {
            let (state, did_close) = HiddenDesktopState::Open.closed_once();
            assert!(did_close);
            assert_eq!(state, HiddenDesktopState::Closed);
            let (still_closed, did_close_again) = state.closed_once();
            assert!(!did_close_again);
            assert_eq!(still_closed, HiddenDesktopState::Closed);
            assert_eq!(
                serde_json::to_string(&HiddenDesktopState::Open).unwrap(),
                "\"open\""
            );
            assert_eq!(
                serde_json::to_string(&HiddenDesktopState::Closed).unwrap(),
                "\"closed\""
            );
        }

        #[test]
        fn requested_access_never_includes_switch_or_input_rights() {
            assert_eq!(HIDDEN_DESKTOP_ACCESS, 0x0001 | 0x0002 | 0x0040);
            assert_eq!(HIDDEN_DESKTOP_ACCESS & 0x0100, 0, "DESKTOP_SWITCHDESKTOP");
            assert_eq!(HIDDEN_DESKTOP_ACCESS & 0x0080, 0, "DESKTOP_WRITEOBJECTS");
            assert_eq!(
                HIDDEN_DESKTOP_ACCESS & 0x0002,
                0x0002,
                "CreateDesktopW needs DESKTOP_CREATEWINDOW"
            );
        }

        #[cfg(windows)]
        #[test]
        fn count_callback_increments_stack_sink_and_rejects_null_lparam() {
            use windows::Win32::Foundation::{HWND, LPARAM};
            let mut state = DesktopCountState {
                count: 0,
                panicked: false,
                panic_on_visit: false,
            };
            let pointer = LPARAM((&mut state as *mut DesktopCountState) as isize);
            let hwnd = HWND(std::ptr::null_mut());
            unsafe {
                assert_eq!(count_desktop_window_proc(hwnd, LPARAM(0)).0, 0);
                assert_eq!(count_desktop_window_proc(hwnd, pointer).0, 1);
                assert_eq!(count_desktop_window_proc(hwnd, pointer).0, 1);
            }
            assert_eq!(state.count, 2);
            assert!(!state.panicked);

            // The count callback uses the same catch boundary: a panic stops
            // enumeration and is recorded instead of unwinding across FFI.
            let mut panicking = DesktopCountState {
                count: 0,
                panicked: false,
                panic_on_visit: true,
            };
            let pointer = LPARAM((&mut panicking as *mut DesktopCountState) as isize);
            assert_eq!(unsafe { count_desktop_window_proc(hwnd, pointer).0 }, 0);
            assert!(panicking.panicked);
            assert_eq!(panicking.count, 0);
        }

        #[cfg(windows)]
        #[test]
        fn enum_callback_guards_null_lparam_and_contains_panics() {
            use windows::Win32::Foundation::{HWND, LPARAM};
            let null_result =
                unsafe { enum_desktop_window_proc(HWND(std::ptr::null_mut()), LPARAM(0)) };
            assert_eq!(null_result.0, 0);

            let mut state = DesktopEnumState {
                windows: Vec::new(),
                panicked: false,
                panic_on_visit: true,
            };
            let pointer = LPARAM((&mut state as *mut DesktopEnumState) as isize);
            let result =
                unsafe { enum_desktop_window_proc(HWND(std::ptr::null_mut()), pointer) };
            assert_eq!(result.0, 0, "a panicking callback must stop enumeration");
            assert!(state.panicked);
            assert!(state.windows.is_empty());
        }

        #[cfg(windows)]
        #[test]
        fn panicked_enumeration_state_maps_to_a_structured_failure() {
            let state = DesktopEnumState {
                windows: Vec::new(),
                panicked: true,
                panic_on_visit: false,
            };
            let error = finish_desktop_enumeration(state, windows::core::BOOL(0)).unwrap_err();
            assert_eq!(error.code, HiddenDesktopErrorCode::EnumerationFailed);
            assert!(error.message.contains("panicked"));
        }

        #[cfg(windows)]
        #[test]
        fn window_count_matches_enumeration_and_closed_guard() {
            let mut desktop = match HiddenDesktop::create_default() {
                Ok(desktop) => desktop,
                Err(error) => {
                    eprintln!("skip hidden desktop count: {}", error.message);
                    return;
                }
            };
            let enumerated = match desktop.enumerate_windows() {
                Ok(windows) => windows,
                Err(error) => {
                    eprintln!("skip hidden desktop count: {}", error.message);
                    return;
                }
            };
            let counted = desktop
                .window_count()
                .expect("count must succeed when enumeration does");
            assert_eq!(counted, enumerated.len());
            assert_eq!(desktop.status().window_count, Some(counted));
            let handle = desktop.handle.expect("open guard owns a handle");
            assert_eq!(count_platform_desktop(handle).unwrap(), counted);
            assert!(desktop.close());
            assert_eq!(
                desktop.window_count().unwrap_err().code,
                HiddenDesktopErrorCode::Closed
            );
        }

        #[cfg(windows)]
        #[test]
        fn capability_probe_is_structured_and_never_leaks_a_desktop() {
            let capability = probe_hidden_desktop_capability();
            assert!(capability.closed_after_probe);
            if capability.available {
                validate_hidden_desktop_name(capability.name.as_deref().unwrap()).unwrap();
                assert_eq!(
                    capability.window_count,
                    Some(0),
                    "a fresh hidden desktop must start with no top-level windows"
                );
                assert!(capability.reason.is_none());
                assert!(capability.error_code.is_none());
            } else {
                assert!(capability.reason.is_some());
                assert!(capability.error_code.is_some());
                eprintln!(
                    "hidden desktop capability unavailable on this host: {:?}",
                    capability.reason
                );
            }
            let wire = serde_json::to_value(&capability).unwrap();
            assert!(wire.get("available").is_some());
            assert!(wire.get("closedAfterProbe").is_some());
        }

        #[cfg(windows)]
        #[test]
        fn guard_enumerates_and_close_is_idempotent() {
            let name = hidden_desktop_name();
            let mut desktop = match HiddenDesktop::create(&name) {
                Ok(desktop) => desktop,
                Err(error) => {
                    assert!(matches!(
                        error.code,
                        HiddenDesktopErrorCode::CreateFailed | HiddenDesktopErrorCode::Unsupported
                    ));
                    eprintln!("skip hidden desktop creation: {}", error.message);
                    return;
                }
            };
            assert!(desktop.is_open());
            assert_eq!(desktop.state(), HiddenDesktopState::Open);
            assert_eq!(desktop.name(), name);
            let windows = match desktop.enumerate_windows() {
                Ok(windows) => windows,
                Err(error) => {
                    assert_eq!(error.code, HiddenDesktopErrorCode::EnumerationFailed);
                    eprintln!(
                        "skip hidden desktop enumeration from created desktop: {}",
                        error.message
                    );
                    return;
                }
            };
            assert!(windows.is_empty());
            let status = desktop.status();
            assert_eq!(status.state, HiddenDesktopState::Open);
            assert_eq!(status.window_count, Some(0));
            assert_eq!(status.name, name);
            assert!(status.error.is_none());
            let raw_handle = desktop.handle.expect("open guard owns a handle");
            assert!(desktop.close(), "first close must perform the transition");
            assert_eq!(desktop.state(), HiddenDesktopState::Closed);
            assert!(!desktop.is_open());
            assert!(!desktop.close(), "second close must be a no-op");
            assert_eq!(
                desktop.enumerate_windows().unwrap_err().code,
                HiddenDesktopErrorCode::Closed
            );
            let closed_status = desktop.status();
            assert_eq!(closed_status.state, HiddenDesktopState::Closed);
            assert_eq!(closed_status.window_count, None);
            assert!(enumerate_platform_desktop(raw_handle).is_err());
        }

        #[cfg(windows)]
        #[test]
        fn dropping_the_guard_closes_the_desktop_handle() {
            let name = hidden_desktop_name();
            let desktop = match HiddenDesktop::create(&name) {
                Ok(desktop) => desktop,
                Err(_) => return,
            };
            let raw_handle = desktop.handle.expect("open guard owns a handle");
            drop(desktop);
            assert!(
                enumerate_platform_desktop(raw_handle).is_err(),
                "Drop must close the hidden desktop handle"
            );
        }
    }
}
