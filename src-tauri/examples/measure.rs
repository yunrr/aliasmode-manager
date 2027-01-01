#[cfg(all(windows, target_arch = "x86_64"))]
#[path = "measure/windows.rs"]
mod windows;

#[cfg(all(windows, target_arch = "x86_64"))]
fn main() -> std::process::ExitCode {
    windows::run()
}

#[cfg(not(all(windows, target_arch = "x86_64")))]
fn main() -> std::process::ExitCode {
    eprintln!("{{\"error\":\"Windows x64 required\"}}");
    std::process::ExitCode::FAILURE
}
