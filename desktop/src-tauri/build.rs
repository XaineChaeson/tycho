const APP_COMMANDS: &[&str] = &[
    "get_config",
    "get_local_runtime_summary",
    "start_local_host",
    "connect_server",
    "cancel_connect",
    "remove_recent_url",
    "set_window_theme",
    "desktop_bridge_info",
    "desktop_sign_origin",
    "desktop_mark_bound",
    "desktop_reset_identity",
    "desktop_notify",
    "desktop_set_badge",
    "desktop_node_status",
    "desktop_open_external",
    "desktop_check_update",
    "desktop_apply_update",
    "desktop_local_cli",
];

fn main() {
    let manifest = tauri_build::AppManifest::new().commands(APP_COMMANDS);
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        let windows = tauri_build::WindowsAttributes::new_without_app_manifest();
        tauri_build::try_build(
            tauri_build::Attributes::new()
                .app_manifest(manifest)
                .windows_attributes(windows),
        )
        .expect("failed to build Tauri resources");
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'");
    } else {
        tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
            .expect("failed to build Tauri resources");
    }
}
