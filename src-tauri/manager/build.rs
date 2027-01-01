fn main() {
    #[cfg(feature = "desktop")]
    build_desktop();

    #[cfg(feature = "legacy")]
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("x86_64")
    {
        embed_electron();
    }
}

#[cfg(feature = "legacy")]
fn embed_electron() {
    const SCRIPT: &str = "../../scripts/rust/embed-electron.mjs";
    println!("cargo:rerun-if-changed={SCRIPT}");
    println!("cargo:rerun-if-changed=../../scripts/rust/stock-electron.mjs");
    println!("cargo:rerun-if-changed=../../node_modules/electron/dist");
    println!("cargo:rerun-if-env-changed=PATH");

    let output = std::process::Command::new("node")
        .arg(SCRIPT)
        .output()
        .expect("Node is required to embed the legacy importer runtime");
    assert!(
        output.status.success(),
        "failed to embed stock Electron 45.8.2; check the Windows x64 installation and build output directory"
    );
    print!(
        "{}",
        String::from_utf8(output.stdout).expect("invalid Electron build input list")
    );
}

#[cfg(feature = "desktop")]
fn build_desktop() {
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
