//! Release-build deployment beside the WebView2 daemon executable.
//!
//! Two artifacts must sit next to `win-layer1.exe`:
//! - the bundled `assets/l1-host/` WebView2 host page (for both MSVC and GNU),
//!   otherwise the page never reaches PAGE_READY and every rich component
//!   (KaTeX/Mermaid/Quiz/interactive cards) fails closed;
//! - the matching-architecture `WebView2Loader.dll` for the GNU toolchain
//!   (MSVC links `WebView2LoaderStatic` into the executable).
//!
//! Copies are content-compared so unchanged files do not churn the target tree
//! or invalidate incremental builds.

use std::{env, fs, path::{Path, PathBuf}};
// Declared as a build-dependency so Cargo runs its build script (which produces
// the loader under `build/webview2-com-sys/.../out/<arch>`) before this script.
use webview2_com_sys as _;

fn arch_dir(target_arch: &str) -> Option<&'static str> {
    match target_arch {
        "x86_64" => Some("x64"),
        "x86" => Some("x86"),
        "aarch64" => Some("arm64"),
        _ => None,
    }
}

/// Cargo 1.100 stores profile build outputs under `build/<crate>/<hash>/out`;
/// older Cargo layouts use `build/<crate>-<hash>/out`. Accept both so the
/// deployment step is not tied to one Cargo directory naming scheme.
fn loader_candidates(build_root: &Path, arch: &str) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    let Ok(entries) = fs::read_dir(build_root) else { return candidates; };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with("webview2-com-sys") { continue; }
        let path = entry.path();
        if name == "webview2-com-sys" {
            if let Ok(children) = fs::read_dir(&path) {
                for child in children.flatten() {
                    let candidate = child.path().join("out").join(arch).join("WebView2Loader.dll");
                    if candidate.is_file() { candidates.push(candidate); }
                }
            }
        } else {
            let candidate = path.join("out").join(arch).join("WebView2Loader.dll");
            if candidate.is_file() { candidates.push(candidate); }
        }
    }
    candidates.sort();
    candidates
}

fn profile_dir_from_out_dir(out_dir: &Path, profile: &str) -> Option<PathBuf> {
    out_dir.ancestors().find(|path| {
        path.file_name().and_then(|name| name.to_str()) == Some(profile)
    }).map(Path::to_path_buf)
}

fn is_ignored_asset_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == ".ds_store" || lower == "thumbs.db" || lower == "desktop.ini" || lower.ends_with(".tmp")
}

/// Recursively copy `source` to `destination`, skipping files whose bytes are
/// already identical. Returns `(copied, unchanged)`. Only regular files and
/// directories participate; OS junk is ignored so irrelevant artifacts do not
/// get deployed beside the executable.
fn copy_l1_host_dir(source: &Path, destination: &Path) -> Result<(usize, usize), String> {
    fs::create_dir_all(destination).map_err(|error| {
        format!("create {}: {error}", destination.display())
    })?;
    let entries = fs::read_dir(source).map_err(|error| {
        format!("read {}: {error}", source.display())
    })?;
    let mut copied = 0;
    let mut unchanged = 0;
    for entry in entries {
        let entry = entry.map_err(|error| format!("visit {}: {error}", source.display()))?;
        let name = entry.file_name();
        let path = entry.path();
        let file_type = entry.file_type().map_err(|error| {
            format!("stat {}: {error}", path.display())
        })?;
        if file_type.is_dir() {
            let (child_copied, child_unchanged) = copy_l1_host_dir(&path, &destination.join(&name))?;
            copied += child_copied;
            unchanged += child_unchanged;
            continue;
        }
        if !file_type.is_file() { continue; }
        if is_ignored_asset_name(&name.to_string_lossy()) { continue; }
        let target = destination.join(&name);
        let already_current = match (fs::read(&path), fs::read(&target)) {
            (Ok(source_bytes), Ok(target_bytes)) => source_bytes == target_bytes,
            _ => false,
        };
        if already_current {
            unchanged += 1;
            continue;
        }
        fs::copy(&path, &target).map_err(|error| {
            format!("copy {} -> {}: {error}", path.display(), target.display())
        })?;
        copied += 1;
    }
    Ok((copied, unchanged))
}

fn deploy_l1_host_assets(profile_dir: &Path) -> Result<(usize, usize), String> {
    let manifest_dir = env::var_os("CARGO_MANIFEST_DIR")
        .ok_or_else(|| "CARGO_MANIFEST_DIR is not set".to_string())?;
    let source = PathBuf::from(manifest_dir).join("assets").join("l1-host");
    if !source.is_dir() {
        return Err(format!("assets/l1-host source directory missing: {}", source.display()));
    }
    let destination = profile_dir.join("assets").join("l1-host");
    copy_l1_host_dir(&source, &destination)
}

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    // Recursive directory watch: any host page/CSS/JS/vendor change rebuilds the script.
    println!("cargo:rerun-if-changed=assets/l1-host");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") { return; }
    let profile = env::var("PROFILE").expect("PROFILE is set by Cargo");
    let Ok(out_dir) = env::var("OUT_DIR") else {
        println!("cargo:warning=L1 host assets deploy skipped: OUT_DIR is not set");
        return;
    };
    let out_dir = PathBuf::from(out_dir);
    // OUT_DIR = target/<profile>/build/win-layer1/<hash>/out (or the older
    // flattened equivalent); walk up to the profile directory by name.
    let Some(profile_dir) = profile_dir_from_out_dir(&out_dir, &profile) else {
        println!("cargo:warning=L1 host assets + WebView2Loader deploy skipped: profile dir not found for {}", out_dir.display());
        return;
    };
    // Deploy the bundled L1 host for BOTH MSVC and GNU Windows builds.
    match deploy_l1_host_assets(&profile_dir) {
        Ok((copied, unchanged)) => {
            if copied > 0 {
                println!("cargo:warning=deployed assets/l1-host to {} (copied {copied}, unchanged {unchanged})", profile_dir.display());
            }
        }
        Err(error) => println!("cargo:warning=L1 host assets deploy failed: {error}; rich L1 components will report an explicit error instead of silently falling back"),
    }
    // MSVC links WebView2LoaderStatic; the loader DLL is not required there.
    if env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") { return; }
    let Ok(target_arch) = env::var("CARGO_CFG_TARGET_ARCH") else { return; };
    let Some(arch) = arch_dir(&target_arch) else { return; };
    let candidates = loader_candidates(&profile_dir.join("build"), arch);
    let Some(source) = candidates.last() else {
        println!("cargo:warning=WebView2Loader.dll ({arch}) not found under {}; release executable may fail to start", profile_dir.join("build").display());
        return;
    };
    let destination = profile_dir.join("WebView2Loader.dll");
    let source_bytes = match fs::read(source) {
        Ok(bytes) => bytes,
        Err(error) => { println!("cargo:warning=WebView2Loader deploy read failed: {error}"); return; },
    };
    let already_current = fs::read(&destination).map(|bytes| bytes == source_bytes).unwrap_or(false);
    if already_current { return; }
    match fs::copy(source, &destination) {
        Ok(_) => println!("cargo:warning=deployed WebView2Loader.dll to {}/WebView2Loader.dll", profile_dir.display()),
        Err(error) => println!("cargo:warning=WebView2Loader deploy copy failed: {error}"),
    }
}
