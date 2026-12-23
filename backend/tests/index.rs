//! The index: classification, the walk, ordering, the entry limit, cancellation, paging and
//! `tree.snapshot` through the harness.

mod support;

use std::cmp::Ordering;
use std::fs;

use cloudless_generated_package_backend::index::{
    self, ENTRY_LIMIT, Kind, Listing, MAX_ENTRIES, PAGE_BUDGET_BYTES, SnapshotPage, TreeEntry,
    classify, natural_compare, scan, snapshot_page,
};
use cloudless_generated_package_backend::{
    INVALID_CURSOR, REVISION_CHANGED, ROOT_NOT_SET, ROOT_UNAVAILABLE, TREE_SNAPSHOT,
};
use cloudless_package_sdk::CancellationToken;
use serde_json::json;
use support::{active, empty, library, library_listing, map, rows};

/// The Host's limit on one UI response.
const HOST_MESSAGE_BYTES: usize = 256 * 1024;

#[test]
fn files_are_classified_by_extension_ignoring_case() {
    for (name, kind) in [
        ("a.md", Some(Kind::Markdown)),
        ("A.MD", Some(Kind::Markdown)),
        ("a.markdown", Some(Kind::Markdown)),
        ("a.html", Some(Kind::Html)),
        ("a.HTM", Some(Kind::Html)),
        ("a.b.txt", Some(Kind::Text)),
        ("a.jsonl", Some(Kind::Text)),
        ("a.yml", Some(Kind::Text)),
        ("a.css", Some(Kind::Text)),
        ("a.rs", Some(Kind::Text)),
        ("a.png", Some(Kind::Image)),
        ("a.JPEG", Some(Kind::Image)),
        ("a.svg", Some(Kind::Image)),
        ("a.bin", None),
        ("a.zip", None),
        ("a.pdf", None),
        ("Makefile", None),
        (".json", None),
        (".gitignore", None),
        ("a.", None),
    ] {
        assert_eq!(classify(name), kind, "{name}");
    }
}

#[test]
fn names_sort_naturally_ignoring_case() {
    assert_eq!(natural_compare("a2", "a10"), Ordering::Less);
    assert_eq!(natural_compare("a10", "a2"), Ordering::Greater);
    assert_eq!(natural_compare("B", "a"), Ordering::Greater);
    assert_eq!(natural_compare("a02", "a2"), Ordering::Greater);
    assert_eq!(natural_compare("Note.md", "note.md"), Ordering::Less);
    assert_eq!(natural_compare("x", "x"), Ordering::Equal);
}

#[test]
fn the_walk_lists_classified_files_folders_first_and_skips_what_it_must() {
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    library(root.path(), outside.path());
    let root_path = root.path().canonicalize().unwrap();

    let listing = scan(&root_path, MAX_ENTRIES, &CancellationToken::new()).unwrap();

    let got: Vec<_> = listing
        .entries
        .iter()
        .map(|entry| {
            (
                entry.depth,
                entry.name.as_str(),
                serde_json::to_value(entry.kind).unwrap(),
            )
        })
        .collect();
    let want: Vec<_> = library_listing()
        .into_iter()
        .map(|(depth, name, kind)| (depth, name, json!(kind)))
        .collect();
    assert_eq!(got, want);
    assert!(!listing.truncated);
    assert!(listing.diagnostics.is_empty(), "{:?}", listing.diagnostics);

    // Ignored, version-control, unlisted, symlinked and empty entries are absent.
    for absent in [
        "ignored/secret.md",
        "debug.log",
        ".git/notes.md",
        "binary.bin",
        "archive.zip",
        "linked.md",
        ".gitignore",
    ] {
        assert!(!listing.files.contains_key(absent), "{absent}");
    }
    assert!(!listing.entries.iter().any(|entry| entry.name == "empty"));

    // Each file records its kind, size and modified time.
    let readme = listing.files["README.md"];
    assert_eq!(readme.kind, Kind::Markdown);
    assert_eq!(readme.size, 10);
    let modified = fs::metadata(root_path.join("README.md")).unwrap();
    assert_eq!(readme.mtime, index::mtime_millis(&modified));
    assert!(readme.mtime > 0);
    assert_eq!(listing.files["images/diagram.png"].kind, Kind::Image);
    assert_eq!(listing.files["guides/deep/inner/leaf.md"].size, 5);
}

#[test]
fn a_gitignore_applies_without_a_git_folder() {
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join(".gitignore"), "drafts/\n").unwrap();
    fs::create_dir(root.path().join("drafts")).unwrap();
    fs::write(root.path().join("drafts/a.md"), "a").unwrap();
    fs::write(root.path().join("kept.md"), "k").unwrap();

    let listing = scan(root.path(), MAX_ENTRIES, &CancellationToken::new()).unwrap();

    assert_eq!(listing.files.keys().collect::<Vec<_>>(), ["kept.md"]);
}

#[test]
fn the_entry_limit_truncates_with_a_diagnostic() {
    let root = tempfile::tempdir().unwrap();
    for index in 0..5 {
        fs::write(root.path().join(format!("{index}.md")), "x").unwrap();
    }
    fs::create_dir(root.path().join("sub")).unwrap();
    fs::write(root.path().join("sub/z.md"), "x").unwrap();

    let listing = scan(root.path(), 3, &CancellationToken::new()).unwrap();

    assert!(listing.truncated);
    assert!(listing.entries.len() <= 3, "{:?}", listing.entries);
    assert_eq!(
        listing.entries.len(),
        listing
            .entries
            .iter()
            .filter(|e| e.kind == Kind::Folder)
            .count()
            + listing.files.len()
    );
    assert_eq!(listing.diagnostics.len(), 1);
    assert_eq!(listing.diagnostics[0].code, ENTRY_LIMIT);
    assert!(
        listing.diagnostics[0]
            .message
            .as_ref()
            .unwrap()
            .contains('3')
    );

    let exact = scan(root.path(), 7, &CancellationToken::new()).unwrap();
    assert!(!exact.truncated);
    assert_eq!(exact.entries.len(), 7);
    assert!(exact.diagnostics.is_empty());
}

#[test]
fn a_cancelled_walk_stops_with_cancelled() {
    let root = tempfile::tempdir().unwrap();
    fs::write(root.path().join("a.md"), "x").unwrap();
    let cancel = CancellationToken::new();
    cancel.cancel();

    let refused = scan(root.path(), MAX_ENTRIES, &cancel).unwrap_err();

    assert_eq!(refused.code(), "cancelled");
}

/// A synthetic listing of `count` entries: folders of files, nested three deep.
fn synthetic(count: usize) -> Listing {
    let mut entries = Vec::with_capacity(count);
    let mut index = 0;
    while entries.len() < count {
        let depth = u32::try_from(index % 4).unwrap();
        let kind = if depth < 3 {
            Kind::Folder
        } else {
            Kind::Markdown
        };
        entries.push(TreeEntry {
            depth,
            name: format!("entry-{index:05}-with-a-reasonably-long-descriptive-name.md"),
            kind,
        });
        index += 1;
    }
    Listing {
        entries,
        ..Listing::default()
    }
}

#[test]
fn twelve_thousand_entries_page_under_the_host_limit_and_rebuild_the_same_tree() {
    let listing = synthetic(12_000);
    let mut rebuilt = Vec::new();
    let mut cursor: Option<String> = None;
    let mut pages = 0;
    loop {
        let page =
            snapshot_page(&listing, 7, Some(7), cursor.as_deref(), PAGE_BUDGET_BYTES).unwrap();
        let encoded = serde_json::to_vec(&page).unwrap();
        assert!(
            encoded.len() < HOST_MESSAGE_BYTES,
            "page {pages}: {} bytes",
            encoded.len()
        );
        assert!(!page.entries.is_empty());
        assert_eq!(page.revision, 7);
        pages += 1;
        rebuilt.extend(page.entries);
        match page.next_cursor {
            Some(next) => cursor = Some(next),
            None => break,
        }
    }
    assert!(pages > 1, "the synthetic tree must need more than one page");
    assert_eq!(rebuilt, listing.entries);
}

#[test]
fn a_stale_cursor_or_revision_is_revision_changed_and_retryable() {
    let listing = synthetic(12_000);
    let first = snapshot_page(&listing, 1, None, None, PAGE_BUDGET_BYTES).unwrap();
    let cursor = first.next_cursor.unwrap();

    let stale = snapshot_page(&listing, 2, None, Some(&cursor), PAGE_BUDGET_BYTES).unwrap_err();
    assert_eq!(stale.code(), REVISION_CHANGED);
    assert!(stale.retryable());

    let old_revision = snapshot_page(&listing, 2, Some(1), None, PAGE_BUDGET_BYTES).unwrap_err();
    assert_eq!(old_revision.code(), REVISION_CHANGED);
    assert!(old_revision.retryable());

    for forged in [
        "c1",
        "r1",
        "r1.o",
        "r1.o0",
        "r1.o999999",
        "r+1.o2",
        "r1.o2x",
    ] {
        let refused =
            snapshot_page(&listing, 1, None, Some(forged), PAGE_BUDGET_BYTES).unwrap_err();
        assert_eq!(refused.code(), INVALID_CURSOR, "{forged}");
        assert!(!refused.retryable());
    }
}

#[test]
fn an_empty_listing_is_one_empty_page() {
    let page: SnapshotPage =
        snapshot_page(&Listing::default(), 1, None, None, PAGE_BUDGET_BYTES).unwrap();
    assert!(page.entries.is_empty());
    assert_eq!(page.next_cursor, None);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tree_snapshot_lists_the_mapped_folder() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    library(root.path(), outside.path());
    let mut harness = active(data.path()).await;

    let unmapped = harness.request(TREE_SNAPSHOT, empty()).await.unwrap_err();
    assert_eq!(unmapped.code(), ROOT_NOT_SET);

    map(&mut harness, root.path()).await;
    let page = harness.request(TREE_SNAPSHOT, empty()).await.unwrap();
    let want: Vec<_> = library_listing()
        .into_iter()
        .map(|(depth, name, kind)| (depth, name.to_owned(), kind.to_owned()))
        .collect();
    assert_eq!(rows(&page["entries"]), want);
    assert_eq!(page["nextCursor"], json!(null));
    assert_eq!(page["truncated"], json!(false));
    assert_eq!(page["diagnostics"], json!([]));

    // The listing is built once and keeps its revision.
    let revision = page["revision"].as_u64().unwrap();
    let again = harness
        .request(TREE_SNAPSHOT, json!({ "revision": revision }))
        .await
        .unwrap();
    assert_eq!(again, page);

    let stale = harness
        .request(TREE_SNAPSHOT, json!({ "revision": revision + 1 }))
        .await
        .unwrap_err();
    assert_eq!(stale.code(), REVISION_CHANGED);
    assert!(stale.retryable());

    harness.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mapping_another_folder_makes_an_old_cursor_stale() {
    let data = tempfile::tempdir().unwrap();
    let first = tempfile::tempdir().unwrap();
    let second = tempfile::tempdir().unwrap();
    // Enough long names for more than one page.
    for index in 0..4_000 {
        fs::write(
            first
                .path()
                .join(format!("{index:04}-{}.md", "n".repeat(60))),
            "x",
        )
        .unwrap();
    }
    fs::write(second.path().join("only.md"), "x").unwrap();
    let mut harness = active(data.path()).await;
    map(&mut harness, first.path()).await;

    let page = harness.request(TREE_SNAPSHOT, empty()).await.unwrap();
    let cursor = page["nextCursor"].as_str().unwrap().to_owned();
    let next = harness
        .request(TREE_SNAPSHOT, json!({ "cursor": cursor }))
        .await
        .unwrap();
    assert_eq!(next["revision"], page["revision"]);

    map(&mut harness, second.path()).await;
    let stale = harness
        .request(TREE_SNAPSHOT, json!({ "cursor": cursor }))
        .await
        .unwrap_err();
    assert_eq!(stale.code(), REVISION_CHANGED);
    assert!(stale.retryable());

    let fresh = harness.request(TREE_SNAPSHOT, empty()).await.unwrap();
    assert_eq!(
        rows(&fresh["entries"]),
        [(0, "only.md".into(), "markdown".into())]
    );
    assert!(fresh["revision"].as_u64().unwrap() > page["revision"].as_u64().unwrap());

    harness.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_missing_root_is_unavailable_and_retryable() {
    let data = tempfile::tempdir().unwrap();
    let parent = tempfile::tempdir().unwrap();
    let root = parent.path().join("library");
    fs::create_dir(&root).unwrap();
    let mut harness = active(data.path()).await;
    map(&mut harness, &root).await;
    fs::remove_dir(&root).unwrap();

    let missing = harness.request(TREE_SNAPSHOT, empty()).await.unwrap_err();

    assert_eq!(missing.code(), ROOT_UNAVAILABLE);
    assert!(missing.retryable());
    harness.shutdown().await.unwrap();
}
