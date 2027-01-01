use crate::model::{validate_preferences, validate_state, Api, Fault, Preferences, State};
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{self, Read, Seek, Write};
use std::path::Path;
use std::sync::Mutex;
use windows_sys::Win32::Foundation::{ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION};

mod windows;
use windows::Directory;

const LOCK_FILE: &str = "profile.lock";
const LIVE_DIR: &str = "current";
const INITIAL_STAGE: &str = "initial-stage";
const PAIR_FILE: &str = "pair.dpapi";
const UPDATE_STAGE: &str = "update-stage.dpapi";
const FORMAT_VERSION: u32 = 1;
const DPAPI_MAX_BYTES: u64 = u32::MAX as u64;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Envelope<S = State, P = Preferences> {
    version: u32,
    imported: bool,
    state: S,
    preferences: P,
}

pub struct Store {
    directory: Directory,
    // The lock is released by the kernel even if the process is killed. Its pathname stays put.
    _lock: File,
    _parents: Vec<Directory>,
    // Also serialize direct callers, keeping the on-disk revision check and publication together.
    ever_published: Mutex<bool>,
}

impl Store {
    pub fn open(root: &Path) -> Api<Self> {
        let parents = Directory::profile(root).map_err(storage_read)?;
        let profile = parents.last().ok_or_else(corrupt)?;
        let directory = profile.create_child("store").map_err(storage_read)?;
        let lock = directory.lock(LOCK_FILE).map_err(|error| {
            match error.raw_os_error().map(|code| code as u32) {
                Some(ERROR_SHARING_VIOLATION | ERROR_LOCK_VIOLATION) => {
                    Fault::retry("BUSY", "storage")
                }
                _ => storage_read(error),
            }
        })?;
        if lock.metadata().map_err(storage_read)?.len() != 0 {
            return Err(corrupt());
        }
        let store = Self {
            directory,
            _lock: lock,
            _parents: parents,
            ever_published: Mutex::new(false),
        };
        store.read()?;
        Ok(store)
    }

    pub fn read(&self) -> Api<(State, Preferences)> {
        let mut ever_published = self.ever_published.lock().map_err(|_| corrupt())?;
        Ok(self
            .load(&mut ever_published)?
            .map(|(_, envelope)| (envelope.state, envelope.preferences))
            .unwrap_or_default())
    }

    pub fn commit(&self, expected_revision: u64, state: &State, prefs: &Preferences) -> Api<()> {
        let mut ever_published = self.ever_published.lock().map_err(|_| write_failed())?;
        let current = self.load(&mut ever_published)?;
        let revision = current.as_ref().map_or(0, |(_, pair)| pair.state.revision);
        if expected_revision != revision {
            return Err(conflict());
        }
        if state.revision != revision && revision.checked_add(1) != Some(state.revision) {
            return Err(Fault::new("VALIDATION_FAILED", "validation"));
        }
        validate_state(state)?;
        validate_preferences(prefs)?;
        if current
            .as_ref()
            .is_some_and(|(_, pair)| pair.state == *state && pair.preferences == *prefs)
        {
            return Ok(());
        }
        let imported = current.as_ref().is_some_and(|(_, pair)| pair.imported);
        self.save(
            current.as_ref().map(|(directory, _)| directory),
            state,
            prefs,
            imported,
        )?;
        *ever_published = true;
        Ok(())
    }

    pub fn import_legacy(&self, state: Option<State>, prefs: Option<Preferences>) -> Api<()> {
        let state = state.unwrap_or_default();
        let prefs = prefs.unwrap_or_default();
        validate_state(&state)?;
        validate_preferences(&prefs)?;
        let mut ever_published = self.ever_published.lock().map_err(|_| write_failed())?;
        if let Some((_, pair)) = self.load(&mut ever_published)? {
            if pair.imported && pair.state == state && pair.preferences == prefs {
                return Ok(());
            }
            return Err(conflict());
        }
        self.save(None, &state, &prefs, true)?;
        *ever_published = true;
        Ok(())
    }

    fn load(&self, ever_published: &mut bool) -> Api<Option<(Directory, Envelope)>> {
        check_entries(&self.directory, &[LOCK_FILE, LIVE_DIR, INITIAL_STAGE])?;
        match self.directory.child(INITIAL_STAGE) {
            Ok(stage) => check_stage(&stage, PAIR_FILE)?,
            Err(error) if missing(&error) => {}
            Err(error) => return Err(storage_read(error)),
        }
        let current = match self.directory.child(LIVE_DIR) {
            Ok(current) => current,
            Err(error) if missing(&error) && !*ever_published => return Ok(None),
            Err(error) if missing(&error) => return Err(corrupt()),
            Err(error) => return Err(storage_read(error)),
        };
        *ever_published = true;
        check_entries(&current, &[PAIR_FILE, UPDATE_STAGE])?;
        check_stage_file(&current, UPDATE_STAGE)?;
        // Once the published directory exists, even a missing pair is damage.
        let file = current.read_file(PAIR_FILE).map_err(storage_read)?;
        let pair = read_pair(&file)?;
        Ok(Some((current, pair)))
    }

    fn save(
        &self,
        current: Option<&Directory>,
        state: &State,
        prefs: &Preferences,
        imported: bool,
    ) -> Api<()> {
        let pair = Envelope {
            version: FORMAT_VERSION,
            imported,
            state,
            preferences: prefs,
        };
        let mut plaintext = Vec::new();
        let encrypted = match serde_json::to_writer(&mut plaintext, &pair) {
            Ok(()) => windows::dpapi(&plaintext, true)
                .map_err(|_| Fault::retry("STORAGE_ENCRYPTION_UNAVAILABLE", "storage")),
            Err(_) => Err(write_failed()),
        };
        windows::clear(&mut plaintext);
        let encrypted = encrypted?;

        if let Some(current) = current {
            let staged = stage_pair(current, UPDATE_STAGE, encrypted.bytes(), &pair)?;
            windows::publish(
                &current.path().join(UPDATE_STAGE),
                &current.path().join(PAIR_FILE),
                true,
            )
            .map_err(|_| write_failed())?;
            drop(staged);
        } else {
            let staging = self
                .directory
                .create_child(INITIAL_STAGE)
                .map_err(|_| write_failed())?;
            check_stage(&staging, PAIR_FILE)?;
            drop(stage_pair(&staging, PAIR_FILE, encrypted.bytes(), &pair)?);
            drop(staging);
            // Publish the first pair and the indication that a store exists in the same rename.
            windows::publish(
                &self.directory.path().join(INITIAL_STAGE),
                &self.directory.path().join(LIVE_DIR),
                false,
            )
            .map_err(|_| write_failed())?;
        }
        Ok(())
    }
}

fn stage_pair(
    directory: &Directory,
    name: &str,
    bytes: &[u8],
    expected: &Envelope<&State, &Preferences>,
) -> Api<File> {
    // An interrupted transaction can leave a recognized, unpublished stage. It is never read
    // as authoritative data. Replace it only after validating the current and candidate pairs.
    if check_stage_file(directory, name)? {
        fs::remove_file(directory.path().join(name)).map_err(|_| write_failed())?;
    }
    let mut staged = directory.stage(name).map_err(|_| write_failed())?;
    staged
        .write_all(bytes)
        .and_then(|()| staged.sync_all())
        .and_then(|()| staged.rewind())
        .map_err(|_| write_failed())?;
    let reopened = read_pair(&staged)?;
    if reopened.state != *expected.state
        || reopened.preferences != *expected.preferences
        || reopened.imported != expected.imported
    {
        return Err(write_failed());
    }
    Ok(staged)
}

fn read_pair(file: &File) -> Api<Envelope> {
    let length = file.metadata().map_err(storage_read)?.len();
    if length == 0 || length > DPAPI_MAX_BYTES {
        return Err(corrupt());
    }
    let mut bytes = Vec::new();
    file.take(DPAPI_MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(storage_read)?;
    if bytes.len() as u64 != length {
        return Err(corrupt());
    }
    let plaintext = windows::dpapi(&bytes, false)
        .map_err(|_| Fault::retry("STORAGE_DECRYPT_FAILED", "storage"))?;
    let pair: Envelope = serde_json::from_slice(plaintext.bytes()).map_err(|_| corrupt())?;
    if pair.version != FORMAT_VERSION {
        return Err(corrupt());
    }
    validate_state(&pair.state).map_err(|_| corrupt())?;
    validate_preferences(&pair.preferences).map_err(|_| corrupt())?;
    Ok(pair)
}

fn check_stage(directory: &Directory, name: &str) -> Api<()> {
    check_entries(directory, &[name])?;
    check_stage_file(directory, name)?;
    Ok(())
}

fn check_stage_file(directory: &Directory, name: &str) -> Api<bool> {
    match directory.read_file(name) {
        Ok(_) => Ok(true),
        Err(error) if missing(&error) => Ok(false),
        Err(error) => Err(storage_read(error)),
    }
}

fn check_entries(directory: &Directory, allowed: &[&str]) -> Api<()> {
    for item in fs::read_dir(directory.path()).map_err(storage_read)? {
        let name = item.map_err(storage_read)?.file_name();
        if !allowed.iter().any(|&entry| name == entry) {
            return Err(corrupt());
        }
    }
    Ok(())
}

fn missing(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::NotFound
}

fn storage_read(error: io::Error) -> Fault {
    match error.kind() {
        io::ErrorKind::InvalidData | io::ErrorKind::NotFound => corrupt(),
        _ => Fault::retry("STORAGE_READ_FAILED", "storage"),
    }
}

fn corrupt() -> Fault {
    Fault::new("STORAGE_CORRUPT", "storage")
}

fn write_failed() -> Fault {
    Fault::retry("STORAGE_WRITE_FAILED", "storage")
}

fn conflict() -> Fault {
    Fault::retry("REVISION_CONFLICT", "validation")
}

#[cfg(test)]
mod tests;
