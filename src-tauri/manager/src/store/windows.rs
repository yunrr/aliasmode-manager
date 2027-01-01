use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::{Component, Path, PathBuf, Prefix};
use std::ptr::{null, null_mut};
use std::slice;
use windows_sys::Win32::Foundation::LocalFree;
use windows_sys::Win32::Security::Cryptography::{
    CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
};
use windows_sys::Win32::Storage::FileSystem::{
    GetFileInformationByHandle, GetFinalPathNameByHandleW, MoveFileExW, BY_HANDLE_FILE_INFORMATION,
    FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
    MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, VOLUME_NAME_GUID,
};

pub(super) struct Directory {
    path: PathBuf,
    _pin: File,
}

impl Directory {
    pub(super) fn profile(path: &Path) -> io::Result<Vec<Self>> {
        if path.as_os_str().is_empty() || path.components().any(|part| part == Component::ParentDir)
        {
            return Err(invalid_path());
        }
        let absolute = std::path::absolute(path)?;
        let mut components = absolute.components();
        let drive = match components.next() {
            Some(Component::Prefix(prefix)) => match prefix.kind() {
                Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => drive,
                _ => return Err(invalid_path()),
            },
            _ => return Err(invalid_path()),
        };
        if components.next() != Some(Component::RootDir) {
            return Err(invalid_path());
        }

        // Open each component without following its reparse point. Keep the ancestors pinned
        // without write or delete sharing to prevent retargeting and directory moves.
        let drive = PathBuf::from(format!(r"\\?\{}:\", char::from(drive)));
        let first = Self::open(&drive, None)?;
        if first.path.parent().is_some() {
            // Reject drive aliases pointing at a directory beneath a volume root.
            return Err(invalid_path());
        }
        let mut directories = vec![first];
        for component in components {
            let Component::Normal(name) = component else {
                return Err(invalid_path());
            };
            let name = name.encode_wide().collect::<Vec<_>>();
            if name.iter().any(|&c| matches!(c, 0 | 58)) || matches!(name.last(), Some(32 | 46)) {
                return Err(invalid_path());
            }
            let parent = directories.last().ok_or_else(invalid_path)?;
            directories.push(parent.create_child(Path::new(&OsString::from_wide(&name)))?);
        }
        Ok(directories)
    }

    pub(super) fn path(&self) -> &Path {
        &self.path
    }

    pub(super) fn child(&self, name: impl AsRef<Path>) -> io::Result<Self> {
        Self::open(&self.path.join(name), Some(&self.path))
    }

    pub(super) fn create_child(&self, name: impl AsRef<Path>) -> io::Result<Self> {
        let name = name.as_ref();
        match self.child(name) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                match fs::create_dir(self.path.join(name)) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                    Err(error) => return Err(error),
                }
                self.child(name)
            }
            result => result,
        }
    }

    fn open(path: &Path, parent: Option<&Path>) -> io::Result<Self> {
        let file = OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let info = file_information(&file)?;
        if info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0
            || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        {
            return Err(invalid_path());
        }
        let path = final_path(&file)?;
        if parent.is_some_and(|parent| path.parent() != Some(parent)) {
            return Err(invalid_path());
        }
        Ok(Self { path, _pin: file })
    }

    pub(super) fn lock(&self, name: &str) -> io::Result<File> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .share_mode(0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(self.path.join(name))?;
        self.check_file(&file, name)?;
        Ok(file)
    }

    pub(super) fn read_file(&self, name: &str) -> io::Result<File> {
        let file = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(self.path.join(name))?;
        self.check_file(&file, name)?;
        Ok(file)
    }

    pub(super) fn stage(&self, name: &str) -> io::Result<File> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(self.path.join(name))?;
        self.check_file(&file, name)?;
        Ok(file)
    }

    fn check_file(&self, file: &File, name: &str) -> io::Result<()> {
        let info = file_information(file)?;
        if info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0
            || info.nNumberOfLinks != 1
            || final_path(file)? != self.path.join(name)
        {
            return Err(invalid_path());
        }
        Ok(())
    }
}

fn file_information(file: &File) -> io::Result<BY_HANDLE_FILE_INFORMATION> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // The borrowed handle remains valid through this call and info is writable.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(info)
}

fn final_path(file: &File) -> io::Result<PathBuf> {
    // Volume GUID paths keep subsequent operations on this volume even if a drive alias changes.
    let mut buffer = vec![0; 512];
    loop {
        let written = unsafe {
            GetFinalPathNameByHandleW(
                file.as_raw_handle(),
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                VOLUME_NAME_GUID,
            )
        } as usize;
        if written == 0 {
            return Err(io::Error::last_os_error());
        }
        if written < buffer.len() {
            let path = PathBuf::from(OsString::from_wide(&buffer[..written]));
            if !matches!(path.components().next(), Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Verbatim(_)))
            {
                return Err(invalid_path());
            }
            return Ok(path);
        }
        buffer.resize(written + 1, 0);
    }
}

fn invalid_path() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid store path")
}

pub(super) fn publish(source: &Path, target: &Path, replace: bool) -> io::Result<()> {
    let wide = |path: &Path| {
        path.as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>()
    };
    let source = wide(source);
    let target = wide(target);
    let flags = MOVEFILE_WRITE_THROUGH
        | if replace {
            MOVEFILE_REPLACE_EXISTING
        } else {
            0
        };
    // Same-directory rename. Without COPY_ALLOWED this cannot degrade to copy and delete.
    if unsafe { MoveFileExW(source.as_ptr(), target.as_ptr(), flags) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub(super) struct CryptBuffer {
    blob: CRYPT_INTEGER_BLOB,
    plaintext: bool,
}

impl CryptBuffer {
    pub(super) fn bytes(&self) -> &[u8] {
        // DPAPI owns this allocation until LocalFree. transform rejects a null pointer.
        unsafe { slice::from_raw_parts(self.blob.pbData, self.blob.cbData as usize) }
    }
}

impl Drop for CryptBuffer {
    fn drop(&mut self) {
        if !self.blob.pbData.is_null() {
            unsafe {
                if self.plaintext {
                    clear(slice::from_raw_parts_mut(
                        self.blob.pbData,
                        self.blob.cbData as usize,
                    ));
                }
                LocalFree(self.blob.pbData.cast());
            }
        }
    }
}

pub(super) fn clear(bytes: &mut [u8]) {
    for byte in bytes {
        // A volatile write prevents elision of the wipe when releasing the temporary buffer.
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
}

pub(super) fn dpapi(bytes: &[u8], protect: bool) -> Result<CryptBuffer, ()> {
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len().try_into().map_err(|_| ())?,
        pbData: bytes.as_ptr().cast_mut(),
    };
    let mut output = CryptBuffer {
        blob: CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: null_mut(),
        },
        plaintext: !protect,
    };
    // Caller-owned input stays alive during the call. Current-user scope is the default.
    let success = unsafe {
        if protect {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output.blob,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output.blob,
            )
        }
    };
    if success == 0 || output.blob.pbData.is_null() {
        return Err(());
    }
    Ok(output)
}
