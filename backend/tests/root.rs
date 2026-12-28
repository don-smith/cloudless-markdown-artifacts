//! Mapping a folder: the checks, `root.json`, relative paths, and that nothing is ever written
//! to the mapped folder.

mod support;

use std::fs;
use std::path::Path;

use cloudless_generated_package_backend::paths::{
    MAX_RELATIVE_PATH_BYTES, PathRefusal, ResolveError, check_relative, resolve,
};
use cloudless_generated_package_backend::{
    ASSET_READ, CHANGED, DOCUMENT_READ, NOT_FOUND, OUTSIDE_ROOT, ROOT_CLEAR, ROOT_GET,
    ROOT_INVALID, ROOT_NOT_SET, ROOT_SET, STORY_CLOSE, STORY_OPEN, TREE_SNAPSHOT, UI_STATE_GET,
    UI_STATE_PUT,
};
use serde_json::{Value, json};
use support::{active, active_with_stories, empty, library, map, snapshot_of, start};

fn refusal_reason(error: &cloudless_package_sdk::BackendError) -> String {
    error.details()["reason"]
        .as_str()
        .unwrap_or_default()
        .to_owned()
}

fn record(data: &Path) -> Value {
    serde_json::from_slice(&fs::read(data.join("root.json")).unwrap()).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_valid_folder_is_stored_canonically_and_survives_a_restart() {
    let data = tempfile::tempdir().unwrap();
    let parent = tempfile::tempdir().unwrap();
    let root = parent.path().join("library");
    fs::create_dir(&root).unwrap();
    let canonical = root.canonicalize().unwrap().to_str().unwrap().to_owned();
    let mut harness = active(data.path()).await;

    let before = harness.request(ROOT_GET, empty()).await.unwrap();
    assert_eq!(before["root"], Value::Null);
    // macOS builds always include the chooser; Linux builds only with the GTK feature.
    let chooser = cfg!(any(target_os = "macos", feature = "linux-desktop-picker"));
    assert_eq!(before["pickerAvailable"], json!(chooser));

    // A path with a `..` in it is canonicalized before it is stored.
    let roundabout = parent.path().join("library/../library");
    let set = map(&mut harness, &roundabout).await;
    let root_id = set["root"]["rootId"].as_str().unwrap().to_owned();
    assert_eq!(set["root"]["path"], json!(canonical));
    assert_eq!(root_id.len(), 32);
    assert!(root_id.bytes().all(|byte| byte.is_ascii_hexdigit()));

    assert_eq!(
        record(data.path()),
        json!({ "schemaVersion": 1, "rootId": root_id, "path": canonical })
    );
    let names: Vec<_> = fs::read_dir(data.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    assert_eq!(names, ["root.json"], "no temporary file is left behind");
    assert_eq!(
        harness.request(ROOT_GET, empty()).await.unwrap()["root"],
        set["root"]
    );

    // Mapping the same folder again keeps its id.
    let again = map(&mut harness, &root).await;
    assert_eq!(again["root"]["rootId"], json!(root_id));
    harness.shutdown().await.unwrap();

    let mut restarted = start(data.path()).await;
    restarted.recover().await.unwrap();
    let loaded = restarted.request(ROOT_GET, empty()).await.unwrap();
    assert_eq!(loaded["root"], set["root"]);
    restarted.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unusable_folders_are_refused_with_a_stable_reason() {
    let data = tempfile::tempdir().unwrap();
    let parent = tempfile::tempdir().unwrap();
    fs::write(parent.path().join("file.md"), "x").unwrap();
    fs::create_dir(data.path().join("inside")).unwrap();
    let mut harness = active(data.path()).await;

    let cases = [
        ("relative/folder".to_owned(), "not_absolute"),
        (
            parent.path().join("missing").to_str().unwrap().to_owned(),
            "not_found",
        ),
        (
            parent.path().join("file.md").to_str().unwrap().to_owned(),
            "not_a_directory",
        ),
        (
            data.path().join("inside").to_str().unwrap().to_owned(),
            "inside_data_directory",
        ),
        (
            data.path().to_str().unwrap().to_owned(),
            "inside_data_directory",
        ),
        (
            data.path().parent().unwrap().to_str().unwrap().to_owned(),
            "contains_data_directory",
        ),
    ];
    for (path, reason) in cases {
        let refused = harness
            .request(ROOT_SET, json!({ "path": path }))
            .await
            .unwrap_err();
        assert_eq!(refused.code(), ROOT_INVALID, "{path}");
        assert!(!refused.retryable(), "{path}");
        assert_eq!(refusal_reason(&refused), reason, "{path}");
    }

    // Nothing was stored, and nothing is mapped.
    assert!(!data.path().join("root.json").exists());
    assert_eq!(
        harness.request(ROOT_GET, empty()).await.unwrap()["root"],
        Value::Null
    );
    harness.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unknown_schema_is_reported_and_left_untouched() {
    let data = tempfile::tempdir().unwrap();
    let bytes = br#"{"schemaVersion":2,"rootId":"x","path":"/somewhere","roots":[]}"#;
    fs::write(data.path().join("root.json"), bytes).unwrap();
    let mut harness = active(data.path()).await;

    for operation in [ROOT_GET, TREE_SNAPSHOT] {
        let refused = harness.request(operation, empty()).await.unwrap_err();
        assert_eq!(refused.code(), ROOT_INVALID, "{operation}");
        assert!(!refused.retryable());
        assert_eq!(refusal_reason(&refused), "unsupported_schema");
    }
    assert_eq!(fs::read(data.path().join("root.json")).unwrap(), bytes);

    // Clearing is the person's choice, and the only thing that removes it.
    harness.request(ROOT_CLEAR, empty()).await.unwrap();
    assert!(!data.path().join("root.json").exists());
    assert_eq!(
        harness.request(ROOT_GET, empty()).await.unwrap()["root"],
        Value::Null
    );
    harness.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_corrupt_record_is_reported_and_left_untouched() {
    let data = tempfile::tempdir().unwrap();
    fs::write(data.path().join("root.json"), b"{not json").unwrap();
    let mut harness = active(data.path()).await;

    let refused = harness.request(ROOT_GET, empty()).await.unwrap_err();
    assert_eq!(refused.code(), ROOT_INVALID);
    assert_eq!(refusal_reason(&refused), "corrupt_record");
    assert_eq!(
        fs::read(data.path().join("root.json")).unwrap(),
        b"{not json"
    );
    harness.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn clear_removes_only_the_record() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("a.md"), "x").unwrap();
    fs::write(data.path().join("unrelated"), "kept").unwrap();
    let mut harness = active(data.path()).await;
    map(&mut harness, root.path()).await;
    harness.request(TREE_SNAPSHOT, empty()).await.unwrap();

    assert_eq!(harness.request(ROOT_CLEAR, empty()).await.unwrap(), empty());
    // Clearing again is not an error.
    assert_eq!(harness.request(ROOT_CLEAR, empty()).await.unwrap(), empty());

    assert!(!data.path().join("root.json").exists());
    assert_eq!(fs::read(data.path().join("unrelated")).unwrap(), b"kept");
    assert!(root.path().join("a.md").exists());
    let unmapped = harness.request(TREE_SNAPSHOT, empty()).await.unwrap_err();
    assert_eq!(unmapped.code(), ROOT_NOT_SET);
    harness.shutdown().await.unwrap();
}

#[test]
fn relative_paths_are_checked_before_the_file_system() {
    assert_eq!(check_relative("notes/a.md"), Ok(()));
    assert_eq!(check_relative("a b/ü.md"), Ok(()));
    assert_eq!(check_relative(".hidden/a.md"), Ok(()));
    for (path, refusal) in [
        ("", PathRefusal::Empty),
        ("/etc/passwd", PathRefusal::Absolute),
        ("../a.md", PathRefusal::DotSegment),
        ("notes/../../a.md", PathRefusal::DotSegment),
        ("notes/./a.md", PathRefusal::DotSegment),
        ("notes//a.md", PathRefusal::EmptySegment),
        ("notes/", PathRefusal::EmptySegment),
        ("notes\\a.md", PathRefusal::Backslash),
        ("notes/a\0.md", PathRefusal::Nul),
    ] {
        assert_eq!(check_relative(path), Err(refusal), "{path:?}");
    }
    // The byte limit counts UTF-8 bytes, which the contract's character limit cannot.
    let at_limit = "a".repeat(MAX_RELATIVE_PATH_BYTES);
    assert_eq!(check_relative(&at_limit), Ok(()));
    let multibyte = "é".repeat(MAX_RELATIVE_PATH_BYTES / 2 + 1);
    assert!(multibyte.chars().count() <= 4096);
    assert_eq!(check_relative(&multibyte), Err(PathRefusal::TooLong));
}

#[test]
fn a_path_that_resolves_outside_the_root_is_refused() {
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    library(root.path(), outside.path());
    std::os::unix::fs::symlink(outside.path(), root.path().join("escape")).unwrap();
    let canonical = root.path().canonicalize().unwrap();

    assert_eq!(
        resolve(&canonical, "README.md").unwrap(),
        canonical.join("README.md")
    );
    assert_eq!(
        resolve(&canonical, "linked.md"),
        Err(ResolveError::Refused(PathRefusal::OutsideRoot))
    );
    assert_eq!(
        resolve(&canonical, "escape/elsewhere.md"),
        Err(ResolveError::Refused(PathRefusal::OutsideRoot))
    );
    assert_eq!(resolve(&canonical, "nope.md"), Err(ResolveError::NotFound));
    assert_eq!(
        resolve(&canonical, "../x"),
        Err(ResolveError::Refused(PathRefusal::DotSegment))
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reads_refuse_bad_paths_with_a_stable_reason() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    library(root.path(), outside.path());
    let mut harness = active(data.path()).await;

    let unmapped = harness
        .request(DOCUMENT_READ, json!({ "path": "README.md", "offset": 0 }))
        .await
        .unwrap_err();
    assert_eq!(unmapped.code(), ROOT_NOT_SET);
    map(&mut harness, root.path()).await;

    for (path, reason) in [
        ("../README.md", "dot_segment"),
        ("a\\b.md", "backslash"),
        ("a\0b.md", "nul"),
        ("linked.md", "outside_root"),
    ] {
        for (operation, payload) in [
            (DOCUMENT_READ, json!({ "path": path, "offset": 0 })),
            (ASSET_READ, json!({ "path": path })),
        ] {
            let refused = harness.request(operation, payload).await.unwrap_err();
            assert_eq!(refused.code(), OUTSIDE_ROOT, "{operation} {path:?}");
            assert!(!refused.retryable());
            assert_eq!(refusal_reason(&refused), reason, "{operation} {path:?}");
        }
    }
    let missing = harness
        .request(DOCUMENT_READ, json!({ "path": "missing.md", "offset": 0 }))
        .await
        .unwrap_err();
    assert_eq!(missing.code(), NOT_FOUND);
    harness.shutdown().await.unwrap();
}

/// The Package never writes to the mapped folder: a whole session of requests leaves every
/// entry, size and modified time as it was.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_never_writes() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    library(root.path(), outside.path());
    // Let a write, if there were one, land on a later modified time.
    std::thread::sleep(std::time::Duration::from_millis(20));
    let before = snapshot_of(root.path());
    let outside_before = snapshot_of(outside.path());

    let mut harness = active_with_stories(data.path()).await;
    harness.request(ROOT_GET, empty()).await.unwrap();
    map(&mut harness, root.path()).await;
    let page = harness.request(TREE_SNAPSHOT, empty()).await.unwrap();
    harness
        .request(TREE_SNAPSHOT, json!({ "revision": page["revision"] }))
        .await
        .unwrap();
    for path in [
        "README.md",
        "guides/a2.md",
        "images/diagram.png",
        "linked.md",
        "nope.md",
    ] {
        let _ = harness
            .request(DOCUMENT_READ, json!({ "path": path, "offset": 0 }))
            .await;
        let _ = harness.request(ASSET_READ, json!({ "path": path })).await;
    }
    let opened = harness
        .request(STORY_OPEN, json!({ "path": "story.html" }))
        .await
        .unwrap();
    harness
        .request(STORY_CLOSE, json!({ "view": opened["view"] }))
        .await
        .unwrap();
    for path in ["README.md", "linked.md", "old.htm"] {
        let _ = harness.request(STORY_OPEN, json!({ "path": path })).await;
    }
    let mut changes = harness.subscribe_confirmed(CHANGED, empty()).await.unwrap();
    changes.close().await;
    harness
        .request(
            UI_STATE_PUT,
            json!({ "state": { "frontMatterOpen": true } }),
        )
        .await
        .unwrap();
    harness.request(UI_STATE_GET, empty()).await.unwrap();
    harness.suspend().await.unwrap();
    harness.recover().await.unwrap();
    harness.request(TREE_SNAPSHOT, empty()).await.unwrap();
    harness.request(ROOT_CLEAR, empty()).await.unwrap();
    map(&mut harness, root.path()).await;
    harness.request(TREE_SNAPSHOT, empty()).await.unwrap();
    harness.dispose().await.unwrap();
    harness.shutdown().await.unwrap();

    assert_eq!(snapshot_of(root.path()), before);
    assert_eq!(snapshot_of(outside.path()), outside_before);
}
