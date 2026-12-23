//! HTML story pages: staging a story and the files it references into the Package Data
//! Directory, injecting the bridge, the view limits, pruning, and `story.open` / `story.close`
//! against the SDK's scripted `cloudless.content-views` double.

mod support;

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime};

use cloudless_generated_package_backend::story::{
    self, BRIDGE, BRIDGE_PATH, BRIDGE_TAG, KEEP_STAGED, Limits, STORIES_DIRECTORY,
};
use cloudless_generated_package_backend::{
    NOT_FOUND, OUTSIDE_ROOT, ROOT_NOT_SET, STORY_CLOSE, STORY_OPEN, STORY_UNAVAILABLE, router,
};
use cloudless_package_sdk::testing::{Harness, HarnessBuilder, ScriptedCapability};
use cloudless_package_sdk::{BackendError, CancellationToken};
use serde_json::{Value, json};
use support::{content_views, map, snapshot_of};

fn write(path: &Path, bytes: &[u8]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, bytes).unwrap();
}

fn sha256(bytes: &[u8]) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

const STORY: &str = r#"<!doctype html>
<html lang="en">
<HEAD>
  <meta charset="utf-8">
  <link rel="stylesheet" href="story.css">
  <link rel="stylesheet" href='./theme/dark.css#x'>
  <script src=story.js></script>
  <script>var s = '<img src="inscript.png">';</script>
  <style>body { background: url(style.png); } /* <img src="instyle.png"> */</style>
</HEAD>
<body>
  <!-- <img src="commented.png"> -->
  <img src="images/pixel.png" alt="">
  <img src="images/pixel.png" alt="again">
  <img src="images/Upper.PNG">
  <img src="images/photo.jpeg">
  <img src="images/a%20b.png">
  <img src="../outside.png">
  <img src="images/../images/pixel.png">
  <img src="/absolute.png">
  <img src="https://example.com/remote.png">
  <script src="//cdn.example.com/lib.js"></script>
  <img src="data:image/png;base64,AAAA">
  <img src="missing.png">
  <img src="escape.png">
  <img src="query.png?x=1">
  <img src="images%2fpixel.png">
  <img src="__ma-bridge.js">
  <a href="next.md">next</a>
  <a href="../README.md#top">up</a>
</body>
</html>
"#;

/// A mapped folder with one story, `guides/Story.html`, the files it references, and a file
/// outside the folder that a symlink inside points to.
fn story_library(root: &Path, outside: &Path) {
    write(&root.join("README.md"), b"# Library\n");
    write(&root.join("guides/Story.html"), STORY.as_bytes());
    write(&root.join("guides/story.css"), b"body { color: red; }\n");
    write(
        &root.join("guides/theme/dark.css"),
        b"body { color: white; }\n",
    );
    write(&root.join("guides/story.js"), b"console.log('story');\n");
    write(&root.join("guides/inscript.png"), b"\x89PNG in script\n");
    write(&root.join("guides/instyle.png"), b"\x89PNG in style\n");
    write(&root.join("guides/commented.png"), b"\x89PNG commented\n");
    write(&root.join("guides/images/pixel.png"), b"\x89PNG pixel\n");
    write(&root.join("guides/images/Upper.PNG"), b"\x89PNG upper\n");
    write(
        &root.join("guides/images/photo.jpeg"),
        b"\xff\xd8\xff jpeg\n",
    );
    write(&root.join("guides/images/a b.png"), b"\x89PNG spaced\n");
    write(&root.join("guides/query.png"), b"\x89PNG query\n");
    write(&root.join("guides/__ma-bridge.js"), b"alert('authored');\n");
    write(&root.join("outside.png"), b"\x89PNG one up\n");
    write(&root.join("absolute.png"), b"\x89PNG absolute\n");
    write(&root.join("guides/next.md"), b"# Next\n");
    write(&outside.join("escape.png"), b"\x89PNG outside the root\n");
    std::os::unix::fs::symlink(outside.join("escape.png"), root.join("guides/escape.png")).unwrap();
}

fn stage(root: &Path, data: &Path, path: &str, limits: &Limits) -> story::Staged {
    let root = root.canonicalize().unwrap();
    story::stage(&root, path, data, limits, &CancellationToken::new()).unwrap()
}

fn stage_error(root: &Path, data: &Path, path: &str, limits: &Limits) -> BackendError {
    let root = root.canonicalize().unwrap();
    story::stage(&root, path, data, limits, &CancellationToken::new()).unwrap_err()
}

fn content_paths(staged: &story::Staged) -> BTreeSet<String> {
    staged.files.iter().map(|file| file.path.clone()).collect()
}

#[test]
fn staging_collects_the_story_and_the_relative_files_it_references() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    story_library(root.path(), outside.path());

    let staged = stage(root.path(), data.path(), "guides/Story.html", &Limits::HOST);

    assert_eq!(staged.entry, "Story.html");
    assert_eq!(
        content_paths(&staged),
        [
            "Story.html",
            BRIDGE_PATH,
            "story.css",
            "theme/dark.css",
            "story.js",
            "images/pixel.png",
            "images/a b.png",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect::<BTreeSet<_>>(),
        "only relative CSS, JS and image references inside the story's folder; no `..`, \
         absolute, scheme, query, encoded slash, uppercase or unlisted extension, missing file, \
         symlink out of the root, comment, script or style text, or the bridge's own name",
    );

    let folder = data.path().join(STORIES_DIRECTORY).join(&staged.name);
    for file in &staged.files {
        let bytes = fs::read(data.path().join(&file.source)).unwrap();
        assert_eq!(
            file.source,
            format!("{STORIES_DIRECTORY}/{}/{}", staged.name, file.path),
            "each source is the content path inside the staged folder",
        );
        assert_eq!(file.size, bytes.len() as u64);
        assert_eq!(file.sha256, sha256(&bytes));
    }
    assert_eq!(
        fs::read(folder.join("images/pixel.png")).unwrap(),
        b"\x89PNG pixel\n"
    );
    assert_eq!(
        fs::read(folder.join("theme/dark.css")).unwrap(),
        b"body { color: white; }\n"
    );
    assert_eq!(fs::read(folder.join(BRIDGE_PATH)).unwrap(), BRIDGE);
    assert!(!folder.join("escape.png").exists());
}

#[test]
fn the_bridge_is_injected_exactly_once() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    story_library(root.path(), outside.path());

    let staged = stage(root.path(), data.path(), "guides/Story.html", &Limits::HOST);
    let html = fs::read_to_string(
        data.path()
            .join(STORIES_DIRECTORY)
            .join(&staged.name)
            .join("Story.html"),
    )
    .unwrap();
    assert_eq!(html.matches(BRIDGE_TAG).count(), 1);
    assert!(
        html.contains(&format!("<HEAD>{BRIDGE_TAG}")),
        "first thing in the head"
    );
    // Everything else is the author's bytes.
    assert_eq!(html.replacen(BRIDGE_TAG, "", 1), STORY);

    // Staging again does not add a second tag.
    let again = stage(root.path(), data.path(), "guides/Story.html", &Limits::HOST);
    assert_eq!(again.name, staged.name);
    let html = fs::read_to_string(
        data.path()
            .join(STORIES_DIRECTORY)
            .join(&again.name)
            .join("Story.html"),
    )
    .unwrap();
    assert_eq!(html.matches(BRIDGE_TAG).count(), 1);

    for (input, expected) in [
        (
            "<html><body>x</body></html>",
            format!("<html>{BRIDGE_TAG}<body>x</body></html>"),
        ),
        (
            "<!DOCTYPE html><p>x</p>",
            format!("<!DOCTYPE html>{BRIDGE_TAG}<p>x</p>"),
        ),
        ("<p>x</p>", format!("{BRIDGE_TAG}<p>x</p>")),
        (
            "<!-- <head> --><head data-x='>'><title>t</title></head>",
            format!("<!-- <head> --><head data-x='>'>{BRIDGE_TAG}<title>t</title></head>"),
        ),
        (
            "<header>no</header><p>x</p>",
            format!("{BRIDGE_TAG}<header>no</header><p>x</p>"),
        ),
        // An author who already names the bridge gets no second copy.
        (
            &*format!("<head>{BRIDGE_TAG}</head>"),
            format!("<head>{BRIDGE_TAG}</head>"),
        ),
    ] {
        let injected = String::from_utf8(story::inject_bridge(input.as_bytes())).unwrap();
        assert_eq!(injected, expected, "{input}");
        assert_eq!(injected.matches(BRIDGE_TAG).count(), 1);
    }
}

#[test]
fn an_unsafe_story_file_name_gets_a_safe_entry_name() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    write(
        &root.path().join("a%2e.html"),
        b"<link href=\"s.css\" rel=stylesheet>",
    );
    write(&root.path().join("s.css"), b"p{}\n");
    write(&root.path().join("old.htm"), b"<p>old</p>");
    write(&root.path().join("UPPER.HTML"), b"<p>upper</p>");

    let staged = stage(root.path(), data.path(), "a%2e.html", &Limits::HOST);
    assert_eq!(staged.entry, story::FALLBACK_ENTRY);
    assert!(content_paths(&staged).contains("s.css"));
    assert_eq!(
        stage(root.path(), data.path(), "old.htm", &Limits::HOST).entry,
        story::FALLBACK_ENTRY
    );
    assert_eq!(
        stage(root.path(), data.path(), "UPPER.HTML", &Limits::HOST).entry,
        story::FALLBACK_ENTRY
    );
}

#[test]
fn asset_references_resolve_only_down_the_story_folder() {
    for (reference, expected) in [
        ("story.css", Some("story.css")),
        ("./a/b.js", Some("a/b.js")),
        ("a/./b.png#frag", Some("a/b.png")),
        ("  images/x.webp ", Some("images/x.webp")),
        ("caf%C3%A9.gif", Some("café.gif")),
        ("x.jpg", Some("x.jpg")),
        ("../x.css", None),
        ("a/../x.css", None),
        ("%2e%2e/x.css", None),
        ("/x.css", None),
        ("//host/x.css", None),
        ("https://host/x.css", None),
        ("file:x.css", None),
        ("javascript:x.js", None),
        ("x.css?v=1", None),
        ("a%2fb.css", None),
        ("a%5cb.css", None),
        ("a\\b.css", None),
        ("bad%00.css", None),
        ("bad%E0%A4%A.css", None),
        ("page%25.css", None),
        ("x.CSS", None),
        ("x.jpeg", None),
        ("x.bmp", None),
        ("x.svg", None),
        ("x.html", None),
        ("x.md", None),
        ("", None),
        ("#only", None),
        ("a//b.css", None),
    ] {
        assert_eq!(
            story::asset_path(reference).as_deref(),
            expected,
            "{reference:?}"
        );
    }
    let long = format!("{}.css", "a".repeat(125));
    assert_eq!(story::asset_path(&long), None, "over 128 bytes");
    let fits = format!("{}.css", "a".repeat(124));
    assert_eq!(story::asset_path(&fits).as_deref(), Some(&*fits));
}

#[test]
fn the_staged_folder_name_follows_the_path_and_the_modified_time() {
    let at = SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
    let name = story::staging_name("guides/Story.html", at);
    assert_eq!(name.len(), 64);
    assert!(
        name.bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    );
    assert_eq!(story::staging_name("guides/Story.html", at), name);
    assert_ne!(
        story::staging_name("guides/Story.html", at + Duration::from_nanos(1)),
        name
    );
    assert_ne!(story::staging_name("guides/Other.html", at), name);
    // The separator keeps a path and a time from running together.
    assert_ne!(
        story::staging_name("a1", SystemTime::UNIX_EPOCH + Duration::from_secs(2)),
        story::staging_name("a", SystemTime::UNIX_EPOCH + Duration::from_secs(12)),
    );
}

#[test]
fn staging_keeps_within_the_view_limits() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let html = b"<link href=a.css><script src=b.js></script><img src=big.png><img src=c.png><img src=d.png>";
    write(&root.path().join("s.html"), html);
    write(&root.path().join("a.css"), &[b'a'; 10]);
    write(&root.path().join("b.js"), &[b'b'; 10]);
    write(&root.path().join("big.png"), &[b'p'; 100_000]);
    write(&root.path().join("c.png"), &[b'c'; 10]);
    write(&root.path().join("d.png"), &[b'd'; 10]);
    let bridge = BRIDGE.len() as u64;
    let staged_html = (html.len() + BRIDGE_TAG.len()) as u64;

    // A file over the per-file limit is left out; the others fit.
    let staged = stage(
        root.path(),
        data.path(),
        "s.html",
        &Limits {
            files: 1_000,
            total_bytes: 1 << 20,
            file_bytes: bridge.max(staged_html).max(50_000),
        },
    );
    assert_eq!(
        content_paths(&staged),
        ["s.html", BRIDGE_PATH, "a.css", "b.js", "c.png", "d.png"]
            .into_iter()
            .map(str::to_owned)
            .collect()
    );

    // The file count counts the story and the bridge, in reference order.
    let staged = stage(
        root.path(),
        data.path(),
        "s.html",
        &Limits {
            files: 4,
            total_bytes: 1 << 20,
            file_bytes: 1 << 20,
        },
    );
    assert_eq!(
        content_paths(&staged),
        ["s.html", BRIDGE_PATH, "a.css", "b.js"]
            .into_iter()
            .map(str::to_owned)
            .collect()
    );

    // The total: the story, the bridge and the first two assets fit; the rest would not.
    let staged = stage(
        root.path(),
        data.path(),
        "s.html",
        &Limits {
            files: 1_000,
            total_bytes: staged_html + bridge + 25,
            file_bytes: 1 << 20,
        },
    );
    assert_eq!(
        content_paths(&staged),
        ["s.html", BRIDGE_PATH, "a.css", "b.js"]
            .into_iter()
            .map(str::to_owned)
            .collect()
    );
    let total: u64 = staged.files.iter().map(|file| file.size).sum();
    assert!(total <= staged_html + bridge + 25);

    // The story itself over a limit cannot open.
    let error = stage_error(
        root.path(),
        data.path(),
        "s.html",
        &Limits {
            files: 1_000,
            total_bytes: 1 << 20,
            file_bytes: 10,
        },
    );
    assert_eq!(error.code(), STORY_UNAVAILABLE);
    assert!(!error.retryable());
    assert_eq!(error.details()["reason"], "too_large");

    assert_eq!(Limits::HOST.files, 1_000);
    assert_eq!(Limits::HOST.total_bytes, 64 * 1024 * 1024);
    assert_eq!(Limits::HOST.file_bytes, 16 * 1024 * 1024);
}

#[test]
fn staging_refuses_what_is_not_a_story_in_the_folder() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    story_library(root.path(), outside.path());
    write(&outside.path().join("away.html"), b"<p>away</p>");
    std::os::unix::fs::symlink(
        outside.path().join("away.html"),
        root.path().join("away.html"),
    )
    .unwrap();

    let error = stage_error(root.path(), data.path(), "README.md", &Limits::HOST);
    assert_eq!(
        (error.code(), error.details()["reason"].clone()),
        (STORY_UNAVAILABLE, json!("not_html"))
    );
    assert_eq!(
        stage_error(root.path(), data.path(), "nope.html", &Limits::HOST).code(),
        NOT_FOUND
    );
    assert_eq!(
        stage_error(root.path(), data.path(), "away.html", &Limits::HOST).code(),
        OUTSIDE_ROOT
    );
    assert_eq!(
        stage_error(root.path(), data.path(), "../x.html", &Limits::HOST).code(),
        OUTSIDE_ROOT
    );
    assert!(!data.path().join(STORIES_DIRECTORY).exists());
}

#[test]
fn pruning_keeps_open_folders_and_the_most_recent_others() {
    let base = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000);
    let folders: Vec<(String, SystemTime)> = (0..12)
        .map(|index| (format!("{index:064x}"), base + Duration::from_secs(index)))
        .collect();
    let open: BTreeSet<String> = [format!("{:064x}", 0), format!("{:064x}", 11)].into();

    let removed: BTreeSet<String> = story::prune_plan(&folders, &open, KEEP_STAGED)
        .into_iter()
        .collect();
    // Not open: 1..=10, ten folders. The eight most recent, 3..=10, stay.
    assert_eq!(
        removed,
        [1, 2]
            .into_iter()
            .map(|index| format!("{index:064x}"))
            .collect()
    );
    assert!(story::prune_plan(&folders[..5], &BTreeSet::new(), KEEP_STAGED).is_empty());
    assert_eq!(KEEP_STAGED, 8);
}

#[test]
fn pruning_removes_only_staged_folders() {
    let data = tempfile::tempdir().unwrap();
    let stories = data.path().join(STORIES_DIRECTORY);
    let mut names = Vec::new();
    for index in 0..10u8 {
        let name = format!("{index:064x}");
        write(&stories.join(&name).join("s.html"), b"<p>x</p>");
        names.push(name);
        std::thread::sleep(Duration::from_millis(5));
    }
    write(&stories.join("not-a-staged-folder/keep.txt"), b"keep");
    write(&data.path().join("root.json"), b"{}");
    let open: BTreeSet<String> = [names[0].clone()].into();

    story::prune(data.path(), &open, 2).unwrap();

    let left: BTreeSet<String> = fs::read_dir(&stories)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    assert_eq!(
        left,
        [
            names[0].clone(),
            names[8].clone(),
            names[9].clone(),
            "not-a-staged-folder".to_owned()
        ]
        .into()
    );
    assert!(data.path().join("root.json").exists());
    // No stories folder yet is not a failure.
    story::prune(tempfile::tempdir().unwrap().path(), &BTreeSet::new(), 8).unwrap();
}

async fn start_harness(data: &Path, views: Option<&ScriptedCapability>) -> Harness {
    let mut builder = HarnessBuilder::new(router().into_backend())
        .package_identity("team.cloudless.markdown-artifacts")
        .process_minor(1)
        .data_directory(data);
    if let Some(views) = views {
        builder = builder.capability(support::CONTENT_VIEWS, views.clone());
    }
    let mut harness = builder.start().await;
    harness.activate().await.unwrap();
    harness
}

fn staged_folders(data: &Path) -> BTreeSet<String> {
    match fs::read_dir(data.join(STORIES_DIRECTORY)) {
        Ok(entries) => entries
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect(),
        Err(_) => BTreeSet::new(),
    }
}

#[tokio::test]
async fn story_open_stages_and_opens_a_content_view() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    story_library(root.path(), outside.path());
    std::thread::sleep(Duration::from_millis(20));
    let before = snapshot_of(root.path());
    let views = content_views();
    let mut harness = start_harness(data.path(), Some(&views)).await;
    map(&mut harness, root.path()).await;

    let opened = harness
        .request(STORY_OPEN, json!({ "path": "guides/Story.html" }))
        .await
        .unwrap();
    let view = opened["view"].as_str().unwrap().to_owned();
    assert_eq!(
        opened,
        json!({ "view": view, "url": format!("cloudless-content://localhost/{view}/Story.html") })
    );

    let calls = views.recorded_calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].method, "open");
    let payload = &calls[0].payload;
    assert_eq!(payload["entry"], "Story.html");
    let files: BTreeMap<String, Value> = payload["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|file| (file["path"].as_str().unwrap().to_owned(), file.clone()))
        .collect();
    assert!(files.contains_key("Story.html"));
    assert!(files.contains_key(BRIDGE_PATH));
    assert!(files.contains_key("images/pixel.png"));
    for (path, file) in &files {
        let source = file["source"]["path"].as_str().unwrap();
        assert_eq!(file["source"]["kind"], "file");
        assert!(source.starts_with(&format!("{STORIES_DIRECTORY}/")));
        assert!(source.ends_with(&format!("/{path}")));
        let bytes = fs::read(data.path().join(source)).unwrap();
        assert_eq!(file["size"], bytes.len());
        assert_eq!(file["sha256"], sha256(&bytes));
        assert_eq!(
            file.as_object().unwrap().len(),
            4,
            "exactly path, sha256, size, source"
        );
    }

    harness
        .request(STORY_CLOSE, json!({ "view": view }))
        .await
        .unwrap();
    let calls = views.recorded_calls();
    assert_eq!(calls[1].method, "close");
    assert_eq!(calls[1].payload, json!({ "view": view }));
    // Closing again is not an error.
    harness
        .request(STORY_CLOSE, json!({ "view": view }))
        .await
        .unwrap();

    assert_eq!(
        snapshot_of(root.path()),
        before,
        "staging never writes to the mapped folder"
    );
    harness.dispose().await.unwrap();
}

#[tokio::test]
async fn story_open_prunes_old_staged_copies() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    for index in 0..12 {
        write(&root.path().join(format!("s{index}.html")), b"<p>story</p>");
    }
    let views = content_views();
    let mut harness = start_harness(data.path(), Some(&views)).await;
    map(&mut harness, root.path()).await;

    // The first story stays open; the others are opened and closed in turn.
    let first = harness
        .request(STORY_OPEN, json!({ "path": "s0.html" }))
        .await
        .unwrap();
    for index in 1..12 {
        let opened = harness
            .request(STORY_OPEN, json!({ "path": format!("s{index}.html") }))
            .await
            .unwrap();
        harness
            .request(STORY_CLOSE, json!({ "view": opened["view"] }))
            .await
            .unwrap();
        std::thread::sleep(Duration::from_millis(5));
    }
    let folders = staged_folders(data.path());
    assert_eq!(
        folders.len(),
        KEEP_STAGED + 1,
        "the open story and the 8 most recent others"
    );
    let open_name = story::staging_name(
        "s0.html",
        fs::metadata(root.path().join("s0.html"))
            .unwrap()
            .modified()
            .unwrap(),
    );
    assert!(folders.contains(&open_name));
    for index in 1..4 {
        let name = story::staging_name(
            &format!("s{index}.html"),
            fs::metadata(root.path().join(format!("s{index}.html")))
                .unwrap()
                .modified()
                .unwrap(),
        );
        assert!(!folders.contains(&name), "s{index} was pruned");
    }

    // Once closed, the first story is pruned like the rest.
    harness
        .request(STORY_CLOSE, json!({ "view": first["view"] }))
        .await
        .unwrap();
    let folders = staged_folders(data.path());
    assert_eq!(folders.len(), KEEP_STAGED);
    assert!(!folders.contains(&open_name));
    harness.dispose().await.unwrap();
}

#[tokio::test]
async fn story_open_reports_each_failure() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    story_library(root.path(), outside.path());

    // Without a mapped folder.
    let views = content_views();
    let mut harness = start_harness(data.path(), Some(&views)).await;
    let error = harness
        .request(STORY_OPEN, json!({ "path": "guides/Story.html" }))
        .await
        .unwrap_err();
    assert_eq!(error.code(), ROOT_NOT_SET);

    map(&mut harness, root.path()).await;
    let error = harness
        .request(STORY_OPEN, json!({ "path": "README.md" }))
        .await
        .unwrap_err();
    assert_eq!(error.code(), STORY_UNAVAILABLE);
    assert_eq!(error.details()["reason"], "not_html");
    let error = harness
        .request(STORY_OPEN, json!({ "path": "guides/../README.md" }))
        .await
        .unwrap_err();
    assert_eq!(error.code(), OUTSIDE_ROOT);
    harness.dispose().await.unwrap();

    // The Host refuses the view.
    let refusing = ScriptedCapability::new().calls(|_, _| {
        Err(BackendError::new(
            "unsupported_media_type",
            false,
            json!({}),
        ))
    });
    let mut harness = harness_with(data.path(), &refusing).await;
    map(&mut harness, root.path()).await;
    let error = harness
        .request(STORY_OPEN, json!({ "path": "guides/Story.html" }))
        .await
        .unwrap_err();
    assert_eq!(error.code(), STORY_UNAVAILABLE);
    assert!(!error.retryable());
    assert_eq!(error.details()["reason"], "unsupported_media_type");
    harness.dispose().await.unwrap();

    // Without the capability granted.
    let mut harness = start_harness(data.path(), None).await;
    map(&mut harness, root.path()).await;
    let error = harness
        .request(STORY_OPEN, json!({ "path": "guides/Story.html" }))
        .await
        .unwrap_err();
    assert_eq!(error.code(), STORY_UNAVAILABLE);
    assert_eq!(error.details()["reason"], "content_views_unavailable");
    harness.dispose().await.unwrap();
}

async fn harness_with(data: &Path, views: &ScriptedCapability) -> Harness {
    start_harness(data, Some(views)).await
}
