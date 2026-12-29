// Round86: on GNU Windows targets webview2-com-sys links WebView2Loader.dll
// dynamically; the build script must deploy it beside the profile binaries.
#[cfg(all(windows, not(target_env = "msvc")))]
#[test]
fn webview2_loader_is_deployed_next_to_test_profile_binaries() {
    let exe = std::env::current_exe().expect("current test executable");
    // Cargo's test binary path differs between Cargo versions (deps/ vs the
    // flattened build/<pkg>/<hash>/out layout). Anchor on the profile's daemon
    // binary instead, which cargo test builds alongside the integration test.
    let profile_dir = exe
        .ancestors()
        .skip(1)
        .find(|dir| dir.join("win-layer1.exe").is_file())
        .expect("target profile dir containing win-layer1.exe");
    let loader = profile_dir.join("WebView2Loader.dll");
    let metadata = std::fs::metadata(&loader)
        .unwrap_or_else(|error| panic!("missing {}: {error}", loader.display()));
    assert!(metadata.is_file());
    assert!(metadata.len() > 0);
}
