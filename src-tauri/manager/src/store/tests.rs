use super::*;
use crate::model::{Binding, Node, Source, TrustedCore};
use serde_json::json;
use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::PathBuf;
use std::ptr::null_mut;
use tempfile::{Builder, TempDir};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
};
use windows_sys::Win32::System::IO::DeviceIoControl;

const SOURCE: &str = "00000000-0000-4000-8000-000000000001";
const NODE: &str = "00000000-0000-4000-8000-000000000002";
const BINDING: &str = "00000000-0000-4000-8000-000000000003";
const MISSING_NODE: &str = "00000000-0000-4000-8000-000000000004";
const CANARY: &str = "SYNTHETIC-S-TEST-CANARY";

fn sandbox() -> TempDir {
    let repo = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    let base = repo.join(".runtime").join("rust-full");
    let _directories = Directory::profile(&base).unwrap();
    Builder::new()
        .prefix("store-test-")
        .tempdir_in(base)
        .unwrap()
}

fn pair_path(profile: &Path) -> PathBuf {
    profile.join("store").join(LIVE_DIR).join(PAIR_FILE)
}

fn fixture(revision: u64) -> (State, Preferences) {
    let state = State {
        revision,
        subscription_route: Some(json!({"mode": "node", "nodeId": MISSING_NODE})),
        sources: vec![Source {
            id: SOURCE.into(),
            subscription_name: "Fixture".into(),
            url: format!("https://example.com/feed?token={CANARY}"),
            last_read_at: "2026-01-01T12:30:00.000Z".into(),
            groups: vec![],
            skipped_count: None,
            usage: None,
            auto_update_minutes: None,
        }],
        nodes: vec![Node {
            id: NODE.into(),
            source_id: SOURCE.into(),
            name: "Fixture".into(),
            raw_mapping: json!({"name": "Fixture", "password": CANARY}),
            source_status: "present".into(),
        }],
        port_bindings: vec![Binding {
            id: BINDING.into(),
            port: 18210,
            label: "Fixture".into(),
            description: Some("Fixture description".into()),
            group: Some("Fixture group".into()),
            node_id: Some(NODE.into()),
        }],
        ..State::default()
    };
    let prefs = Preferences {
        core: Some(TrustedCore {
            path: format!("{CANARY}.exe"),
            sha256: "c".repeat(64),
        }),
        close_to_tray: true,
        start_hidden: false,
    };
    (state, prefs)
}

fn code<T>(result: Api<T>, expected: &str) {
    assert_eq!(result.err().map(|error| error.code), Some(expected));
}

#[test]
fn import_is_a_single_encrypted_pair_and_retries_without_rewriting() {
    let dir = sandbox();
    let profile = dir.path().join("profile");
    let (state, prefs) = fixture(37);
    fs::create_dir(&profile).unwrap();
    for sibling in ["standalone", "webview"] {
        fs::create_dir(profile.join(sibling)).unwrap();
        fs::write(profile.join(sibling).join("fixture"), b"outside the store").unwrap();
    }
    let store = Store::open(&profile).unwrap();
    assert!(store.read().unwrap() == (State::default(), Preferences::default()));
    assert!(!pair_path(&profile).exists());
    store
        .import_legacy(Some(state.clone()), Some(prefs.clone()))
        .unwrap();
    let encrypted = fs::read(pair_path(&profile)).unwrap();
    assert!(!encrypted
        .windows(CANARY.len())
        .any(|window| window == CANARY.as_bytes()));
    let entries = fs::read_dir(profile.join("store").join(LIVE_DIR))
        .unwrap()
        .count();
    assert_eq!(entries, 1);
    drop(store);

    let reopened = Store::open(&profile).unwrap();
    assert!(reopened.read().unwrap() == (state.clone(), prefs.clone()));
    reopened.import_legacy(Some(state), Some(prefs)).unwrap();
    code(reopened.import_legacy(None, None), "REVISION_CONFLICT");
    assert!(fs::read(pair_path(&profile)).unwrap() == encrypted);
    for sibling in ["standalone", "webview"] {
        assert_eq!(
            fs::read(profile.join(sibling).join("fixture")).unwrap(),
            b"outside the store"
        );
    }
}

#[test]
fn old_encrypted_pair_without_start_hidden_reopens_and_accepts_an_opt_in() {
    let dir = sandbox();
    let path = pair_path(dir.path());
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let plaintext = br#"{"version":1,"imported":false,"state":{"schemaVersion":2,"revision":19,"sources":[],"nodes":[],"portBindings":[]},"preferences":{"core":null,"closeToTray":true}}"#;
    let encrypted = windows::dpapi(plaintext, true).unwrap();
    fs::write(&path, encrypted.bytes()).unwrap();

    let store = Store::open(dir.path()).unwrap();
    let (state, mut prefs) = store.read().unwrap();
    assert_eq!(state.revision, 19);
    assert!(prefs.close_to_tray);
    assert!(!prefs.start_hidden);
    assert_eq!(fs::read(&path).unwrap().as_slice(), encrypted.bytes());

    prefs.start_hidden = true;
    store.commit(19, &state, &prefs).unwrap();
    drop(store);
    assert!(Store::open(dir.path()).unwrap().read().unwrap() == (state, prefs));
}

#[test]
fn rejects_malformed_legacy_before_publication_and_can_retry() {
    let dir = sandbox();
    let store = Store::open(dir.path()).unwrap();
    let (state, prefs) = fixture(19);
    let mut bad_state = state.clone();
    bad_state.port_bindings[0].node_id = Some(MISSING_NODE.into());
    code(
        store.import_legacy(Some(bad_state), Some(prefs.clone())),
        "VALIDATION_FAILED",
    );
    let mut bad_prefs = prefs.clone();
    bad_prefs.core.as_mut().unwrap().sha256.clear();
    code(
        store.import_legacy(Some(state.clone()), Some(bad_prefs)),
        "VALIDATION_FAILED",
    );
    assert!(!dir.path().join("store").join(INITIAL_STAGE).exists());
    assert!(!pair_path(dir.path()).exists());
    store.import_legacy(None, Some(prefs.clone())).unwrap();
    assert!(store.read().unwrap() == (State::default(), prefs));
}

#[test]
fn ignores_unpublished_stage_after_restart_and_validates_replacement() {
    let dir = sandbox();
    let store = Store::open(dir.path()).unwrap();
    drop(store);
    let stage = dir.path().join("store").join(INITIAL_STAGE);
    fs::create_dir(&stage).unwrap();
    fs::write(stage.join(PAIR_FILE), b"interrupted synthetic write").unwrap();

    let store = Store::open(dir.path()).unwrap();
    let (state, _) = fixture(22);
    assert!(store.read().unwrap() == (State::default(), Preferences::default()));
    assert!(!pair_path(dir.path()).exists());
    store.import_legacy(Some(state.clone()), None).unwrap();
    drop(store);
    assert!(!stage.exists());
    assert!(Store::open(dir.path()).unwrap().read().unwrap() == (state, Preferences::default()));
}

#[test]
fn blocked_replace_preserves_old_pair_then_retry_publishes_both() {
    let dir = sandbox();
    let store = Store::open(dir.path()).unwrap();
    let (old, old_prefs) = fixture(1);
    store.commit(0, &old, &old_prefs).unwrap();
    let path = pair_path(dir.path());
    let original = fs::read(&path).unwrap();
    let blocker = fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(&path)
        .unwrap();
    let (mut new, new_prefs) = (fixture(2).0, Preferences::default());
    new.port_bindings[0].label = "changed".into();
    code(store.commit(1, &new, &new_prefs), "STORAGE_WRITE_FAILED");
    assert!(fs::read(&path).unwrap() == original);
    assert!(store.read().unwrap() == (old, old_prefs));
    drop(blocker);
    drop(store);

    let reopened = Store::open(dir.path()).unwrap();
    code(reopened.commit(0, &new, &new_prefs), "REVISION_CONFLICT");
    assert!(fs::read(&path).unwrap() == original);
    let mut jumped = new.clone();
    jumped.revision = 3;
    code(reopened.commit(1, &jumped, &new_prefs), "VALIDATION_FAILED");
    assert!(fs::read(&path).unwrap() == original);
    reopened.commit(1, &new, &new_prefs).unwrap();
    assert!(reopened.read().unwrap() == (new.clone(), new_prefs));
    let new_prefs = Preferences {
        close_to_tray: true,
        ..Preferences::default()
    };
    reopened.commit(2, &new, &new_prefs).unwrap();
    drop(reopened);
    assert!(Store::open(dir.path()).unwrap().read().unwrap() == (new, new_prefs));
}

#[test]
fn exclusive_open_and_concurrent_revision_check() {
    let dir = sandbox();
    let store = Store::open(dir.path()).unwrap();
    code(Store::open(dir.path()), "BUSY");
    std::thread::scope(|scope| {
        let commit = |tray| {
            let prefs = Preferences {
                close_to_tray: tray,
                ..Preferences::default()
            };
            store.commit(
                0,
                &State {
                    revision: 1,
                    ..State::default()
                },
                &prefs,
            )
        };
        let first = scope.spawn(move || commit(false));
        let second = scope.spawn(move || commit(true));
        let (first, second) = (first.join().unwrap(), second.join().unwrap());
        assert!(
            matches!((first, second), (Ok(()), Err(error)) | (Err(error), Ok(())) if error.code == "REVISION_CONFLICT")
        );
    });
    drop(store);
    assert_eq!(
        Store::open(dir.path()).unwrap().read().unwrap().0.revision,
        1
    );
}

#[test]
fn rejects_alternates_missing_pair_and_invalid_ciphertext() {
    let dir = sandbox();
    let store = Store::open(dir.path()).unwrap();
    let alternate = dir.path().join("store").join("state.dpapi");
    fs::write(&alternate, b"alternate synthetic data").unwrap();
    code(store.read(), "STORAGE_CORRUPT");
    fs::remove_file(alternate).unwrap();

    let (state, prefs) = fixture(1);
    store.commit(0, &state, &prefs).unwrap();
    drop(store);
    let path = pair_path(dir.path());
    fs::write(&path, b"invalid ciphertext").unwrap();
    code(Store::open(dir.path()), "STORAGE_DECRYPT_FAILED");
    assert_eq!(fs::read(&path).unwrap(), b"invalid ciphertext");
    fs::remove_file(&path).unwrap();
    code(Store::open(dir.path()), "STORAGE_CORRUPT");
    assert!(!path.exists());
}

#[test]
fn rejects_even_decryptable_records_with_wrong_format_or_references() {
    let dir = sandbox();
    let (mut state, prefs) = fixture(1);
    let store = Store::open(dir.path()).unwrap();
    store.commit(0, &state, &prefs).unwrap();
    let path = pair_path(dir.path());
    let previous = fs::read(&path).unwrap();
    state.nodes.clear();
    for record in [
        json!({"version": FORMAT_VERSION + 1, "imported": false, "state": State::default(), "preferences": prefs}),
        json!({"version": FORMAT_VERSION, "imported": false, "state": state, "preferences": prefs}),
        json!({"version": FORMAT_VERSION, "imported": false, "state": State::default()}),
    ] {
        let malformed = windows::dpapi(&serde_json::to_vec(&record).unwrap(), true).unwrap();
        fs::write(&path, malformed.bytes()).unwrap();
        code(store.read(), "STORAGE_CORRUPT");
        code(
            store.commit(1, &State::default(), &prefs),
            "STORAGE_CORRUPT",
        );
        assert!(fs::read(&path).unwrap() == malformed.bytes());
    }
    fs::write(&path, previous).unwrap();
    assert_eq!(store.read().unwrap().0.revision, 1);
}

#[test]
fn rejects_hard_linked_pair_without_changing_external_bytes() {
    let dir = sandbox();
    let profile = dir.path().join("profile");
    let store = Store::open(&profile).unwrap();
    let (state, prefs) = fixture(1);
    store.commit(0, &state, &prefs).unwrap();
    let path = pair_path(&profile);
    let peer = dir.path().join("hard-link");
    let original = fs::read(&path).unwrap();
    fs::hard_link(&path, &peer).unwrap();
    code(store.read(), "STORAGE_CORRUPT");
    code(store.commit(1, &state, &prefs), "STORAGE_CORRUPT");
    assert!(fs::read(&peer).unwrap() == original);
}

#[test]
fn rejects_junctions_in_profile_ancestry_and_live_directory() {
    let dir = sandbox();
    let external = dir.path().join("external");
    fs::create_dir(&external).unwrap();
    let alias = dir.path().join("alias");
    junction(&alias, &external);
    code(Store::open(&alias.join("would-escape")), "STORAGE_CORRUPT");
    assert!(!external.join("would-escape").exists());
    fs::remove_dir(&alias).unwrap();

    let profile = dir.path().join("profile");
    drop(Store::open(&profile).unwrap());
    let alias = profile.join("store").join(LIVE_DIR);
    junction(&alias, &external);
    code(Store::open(&profile), "STORAGE_CORRUPT");
    assert!(!external.join(PAIR_FILE).exists());
    fs::remove_dir(&alias).unwrap();
}

fn junction(path: &Path, target: &Path) {
    // NTFS directory junctions can be created by the fixture owner without symlink privilege.
    const FSCTL_SET_REPARSE_POINT: u32 = 0x0009_00a4;
    const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xa000_0003;
    fs::create_dir(path).unwrap();
    let directory = fs::OpenOptions::new()
        .write(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .unwrap();
    let print_name: Vec<_> = target.as_os_str().encode_wide().collect();
    let substitute: Vec<_> = OsStr::new(r"\??\")
        .encode_wide()
        .chain(print_name.iter().copied())
        .collect();
    let substitute_len = u16::try_from(substitute.len() * 2).unwrap();
    let print_len = u16::try_from(print_name.len() * 2).unwrap();
    let mut reparse = IO_REPARSE_TAG_MOUNT_POINT.to_le_bytes().to_vec();
    for word in [
        8 + substitute_len + 2 + print_len + 2,
        0,
        0,
        substitute_len,
        substitute_len + 2,
        print_len,
    ] {
        reparse.extend(word.to_le_bytes());
    }
    for word in substitute
        .into_iter()
        .chain([0])
        .chain(print_name)
        .chain([0])
    {
        reparse.extend(word.to_le_bytes());
    }
    let mut returned = 0;
    let success = unsafe {
        DeviceIoControl(
            directory.as_raw_handle(),
            FSCTL_SET_REPARSE_POINT,
            reparse.as_ptr().cast(),
            reparse.len() as u32,
            null_mut(),
            0,
            &mut returned,
            null_mut(),
        )
    };
    assert_ne!(success, 0, "{}", io::Error::last_os_error());
}
