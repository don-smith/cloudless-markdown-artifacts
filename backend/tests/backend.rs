//! The Backend through the SDK harness: no frames, a real directory, real activation state.

use std::path::Path;

use cloudless_generated_package_backend::{
    ASSET_READ, CHANGED, DOCUMENT_READ, MAX_FOLDER_EXCEPTIONS, MAX_LAYOUT_PANELS,
    MAX_REMEMBERED_DOCUMENTS, ROOT_CLEAR, ROOT_GET, ROOT_NOT_SET, TREE_SNAPSHOT, UI_STATE_GET,
    UI_STATE_PUT, UI_STATE_TOO_LARGE, router,
};
use cloudless_package_sdk::testing::{Harness, HarnessBuilder, assert_router_matches_contract};

const UNKNOWN: &str = "markdown-artifacts.unknown";
/// The scaffold's greeting request, which the reader contract replaces.
const SCAFFOLD_READ: &str = "markdown-artifacts.read";

fn empty() -> serde_json::Value {
    serde_json::json!({})
}

async fn start(directory: &Path) -> Harness {
    HarnessBuilder::new(router().into_backend())
        .package_identity("team.cloudless.markdown-artifacts")
        .data_directory(directory)
        .start()
        .await
}

/// Every reader request that needs a mapped folder, with a payload its contract schema accepts.
fn reader_requests() -> Vec<(&'static str, serde_json::Value)> {
    vec![
        (TREE_SNAPSHOT, empty()),
        (
            TREE_SNAPSHOT,
            serde_json::json!({ "revision": 3, "cursor": "c1" }),
        ),
        (
            DOCUMENT_READ,
            serde_json::json!({ "path": "notes/a.md", "offset": 0 }),
        ),
        (ASSET_READ, serde_json::json!({ "path": "images/a.png" })),
    ]
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn every_reader_request_answers_root_not_set_until_a_folder_is_mapped() {
    let directory = tempfile::tempdir().unwrap();
    let mut harness = start(directory.path()).await;

    let inactive = harness.request(ROOT_GET, empty()).await.unwrap_err();
    assert_eq!(inactive.code(), "package.not_active");

    harness.activate().await.unwrap();

    let root = harness.request(ROOT_GET, empty()).await.unwrap();
    assert_eq!(root["root"], serde_json::Value::Null);
    assert_eq!(harness.request(ROOT_CLEAR, empty()).await.unwrap(), empty());

    for (operation, payload) in reader_requests() {
        let refused = harness.request(operation, payload).await.unwrap_err();
        assert_eq!(refused.code(), ROOT_NOT_SET, "{operation}");
        assert!(!refused.retryable(), "{operation}");
    }

    let scaffold = harness.request(SCAFFOLD_READ, empty()).await.unwrap_err();
    assert_eq!(scaffold.code(), "package.unknown_operation");
    let unknown = harness.request(UNKNOWN, empty()).await.unwrap_err();
    assert_eq!(unknown.code(), "package.unknown_operation");
    assert!(!unknown.retryable());

    harness.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_changed_subscription_ends_with_root_not_set_until_a_folder_is_mapped() {
    let directory = tempfile::tempdir().unwrap();
    let mut harness = start(directory.path()).await;
    harness.activate().await.unwrap();

    let mut subscription = harness.subscribe(CHANGED, empty()).await.unwrap();
    let ended = subscription
        .next_event()
        .await
        .expect("the subscription ends with a terminal error")
        .unwrap_err();
    assert_eq!(ended.code(), ROOT_NOT_SET);
    assert!(!ended.retryable());

    harness.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nothing_is_written_to_the_data_directory_until_a_folder_is_mapped() {
    let directory = tempfile::tempdir().unwrap();
    let mut harness = start(directory.path()).await;
    harness.activate().await.unwrap();
    for (operation, payload) in reader_requests() {
        let _ = harness.request(operation, payload).await;
    }
    let _ = harness.request(ROOT_GET, empty()).await;
    let _ = harness.request(ROOT_CLEAR, empty()).await;
    harness.shutdown().await.unwrap();

    let entries: Vec<_> = std::fs::read_dir(directory.path()).unwrap().collect();
    assert!(entries.is_empty(), "{entries:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ui_state_is_remembered_in_memory_and_never_persisted() {
    let directory = tempfile::tempdir().unwrap();
    let mut first = start(directory.path()).await;
    first.activate().await.unwrap();

    let empty_state = first.request(UI_STATE_GET, empty()).await.unwrap();
    assert_eq!(empty_state, serde_json::json!({ "state": null }));

    let state = serde_json::json!({
        "layout": { "files": { "width": 300, "collapsed": true } },
        "collapsedHeadings": { "notes/a.md": ["intro", "usage-2"], "b.md": [] },
        "frontMatterOpen": false,
        "folderTree": {
            "rootId": "0123456789abcdef0123456789abcdef",
            "expandedByDefault": true,
            // Ordered by last change, so the order must survive.
            "exceptions": ["notes/zeta", "notes", "archive"]
        }
    });
    let stored = first
        .request(UI_STATE_PUT, serde_json::json!({ "state": state }))
        .await
        .unwrap();
    assert_eq!(stored, empty());
    let remembered = first.request(UI_STATE_GET, empty()).await.unwrap();
    assert_eq!(remembered["state"], state);

    for invalid in [
        serde_json::json!({ "layout": {}, "other": 1 }),
        serde_json::json!({ "folderTree": {
            "rootId": "r", "expandedByDefault": false, "exceptions": [], "other": 1
        } }),
        serde_json::json!({ "folderTree": { "rootId": "r", "exceptions": [] } }),
    ] {
        let refused = first
            .request(UI_STATE_PUT, serde_json::json!({ "state": invalid }))
            .await
            .unwrap_err();
        assert_eq!(refused.code(), "package.invalid_payload");
    }

    let too_many_panels: serde_json::Map<String, serde_json::Value> = (0..=MAX_LAYOUT_PANELS)
        .map(|index| {
            (
                format!("panel-{index}"),
                serde_json::json!({ "width": 200, "collapsed": false }),
            )
        })
        .collect();
    let too_many_documents: serde_json::Map<String, serde_json::Value> = (0
        ..=MAX_REMEMBERED_DOCUMENTS)
        .map(|index| (format!("doc-{index}.md"), serde_json::json!(["a"])))
        .collect();
    let folder_tree = |count: usize| {
        let exceptions: Vec<_> = (0..count).map(|index| format!("folder-{index}")).collect();
        serde_json::json!({ "folderTree": {
            "rootId": "r", "expandedByDefault": false, "exceptions": exceptions
        } })
    };
    for oversized in [
        folder_tree(MAX_FOLDER_EXCEPTIONS + 1),
        serde_json::json!({ "layout": too_many_panels }),
        serde_json::json!({ "collapsedHeadings": too_many_documents }),
    ] {
        let refused = first
            .request(UI_STATE_PUT, serde_json::json!({ "state": oversized }))
            .await
            .unwrap_err();
        assert_eq!(refused.code(), UI_STATE_TOO_LARGE);
        assert!(!refused.retryable());
        assert_eq!(
            refused.details(),
            &serde_json::json!({
                "panels": MAX_LAYOUT_PANELS,
                "documents": MAX_REMEMBERED_DOCUMENTS,
                "folders": MAX_FOLDER_EXCEPTIONS,
            })
        );
    }
    let unchanged = first.request(UI_STATE_GET, empty()).await.unwrap();
    assert_eq!(unchanged["state"], state);

    let largest = folder_tree(MAX_FOLDER_EXCEPTIONS);
    first
        .request(UI_STATE_PUT, serde_json::json!({ "state": largest }))
        .await
        .unwrap();
    let remembered = first.request(UI_STATE_GET, empty()).await.unwrap();
    assert_eq!(remembered["state"], largest);
    first.shutdown().await.unwrap();

    // A new process generation starts from the UI's defaults: nothing was written to disk.
    let mut second = start(directory.path()).await;
    second.recover().await.unwrap();
    let fresh = second.request(UI_STATE_GET, empty()).await.unwrap();
    assert_eq!(fresh, serde_json::json!({ "state": null }));
    second.shutdown().await.unwrap();
}

#[test]
fn router_matches_contract() {
    assert_router_matches_contract(
        &router().operations(),
        include_str!("../../ui-contract.json"),
    );
}
