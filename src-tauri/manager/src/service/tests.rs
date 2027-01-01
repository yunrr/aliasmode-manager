use super::*;
use crate::model::{Node, Source, TrustedCore};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::windows::fs::OpenOptionsExt;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::sync_channel;
use std::thread;

const SOURCE: &str = "10000000-0000-4000-8000-000000000001";
const NODE: &str = "10000000-0000-4000-8000-000000000002";
const SAFE_TARGET: &str = "https://synthetic.example.com/subscription";
const REJECTED_TARGET: &str = "https://127.0.0.1/?fixture=credential";
const WAIT: Duration = Duration::from_secs(10);

type Picker = dyn Fn(&Cancel) -> Api<Option<TrustedCore>> + Send + Sync;
type Approval = dyn Fn(&Cancel) -> Api<bool> + Send + Sync;

struct Native {
    pick: Box<Picker>,
    confirm: Box<Approval>,
    tray_calls: AtomicUsize,
    tray_refused: AtomicBool,
    confirmations: AtomicUsize,
}

impl Default for Native {
    fn default() -> Self {
        Self {
            pick: Box::new(|_| Ok(None)),
            confirm: Box::new(|_| Ok(false)),
            tray_calls: AtomicUsize::new(0),
            tray_refused: AtomicBool::new(false),
            confirmations: AtomicUsize::new(0),
        }
    }
}

impl Platform for Native {
    fn choose_core(&self, cancel: &Cancel) -> Api<Option<TrustedCore>> {
        (self.pick)(cancel)
    }

    fn confirm_subscription_node(&self, cancel: &Cancel) -> Api<bool> {
        self.confirmations.fetch_add(1, Ordering::SeqCst);
        (self.confirm)(cancel)
    }

    fn set_tray(&self, _: bool) -> bool {
        self.tray_calls.fetch_add(1, Ordering::SeqCst);
        !self.tray_refused.load(Ordering::SeqCst)
    }
}

fn sandbox() -> tempfile::TempDir {
    let base = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join(".runtime")
        .join("rust-full");
    fs::create_dir_all(&base).unwrap();
    tempfile::Builder::new()
        .prefix("service-")
        .tempdir_in(base)
        .unwrap()
}

fn seed(root: &Path, url: &str) {
    let state = State {
        sources: vec![Source {
            id: SOURCE.into(),
            subscription_name: "synthetic source".into(),
            url: url.into(),
            last_read_at: "2024-01-01T00:00:00.000Z".into(),
            groups: Vec::new(),
            skipped_count: None,
            usage: None,
            auto_update_minutes: Some(15),
        }],
        nodes: vec![Node {
            id: NODE.into(),
            source_id: SOURCE.into(),
            name: "synthetic node".into(),
            raw_mapping: json!({"name":"synthetic node", "type":"ss", "server":"node.example.com", "port":443,
                "cipher":"aes-128-gcm", "password":"synthetic credential"}),
            source_status: "present".into(),
        }],
        ..State::default()
    };
    Store::open(root)
        .unwrap()
        .commit(0, &state, &Preferences::default())
        .unwrap();
}

fn pick_fixture(root: &Path) -> (PathBuf, TrustedCore) {
    let image = root.join("mihomo.exe");
    fs::copy(std::env::current_exe().unwrap(), &image).unwrap();
    let trust = crate::core::pin(&image).expect("pin the owned test executable copy");
    (image, trust)
}

fn call(manager: &Arc<Manager>, method: &str, request: Value) -> Api<Value> {
    manager.call(method, request, &Cancel::default(), None)
}

fn ok(manager: &Arc<Manager>, method: &str, request: Value) -> Value {
    call(manager, method, request).unwrap()
}

fn expect_fault(result: Api<Value>, code: &str) {
    assert_eq!(result.expect_err("expected public refusal").code, code);
}

#[test]
fn unknown_temporary_cleanup_stays_visible_and_blocks_core_commands_and_shutdown() {
    let root = sandbox();
    seed(root.path(), SAFE_TARGET);
    let (_, trusted) = pick_fixture(root.path());
    let store = Store::open(root.path()).unwrap();
    let (state, _) = store.read().unwrap();
    store
        .commit(
            0,
            &state,
            &Preferences {
                core: Some(trusted),
                ..Preferences::default()
            },
        )
        .unwrap();
    drop(store);
    let platform = Arc::new(Native::default());
    let manager = Manager::open(root.path(), platform.clone()).unwrap();
    manager.boot().unwrap();
    ok(
        &manager,
        "setSubscriptionRoute",
        json!({"expectedRevision":0,"route":{"mode":"node","nodeId":NODE}}),
    );
    let before = ok(&manager, "getState", json!({}));
    manager.temporary.mark_unknown();

    let status = ok(&manager, "getStandalone", json!({}));
    assert_eq!(status["issue"], "stopFailed");
    assert_eq!(status["phase"], "error");
    assert_eq!(status["ports"], json!([]));
    assert_eq!(
        ok(
            &manager,
            "manageStandalone",
            json!({"action":"restart","expectedRevision":1})
        ),
        status
    );
    expect_fault(
        call(
            &manager,
            "pingNodes",
            json!({"expectedRevision":1,"nodeIds":[NODE]}),
        ),
        "PING_FAILED",
    );
    expect_fault(
        call(
            &manager,
            "updateSubscriptions",
            json!({"expectedRevision":1}),
        ),
        "SUBSCRIPTION_NODE",
    );
    assert_eq!(platform.confirmations.load(Ordering::SeqCst), 0);
    let mut expected = status;
    expected["startHidden"] = json!(true);
    assert_eq!(
        ok(
            &manager,
            "manageStandalone",
            json!({"action":"setStartHidden","enabled":true})
        ),
        expected
    );
    assert_eq!(ok(&manager, "getState", json!({})), before);

    let saved = ok(
        &manager,
        "saveBinding",
        json!({"expectedRevision":1,
        "binding":{"port":21001,"label":"Blocked apply","nodeId":NODE}}),
    );
    assert_eq!(
        saved["bindingApply"],
        json!({"outcome":"failed","issue":"stopFailed"})
    );
    assert_eq!(
        ok(&manager, "manageStandalone", json!({"action":"stop"}))["issue"],
        "stopFailed"
    );
    assert_eq!(manager.shutdown(), Err(STOP_FAILED));
    assert_eq!(manager.shutdown(), Err(STOP_FAILED));
}

#[test]
fn every_method_validates_before_reading_or_taking_the_gate() {
    let root = sandbox();
    let manager = Manager::open(root.path(), Arc::new(Native::default())).unwrap();
    for method in [
        "getState",
        "getStandalone",
        "manageStandalone",
        "saveBinding",
        "selectNode",
        "deleteBinding",
        "waitBindingApply",
        "renameBindingGroup",
        "setPingUrl",
        "moveBinding",
        "pingNodes",
        "saveSubscription",
        "deleteSubscription",
        "updateSubscriptions",
        "setSubscriptionRoute",
        "unregistered",
    ] {
        expect_fault(
            call(&manager, method, json!({"extra":null})),
            "INVALID_REQUEST",
        );
    }
    expect_fault(
        call(
            &manager,
            "manageStandalone",
            json!({"action":"chooseCore","expectedRevision":0}),
        ),
        "NOT_READY",
    );
    expect_fault(call(&manager, "getStandalone", json!({})), "NOT_READY");
    assert_eq!(ok(&manager, "getState", json!({}))["revision"], 0);
    manager.boot().unwrap();
    assert_eq!(
        ok(&manager, "getStandalone", json!({}))["phase"],
        "unconfigured"
    );
    expect_fault(
        call(
            &manager,
            "pingNodes",
            json!({"expectedRevision":0,"nodeIds":[NODE]}),
        ),
        "NOT_READY",
    );
    manager.shutdown().unwrap();
}

#[test]
fn catalog_and_binding_calls_persist_only_committed_safe_dtos() {
    let root = sandbox();
    seed(root.path(), REJECTED_TARGET);
    let manager = Manager::open(root.path(), Arc::new(Native::default())).unwrap();
    manager.boot().unwrap();
    let dto = ok(&manager, "getState", json!({}));
    assert_eq!(dto["nodes"][0]["id"], NODE);
    assert!(dto["nodes"][0].get("rawMapping").is_none());
    assert!(dto["sources"][0].get("url").is_none());
    assert!(!dto.to_string().contains("credential"));

    let save = ok(
        &manager,
        "saveBinding",
        json!({"expectedRevision":0,"deferApply":true,
        "binding":{"port":21001,"label":"First","group":"Old","nodeId":NODE}}),
    );
    let one = save["portBindings"][0]["id"].as_str().unwrap();
    assert_eq!(
        save["bindingApply"],
        json!({"outcome":"pending","issue":null})
    );
    assert_eq!(
        ok(&manager, "waitBindingApply", json!({"expectedRevision":1})),
        json!({"outcome":"unconfigured","issue":null})
    );

    let added = ok(
        &manager,
        "saveBinding",
        json!({"expectedRevision":1,
        "binding":{"port":21002,"label":"Second","group":"Old","nodeId":null}}),
    );
    let two = added["portBindings"][1]["id"].as_str().unwrap();
    assert!(added.get("bindingApply").is_none());
    let renamed = ok(
        &manager,
        "renameBindingGroup",
        json!({"expectedRevision":2,"from":"Old","to":"New"}),
    );
    assert_eq!(renamed["portBindings"][0]["group"], "New");
    assert_eq!(renamed["portBindings"][1]["group"], "New");
    let moved = ok(
        &manager,
        "moveBinding",
        json!({"expectedRevision":3,"bindingId":two,"anchorId":one,"position":"before"}),
    );
    assert_eq!(moved["portBindings"][0]["id"], two);
    expect_fault(
        call(
            &manager,
            "selectNode",
            json!({"expectedRevision":4,"bindingId":one,"nodeId":null}),
        ),
        "VALIDATION_FAILED",
    );
    let edited = ok(
        &manager,
        "saveBinding",
        json!({"expectedRevision":4,"binding":{"id":one,"port":21001,"label":"Edited","nodeId":NODE}}),
    );
    assert!(edited.get("bindingApply").is_none());
    expect_fault(
        call(&manager, "waitBindingApply", json!({"expectedRevision":1})),
        "REVISION_CONFLICT",
    );
    expect_fault(
        call(&manager, "waitBindingApply", json!({"expectedRevision":5})),
        "NOT_FOUND",
    );
    let deleted = ok(
        &manager,
        "deleteBinding",
        json!({"expectedRevision":5,"bindingId":one}),
    );
    assert_eq!(
        deleted["bindingApply"],
        json!({"outcome":"unconfigured","issue":null})
    );
    assert_eq!(deleted["portBindings"].as_array().unwrap().len(), 1);

    let ping = ok(
        &manager,
        "setPingUrl",
        json!({"expectedRevision":6,"url":PING_PRESETS[1]}),
    );
    assert_eq!(ping["pingUrl"], PING_PRESETS[1]);
    let local = ok(
        &manager,
        "setSubscriptionRoute",
        json!({"expectedRevision":7,"route":{"mode":"local","protocol":"socks5","port":21000}}),
    );
    assert_eq!(local["subscriptionRoute"]["protocol"], "socks5");
    let rename = ok(
        &manager,
        "saveSubscription",
        json!({"expectedRevision":8,"id":SOURCE,"subscriptionName":"Renamed"}),
    );
    assert_eq!(rename["sources"][0]["subscriptionName"], "Renamed");
    expect_fault(
        call(
            &manager,
            "saveSubscription",
            json!({"expectedRevision":9,"url":REJECTED_TARGET}),
        ),
        "SUBSCRIPTION_URL",
    );
    let refresh = ok(
        &manager,
        "updateSubscriptions",
        json!({"expectedRevision":9}),
    );
    assert_eq!(
        refresh["results"],
        json!([{"id":SOURCE,"ok":false,
        "error":{"code":"SUBSCRIPTION_URL","stage":"subscription","retryable":false}}])
    );
    assert_eq!(refresh["state"]["revision"], 9);
    let final_state = ok(
        &manager,
        "deleteSubscription",
        json!({"expectedRevision":9,"id":SOURCE}),
    );
    assert_eq!(final_state["sources"], json!([]));
    assert_eq!(final_state["revision"], 10);
    manager.shutdown().unwrap();
    drop(manager);
    let restarted = Manager::open(root.path(), Arc::new(Native::default())).unwrap();
    assert_eq!(ok(&restarted, "getState", json!({})), final_state);
}

#[test]
fn yaml_import_refresh_and_restart_preserve_missing_binding_and_order() {
    // The production loader rejects this loopback literal before dialing. Only
    // this test instance receives the two synthetic YAML responses.
    const FEED_URL: &str = "https://127.0.0.1:1/synthetic-yaml";
    const IMPORT: &str = "proxies:\n  - {name: Edge, type: socks5, server: edge.example.invalid, port: 443}\n  - {name: Backup, type: socks5, server: backup.example.invalid, port: 443}\n";
    const REFRESH: &str =
        "proxies:\n  - {name: Backup, type: socks5, server: backup.example.invalid, port: 8443}\n";
    assert!(!network::public_subscription_target(FEED_URL));
    let root = sandbox();
    let mut manager = Manager::open(root.path(), Arc::new(Native::default())).unwrap();
    let reads = Arc::new(AtomicUsize::new(0));
    let feed_reads = Arc::clone(&reads);
    Arc::get_mut(&mut manager).unwrap().subscription_feed =
        Some(Box::new(move |url, proxy, cancel| {
            cancel.check()?;
            if url != FEED_URL || proxy.is_some() {
                return Err(Fault::new("SUBSCRIPTION_URL", "subscription"));
            }
            let yaml = match feed_reads.fetch_add(1, Ordering::SeqCst) {
                0 => IMPORT,
                1 => REFRESH,
                _ => return Err(Fault::retry("SUBSCRIPTION_FETCH", "subscription")),
            };
            let parsed = crate::parser::parse(yaml, cancel)?;
            if !parsed.providers.is_empty() {
                return Err(Fault::new("SUBSCRIPTION_PROVIDER", "subscription"));
            }
            Ok(parsed.payload)
        }));
    manager.boot().unwrap();

    let imported = ok(
        &manager,
        "saveSubscription",
        json!({
            "expectedRevision":0,"subscriptionName":"Fixture","url":FEED_URL,
        }),
    );
    assert_eq!(imported["revision"], 1);
    assert_eq!(imported["sources"].as_array().unwrap().len(), 1);
    assert_eq!(imported["sources"][0]["nodeCount"], 2);
    let source = imported["sources"][0]["id"].as_str().unwrap();
    let nodes = imported["nodes"].as_array().unwrap();
    assert_eq!(nodes.len(), 2);
    assert_eq!(nodes[0]["name"], "Edge");
    assert_eq!(nodes[1]["name"], "Backup");
    assert!(nodes
        .iter()
        .all(|node| node["sourceId"] == source && node["sourceStatus"] == "present"));
    let edge = nodes[0]["id"].as_str().unwrap();
    let backup = nodes[1]["id"].as_str().unwrap();
    assert_ne!(edge, backup);

    let first = ok(
        &manager,
        "saveBinding",
        json!({
            "expectedRevision":1,"binding":{"port":22101,"label":"Primary","group":"Original","nodeId":null},
        }),
    );
    let first_id = first["portBindings"][0]["id"].as_str().unwrap();
    let selected = ok(
        &manager,
        "selectNode",
        json!({
            "expectedRevision":2,"bindingId":first_id,"nodeId":edge,
        }),
    );
    assert_eq!(selected["portBindings"][0]["nodeId"], edge);
    let second = ok(
        &manager,
        "saveBinding",
        json!({
            "expectedRevision":3,"binding":{"port":22102,"label":"Backup port","group":"Original","nodeId":backup},
        }),
    );
    let second_id = second["portBindings"][1]["id"].as_str().unwrap();
    assert_ne!(first_id, second_id);

    let renamed = ok(
        &manager,
        "renameBindingGroup",
        json!({"expectedRevision":4,"from":"Original","to":"Restored"}),
    );
    assert_eq!(renamed["revision"], 5);
    assert!(renamed.get("bindingApply").is_none());
    let reordered = ok(
        &manager,
        "moveBinding",
        json!({
            "expectedRevision":5,"bindingId":second_id,"anchorId":first_id,"position":"before",
        }),
    );
    assert_eq!(reordered["revision"], 6);
    assert_eq!(reordered["portBindings"][0]["id"], second_id);
    assert!(reordered.get("bindingApply").is_none());

    let refreshed = ok(
        &manager,
        "updateSubscriptions",
        json!({"expectedRevision":6,"id":source}),
    );
    assert_eq!(
        refreshed["results"],
        json!([{"id":source,"ok":true,"error":null}])
    );
    assert_eq!(reads.load(Ordering::SeqCst), 2);
    manager.shutdown().unwrap();
    assert!(!manager.normal_home.exists());
    assert!(!manager.temporary_home.exists());
    drop(manager);

    let restarted = Manager::open(root.path(), Arc::new(Native::default())).unwrap();
    restarted.boot().unwrap();
    let state = ok(&restarted, "getState", json!({}));
    assert_eq!(state, refreshed["state"]);
    assert_eq!(state["revision"], 7);
    assert_eq!(state["sources"][0]["id"], source);
    assert_eq!(state["sources"][0]["nodeCount"], 1);
    let nodes = state["nodes"].as_array().unwrap();
    assert_eq!(nodes.len(), 2);
    assert_eq!(nodes[0]["id"], backup);
    assert_eq!(nodes[0]["sourceId"], source);
    assert_eq!(nodes[0]["sourceStatus"], "present");
    assert_eq!(nodes[1]["id"], edge);
    assert_eq!(nodes[1]["sourceId"], source);
    assert_eq!(nodes[1]["sourceStatus"], "missing");
    assert_eq!(nodes[1]["materializationStatus"], "unsupported");
    assert_eq!(nodes[1]["boundPortCount"], 1);
    assert_eq!(
        state["portBindings"],
        json!([
            {"id":second_id,"port":22102,"label":"Backup port","group":"Restored","nodeId":backup,
                "draftTarget":{"nodeId":backup,"nodeName":"Backup","sourceName":"Fixture"}},
            {"id":first_id,"port":22101,"label":"Primary","group":"Restored","nodeId":edge,
                "draftTarget":{"nodeId":edge,"nodeName":"Edge","sourceName":"Fixture"}},
        ])
    );
    expect_fault(
        call(
            &restarted,
            "deleteSubscription",
            json!({"expectedRevision":7,"id":source}),
        ),
        "SOURCE_IN_USE",
    );
    ok(
        &restarted,
        "deleteBinding",
        json!({"expectedRevision":7,"bindingId":first_id}),
    );
    ok(
        &restarted,
        "deleteBinding",
        json!({"expectedRevision":8,"bindingId":second_id}),
    );
    let clean = ok(
        &restarted,
        "deleteSubscription",
        json!({"expectedRevision":9,"id":source}),
    );
    assert_eq!(
        clean,
        json!({"revision":10,"sources":[],"nodes":[],"portBindings":[]})
    );
    restarted.shutdown().unwrap();
    drop(restarted);
    let reopened = Manager::open(root.path(), Arc::new(Native::default())).unwrap();
    assert_eq!(ok(&reopened, "getState", json!({})), clean);
}

#[test]
fn tray_refusal_isolated_and_tray_opt_in_restored_once() {
    let root = sandbox();
    let native = Arc::new(Native::default());
    let manager = Manager::open(root.path(), native.clone()).unwrap();
    manager.boot().unwrap();
    native.tray_refused.store(true, Ordering::SeqCst);
    let request = json!({"action":"setTray","enabled":true});
    let refused = ok(&manager, "manageStandalone", request.clone());
    assert_eq!(refused["issue"], "tray");
    assert!(!manager.tray_enabled());
    native.tray_refused.store(false, Ordering::SeqCst);
    assert_eq!(
        ok(&manager, "manageStandalone", request)["closeToTray"],
        true
    );
    assert_eq!(ok(&manager, "getState", json!({}))["revision"], 0);
    manager.shutdown().unwrap();
    drop(manager);
    let restarted = Manager::open(root.path(), native.clone()).unwrap();
    assert!(!restarted.tray_enabled());
    restarted.boot().unwrap();
    restarted.boot().unwrap();
    assert!(restarted.tray_enabled());
    assert_eq!(native.tray_calls.load(Ordering::SeqCst), 3);
}

#[test]
fn start_hidden_round_trips_independently_of_the_resident_tray() {
    let root = sandbox();
    let native = Arc::new(Native::default());
    let manager = Manager::open(root.path(), native.clone()).unwrap();
    manager.boot().unwrap();
    let state = ok(&manager, "getState", json!({}));
    assert_eq!(manager.tray_preferences(), (false, false));
    assert_eq!(
        ok(&manager, "getStandalone", json!({}))["startHidden"],
        false
    );
    let enabled = ok(
        &manager,
        "manageStandalone",
        json!({"action":"setStartHidden","enabled":true}),
    );
    assert_eq!(enabled["startHidden"], true);
    assert_eq!(enabled["closeToTray"], false);
    assert_eq!(native.tray_calls.load(Ordering::SeqCst), 0);
    manager.shutdown().unwrap();
    drop(manager);

    let manager = Manager::open(root.path(), native.clone()).unwrap();
    assert_eq!(manager.tray_preferences(), (false, true));
    manager.boot().unwrap();
    assert_eq!(ok(&manager, "getStandalone", json!({})), enabled);
    assert_eq!(native.tray_calls.load(Ordering::SeqCst), 0);

    for (action, enabled, close_to_tray, start_hidden, tray_calls) in [
        ("setTray", true, true, true, 1),
        ("setTray", false, false, true, 2),
        ("setTray", true, true, true, 3),
        ("setStartHidden", false, true, false, 3),
    ] {
        let status = ok(
            &manager,
            "manageStandalone",
            json!({"action":action,"enabled":enabled}),
        );
        assert_eq!(status["startHidden"], start_hidden);
        assert_eq!(status["closeToTray"], close_to_tray);
        assert_eq!(status["issue"], Value::Null);
        assert_eq!(manager.tray_preferences(), (close_to_tray, start_hidden));
        assert_eq!(native.tray_calls.load(Ordering::SeqCst), tray_calls);
    }
    assert_eq!(ok(&manager, "getState", json!({})), state);
    manager.shutdown().unwrap();
    drop(manager);

    let manager = Manager::open(root.path(), native.clone()).unwrap();
    assert_eq!(manager.tray_preferences(), (true, false));
    manager.boot().unwrap();
    assert_eq!(native.tray_calls.load(Ordering::SeqCst), 4);
    manager.shutdown().unwrap();
}

#[test]
fn start_hidden_handles_no_op_cancellation_write_failure_and_retry() {
    use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

    let root = sandbox();
    let manager = Manager::open(root.path(), Arc::new(Native::default())).unwrap();
    manager.boot().unwrap();
    let path = root.path().join("store/current/pair.dpapi");
    let disabled = ok(&manager, "getStandalone", json!({}));
    let disable = json!({"action":"setStartHidden","enabled":false});
    assert_eq!(ok(&manager, "manageStandalone", disable.clone()), disabled);
    assert!(!path.exists());

    let enabled = ok(
        &manager,
        "manageStandalone",
        json!({"action":"setStartHidden","enabled":true}),
    );
    assert_eq!(enabled["startHidden"], true);
    let original = fs::read(&path).unwrap();
    let cancel = Cancel::default();
    cancel.cancel();
    expect_fault(
        manager.call("manageStandalone", disable.clone(), &cancel, None),
        "CANCELLED",
    );
    assert_eq!(ok(&manager, "getStandalone", json!({})), enabled);
    assert_eq!(fs::read(&path).unwrap(), original);

    let blocker = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(&path)
        .unwrap();
    let mut expected_failure = enabled.clone();
    expected_failure["issue"] = json!("storage");
    assert_eq!(
        ok(&manager, "manageStandalone", disable.clone()),
        expected_failure
    );
    assert_eq!(manager.tray_preferences(), (false, true));
    assert_eq!(ok(&manager, "getStandalone", json!({})), enabled);
    assert_eq!(fs::read(&path).unwrap(), original);

    drop(blocker);
    assert_eq!(ok(&manager, "manageStandalone", disable), disabled);
    assert_eq!(manager.tray_preferences(), (false, false));
    assert_eq!(ok(&manager, "getState", json!({}))["revision"], 0);
    manager.shutdown().unwrap();
}

#[test]
fn original_window_approval_excludes_writes_and_shutdown_drains() {
    let root = sandbox();
    let (selected, dialog) = sync_channel(0);
    let (cancelled, saw_cancel) = sync_channel(0);
    let (finish, release) = sync_channel(0);
    let release = Mutex::new(release);
    let native = Arc::new(Native {
        pick: Box::new(move |cancel| {
            selected.send(()).unwrap();
            let start = std::time::Instant::now();
            while !cancel.cancelled() {
                assert!(start.elapsed() < WAIT);
                thread::sleep(Duration::from_millis(5));
            }
            cancelled.send(()).unwrap();
            release.lock().unwrap().recv_timeout(WAIT).unwrap();
            Ok(None)
        }),
        ..Native::default()
    });
    let manager = Manager::open(root.path(), native).unwrap();
    manager.boot().unwrap();
    let done = AtomicBool::new(false);
    thread::scope(|scope| {
        let choosing = scope.spawn(|| {
            call(
                &manager,
                "manageStandalone",
                json!({"action":"chooseCore","expectedRevision":0}),
            )
        });
        dialog.recv_timeout(WAIT).unwrap();
        assert_eq!(ok(&manager, "getState", json!({}))["revision"], 0);
        assert_eq!(ok(&manager, "getStandalone", json!({}))["ports"], json!([]));
        expect_fault(
            call(&manager, "manageStandalone", json!({"action":"stop"})),
            "BUSY",
        );
        expect_fault(
            call(
                &manager,
                "manageStandalone",
                json!({"action":"setStartHidden","enabled":true}),
            ),
            "BUSY",
        );
        assert_eq!(manager.tray_preferences(), (false, false));
        let quitting = scope.spawn(|| {
            let result = manager.shutdown();
            done.store(true, Ordering::SeqCst);
            result
        });
        saw_cancel.recv_timeout(WAIT).unwrap();
        assert!(!done.load(Ordering::SeqCst));
        finish.send(()).unwrap();
        expect_fault(choosing.join().unwrap(), "CANCELLED");
        quitting.join().unwrap().unwrap();
    });
}

#[test]
fn binding_receipt_survives_window_close_and_boot_repins_changed_image() {
    let root = sandbox();
    seed(root.path(), REJECTED_TARGET);
    let (image, approval) = pick_fixture(root.path());
    let native = Arc::new(Native {
        pick: Box::new(move |_| Ok(Some(approval.clone()))),
        ..Native::default()
    });
    let manager = Manager::open(root.path(), native.clone()).unwrap();
    manager.boot().unwrap();
    let trusted = ok(
        &manager,
        "manageStandalone",
        json!({"action":"chooseCore","expectedRevision":0}),
    );
    assert_eq!(trusted["configured"], true);
    assert_eq!(trusted["issue"], "empty");
    let ping = ok(
        &manager,
        "pingNodes",
        json!({"expectedRevision":0,"nodeIds":[SOURCE]}),
    );
    assert_eq!(
        ping,
        json!({"results":[{"nodeId":SOURCE,"status":"unavailable","delayMs":null}]})
    );
    assert_eq!(
        ok(&manager, "manageStandalone", json!({"action":"stop"}))["phase"],
        "stopped"
    );
    let window = Cancel::default();
    let blocked_runtime = manager.runtime.lock().unwrap();
    let save = manager
        .call(
            "saveBinding",
            json!({"expectedRevision":0,"deferApply":true,
        "binding":{"port":21001,"label":"","nodeId":NODE}}),
            &window,
            None,
        )
        .unwrap();
    assert_eq!(
        save["bindingApply"],
        json!({"outcome":"pending","issue":null})
    );
    window.cancel();
    assert_eq!(ok(&manager, "getState", json!({}))["revision"], 1);
    expect_fault(
        call(&manager, "manageStandalone", json!({"action":"stop"})),
        "BUSY",
    );
    drop(blocked_runtime);
    assert_eq!(
        ok(&manager, "waitBindingApply", json!({"expectedRevision":1})),
        json!({"outcome":"stopped","issue":null})
    );
    assert!(!manager.normal_home.exists());
    manager.shutdown().unwrap();
    drop(manager);

    OpenOptions::new()
        .append(true)
        .open(image)
        .unwrap()
        .write_all(b"synthetic change")
        .unwrap();
    let restarted = Manager::open(root.path(), native).unwrap();
    restarted.boot().unwrap();
    let status = ok(&restarted, "getStandalone", json!({}));
    assert_eq!(status["configured"], true);
    assert_eq!(status["issue"], "coreChanged");
    assert_eq!(status["ports"], json!([]));
    assert!(!restarted.normal_home.exists());
    assert_eq!(
        ok(
            &restarted,
            "manageStandalone",
            json!({"action":"forgetCore"})
        )["configured"],
        false
    );
    assert_eq!(ok(&restarted, "getState", json!({}))["revision"], 1);
    restarted.shutdown().unwrap();
}

#[test]
fn node_route_pauses_ticks_and_discards_late_original_window_approval() {
    let root = sandbox();
    seed(root.path(), SAFE_TARGET);
    let (image, approval) = pick_fixture(root.path());
    let (entered, dialog) = sync_channel(0);
    let (answer, release) = sync_channel(0);
    let release = Mutex::new(release);
    let native = Arc::new(Native {
        pick: Box::new(move |_| Ok(Some(approval.clone()))),
        confirm: Box::new(move |cancel| {
            entered.send(()).unwrap();
            release.lock().unwrap().recv_timeout(WAIT).unwrap();
            assert!(cancel.cancelled());
            Ok(true)
        }),
        ..Native::default()
    });
    let manager = Manager::open(root.path(), native.clone()).unwrap();
    manager.boot().unwrap();
    assert_eq!(
        ok(
            &manager,
            "manageStandalone",
            json!({"action":"chooseCore","expectedRevision":0})
        )["configured"],
        true
    );
    // Even a regression accepting the late dialog cannot connect using a modified executable.
    OpenOptions::new()
        .append(true)
        .open(image)
        .unwrap()
        .write_all(b"synthetic change")
        .unwrap();
    ok(
        &manager,
        "setSubscriptionRoute",
        json!({"expectedRevision":0,"route":{"mode":"node","nodeId":NODE}}),
    );
    manager.tick();
    assert_eq!(native.confirmations.load(Ordering::SeqCst), 0);
    ok(
        &manager,
        "saveSubscription",
        json!({"expectedRevision":1,"id":SOURCE,"subscriptionName":"Renamed"}),
    );
    assert_eq!(native.confirmations.load(Ordering::SeqCst), 0);
    expect_fault(
        call(
            &manager,
            "saveSubscription",
            json!({"expectedRevision":2,"url":REJECTED_TARGET}),
        ),
        "SUBSCRIPTION_URL",
    );
    assert_eq!(native.confirmations.load(Ordering::SeqCst), 0);
    let window = Cancel::default();
    thread::scope(|scope| {
        let fetching = scope.spawn(|| {
            manager.call(
                "updateSubscriptions",
                json!({"expectedRevision":2}),
                &window,
                None,
            )
        });
        dialog.recv_timeout(WAIT).unwrap();
        assert_eq!(ok(&manager, "getState", json!({}))["revision"], 2);
        window.cancel();
        answer.send(()).unwrap();
        expect_fault(fetching.join().unwrap(), "CANCELLED");
    });
    assert_eq!(native.confirmations.load(Ordering::SeqCst), 1);
    assert_eq!(ok(&manager, "getState", json!({}))["revision"], 2);
    assert!(!manager.temporary_home.exists());
    manager.shutdown().unwrap();
}
