use super::cleanup::{status_message, Cleanup, MigrationError, ROLLBACK_ADVICE, ROLLBACK_CODE};
use super::{embedded::RuntimeSource, Result};
use std::ffi::{OsStr, OsString};
use std::path::PathBuf;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    IDCANCEL, IDNO, IDYES, MB_DEFBUTTON2, MB_ICONERROR, MB_ICONINFORMATION, MB_ICONWARNING,
    MB_YESNOCANCEL,
};

const USAGE: &str =
    "USAGE: import-legacy [--electron-dist <absolute-stock-electron-45.8.2-directory> | --verify-runtime]";
const START_FLAGS: u32 = MB_YESNOCANCEL | MB_DEFBUTTON2 | MB_ICONWARNING;
#[cfg(not(test))]
const START_TEXT: &str = "要导入当前 Windows 用户的旧版 AliasMode Manager 配置吗？\n\n请先退出两个版本并断开网络。若可能需要回退，请先备份旧配置。导入并核验成功后，将另行询问是否删除本次导入的旧配置。";

#[derive(Debug, PartialEq, Eq)]
enum Launch {
    Gui,
    Cli(PathBuf),
    VerifyRuntime,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Outcome {
    NoRecords,
    Imported(Cleanup),
}

type MigrationResult = Result<Outcome, MigrationError>;

impl Launch {
    fn parse(args: impl IntoIterator<Item = OsString>) -> Result<Self> {
        let mut args = args.into_iter();
        match args.next().as_deref() {
            None => Ok(Self::Gui),
            Some(arg) if arg == OsStr::new("--electron-dist") => {
                let dist = args
                    .next()
                    .map(PathBuf::from)
                    .ok_or("ELECTRON_DIST_INVALID")?;
                if args.next().is_some() || !dist.is_absolute() {
                    return Err("ELECTRON_DIST_INVALID");
                }
                Ok(Self::Cli(dist))
            }
            Some(arg) if arg == OsStr::new("--verify-runtime") && args.next().is_none() => {
                Ok(Self::VerifyRuntime)
            }
            _ => Err(USAGE),
        }
    }

    fn run(
        &self,
        confirm: impl FnOnce() -> i32,
        migrate: impl FnOnce(RuntimeSource<'_>) -> MigrationResult,
    ) -> MigrationResult {
        let source = match self {
            Self::Gui => RuntimeSource::embedded(),
            Self::Cli(dist) => RuntimeSource::Explicit(dist),
            Self::VerifyRuntime => return Err(USAGE.into()),
        };
        match confirm() {
            IDYES => (),
            IDNO | IDCANCEL => return Err("MIGRATION_CANCELLED".into()),
            _ if matches!(self, Self::Gui) => return Err("MIGRATION_CONFIRMATION_FAILED".into()),
            _ => return Err("MIGRATION_CANCELLED".into()),
        }

        migrate(source)
    }
}

struct Notice {
    text: String,
    flags: u32,
}

fn gui_notice(result: &MigrationResult) -> Option<Notice> {
    let (text, flags) = match result {
        Ok(Outcome::NoRecords) => (
            "未找到可导入的旧配置。没有旧配置被导入或删除。".into(),
            MB_ICONINFORMATION,
        ),
        Ok(Outcome::Imported(Cleanup::Kept)) => (
            "导入已成功，并已读回核验。旧配置已保留。".into(),
            MB_ICONINFORMATION,
        ),
        Ok(Outcome::Imported(Cleanup::Removed)) => (
            "导入已成功，并已读回核验。本次导入的旧配置已删除。".into(),
            MB_ICONINFORMATION,
        ),
        Ok(Outcome::Imported(Cleanup::Unfinished(code, status))) => {
            let reason = match *code {
                "LEGACY_CLEANUP_CONFIRMATION_FAILED" => "无法显示清理确认窗口。",
                "LEGACY_CLEANUP_SOURCE_BUSY" => "旧版配置已被占用。",
                "LEGACY_CLEANUP_SOURCE_CHANGED" => "旧版配置在导入后发生变化。",
                "LEGACY_CLEANUP_ACCESS" => "旧配置只读或无法取得删除权限。",
                "LEGACY_CLEANUP_MARK_FAILED" => "无法标记全部旧配置以待删除。",
                "LEGACY_CLEANUP_ROLLBACK_FAILED" => "部分旧配置的删除标记无法撤销。",
                _ => "无法确认全部旧配置均已删除。",
            };
            let header = format!("导入已成功，旧配置清理未完成。{reason}");
            (
                status_message(
                    &header,
                    code,
                    *status,
                    "新版可继续使用。若要回退，请先检查旧配置并用自己的备份恢复缺失文件。",
                ),
                MB_ICONWARNING,
            )
        }
        Err(MigrationError::Code("MIGRATION_CANCELLED")) => return None,
        Err(MigrationError::Code(code)) => (failure_message(code), MB_ICONERROR),
        Err(MigrationError::DestinationRollbackFailed(status)) => (
            status_message(
                "新版配置核验失败，部分旧配置的删除标记无法撤销。",
                ROLLBACK_CODE,
                *status,
                ROLLBACK_ADVICE,
            ),
            MB_ICONERROR,
        ),
    };
    Some(Notice { text, flags })
}

fn failure_message(code: &str) -> String {
    match code {
        "MIGRATION_CONFIRMATION_FAILED" => "无法显示导入确认窗口，导入已中止。请在 Windows 桌面上重新打开导入器。",
        "ELECTRON_DIST_INVALID" => "离线运行库未通过校验。请重新获取完整的 import-legacy.exe，再重试导入。",
        "PROFILE_UNAVAILABLE" => "无法访问当前 Windows 用户的配置目录。请使用旧版配置所属的 Windows 账号重试。",
        "LEGACY_PROFILE_INVALID" => "旧版配置目录不存在或无法安全访问。请确认使用旧版配置所属的 Windows 账号，保留原有目录和文件。",
        "LEGACY_BUSY" => "旧版程序或另一导入器正在使用配置。请退出相关程序后重试。",
        "LEGACY_KEY_INVALID" => "无法读取旧版配置的加密密钥。请检查旧版能否读取当前配置并核对备份。",
        "LEGACY_READ_FAILED" => "无法安全读取旧版配置。请检查文件是否可读、未被占用且没有链接。",
        "LEGACY_DECRYPT_FAILED" | "LEGACY_ENCRYPTION_UNAVAILABLE" => "无法解密旧版配置。请使用原 Windows 账号并确认旧版仍能读取这些配置。",
        "LEGACY_INVALID" => "旧版配置内容未通过校验。请检查旧版配置和备份后再重试。",
        "WORKSPACE_FAILED" => "无法准备或清理导入所需的临时文件。请检查磁盘空间和本机目录权限。",
        "HELPER_TIMEOUT" => "读取旧版配置超时。请检查本机状态后重试。",
        "HELPER_FAILED" | "HELPER_PIPE_FAILED" => "离线读取旧版配置时出错。请重新获取完整的 import-legacy.exe，再重试导入。",
        "DESTINATION_BUSY" => "新版配置正在使用。请退出新版和其他导入器后重试。",
        "DESTINATION_ALREADY_USED" => "新版已有不同的配置。请先备份新版配置并确认处理方式。",
        "DESTINATION_DAMAGED" => "新版配置已损坏或无法解密。请检查新版配置和备份后再重试。",
        "DESTINATION_FAILED" => "无法访问或写入新版配置。请检查磁盘空间和当前账号的目录权限。",
        "DESTINATION_VERIFY_FAILED" => "新版配置核验失败。旧配置未删除。请检查新版配置后再重试。",
        _ => "迁移未完成。请保留旧配置并检查两版程序和配置后再重试。",
    }
    .into()
}

#[cfg(not(test))]
pub(crate) fn entry() -> std::process::ExitCode {
    use super::{cleanup, migrate_current_user};
    use std::process::ExitCode;

    let launch = match Launch::parse(std::env::args_os().skip(1)) {
        Ok(launch) => launch,
        Err(code) => {
            eprintln!("{code}");
            return ExitCode::FAILURE;
        }
    };
    if launch == Launch::VerifyRuntime {
        return match verify_runtime() {
            Ok(()) => ExitCode::SUCCESS,
            Err(code) => {
                eprintln!("{code}");
                ExitCode::FAILURE
            }
        };
    }
    let result = launch.run(
        || cleanup::dialog(START_TEXT, START_FLAGS),
        migrate_current_user,
    );
    let exit = if result.is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    };

    match launch {
        Launch::Gui => {
            if let Some(notice) = gui_notice(&result) {
                cleanup::dialog(&notice.text, notice.flags);
            }
        }
        Launch::Cli(_) => match result {
            Ok(outcome) => {
                if let Outcome::Imported(cleanup) = outcome {
                    cleanup.report();
                }
                println!("MIGRATION_COMPLETE");
            }
            Err(error) => eprintln!("{}", error.report()),
        },
        Launch::VerifyRuntime => unreachable!("runtime verification has its own entry"),
    }
    exit
}

#[cfg(not(test))]
fn verify_runtime() -> Result<()> {
    use super::embedded::verify_runtime_in;
    use std::io::{self, Write};

    verify_runtime_in(&std::env::temp_dir(), RuntimeSource::embedded())?;
    let mut stdout = io::stdout().lock();
    stdout
        .write_all(b"STOCK_RUNTIME_OK\n")
        .and_then(|()| stdout.flush())
        .map_err(|_| "RUNTIME_VERIFY_OUTPUT_FAILED")
}

#[cfg(test)]
#[path = "launch_tests.rs"]
mod tests;
