#![cfg(all(windows, target_arch = "x86_64"))]

#[path = "migration/electron.rs"]
mod electron;
#[path = "migration/store.rs"]
mod store;

use electron::Electron;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
};
use store::{migrate, reopen, Fault};

const SOURCES: [&str; 2] = ["subscriptions-v2.bin", "standalone-v1.bin"];

#[derive(Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Pair {
    state: Value,
    preferences: Value,
}

#[derive(Debug, PartialEq)]
enum Error {
    Setup,
    Pipe,
    SourceRead,
    SourceDecrypt,
    SourceSchema,
    Destination,
    Write,
    Interrupted,
}

fn ciphertext(directory: &Path, files: [&str; 2]) -> [Vec<u8>; 2] {
    files.map(|name| fs::read(directory.join(name)).expect("read owned ciphertext"))
}

fn same_ciphertext(directory: &Path, files: [&str; 2], expected: &[Vec<u8>; 2]) {
    assert!(
        &ciphertext(directory, files) == expected,
        "ciphertext changed"
    );
}

fn require_no_destination(path: &Path) {
    assert!(
        matches!(fs::symlink_metadata(path), Err(error) if error.kind() == std::io::ErrorKind::NotFound),
        "destination unexpectedly visible"
    );
}

fn reject_source(electron: &Electron, state: &Path, bad: &[u8], expected: Error) {
    fs::write(state, bad).expect("inject bad source");
    let profile = state.parent().expect("fixture profile");
    let before = ciphertext(profile, SOURCES);
    let destination = electron.path().join("rejected-source");
    assert_eq!(
        migrate(&destination, || electron.export(), Fault::None).err(),
        Some(expected)
    );
    require_no_destination(&destination);
    same_ciphertext(profile, SOURCES, &before);
}

fn verify_missing_sources(electron: &Electron, profile: &Path, expected: &Pair) {
    for (index, present) in [[true, false], [false, true], [false, false]]
        .into_iter()
        .enumerate()
    {
        let parked = SOURCES.map(|name| electron.path().join(format!("parked-{name}")));
        let mut snapshots = [None, None];
        for (i, name) in SOURCES.iter().enumerate() {
            let source = profile.join(name);
            if present[i] {
                snapshots[i] = Some(fs::read(source).expect("snapshot present source"));
            } else {
                fs::rename(source, &parked[i]).expect("park encrypted source");
            }
        }
        let destination = electron.path().join(format!("missing-{index}"));
        let pair = migrate(&destination, || electron.export(), Fault::None)
            .expect("migrate missing-file combination");
        let empty_state =
            json!({"schemaVersion":2,"revision":0,"sources":[],"nodes":[],"portBindings":[]});
        let empty_preferences = json!({"core":null,"closeToTray":false});
        assert!(
            &pair.state
                == if present[0] {
                    &expected.state
                } else {
                    &empty_state
                },
            "missing state semantics"
        );
        assert!(
            &pair.preferences
                == if present[1] {
                    &expected.preferences
                } else {
                    &empty_preferences
                },
            "missing preferences semantics"
        );
        for (i, name) in SOURCES.iter().enumerate() {
            let source = profile.join(name);
            if let Some(ref bytes) = snapshots[i] {
                assert!(
                    fs::read(source).expect("read present source") == *bytes,
                    "existing source changed"
                );
            } else {
                require_no_destination(&source);
                fs::rename(&parked[i], source).expect("restore encrypted source");
            }
        }
    }
}

fn verify_failed_publish(electron: &Electron, expected: &Pair, destination: &Path) {
    assert_eq!(
        migrate(destination, || electron.export(), Fault::Write).err(),
        Some(Error::Write),
        "second file must fail after staging the first"
    );
    require_no_destination(destination);
    assert_eq!(
        migrate(destination, || electron.export(), Fault::BeforePublish).err(),
        Some(Error::Interrupted)
    );
    require_no_destination(destination);
    let stages: Vec<PathBuf> = fs::read_dir(electron.path())
        .expect("inspect staging")
        .map(|entry| entry.expect("read owned entry").path())
        .filter(|path| {
            path.file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with("stage-"))
        })
        .collect();
    assert_eq!(
        stages.len(),
        1,
        "failed write leaked a stage or interruption lost its stage"
    );
    assert!(
        reopen(&stages[0]).expect("reopen abandoned stage") == *expected,
        "interrupted stage contents"
    );
}

fn verify_damaged_destination(
    electron: &Electron,
    destination: &Path,
    other: &Path,
    committed: &[Vec<u8>; 2],
) {
    let damaged = destination.join(store::FILES[1]);
    let parked = electron.path().join("parked-destination.dpapi");
    fs::rename(&damaged, &parked).expect("park encrypted destination file");
    let no_export = || panic!("existing destination must never read the legacy profile");
    assert_eq!(
        migrate(destination, no_export, Fault::None).err(),
        Some(Error::Destination)
    );
    require_no_destination(&damaged);
    assert!(
        fs::read(destination.join(store::FILES[0])).expect("keep surviving data") == committed[0]
    );
    fs::rename(parked, &damaged).expect("restore encrypted destination file");

    let mixed = fs::read(other.join(store::FILES[1])).expect("read unrelated group member");
    for bad in [vec![0; 17], mixed] {
        fs::write(&damaged, bad).expect("damage test destination");
        let before = ciphertext(destination, store::FILES);
        assert_eq!(
            migrate(destination, no_export, Fault::None).err(),
            Some(Error::Destination)
        );
        same_ciphertext(destination, store::FILES, &before);
    }
    fs::write(damaged, &committed[1]).expect("restore encrypted destination");
}

#[test]
fn migrates_isolated_electron_pair_once_and_recovers_safely() {
    let electron =
        Electron::prepare().expect("prepare verified stock Electron and empty test profile");
    let expected = electron
        .seed()
        .expect("seed schema-valid synthetic encrypted pair");
    let state = &expected.state;
    let bindings = state["portBindings"].as_array().expect("fixture bindings");
    assert!(
        state["revision"] == 37 && bindings.len() == 3,
        "populated fixture"
    );
    assert!(
        bindings[0]["port"] == 10809 && bindings[1]["port"] == 10808,
        "non-sorted fixture order"
    );
    assert!(
        bindings[1]["nodeId"] == state["nodes"][0]["id"],
        "bound missing fixture node"
    );
    assert!(
        state["nodes"][0]["sourceId"] == state["sources"][1]["id"],
        "fixture source reference"
    );
    assert!(
        state["nodes"][0]["sourceStatus"] == "missing",
        "fixture has missing catalog entry"
    );
    assert!(
        state["subscriptionRoute"]["nodeId"] != state["nodes"][0]["id"]
            && state["subscriptionRoute"]["nodeId"] != state["nodes"][1]["id"],
        "stale fixture download route"
    );
    assert!(
        expected.preferences["closeToTray"] == true && expected.preferences["core"].is_object(),
        "populated core trust fixture"
    );

    let profile = electron.path().join("user-data");
    let original = ciphertext(&profile, SOURCES);
    let destination = electron.path().join("migrated");
    verify_failed_publish(&electron, &expected, &destination);
    same_ciphertext(&profile, SOURCES, &original);

    let migrated =
        migrate(&destination, || electron.export(), Fault::None).expect("publish on retry");
    assert!(
        migrated == expected,
        "preserve all fields, array order and references"
    );
    let committed = ciphertext(&destination, store::FILES);
    assert!(
        committed[0] != original[0] && committed[1] != original[1],
        "new ciphertext differs from legacy"
    );
    let idempotent = migrate(
        &destination,
        || panic!("retry must not reimport"),
        Fault::None,
    )
    .expect("reopen committed group");
    assert!(idempotent == expected, "retry preserves migrated values");
    same_ciphertext(&destination, store::FILES, &committed);

    let other = electron.path().join("interrupted-after-publish");
    assert_eq!(
        migrate(&other, || electron.export(), Fault::AfterPublish).err(),
        Some(Error::Interrupted)
    );
    let after_publish = ciphertext(&other, store::FILES);
    let recovered = migrate(
        &other,
        || panic!("committed interruption must not reimport"),
        Fault::None,
    )
    .expect("recover committed group");
    assert!(
        recovered == expected,
        "interruption after publish retains both records"
    );
    same_ciphertext(&other, store::FILES, &after_publish);
    verify_damaged_destination(&electron, &destination, &other, &committed);
    same_ciphertext(&profile, SOURCES, &original);

    let state_path = profile.join(SOURCES[0]);
    reject_source(&electron, &state_path, &[0; 17], Error::SourceDecrypt);
    for name in [
        "unknown-version.bin",
        "dangling-binding.bin",
        "malformed-json.bin",
    ] {
        let invalid = fs::read(electron.path().join("rejected").join(name))
            .expect("read schema-invalid ciphertext fixture");
        reject_source(&electron, &state_path, &invalid, Error::SourceSchema);
    }
    let parked = electron.path().join("invalid-source.dpapi");
    fs::rename(&state_path, parked).expect("park invalid encrypted fixture");
    fs::create_dir(&state_path).expect("substitute directory for source file");
    let retry = electron.path().join("rejected-source");
    assert_eq!(
        migrate(&retry, || electron.export(), Fault::None).err(),
        Some(Error::SourceRead)
    );
    require_no_destination(&retry);
    assert!(
        state_path.is_dir(),
        "unreadable source remained a directory"
    );
    fs::remove_dir(&state_path).expect("remove test blocker");
    fs::write(&state_path, &original[0]).expect("restore synthetic source");
    assert!(
        migrate(&retry, || electron.export(), Fault::None).expect("retry after source repair")
            == expected
    );
    verify_missing_sources(&electron, &profile, &expected);
    same_ciphertext(&profile, SOURCES, &original);
    same_ciphertext(&destination, store::FILES, &committed);
    electron.close().expect("clean up test-owned runtime");
}
