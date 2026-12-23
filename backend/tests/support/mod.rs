//! Shared harness setup and the fixture library, built in real temporary directories.
#![allow(dead_code, reason = "each test crate uses part of this module")]

use std::fs;
use std::path::{Path, PathBuf};

use cloudless_generated_package_backend::router;
use cloudless_package_sdk::testing::{Harness, HarnessBuilder, ScriptedCapability};
use serde_json::{Value, json};

pub fn empty() -> Value {
    json!({})
}

/// A harness on `data`, not yet activated, speaking process 1.1 so subscriptions can be
/// confirmed.
pub async fn start(data: &Path) -> Harness {
    HarnessBuilder::new(router().into_backend())
        .package_identity("team.cloudless.markdown-artifacts")
        .process_minor(1)
        .data_directory(data)
        .start()
        .await
}

/// The Semantic Capability that serves story pages.
pub const CONTENT_VIEWS: &str = "cloudless.content-views";

/// A scripted content-views double that answers `open` with a fresh view and `close` with
/// whether that view was open.
pub fn content_views() -> ScriptedCapability {
    let state = std::sync::Arc::new(std::sync::Mutex::new((
        0u32,
        std::collections::BTreeSet::<String>::new(),
    )));
    ScriptedCapability::new().calls(move |method, payload| {
        let mut state = state.lock().unwrap();
        match method {
            "open" => {
                state.0 += 1;
                let view = format!("{:032x}", state.0);
                state.1.insert(view.clone());
                Ok(json!({
                    "view": view,
                    "url": format!(
                        "cloudless-content://localhost/{view}/{}",
                        payload["entry"].as_str().unwrap()
                    ),
                }))
            }
            "close" => Ok(json!({ "closed": state.1.remove(payload["view"].as_str().unwrap()) })),
            other => panic!("unexpected method {other}"),
        }
    })
}

/// An activated harness on `data` that is granted `cloudless.content-views`, answered by
/// [`content_views`].
pub async fn active_with_stories(data: &Path) -> Harness {
    let mut harness = HarnessBuilder::new(router().into_backend())
        .package_identity("team.cloudless.markdown-artifacts")
        .process_minor(1)
        .data_directory(data)
        .capability(CONTENT_VIEWS, content_views())
        .start()
        .await;
    harness.activate().await.unwrap();
    harness
}

/// An activated harness on `data`.
pub async fn active(data: &Path) -> Harness {
    let mut harness = start(data).await;
    harness.activate().await.unwrap();
    harness
}

fn write(path: &Path, bytes: &[u8]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, bytes).unwrap();
}

/// The fixture library under `root`, and a file outside it that a symlink inside points to.
///
/// - nested folders, folders that sort naturally (`a2` before `a10`), and files that do too;
/// - one file of each listed kind, a binary file and a file with an unlisted extension;
/// - a `.gitignore` that ignores a folder and a pattern, and a `.git` folder;
/// - a hidden folder, which is listed;
/// - an empty folder, which is not;
/// - a symlink to a Markdown file outside the root, which is not followed.
pub fn library(root: &Path, outside: &Path) {
    write(&root.join("README.md"), b"# Library\n");
    write(&root.join("a10/note.md"), b"ten\n");
    write(&root.join("a2/note.md"), b"two\n");
    write(&root.join("guides/a10.md"), b"ten\n");
    write(&root.join("guides/a2.md"), b"two\n");
    write(&root.join("guides/Alpha.markdown"), b"alpha\n");
    write(&root.join("guides/deep/inner/leaf.md"), b"leaf\n");
    write(&root.join("story.html"), b"<p>story</p>\n");
    write(&root.join("old.htm"), b"<p>old</p>\n");
    write(&root.join("data.json"), b"{}\n");
    write(&root.join("notes.txt"), b"notes\n");
    write(&root.join("images/diagram.png"), b"\x89PNG\r\n\x1a\n");
    write(&root.join("images/logo.svg"), b"<svg/>\n");
    write(&root.join("binary.bin"), &[0, 159, 146, 150, 0, 1]);
    write(&root.join("archive.zip"), b"PK\x03\x04");
    write(&root.join(".gitignore"), b"ignored/\n*.log\n");
    write(&root.join("ignored/secret.md"), b"ignored\n");
    write(&root.join("debug.log"), b"ignored by pattern\n");
    write(&root.join(".git/HEAD"), b"ref: refs/heads/main\n");
    write(&root.join(".git/notes.md"), b"never listed\n");
    write(
        &root.join(".hidden/visible.md"),
        b"hidden folders are listed\n",
    );
    fs::create_dir_all(root.join("empty")).unwrap();
    write(&outside.join("elsewhere.md"), b"outside\n");
    std::os::unix::fs::symlink(outside.join("elsewhere.md"), root.join("linked.md")).unwrap();
}

/// The fixture library's listing, as `(depth, name, kind)`.
pub fn library_listing() -> Vec<(u32, &'static str, &'static str)> {
    vec![
        (0, ".hidden", "folder"),
        (1, "visible.md", "markdown"),
        (0, "a2", "folder"),
        (1, "note.md", "markdown"),
        (0, "a10", "folder"),
        (1, "note.md", "markdown"),
        (0, "guides", "folder"),
        (1, "deep", "folder"),
        (2, "inner", "folder"),
        (3, "leaf.md", "markdown"),
        (1, "a2.md", "markdown"),
        (1, "a10.md", "markdown"),
        (1, "Alpha.markdown", "markdown"),
        (0, "images", "folder"),
        (1, "diagram.png", "image"),
        (1, "logo.svg", "image"),
        (0, "data.json", "text"),
        (0, "notes.txt", "text"),
        (0, "old.htm", "html"),
        (0, "README.md", "markdown"),
        (0, "story.html", "html"),
    ]
}

/// Every entry under `root`, without following symlinks, with its kind, size and modified time.
/// Folders are included, so a created, removed or touched folder shows.
pub fn snapshot_of(root: &Path) -> Vec<(PathBuf, String, u64, std::time::SystemTime)> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(folder) = stack.pop() {
        let metadata = fs::symlink_metadata(&folder).unwrap();
        out.push((
            folder.clone(),
            "dir".into(),
            0,
            metadata.modified().unwrap(),
        ));
        for entry in fs::read_dir(&folder).unwrap() {
            let entry = entry.unwrap();
            let metadata = fs::symlink_metadata(entry.path()).unwrap();
            if metadata.is_dir() {
                stack.push(entry.path());
            } else {
                let kind = if metadata.is_symlink() {
                    "link"
                } else {
                    "file"
                };
                out.push((
                    entry.path(),
                    kind.into(),
                    metadata.len(),
                    metadata.modified().unwrap(),
                ));
            }
        }
    }
    out.sort();
    out
}

/// The `(depth, name, kind)` rows of tree entries.
pub fn rows(entries: &Value) -> Vec<(u32, String, String)> {
    entries
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| {
            (
                u32::try_from(entry["depth"].as_u64().unwrap()).unwrap(),
                entry["name"].as_str().unwrap().to_owned(),
                entry["kind"].as_str().unwrap().to_owned(),
            )
        })
        .collect()
}

/// Maps `root` and returns the `root.set` answer.
pub async fn map(harness: &mut Harness, root: &Path) -> Value {
    harness
        .request(
            cloudless_generated_package_backend::ROOT_SET,
            json!({ "path": root.to_str().unwrap() }),
        )
        .await
        .unwrap()
}
