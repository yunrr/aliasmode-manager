use super::{pin_list_directory, pinned_file, unsafe_path, with_workspace, Directory, Result};
use flate2::bufread::GzDecoder;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::path::Path;

const STOCK_BYTES: u64 = 375_096_692;
const STOCK_HASH: &str = "ebb796d619f77a8aea147caef01cde2f3dbcceb9b3deb7fee655afa9ca40d612";
const MAX_ENTRIES: usize = 512;
const MAX_COMPONENT_BYTES: usize = 255;
const MAX_DEPTH: usize = 4;
const MAX_MANIFEST_BYTES: usize = MAX_ENTRIES * ((MAX_DEPTH + 1) * (MAX_COMPONENT_BYTES + 1) + 32);
const INVALID: &str = "ELECTRON_DIST_INVALID";

#[derive(Clone, Copy)]
pub(super) enum RuntimeSource<'a> {
    Embedded(EmbeddedStock<'a>),
    Explicit(&'a Path),
}

impl RuntimeSource<'_> {
    pub(super) fn embedded() -> Self {
        Self::Embedded(EmbeddedStock {
            manifest: include_bytes!(concat!(env!("OUT_DIR"), "/stock.json")),
            gzip: include_bytes!(concat!(env!("OUT_DIR"), "/stock.gz")),
        })
    }
}

#[derive(Clone, Copy)]
pub(super) struct EmbeddedStock<'a> {
    manifest: &'a [u8],
    gzip: &'a [u8],
}

pub(super) fn verify_runtime_in(parent: &Path, source: RuntimeSource<'_>) -> Result<()> {
    let parent = Directory::open(parent).map_err(|_| "WORKSPACE_FAILED")?;
    with_workspace(&parent, |root| {
        drop(stage_electron(source, &root.join("electron"))?);
        Ok(())
    })
}

pub(super) fn stage_electron(source: RuntimeSource<'_>, dest: &Path) -> Result<Vec<File>> {
    fs::create_dir(dest).map_err(|_| "WORKSPACE_FAILED")?;
    let mut staging_pins = vec![pin_list_directory(dest).map_err(|_| "WORKSPACE_FAILED")?];
    match source {
        RuntimeSource::Embedded(stock) => stock.extract(dest, STOCK_BYTES, &mut staging_pins),
        RuntimeSource::Explicit(path) => stage_explicit(path, dest, &mut staging_pins),
    }
    .map_err(|_| INVALID)?;

    let mut stock = StockVerification {
        hash: Sha256::new(),
        bytes: STOCK_BYTES,
        entries: MAX_ENTRIES,
        pins: Vec::new(),
    };
    // Hash the actual directory listing and bytes that Electron will see, through retained pins.
    stock.visit(dest, "", 0).map_err(|_| INVALID)?;
    if stock.bytes != 0 || hex::encode(stock.hash.finalize()) != STOCK_HASH {
        return Err(INVALID);
    }
    Ok(stock.pins)
}

type Entry<'a> = (&'a str, Option<u64>);

impl<'a> EmbeddedStock<'a> {
    fn entries(&self, limit: u64) -> io::Result<Vec<Entry<'a>>> {
        if self.manifest.len() > MAX_MANIFEST_BYTES {
            return Err(unsafe_path());
        }
        let entries: Vec<Entry<'a>> = serde_json::from_slice(self.manifest)?;
        if entries.is_empty() || entries.len() > MAX_ENTRIES {
            return Err(unsafe_path());
        }

        let mut previous: Option<&str> = None;
        let mut seen = HashSet::with_capacity(entries.len());
        let mut parents = vec![""];
        let mut remaining = limit;
        for &(path, size) in &entries {
            let depth = path.split('/').count();
            let max_depth = if size.is_some() {
                MAX_DEPTH + 1
            } else {
                MAX_DEPTH
            };
            if depth > max_depth
                || path.split('/').any(|component| !valid_component(component))
                || previous.is_some_and(|prior| prior.split('/').cmp(path.split('/')).is_ge())
                || !seen.insert(path.to_ascii_lowercase())
            {
                return Err(unsafe_path());
            }
            let parent = path.rsplit_once('/').map_or("", |(parent, _)| parent);
            while parents.last().is_some_and(|current| *current != parent) {
                parents.pop();
            }
            if parents.is_empty() {
                return Err(unsafe_path());
            }
            if let Some(size) = size {
                remaining = remaining.checked_sub(size).ok_or_else(unsafe_path)?;
            } else {
                parents.push(path);
            }
            previous = Some(path);
        }
        if remaining != 0 {
            return Err(unsafe_path());
        }
        Ok(entries)
    }

    fn extract(&self, dest: &Path, limit: u64, directory_pins: &mut Vec<File>) -> io::Result<()> {
        let entries = self.entries(limit)?;
        let mut decoder = GzDecoder::new(self.gzip);
        for (name, size) in entries {
            let path = dest.join(name.replace('/', "\\"));
            if let Some(size) = size {
                copy_sized((&mut decoder).take(size), &path, size)?;
            } else {
                create_stock_directory(&path, directory_pins)?;
            }
        }
        // This read checks the member footer even when the last file ended at the exact limit.
        // The buffered decoder leaves any bytes from a subsequent member unconsumed.
        if decoder.read(&mut [0])? != 0 || !decoder.into_inner().is_empty() {
            return Err(unsafe_path());
        }
        Ok(())
    }
}

fn valid_component(name: &str) -> bool {
    if name.is_empty()
        || name.len() > MAX_COMPONENT_BYTES
        || name.ends_with([' ', '.'])
        || name
            .bytes()
            .any(|b| !(b' '..=b'~').contains(&b) || b"<>:\"/\\|?*".contains(&b))
    {
        return false;
    }
    let stem = name.split('.').next().unwrap_or(name).trim_end_matches(' ');
    let stem = stem.to_ascii_uppercase();
    !(matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || matches!(
        stem.as_bytes(),
        [b'C', b'O', b'M', b'1'..=b'9'] | [b'L', b'P', b'T', b'1'..=b'9']
    ))
}

fn copy_sized(mut source: impl Read, path: &Path, size: u64) -> io::Result<()> {
    let mut out = OpenOptions::new().write(true).create_new(true).open(path)?;
    if io::copy(&mut source, &mut out)? != size {
        return Err(unsafe_path());
    }
    Ok(())
}

fn create_stock_directory(path: &Path, pins: &mut Vec<File>) -> io::Result<()> {
    fs::create_dir(path)?;
    pins.push(pin_list_directory(path)?);
    Ok(())
}

fn stock_names(path: &Path, remaining: &mut usize) -> io::Result<Vec<String>> {
    let mut names = fs::read_dir(path)?
        .take(*remaining + 1)
        .map(|entry| {
            entry?
                .file_name()
                .into_string()
                .ok()
                .filter(|name| valid_component(name))
                .ok_or_else(unsafe_path)
        })
        .collect::<io::Result<Vec<_>>>()?;
    *remaining = remaining.checked_sub(names.len()).ok_or_else(unsafe_path)?;
    names.sort_unstable();
    Ok(names)
}

fn stage_explicit(source: &Path, dest: &Path, dest_pins: &mut Vec<File>) -> io::Result<()> {
    let stock = Directory::open(source)?;
    let mut version = String::new();
    pinned_file(&stock.path.join("version"))?
        .take(32)
        .read_to_string(&mut version)?;
    if version.trim().trim_start_matches('v') != "45.8.2" {
        return Err(unsafe_path());
    }
    let mut copy = StockCopy {
        bytes: STOCK_BYTES,
        entries: MAX_ENTRIES,
        dest_pins,
    };
    copy.visit(&stock.path, dest, 0)
}

struct StockCopy<'a> {
    bytes: u64,
    entries: usize,
    dest_pins: &'a mut Vec<File>,
}

impl StockCopy<'_> {
    fn visit(&mut self, source: &Path, dest: &Path, depth: usize) -> io::Result<()> {
        if depth > MAX_DEPTH {
            return Err(unsafe_path());
        }
        let _source_pin = pin_list_directory(source)?;
        for name in stock_names(source, &mut self.entries)? {
            let from = source.join(&name);
            let to = dest.join(name);
            if fs::symlink_metadata(&from)?.is_dir() {
                create_stock_directory(&to, self.dest_pins)?;
                self.visit(&from, &to, depth + 1)?;
            } else {
                let file = pinned_file(&from)?;
                let size = file.metadata()?.len();
                self.bytes = self.bytes.checked_sub(size).ok_or_else(unsafe_path)?;
                copy_sized(file.take(size + 1), &to, size)?;
            }
        }
        Ok(())
    }
}

struct StockVerification {
    hash: Sha256,
    bytes: u64,
    entries: usize,
    pins: Vec<File>,
}

impl StockVerification {
    fn visit(&mut self, directory: &Path, prefix: &str, depth: usize) -> io::Result<()> {
        if depth > MAX_DEPTH {
            return Err(unsafe_path());
        }
        self.pins.push(pin_list_directory(directory)?);
        for name in stock_names(directory, &mut self.entries)? {
            let path = directory.join(&name);
            let entry = format!("{prefix}{name}");
            if fs::symlink_metadata(&path)?.is_dir() {
                serde_json::to_writer(&mut self.hash, &["directory", &entry])?;
                self.hash.update(b"\n");
                self.visit(&path, &format!("{entry}/"), depth + 1)?;
            } else {
                let mut file = pinned_file(&path)?;
                let size = file.metadata()?.len();
                self.bytes = self.bytes.checked_sub(size).ok_or_else(unsafe_path)?;
                let mut digest = Sha256::new();
                if io::copy(&mut (&mut file).take(size + 1), &mut digest)? != size {
                    return Err(unsafe_path());
                }
                self.pins.push(file);
                serde_json::to_writer(
                    &mut self.hash,
                    &["file", &entry, &hex::encode(digest.finalize())],
                )?;
                self.hash.update(b"\n");
            }
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "embedded_tests.rs"]
mod tests;
