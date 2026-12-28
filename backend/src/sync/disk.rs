//! All writes below the selected directory use pinned, no-follow directory
//! handles. Package-private recovery and staging files never enter the index.
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use cloudless_package_sdk::{CancellationToken, storage::write_atomic};
use rustix::fs::{self, AtFlags, Mode, OFlags, RenameFlags};
use sha2::{Digest, Sha256};

use super::model::{self, CONFLICTS};
use super::{Result, invalid};
use crate::{index, root, watch};

pub fn hash(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub fn random() -> Result<String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| root::storage_failed())?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

pub fn identity(path: &Path) -> Result<(u64, u64)> {
    let meta = std::fs::symlink_metadata(path).map_err(|_| root::storage_failed())?;
    if !meta.is_dir() || path.canonicalize().ok().as_deref() != Some(path) {
        return Err(invalid());
    }
    Ok((meta.dev(), meta.ino()))
}

fn directory() -> OFlags {
    OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC
}

pub struct Scan {
    pub files: index::Listing,
    filter: watch::Filter,
    root: PathBuf,
    dir: File,
    recovery: PathBuf,
}

impl Scan {
    pub fn open(
        path: PathBuf,
        expected: (u64, u64),
        recovery: PathBuf,
        token: &CancellationToken,
    ) -> Result<Self> {
        let dir = File::from(fs::open(&path, directory(), Mode::empty()).map_err(|_| invalid())?);
        let meta = dir.metadata().map_err(|_| invalid())?;
        if (meta.dev(), meta.ino()) != expected || identity(&path)? != expected {
            return Err(invalid());
        }
        let files = index::scan(&path, index::MAX_ENTRIES, token)?;
        if files.truncated || !files.diagnostics.is_empty() {
            return Err(invalid());
        }
        let filter = watch::Filter::new(&path, &files.ignore_files);
        Ok(Self {
            files,
            filter,
            root: path,
            dir,
            recovery,
        })
    }

    pub fn accepts(&self, path: &str) -> bool {
        model::limit(path).is_some()
            && if model::rule(path) {
                self.filter.admits_rule(&self.root.join(path))
            } else {
                self.filter.admits(&self.root.join(path))
            }
    }

    pub fn listed(&self, path: &str) -> bool {
        if model::rule(path) {
            self.files
                .ignore_files
                .binary_search_by(|p| p.as_str().cmp(path))
                .is_ok()
        } else {
            self.files.files.contains_key(path)
        }
    }

    pub fn protects_local_files(
        &self,
        path: &str,
        incoming: Option<&[u8]>,
        known: &std::collections::BTreeMap<String, String>,
        cancel: &CancellationToken,
    ) -> io::Result<bool> {
        let current = self.read(path)?;
        super::ignored::protects_local_files(
            &self.root,
            path,
            current.as_deref(),
            incoming,
            cancel,
            |p| {
                self.listed(p)
                    || known.get(p).is_some_and(|expected| {
                        self.read(p)
                            .ok()
                            .flatten()
                            .is_some_and(|bytes| hash(&bytes) == *expected)
                    })
            },
        )
        .map_err(|_| io::ErrorKind::PermissionDenied.into())
    }

    fn parent(&self, path: &str, create: bool) -> io::Result<File> {
        let mut dir = self.dir.try_clone()?;
        let mut parts = path.split('/').peekable();
        while let Some(part) = parts.next() {
            if parts.peek().is_none() {
                break;
            }
            let next = match fs::openat(&dir, part, directory(), Mode::empty()) {
                Err(rustix::io::Errno::NOENT) if create => {
                    fs::mkdirat(&dir, part, Mode::RWXU)?;
                    fs::openat(&dir, part, directory(), Mode::empty())?
                }
                other => other?,
            };
            dir = File::from(next);
        }
        Ok(dir)
    }

    pub fn read(&self, path: &str) -> io::Result<Option<Vec<u8>>> {
        let Some(limit) = model::limit(path) else {
            return Err(io::ErrorKind::InvalidInput.into());
        };
        let file = self
            .parent(path, false)
            .and_then(|dir| read_at(&dir, name(path), limit));
        match file {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    pub fn conflict(&self, path: &str, bytes: &[u8]) -> io::Result<()> {
        let dest = format!("{CONFLICTS}/{}/{path}", hash(bytes));
        let dir = self.parent(&dest, true)?;
        match read_at(&dir, name(path), crate::read::MAX_DOCUMENT_BYTES) {
            Ok(existing) if existing == bytes => Ok(()),
            Ok(_) => Err(io::ErrorKind::AlreadyExists.into()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                install(&dir, name(path), Some(bytes), false).map(|_| ())
            }
            Err(e) => Err(e),
        }
    }

    pub fn apply(
        &self,
        path: &str,
        expected: Option<&str>,
        incoming: Option<&[u8]>,
    ) -> io::Result<()> {
        let limit = model::limit(path).ok_or(io::ErrorKind::InvalidInput)?;
        if !self.accepts(path) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let current = self.read(path)?;
        if current.as_deref().map(hash).as_deref() != expected {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        if current.as_deref() == incoming {
            return Ok(());
        }
        let archive =
            |bytes: &[u8]| write_atomic(&self.recovery.join(hash(bytes)).join(path), bytes);
        if let Some(bytes) = &current {
            archive(bytes)?;
        }
        let dir = self.parent(path, incoming.is_some())?;
        if let Some(displaced) = install(&dir, name(path), incoming, current.is_some())? {
            // An editor may have saved between validation and exchange. Keep
            // those exact bytes too, even if they differ from our scan.
            let actual = read_at(&dir, &displaced, limit)?;
            if Some(&actual) != current.as_ref() {
                archive(&actual)?;
                self.conflict(path, &actual)?;
            }
            fs::unlinkat(&dir, displaced.as_str(), AtFlags::empty())?;
        }
        dir.sync_all()
    }
}

fn name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn read_at(dir: &File, name: &str, limit: u64) -> io::Result<Vec<u8>> {
    let file = File::from(fs::openat(
        dir,
        name,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
        Mode::empty(),
    )?);
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > limit || meta.nlink() != 1 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut data = Vec::new();
    file.take(limit + 1).read_to_end(&mut data)?;
    if data.len() as u64 != meta.len() {
        return Err(io::ErrorKind::WouldBlock.into());
    }
    Ok(data)
}

/// Atomic, never overwrites an unexpected new file. The temporary name has no
/// reader extension. For updates and deletes it holds the exact displaced file.
fn install(
    dir: &File,
    name: &str,
    bytes: Option<&[u8]>,
    replace: bool,
) -> io::Result<Option<String>> {
    let temp = format!(".cloudless-{}", random().map_err(|_| io::ErrorKind::Other)?);
    if let Some(bytes) = bytes {
        let mut file = File::from(fs::openat(
            dir,
            temp.as_str(),
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC,
            Mode::RUSR | Mode::WUSR,
        )?);
        let flags = if replace {
            RenameFlags::EXCHANGE
        } else {
            RenameFlags::NOREPLACE
        };
        let result = file
            .write_all(bytes)
            .and_then(|()| file.sync_all())
            .and_then(|()| Ok(fs::renameat_with(dir, temp.as_str(), dir, name, flags)?));
        if let Err(error) = result {
            let _ = fs::unlinkat(dir, temp.as_str(), AtFlags::empty());
            return Err(error);
        }
    } else {
        fs::renameat_with(dir, name, dir, temp.as_str(), RenameFlags::NOREPLACE)?;
    }
    dir.sync_all()?;
    Ok(replace.then_some(temp))
}
