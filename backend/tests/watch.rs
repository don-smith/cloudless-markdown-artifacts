//! Live refresh: the index diff, the `changed` limit, the watcher's ignore filter, and `changed`
//! events from a real temporary root through the harness.

mod support;

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::time::Duration;

use cloudless_generated_package_backend::index::{
    self, Catalog, Changes, FileMeta, Kind, Listing, MAX_CHANGED_PATHS, TreeEntry,
};
use cloudless_generated_package_backend::watch::{self, Change, Filter};
use cloudless_generated_package_backend::{CHANGED, ROOT_CLEAR, TREE_SNAPSHOT};
use cloudless_package_sdk::testing::{Harness, HarnessSubscription};
use serde_json::Value;
use support::{active, empty, library, map};
use tokio::sync::broadcast;

/// How long a change may take to arrive: the plan's bound.
const WITHIN: Duration = Duration::from_secs(5);
/// How long a test listens to show that nothing arrives.
const QUIET: Duration = Duration::from_secs(2);

fn meta(size: u64, mtime: i64) -> FileMeta {
    FileMeta {
        kind: Kind::Markdown,
        size,
        mtime,
    }
}

fn listing(files: &[(&str, u64, i64)]) -> Listing {
    Listing {
        entries: files
            .iter()
            .map(|(path, _, _)| TreeEntry {
                depth: 0,
                name: (*path).to_owned(),
                kind: Kind::Markdown,
            })
            .collect(),
        files: files
            .iter()
            .map(|(path, size, mtime)| ((*path).to_owned(), meta(*size, *mtime)))
            .collect(),
        ..Listing::default()
    }
}

#[test]
fn the_diff_names_added_removed_and_changed_files_in_path_order() {
    let before = listing(&[
        ("a.md", 1, 1),
        ("b.md", 2, 2),
        ("c.md", 3, 3),
        ("e.md", 5, 5),
    ]);
    let after = listing(&[
        ("a.md", 1, 1),
        ("b.md", 9, 2),
        ("d.md", 4, 4),
        ("e.md", 5, 6),
    ]);
    assert_eq!(
        index::changes(&before, &after, MAX_CHANGED_PATHS),
        Changes {
            paths: vec!["b.md".into(), "c.md".into(), "d.md".into(), "e.md".into()],
            truncated: false,
        }
    );
    // The same listing has no changes, and the diff runs both ways.
    assert_eq!(
        index::changes(&before, &before, MAX_CHANGED_PATHS),
        Changes::default()
    );
    assert_eq!(
        index::changes(&after, &before, MAX_CHANGED_PATHS).paths,
        ["b.md", "c.md", "d.md", "e.md"]
    );
    // A kind change with the same size and time is a change.
    let mut retyped = before.clone();
    retyped.files.get_mut("a.md").unwrap().kind = Kind::Text;
    assert_eq!(
        index::changes(&before, &retyped, MAX_CHANGED_PATHS).paths,
        ["a.md"]
    );
}

#[test]
fn changed_paths_stop_at_the_limit_and_say_so() {
    let names: Vec<String> = (0..300).map(|index| format!("f{index:03}.md")).collect();
    let empty = Listing::default();
    let full = listing(
        &names
            .iter()
            .map(|name| (name.as_str(), 1, 1))
            .collect::<Vec<_>>(),
    );
    let changes = index::changes(&empty, &full, MAX_CHANGED_PATHS);
    assert_eq!(MAX_CHANGED_PATHS, 256);
    assert_eq!(changes.paths.len(), 256);
    assert_eq!(changes.paths, names[..256]);
    assert!(changes.truncated);

    // Exactly the limit is not truncated; one more is.
    let at = listing(
        &names[..256]
            .iter()
            .map(|name| (name.as_str(), 1, 1))
            .collect::<Vec<_>>(),
    );
    let exact = index::changes(&empty, &at, MAX_CHANGED_PATHS);
    assert_eq!(exact.paths.len(), 256);
    assert!(!exact.truncated);
    let small = index::changes(&empty, &at, 3);
    assert_eq!(small.paths, names[..3]);
    assert!(small.truncated);
}

#[test]
fn the_revision_moves_with_the_tree_but_not_with_a_size_or_time() {
    let mut catalog = Catalog::default();
    let generation = catalog.generation();
    let (first, _) = catalog
        .commit(generation, listing(&[("a.md", 1, 1)]))
        .unwrap();
    // The same files, edited: the same revision, the new sizes and times.
    let (edited, current) = catalog
        .commit(generation, listing(&[("a.md", 7, 2)]))
        .unwrap();
    assert_eq!(edited, first);
    assert_eq!(current.files["a.md"], meta(7, 2));
    // Another file: another revision.
    let (added, _) = catalog
        .commit(generation, listing(&[("a.md", 7, 2), ("b.md", 1, 1)]))
        .unwrap();
    assert!(added > first);
    // A diagnostic alone changes what the tree shows.
    let mut noted = listing(&[("a.md", 7, 2), ("b.md", 1, 1)]);
    noted.diagnostics.push(watch::unavailable("limit"));
    let (diagnosed, _) = catalog.commit(generation, noted).unwrap();
    assert!(diagnosed > added);
}

#[test]
fn a_lagged_subscriber_gets_one_truncated_change() {
    let (sender, mut receiver) = broadcast::channel(watch::CHANGE_BACKLOG);
    for revision in 0..20 {
        sender
            .send(Change {
                revision,
                changed_paths: vec!["a.md".into()],
                truncated: false,
            })
            .unwrap();
    }
    let lagged = watch::forwarded(receiver.received(), || 42).unwrap();
    assert_eq!(
        lagged,
        Change {
            revision: 42,
            changed_paths: Vec::new(),
            truncated: true,
        }
    );
    // Then the changes still held follow, oldest first.
    let next = watch::forwarded(receiver.received(), || 0).unwrap();
    assert_eq!(next.revision, 4);
    assert!(!next.truncated);
    drop(sender);
    while let Ok(_) | Err(broadcast::error::TryRecvError::Lagged(_)) = receiver.try_recv() {}
    assert_eq!(watch::forwarded(receiver.received(), || 0), None);
}

/// `try_recv` as the `recv` result the subscription sees.
trait Received {
    fn received(&mut self) -> Result<Change, broadcast::error::RecvError>;
}

impl Received for broadcast::Receiver<Change> {
    fn received(&mut self) -> Result<Change, broadcast::error::RecvError> {
        self.try_recv().map_err(|error| match error {
            broadcast::error::TryRecvError::Lagged(count) => {
                broadcast::error::RecvError::Lagged(count)
            }
            _ => broadcast::error::RecvError::Closed,
        })
    }
}

#[test]
fn the_filter_drops_ignored_version_control_and_unlisted_paths() {
    let outside = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path().canonicalize().unwrap();
    library(&root, outside.path());
    fs::write(root.join("guides/.gitignore"), b"*.tmp.md\n!keep.tmp.md\n").unwrap();
    let cancel = cloudless_package_sdk::CancellationToken::new();
    let scanned = index::scan(&root, index::MAX_ENTRIES, &cancel).unwrap();
    assert_eq!(scanned.ignore_files, [".gitignore", "guides/.gitignore"]);
    let filter = Filter::new(&root, &scanned.ignore_files);

    for admitted in [
        "README.md",
        "new.md",
        "guides/a2.md",
        "guides/keep.tmp.md",
        "guides/deep",
        ".gitignore",
        "guides/.gitignore",
        "gone-folder",
    ] {
        assert!(filter.admits(&root.join(admitted)), "{admitted}");
    }
    assert!(filter.admits(&root), "the root itself");
    for dropped in [
        "ignored/secret.md",
        "ignored/new.md",
        "debug.log",
        "other.log",
        "guides/draft.tmp.md",
        ".git/HEAD",
        ".git/index",
        "binary.bin",
    ] {
        assert!(!filter.admits(&root.join(dropped)), "{dropped}");
    }
}

/// A harness with `root` mapped and listed, and a confirmed `changed` subscription.
async fn watching(data: &Path, root: &Path) -> (Harness, HarnessSubscription) {
    let mut harness = active(data).await;
    map(&mut harness, root).await;
    let changes = harness.subscribe_confirmed(CHANGED, empty()).await.unwrap();
    // The listing changes are compared with.
    harness.request(TREE_SNAPSHOT, empty()).await.unwrap();
    (harness, changes)
}

/// The next `changed` event, or `None` when none arrives within `wait`.
async fn next_change(changes: &mut HarnessSubscription, wait: Duration) -> Option<Value> {
    match tokio::time::timeout(wait, changes.next_event()).await {
        Ok(Some(Ok(event))) => Some(event),
        Ok(Some(Err(error))) => panic!("changed ended with {}", error.code()),
        Ok(None) => panic!("changed ended"),
        Err(_) => None,
    }
}

/// Gathers `changed` events until they have named every path in `expected`, each within
/// [`WITHIN`]. Returns every path named and the last event.
async fn changes_naming(
    changes: &mut HarnessSubscription,
    expected: &[&str],
) -> (BTreeSet<String>, Value) {
    let mut named = BTreeSet::new();
    loop {
        let event = next_change(changes, WITHIN).await.unwrap_or_else(|| {
            panic!("no change naming {expected:?} within {WITHIN:?}; named so far {named:?}")
        });
        assert_eq!(event["truncated"], false, "{event}");
        named.extend(
            event["changedPaths"]
                .as_array()
                .unwrap()
                .iter()
                .map(|path| path.as_str().unwrap().to_owned()),
        );
        if expected.iter().all(|path| named.contains(*path)) {
            return (named, event);
        }
    }
}

fn revision(page: &Value) -> u64 {
    page["revision"].as_u64().unwrap()
}

/// The names in the first page of the listing.
async fn listed_names(harness: &mut Harness) -> BTreeSet<String> {
    let page = harness.request(TREE_SNAPSHOT, empty()).await.unwrap();
    support::rows(&page["entries"])
        .into_iter()
        .map(|(_, name, _)| name)
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn creating_changing_renaming_and_deleting_files_each_send_changed() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path().canonicalize().unwrap();
    fs::create_dir_all(root.join("notes")).unwrap();
    fs::write(root.join("notes/first.md"), b"# First\n").unwrap();
    let (mut harness, mut changes) = watching(data.path(), &root).await;
    let listed = revision(&harness.request(TREE_SNAPSHOT, empty()).await.unwrap());

    // Create: a new revision, since the tree has another row.
    fs::write(root.join("notes/second.md"), b"# Second\n").unwrap();
    let (named, event) = changes_naming(&mut changes, &["notes/second.md"]).await;
    assert_eq!(named, BTreeSet::from(["notes/second.md".to_owned()]));
    let created = revision(&event);
    assert!(created > listed);
    let page = harness.request(TREE_SNAPSHOT, empty()).await.unwrap();
    assert_eq!(revision(&page), created);

    // Change: the same tree, so the same revision, but the file is named.
    fs::write(root.join("notes/first.md"), b"# First, longer now\n").unwrap();
    let (named, event) = changes_naming(&mut changes, &["notes/first.md"]).await;
    assert_eq!(named, BTreeSet::from(["notes/first.md".to_owned()]));
    assert_eq!(revision(&event), created);

    // Rename: the old path and the new one.
    fs::rename(root.join("notes/second.md"), root.join("notes/renamed.md")).unwrap();
    let (named, event) =
        changes_naming(&mut changes, &["notes/second.md", "notes/renamed.md"]).await;
    assert_eq!(
        named,
        BTreeSet::from(["notes/renamed.md".to_owned(), "notes/second.md".to_owned()])
    );
    let renamed = revision(&event);
    assert!(renamed > created);

    // Delete.
    fs::remove_file(root.join("notes/renamed.md")).unwrap();
    let (named, event) = changes_naming(&mut changes, &["notes/renamed.md"]).await;
    assert_eq!(named, BTreeSet::from(["notes/renamed.md".to_owned()]));
    assert!(revision(&event) > renamed);

    // A new folder with a file in it.
    fs::create_dir_all(root.join("later/deeper")).unwrap();
    fs::write(root.join("later/deeper/note.md"), b"note\n").unwrap();
    changes_naming(&mut changes, &["later/deeper/note.md"]).await;

    changes.close().await;
    harness.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn changes_to_ignored_paths_send_nothing() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let root = folder.path().canonicalize().unwrap();
    library(&root, outside.path());
    let (harness, mut changes) = watching(data.path(), &root).await;

    fs::write(root.join("ignored/secret.md"), b"still ignored\n").unwrap();
    fs::write(root.join("ignored/another.md"), b"ignored too\n").unwrap();
    fs::write(root.join("debug.log"), b"more\n").unwrap();
    fs::write(root.join("fresh.log"), b"ignored by pattern\n").unwrap();
    fs::write(root.join(".git/index"), b"git\n").unwrap();
    fs::write(root.join("archive.zip"), b"PK\x03\x04 more").unwrap();
    assert_eq!(next_change(&mut changes, QUIET).await, None);

    // A listed change afterwards is the next event, and names only itself.
    fs::write(root.join("README.md"), b"# Library, edited\n").unwrap();
    let (named, _) = changes_naming(&mut changes, &["README.md"]).await;
    assert_eq!(named, BTreeSet::from(["README.md".to_owned()]));

    changes.close().await;
    harness.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn suspend_stops_the_watcher_and_recover_restarts_it() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path().canonicalize().unwrap();
    fs::write(root.join("a.md"), b"a\n").unwrap();
    let (mut harness, mut changes) = watching(data.path(), &root).await;
    changes.close().await;

    harness.suspend().await.unwrap();
    fs::write(
        root.join("while-suspended.md"),
        b"written while suspended\n",
    )
    .unwrap();
    harness.recover().await.unwrap();
    // The rescan on recovery finds what changed while suspended.
    let started = std::time::Instant::now();
    while !listed_names(&mut harness)
        .await
        .contains("while-suspended.md")
    {
        assert!(
            started.elapsed() < WITHIN,
            "the recovered rescan did not run"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let mut changes = harness.subscribe_confirmed(CHANGED, empty()).await.unwrap();

    // And the watcher runs again: a later change arrives well before the periodic rescan.
    fs::write(root.join("after-recover.md"), b"after\n").unwrap();
    let (named, _) = changes_naming(&mut changes, &["after-recover.md"]).await;
    assert_eq!(named, BTreeSet::from(["after-recover.md".to_owned()]));

    changes.close().await;
    harness.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn clearing_the_root_stops_changes() {
    let data = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path().canonicalize().unwrap();
    fs::write(root.join("a.md"), b"a\n").unwrap();
    let (mut harness, mut changes) = watching(data.path(), &root).await;

    fs::write(root.join("b.md"), b"b\n").unwrap();
    changes_naming(&mut changes, &["b.md"]).await;

    harness.request(ROOT_CLEAR, empty()).await.unwrap();
    fs::write(root.join("c.md"), b"c\n").unwrap();
    fs::remove_file(root.join("a.md")).unwrap();
    assert_eq!(next_change(&mut changes, QUIET).await, None);

    changes.close().await;
    harness.shutdown().await.unwrap();
}
