use super::{Error, Pair};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    os::windows::ffi::OsStrExt,
    path::Path,
    ptr::{null, null_mut},
    slice,
};
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    },
    Storage::FileSystem::{MoveFileExW, MOVEFILE_WRITE_THROUGH},
};

pub const FILES: [&str; 2] = ["state.dpapi", "preferences.dpapi"];

#[derive(Clone, Copy)]
pub enum Fault {
    None,
    Write,
    BeforePublish,
    AfterPublish,
}

#[derive(PartialEq, Deserialize, Serialize)]
enum Kind {
    State,
    Preferences,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Record {
    group: String,
    kind: Kind,
    value: Value,
}

pub fn migrate(
    destination: &Path,
    export: impl FnOnce() -> Result<Pair, Error>,
    fault: Fault,
) -> Result<Pair, Error> {
    match fs::symlink_metadata(destination) {
        Ok(_) => return reopen(destination),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(_) => return Err(Error::Destination),
    }
    let pair = export()?;
    let stage = tempfile::Builder::new()
        .prefix("stage-")
        .tempdir_in(destination.parent().ok_or(Error::Write)?)
        .map_err(|_| Error::Write)?;
    let group = stage
        .path()
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or(Error::Write)?;
    for (file, kind, value) in [
        (FILES[0], Kind::State, &pair.state),
        (FILES[1], Kind::Preferences, &pair.preferences),
    ] {
        let path = stage.path().join(file);
        if matches!(fault, Fault::Write) && file == FILES[1] {
            fs::create_dir(&path).map_err(|_| Error::Write)?;
        }
        let plaintext = serde_json::to_vec(&Record {
            group: group.to_owned(),
            kind,
            value: value.clone(),
        })
        .map_err(|_| Error::Write)?;
        let ciphertext = dpapi(&plaintext, true).map_err(|_| Error::Write)?;
        let mut staged = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .map_err(|_| Error::Write)?;
        staged
            .write_all(&ciphertext)
            .and_then(|()| staged.sync_all())
            .map_err(|_| Error::Write)?;
    }

    if reopen(stage.path())? != pair {
        return Err(Error::Destination);
    }
    if matches!(fault, Fault::BeforePublish) {
        // A killed process leaves this complete stage on disk without a published name.
        let _abandoned_path = stage.keep();
        return Err(Error::Interrupted);
    }

    publish(stage.path(), destination)?;
    // The staging path no longer exists after the rename. Never remove a published group.
    let _previous_stage_path = stage.keep();
    if matches!(fault, Fault::AfterPublish) {
        return Err(Error::Interrupted);
    }
    reopen(destination)
}

pub fn reopen(directory: &Path) -> Result<Pair, Error> {
    use std::os::windows::fs::MetadataExt;

    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    let metadata = fs::symlink_metadata(directory).map_err(|_| Error::Destination)?;
    if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(Error::Destination);
    }

    let read = |name, kind| {
        let path = directory.join(name);
        let metadata = fs::symlink_metadata(&path).map_err(|_| Error::Destination)?;
        if !metadata.is_file() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(Error::Destination);
        }
        let ciphertext = fs::read(path).map_err(|_| Error::Destination)?;
        let plaintext = dpapi(&ciphertext, false).map_err(|_| Error::Destination)?;
        let record: Record = serde_json::from_slice(&plaintext).map_err(|_| Error::Destination)?;
        if record.kind != kind || record.group.is_empty() {
            return Err(Error::Destination);
        }
        Ok(record)
    };
    let state = read(FILES[0], Kind::State)?;
    let preferences = read(FILES[1], Kind::Preferences)?;
    if state.group != preferences.group {
        return Err(Error::Destination);
    }
    Ok(Pair {
        state: state.value,
        preferences: preferences.value,
    })
}

fn publish(stage: &Path, destination: &Path) -> Result<(), Error> {
    let wide = |path: &Path| {
        path.as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>()
    };
    // Same-volume atomic rename with write-through, without MOVEFILE_REPLACE_EXISTING.
    let success = unsafe {
        MoveFileExW(
            wide(stage).as_ptr(),
            wide(destination).as_ptr(),
            MOVEFILE_WRITE_THROUGH,
        )
    };
    if success == 0 {
        return Err(Error::Write);
    }
    Ok(())
}

fn dpapi(bytes: &[u8], protect: bool) -> Result<Vec<u8>, ()> {
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len().try_into().map_err(|_| ())?,
        pbData: bytes.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    // The API reads input and returns its own LocalAlloc buffer. Current-user scope is the default.
    let success = unsafe {
        if protect {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };

    let result = if success == 0 || output.pbData.is_null() {
        Err(())
    } else {
        // The successful non-null output is valid for cbData bytes until LocalFree.
        Ok(unsafe { slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec())
    };
    if !output.pbData.is_null() {
        unsafe {
            if !protect && success != 0 {
                output.pbData.write_bytes(0, output.cbData as usize);
            }
            LocalFree(output.pbData.cast());
        }
    }
    result
}
