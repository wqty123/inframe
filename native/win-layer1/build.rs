//! Release-build deployment of the WebView2 loader beside the daemon executable.
//!
//! `webview2-com-sys` statically links `WebView2LoaderStatic` only for MSVC targets.
//! On the local x86_64-pc-windows-gnu toolchain it links the import library and
//! the executable has a load-time dependency on `WebView2Loader.dll`. Cargo's
//! build script puts that DLL under `target/<profile>/build/.../out/x64/`, not
//! beside `win-layer1.exe`, so a freshly built release binary exited with
//! `STATUS_DLL_NOT_FOUND` (0xC0000135) before reaching `Layer1Daemon::start`.
//! Copy the matching-architecture loader next to the executable so the normal
//! `cargo build --release` artifact can start directly without manual PATH hacks.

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

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") { return; }
    // MSVC links WebView2LoaderStatic; the loader DLL is not required there.
    if env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") { return; }
    let Ok(target_arch) = env::var("CARGO_CFG_TARGET_ARCH") else { return; };
    let Some(arch) = arch_dir(&target_arch) else { return; };
    let Ok(out_dir) = env::var("OUT_DIR") else { return; };
    let out_dir = PathBuf::from(out_dir);
    let profile = env::var("PROFILE").expect("PROFILE is set by Cargo");
    // OUT_DIR = target/<profile>/build/win-layer1/<hash>/out (or the older
    // flattened equivalent); walk up to the profile directory by name.
    let Some(profile_dir) = out_dir.ancestors().find(|path| {
        path.file_name().and_then(|name| name.to_str()) == Some(profile.as_str())
    }).map(Path::to_path_buf) else {
        println!("cargo:warning=WebView2Loader deploy skipped: profile dir not found for {}", out_dir.display());
        return;
    };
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
