#![forbid(unsafe_code)]

//! The Package Backend: the reader's declared operations, and the UI's remembered state held in
//! memory.
//!
//! The router owns the protocol. This file owns the product: what an operation means, what is
//! stored, and which error code an author-visible failure carries.
//!
//! One folder can be mapped ([`root`]), read-only. Its index ([`index`]) is built by the first
//! `tree.snapshot` after the folder is mapped and paged to the UI. Text files are read in chunks
//! and listed images whole ([`read`]). Change events arrive with the watcher: until then `changed`
//! stays open without events.

pub mod index;
pub mod paths;
pub mod picker;
pub mod picker_helper;
pub mod read;
pub mod root;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

use cloudless_package_sdk::{
    BackendError, Context, Empty, EventSubscription, Router, event_channel,
};
use serde::{Deserialize, Serialize};

pub use index::{INVALID_CURSOR, REVISION_CHANGED};
pub use paths::{NOT_FOUND, OUTSIDE_ROOT};
pub use picker::{PICKER_BUSY, PICKER_FAILED, PICKER_UNAVAILABLE};
pub use read::{INVALID_OFFSET, NOT_TEXT, TOO_LARGE};
pub use root::{ROOT_INVALID, ROOT_NOT_SET, ROOT_UNAVAILABLE, STORAGE_FAILED};

/// Reads the mapped folder, if any, and whether a native folder chooser is available.
pub const ROOT_GET: &str = "markdown-artifacts.root.get";
/// Validates and stores the mapped folder.
pub const ROOT_SET: &str = "markdown-artifacts.root.set";
/// Forgets the mapped folder. It never touches the folder itself.
pub const ROOT_CLEAR: &str = "markdown-artifacts.root.clear";
/// Lists the mapped folder, one page at a time.
pub const TREE_SNAPSHOT: &str = "markdown-artifacts.tree.snapshot";
/// Reads one chunk of a text file in the mapped folder.
pub const DOCUMENT_READ: &str = "markdown-artifacts.document.read";
/// Reads one image in the mapped folder as a `data:` URL.
pub const ASSET_READ: &str = "markdown-artifacts.asset.read";
/// Opens the native folder chooser; one event, the chosen path or a cancellation.
pub const PICKER_CHOOSE: &str = "markdown-artifacts.picker.choose";
/// Reports changes in the mapped folder.
pub const CHANGED: &str = "markdown-artifacts.changed";
/// Reads the UI's remembered state.
pub const UI_STATE_GET: &str = "markdown-artifacts.ui_state.get";
/// Replaces the UI's remembered state.
pub const UI_STATE_PUT: &str = "markdown-artifacts.ui_state.put";

/// This Package's own error code for remembered UI state beyond its bounds.
pub const UI_STATE_TOO_LARGE: &str = "markdown-artifacts.ui_state_too_large";
/// The most panels one remembered layout holds (`panelLayout.maxProperties`).
pub const MAX_LAYOUT_PANELS: usize = 16;
/// The most documents whose collapsed headings are remembered (`collapsedHeadings.maxProperties`).
pub const MAX_REMEMBERED_DOCUMENTS: usize = 50;

/// One panel's remembered width, in CSS pixels, and whether it is collapsed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PanelEntry {
    pub width: u32,
    pub collapsed: bool,
}

/// What the UI remembers across a Package switch: its panel layout, the collapsed headings of
/// recently read documents, and whether front matter is shown open.
///
/// It lives in this activation's memory only. It is never written to the Package Data Directory,
/// so a restart starts from the UI's defaults.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UiState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<BTreeMap<String, PanelEntry>>,
    /// Collapsed heading ids, by document path relative to the mapped folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collapsed_headings: Option<BTreeMap<String, Vec<String>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub front_matter_open: Option<bool>,
}

impl UiState {
    /// Whether this state is within the bounds the contract declares for it.
    fn within_bounds(&self) -> bool {
        self.layout
            .as_ref()
            .is_none_or(|layout| layout.len() <= MAX_LAYOUT_PANELS)
            && self
                .collapsed_headings
                .as_ref()
                .is_none_or(|documents| documents.len() <= MAX_REMEMBERED_DOCUMENTS)
    }
}

/// What the Package Data Directory says about the mapped folder.
#[derive(Debug, Clone)]
enum Mapping {
    /// No folder is mapped.
    Unset,
    /// A folder is mapped.
    Set(root::RootRecord),
    /// `root.json` exists but cannot be used. It is left as it is until the person maps a
    /// folder again or clears the mapping.
    Invalid(root::Refusal),
}

/// What one activation holds, shared by every handler.
pub struct State {
    data_directory: PathBuf,
    ui_state: Mutex<Option<UiState>>,
    mapping: Mutex<Mapping>,
    catalog: Mutex<index::Catalog>,
    /// Serializes writes to `root.json`, whose temporary file name is fixed.
    writes: tokio::sync::Mutex<()>,
    /// Serializes walks, so concurrent first snapshots walk the folder once.
    walks: tokio::sync::Mutex<()>,
    picker: picker::Picker,
}

impl State {
    fn mapping(&self) -> Mapping {
        self.mapping
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn set_mapping(&self, mapping: Mapping) {
        *self.mapping.lock().unwrap_or_else(PoisonError::into_inner) = mapping;
        self.catalog
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .reset();
    }

    /// The mapped folder's record, or the error a reader operation answers without one.
    fn record(&self) -> Result<root::RootRecord, BackendError> {
        match self.mapping() {
            Mapping::Set(record) => Ok(record),
            Mapping::Unset => Err(root::root_not_set()),
            Mapping::Invalid(refusal) => Err(refusal.error()),
        }
    }

    fn catalog(&self) -> std::sync::MutexGuard<'_, index::Catalog> {
        self.catalog.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct UiStatePutRequest {
    state: UiState,
}

#[derive(Debug, Serialize)]
struct UiStateResponse {
    state: Option<UiState>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RootView {
    root_id: String,
    path: String,
}

impl From<root::RootRecord> for RootView {
    fn from(record: root::RootRecord) -> Self {
        Self {
            root_id: record.root_id,
            path: record.path,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RootGetResponse {
    root: Option<RootView>,
    picker_available: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RootSetRequest {
    path: String,
}

#[derive(Debug, Serialize)]
struct RootSetResponse {
    root: RootView,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct TreeSnapshotRequest {
    revision: Option<u64>,
    cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct DocumentReadRequest {
    path: String,
    offset: u64,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct AssetReadRequest {
    path: String,
}

async fn root_get(context: Context<State>, _: Empty) -> Result<RootGetResponse, BackendError> {
    let root = match context.state().mapping() {
        Mapping::Unset => None,
        Mapping::Set(record) => Some(record.into()),
        Mapping::Invalid(refusal) => return Err(refusal.error()),
    };
    Ok(RootGetResponse {
        root,
        picker_available: picker::available(),
    })
}

async fn root_set(
    context: Context<State>,
    request: RootSetRequest,
) -> Result<RootSetResponse, BackendError> {
    let state = context.state().clone();
    let _write = state.writes.lock().await;
    let previous = match state.mapping() {
        Mapping::Set(record) => Some(record),
        _ => None,
    };
    let data_directory = state.data_directory.clone();
    let record = context
        .blocking(move |_| {
            let canonical =
                root::check_root(&request.path, &data_directory).map_err(root::Refusal::error)?;
            let path = canonical
                .to_str()
                .ok_or_else(|| root::Refusal::NotUtf8.error())?;
            // Mapping the same folder again keeps its id.
            let record = match previous {
                Some(previous) if previous.path == path => previous,
                _ => root::RootRecord::new(path.to_owned())?,
            };
            root::store(&data_directory, &record)?;
            Ok(record)
        })
        .await?;
    state.set_mapping(Mapping::Set(record.clone()));
    Ok(RootSetResponse {
        root: record.into(),
    })
}

async fn root_clear(context: Context<State>, _: Empty) -> Result<Empty, BackendError> {
    let state = context.state().clone();
    let _write = state.writes.lock().await;
    let data_directory = state.data_directory.clone();
    context
        .blocking(move |_| root::remove(&data_directory))
        .await?;
    state.set_mapping(Mapping::Unset);
    Ok(Empty {})
}

/// The current listing, walking the folder first when none has been built for this root.
async fn listing(context: &Context<State>) -> Result<(u64, Arc<index::Listing>), BackendError> {
    let state = context.state().clone();
    let record = state.record()?;
    if let Some(current) = state.catalog().current() {
        return Ok(current);
    }
    let _walk = state.walks.lock().await;
    if let Some(current) = state.catalog().current() {
        return Ok(current);
    }
    let generation = state.catalog().generation();
    let listing = context
        .blocking(move |cancel| {
            let root = root::open(&record)?;
            index::scan(&root, index::MAX_ENTRIES, cancel)
        })
        .await?;
    // The root changed during the walk: the caller starts again against the new one.
    let committed = state.catalog().commit(generation, listing);
    committed.ok_or_else(|| BackendError::new(REVISION_CHANGED, true, serde_json::json!({})))
}

async fn tree_snapshot(
    context: Context<State>,
    request: TreeSnapshotRequest,
) -> Result<index::SnapshotPage, BackendError> {
    let (revision, listing) = if request.cursor.is_some() {
        // A later page pages the listing the cursor was issued for, or none at all.
        context.state().record()?;
        context
            .state()
            .catalog()
            .current()
            .ok_or_else(|| BackendError::new(REVISION_CHANGED, true, serde_json::json!({})))?
    } else {
        listing(&context).await?
    };
    index::snapshot_page(
        &listing,
        revision,
        request.revision,
        request.cursor.as_deref(),
        index::PAGE_BUDGET_BYTES,
    )
}

/// Resolves `path` under the mapped folder. Blocking work runs off the runtime.
async fn resolve(context: &Context<State>, path: String) -> Result<PathBuf, BackendError> {
    let record = context.state().record()?;
    paths::check_relative(&path).map_err(paths::PathRefusal::error)?;
    context
        .blocking(move |_| {
            let root = root::open(&record)?;
            paths::resolve(&root, &path).map_err(paths::ResolveError::error)
        })
        .await
}

async fn document_read(
    context: Context<State>,
    request: DocumentReadRequest,
) -> Result<read::Chunk, BackendError> {
    let record = context.state().record()?;
    paths::check_relative(&request.path).map_err(paths::PathRefusal::error)?;
    context
        .blocking(move |cancel| {
            let root = root::open(&record)?;
            let file = paths::resolve(&root, &request.path).map_err(paths::ResolveError::error)?;
            read::document(&file, request.offset, cancel)
        })
        .await
}

/// Reads an image the index lists. Any other file, listed or not, is `not_found`, so a document
/// cannot be read through this operation.
async fn asset_read(
    context: Context<State>,
    request: AssetReadRequest,
) -> Result<read::Image, BackendError> {
    let file = resolve(&context, request.path.clone()).await?;
    let (_, listing) = listing(&context).await?;
    let listed = listing
        .files
        .get(&request.path)
        .is_some_and(|meta| meta.kind == index::Kind::Image);
    if !listed {
        return Err(paths::ResolveError::NotFound.error());
    }
    context
        .blocking(move |cancel| read::image(&file, cancel))
        .await
}

async fn picker_choose(
    context: Context<State>,
    _: Empty,
) -> Result<EventSubscription, BackendError> {
    let executable = std::env::current_exe()
        .map_err(|_| BackendError::new(PICKER_FAILED, true, serde_json::json!({})))?;
    context.state().picker.choose(executable)
}

/// Change events arrive with the watcher. Until then the stream stays open and quiet.
async fn changed(context: Context<State>, _: Empty) -> Result<EventSubscription, BackendError> {
    context.state().record()?;
    let (sender, subscription) = event_channel(1);
    tokio::spawn(async move { sender.closed().await });
    Ok(subscription)
}

async fn activate(
    data_directory: &Path,
    cancel: &cloudless_package_sdk::CancellationToken,
) -> Result<State, BackendError> {
    let directory = data_directory.to_owned();
    let mapping = cloudless_package_sdk::blocking(cancel, move |_| {
        Ok(match root::load(&directory) {
            Ok(None) => Mapping::Unset,
            Ok(Some(record)) => Mapping::Set(record),
            Err(refusal) => Mapping::Invalid(refusal),
        })
    })
    .await?;
    Ok(State {
        data_directory: data_directory.to_owned(),
        ui_state: Mutex::new(None),
        mapping: Mutex::new(mapping),
        catalog: Mutex::new(index::Catalog::default()),
        writes: tokio::sync::Mutex::new(()),
        walks: tokio::sync::Mutex::new(()),
        picker: picker::Picker::default(),
    })
}

/// The Package Backend.
#[must_use]
pub fn router() -> Router<State> {
    Router::new(|activation| async move {
        activate(activation.data_directory(), activation.cancellation()).await
    })
    .request(ROOT_GET, root_get)
    .request(ROOT_SET, root_set)
    .request(ROOT_CLEAR, root_clear)
    .request(TREE_SNAPSHOT, tree_snapshot)
    .request(DOCUMENT_READ, document_read)
    .request(ASSET_READ, asset_read)
    .subscription(PICKER_CHOOSE, picker_choose)
    .subscription(CHANGED, changed)
    .request(
        UI_STATE_GET,
        |context: Context<State>, _: Empty| async move {
            let state = context
                .state()
                .ui_state
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .clone();
            Ok(UiStateResponse { state })
        },
    )
    .request(
        UI_STATE_PUT,
        |context: Context<State>, request: UiStatePutRequest| async move {
            // The Host validates the contract's bounds first; this keeps memory bounded regardless.
            if !request.state.within_bounds() {
                return Err(BackendError::new(
                    UI_STATE_TOO_LARGE,
                    false,
                    serde_json::json!({
                        "panels": MAX_LAYOUT_PANELS,
                        "documents": MAX_REMEMBERED_DOCUMENTS,
                    }),
                ));
            }
            *context
                .state()
                .ui_state
                .lock()
                .unwrap_or_else(PoisonError::into_inner) = Some(request.state);
            Ok(Empty {})
        },
    )
}
