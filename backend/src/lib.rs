#![forbid(unsafe_code)]

//! The Package Backend: the reader's declared operations, and the UI's remembered state held in
//! memory.
//!
//! The router owns the protocol. This file owns the product: what an operation means, what is
//! stored, and which error code an author-visible failure carries.
//!
//! No folder can be mapped yet, so every reader operation answers [`ROOT_NOT_SET`]. The folder
//! mapping, the index, reads and change events replace these answers one at a time.

use std::collections::BTreeMap;
use std::sync::{Mutex, PoisonError};

use cloudless_package_sdk::{BackendError, Context, Empty, EventSubscription, Router};
use serde::{Deserialize, Serialize};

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

/// No folder is mapped. It is not retryable: the same request cannot succeed until one is.
pub const ROOT_NOT_SET: &str = "markdown-artifacts.root_not_set";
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

/// What one activation holds: the UI's remembered state, shared by every handler.
pub struct State {
    ui_state: Mutex<Option<UiState>>,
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

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
#[expect(dead_code, reason = "read once the folder mapping exists")]
struct RootSetRequest {
    path: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
#[expect(dead_code, reason = "read once the index exists")]
struct TreeSnapshotRequest {
    revision: Option<u64>,
    cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
#[expect(dead_code, reason = "read once document reads exist")]
struct DocumentReadRequest {
    path: String,
    offset: u64,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
#[expect(dead_code, reason = "read once image reads exist")]
struct AssetReadRequest {
    path: String,
}

/// No folder is mapped.
fn root_not_set() -> BackendError {
    BackendError::new(ROOT_NOT_SET, false, serde_json::json!({}))
}

/// A reader request that cannot answer before a folder is mapped.
async fn unmapped<Request>(_: Context<State>, _: Request) -> Result<Empty, BackendError> {
    Err(root_not_set())
}

/// A reader subscription that cannot open before a folder is mapped.
async fn unmapped_subscription(
    _: Context<State>,
    _: Empty,
) -> Result<EventSubscription, BackendError> {
    Err(root_not_set())
}

/// The Package Backend.
#[must_use]
pub fn router() -> Router<State> {
    Router::new(|_activation| async move {
        Ok(State {
            ui_state: Mutex::new(None),
        })
    })
    .request(ROOT_GET, unmapped::<Empty>)
    .request(ROOT_SET, unmapped::<RootSetRequest>)
    .request(ROOT_CLEAR, unmapped::<Empty>)
    .request(TREE_SNAPSHOT, unmapped::<TreeSnapshotRequest>)
    .request(DOCUMENT_READ, unmapped::<DocumentReadRequest>)
    .request(ASSET_READ, unmapped::<AssetReadRequest>)
    .subscription(PICKER_CHOOSE, unmapped_subscription)
    .subscription(CHANGED, unmapped_subscription)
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
