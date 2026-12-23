//! The mapped folder: the checks it passes, and its record, `root.json`.
//!
//! `check_root` is adapted from Skill Sets `backend/src/folder/mapping.rs` (`check_root`). This
//! Package only reads the folder, so there is no git working tree confirmation, no overlap with
//! other mappings and no file-count limit.
//!
//! `root.json` is the only record this Package persists. It lives in the Package Data
//! Directory, is written atomically, and is never migrated silently: a record with any other
//! `schemaVersion` is reported as `unsupported_schema` and left as it is.

use std::path::{Path, PathBuf};

use cloudless_package_sdk::BackendError;
use cloudless_package_sdk::storage::write_atomic;
use serde::{Deserialize, Serialize};
use serde_json::json;

/// The record's file name in the Package Data Directory.
pub const RECORD_FILE: &str = "root.json";
/// The record schema this Backend reads and writes.
pub const SCHEMA_VERSION: u32 = 1;

/// The folder cannot be mapped, or the stored mapping cannot be read. Not retryable.
/// `details.reason` holds a [`Refusal::reason`].
pub const ROOT_INVALID: &str = "markdown-artifacts.root_invalid";
/// The mapped folder is missing or unreadable now. Retryable: it may come back.
pub const ROOT_UNAVAILABLE: &str = "markdown-artifacts.root_unavailable";
/// No folder is mapped. Not retryable: the same request cannot succeed until one is.
pub const ROOT_NOT_SET: &str = "markdown-artifacts.root_not_set";
/// The mapping could not be written or removed. Retryable.
pub const STORAGE_FAILED: &str = "markdown-artifacts.storage_failed";

/// Why a folder cannot be mapped, or a stored mapping cannot be used.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// The path does not start at the file system root.
    NotAbsolute,
    /// Nothing exists at the path, or it cannot be resolved.
    NotFound,
    /// The path names a file.
    NotADirectory,
    /// The folder's canonical path is not UTF-8.
    NotUtf8,
    /// The folder cannot be listed.
    Unreadable,
    /// The folder is inside this Package's data directory.
    InsideDataDirectory,
    /// The folder contains this Package's data directory.
    ContainsDataDirectory,
    /// `root.json` has a schema version this Backend does not read.
    UnsupportedSchema,
    /// `root.json` is not a record this Backend can read.
    CorruptRecord,
}

impl Refusal {
    /// The stable reason code the UI explains.
    #[must_use]
    pub const fn reason(self) -> &'static str {
        match self {
            Self::NotAbsolute => "not_absolute",
            Self::NotFound => "not_found",
            Self::NotADirectory => "not_a_directory",
            Self::NotUtf8 => "not_utf8",
            Self::Unreadable => "unreadable",
            Self::InsideDataDirectory => "inside_data_directory",
            Self::ContainsDataDirectory => "contains_data_directory",
            Self::UnsupportedSchema => "unsupported_schema",
            Self::CorruptRecord => "corrupt_record",
        }
    }

    /// The Package error a request receives.
    #[must_use]
    pub fn error(self) -> BackendError {
        BackendError::new(ROOT_INVALID, false, json!({ "reason": self.reason() }))
    }
}

/// Checks the folder at `path` and returns its canonical form. Blocking.
///
/// # Errors
///
/// Returns the first check the folder fails.
pub fn check_root(path: &str, data_directory: &Path) -> Result<PathBuf, Refusal> {
    let requested = Path::new(path);
    if !requested.is_absolute() {
        return Err(Refusal::NotAbsolute);
    }
    let root = requested.canonicalize().map_err(|_| Refusal::NotFound)?;
    if !root.is_dir() {
        return Err(Refusal::NotADirectory);
    }
    if root.to_str().is_none() {
        return Err(Refusal::NotUtf8);
    }
    if std::fs::read_dir(&root).is_err() {
        return Err(Refusal::Unreadable);
    }
    let data = data_directory
        .canonicalize()
        .unwrap_or_else(|_| data_directory.to_owned());
    if root.starts_with(&data) {
        return Err(Refusal::InsideDataDirectory);
    }
    if data.starts_with(&root) {
        return Err(Refusal::ContainsDataDirectory);
    }
    Ok(root)
}

/// The stored mapping, `root.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RootRecord {
    pub schema_version: u32,
    /// A random id for this mapping, so a later version can name more than one root.
    pub root_id: String,
    /// The canonical absolute path of the folder.
    pub path: String,
}

impl RootRecord {
    /// A new record for the canonical folder `path`, with a fresh random id.
    ///
    /// # Errors
    ///
    /// Returns `storage_failed` when no random bytes are available.
    pub fn new(path: String) -> Result<Self, BackendError> {
        let mut bytes = [0_u8; 16];
        getrandom::fill(&mut bytes).map_err(|_| storage_failed())?;
        let root_id = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        Ok(Self {
            schema_version: SCHEMA_VERSION,
            root_id,
            path,
        })
    }

    /// Whether `root_id` matches the contract's grammar.
    fn valid_id(&self) -> bool {
        (1..=64).contains(&self.root_id.len())
            && self
                .root_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    }
}

/// The record's path in `data_directory`.
#[must_use]
pub fn record_path(data_directory: &Path) -> PathBuf {
    data_directory.join(RECORD_FILE)
}

/// Reads `root.json`. Blocking.
///
/// Returns `Ok(None)` when there is no record, and `Err` with the refusal when there is one
/// this Backend cannot use. The file is never changed here.
///
/// # Errors
///
/// `UnsupportedSchema` for any other `schemaVersion`, `CorruptRecord` for anything unreadable.
pub fn load(data_directory: &Path) -> Result<Option<RootRecord>, Refusal> {
    let bytes = match std::fs::read(record_path(data_directory)) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(Refusal::CorruptRecord),
    };
    let value: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|_| Refusal::CorruptRecord)?;
    if value.get("schemaVersion") != Some(&json!(SCHEMA_VERSION)) {
        return Err(Refusal::UnsupportedSchema);
    }
    let record: RootRecord = serde_json::from_value(value).map_err(|_| Refusal::CorruptRecord)?;
    if !record.valid_id() || !Path::new(&record.path).is_absolute() {
        return Err(Refusal::CorruptRecord);
    }
    Ok(Some(record))
}

/// Writes `root.json` atomically. Blocking.
///
/// # Errors
///
/// Returns `storage_failed` when the write fails.
pub fn store(data_directory: &Path, record: &RootRecord) -> Result<(), BackendError> {
    let mut bytes = serde_json::to_vec_pretty(record).map_err(|_| storage_failed())?;
    bytes.push(b'\n');
    write_atomic(&record_path(data_directory), &bytes).map_err(|_| storage_failed())
}

/// Removes `root.json`, and nothing else. Blocking. A missing record is not an error.
///
/// # Errors
///
/// Returns `storage_failed` when the record exists and cannot be removed.
pub fn remove(data_directory: &Path) -> Result<(), BackendError> {
    match std::fs::remove_file(record_path(data_directory)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(storage_failed()),
    }
}

/// Checks that the stored root still is a readable folder, and returns its canonical form.
/// Blocking.
///
/// # Errors
///
/// Returns `root_unavailable` when the folder is missing or unreadable now.
pub fn open(record: &RootRecord) -> Result<PathBuf, BackendError> {
    let unavailable = || BackendError::new(ROOT_UNAVAILABLE, true, json!({}));
    let root = Path::new(&record.path)
        .canonicalize()
        .map_err(|_| unavailable())?;
    if !root.is_dir() || std::fs::read_dir(&root).is_err() {
        return Err(unavailable());
    }
    Ok(root)
}

/// No folder is mapped.
#[must_use]
pub fn root_not_set() -> BackendError {
    BackendError::new(ROOT_NOT_SET, false, json!({}))
}

/// The mapping could not be written or removed.
#[must_use]
pub fn storage_failed() -> BackendError {
    BackendError::new(STORAGE_FAILED, true, json!({}))
}
