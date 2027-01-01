#[cfg(feature = "desktop")]
fn main() {
    const COMMANDS: &[&str] = &[
        "get_state",
        "get_standalone",
        "manage_standalone",
        "save_binding",
        "select_node",
        "delete_binding",
        "wait_binding_apply",
        "rename_binding_group",
        "set_ping_url",
        "move_binding",
        "ping_nodes",
        "save_subscription",
        "delete_subscription",
        "update_subscriptions",
        "set_subscription_route",
    ];
    println!("cargo:rerun-if-changed=../../resources/icon.ico");
    println!("cargo:rerun-if-changed=../../resources/tray.png");
    println!("cargo:rerun-if-changed=../../.runtime/rust-full/renderer");
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS))
            .windows_attributes(
                tauri_build::WindowsAttributes::new()
                    .window_icon_path("../../resources/icon.ico")
                    .static_vc_runtime(true),
            ),
    )
    .expect("failed to build manager desktop resources");
}

#[cfg(not(feature = "desktop"))]
fn main() {}
