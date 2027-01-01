// This test target uses harness = false so the same verified test EXE can accept
// the exact production Mihomo argv. All child roles live only in this test target.

#[cfg(windows)]
#[path = "controlled/fixture.rs"]
mod fixture;

#[cfg(windows)]
#[path = "controlled/manager.rs"]
mod manager;

#[cfg(not(windows))]
fn main() {}

#[cfg(windows)]
fn main() {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args
        .first()
        .is_some_and(|arg| matches!(arg.as_str(), "-d" | "-t" | "--fixture-listener"))
    {
        fixture::child(&args);
    }
    assert!(args.is_empty(), "unsupported controlled-test arguments");
    scenarios::run();
}

#[cfg(windows)]
mod scenarios {
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::net::{Ipv4Addr, Ipv6Addr, TcpListener, UdpSocket};
    use std::os::windows::fs::OpenOptionsExt;
    use std::panic::catch_unwind;
    use std::path::Path;
    use std::thread;
    use std::time::{Duration, Instant};

    use aliasmode_manager::{core, model::Cancel};
    use windows_sys::Win32::Storage::FileSystem::{
        DELETE, FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };

    use super::fixture::{await_condition, ports, released, Sandbox};

    pub(super) fn run() {
        let scenarios: [(&str, fn()); 11] = [
            ("pinning, path and first-use digest", pinning),
            (
                "two listeners, isolated config and idempotent stop",
                multiple_ports,
            ),
            (
                "TCP, IPv6 and UDP conflicts preserve conflicting sockets",
                conflicts,
            ),
            (
                "foreign PID, non-IPv4 and UDP readiness rejection",
                ownership,
            ),
            (
                "cancel before launch, during readiness and blocked stdin",
                cancellation,
            ),
            ("bounded stdin check and exact rejection", check_config),
            ("descendant cleanup during panic", nested_panic),
            ("nested jobs and abnormal host exit", abnormal_host),
            (
                "Manager boot, deferred apply, temporary core and shutdown",
                super::manager::run,
            ),
            (
                "Manager retries temporary config check cleanup",
                super::manager::check_cleanup,
            ),
            (
                "Manager retries failed startup cleanup on shutdown",
                super::manager::launch_cleanup,
            ),
        ];
        for (name, scenario) in scenarios {
            scenario();
            println!("controlled fixture passed: {name}");
        }
    }

    fn starts(result: Result<core::Owned, &'static str>) -> core::Owned {
        result.unwrap_or_else(|issue| panic!("controlled launch failed: {issue}"))
    }

    fn pinning() {
        const SHARE: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
        let altered = Sandbox::new();
        OpenOptions::new()
            .append(true)
            .open(altered.image())
            .unwrap()
            .write_all(b"synthetic alteration before first trust")
            .unwrap();
        assert!(matches!(altered.trust(), Err("fixtureDigestChanged")));
        assert!(!altered.home().exists());
        altered.close();

        let sandbox = Sandbox::new();
        let image = sandbox.image();
        let home = sandbox.home();
        assert!(matches!(
            core::pin(Path::new("mihomo.exe")),
            Err("invalidCore")
        ));
        assert!(matches!(
            core::pin(&sandbox.path().join("..").join(image.file_name().unwrap())),
            Err("invalidCore")
        ));
        assert!(matches!(
            core::pin(Path::new(&format!("{}:secret", image.display()))),
            Err("invalidCore")
        ));

        let writer = OpenOptions::new()
            .write(true)
            .share_mode(SHARE)
            .open(&image)
            .unwrap();
        assert!(matches!(core::pin(&image), Err("invalidCore")));
        drop(writer);
        let delete_dir = OpenOptions::new()
            .access_mode(DELETE)
            .share_mode(SHARE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(sandbox.path())
            .unwrap();
        assert!(matches!(core::pin(&image), Err("invalidCore")));
        drop(delete_dir);

        let trusted = sandbox.trust().expect("source-verified fixture trust");
        let invalid_pe = sandbox.path().join("mihomo.exe");
        fs::write(&invalid_pe, [0; 512]).unwrap();
        assert!(matches!(core::pin(&invalid_pe), Err("invalidCore")));
        assert!(!home.exists());
        OpenOptions::new()
            .append(true)
            .open(&image)
            .unwrap()
            .write_all(b"synthetic modification after first trust")
            .unwrap();
        assert!(matches!(sandbox.trust(), Err("fixtureDigestChanged")));
        let [port] = ports();
        assert!(matches!(
            core::launch(&trusted, &home, "early-exit", &[port], &Cancel::default()),
            Err("coreChanged")
        ));
        assert!(matches!(
            core::check(&trusted, &home, "valid fixture", &Cancel::default()),
            Err("coreChanged")
        ));
        assert!(
            !home.exists(),
            "changed fixture must never create a process run directory"
        );
        sandbox.close();
    }

    fn multiple_ports() {
        let sandbox = Sandbox::new();
        let core = sandbox.trust().unwrap();
        let [a, b] = ports();
        let config = format!("serve {a} {b}");
        let mut owner = starts(core::launch(
            &core,
            &sandbox.home(),
            &config,
            &[a, b],
            &Cancel::default(),
        ));
        assert!(owner.alive());
        let directories: Vec<_> = sandbox
            .home()
            .read_dir()
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(directories.len(), 1);
        assert_eq!(directories[0].path().read_dir().unwrap().count(), 0);
        owner.stop().unwrap();
        assert!(!owner.alive());
        owner.stop().unwrap();
        drop(owner);
        released(a);
        released(b);
        sandbox.expect_clean();
        sandbox.close();
    }

    fn conflicts() {
        let sandbox = Sandbox::new();
        let core = sandbox.trust().unwrap();
        let sockets = [
            TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap(),
            TcpListener::bind((Ipv6Addr::LOCALHOST, 0)).unwrap(),
        ];
        for socket in sockets {
            let addr = socket.local_addr().unwrap();
            assert!(matches!(
                core::launch(
                    &core,
                    &sandbox.home(),
                    "early-exit",
                    &[addr.port()],
                    &Cancel::default()
                ),
                Err("occupied")
            ));
            assert_eq!(socket.local_addr().unwrap(), addr);
        }
        let udp = UdpSocket::bind((Ipv6Addr::LOCALHOST, 0)).unwrap();
        let addr = udp.local_addr().unwrap();
        assert!(matches!(
            core::launch(
                &core,
                &sandbox.home(),
                "early-exit",
                &[addr.port()],
                &Cancel::default()
            ),
            Err("occupied")
        ));
        assert_eq!(udp.local_addr().unwrap(), addr);
        assert!(!sandbox.home().exists());

        let [foreign_port] = ports();
        let mut other = starts(core::launch(
            &core,
            &sandbox.home(),
            &format!("serve {foreign_port}"),
            &[foreign_port],
            &Cancel::default(),
        ));
        assert!(matches!(
            core::launch(
                &core,
                &sandbox.home(),
                "early-exit",
                &[foreign_port],
                &Cancel::default()
            ),
            Err("occupied")
        ));
        assert!(
            other.alive(),
            "the independent same-image job must remain alive"
        );
        other.stop().unwrap();
        drop(other);
        released(foreign_port);
        sandbox.expect_clean();
        sandbox.close();
    }

    fn ownership() {
        let sandbox = Sandbox::new();
        let core = sandbox.trust().unwrap();
        for mode in ["tcp6", "udp"] {
            let [port] = ports();
            assert!(matches!(
                core::launch(
                    &core,
                    &sandbox.home(),
                    &format!("{mode} {port}"),
                    &[port],
                    &Cancel::default()
                ),
                Err("verifyFailed")
            ));
            sandbox.expect_clean();
        }
        let [ours, descendant] = ports();
        let config = format!("nested {ours} {descendant} {}", core.sha256);
        let started = Instant::now();
        assert!(matches!(
            core::launch(
                &core,
                &sandbox.home(),
                &config,
                &[ours, descendant],
                &Cancel::default()
            ),
            Err("verifyFailed")
        ));
        assert!(sandbox.path().join("descendant-started").is_file());
        assert!(
            started.elapsed() < Duration::from_secs(18),
            "wrong PID must fail before the startup deadline"
        );
        released(ours);
        released(descendant);
        let [port] = ports();
        assert!(matches!(
            core::launch(
                &core,
                &sandbox.home(),
                "early-exit",
                &[port],
                &Cancel::default()
            ),
            Err("verifyFailed")
        ));
        sandbox.expect_clean();
        sandbox.close();
    }

    fn cancellation() {
        let sandbox = Sandbox::new();
        let core = sandbox.trust().unwrap();
        let [port] = ports();
        let cancelled = Cancel::default();
        cancelled.cancel();
        assert!(matches!(
            core::launch(&core, &sandbox.home(), "none", &[port], &cancelled),
            Err("launchFailed")
        ));
        assert!(!sandbox.home().exists());
        for (signal, config) in [
            ("waiting-ready", "none".to_owned()),
            ("blocked-ready", "x".repeat(4 * 1024 * 1024)),
        ] {
            if signal == "blocked-ready" {
                fs::write(sandbox.path().join("force-blocked-stdin"), b"").unwrap();
            }
            let cancel = Cancel::default();
            thread::scope(|scope| {
                scope.spawn(|| {
                    await_condition(|| sandbox.path().join(signal).exists());
                    cancel.cancel();
                });
                assert!(matches!(
                    core::launch(&core, &sandbox.home(), &config, &[port], &cancel),
                    Err("launchFailed")
                ));
            });
            sandbox.expect_clean();
        }
        sandbox.close();
    }

    fn check_config() {
        let sandbox = Sandbox::new();
        let core = sandbox.trust().unwrap();
        for (data, expected) in [
            ("valid fixture", Ok(())),
            ("rejected fixture", Err("invalid")),
            ("ambiguous fixture", Err("launchFailed")),
        ] {
            assert_eq!(
                core::check(&core, &sandbox.home(), data, &Cancel::default()),
                expected
            );
            sandbox.expect_clean();
        }
        sandbox.close();
    }

    fn nested_panic() {
        let sandbox = Sandbox::new();
        let core = sandbox.trust().unwrap();
        let [ours, descendant] = ports();
        let config = format!("nested {ours} {descendant} {}", core.sha256);
        let owner = starts(core::launch(
            &core,
            &sandbox.home(),
            &config,
            &[ours],
            &Cancel::default(),
        ));
        await_condition(|| sandbox.path().join("descendant-ready").exists());
        assert!(TcpListener::bind((Ipv4Addr::LOCALHOST, descendant)).is_err());
        let result = catch_unwind(move || {
            let _owner = owner;
            panic!("simulated panic with an active owned job");
        });
        assert!(result.is_err());
        released(ours);
        released(descendant);
        sandbox.expect_clean();
        sandbox.close();
    }

    fn abnormal_host() {
        let sandbox = Sandbox::new();
        let core = sandbox.trust().unwrap();
        let [ours, child] = ports();
        let config = format!("abnormal {ours} {child} {}", core.sha256);
        let mut outer = starts(core::launch(
            &core,
            &sandbox.home(),
            &config,
            &[ours],
            &Cancel::default(),
        ));
        await_condition(|| sandbox.path().join("inner-ready").exists());
        assert!(TcpListener::bind((Ipv4Addr::LOCALHOST, child)).is_err());
        fs::write(sandbox.path().join("exit-now"), b"").unwrap();
        // The parent still owns the outer job. Neither its stop nor its Drop can explain this exit.
        released(ours);
        released(child);
        outer.stop().unwrap();
        drop(outer);
        sandbox.expect_clean();
        sandbox.close();
    }
}
