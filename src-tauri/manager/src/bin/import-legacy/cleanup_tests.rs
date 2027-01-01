use super::super::{pair_digest, verify_pair, with_verified_destination, Store};
use super::*;

fn fixture() -> tempfile::TempDir {
    let project = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .unwrap();
    let base = Directory::open(&project.join(".runtime/rust-full")).expect("isolated test root");
    super::super::workspace(&base.path).expect("new isolated test workspace")
}

fn seed(source: &Directory, present: [bool; 2]) -> [Option<LegacyRecord>; 2] {
    std::array::from_fn(|index| {
        present[index].then(|| {
            let path = source.path.join(RECORDS[index]);
            fs::write(&path, RECORDS[index]).expect("write isolated synthetic ciphertext");
            open(&path, RECORDS[index].as_bytes())
        })
    })
}

fn open(path: &Path, bytes: &[u8]) -> LegacyRecord {
    let mut record = LegacyRecord::open(path).unwrap().unwrap();
    record.digest = Sha256::digest(bytes).into();
    record
}

fn expected_records(source: &Directory, present: [bool; 2]) {
    for (name, present) in RECORDS.into_iter().zip(present) {
        if present {
            assert_eq!(fs::read(source.path.join(name)).unwrap(), name.as_bytes());
        } else {
            require_absent(&source.path.join(name), "unexpected record").unwrap();
        }
    }
}

#[test]
fn verified_destination_remains_pinned_through_cleanup() {
    let fixture = fixture();
    let destination = fixture.path().join("local").join("data");
    let store = Store::open(&destination).unwrap();
    store.import_legacy(None, None).unwrap();
    let (state, prefs) = store.read().unwrap();
    let expected = pair_digest(&state, &prefs).unwrap();
    let current = destination.join("store").join("current");
    let pair = current.join("pair.dpapi");
    let committed = fs::read(&pair).unwrap();
    let renamed_pair = current.join("renamed.dpapi");
    let renamed_current = current.with_file_name("renamed-current");
    let source = Directory::open(&fixture.path().join("profile")).unwrap();
    let records = seed(&source, [true; 2]);

    let assert_protected = || {
        assert!(
            OpenOptions::new().write(true).open(&pair).is_err(),
            "direct write access succeeded after verification"
        );
        assert!(fs::remove_file(&pair).is_err(), "direct delete succeeded");
        assert!(
            fs::rename(&pair, &renamed_pair).is_err(),
            "direct rename succeeded"
        );
        assert!(
            fs::rename(&current, &renamed_current).is_err(),
            "store/current rename succeeded"
        );
    };
    let outcome = with_verified_destination(&destination, &store, expected, |store_root| {
        assert_protected();
        let outcome = after_import(
            &source,
            store_root,
            records,
            Confirmation::Delete,
            || verify_pair(&store, expected),
            set_disposition,
        );
        assert_protected();
        outcome
    });
    assert_eq!(outcome, Ok(Cleanup::Removed));
    expected_records(&source, [false; 2]);
    assert_eq!(fs::read(&pair).unwrap(), committed);

    fs::rename(&current, &renamed_current).unwrap();
    fs::rename(&renamed_current, &current).unwrap();
    fs::rename(&pair, &renamed_pair).unwrap();
    fs::rename(&renamed_pair, &pair).unwrap();
    let writer = OpenOptions::new().write(true).open(&pair).unwrap();
    assert_eq!(
        with_verified_destination(&destination, &store, expected, |_| panic!(
            "destination already open for writing"
        )),
        Err::<(), _>("DESTINATION_VERIFY_FAILED".into())
    );
    drop(writer);
    fs::remove_file(&pair).unwrap();
}

#[test]
fn new_store_entry_after_pinned_read_blocks_cleanup() {
    let fixture = fixture();
    let destination = fixture.path().join("local").join("data");
    let store = Store::open(&destination).unwrap();
    store.import_legacy(None, None).unwrap();
    let (state, prefs) = store.read().unwrap();
    let expected = pair_digest(&state, &prefs).unwrap();
    let source = Directory::open(&fixture.path().join("profile")).unwrap();
    drop(seed(&source, [true; 2]));
    let verify = || verify_pair(&store, expected);

    for name in ["store/extra.tmp", "store/current/extra.tmp"] {
        let extra = destination.join(name);
        let records = RECORDS.map(|name| Some(open(&source.path.join(name), name.as_bytes())));
        let outcome = with_verified_destination(&destination, &store, expected, |store_root| {
            fs::write(&extra, b"foreign entry").unwrap();
            after_import(
                &source,
                store_root,
                records,
                Confirmation::Delete,
                verify,
                |_, _| {
                    panic!("invalid destination must block marking");
                },
            )
        });
        assert!(store.read().is_err());
        assert_eq!(fs::read(&extra).unwrap(), b"foreign entry");
        assert_eq!(outcome, Err("DESTINATION_VERIFY_FAILED".into()));
        expected_records(&source, [true; 2]);
        fs::remove_file(&extra).unwrap();
        verify().unwrap();
    }

    store.import_legacy(None, None).unwrap();
    let records = RECORDS.map(|name| Some(open(&source.path.join(name), name.as_bytes())));
    assert_eq!(
        with_verified_destination(&destination, &store, expected, |store_root| {
            after_import(
                &source,
                store_root,
                records,
                Confirmation::Delete,
                verify,
                set_disposition,
            )
        }),
        Ok(Cleanup::Removed)
    );
    expected_records(&source, [false; 2]);
    verify().unwrap();
}

#[test]
fn new_store_entry_while_marked_withdraws_or_reports_missing_file() {
    let fixture = fixture();
    let destination = fixture.path().join("local").join("data");
    let store = Store::open(&destination).unwrap();
    store.import_legacy(None, None).unwrap();
    let (state, prefs) = store.read().unwrap();
    let expected = pair_digest(&state, &prefs).unwrap();
    let source = Directory::open(&fixture.path().join("profile")).unwrap();
    let verify = || verify_pair(&store, expected);

    for (name, rollback_works) in [
        ("store/extra.tmp", true),
        ("store/current/extra.tmp", false),
    ] {
        let extra = destination.join(name);
        let records = seed(&source, [true; 2]);
        let (mut marked, mut withdrawn) = (0, 0);
        let outcome = with_verified_destination(&destination, &store, expected, |store_root| {
            after_import(
                &source,
                store_root,
                records,
                Confirmation::Delete,
                verify,
                |file, delete| {
                    if delete {
                        assert!(set_disposition(file, true));
                        marked += 1;
                        if marked == 1 {
                            fs::write(&extra, b"foreign entry during marks").unwrap();
                        }
                        true
                    } else {
                        withdrawn += 1;
                        (rollback_works || withdrawn != 1) && set_disposition(file, false)
                    }
                },
            )
        });
        assert_eq!((marked, withdrawn), (2, 2));
        let expected_error = if rollback_works {
            MigrationError::Code("DESTINATION_VERIFY_FAILED")
        } else {
            MigrationError::DestinationRollbackFailed([
                Some(RecordStatus::Absent),
                Some(RecordStatus::Present),
            ])
        };
        assert_eq!(outcome, Err(expected_error));
        assert_eq!(fs::read(&extra).unwrap(), b"foreign entry during marks");
        assert!(store.read().is_err());
        expected_records(&source, [rollback_works, true]);
        fs::remove_file(&extra).unwrap();
        verify().unwrap();
    }
}

fn entry_added_after_final_read(relative: &str, rollback_works: bool) {
    use std::cell::Cell;

    let fixture = fixture();
    let destination = fixture.path().join("local").join("data");
    let store = Store::open(&destination).unwrap();
    store.import_legacy(None, None).unwrap();
    let (state, prefs) = store.read().unwrap();
    let expected = pair_digest(&state, &prefs).unwrap();
    let source = Directory::open(&fixture.path().join("profile")).unwrap();
    let records = seed(&source, [true; 2]);
    let extra = destination.join(relative);
    let checks = Cell::new(0);
    let marks = Cell::new(0);
    let mut withdrawals = 0;

    let result = with_verified_destination(&destination, &store, expected, |store_root| {
        after_import(
            &source,
            store_root,
            records,
            Confirmation::Delete,
            || {
                verify_pair(&store, expected)?;
                checks.set(checks.get() + 1);
                if checks.get() == 2 {
                    assert_eq!(marks.get(), 2);
                    fs::write(&extra, b"added after final read").unwrap();
                }
                Ok(())
            },
            |file, delete| {
                if delete {
                    assert!(set_disposition(file, true));
                    marks.set(marks.get() + 1);
                    true
                } else {
                    withdrawals += 1;
                    (rollback_works || withdrawals != 1) && set_disposition(file, false)
                }
            },
        )
    });
    assert_eq!(checks.get(), 2);
    assert_eq!(fs::read(&extra).unwrap(), b"added after final read");
    assert!(store.read().is_err());
    let error = if rollback_works {
        MigrationError::Code("DESTINATION_VERIFY_FAILED")
    } else {
        MigrationError::DestinationRollbackFailed([
            Some(RecordStatus::Absent),
            Some(RecordStatus::Present),
        ])
    };
    assert_eq!(result, Err(error));
    assert_eq!(withdrawals, 2);
    expected_records(&source, [rollback_works, true]);
    fs::remove_file(extra).unwrap();
    verify_pair(&store, expected).unwrap();
    store.import_legacy(None, None).unwrap();
}

#[test]
fn entry_added_after_final_read_in_store_withdraws_marks() {
    entry_added_after_final_read("store/late.tmp", true);
}

#[test]
fn entry_added_after_final_read_in_current_withdraws_marks() {
    entry_added_after_final_read("store/current/late.tmp", true);
}

#[test]
fn entry_added_after_final_read_with_failed_withdrawal_reports_missing_file() {
    entry_added_after_final_read("store/current/late.tmp", false);
}

#[test]
fn unavailable_watch_only_blocks_affirmative_cleanup() {
    let fixture = fixture();
    let source = Directory::open(&fixture.path().join("profile")).unwrap();
    let missing_store = fixture.path().join("local/missing-store");
    drop(seed(&source, [true; 2]));
    for (confirmation, expected) in [
        (Confirmation::Keep, Ok(Cleanup::Kept)),
        (
            Confirmation::Unavailable,
            Ok(Cleanup::Unfinished(
                "LEGACY_CLEANUP_CONFIRMATION_FAILED",
                [Some(RecordStatus::Present), Some(RecordStatus::Present)],
            )),
        ),
        (
            Confirmation::Delete,
            Err("DESTINATION_VERIFY_FAILED".into()),
        ),
    ] {
        let records = RECORDS.map(|name| Some(open(&source.path.join(name), name.as_bytes())));
        let result = after_import(
            &source,
            &missing_store,
            records,
            confirmation,
            || panic!("cleanup cannot reverify without an active watch"),
            |_, _| panic!("cleanup cannot mark without an active watch"),
        );
        assert_eq!(result, expected);
        expected_records(&source, [true; 2]);
    }
}

#[test]
fn no_answer_legacy_activity_and_newly_created_record_preserve_originals() {
    let fixture = fixture();
    let source = Directory::open(&fixture.path().join("profile")).unwrap();
    let records = seed(&source, [true, true]);
    assert_eq!(
        after_import(
            &source,
            &fixture.path().join("local"),
            records,
            Confirmation::Unavailable,
            || Ok(()),
            set_disposition
        ),
        Ok(Cleanup::Unfinished(
            "LEGACY_CLEANUP_CONFIRMATION_FAILED",
            [Some(RecordStatus::Present), Some(RecordStatus::Present)],
        ))
    );
    expected_records(&source, [true, true]);

    let records = seed(&source, [true, true]);
    let lock = source.path.join("lockfile");
    fs::write(&lock, b"synthetic legacy startup").unwrap();
    assert_eq!(
        after_import(
            &source,
            &fixture.path().join("local"),
            records,
            Confirmation::Delete,
            || Ok(()),
            set_disposition
        ),
        Ok(Cleanup::Unfinished(
            "LEGACY_CLEANUP_SOURCE_BUSY",
            [Some(RecordStatus::Present), Some(RecordStatus::Present)],
        ))
    );
    expected_records(&source, [true, true]);
    assert_eq!(fs::read(&lock).unwrap(), b"synthetic legacy startup");
    fs::remove_file(&lock).unwrap();

    fs::remove_file(source.path.join(RECORDS[1])).unwrap();
    let records = seed(&source, [true, false]);
    let added = source.path.join(RECORDS[1]);
    fs::write(&added, b"later same-name file").unwrap();
    assert_eq!(
        after_import(
            &source,
            &fixture.path().join("local"),
            records,
            Confirmation::Delete,
            || Ok(()),
            set_disposition
        ),
        Ok(Cleanup::Unfinished(
            "LEGACY_CLEANUP_SOURCE_CHANGED",
            [Some(RecordStatus::Present), None]
        ))
    );
    assert_eq!(fs::read(added).unwrap(), b"later same-name file");
    assert_eq!(
        fs::read(source.path.join(RECORDS[0])).unwrap(),
        RECORDS[0].as_bytes()
    );
}

#[test]
fn readonly_reader_lock_and_changed_ciphertext_block_all_marks() {
    let fixture = fixture();
    let source = Directory::open(&fixture.path().join("profile")).unwrap();
    drop(seed(&source, [true; 2]));
    let second = source.path.join(RECORDS[1]);
    let retained = [Some(RecordStatus::Present), Some(RecordStatus::Present)];
    let first = source.path.join(RECORDS[0]);
    let reader = File::open(&second).unwrap();
    let records = [
        Some(open(&first, RECORDS[0].as_bytes())),
        Some(open(&second, RECORDS[1].as_bytes())),
    ];
    assert!(!records[1].as_ref().unwrap().can_delete);
    assert_eq!(
        after_import(
            &source,
            &fixture.path().join("local"),
            records,
            Confirmation::Delete,
            || Ok(()),
            set_disposition
        ),
        Ok(Cleanup::Unfinished("LEGACY_CLEANUP_ACCESS", retained))
    );
    drop(reader);
    expected_records(&source, [true; 2]);

    let original_attrs = fs::metadata(&second).unwrap().permissions();
    let mut attrs = original_attrs.clone();
    attrs.set_readonly(true);
    fs::set_permissions(&second, attrs).unwrap();
    let records = [
        Some(open(&first, RECORDS[0].as_bytes())),
        Some(open(&second, RECORDS[1].as_bytes())),
    ];
    assert_eq!(
        after_import(
            &source,
            &fixture.path().join("local"),
            records,
            Confirmation::Delete,
            || Ok(()),
            set_disposition
        ),
        Ok(Cleanup::Unfinished("LEGACY_CLEANUP_ACCESS", retained))
    );
    assert!(fs::metadata(&second).unwrap().permissions().readonly());
    expected_records(&source, [true; 2]);
    fs::set_permissions(&second, original_attrs).unwrap();

    let records = [
        Some(open(&first, RECORDS[0].as_bytes())),
        Some(open(&second, b"different snapshot bytes")),
    ];
    assert_eq!(
        after_import(
            &source,
            &fixture.path().join("local"),
            records,
            Confirmation::Delete,
            || Ok(()),
            set_disposition
        ),
        Ok(Cleanup::Unfinished(
            "LEGACY_CLEANUP_SOURCE_CHANGED",
            retained
        ))
    );
    expected_records(&source, [true; 2]);
}

#[test]
fn failed_second_mark_withdraws_first_or_reports_incomplete_rollback() {
    let fixture = fixture();
    let source = Directory::open(&fixture.path().join("profile")).unwrap();
    for rollback_works in [true, false] {
        let records = seed(&source, [true; 2]);
        preflight(&source, &records).unwrap();
        let mut calls = 0;
        let result = mark_records(
            &records,
            |file, delete| {
                calls += 1;
                match calls {
                    1 => {
                        assert!(delete);
                        set_disposition(file, true)
                    }
                    2 => {
                        assert!(delete);
                        false
                    }
                    3 => {
                        assert!(!delete);
                        rollback_works && set_disposition(file, false)
                    }
                    _ => panic!("unexpected disposition"),
                }
            },
            || Ok(()),
        );
        assert_eq!(calls, 3);
        let (code, first) = if rollback_works {
            ("LEGACY_CLEANUP_MARK_FAILED", RecordStatus::Present)
        } else {
            ("LEGACY_CLEANUP_ROLLBACK_FAILED", RecordStatus::Absent)
        };
        assert_eq!(
            finish(&source, records, result),
            Ok(Cleanup::Unfinished(
                code,
                [Some(first), Some(RecordStatus::Present)]
            ))
        );
        expected_records(&source, [rollback_works, true]);
    }
}
