use super::*;
use flate2::{write::GzEncoder, Compression};
use std::io::Write;

fn gzip(data: &[u8]) -> Vec<u8> {
    let mut out = GzEncoder::new(Vec::new(), Compression::fast());
    out.write_all(data).unwrap();
    out.finish().unwrap()
}

fn test_root() -> Directory {
    let project = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .expect("workspace root");
    Directory::open(&project.join(".runtime/rust-full")).expect("isolated test root")
}

#[test]
fn manifest_checks_windows_names_layout_and_budgets() {
    let invalid = [
        (r#"[["",0]]"#, 0),
        (r#"[["/abs",0]]"#, 0),
        (r#"[["bad//name",0]]"#, 0),
        (r#"[["dir/",null]]"#, 0),
        (r#"[["dir",null],["dir/./file",0]]"#, 0),
        (r#"[["dir",null],["dir/../escape",0]]"#, 0),
        (r#"[["dir",null],["dir/file.",0]]"#, 0),
        (r#"[["dir",null],["dir/file ",0]]"#, 0),
        (r#"[["file:stream",0]]"#, 0),
        (r#"[["C:/file",0]]"#, 0),
        (r#"[["di\\r",0]]"#, 0),
        (r#"[["f\u0000ile",0]]"#, 0),
        (r#"[["f?ile",0]]"#, 0),
        (r#"[["非 ASCII",0]]"#, 0),
        (r#"[["Nul.txt",0]]"#, 0),
        (r#"[["COM1 .txt",0]]"#, 0),
        (r#"[["lpt9",0]]"#, 0),
        (r#"[["CONOUT$",0]]"#, 0),
        (r#"[["dir/file",0]]"#, 0),
        (r#"[["file",0],["file/child",0]]"#, 0),
        (r#"[["dir",null],["Dir/file",0]]"#, 0),
        (r#"[["a",0],["a",0]]"#, 0),
        (r#"[["A",0],["a",0]]"#, 0),
        (r#"[["z",0],["a",0]]"#, 0),
        (r#"[["a",null],["a-z",0],["a/z",0]]"#, 0),
        (
            r#"[["a",null],["a/b",null],["a/b/c",null],["a/b/c/d",null],["a/b/c/d/e",null]]"#,
            0,
        ),
        (r#"[["a",0,1]]"#, 0),
        (r#"[["a",-1]]"#, 0),
        (r#"[["a",2]]"#, 1),
        (r#"[["a",1]]"#, 2),
    ];
    for (manifest, limit) in invalid {
        let stock = EmbeddedStock {
            manifest: manifest.as_bytes(),
            gzip: &[],
        };
        assert!(stock.entries(limit).is_err(), "accepted {manifest}");
    }

    for manifest in [
        format!(r#"[["{}",0]]"#, "x".repeat(MAX_COMPONENT_BYTES + 1)),
        serde_json::to_string(
            &(0..=MAX_ENTRIES)
                .map(|index| (format!("x{index:03}"), 0))
                .collect::<Vec<_>>(),
        )
        .unwrap(),
        " ".repeat(MAX_MANIFEST_BYTES + 1),
    ] {
        let stock = EmbeddedStock {
            manifest: manifest.as_bytes(),
            gzip: &[],
        };
        assert!(stock.entries(0).is_err());
    }
}

#[test]
fn materializes_depth_first_and_fingerprints_actual_files_with_pins() {
    let parent = test_root();
    with_workspace(&parent, |root| {
        let stock = EmbeddedStock {
            manifest: br#"[["A",null],["A/item",2],["A-z",1],["empty",0]]"#,
            gzip: &gzip(b"abc"),
        };
        let runtime = root.join("electron");
        fs::create_dir(&runtime).unwrap();
        stock.extract(&runtime, 3, &mut Vec::new()).unwrap();
        assert_eq!(fs::read(runtime.join("A/item")).unwrap(), b"ab");
        assert_eq!(fs::read(runtime.join("A-z")).unwrap(), b"c");
        assert!(fs::read(runtime.join("empty")).unwrap().is_empty());

        let readback = || {
            let mut verification = StockVerification {
                hash: Sha256::new(),
                bytes: 3,
                entries: MAX_ENTRIES,
                pins: Vec::new(),
            };
            verification.visit(&runtime, "", 0).unwrap();
            assert_eq!(verification.bytes, 0);
            (verification.hash.finalize(), verification.pins)
        };
        let (original, pins) = readback();
        assert!(fs::rename(runtime.join("A"), runtime.join("moved")).is_err());
        assert!(fs::write(runtime.join("A/item"), b"de").is_err());
        drop(pins);
        fs::write(runtime.join("A/item"), b"de").unwrap();
        assert_ne!(readback().0, original);
        Ok(())
    })
    .unwrap();
}

#[test]
fn rejects_corruption_truncation_excess_and_additional_members() {
    let parent = test_root();
    let good = gzip(b"abc");
    let mut bad_crc = good.clone();
    let footer = bad_crc.len() - 8;
    bad_crc[footer] ^= 1;
    for data in [
        bad_crc,
        good[..good.len() - 1].to_vec(),
        good[..good.len() / 2].to_vec(),
        gzip(b"ab"),
        gzip(b"abcd"),
        [good.as_slice(), &gzip(b"")].concat(),
        [good.as_slice(), b"trailing bytes"].concat(),
    ] {
        with_workspace(&parent, |root| {
            let stock = EmbeddedStock {
                manifest: br#"[["a",3]]"#,
                gzip: &data,
            };
            assert!(stock.extract(root, 3, &mut Vec::new()).is_err());
            Ok(())
        })
        .unwrap();
    }
}

#[test]
fn extraction_refuses_existing_files() {
    let parent = test_root();
    with_workspace(&parent, |root| {
        let output = root.join("a");
        fs::write(&output, b"existing").unwrap();
        let stock = EmbeddedStock {
            manifest: br#"[["a",3]]"#,
            gzip: &gzip(b"abc"),
        };
        assert!(stock.extract(root, 3, &mut Vec::new()).is_err());
        assert_eq!(fs::read(output).unwrap(), b"existing");
        Ok(())
    })
    .unwrap();
}

#[test]
fn runtime_self_check_explicitly_cleans_after_success_and_partial_extraction() {
    let base = test_root();
    let fixture = super::super::fresh_workspace(&base.path).unwrap();
    let root = fixture.path();
    let unrelated = root.join("keep");
    fs::write(&unrelated, b"owned by outer workspace").unwrap();
    let manifest = format!(r#"[["a",null],["a/first",3],["last",{}]]"#, STOCK_BYTES - 3);
    let compressed = gzip(b"abc");
    let invalid = RuntimeSource::Embedded(EmbeddedStock {
        manifest: manifest.as_bytes(),
        gzip: &compressed,
    });
    for (source, expected) in [(invalid, Err(INVALID)), (RuntimeSource::embedded(), Ok(()))] {
        assert_eq!(verify_runtime_in(root, source), expected);
        assert_eq!(fs::read_dir(root).unwrap().count(), 1);
        assert_eq!(fs::read(&unrelated).unwrap(), b"owned by outer workspace");
    }
}

#[test]
fn exclusive_workspace_creation_leaves_existing_directory_untouched() {
    let base = test_root();
    let fixture = super::super::fresh_workspace(&base.path).unwrap();
    let name = "aliasmode-import-existing";
    let existing = fixture.path().join(name);
    fs::create_dir(&existing).unwrap();
    let marker = existing.join("keep");
    fs::write(&marker, b"pre-existing").unwrap();

    let parent = Directory::open(fixture.path())
        .unwrap()
        .pin_workspace_parent()
        .unwrap();
    assert!(super::super::create_workspace(&parent, name).is_err());
    assert_eq!(fs::read(marker).unwrap(), b"pre-existing");
}

#[test]
fn workspace_root_cannot_be_replaced_during_work_or_cleanup() {
    let base = test_root();
    let fixture = super::super::fresh_workspace(&base.path).unwrap();
    let parent = Directory::open(fixture.path()).unwrap();
    let other = fixture.path().join("unrelated");
    fs::create_dir(&other).unwrap();
    let marker = other.join("keep");
    fs::write(&marker, b"unrelated").unwrap();

    for expected in [Ok(()), Err("SYNTHETIC_FAILURE")] {
        let mut owned = None;
        let renamed = fixture.path().join("renamed");
        let result = with_workspace(&parent, |root| {
            owned = Some(root.to_owned());
            assert!(fs::rename(root, &renamed).is_err());
            assert!(fs::rename(&other, root).is_err());
            assert!(fs::create_dir(root).is_err());
            fs::create_dir(root.join("nested")).unwrap();
            fs::write(root.join("nested").join("payload"), b"staged").unwrap();
            expected
        });
        assert_eq!(result, expected);
        assert!(!owned.unwrap().exists());
        assert!(!renamed.exists());
        assert_eq!(fs::read(&marker).unwrap(), b"unrelated");
    }

    let mut held = None;
    let mut staged = None;
    assert_eq!(
        with_workspace(&parent, |root| {
            let path = root.join("locked");
            fs::write(&path, b"retained on failed cleanup").unwrap();
            held = Some(pinned_file(&path).unwrap());
            staged = Some(path);
            Ok(())
        }),
        Err("WORKSPACE_FAILED")
    );
    drop(held);
    assert_eq!(
        fs::read(staged.unwrap()).unwrap(),
        b"retained on failed cleanup"
    );
    assert_eq!(fs::read(marker).unwrap(), b"unrelated");
}
