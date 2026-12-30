#![forbid(unsafe_code)]

//! The Package Backend: the reader's declared operations, and the UI's remembered state held in
//! memory.
//!
//! The router owns the protocol. This file owns the product: what an operation means, what is
//! stored, and which error code an author-visible failure carries.
//!
//! One folder can be mapped ([`root`]), read-only unless private sync is enabled. Its index ([`index`]) is built by the first
//! `tree.snapshot` or rescan after the folder is mapped, and paged to the UI. Text files are read
//! in chunks and listed images whole ([`read`]). While a folder is mapped and the Package is
//! active, a watcher and a periodic rescan keep the index current and send `changed` ([`watch`]).
//! An HTML story is staged into the Package Data Directory and shown through a
//! `cloudless.content-views` view ([`story`]). Agents list and read the same folder through the
//! read-only Port Contract ([`ports`]).

pub mod index;
pub mod paths;
pub mod picker;
pub mod picker_helper;
pub mod ports;
pub mod read;
pub mod root;
pub mod story;
mod sync;
pub mod watch;

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};

use cloudless_package_sdk::capabilities::content_views::{
    ContentFile, ContentSource, ContentViews,
};
use cloudless_package_sdk::{
    BackendError, Context, Empty, EventSubscription, Router, event_channel,
};
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

pub use index::{INVALID_CURSOR, REVISION_CHANGED};
pub use paths::{NOT_FOUND, OUTSIDE_ROOT};
pub use picker::{PICKER_BUSY, PICKER_FAILED, PICKER_UNAVAILABLE};
pub use read::{INVALID_OFFSET, NOT_TEXT, TOO_LARGE};
pub use root::{ROOT_INVALID, ROOT_NOT_SET, ROOT_UNAVAILABLE, STORAGE_FAILED};
pub use story::STORY_UNAVAILABLE;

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
/// Stages an HTML story and opens a content view over it.
pub const STORY_OPEN: &str = "markdown-artifacts.story.open";
/// Closes a story's content view.
pub const STORY_CLOSE: &str = "markdown-artifacts.story.close";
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
/// The most folders remembered as differing from the tree's default (`folderTree.exceptions`).
pub const MAX_FOLDER_EXCEPTIONS: usize = 512;

/// One panel's remembered width, in CSS pixels, and whether it is collapsed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PanelEntry {
    pub width: u32,
    pub collapsed: bool,
}

/// Which folders of the Files tree are expanded.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FolderTree {
    /// The mapping this belongs to. The UI ignores it for any other.
    pub root_id: String,
    pub expanded_by_default: bool,
    /// Paths of the folders that differ from the default, the least recently changed first.
    pub exceptions: Vec<String>,
}

/// What the UI remembers across a Package switch: its panel layout, the collapsed headings of
/// recently read documents, whether front matter is shown open, and the expanded folders.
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_tree: Option<FolderTree>,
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
            && self
                .folder_tree
                .as_ref()
                .is_none_or(|tree| tree.exceptions.len() <= MAX_FOLDER_EXCEPTIONS)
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
    shared: Arc<Shared>,
    worker: watch::Worker,
    sync: sync::Manager,
    /// Serializes writes to `root.json`, whose temporary file name is fixed.
    writes: tokio::sync::Mutex<()>,
    picker: picker::Picker,
    /// The story views this activation opened, and serializes staging, opening and pruning.
    stories: tokio::sync::Mutex<StoryViews>,
}

/// The most views the Host keeps open for one process generation; opening another closes the
/// least recently opened.
const MAX_OPEN_VIEWS: usize = 32;

/// Which staged folder each open story view serves, oldest first.
#[derive(Default)]
struct StoryViews {
    open: VecDeque<(String, String)>,
}

impl StoryViews {
    fn opened(&mut self, view: String, name: String) {
        // The Host closes its least recently opened view past its bound; so does this record.
        while self.open.len() >= MAX_OPEN_VIEWS {
            self.open.pop_front();
        }
        self.open.push_back((view, name));
    }

    fn closed(&mut self, view: &str) {
        self.open.retain(|(open, _)| open != view);
    }

    fn names(&self) -> BTreeSet<String> {
        self.open.iter().map(|(_, name)| name.clone()).collect()
    }
}

/// What the handlers and the watch worker share: the mapped folder, its index and its changes.
pub struct Shared {
    mapping: Mutex<Mapping>,
    catalog: Mutex<index::Catalog>,
    /// Serializes walks, so concurrent first snapshots and rescans walk the folder once at a time.
    walks: tokio::sync::Mutex<()>,
    /// Every `changed` subscriber's source.
    changes: broadcast::Sender<watch::Change>,
    /// Rule edits need not change the reader tree. Wake sync independently.
    rules_changed: tokio::sync::Notify,
    /// Watcher hints for the worker.
    marks: watch::Marks,
    /// Which watched paths can change the listing, from the last walk's ignore files.
    filter: Mutex<Arc<watch::Filter>>,
    /// Why the mapped folder cannot be watched, shown with the listing.
    watch_failure: Mutex<Option<index::Diagnostic>>,
}

impl Shared {
    fn new(mapping: Mapping) -> Self {
        Self {
            mapping: Mutex::new(mapping),
            catalog: Mutex::new(index::Catalog::default()),
            walks: tokio::sync::Mutex::new(()),
            changes: broadcast::channel(watch::CHANGE_BACKLOG).0,
            rules_changed: tokio::sync::Notify::new(),
            marks: watch::Marks::default(),
            filter: Mutex::new(Arc::default()),
            watch_failure: Mutex::new(None),
        }
    }

    fn filter(&self) -> Arc<watch::Filter> {
        self.filter
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn set_filter(&self, filter: watch::Filter) {
        *self.filter.lock().unwrap_or_else(PoisonError::into_inner) = Arc::new(filter);
    }

    fn watch_failure(&self) -> Option<index::Diagnostic> {
        self.watch_failure
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn set_watch_failure(&self, failure: Option<index::Diagnostic>) {
        *self
            .watch_failure
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = failure;
    }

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
        self.set_filter(watch::Filter::default());
        self.set_watch_failure(None);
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
    #[serde(skip_serializing_if = "Option::is_none")]
    private_sync: Option<sync::Status>,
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

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoryOpenRequest {
    path: String,
}

#[derive(Debug, Serialize)]
struct StoryOpenResponse {
    view: String,
    url: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoryCloseRequest {
    view: String,
}

async fn root_get(context: Context<State>, _: Empty) -> Result<RootGetResponse, BackendError> {
    let root = match context.state().shared.mapping() {
        Mapping::Unset => None,
        Mapping::Set(record) => Some(record.into()),
        Mapping::Invalid(refusal) => return Err(refusal.error()),
    };
    Ok(RootGetResponse {
        root,
        picker_available: picker::available(),
        private_sync: context.state().sync.active().await,
    })
}

async fn root_set(
    context: Context<State>,
    request: RootSetRequest,
) -> Result<RootSetResponse, BackendError> {
    let state = context.state().clone();
    let _write = state.writes.lock().await;
    state.sync.allow_remap().await?;
    let previous = match state.shared.mapping() {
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
    state.shared.set_mapping(Mapping::Set(record.clone()));
    state.worker.restart(&state.shared).await;
    Ok(RootSetResponse {
        root: record.into(),
    })
}

async fn root_clear(context: Context<State>, _: Empty) -> Result<Empty, BackendError> {
    let state = context.state().clone();
    let _write = state.writes.lock().await;
    state.sync.allow_remap().await?;
    let data_directory = state.data_directory.clone();
    context
        .blocking(move |_| root::remove(&data_directory))
        .await?;
    state.shared.set_mapping(Mapping::Unset);
    state.worker.restart(&state.shared).await;
    Ok(Empty {})
}

/// The current listing, walking the folder first when none has been built for this root.
async fn listing(context: &Context<State>) -> Result<(u64, Arc<index::Listing>), BackendError> {
    let state = context.state().clone();
    let record = state.shared.record()?;
    if let Some(current) = state.shared.catalog().current() {
        return Ok(current);
    }
    let _walk = state.shared.walks.lock().await;
    if let Some(current) = state.shared.catalog().current() {
        return Ok(current);
    }
    let generation = state.shared.catalog().generation();
    let failure = state.shared.watch_failure();
    let listing = context
        .blocking(move |cancel| {
            let root = root::open(&record)?;
            let mut listing = index::scan(&root, index::MAX_ENTRIES, cancel)?;
            listing.diagnostics.extend(failure);
            Ok(listing)
        })
        .await?;
    // The root changed during the walk: the caller starts again against the new one.
    let committed = state.shared.catalog().commit(generation, listing);
    committed.ok_or_else(|| BackendError::new(REVISION_CHANGED, true, serde_json::json!({})))
}

async fn tree_snapshot(
    context: Context<State>,
    request: TreeSnapshotRequest,
) -> Result<index::SnapshotPage, BackendError> {
    let (revision, listing) = if request.cursor.is_some() {
        // A later page pages the listing the cursor was issued for, or none at all.
        context.state().shared.record()?;
        context
            .state()
            .shared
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
    let record = context.state().shared.record()?;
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
    let record = context.state().shared.record()?;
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

/// The content-views client for this generation, or `story_unavailable` without the grant.
fn content_views(context: &Context<State>) -> Result<ContentViews, BackendError> {
    ContentViews::from_initialization(context.initialization(), context.capabilities().clone())
        .map_err(|_| {
            BackendError::new(
                STORY_UNAVAILABLE,
                false,
                serde_json::json!({ "reason": "content_views_unavailable" }),
            )
        })
}

/// A content-views failure, as `story_unavailable` with the Host's code as the reason.
/// Cancellation stays cancellation.
fn view_failure(error: BackendError) -> BackendError {
    if error.code() == "cancelled" {
        return error;
    }
    BackendError::new(
        STORY_UNAVAILABLE,
        error.retryable(),
        serde_json::json!({ "reason": error.code() }),
    )
}

/// Removes staged copies no open view uses, past the most recent few. A failure leaves them for
/// the next prune.
async fn prune_stories(context: &Context<State>, open: BTreeSet<String>) {
    let data_directory = context.state().data_directory.clone();
    let _ = context
        .blocking(move |_| {
            let _ = story::prune(&data_directory, &open, story::KEEP_STAGED);
            Ok(())
        })
        .await;
}

async fn story_open(
    context: Context<State>,
    request: StoryOpenRequest,
) -> Result<StoryOpenResponse, BackendError> {
    let record = context.state().shared.record()?;
    paths::check_relative(&request.path).map_err(paths::PathRefusal::error)?;
    let views = content_views(&context)?;
    let state = context.state().clone();
    let mut stories = state.stories.lock().await;
    let data_directory = state.data_directory.clone();
    let staged = context
        .blocking(move |cancel| {
            let root = root::open(&record)?;
            story::stage(
                &root,
                &request.path,
                &data_directory,
                &story::Limits::HOST,
                cancel,
            )
        })
        .await?;
    let files: Vec<ContentFile> = staged
        .files
        .iter()
        .map(|file| ContentFile {
            path: file.path.clone(),
            sha256: file.sha256.clone(),
            size: file.size,
            source: ContentSource::File {
                path: file.source.clone(),
            },
        })
        .collect();
    let opened = views
        .open(&staged.entry, &files)
        .await
        .map_err(view_failure)?;
    stories.opened(opened.view.clone(), staged.name);
    prune_stories(&context, stories.names()).await;
    Ok(StoryOpenResponse {
        view: opened.view,
        url: opened.url,
    })
}

/// Closes a story's view. A view that already ended is not an error.
async fn story_close(
    context: Context<State>,
    request: StoryCloseRequest,
) -> Result<Empty, BackendError> {
    let state = context.state().clone();
    let mut stories = state.stories.lock().await;
    stories.closed(&request.view);
    let views = content_views(&context)?;
    views.close(&request.view).await.map_err(view_failure)?;
    prune_stories(&context, stories.names()).await;
    Ok(Empty {})
}

async fn picker_choose(
    context: Context<State>,
    _: Empty,
) -> Result<EventSubscription, BackendError> {
    let executable = std::env::current_exe()
        .map_err(|_| BackendError::new(PICKER_FAILED, true, serde_json::json!({})))?;
    context.state().picker.choose(executable)
}

/// One `changed` stream: a [`watch::Change`] after each rescan that found one. A subscriber that
/// falls more than [`watch::CHANGE_BACKLOG`] behind gets one `truncated` change instead of those
/// it missed. The broadcast receiver is registered before the stream is returned, so no change
/// after the subscription is confirmed is lost.
async fn changed(context: Context<State>, _: Empty) -> Result<EventSubscription, BackendError> {
    context.state().shared.record()?;
    let shared = Arc::downgrade(&context.state().shared);
    let mut receiver = context.state().shared.changes.subscribe();
    let (sender, subscription) = event_channel(watch::CHANGE_BACKLOG);
    tokio::spawn(async move {
        loop {
            let received = tokio::select! {
                () = sender.closed() => return,
                received = receiver.recv() => received,
            };
            let revision = || {
                shared
                    .upgrade()
                    .and_then(|shared| shared.catalog().current())
                    .map_or(0, |(revision, _)| revision)
            };
            let Some(change) = watch::forwarded(received, revision) else {
                return;
            };
            let Ok(event) = serde_json::to_value(change) else {
                return;
            };
            if sender.send(event).await.is_err() {
                return;
            }
        }
    });
    Ok(subscription)
}

async fn activate(activation: cloudless_package_sdk::Activation) -> Result<State, BackendError> {
    let data_directory = activation.data_directory();
    let cancel = activation.cancellation();
    let directory = data_directory.to_owned();
    let mapping = cloudless_package_sdk::blocking(cancel, move |_| {
        Ok(match root::load(&directory) {
            Ok(None) => Mapping::Unset,
            Ok(Some(record)) => Mapping::Set(record),
            Err(refusal) => Mapping::Invalid(refusal),
        })
    })
    .await?;
    let shared = Arc::new(Shared::new(mapping));
    let sync = sync::Manager::new(&activation);
    sync.resume(&shared).await?;
    let worker = watch::Worker::default();
    worker.restart(&shared).await;
    Ok(State {
        data_directory: data_directory.to_owned(),
        ui_state: Mutex::new(None),
        shared,
        worker,
        sync,
        writes: tokio::sync::Mutex::new(()),
        picker: picker::Picker::default(),
        stories: tokio::sync::Mutex::default(),
    })
}

/// The Package Backend.
#[must_use]
pub fn router() -> Router<State> {
    let router = Router::new(activate)
        .on_suspend(|state: Arc<State>| async move {
            state.sync.stop().await;
            state.worker.stop().await;
            Ok(())
        })
        .on_resume(|state: Arc<State>| async move {
            state.sync.resume(&state.shared).await?;
            state.worker.resume(&state.shared).await;
            Ok(())
        })
        .on_dispose(|state: Arc<State>| async move {
            state.sync.stop().await;
            state.worker.stop().await;
            Ok(())
        })
        .request(ROOT_GET, root_get)
        .request(ROOT_SET, root_set)
        .request(ROOT_CLEAR, root_clear)
        .request(TREE_SNAPSHOT, tree_snapshot)
        .request(DOCUMENT_READ, document_read)
        .request(ASSET_READ, asset_read)
        .request(STORY_OPEN, story_open)
        .request(STORY_CLOSE, story_close)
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
                            "folders": MAX_FOLDER_EXCEPTIONS,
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
        );
    ports::register(sync::register(router))
}
