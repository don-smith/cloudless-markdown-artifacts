//! Relative paths inside the mapped folder.
//!
//! Every path a request names is relative to the root, `/`-separated, and checked here before
//! anything touches the file system: no empty, `.` or `..` segment, no `\`, no NUL, nothing
//! absolute, and at most [`MAX_RELATIVE_PATH_BYTES`] bytes (the contract can only bound
//! characters). A checked path then resolves under the canonical root, and a path whose
//! canonical form leaves the root, through a symlink for example, is `outside_root`.

use std::path::{Path, PathBuf};

use cloudless_package_sdk::BackendError;
use serde_json::json;

/// The longest relative path, in UTF-8 bytes.
pub const MAX_RELATIVE_PATH_BYTES: usize = 4096;

/// The path is not a valid relative path, or it resolves outside the mapped folder. Not
/// retryable. `details.reason` says which.
pub const OUTSIDE_ROOT: &str = "markdown-artifacts.outside_root";
/// Nothing exists at the path. Not retryable.
pub const NOT_FOUND: &str = "markdown-artifacts.not_found";

/// Why a relative path is refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathRefusal {
    /// The path is empty.
    Empty,
    /// The path is longer than [`MAX_RELATIVE_PATH_BYTES`].
    TooLong,
    /// The path starts with `/`.
    Absolute,
    /// The path holds a `\`.
    Backslash,
    /// The path holds a NUL.
    Nul,
    /// The path has an empty segment (`a//b` or a trailing `/`).
    EmptySegment,
    /// The path has a `.` or `..` segment.
    DotSegment,
    /// The path's canonical form is outside the mapped folder.
    OutsideRoot,
}

impl PathRefusal {
    /// The stable reason code in `details.reason`.
    #[must_use]
    pub const fn reason(self) -> &'static str {
        match self {
            Self::Empty => "empty",
            Self::TooLong => "too_long",
            Self::Absolute => "absolute",
            Self::Backslash => "backslash",
            Self::Nul => "nul",
            Self::EmptySegment => "empty_segment",
            Self::DotSegment => "dot_segment",
            Self::OutsideRoot => "outside_root",
        }
    }

    /// The Package error a request receives.
    #[must_use]
    pub fn error(self) -> BackendError {
        BackendError::new(OUTSIDE_ROOT, false, json!({ "reason": self.reason() }))
    }
}

/// Checks the form of `path` without touching the file system.
///
/// # Errors
///
/// Returns the first rule the path breaks.
pub fn check_relative(path: &str) -> Result<(), PathRefusal> {
    if path.is_empty() {
        return Err(PathRefusal::Empty);
    }
    if path.len() > MAX_RELATIVE_PATH_BYTES {
        return Err(PathRefusal::TooLong);
    }
    if path.starts_with('/') {
        return Err(PathRefusal::Absolute);
    }
    if path.contains('\\') {
        return Err(PathRefusal::Backslash);
    }
    if path.contains('\0') {
        return Err(PathRefusal::Nul);
    }
    for segment in path.split('/') {
        match segment {
            "" => return Err(PathRefusal::EmptySegment),
            "." | ".." => return Err(PathRefusal::DotSegment),
            _ => {}
        }
    }
    Ok(())
}

/// Why a relative path cannot be resolved.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResolveError {
    /// The path is refused.
    Refused(PathRefusal),
    /// Nothing exists at the path.
    NotFound,
}

impl ResolveError {
    /// The Package error a request receives.
    #[must_use]
    pub fn error(self) -> BackendError {
        match self {
            Self::Refused(refusal) => refusal.error(),
            Self::NotFound => BackendError::new(NOT_FOUND, false, json!({})),
        }
    }
}

/// Resolves `path` under `root`, which must already be canonical, and returns the canonical
/// path. Blocking: it reads the file system.
///
/// # Errors
///
/// Returns a refusal for a malformed path or one whose canonical form is outside `root`, and
/// `NotFound` when nothing exists there.
pub fn resolve(root: &Path, path: &str) -> Result<PathBuf, ResolveError> {
    check_relative(path).map_err(ResolveError::Refused)?;
    let joined = path
        .split('/')
        .fold(root.to_path_buf(), |at, segment| at.join(segment));
    let canonical = joined.canonicalize().map_err(|_| ResolveError::NotFound)?;
    if canonical.starts_with(root) {
        Ok(canonical)
    } else {
        Err(ResolveError::Refused(PathRefusal::OutsideRoot))
    }
}

/// Joins the normal components of `relative` with `/`, or `None` when one is not UTF-8.
#[must_use]
pub fn display(relative: &Path) -> Option<String> {
    let mut parts = Vec::new();
    for component in relative.components() {
        match component {
            std::path::Component::Normal(name) => parts.push(name.to_str()?),
            _ => return None,
        }
    }
    Some(parts.join("/"))
}
