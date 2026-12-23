//! HTML story pages, served through `cloudless.content-views` 1.0.
//!
//! A story is an `.html` file in the mapped folder. To show one, the Backend stages a copy into
//! `stories/<name>/` in the Package Data Directory, where `<name>` is the SHA-256 of the story's
//! relative path and modified time, and the Host serves that copy in a sandboxed
//! `cloudless-content:` frame. The mapped folder is only read.
//!
//! The copy holds:
//!
//! - the story, with one `<script src="__ma-bridge.js">` added first in its `<head>`;
//! - the bridge itself (`story-bridge.js`, adapted from MD Here's `frame-init.js`), which takes
//!   the reader's palette, scrolls to fragments and turns relative link clicks into messages;
//! - each CSS, JavaScript or image file the story names in a relative `src` or `href` that stays
//!   in the story's folder or below it. A reference that goes up (`..`), is absolute, has a
//!   scheme or a query, or resolves outside the mapped folder is ignored, and so is a missing
//!   file. The page still opens without it.
//!
//! Everything stays within the view limits (1,000 files, 64 MiB in all, 16 MiB a file, content
//! paths of at most 128 bytes, lowercase extensions): a reference that would break one is left
//! out, and a story that is itself too large does not open.
//!
//! Staged copies that no open view uses are pruned, keeping the [`KEEP_STAGED`] most recent.

use std::collections::BTreeSet;
use std::fs;
use std::io::{Read, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use cloudless_package_contract::media_types;
use cloudless_package_sdk::{BackendError, CancellationToken};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::index::{Kind, classify};
use crate::paths;

/// A story cannot be shown. Not retryable unless the Host said otherwise. `details.reason`
/// says why: `not_html`, `too_large`, `content_views_unavailable`, or the Host's refusal code.
pub const STORY_UNAVAILABLE: &str = "markdown-artifacts.story_unavailable";

/// The folder in the Package Data Directory that holds staged stories.
pub const STORIES_DIRECTORY: &str = "stories";
/// The bridge's content path, beside the story.
pub const BRIDGE_PATH: &str = "__ma-bridge.js";
/// The bridge script.
pub const BRIDGE: &[u8] = include_bytes!("story-bridge.js");
/// The tag that loads the bridge, added to the staged story once.
pub const BRIDGE_TAG: &str = r#"<script src="__ma-bridge.js"></script>"#;
/// The entry name for a story whose own file name is not a valid content path.
pub const FALLBACK_ENTRY: &str = "story.html";
/// How many staged copies no open view uses are kept.
pub const KEEP_STAGED: usize = 8;

/// The extensions a story's assets may have: MD Here's story allowlist (`html js css png jpg
/// jpeg gif webp bmp`) less what the Host does not serve (`jpeg`, `bmp`), less `html`, which is
/// a story of its own. Lowercase only, as the Host matches them.
const ASSET_EXTENSIONS: &[&str] = &["css", "js", "png", "jpg", "gif", "webp"];

/// The bounds one view must keep within.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// The most files, the story and the bridge included.
    pub files: usize,
    /// The most bytes in all.
    pub total_bytes: u64,
    /// The most bytes in one file.
    pub file_bytes: u64,
}

impl Limits {
    /// The Host's bounds for a content view.
    pub const HOST: Self = Self {
        files: media_types::MAX_CONTENT_FILES,
        total_bytes: media_types::MAX_CONTENT_TOTAL_BYTES,
        file_bytes: media_types::MAX_CONTENT_FILE_BYTES,
    };
}

/// One staged file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StagedFile {
    /// The path inside the view.
    pub path: String,
    /// The path inside the Package Data Directory.
    pub source: String,
    /// The lowercase hexadecimal SHA-256 of the staged bytes.
    pub sha256: String,
    pub size: u64,
}

/// A staged story, ready to open as a view.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Staged {
    /// The staged folder's name under [`STORIES_DIRECTORY`].
    pub name: String,
    /// The story's content path.
    pub entry: String,
    /// The story first, then the bridge, then the assets in the order the story names them.
    pub files: Vec<StagedFile>,
}

fn cancelled() -> BackendError {
    BackendError::new("cancelled", true, json!({}))
}

fn unavailable(reason: &str) -> BackendError {
    BackendError::new(STORY_UNAVAILABLE, false, json!({ "reason": reason }))
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    bytes.iter().fold(String::new(), |mut out, byte| {
        let _ = write!(out, "{byte:02x}");
        out
    })
}

/// The staged folder's name for the story at `path`, modified at `modified`: the SHA-256 of the
/// path, a NUL, and the modified time in nanoseconds since the Unix epoch.
#[must_use]
pub fn staging_name(path: &str, modified: SystemTime) -> String {
    let nanos = modified
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_nanos());
    let mut hasher = Sha256::new();
    hasher.update(path.as_bytes());
    hasher.update([0]);
    hasher.update(nanos.to_string().as_bytes());
    hex(&hasher.finalize())
}

/// One start tag: its lowercase name, where it ends, and its `src` and `href` values.
struct Tag {
    name: String,
    end: usize,
    references: Vec<String>,
}

/// The start tags of `html` in order, outside comments and outside the text of `script`,
/// `style`, `textarea` and `title` elements. A small tokenizer, enough to find references and
/// the `<head>`; not a full HTML parser.
fn tags(html: &[u8]) -> Vec<Tag> {
    let mut out = Vec::new();
    let mut at = 0;
    while let Some(offset) = html[at..].iter().position(|&byte| byte == b'<') {
        let start = at + offset;
        let rest = &html[start..];
        if rest.starts_with(b"<!--") {
            at = find(html, start + 4, b"-->").map_or(html.len(), |end| end + 3);
            continue;
        }
        let name_end = rest[1..]
            .iter()
            .position(|byte| !(byte.is_ascii_alphanumeric() || *byte == b'-'))
            .map_or(rest.len(), |position| position + 1);
        if name_end == 1 || !rest[1].is_ascii_alphabetic() {
            // `<!doctype>`, `</end>`, `<?…>` or text: skip to its end.
            at = if matches!(rest.get(1), Some(b'!' | b'/' | b'?')) {
                find(html, start, b">").map_or(html.len(), |end| end + 1)
            } else {
                start + 1
            };
            continue;
        }
        let name = String::from_utf8_lossy(&rest[1..name_end]).to_ascii_lowercase();
        let (end, references) = attributes(html, start + name_end);
        out.push(Tag {
            name: name.clone(),
            end,
            references,
        });
        at = end;
        if matches!(name.as_str(), "script" | "style" | "textarea" | "title") {
            let close = format!("</{name}");
            at = find_ignore_case(html, at, close.as_bytes()).unwrap_or(html.len());
        }
    }
    out
}

/// Reads attributes from `at` to the tag's `>`. Returns the offset after the `>` and the `src`
/// and `href` values.
fn attributes(html: &[u8], mut at: usize) -> (usize, Vec<String>) {
    let mut references = Vec::new();
    loop {
        while at < html.len() && (html[at].is_ascii_whitespace() || html[at] == b'/') {
            at += 1;
        }
        if at >= html.len() {
            return (html.len(), references);
        }
        if html[at] == b'>' {
            return (at + 1, references);
        }
        let name_start = at;
        while at < html.len()
            && !html[at].is_ascii_whitespace()
            && !matches!(html[at], b'=' | b'>' | b'/')
        {
            at += 1;
        }
        let name = html[name_start..at].to_ascii_lowercase();
        while at < html.len() && html[at].is_ascii_whitespace() {
            at += 1;
        }
        if html.get(at) != Some(&b'=') {
            continue;
        }
        at += 1;
        while at < html.len() && html[at].is_ascii_whitespace() {
            at += 1;
        }
        let value = match html.get(at) {
            Some(&quote @ (b'"' | b'\'')) => {
                let end = html[at + 1..]
                    .iter()
                    .position(|&byte| byte == quote)
                    .map_or(html.len(), |position| at + 1 + position);
                let value = &html[(at + 1).min(html.len())..end];
                at = (end + 1).min(html.len());
                value
            }
            _ => {
                let start = at;
                while at < html.len() && !html[at].is_ascii_whitespace() && html[at] != b'>' {
                    at += 1;
                }
                &html[start..at]
            }
        };
        if name == b"src" || name == b"href" {
            references.push(String::from_utf8_lossy(value).into_owned());
        }
    }
}

fn find(haystack: &[u8], from: usize, needle: &[u8]) -> Option<usize> {
    haystack
        .get(from..)?
        .windows(needle.len())
        .position(|window| window == needle)
        .map(|position| from + position)
}

fn find_ignore_case(haystack: &[u8], from: usize, needle: &[u8]) -> Option<usize> {
    haystack
        .get(from..)?
        .windows(needle.len())
        .position(|window| window.eq_ignore_ascii_case(needle))
        .map(|position| from + position)
}

/// Every `src` and `href` value in `html`'s start tags, in order.
#[must_use]
pub fn references(html: &[u8]) -> Vec<String> {
    tags(html)
        .into_iter()
        .flat_map(|tag| tag.references)
        .collect()
}

/// `html` with [`BRIDGE_TAG`] added once: just inside `<head>`, or else just inside `<html>`,
/// or else after a leading `<!doctype>`, or else first. HTML that already holds the tag is
/// returned unchanged.
#[must_use]
pub fn inject_bridge(html: &[u8]) -> Vec<u8> {
    if find(html, 0, BRIDGE_TAG.as_bytes()).is_some() {
        return html.to_vec();
    }
    let tags = tags(html);
    let first = |name: &str| tags.iter().find(|tag| tag.name == name).map(|tag| tag.end);
    let at = first("head")
        .or_else(|| first("html"))
        .or_else(|| {
            let lead = html
                .iter()
                .position(|byte| !byte.is_ascii_whitespace())
                .unwrap_or(0);
            html[lead..]
                .get(..9)
                .filter(|start| start.eq_ignore_ascii_case(b"<!doctype"))
                .and_then(|_| find(html, lead, b">"))
                .map(|end| end + 1)
        })
        .unwrap_or(0);
    let mut out = Vec::with_capacity(html.len() + BRIDGE_TAG.len());
    out.extend_from_slice(&html[..at]);
    out.extend_from_slice(BRIDGE_TAG.as_bytes());
    out.extend_from_slice(&html[at..]);
    out
}

fn has_control(value: &str) -> bool {
    value.chars().any(char::is_control)
}

/// Decodes `%XX` escapes. `None` for a malformed escape or bytes that are not UTF-8.
fn percent_decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let digits = std::str::from_utf8(bytes.get(at + 1..at + 3)?).ok()?;
            out.push(u8::from_str_radix(digits, 16).ok()?);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The content path a reference names, relative to the story's folder, when it is a CSS,
/// JavaScript or image file in that folder or below it. `None` for anything else: a `..`
/// segment, an absolute path, a scheme, a query, an encoded `/`, `\` or NUL, a malformed escape,
/// an extension that is not lowercase or not on the list, or a path the Host would refuse.
#[must_use]
pub fn asset_path(reference: &str) -> Option<String> {
    let reference = reference.trim_matches(|c: char| c.is_ascii_whitespace());
    if reference.is_empty()
        || reference.starts_with('/')
        || reference.contains(['\\', '?'])
        || has_scheme(reference)
    {
        return None;
    }
    let raw = reference.split('#').next()?;
    let mut segments = Vec::new();
    for raw_segment in raw.split('/') {
        let lower = raw_segment.to_ascii_lowercase();
        if ["%2f", "%5c", "%00"]
            .iter()
            .any(|escape| lower.contains(escape))
        {
            return None;
        }
        let segment = percent_decode(raw_segment)?;
        match segment.as_str() {
            "." if raw_segment == "." => {}
            "" | "." | ".." => return None,
            _ if has_control(&segment) => return None,
            _ => segments.push(segment),
        }
    }
    let path = segments.join("/");
    let extension = path.rsplit_once('.').map(|(_, extension)| extension)?;
    (ASSET_EXTENSIONS.contains(&extension)
        && media_types::media_type_for_path(&path).is_some()
        && media_types::is_valid_content_path(&path))
    .then_some(path)
}

fn has_scheme(reference: &str) -> bool {
    let Some((scheme, _)) = reference.split_once(':') else {
        return false;
    };
    let mut characters = scheme.chars();
    characters.next().is_some_and(|c| c.is_ascii_alphabetic())
        && characters.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
}

/// The story's content path: its own file name when the Host accepts it as an `.html` path,
/// otherwise [`FALLBACK_ENTRY`].
fn entry_name(story: &str) -> String {
    let name = story.rsplit('/').next().unwrap_or(story);
    if name.ends_with(".html") && name != BRIDGE_PATH && media_types::is_valid_content_path(name) {
        name.to_owned()
    } else {
        FALLBACK_ENTRY.to_owned()
    }
}

/// Reads a regular file of at most `limit` bytes. `None` when it is not one.
fn read_bounded(path: &Path, limit: u64) -> Option<Vec<u8>> {
    let file = fs::File::open(path).ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || metadata.len() > limit {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 == metadata.len()).then_some(bytes)
}

/// Writes `bytes` to `path` through a temporary file and a rename, so an open view never reads
/// a half-written file.
fn write_atomically(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let temporary = path.with_file_name(format!(
        ".{}.staging",
        path.file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default()
    ));
    let mut file = fs::File::create(&temporary)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    fs::rename(&temporary, path)
}

/// Stages the story at `story`, relative to the canonical `root`, into `data_directory`. Blocking:
/// it reads the mapped folder and writes the Package Data Directory. It never writes to `root`.
///
/// # Errors
///
/// `outside_root` or `not_found` for a path that does not name a file in the folder,
/// [`STORY_UNAVAILABLE`] for a file that is not HTML or is too large, `cancelled`, and
/// `storage_failed` when the copy cannot be written.
pub fn stage(
    root: &Path,
    story: &str,
    data_directory: &Path,
    limits: &Limits,
    cancel: &CancellationToken,
) -> Result<Staged, BackendError> {
    let file = paths::resolve(root, story).map_err(paths::ResolveError::error)?;
    let name = story.rsplit('/').next().unwrap_or(story);
    if classify(name) != Some(Kind::Html) {
        return Err(unavailable("not_html"));
    }
    let metadata = fs::metadata(&file).map_err(|_| paths::ResolveError::NotFound.error())?;
    if !metadata.is_file() {
        return Err(paths::ResolveError::NotFound.error());
    }
    let html_limit = limits.file_bytes.saturating_sub(BRIDGE_TAG.len() as u64);
    if metadata.len() > html_limit {
        return Err(unavailable("too_large"));
    }
    let html = read_bounded(&file, html_limit).ok_or_else(|| unavailable("too_large"))?;
    let modified = metadata.modified().unwrap_or(UNIX_EPOCH);
    let staged_html = inject_bridge(&html);
    let entry = entry_name(story);

    let mut contents: Vec<(String, Vec<u8>)> = vec![
        (entry.clone(), staged_html),
        (BRIDGE_PATH.to_owned(), BRIDGE.to_vec()),
    ];
    let mut total: u64 = contents.iter().map(|(_, bytes)| bytes.len() as u64).sum();
    if total > limits.total_bytes || contents.len() > limits.files {
        return Err(unavailable("too_large"));
    }
    let folder = story.rsplit_once('/').map_or("", |(folder, _)| folder);
    let mut seen: BTreeSet<String> = contents.iter().map(|(path, _)| path.clone()).collect();
    for reference in references(&html) {
        if cancel.is_cancelled() {
            return Err(cancelled());
        }
        if contents.len() >= limits.files {
            break;
        }
        let Some(path) = asset_path(&reference) else {
            continue;
        };
        if !seen.insert(path.clone()) {
            continue;
        }
        let relative = if folder.is_empty() {
            path.clone()
        } else {
            format!("{folder}/{path}")
        };
        // Outside the mapped folder, through a symlink for example, or missing: left out.
        let Ok(source) = paths::resolve(root, &relative) else {
            continue;
        };
        let budget = limits.file_bytes.min(limits.total_bytes - total);
        let Some(bytes) = read_bounded(&source, budget) else {
            continue;
        };
        total += bytes.len() as u64;
        contents.push((path, bytes));
    }

    let name = staging_name(story, modified);
    let staged_folder = data_directory.join(STORIES_DIRECTORY).join(&name);
    let mut files = Vec::with_capacity(contents.len());
    for (path, bytes) in contents {
        if cancel.is_cancelled() {
            return Err(cancelled());
        }
        let target = path
            .split('/')
            .fold(staged_folder.clone(), |at, segment| at.join(segment));
        write_atomically(&target, &bytes).map_err(|_| crate::root::storage_failed())?;
        files.push(StagedFile {
            source: format!("{STORIES_DIRECTORY}/{name}/{path}"),
            sha256: hex(&Sha256::digest(&bytes)),
            size: bytes.len() as u64,
            path,
        });
    }
    Ok(Staged { name, entry, files })
}

fn is_staged_name(name: &str) -> bool {
    name.len() == 64
        && name
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Which staged folders to remove: every one not in `open`, past the `keep` most recently
/// modified.
#[must_use]
pub fn prune_plan(
    folders: &[(String, SystemTime)],
    open: &BTreeSet<String>,
    keep: usize,
) -> Vec<String> {
    let mut closed: Vec<&(String, SystemTime)> = folders
        .iter()
        .filter(|(name, _)| !open.contains(name))
        .collect();
    closed.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.0.cmp(&a.0)));
    closed
        .into_iter()
        .skip(keep)
        .map(|(name, _)| name.clone())
        .collect()
}

/// Removes the staged folders [`prune_plan`] names. Anything in [`STORIES_DIRECTORY`] that is
/// not a staged folder is left alone. Blocking.
///
/// # Errors
///
/// Returns the first error listing the folder. A folder that cannot be removed is skipped.
pub fn prune(data_directory: &Path, open: &BTreeSet<String>, keep: usize) -> std::io::Result<()> {
    let stories = data_directory.join(STORIES_DIRECTORY);
    let entries = match fs::read_dir(&stories) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    let mut folders = Vec::new();
    for entry in entries {
        let entry = entry?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if is_staged_name(&name) && metadata.is_dir() {
            folders.push((name, metadata.modified().unwrap_or(UNIX_EPOCH)));
        }
    }
    for name in prune_plan(&folders, open, keep) {
        let _ = fs::remove_dir_all(stories.join(name));
    }
    Ok(())
}
