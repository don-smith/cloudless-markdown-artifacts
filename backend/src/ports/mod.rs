//! The Markdown Artifacts Port Contract 1.0 (`ports.json`): read-only agent access to the mapped
//! folder.
//!
//! An agent reads the guide, checks whether a folder is mapped, lists it, and reads its documents
//! and images, a page at a time. Mapping or forgetting the folder, stories and remembered UI state
//! stay UI requests only, so an agent can never choose which folder on disk is readable.
//!
//! Every read goes through the same mapped folder, path checks and index as the UI's reads, in the
//! same Package Instance and Package Data Directory. Who may read follows the Host-authored
//! [`PortActor`], as in Skill Sets:
//!
//! - a Person must be this Installation's Person; another is refused with
//!   [`ACTOR_UNAUTHORIZED`]. That Person sees what the reader shows, the folder path included;
//! - an Agent is Host-derived, and the Host routes it here only when its Person switched these
//!   Ports on. It reads what that Person's reader shows, but never the folder's full path.
//!
//! Unlike the UI, `document.read` and `asset.read` read only files the index lists with a kind
//! they serve, so an ignored or unlisted file, such as `.env`, cannot be read through a Port.

#[cfg(test)]
mod tests;

use std::path::Path;

use base64::Engine as _;
use cloudless_package_sdk::ports::PortActor;
use cloudless_package_sdk::{BackendError, Context, Empty, Router};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::index::{self, Kind, Listing};
use crate::{Mapping, State, paths, read};

/// This Package's contract identity, which equals the Package identity.
pub const CONTRACT: &str = "team.cloudless.markdown-artifacts";

pub const GUIDE: &str = "runtime.guide";
pub const ROOT_GET: &str = "root.get";
pub const TREE_LIST: &str = "tree.list";
pub const DOCUMENT_READ: &str = "document.read";
pub const ASSET_READ: &str = "asset.read";

/// A Person of another Installation. Not retryable.
pub const ACTOR_UNAUTHORIZED: &str = "markdown-artifacts.actor_unauthorized";

/// The most entries one `tree.list` page holds (`entries.maxItems`).
pub const TREE_PAGE: usize = 1000;
/// The most bytes the encoded entries of one `tree.list` page take.
pub const TREE_PAGE_BYTES: usize = 96 * 1024;
/// The most bytes one `document.read` page holds, raw and once JSON-escaped (`text.maxLength`).
pub const PAGE_BYTES: usize = 96 * 1024;
/// The most image bytes one `asset.read` page holds: a multiple of 3, so its base64 has no
/// padding and the pages' base64 also joins, and 96 KiB once encoded (`base64.maxLength`).
pub const ASSET_PAGE_BYTES: usize = 72 * 1024;

fn refuse(code: &str) -> BackendError {
    BackendError::new(code, false, json!({}))
}

/// Who is asking.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Viewer {
    Person,
    Agent,
}

/// A Person must be this Installation's; an Agent is Host-derived and accepted as given.
fn viewer(context: &Context<State>, actor: &PortActor) -> Result<Viewer, BackendError> {
    match actor {
        PortActor::Person { identity }
            if *identity == context.initialization().installation().identity =>
        {
            Ok(Viewer::Person)
        }
        PortActor::Person { .. } => Err(refuse(ACTOR_UNAUTHORIZED)),
        PortActor::Agent { .. } => Ok(Viewer::Agent),
    }
}

// ---------------------------------------------------------------- the guide

#[derive(Debug, Serialize)]
struct GuideResponse {
    markdown: String,
}

/// The guide, with its numbers taken from the limits the Backend enforces.
#[must_use]
pub fn guide() -> String {
    include_str!("guide.md")
        .replace("{tree_page}", &TREE_PAGE.to_string())
        .replace("{max_entries}", &index::MAX_ENTRIES.to_string())
        .replace("{page_kib}", &(PAGE_BYTES / 1024).to_string())
        .replace(
            "{max_document_mib}",
            &(read::MAX_DOCUMENT_BYTES / (1024 * 1024)).to_string(),
        )
        .replace("{asset_page_kib}", &(ASSET_PAGE_BYTES / 1024).to_string())
        .replace("{max_image_bytes}", &read::MAX_IMAGE_BYTES.to_string())
}

// ---------------------------------------------------------------- root.get

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RootResponse {
    configured: bool,
    root_id: Option<String>,
    name: Option<String>,
    path: Option<String>,
}

/// The name the folder goes by: its last path segment, or the whole path for a root such as `/`.
fn folder_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or(path)
        .chars()
        .take(1024)
        .collect()
}

fn root_get(context: &Context<State>, viewer: Viewer) -> Result<RootResponse, BackendError> {
    Ok(match context.state().shared.mapping() {
        Mapping::Unset => RootResponse {
            configured: false,
            root_id: None,
            name: None,
            path: None,
        },
        Mapping::Set(record) => RootResponse {
            configured: true,
            name: Some(folder_name(&record.path)),
            path: (viewer == Viewer::Person).then_some(record.path),
            root_id: Some(record.root_id),
        },
        Mapping::Invalid(refusal) => return Err(refusal.error()),
    })
}

// ---------------------------------------------------------------- tree.list

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct TreeListRequest {
    revision: Option<u64>,
    offset: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TreeItem {
    pub path: String,
    pub kind: Kind,
    pub size: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreePage {
    pub revision: u64,
    pub entries: Vec<TreeItem>,
    pub offset: usize,
    pub next_offset: Option<usize>,
    pub truncated: bool,
    pub diagnostics: Vec<index::Diagnostic>,
}

/// The page of `listing` (at `revision`) that starts at entry `offset`, each entry with its path
/// relative to the root.
///
/// Pure. A page holds at least one entry when any remain, at most `max_entries`, and stops before
/// its entries' encoded JSON passes `budget` bytes.
///
/// # Errors
///
/// `revision_changed` (retryable) when `requested` is not `revision`, and `invalid_offset` for an
/// offset past the last entry.
pub fn tree_page(
    listing: &Listing,
    revision: u64,
    requested: Option<u64>,
    offset: usize,
    max_entries: usize,
    budget: usize,
) -> Result<TreePage, BackendError> {
    if requested.is_some_and(|requested| requested != revision) {
        return Err(BackendError::new(
            index::REVISION_CHANGED,
            true,
            json!({ "revision": revision }),
        ));
    }
    if offset > 0 && offset >= listing.entries.len() {
        return Err(refuse(read::INVALID_OFFSET));
    }
    // The entries are in pre-order, so each one's parent folders are the last ones seen at each
    // smaller depth.
    let mut folders: Vec<&str> = Vec::new();
    let mut entries = Vec::new();
    let mut used = 2; // `[` and `]`
    let mut end = offset;
    for (position, entry) in listing.entries.iter().enumerate() {
        let depth = entry.depth as usize;
        folders.truncate(depth);
        if position >= offset {
            if position - offset >= max_entries {
                break;
            }
            let mut path = folders.join("/");
            if !path.is_empty() {
                path.push('/');
            }
            path.push_str(&entry.name);
            let size = (entry.kind != Kind::Folder)
                .then(|| listing.files.get(&path).map(|meta| meta.size))
                .flatten();
            let item = TreeItem {
                path,
                kind: entry.kind,
                size,
            };
            let cost = serde_json::to_vec(&item).map_or(usize::MAX, |bytes| bytes.len())
                + usize::from(!entries.is_empty());
            if !entries.is_empty() && used + cost > budget {
                break;
            }
            used += cost;
            entries.push(item);
            end = position + 1;
        }
        if entry.kind == Kind::Folder {
            folders.push(&entry.name);
        }
    }
    Ok(TreePage {
        revision,
        entries,
        offset,
        next_offset: (end < listing.entries.len()).then_some(end),
        truncated: listing.truncated,
        diagnostics: listing
            .diagnostics
            .iter()
            .take(index::MAX_DIAGNOSTICS)
            .cloned()
            .collect(),
    })
}

// ---------------------------------------------------------------- document.read and asset.read

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadRequest {
    path: String,
    offset: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DocumentPage {
    path: String,
    kind: Kind,
    offset: u64,
    next_offset: Option<u64>,
    size: u64,
    mtime: i64,
    text: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AssetPage {
    path: String,
    media_type: &'static str,
    offset: u64,
    next_offset: Option<u64>,
    size: u64,
    base64: String,
}

/// Resolves `path` under the mapped folder as the UI's reads do, then requires the index to list
/// it with one of `kinds`. Anything else is `not_found`.
async fn listed(
    context: &Context<State>,
    path: &str,
    kinds: &[Kind],
) -> Result<(std::path::PathBuf, Kind), BackendError> {
    let file = crate::resolve(context, path.to_owned()).await?;
    let (_, listing) = crate::listing(context).await?;
    let kind = listing
        .files
        .get(path)
        .map(|meta| meta.kind)
        .filter(|kind| kinds.contains(kind))
        .ok_or_else(|| paths::ResolveError::NotFound.error())?;
    Ok((file, kind))
}

async fn document_read(
    context: &Context<State>,
    request: ReadRequest,
) -> Result<DocumentPage, BackendError> {
    let (file, kind) = listed(
        context,
        &request.path,
        &[Kind::Markdown, Kind::Html, Kind::Text],
    )
    .await?;
    let offset = request.offset.unwrap_or(0);
    let chunk = context
        .blocking(move |cancel| read::document_page(&file, offset, PAGE_BYTES, PAGE_BYTES, cancel))
        .await?;
    Ok(DocumentPage {
        path: request.path,
        kind,
        offset,
        next_offset: chunk.next_offset,
        size: chunk.size,
        mtime: chunk.mtime,
        text: chunk.text,
    })
}

async fn asset_read(
    context: &Context<State>,
    request: ReadRequest,
) -> Result<AssetPage, BackendError> {
    let (file, _) = listed(context, &request.path, &[Kind::Image]).await?;
    let (media_type, bytes) = context
        .blocking(move |cancel| read::image_bytes(&file, cancel))
        .await?;
    let offset = request.offset.unwrap_or(0);
    let start = usize::try_from(offset).unwrap_or(usize::MAX);
    if start > 0 && start >= bytes.len() {
        return Err(refuse(read::INVALID_OFFSET));
    }
    let end = bytes.len().min(start + ASSET_PAGE_BYTES);
    Ok(AssetPage {
        path: request.path,
        media_type,
        offset,
        next_offset: (end < bytes.len()).then_some(end as u64),
        size: bytes.len() as u64,
        base64: base64::engine::general_purpose::STANDARD.encode(&bytes[start..end]),
    })
}

// ---------------------------------------------------------------- registration

/// Registers every Port of the contract on `router`.
#[must_use]
pub fn register(router: Router<State>) -> Router<State> {
    router
        .port_request(
            CONTRACT,
            GUIDE,
            "query",
            |context: Context<State>, actor: PortActor, _: Empty| async move {
                viewer(&context, &actor)?;
                Ok(GuideResponse { markdown: guide() })
            },
        )
        .port_request(
            CONTRACT,
            ROOT_GET,
            "query",
            |context: Context<State>, actor: PortActor, _: Empty| async move {
                let viewer = viewer(&context, &actor)?;
                root_get(&context, viewer)
            },
        )
        .port_request(
            CONTRACT,
            TREE_LIST,
            "query",
            |context: Context<State>, actor: PortActor, request: TreeListRequest| async move {
                viewer(&context, &actor)?;
                let (revision, listing) = crate::listing(&context).await?;
                tree_page(
                    &listing,
                    revision,
                    request.revision,
                    request.offset.unwrap_or(0),
                    TREE_PAGE,
                    TREE_PAGE_BYTES,
                )
            },
        )
        .port_request(
            CONTRACT,
            DOCUMENT_READ,
            "query",
            |context: Context<State>, actor: PortActor, request: ReadRequest| async move {
                viewer(&context, &actor)?;
                document_read(&context, request).await
            },
        )
        .port_request(
            CONTRACT,
            ASSET_READ,
            "query",
            |context: Context<State>, actor: PortActor, request: ReadRequest| async move {
                viewer(&context, &actor)?;
                asset_read(&context, request).await
            },
        )
}
