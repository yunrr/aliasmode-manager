use std::ffi::{OsStr, OsString};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use sha2::{Digest, Sha256};
use windows_sys::Win32::Storage::FileSystem::{
    GetDriveTypeW, GetFileType, GetFinalPathNameByHandleW, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_LIST_DIRECTORY,
    FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_TYPE_DISK,
};

use super::Deadline;

const HEADER_LIMIT: usize = 1024 * 1024;
const IMAGE_LIMIT: u64 = 128 * 1024 * 1024;
const EXTENDED: &str = "\\\\?\\";

static NAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i-u)^mihomo(?:-alpha|-smart)?(?:-windows-amd64(?:-(?:compatible|v[1-4]))?",
        r"(?:-v?[0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9][a-z0-9.-]*)?|-alpha-[a-z0-9]+)?)?\.exe$"
    ))
    .expect("fixed image name expression")
});

static RESERVED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)")
        .expect("fixed DOS device name expression")
});

pub(super) fn wide(text: &OsStr) -> Vec<u16> {
    text.encode_wide().chain([0]).collect()
}

fn invalid() -> io::Error {
    io::Error::other("invalid local path or image")
}

fn local_path(path: &Path) -> io::Result<&str> {
    let text = path.to_str().ok_or_else(invalid)?;
    if !matches!(text.as_bytes(), [drive, b':', b'\\', ..] if drive.is_ascii_alphabetic())
        || text.encode_utf16().count() > 1024
    {
        return Err(invalid());
    }
    if text[3..].split('\\').any(|part| {
        part.is_empty()
            || part.ends_with('.')
            || part != part.trim_end()
            || part.chars().any(|c| {
                c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '|' | '?' | '*')
            })
            || RESERVED.is_match(part)
    }) {
        return Err(invalid());
    }
    Ok(text)
}

fn literal(path: &Path) -> PathBuf {
    let mut extended = OsString::from(EXTENDED);
    extended.push(path);
    extended.into()
}

pub(super) fn dos_path(path: &str) -> &str {
    path.strip_prefix(EXTENDED).unwrap_or(path)
}

pub(super) fn same_path(l: &str, r: &str) -> bool {
    l.to_lowercase() == r.to_lowercase()
}

fn final_path(file: &File) -> io::Result<String> {
    let mut buf = vec![0_u16; 1030];
    // SAFETY: the handle identifies the open file and the buffer holds the stated number of WCHARs.
    let size = unsafe {
        GetFinalPathNameByHandleW(file.as_raw_handle(), buf.as_mut_ptr(), buf.len() as u32, 0)
    } as usize;
    if size == 0 || size >= buf.len() {
        return Err(invalid());
    }
    let text = String::from_utf16(&buf[..size]).map_err(|_| invalid())?;
    let canonical = text.strip_prefix(EXTENDED).ok_or_else(invalid)?;
    Ok(canonical.to_owned())
}

fn open_component(path: &Path, directory: bool) -> io::Result<(File, String)> {
    let mut options = OpenOptions::new();
    options.read(true).share_mode(FILE_SHARE_READ);
    if directory {
        // LIST_DIRECTORY makes the handle participate in share-mode enforcement.
        options
            .access_mode(FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS);
    } else {
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(literal(path))?;
    let meta = file.metadata()?;
    // SAFETY: this is a live handle returned by the file open above.
    let kind = unsafe { GetFileType(file.as_raw_handle()) };
    if kind != FILE_TYPE_DISK
        || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || !(if directory {
            meta.is_dir()
        } else {
            meta.is_file()
        })
    {
        return Err(invalid());
    }
    let canonical = final_path(&file)?;
    if !same_path(&canonical, path.to_str().ok_or_else(invalid)?) {
        return Err(invalid());
    }
    Ok((file, canonical))
}

fn open_path(
    path: &Path,
    directory: bool,
    create_leaf: bool,
) -> io::Result<(Vec<File>, File, String)> {
    let text = local_path(path)?;
    let root = &text[..3];
    // SAFETY: the drive root is a nul-terminated drive-letter path.
    let drive = unsafe { GetDriveTypeW(wide(OsStr::new(root)).as_ptr()) };
    if !matches!(drive, 2 | 3) {
        // DRIVE_REMOVABLE and DRIVE_FIXED are the only local disk types accepted.
        return Err(invalid());
    }
    let mut at = PathBuf::from(root);
    let mut parents = vec![open_component(&at, true)?.0];
    let mut parts = text[3..].split('\\').peekable();
    while let Some(part) = parts.next() {
        at.push(part);
        if parts.peek().is_none() {
            if create_leaf {
                match fs::create_dir(literal(&at)) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                    Err(error) => return Err(error),
                }
            }
            let (leaf, canonical) = open_component(&at, directory)?;
            return Ok((parents, leaf, canonical));
        }
        parents.push(open_component(&at, true)?.0);
    }
    Err(invalid())
}

pub(super) struct Image {
    pub(super) path: String,
    file: File,
    _parents: Vec<File>,
}

impl Image {
    pub(super) fn open(path: &Path) -> io::Result<Self> {
        let text = local_path(path)?;
        if !NAME.is_match(text.rsplit('\\').next().ok_or_else(invalid)?) {
            return Err(invalid());
        }
        let (_parents, file, path) = open_path(path, false, false)?;
        Ok(Self {
            path,
            file,
            _parents,
        })
    }

    pub(super) fn digest(
        &self,
        deadline: &Deadline<'_>,
        issue: &'static str,
    ) -> Result<String, &'static str> {
        let mut file = &self.file;
        let size = file.metadata().map_err(|_| issue)?.len();
        if !(256..=IMAGE_LIMIT).contains(&size) {
            return Err(issue);
        }
        let mut digest = Sha256::new();
        let mut block = vec![0; (size as usize).min(HEADER_LIMIT)];
        let mut remaining = size as usize;
        while remaining != 0 {
            deadline.check(issue)?;
            let length = block.len().min(remaining);
            file.read_exact(&mut block[..length]).map_err(|_| issue)?;
            if remaining == size as usize && !valid_pe(&block, size) {
                return Err(issue);
            }
            digest.update(&block[..length]);
            remaining -= length;
        }
        deadline.check(issue)?;
        Ok(hex::encode(digest.finalize()))
    }
}

// Check the same PE32+ executable shape as the TypeScript host on the locked bytes.
fn valid_pe(header: &[u8], file_size: u64) -> bool {
    let word = |at| u16::from_le_bytes([header[at], header[at + 1]]);
    let dword =
        |at| u32::from_le_bytes([header[at], header[at + 1], header[at + 2], header[at + 3]]);
    if header.len() < 256 || word(0) != 0x5a4d {
        return false;
    }
    let pe = dword(0x3c) as usize;
    if pe < 64 || pe > header.len() - 24 || dword(pe) != 0x4550 || word(pe + 4) != 0x8664 {
        return false;
    }
    let sections = usize::from(word(pe + 6));
    let optional_size = usize::from(word(pe + 20));
    let flags = word(pe + 22);
    let optional = pe + 24;
    let table = optional + optional_size;
    let end = table + sections * 40;
    if !(1..=96).contains(&sections)
        || optional_size < 112
        || end > header.len()
        || flags & 0x0002 == 0
        || flags & 0x2000 != 0
        || word(optional) != 0x020b
        || !matches!(word(optional + 68), 2 | 3)
        || dword(optional + 16) == 0
    {
        return false;
    }
    (table..end).step_by(40).all(|offset| {
        let count = u64::from(dword(offset + 16));
        let start = u64::from(dword(offset + 20));
        count == 0 || (start >= end as u64 && start + count <= file_size)
    })
}

pub(super) struct RunDir {
    path: PathBuf,
    cleaned: bool,
    lock: Option<File>,
    _home: File,
    _parents: Vec<File>,
}

impl RunDir {
    pub(super) fn new(home: &Path) -> io::Result<Self> {
        let (_parents, _home, canonical) = open_path(home, true, true)?;
        let unique = tempfile::Builder::new()
            .prefix("run-")
            .rand_bytes(32)
            .tempdir_in(Path::new(&canonical))?;
        local_path(unique.path())?;
        let (lock, _) = open_component(unique.path(), true)?;
        Ok(Self {
            path: unique.keep(),
            cleaned: false,
            lock: Some(lock),
            _home,
            _parents,
        })
    }

    pub(super) fn path(&self) -> &Path {
        &self.path
    }

    pub(super) fn clean(&mut self) -> io::Result<()> {
        if self.cleaned {
            return Ok(());
        }
        // Ancestors stay pinned while Rust's Windows handle-relative removal runs.
        drop(self.lock.take());
        match fs::remove_dir_all(literal(&self.path)) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        self.cleaned = true;
        Ok(())
    }
}

impl Drop for RunDir {
    fn drop(&mut self) {
        let _ = self.clean();
    }
}
