use super::*;
use crate::migration::cleanup::RecordStatus;
use std::cell::Cell;

fn parse<const N: usize>(args: [&str; N]) -> Result<Launch> {
    Launch::parse(args.map(OsString::from))
}

#[test]
fn selects_gui_only_without_arguments_and_keeps_cli_errors() {
    assert_eq!(parse([]), Ok(Launch::Gui));
    assert_eq!(
        parse(["--electron-dist", r"D:\Test Fixtures\electron"]),
        Ok(Launch::Cli(PathBuf::from(r"D:\Test Fixtures\electron")))
    );
    assert_eq!(parse(["--verify-runtime"]), Ok(Launch::VerifyRuntime));
    assert_eq!(parse(["--verify-runtime", "extra"]), Err(USAGE));
    assert_eq!(parse(["--verify-runtime", "--verify-runtime"]), Err(USAGE));
    assert_eq!(parse(["--help"]), Err(USAGE));
    for args in [
        vec!["--electron-dist"],
        vec!["--electron-dist", r".\electron"],
        vec!["--electron-dist", r"D:electron"],
        vec!["--electron-dist", r"D:\electron", "extra"],
    ] {
        assert_eq!(
            Launch::parse(args.into_iter().map(OsString::from)),
            Err("ELECTRON_DIST_INVALID")
        );
    }
}

#[test]
fn selects_embedded_source_after_no_arg_confirmation() {
    let confirmed = Cell::new(false);
    let result = parse([]).unwrap().run(
        || {
            confirmed.set(true);
            IDYES
        },
        |distribution| {
            assert!(confirmed.get());
            assert!(matches!(distribution, RuntimeSource::Embedded(_)));
            Ok(Outcome::Imported(Cleanup::Kept))
        },
    );
    assert_eq!(result, Ok(Outcome::Imported(Cleanup::Kept)));
    assert_eq!(START_FLAGS, MB_YESNOCANCEL | MB_DEFBUTTON2 | MB_ICONWARNING);
}

#[test]
fn no_cancel_and_dialog_failure_never_run_migration() {
    for answer in [IDNO, IDCANCEL, 0, -1] {
        let result = parse([]).unwrap().run(
            || answer,
            |_| panic!("should not reach any profile or runtime"),
        );
        if matches!(answer, IDNO | IDCANCEL) {
            assert_eq!(result, Err("MIGRATION_CANCELLED".into()));
            assert!(gui_notice(&result).is_none());
        } else {
            assert_eq!(result, Err("MIGRATION_CONFIRMATION_FAILED".into()));
            assert!(gui_notice(&result)
                .unwrap()
                .text
                .contains("无法显示导入确认窗口"));
        }
    }
    assert_eq!(
        parse(["--electron-dist", r"D:\electron"])
            .unwrap()
            .run(|| 0, |_| panic!("should not reach any profile or runtime"),),
        Err("MIGRATION_CANCELLED".into())
    );
}

#[test]
fn verification_mode_cannot_enter_the_migration_workflow() {
    assert_eq!(
        parse(["--verify-runtime"]).unwrap().run(
            || panic!("self-check must not prompt"),
            |_| panic!("self-check must not migrate"),
        ),
        Err(USAGE.into())
    );
}

#[test]
fn gui_runtime_error_explains_how_to_retry() {
    let result = parse([])
        .unwrap()
        .run(|| IDYES, |_| Err("ELECTRON_DIST_INVALID".into()));
    let text = gui_notice(&result).unwrap().text;
    assert!(text.contains("离线运行库未通过校验"));
    assert!(text.contains("重新获取完整的 import-legacy.exe"));
    assert!(!text.contains("import-legacy-runtime"));
    assert!(!text.contains("D:\\"));
}

#[test]
fn cli_uses_the_explicit_distribution() {
    let result = parse(["--electron-dist", r"D:\Stock"]).unwrap().run(
        || IDYES,
        |distribution| {
            assert!(matches!(
                distribution,
                RuntimeSource::Explicit(path) if path == std::path::Path::new(r"D:\Stock")
            ));
            Ok(Outcome::NoRecords)
        },
    );
    assert_eq!(result, Ok(Outcome::NoRecords));
}

#[test]
fn gui_result_explains_empty_source_retention_and_cleanup() {
    let empty = gui_notice(&Ok(Outcome::NoRecords)).unwrap();
    assert!(empty.text.contains("未找到可导入的旧配置"));
    assert!(!empty.text.contains("导入成功"));
    let kept = gui_notice(&Ok(Outcome::Imported(Cleanup::Kept))).unwrap();
    assert!(kept.text.contains("旧配置已保留"));
    let removed = gui_notice(&Ok(Outcome::Imported(Cleanup::Removed))).unwrap();
    assert!(removed.text.contains("本次导入的旧配置已删除"));
    let partial = gui_notice(&Ok(Outcome::Imported(Cleanup::Unfinished(
        "LEGACY_CLEANUP_ROLLBACK_FAILED",
        [Some(RecordStatus::Absent), Some(RecordStatus::Present)],
    ))))
    .unwrap();
    assert!(partial.text.contains("导入已成功，旧配置清理未完成"));
    assert!(partial.text.contains("删除标记无法撤销"));
    assert!(partial.text.contains("subscriptions-v2.bin  文件已不存在"));
    assert!(partial.text.contains("standalone-v1.bin  文件名仍存在"));
    assert!(partial.text.contains("备份恢复"));
    assert_eq!(partial.flags, MB_ICONWARNING);
}

#[test]
fn gui_failure_explains_busy_source_and_unsafe_destination_without_claiming_success() {
    for (fault, expected) in [
        ("LEGACY_PROFILE_INVALID", "旧版配置目录不存在或无法安全访问"),
        ("LEGACY_BUSY", "旧版程序或另一导入器正在使用配置"),
        ("DESTINATION_BUSY", "新版配置正在使用"),
        ("DESTINATION_VERIFY_FAILED", "新版配置核验失败"),
    ] {
        let notice = gui_notice(&Err(fault.into())).unwrap();
        assert!(notice.text.contains(expected));
        assert!(!notice.text.contains("导入成功"));
        assert_eq!(notice.flags, MB_ICONERROR);
    }
    let rollback = gui_notice(&Err(MigrationError::DestinationRollbackFailed([
        Some(RecordStatus::Unknown),
        None,
    ])))
    .unwrap();
    assert!(rollback.text.contains("删除标记无法撤销"));
    assert!(rollback.text.contains("subscriptions-v2.bin  无法确认"));
    assert!(!rollback.text.contains("standalone-v1.bin"));
    assert!(!rollback.text.contains("导入成功"));
    assert_eq!(rollback.flags, MB_ICONERROR);
}
