#![cfg_attr(
    all(windows, not(feature = "desktop-test")),
    windows_subsystem = "windows"
)]

#[cfg(windows)]
mod desktop;

#[cfg(windows)]
fn main() {
    desktop::main();
}

#[cfg(not(windows))]
compile_error!("The AliasMode Manager desktop requires Windows and WebView2.");
