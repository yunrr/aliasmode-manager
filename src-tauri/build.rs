fn main() {
    const COMMANDS: &[&str] = &[
        "preview_ready",
        "synthetic_snapshot",
        "synthetic_stream",
        "stream_ack",
    ];
    println!("cargo:rerun-if-changed=../resources/icon.ico");
    println!("cargo:rerun-if-changed=../.runtime/performance/renderer");
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS))
            .windows_attributes(
                tauri_build::WindowsAttributes::new()
                    .window_icon_path("../resources/icon.ico")
                    .static_vc_runtime(true),
            ),
    )
    .expect("failed to build M1 host resources");
}
