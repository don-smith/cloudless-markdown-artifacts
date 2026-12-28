//! The index of the mapped folder: what is listed, in what order, and how it is paged.
//!
//! The walk follows MD Here's scanner (mdhere@790e6b0:src-tauri/src/library/scanner.rs):
//! `ignore::WalkBuilder` with hidden files included, symlinks never followed, `.gitignore`
//! respected, and `.git`, `.hg` and `.svn` always skipped. Each listed file records its size and
//! modified time; nothing is hashed. Folders come first, in natural case-insensitive order
//! ([`natural_compare`], from the same file).
//!
//! The listing goes to the UI as a flat pre-order list of `{depth, name, kind}` entries, paged by
//! [`snapshot_page`] under [`PAGE_BUDGET_BYTES`] of encoded JSON. A cursor is bound to the
//! revision it was issued for, so a listing that changes mid-paging is `revision_changed`.

use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use cloudless_package_sdk::{BackendError, CancellationToken};
use ignore::WalkBuilder;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::paths;

/// The most entries (files and folders) one listing holds. Past it the listing is truncated.
pub const MAX_ENTRIES: usize = 50_000;
/// The encoded size of one page's entries: under the Host's 256 KiB message limit, with room
/// for the rest of the response.
pub const PAGE_BUDGET_BYTES: usize = 200 * 1024;
/// The most entries in one page (`entries.maxItems`).
pub const MAX_PAGE_ENTRIES: usize = 16_384;
/// The most diagnostics one listing carries (`diagnostics.maxItems`).
pub const MAX_DIAGNOSTICS: usize = 16;

/// The listing changed while it was being paged. Retryable: start again from the first page.
pub const REVISION_CHANGED: &str = "markdown-artifacts.revision_changed";
/// The cursor was not issued by this Backend. Not retryable.
pub const INVALID_CURSOR: &str = "markdown-artifacts.invalid_cursor";
/// Diagnostic: the listing stopped at [`MAX_ENTRIES`].
pub const ENTRY_LIMIT: &str = "markdown-artifacts.entry_limit";
/// Diagnostic: some entries could not be read or have names that are not UTF-8.
pub const SKIPPED_ENTRIES: &str = "markdown-artifacts.skipped_entries";

/// The ignore files the walk reads in every folder.
pub const IGNORE_FILES: [&str; 2] = [".gitignore", ".ignore"];
/// Version-control folders that are never listed or descended into.
const VCS_FOLDERS: [&str; 3] = [".git", ".hg", ".svn"];
const MARKDOWN: [&str; 2] = ["md", "markdown"];
const HTML: [&str; 2] = ["html", "htm"];
const TEXT: [&str; 16] = [
    "txt", "json", "jsonl", "yaml", "yml", "toml", "csv", "log", "diff", "patch", "sh", "py", "rs",
    "ts", "js", "css",
];
/// Images Markdown may reference; the media types `asset.read` can name.
const IMAGE: [&str; 8] = ["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg"];

/// What an entry is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Folder,
    Markdown,
    Html,
    Text,
    Image,
}

/// The kind of the file called `name`, by extension, ignoring case. `None` is not listed.
#[must_use]
pub fn classify(name: &str) -> Option<Kind> {
    let (stem, extension) = name.rsplit_once('.')?;
    if stem.is_empty() {
        // A dotfile such as `.json` has no extension.
        return None;
    }
    let extension = extension.to_ascii_lowercase();
    let is = |list: &[&str]| list.contains(&extension.as_str());
    if is(&MARKDOWN) {
        Some(Kind::Markdown)
    } else if is(&HTML) {
        Some(Kind::Html)
    } else if is(&TEXT) {
        Some(Kind::Text)
    } else if is(&IMAGE) {
        Some(Kind::Image)
    } else {
        None
    }
}

/// One row of the flat pre-order listing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TreeEntry {
    /// 0 for the root's children.
    pub depth: u32,
    pub name: String,
    pub kind: Kind,
}

/// What the index knows about one listed file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileMeta {
    pub kind: Kind,
    pub size: u64,
    /// Milliseconds since the Unix epoch.
    pub mtime: i64,
}

/// A note about the listing, shown in the tree header.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Diagnostic {
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// One complete walk of the mapped folder.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Listing {
    /// Folders and files in pre-order, folders first, each level in natural order.
    pub entries: Vec<TreeEntry>,
    /// Every listed file, by its `/`-separated path relative to the root.
    pub files: BTreeMap<String, FileMeta>,
    /// Whether the walk stopped at the entry limit.
    pub truncated: bool,
    pub diagnostics: Vec<Diagnostic>,
    /// The ignore files ([`IGNORE_FILES`]) the walk read, by `/`-separated path relative to the root. The
    /// watcher uses them to drop events for ignored paths.
    pub ignore_files: Vec<String>,
}

impl Listing {
    /// Whether `other` pages the same: the same entries, truncation and diagnostics. Sizes and
    /// modified times may differ.
    #[must_use]
    pub fn same_shape(&self, other: &Self) -> bool {
        self.entries == other.entries
            && self.truncated == other.truncated
            && self.diagnostics == other.diagnostics
    }
}

/// The most paths one `changed` event names (`changedPaths.maxItems`).
pub const MAX_CHANGED_PATHS: usize = 256;

/// The listed files that differ between two listings of one root.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Changes {
    /// Files added, removed, or with another kind, size or modified time, in path order.
    pub paths: Vec<String>,
    /// Whether more than `limit` files changed, so `paths` names only the first `limit`.
    pub truncated: bool,
}

/// The files that `next` adds, removes or changes against `previous`, at most `limit` of them.
///
/// Pure. A renamed file is the old path and the new one; a moved folder is every file in it,
/// before and after.
#[must_use]
pub fn changes(previous: &Listing, next: &Listing, limit: usize) -> Changes {
    let mut paths = Vec::new();
    let mut truncated = false;
    let mut before = previous.files.iter().peekable();
    let mut after = next.files.iter().peekable();
    loop {
        let changed = match (before.peek(), after.peek()) {
            (None, None) => break,
            (Some((path, _)), None) => {
                let path = (*path).clone();
                before.next();
                Some(path)
            }
            (None, Some((path, _))) => {
                let path = (*path).clone();
                after.next();
                Some(path)
            }
            (Some((left, left_meta)), Some((right, right_meta))) => match left.cmp(right) {
                Ordering::Less => {
                    let path = (*left).clone();
                    before.next();
                    Some(path)
                }
                Ordering::Greater => {
                    let path = (*right).clone();
                    after.next();
                    Some(path)
                }
                Ordering::Equal => {
                    let path = (left_meta != right_meta).then(|| (*left).clone());
                    before.next();
                    after.next();
                    path
                }
            },
        };
        if let Some(path) = changed {
            if paths.len() == limit {
                truncated = true;
                break;
            }
            paths.push(path);
        }
    }
    Changes { paths, truncated }
}

/// A file's modified time in milliseconds since the Unix epoch, or 0 when unknown.
#[must_use]
pub fn mtime_millis(metadata: &std::fs::Metadata) -> i64 {
    metadata
        .modified()
        .ok()
        .map_or(0, |modified| match modified.duration_since(UNIX_EPOCH) {
            Ok(after) => i64::try_from(after.as_millis()).unwrap_or(i64::MAX),
            Err(before) => i64::try_from(before.duration().as_millis()).map_or(i64::MIN, |ms| -ms),
        })
}

#[derive(Default)]
struct Folder {
    folders: BTreeMap<String, Folder>,
    files: Vec<(String, Kind)>,
}

impl Folder {
    /// How many folders inserting a file under `ancestors` would create.
    fn missing(&self, ancestors: &[&str]) -> usize {
        let mut at = self;
        for (index, name) in ancestors.iter().enumerate() {
            match at.folders.get(*name) {
                Some(next) => at = next,
                None => return ancestors.len() - index,
            }
        }
        0
    }

    fn insert(&mut self, ancestors: &[&str], name: &str, kind: Kind) {
        let mut at = self;
        for folder in ancestors {
            at = at.folders.entry((*folder).to_owned()).or_default();
        }
        at.files.push((name.to_owned(), kind));
    }

    fn flatten(self, depth: u32, out: &mut Vec<TreeEntry>) {
        let mut folders: Vec<_> = self.folders.into_iter().collect();
        folders.sort_by(|left, right| natural_compare(&left.0, &right.0));
        let mut files = self.files;
        files.sort_by(|left, right| natural_compare(&left.0, &right.0));
        for (name, folder) in folders {
            out.push(TreeEntry {
                depth,
                name,
                kind: Kind::Folder,
            });
            folder.flatten(depth + 1, out);
        }
        out.extend(
            files
                .into_iter()
                .map(|(name, kind)| TreeEntry { depth, name, kind }),
        );
    }
}

fn cancelled() -> BackendError {
    BackendError::new("cancelled", true, json!({}))
}

/// Walks the canonical folder `root` and lists at most `limit` entries. Blocking; it returns
/// `cancelled` soon after `cancel` fires.
///
/// # Errors
///
/// Returns `cancelled` when `cancel` fires during the walk.
pub fn scan(
    root: &Path,
    limit: usize,
    cancel: &CancellationToken,
) -> Result<Listing, BackendError> {
    let mut builder = WalkBuilder::new(root);
    builder
        .hidden(false)
        .follow_links(false)
        .parents(false)
        .require_git(false)
        .git_global(false)
        .filter_entry(|entry| {
            !(entry.depth() > 0
                && entry.file_type().is_some_and(|kind| kind.is_dir())
                && entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| VCS_FOLDERS.contains(&name)))
        });

    let mut tree = Folder::default();
    let mut files = BTreeMap::new();
    let mut count = 0;
    let mut skipped = 0_usize;
    let mut truncated = false;
    let mut ignore_files = Vec::new();
    for result in builder.build() {
        if cancel.is_cancelled() {
            return Err(cancelled());
        }
        let Ok(entry) = result else {
            skipped += 1;
            continue;
        };
        // The walk can use a rule file that excludes its own name (for
        // example `*`). Discover configuration in visited directories only;
        // never add it to the reader tree, or follow a rule-file symlink.
        if entry.file_type().is_some_and(|kind| kind.is_dir()) {
            for name in IGNORE_FILES {
                let path = entry.path().join(name);
                match path.symlink_metadata() {
                    Ok(meta) if meta.is_file() => {
                        if let Some(relative) =
                            path.strip_prefix(root).ok().and_then(paths::display)
                        {
                            ignore_files.push(relative);
                        } else {
                            skipped += 1;
                        }
                    }
                    Ok(_) => (),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                    Err(_) => skipped += 1,
                }
            }
            continue;
        }
        // Folders are listed through the files inside them; symlinks and special files never.
        if !entry.file_type().is_some_and(|kind| kind.is_file()) {
            continue;
        }
        let Some(relative) = entry
            .path()
            .strip_prefix(root)
            .ok()
            .and_then(paths::display)
        else {
            skipped += 1;
            continue;
        };
        let Some((ancestors, name)) = split(&relative) else {
            continue;
        };
        let Some(kind) = classify(name) else {
            continue;
        };
        let Ok(metadata) = entry.metadata() else {
            skipped += 1;
            continue;
        };
        let added = 1 + tree.missing(&ancestors);
        if count + added > limit {
            truncated = true;
            break;
        }
        count += added;
        tree.insert(&ancestors, name, kind);
        files.insert(
            relative.clone(),
            FileMeta {
                kind,
                size: metadata.len(),
                mtime: mtime_millis(&metadata),
            },
        );
    }

    let mut diagnostics = Vec::new();
    if truncated {
        diagnostics.push(Diagnostic {
            code: ENTRY_LIMIT.to_owned(),
            message: Some(format!("Only the first {limit} entries are listed.")),
        });
    }
    if skipped > 0 {
        diagnostics.push(Diagnostic {
            code: SKIPPED_ENTRIES.to_owned(),
            message: Some(format!(
                "{skipped} entries were skipped: they could not be read, or their names are not UTF-8."
            )),
        });
    }
    ignore_files.sort();
    let mut entries = Vec::with_capacity(count);
    tree.flatten(0, &mut entries);
    Ok(Listing {
        entries,
        files,
        truncated,
        diagnostics,
        ignore_files,
    })
}

fn split(relative: &str) -> Option<(Vec<&str>, &str)> {
    let mut parts: Vec<&str> = relative.split('/').collect();
    let name = parts.pop()?;
    if name.is_empty() {
        return None;
    }
    Some((parts, name))
}

/// Natural, case-insensitive order: `a2` before `a10`.
///
/// From mdhere@790e6b0:src-tauri/src/library/scanner.rs, with a final byte-order tie-break so
/// names that differ only in case keep one order.
#[must_use]
pub fn natural_compare(left: &str, right: &str) -> Ordering {
    let left_lower = left.to_lowercase();
    let right_lower = right.to_lowercase();
    let left_bytes = left_lower.as_bytes();
    let right_bytes = right_lower.as_bytes();
    let mut left_index = 0;
    let mut right_index = 0;

    while left_index < left_bytes.len() && right_index < right_bytes.len() {
        if left_bytes[left_index].is_ascii_digit() && right_bytes[right_index].is_ascii_digit() {
            let left_end = digit_end(left_bytes, left_index);
            let right_end = digit_end(right_bytes, right_index);
            let left_number = left_lower[left_index..left_end].trim_start_matches('0');
            let right_number = right_lower[right_index..right_end].trim_start_matches('0');
            let order = left_number
                .len()
                .cmp(&right_number.len())
                .then_with(|| left_number.cmp(right_number));
            if order != Ordering::Equal {
                return order;
            }
            left_index = left_end;
            right_index = right_end;
        } else {
            let order = left_bytes[left_index].cmp(&right_bytes[right_index]);
            if order != Ordering::Equal {
                return order;
            }
            left_index += 1;
            right_index += 1;
        }
    }
    left_bytes
        .len()
        .cmp(&right_bytes.len())
        .then_with(|| left_lower.cmp(&right_lower))
        .then_with(|| left.cmp(right))
}

fn digit_end(bytes: &[u8], mut index: usize) -> usize {
    while index < bytes.len() && bytes[index].is_ascii_digit() {
        index += 1;
    }
    index
}

/// The index of the current root: its latest listing and the revision that names it.
///
/// The revision names what `tree.snapshot` pages: it increases when a new listing's entries,
/// truncation or diagnostics differ from the last one's, and when the root changes, so a cursor
/// issued for one listing never pages another. A listing whose files only changed size or
/// modified time replaces the last one under the same revision; `changed` still names those files,
/// so an open document is read again without the tree being listed again.
#[derive(Debug, Default)]
pub struct Catalog {
    revision: u64,
    current: Option<Arc<Listing>>,
    /// Bumped whenever the root changes, so a walk of an older root is not committed.
    generation: u64,
}

impl Catalog {
    /// The current listing and its revision, if one has been built for this root.
    #[must_use]
    pub fn current(&self) -> Option<(u64, Arc<Listing>)> {
        self.current
            .as_ref()
            .map(|listing| (self.revision, listing.clone()))
    }

    /// The root generation a walk starts from; pass it back to [`Catalog::commit`].
    #[must_use]
    pub const fn generation(&self) -> u64 {
        self.generation
    }

    /// Records a finished walk of the root generation `generation`, and returns the current
    /// listing and revision. A walk of an older root is not recorded.
    pub fn commit(&mut self, generation: u64, listing: Listing) -> Option<(u64, Arc<Listing>)> {
        if generation != self.generation {
            return None;
        }
        match self.current.as_deref() {
            Some(current) if *current == listing => {}
            Some(current) if current.same_shape(&listing) => {
                self.current = Some(Arc::new(listing));
            }
            _ => {
                self.revision += 1;
                self.current = Some(Arc::new(listing));
            }
        }
        self.current()
    }

    /// Forgets the listing because the root changed or was cleared.
    pub fn reset(&mut self) {
        self.generation += 1;
        if self.current.take().is_some() {
            self.revision += 1;
        }
    }
}

/// One `tree.snapshot` response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SnapshotPage {
    pub revision: u64,
    pub entries: Vec<TreeEntry>,
    pub next_cursor: Option<String>,
    pub truncated: bool,
    pub diagnostics: Vec<Diagnostic>,
}

fn revision_changed(revision: u64) -> BackendError {
    BackendError::new(REVISION_CHANGED, true, json!({ "revision": revision }))
}

fn parse_cursor(cursor: &str) -> Option<(u64, usize)> {
    let (revision, offset) = cursor.strip_prefix('r')?.split_once(".o")?;
    let canonical = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    if !canonical(revision) || !canonical(offset) {
        return None;
    }
    Some((revision.parse().ok()?, offset.parse().ok()?))
}

/// The page of `listing` (at `revision`) that `cursor` names, or the first page without one.
///
/// Pure. A page holds at least one entry and stops before its entries' encoded JSON passes
/// `budget` bytes or [`MAX_PAGE_ENTRIES`] entries.
///
/// # Errors
///
/// Returns `revision_changed` (retryable) when `requested` or the cursor's revision is not
/// `revision`, and `invalid_cursor` for a cursor this function did not issue.
pub fn snapshot_page(
    listing: &Listing,
    revision: u64,
    requested: Option<u64>,
    cursor: Option<&str>,
    budget: usize,
) -> Result<SnapshotPage, BackendError> {
    let start = match cursor {
        None => 0,
        Some(cursor) => {
            let (issued, offset) = parse_cursor(cursor)
                .ok_or_else(|| BackendError::new(INVALID_CURSOR, false, json!({})))?;
            if issued != revision {
                return Err(revision_changed(revision));
            }
            if offset == 0 || offset >= listing.entries.len() {
                return Err(BackendError::new(INVALID_CURSOR, false, json!({})));
            }
            offset
        }
    };
    if requested.is_some_and(|requested| requested != revision) {
        return Err(revision_changed(revision));
    }

    let mut end = start;
    let mut used = 2; // `[` and `]`
    while end < listing.entries.len() && end - start < MAX_PAGE_ENTRIES {
        let size =
            serde_json::to_vec(&listing.entries[end]).map_or(usize::MAX, |bytes| bytes.len());
        let separator = usize::from(end > start);
        if end > start && used + separator + size > budget {
            break;
        }
        used += separator + size;
        end += 1;
    }
    Ok(SnapshotPage {
        revision,
        entries: listing.entries[start..end].to_vec(),
        next_cursor: (end < listing.entries.len()).then(|| format!("r{revision}.o{end}")),
        truncated: listing.truncated,
        diagnostics: listing
            .diagnostics
            .iter()
            .take(MAX_DIAGNOSTICS)
            .cloned()
            .collect(),
    })
}
