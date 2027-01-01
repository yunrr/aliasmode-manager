use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::mem::{offset_of, size_of, size_of_val};
use std::net::{Ipv4Addr, TcpListener};
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::ptr::null_mut;
use std::sync::{mpsc, Arc};
use std::thread;

use aliasmode_manager::model::{
    Api, Binding, Cancel, Node, Platform, Preferences, Source, State, TrustedCore,
};
use aliasmode_manager::{compiler, ping, service::Manager, store::Store};
use serde_json::{json, Value};
use windows_sys::Win32::Foundation::ERROR_INSUFFICIENT_BUFFER;
use windows_sys::Win32::NetworkManagement::IpHelper::{
    GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, MIB_TCPTABLE_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
};
use windows_sys::Win32::Networking::WinSock::AF_INET;
use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};

use super::fixture::{await_condition, ports, released, Sandbox, WAIT};

const SOURCE: &str = "10000000-0000-4000-8000-000000000021";
const NODE: &str = "10000000-0000-4000-8000-000000000022";
const BINDING: &str = "10000000-0000-4000-8000-000000000023";
const SERVER: &str = "controlled-proxy.example.invalid";

struct Native;

impl Platform for Native {
    fn choose_core(&self, _: &Cancel) -> Api<Option<TrustedCore>> {
        panic!("fixture trust must come from the isolated store");
    }

    fn confirm_subscription_node(&self, _: &Cancel) -> Api<bool> {
        panic!("the temporary core fixture never fetches a subscription");
    }

    fn set_tray(&self, enabled: bool) -> bool {
        assert!(!enabled, "the fixture has no native tray");
        true
    }
}

fn state(port: u16) -> State {
    State {
        sources: vec![Source {
            id: SOURCE.into(),
            subscription_name: "Controlled source".into(),
            url: "https://controlled-source.example.invalid/list".into(),
            last_read_at: "2027-01-01T00:00:00Z".into(),
            groups: vec![],
            usage: None,
            skipped_count: None,
            auto_update_minutes: None,
        }],
        nodes: vec![Node {
            id: NODE.into(),
            source_id: SOURCE.into(),
            name: "Controlled node".into(),
            raw_mapping: json!({"name": "Controlled node", "type": "socks5", "server": SERVER, "port": 443}),
            source_status: "present".into(),
        }],
        port_bindings: vec![Binding {
            id: BINDING.into(),
            port,
            label: "Controlled binding".into(),
            description: None,
            group: None,
            node_id: Some(NODE.into()),
        }],
        ..State::default()
    }
}

pub(super) fn config_port(input: &str) -> Option<u16> {
    let mut config: Value = serde_json::from_str(input).ok()?;
    let listeners = config.as_object_mut()?.remove("listeners")?;
    let [listener] = listeners.as_array()?.as_slice() else {
        return None;
    };
    let target = format!("am_node_{NODE}");
    // A closed fixture schema forbids alternate listener settings, outbound groups,
    // direct targets, and all rule lists apart from the single REJECT fallback.
    if config
        != json!({
            "mode": "rule", "log-level": "silent", "allow-lan": false, "geo-auto-update": false,
            "find-process-mode": "off", "profile": {"store-selected": false, "store-fake-ip": false},
            "dns": {"enable": false}, "sniffer": {"enable": false}, "tun": {"enable": false},
            "rules": ["MATCH,REJECT"],
            "proxies": [{"name": target, "type": "socks5", "server": SERVER, "port": 443}],
        })
    {
        return None;
    }
    let port = u16::try_from(listener["port"].as_u64()?).ok()?;
    let name = listener["name"].as_str()?;
    uuid::Uuid::parse_str(name.strip_prefix("am_port_")?).ok()?;
    if port == 0
        || *listener
            != json!({
                "name": name, "type": "mixed", "listen": "127.0.0.1", "port": port,
                "proxy": target, "udp": false,
            })
    {
        return None;
    }
    Some(port)
}

pub(super) fn listen_compiled(slot: &Path, cwd: &Path, input: &str) -> TcpListener {
    let port =
        config_port(input).expect("compiler config must describe one controlled loopback listener");
    let release = slot.join(format!("release-{port}"));
    if slot.join(format!("hold-{port}")).is_file() && !release.is_file() {
        File::create_new(slot.join(format!("prepared-{port}"))).unwrap();
        await_condition(|| release.is_file());
    }
    // Publish the root PID before binding so an observed listener always has a complete witness.
    File::create_new(cwd.join("pid"))
        .unwrap()
        .write_all(&std::process::id().to_le_bytes())
        .unwrap();
    TcpListener::bind((Ipv4Addr::LOCALHOST, port)).expect("bind compiler-selected fixture port")
}

fn listener_pid(port: u16) -> Option<u32> {
    let mut size = 0_u32;
    let mut table = Vec::<u32>::new();
    let offset = offset_of!(MIB_TCPTABLE_OWNER_PID, table);
    for _ in 0..8 {
        let ptr = if table.is_empty() {
            null_mut()
        } else {
            table.as_mut_ptr().cast()
        };
        // SAFETY: the aligned buffer has the requested capacity, or ptr is null for sizing.
        let result = unsafe {
            GetExtendedTcpTable(
                ptr,
                &mut size,
                0,
                u32::from(AF_INET),
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            )
        };
        if result == ERROR_INSUFFICIENT_BUFFER {
            assert!((offset..=16 * 1024 * 1024).contains(&(size as usize)));
            table.resize((size as usize).div_ceil(size_of::<u32>()), 0);
            continue;
        }
        assert_eq!(result, 0, "query local TCP listener ownership");
        let size = size as usize;
        assert!((offset..=size_of_val(table.as_slice())).contains(&size));
        let count = table[0] as usize;
        assert!(count <= (size - offset) / size_of::<MIB_TCPROW_OWNER_PID>());
        // SAFETY: the checked row count fits the initialized buffer and the rows have C layout.
        let rows = unsafe {
            std::slice::from_raw_parts(
                ptr.cast::<u8>().add(offset).cast::<MIB_TCPROW_OWNER_PID>(),
                count,
            )
        };
        let mut owners = rows
            .iter()
            .filter(|row| u16::from_be(row.dwLocalPort as u16) == port);
        if let Some(row) = owners.next() {
            assert_eq!(row.dwLocalAddr.to_ne_bytes(), Ipv4Addr::LOCALHOST.octets());
            assert!(
                owners.next().is_none(),
                "each fixture port has a unique listener"
            );
            return Some(row.dwOwningPid);
        }
        return None;
    }
    panic!("TCP listener table did not settle");
}

fn only_run(home: &Path) -> PathBuf {
    let entries = home
        .read_dir()
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    let [run] = entries.as_slice() else {
        panic!("expected exactly one run directory")
    };
    run.path()
}

fn verified_pid(home: &Path, port: u16) -> u32 {
    let pid = fs::read(only_run(home).join("pid")).unwrap();
    let pid = u32::from_le_bytes(pid.try_into().expect("valid fixture PID witness"));
    assert_ne!(pid, 0);
    assert_eq!(listener_pid(port), Some(pid));
    pid
}

fn call(manager: &Arc<Manager>, method: &str, request: Value) -> Value {
    manager
        .call(method, request, &Cancel::default(), None)
        .unwrap()
}

fn wait_for_apply(manager: &Arc<Manager>, request: Value) -> Value {
    let reopened_window = Cancel::default();
    let (finished, completion) = mpsc::channel();
    thread::scope(|scope| {
        let timeout_cancel = reopened_window.clone();
        scope.spawn(move || {
            if completion.recv_timeout(WAIT).is_err() {
                timeout_cancel.cancel();
            }
        });
        let result = manager.call("waitBindingApply", request, &reopened_window, None);
        let _ = finished.send(());
        result.expect("reopened window must receive the completed binding receipt")
    })
}

fn running(manager: &Arc<Manager>, home: &Path, port: u16) -> u32 {
    let expected = json!({"configured":true, "closeToTray":false, "startHidden":false, "phase":"running",
        "ports":[port], "pendingChanges":false, "issue":null});
    assert_eq!(call(manager, "getStandalone", json!({})), expected);
    verified_pid(home, port)
}

fn open(home: &Path, seeded: &State, trusted: &TrustedCore) -> Arc<Manager> {
    Store::open(home)
        .unwrap()
        .commit(
            0,
            seeded,
            &Preferences {
                core: Some(trusted.clone()),
                close_to_tray: false,
                start_hidden: false,
            },
        )
        .unwrap();
    Manager::open(home, Arc::new(Native)).unwrap()
}

fn prevent_delete(file: &Path) -> File {
    OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .open(file)
        .expect("hold a delete-denying handle to the owned fixture file")
}

fn obstruct_cleanup<T: Send>(
    sandbox: &Sandbox,
    home: &Path,
    operation: impl FnOnce() -> T + Send,
) -> (T, PathBuf, File) {
    thread::scope(|scope| {
        let worker = scope.spawn(operation);
        await_condition(|| sandbox.path().join("cleanup-prepared").is_file());
        let run = only_run(home);
        let lock = prevent_delete(&run.join("cleanup-witness"));
        File::create_new(sandbox.path().join("cleanup-proceed")).unwrap();
        (worker.join().unwrap(), run, lock)
    })
}

pub(super) fn check_cleanup() {
    let sandbox = Sandbox::new();
    let trusted = sandbox.trust().unwrap();
    let home = sandbox.home();
    let normal = home.join("normal-core");
    let temporary = home.join("temporary-core");
    let [port] = ports();
    let mut seeded = state(port);
    // A public literal passes target validation without DNS. The check-only
    // child opens no socket, and this scenario never forwards any traffic.
    seeded.ping_url = Some("https://1.1.1.1/".into());
    let request = json!({"expectedRevision":0,"nodeIds":[NODE]});
    let manager = open(&home, &seeded, &trusted);
    manager.boot().unwrap();
    let original_pid = running(&manager, &normal, port);

    File::create_new(sandbox.path().join("block-check-cleanup")).unwrap();
    let (failed, retained, lock) = obstruct_cleanup(&sandbox, &temporary, || {
        manager.call("pingNodes", request.clone(), &Cancel::default(), None)
    });
    assert_eq!(failed.unwrap_err().code, "PING_FAILED");
    let status = call(&manager, "getStandalone", json!({}));
    assert_eq!(status["issue"], "stopFailed");
    assert_eq!(listener_pid(port), Some(original_pid));
    let denied = manager.call("pingNodes", request, &Cancel::default(), None);
    assert_eq!(denied.unwrap_err().code, "PING_FAILED");
    assert_eq!(only_run(&temporary), retained);
    assert!(retained.join("cleanup-witness").is_file());

    drop(lock);
    let stopped = call(&manager, "manageStandalone", json!({"action":"stop"}));
    assert_eq!(stopped["phase"], "stopped");
    assert_eq!(stopped["issue"], Value::Null);
    assert_eq!(temporary.read_dir().unwrap().count(), 0);
    assert_eq!(normal.read_dir().unwrap().count(), 0);
    released(port);
    manager.shutdown().unwrap();
    drop(manager);
    sandbox.close();
}

pub(super) fn launch_cleanup() {
    let sandbox = Sandbox::new();
    let trusted = sandbox.trust().unwrap();
    let home = sandbox.home();
    let normal = home.join("normal-core");
    let [port] = ports();
    let manager = open(&home, &state(port), &trusted);
    File::create_new(sandbox.path().join("block-launch-cleanup")).unwrap();
    let (booted, retained, lock) = obstruct_cleanup(&sandbox, &normal, || manager.boot());
    booted.unwrap();
    let status = call(&manager, "getStandalone", json!({}));
    assert_eq!(status["phase"], "error");
    assert_eq!(status["issue"], "stopFailed");
    assert_eq!(status["ports"], json!([]));
    let restart = call(
        &manager,
        "manageStandalone",
        json!({"action":"restart", "expectedRevision":0}),
    );
    assert_eq!(restart, status);
    assert_eq!(only_run(&normal), retained);
    assert_eq!(manager.shutdown().unwrap_err().stage, "standalone");
    assert!(retained.join("cleanup-witness").is_file());
    released(port);

    drop(lock);
    manager.shutdown().unwrap();
    assert_eq!(normal.read_dir().unwrap().count(), 0);
    drop(manager);
    sandbox.close();
}

pub(super) fn run() {
    let sandbox = Sandbox::new();
    let trusted = sandbox.trust().unwrap();
    let home = sandbox.home();
    let normal = home.join("normal-core");
    let temporary = home.join("temporary-core");
    let [old, new] = ports();
    let mut seeded = state(old);

    let plan = compiler::compile(&seeded).unwrap();
    assert_eq!(config_port(&plan.config), Some(old));
    let mut unsafe_target: Value = serde_json::from_str(&plan.config).unwrap();
    unsafe_target["rules"] = json!(["MATCH,DIRECT"]);
    assert_eq!(config_port(&unsafe_target.to_string()), None);
    let mut non_loopback: Value = serde_json::from_str(&plan.config).unwrap();
    non_loopback["listeners"][0]["listen"] = json!("0.0.0.0");
    assert_eq!(config_port(&non_loopback.to_string()), None);

    let manager = open(&home, &seeded, &trusted);
    manager.boot().unwrap();
    let original_pid = running(&manager, &normal, old);

    File::create_new(sandbox.path().join(format!("hold-{new}"))).unwrap();
    let first_window = Cancel::default();
    let save = manager
        .call(
            "saveBinding",
            json!({"expectedRevision":0,"deferApply":true,
        "binding":{"id":BINDING,"port":new,"nodeId":NODE}}),
            &first_window,
            None,
        )
        .unwrap();
    assert_eq!(save["revision"], 1);
    assert_eq!(
        save["bindingApply"],
        json!({"outcome":"pending", "issue":null})
    );
    first_window.cancel();
    let receipt = json!({"expectedRevision":1});
    let denied = manager
        .call("waitBindingApply", receipt.clone(), &first_window, None)
        .unwrap_err();
    assert_eq!(denied.code, "CANCELLED");
    await_condition(|| sandbox.path().join(format!("prepared-{new}")).is_file());
    released(old);
    assert_eq!(listener_pid(new), None);
    File::create_new(sandbox.path().join(format!("release-{new}"))).unwrap();
    assert_eq!(
        wait_for_apply(&manager, receipt),
        json!({"outcome":"applied","issue":null})
    );
    let new_pid = running(&manager, &normal, new);
    assert_ne!(original_pid, new_pid);

    let metadata = call(
        &manager,
        "saveBinding",
        json!({"expectedRevision":1,"deferApply":true,
        "binding":{"id":BINDING,"port":new,"nodeId":NODE,"label":"Renamed fixture","description":"Presentation only"}}),
    );
    assert_eq!(metadata["revision"], 2);
    assert_eq!(metadata["portBindings"][0]["label"], "Renamed fixture");
    assert!(metadata.get("bindingApply").is_none());
    assert_eq!(running(&manager, &normal, new), new_pid);

    seeded.revision = 2;
    seeded.port_bindings[0].port = new;
    let temporary_port = ping::with_node(
        &seeded,
        &trusted,
        &temporary,
        NODE,
        &Cancel::default(),
        |port| {
            assert_ne!(port, new);
            assert_ne!(verified_pid(&temporary, port), new_pid);
            assert_eq!(running(&manager, &normal, new), new_pid);
            Ok(port)
        },
    )
    .unwrap();
    released(temporary_port);
    assert_eq!(temporary.read_dir().unwrap().count(), 0);
    assert_eq!(running(&manager, &normal, new), new_pid);

    let active_run = only_run(&normal);
    let lock = prevent_delete(&active_run.join("pid"));
    let denied = call(&manager, "manageStandalone", json!({"action":"stop"}));
    assert_eq!(denied["issue"], "stopFailed");
    assert_eq!(denied["ports"], json!([]));
    assert_eq!(call(&manager, "getStandalone", json!({})), denied);
    assert!(active_run.is_dir());
    released(new);
    drop(lock);
    let stop = call(&manager, "manageStandalone", json!({"action":"stop"}));
    assert_eq!(stop["phase"], "stopped");
    assert_eq!(stop["ports"], json!([]));
    assert_eq!(stop["issue"], Value::Null);
    released(new);
    assert_eq!(normal.read_dir().unwrap().count(), 0);
    let restart = call(
        &manager,
        "manageStandalone",
        json!({"action":"restart", "expectedRevision":2}),
    );
    assert_eq!(restart["phase"], "running");
    let restarted_pid = running(&manager, &normal, new);
    assert_ne!(restarted_pid, new_pid);

    let mut expected = restart;
    expected["startHidden"] = json!(true);
    let hidden = call(
        &manager,
        "manageStandalone",
        json!({"action":"setStartHidden","enabled":true}),
    );
    assert_eq!(hidden, expected);
    assert_eq!(call(&manager, "getStandalone", json!({})), expected);
    assert_eq!(verified_pid(&normal, new), restarted_pid);
    assert_eq!(call(&manager, "getState", json!({}))["revision"], 2);
    assert_eq!(manager.tray_preferences(), (false, true));

    manager.shutdown().unwrap();
    released(new);
    assert_eq!(normal.read_dir().unwrap().count(), 0);
    drop(manager);
    let (persisted, prefs) = Store::open(&home).unwrap().read().unwrap();
    assert_eq!(persisted.revision, 2);
    assert!(prefs.core == Some(trusted));
    assert!(!prefs.close_to_tray);
    assert!(prefs.start_hidden);
    sandbox.close();
}
