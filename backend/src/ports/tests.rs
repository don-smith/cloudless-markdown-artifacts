//! The pure parts of the Port Contract: tree pages and folder names.

use super::*;
use crate::index::{Diagnostic, FileMeta, TreeEntry};

fn listing() -> Listing {
    let mut listing = Listing::default();
    for (depth, name, kind) in [
        (0, "a", Kind::Folder),
        (1, "b", Kind::Folder),
        (2, "deep.md", Kind::Markdown),
        (1, "x.png", Kind::Image),
        (0, "top.txt", Kind::Text),
    ] {
        listing.entries.push(TreeEntry {
            depth,
            name: name.to_owned(),
            kind,
        });
    }
    for (path, kind, size) in [
        ("a/b/deep.md", Kind::Markdown, 4),
        ("a/x.png", Kind::Image, 8),
        ("top.txt", Kind::Text, 3),
    ] {
        listing.files.insert(
            path.to_owned(),
            FileMeta {
                kind,
                size,
                mtime: 0,
            },
        );
    }
    listing.diagnostics.push(Diagnostic {
        code: "markdown-artifacts.skipped_entries".to_owned(),
        message: None,
    });
    listing
}

fn paths_of(page: &TreePage) -> Vec<&str> {
    page.entries.iter().map(|item| item.path.as_str()).collect()
}

#[test]
fn a_page_gives_every_entry_its_full_path_and_files_their_size() {
    let page = tree_page(&listing(), 3, None, 0, 100, usize::MAX).unwrap();
    assert_eq!(
        paths_of(&page),
        ["a", "a/b", "a/b/deep.md", "a/x.png", "top.txt"]
    );
    let sizes: Vec<_> = page.entries.iter().map(|item| item.size).collect();
    assert_eq!(sizes, [None, None, Some(4), Some(8), Some(3)]);
    assert_eq!(page.next_offset, None);
    assert_eq!(page.revision, 3);
    assert_eq!(page.diagnostics.len(), 1);
}

#[test]
fn a_later_page_keeps_the_parent_folders_of_its_first_entry() {
    let listing = listing();
    let first = tree_page(&listing, 1, Some(1), 0, 2, usize::MAX).unwrap();
    assert_eq!(paths_of(&first), ["a", "a/b"]);
    assert_eq!(first.next_offset, Some(2));
    let second = tree_page(&listing, 1, Some(1), 2, 2, usize::MAX).unwrap();
    assert_eq!(paths_of(&second), ["a/b/deep.md", "a/x.png"]);
    let third = tree_page(&listing, 1, Some(1), 4, 2, usize::MAX).unwrap();
    assert_eq!(paths_of(&third), ["top.txt"]);
    assert_eq!(third.next_offset, None);
}

#[test]
fn a_page_stops_at_its_byte_budget_but_always_holds_one_entry() {
    let page = tree_page(&listing(), 1, None, 0, 100, 1).unwrap();
    assert_eq!(paths_of(&page), ["a"]);
    assert_eq!(page.next_offset, Some(1));
}

#[test]
fn a_stale_revision_or_an_offset_past_the_end_is_refused() {
    let error = tree_page(&listing(), 2, Some(1), 0, 100, usize::MAX).unwrap_err();
    assert_eq!(error.code(), index::REVISION_CHANGED);
    assert!(error.retryable());
    let error = tree_page(&listing(), 2, None, 5, 100, usize::MAX).unwrap_err();
    assert_eq!(error.code(), read::INVALID_OFFSET);
    let empty = tree_page(&Listing::default(), 1, None, 0, 100, usize::MAX).unwrap();
    assert!(empty.entries.is_empty());
    assert_eq!(empty.next_offset, None);
}

#[test]
fn a_folder_is_named_by_its_last_segment() {
    assert_eq!(folder_name("/home/ana/notes"), "notes");
    assert_eq!(folder_name("/"), "/");
}

#[test]
fn the_guide_states_the_enforced_limits() {
    let guide = guide();
    assert!(guide.starts_with("# Markdown Artifacts guide"));
    assert!(!guide.contains('{'), "every placeholder is filled");
    assert!(guide.len() < 32 * 1024);
    assert_eq!(ASSET_PAGE_BYTES % 3, 0);
    assert_eq!(ASSET_PAGE_BYTES / 3 * 4, 98_304);
}
