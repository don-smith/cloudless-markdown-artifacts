//! Real-root qualification: times the Backend against a real folder, on demand.
//!
//! Ignored by `cargo test`. `scripts/measure-root.mjs` runs it with `MEASURE_ROOT` (the folder
//! to measure, which is only read) and `MEASURE_OUT` (a scratch folder for the report and the
//! data the UI measurement replays):
//!
//! ```sh
//! MEASURE_ROOT=~/.myflow MEASURE_OUT=/tmp/measure cargo test --release \
//!   -p cloudless-generated-package-backend --test measure_root -- --ignored --nocapture
//! ```
//!
//! It never writes into `MEASURE_ROOT`. The rescan after an edit is timed on a mirror of the
//! root's listed files, made in a temporary folder.

mod support;

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use cloudless_generated_package_backend::index::{self, Kind, MAX_CHANGED_PATHS, MAX_ENTRIES};
use cloudless_generated_package_backend::{CHANGED, DOCUMENT_READ, ROOT_GET, TREE_SNAPSHOT};
use cloudless_package_sdk::CancellationToken;
use cloudless_package_sdk::testing::{Harness, HarnessSubscription};
use serde_json::{Value, json};
use support::{empty, map, snapshot_of, start};

/// Markdown files over this many bytes are read and rendered.
const LARGE_DOCUMENT_BYTES: u64 = 200 * 1024;
/// How long a change may take to arrive on the mirror before the measurement gives up.
const CHANGE_WAIT: Duration = Duration::from_secs(60);

fn millis(duration: Duration) -> f64 {
    (duration.as_secs_f64() * 1000.0 * 10.0).round() / 10.0
}

fn env_path(name: &str) -> PathBuf {
    PathBuf::from(std::env::var_os(name).unwrap_or_else(|| panic!("set {name}")))
}

/// Every page of `tree.snapshot`, with how long each took and its encoded size.
async fn pages(harness: &mut Harness) -> (Vec<Value>, Vec<Value>) {
    let mut pages = Vec::new();
    let mut stats = Vec::new();
    let mut request = empty();
    loop {
        let started = Instant::now();
        let page = harness.request(TREE_SNAPSHOT, request).await.unwrap();
        let elapsed = started.elapsed();
        stats.push(json!({
            "entries": page["entries"].as_array().unwrap().len(),
            "bytes": serde_json::to_vec(&page).unwrap().len(),
            "ms": millis(elapsed),
        }));
        let next = page["nextCursor"].clone();
        let revision = page["revision"].clone();
        pages.push(page);
        if next.is_null() {
            return (pages, stats);
        }
        request = json!({ "revision": revision, "cursor": next });
    }
}

/// Reads `path` chunk by chunk, as the UI does, and returns the text and the chunk count.
async fn read_whole(harness: &mut Harness, path: &str) -> (String, usize) {
    let mut text = String::new();
    let mut offset = 0;
    let mut chunks = 0;
    loop {
        let chunk = harness
            .request(DOCUMENT_READ, json!({ "path": path, "offset": offset }))
            .await
            .unwrap();
        chunks += 1;
        text.push_str(chunk["text"].as_str().unwrap());
        match chunk["nextOffset"].as_u64() {
            Some(next) => offset = next,
            None => return (text, chunks),
        }
    }
}

/// The first `changed` event that names `path`.
async fn change_naming(changes: &mut HarnessSubscription, path: &str) -> Value {
    let deadline = Instant::now() + CHANGE_WAIT;
    loop {
        let wait = deadline.saturating_duration_since(Instant::now());
        let event = tokio::time::timeout(wait, changes.next_event())
            .await
            .unwrap_or_else(|_| panic!("no change named {path} within {CHANGE_WAIT:?}"))
            .expect("changed ended")
            .expect("changed failed");
        let named = event["changedPaths"]
            .as_array()
            .unwrap()
            .iter()
            .any(|named| named == path);
        if named || event["truncated"] == true {
            return event;
        }
    }
}

/// Copies the listed files and ignore files of `listing` from `root` into `mirror`.
fn make_mirror(root: &Path, listing: &index::Listing, mirror: &Path) -> u64 {
    let mut bytes = 0;
    for relative in listing.files.keys().chain(listing.ignore_files.iter()) {
        let target = mirror.join(relative);
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        bytes += fs::copy(root.join(relative), &target).unwrap();
    }
    bytes
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "measures a real folder on demand: run through scripts/measure-root.mjs"]
async fn measure_real_root() {
    let root = fs::canonicalize(env_path("MEASURE_ROOT")).unwrap();
    let out = env_path("MEASURE_OUT");
    fs::create_dir_all(&out).unwrap();
    let before = snapshot_of(&root);

    // The index alone: the first walk of this run, then the same walk warm.
    let started = Instant::now();
    let first_scan = index::scan(&root, MAX_ENTRIES, &CancellationToken::new()).unwrap();
    let first_scan_ms = millis(started.elapsed());
    let files = first_scan.files.len();
    let folders = first_scan
        .entries
        .iter()
        .filter(|entry| entry.kind == Kind::Folder)
        .count();

    // A rescan is a whole walk and a diff against the previous listing (Phase 6).
    let mut rescans = Vec::new();
    let mut previous = first_scan.clone();
    for _ in 0..5 {
        let started = Instant::now();
        let next = index::scan(&root, MAX_ENTRIES, &CancellationToken::new()).unwrap();
        let diff = index::changes(&previous, &next, MAX_CHANGED_PATHS);
        rescans.push(millis(started.elapsed()));
        assert!(diff.paths.len() <= MAX_CHANGED_PATHS);
        previous = next;
    }
    rescans.sort_by(f64::total_cmp);

    // A Package start with the folder already mapped, as the Shell mounts it: activate,
    // root.get, the confirmed `changed` subscription, then every snapshot page. The watcher's
    // baseline walk runs alongside, as it does at activation.
    let data = tempfile::tempdir().unwrap();
    {
        let mut harness = start(data.path()).await;
        harness.activate().await.unwrap();
        map(&mut harness, &root).await;
        harness.shutdown().await.unwrap();
    }
    let mut harness = start(data.path()).await;
    let started = Instant::now();
    harness.activate().await.unwrap();
    let activate_ms = millis(started.elapsed());
    harness.request(ROOT_GET, empty()).await.unwrap();
    let mut changes = harness.subscribe_confirmed(CHANGED, empty()).await.unwrap();
    let subscribed_ms = millis(started.elapsed());
    let (snapshot, page_stats) = pages(&mut harness).await;
    let first_tree_ms = millis(started.elapsed());
    let entries: usize = page_stats
        .iter()
        .map(|page| page["entries"].as_u64().unwrap() as usize)
        .sum();
    assert_eq!(entries, first_scan.entries.len());
    assert_eq!(
        snapshot[0]["truncated"], false,
        "the root fits the entry limit"
    );

    // The large Markdown files, read in chunks through `document.read`.
    let mut large: Vec<(&String, u64)> = first_scan
        .files
        .iter()
        .filter(|(_, meta)| meta.kind == Kind::Markdown && meta.size > LARGE_DOCUMENT_BYTES)
        .map(|(path, meta)| (path, meta.size))
        .collect();
    large.sort_by(|left, right| right.1.cmp(&left.1).then(left.0.cmp(right.0)));
    let mut documents = Vec::new();
    for (index, (path, size)) in large.iter().enumerate() {
        let started = Instant::now();
        let (text, chunks) = read_whole(&mut harness, path).await;
        let elapsed = millis(started.elapsed());
        assert_eq!(text.len() as u64, *size);
        let file = format!("document-{index}.md");
        fs::write(out.join(&file), &text).unwrap();
        documents.push(json!({
            "path": path, "size": size, "chunks": chunks, "ms": elapsed, "file": file,
        }));
    }
    changes.close().await;
    harness.shutdown().await.unwrap();

    // An edit on a mirror of the listed files: the time from the write to the `changed` event,
    // which includes the watcher's 300 ms debounce and a whole rescan of the mirror.
    let mirror = tempfile::tempdir().unwrap();
    let mirror_bytes = make_mirror(&root, &first_scan, mirror.path());
    let mirror_data = tempfile::tempdir().unwrap();
    let mut harness = start(mirror_data.path()).await;
    harness.activate().await.unwrap();
    map(&mut harness, mirror.path()).await;
    let mut changes = harness.subscribe_confirmed(CHANGED, empty()).await.unwrap();
    pages(&mut harness).await;
    let edited = large.first().map_or_else(
        || first_scan.files.keys().next().unwrap().clone(),
        |(path, _)| (*path).clone(),
    );
    // Let the watcher's baseline walk finish first, so the edit is diffed against it.
    tokio::time::sleep(Duration::from_secs(3)).await;
    let started = Instant::now();
    let mut text = fs::read_to_string(mirror.path().join(&edited)).unwrap();
    text.push_str("\nEdited by the measurement.\n");
    fs::write(mirror.path().join(&edited), text).unwrap();
    change_naming(&mut changes, &edited).await;
    let edit_ms = millis(started.elapsed());
    // Next to the edited file, so the root's ignore files admit it as they admit that file.
    let new_file = match edited.rsplit_once('/') {
        Some((folder, _)) => format!("{folder}/measurement-new.md"),
        None => "measurement-new.md".to_owned(),
    };
    let started = Instant::now();
    fs::write(mirror.path().join(&new_file), "# New\n").unwrap();
    let created = change_naming(&mut changes, &new_file).await;
    let create_ms = millis(started.elapsed());
    changes.close().await;
    harness.shutdown().await.unwrap();

    let after = snapshot_of(&root);
    let report = json!({
        "root": root,
        "files": files,
        "folders": folders,
        "entries": first_scan.entries.len(),
        "ignoreFiles": first_scan.ignore_files.len(),
        "listedBytes": first_scan.files.values().map(|meta| meta.size).sum::<u64>(),
        "index": { "firstScanMs": first_scan_ms, "rescanMs": rescans },
        "start": {
            "activateMs": activate_ms,
            "subscribedMs": subscribed_ms,
            "firstTreeMs": first_tree_ms,
            "pages": page_stats,
        },
        "documents": documents,
        "mirror": {
            "bytes": mirror_bytes,
            "editToChangedMs": edit_ms,
            "createToChangedMs": create_ms,
            "createRevision": created["revision"],
        },
        "rootUnchanged": before == after,
    });
    fs::write(
        out.join("snapshot.json"),
        serde_json::to_vec(&snapshot).unwrap(),
    )
    .unwrap();
    fs::write(
        out.join("backend.json"),
        serde_json::to_vec_pretty(&report).unwrap(),
    )
    .unwrap();
    println!("{}", serde_json::to_string_pretty(&report).unwrap());
}
