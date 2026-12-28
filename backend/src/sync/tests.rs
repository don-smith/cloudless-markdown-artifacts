use super::*;
use cloudless_package_sdk::capabilities::blobs::BlobDescriptor;
use model::{Base, CONFLICTS, Change};
use replica::Transport;
use std::fs;
use std::path::Path;

#[derive(Default)]
struct Store {
    records: Vec<Change>,
    batches: Vec<usize>,
    content: BTreeMap<String, Vec<u8>>,
}

impl Transport for Store {
    async fn publish(
        &mut self,
        path: &str,
        base: &Base,
        token: &str,
        bytes: Option<Vec<u8>>,
    ) -> Result<Change> {
        let blob = bytes.map(|bytes| {
            let sha256 = disk::hash(&bytes);
            let size = bytes.len() as u64;
            self.content.insert(sha256.clone(), bytes);
            BlobDescriptor {
                blob_id: sha256.clone(),
                sha256,
                size,
            }
        });
        let change = Change::edit(path.into(), base, token, blob)?;
        self.records.push(change.clone());
        Ok(change)
    }
    async fn prepare(&mut self, blobs: &[BlobDescriptor]) -> Result<()> {
        if !blobs.is_empty() {
            self.batches.push(blobs.len());
        }
        Ok(())
    }
    async fn fetch(&mut self, blob: &BlobDescriptor) -> Result<Option<Vec<u8>>> {
        Ok(self.content.get(&blob.sha256).cloned())
    }
}

fn device(dir: &Path, name: &str) -> Replica {
    // Sync refuses a folder whose path is not canonical. macOS temporary folders sit under
    // /var, a symbolic link to /private/var, so resolve it first.
    let folder = dir.canonicalize().unwrap().join(name);
    fs::create_dir(&folder).unwrap();
    Replica {
        binding: Binding {
            schema_version: 1,
            root_id: name.into(),
            directory: disk::identity(&folder).unwrap(),
            token: disk::random().unwrap(),
            writer: disk::random().unwrap(),
            scope_id: Some("a".repeat(64)),
            applied: BTreeMap::new(),
        },
        folder,
        recovery: dir.join(format!("{name}-backup")),
        heads: BTreeMap::new(),
        files: BTreeMap::new(),
    }
}

async fn step(device: &mut Replica, store: &mut Store) -> replica::Progress {
    // The log can replay records we sent, including duplicates and late ancestors.
    for change in store.records.iter().rev() {
        device.ingest(change.clone()).unwrap();
    }
    let token = CancellationToken::new();
    let mut pass = device.start_pass(store, &token, None).await.unwrap();
    while !pass.paths.is_empty() {
        device.batch(store, &token, &mut pass).await.unwrap();
    }
    pass.progress
}

#[test]
fn blob_reads_use_the_full_supported_range_and_an_exact_tail() {
    let chunk = 512 * 1024;
    assert_eq!(host::read_ranges(0).count(), 0);
    assert_eq!(host::read_ranges(42).collect::<Vec<_>>(), [(0, 42)]);
    assert_eq!(
        host::read_ranges(2 * chunk + 1).collect::<Vec<_>>(),
        [(0, 524288), (chunk, 524288), (2 * chunk, 1)]
    );
    assert_eq!(host::read_ranges(7_043_349).count(), 14);
}

#[tokio::test]
async fn file_progress_survives_partial_and_full_rechecks_and_counts_exclusions_once() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = device(dir.path(), "a");
    let mut b = device(dir.path(), "b");
    let mut store = Store::default();
    for name in ["a.md", "b.md", "c.md"] {
        fs::write(a.folder.join(name), name).unwrap();
    }
    step(&mut a, &mut store).await;
    let saved = store.content.remove(&disk::hash(b"a.md")).unwrap();
    store.content.remove(&disk::hash(b"c.md"));
    for (name, limit) in [
        ("big.png", crate::read::MAX_IMAGE_BYTES),
        ("big.json", crate::read::MAX_DOCUMENT_BYTES),
    ] {
        fs::File::create(b.folder.join(name))
            .unwrap()
            .set_len(limit + 1)
            .unwrap();
    }
    step(&mut b, &mut store).await;
    let initial = b.summary();
    assert_eq!(
        (
            initial.synced,
            initial.remaining,
            initial.large_images,
            initial.large_documents
        ),
        (1, 2, 1, 1)
    );
    let cancel = CancellationToken::new();
    let mut retry = b
        .start_pass(&mut store, &cancel, Some(["a.md".to_owned()].into()))
        .await
        .unwrap();
    assert_eq!(b.summary(), initial);
    store.content.insert(disk::hash(b"a.md"), saved);
    b.batch(&mut store, &cancel, &mut retry).await.unwrap();
    let after = b.summary();
    assert_eq!(
        (
            after.synced,
            after.remaining,
            after.large_images,
            after.large_documents
        ),
        (2, 1, 1, 1)
    );
    step(&mut b, &mut store).await;
    assert_eq!(b.summary(), after);
    fs::remove_file(b.folder.join("big.png")).unwrap();
    step(&mut b, &mut store).await;
    assert_eq!(b.summary().large_images, 0);
}

#[test]
fn large_folder_rechecks_are_bounded_fair_and_do_not_delay_edits() {
    let mut queue = host::Queue::default();
    let mut pending = (0..5000).map(|n| format!("{n:04}.md")).collect();
    queue.defer(&mut pending);
    let mut checked = std::collections::BTreeSet::new();
    for _ in 0..5 {
        queue.changed.insert("later.md".into());
        let mut round = queue.next();
        assert!(round.remove("later.md"));
        assert!(round.len() <= 1024);
        checked.extend(round.iter().cloned());
        queue.defer(&mut round);
    }
    assert_eq!(checked.len(), 5000);
    assert_eq!(queue.waiting(), 5000);
    queue.reset();
    assert!(queue.next().is_empty());
}

#[test]
fn retention_owner_identifies_the_entire_group_not_its_position() {
    let a = BlobDescriptor {
        blob_id: "a".repeat(64),
        sha256: "1".repeat(64),
        size: 32,
    };
    let b = BlobDescriptor {
        blob_id: "b".repeat(64),
        sha256: "2".repeat(64),
        size: 32,
    };
    let group = host::batch_owner(&[a.clone(), b.clone()]);
    assert_ne!(group, host::batch_owner(std::slice::from_ref(&a)));
    assert_ne!(group, host::batch_owner(std::slice::from_ref(&b)));
    assert_eq!(group, host::batch_owner(&[a, b]));
}

#[tokio::test]
async fn cached_large_files_bound_status_bytes_and_allow_one_larger_document() {
    let dir = tempfile::tempdir().unwrap();
    let mut receiver = device(dir.path(), "receiver");
    let mut store = Store::default();
    // Descriptor order is deterministic. Fill the budget exactly, exceed it
    // by a byte, then exercise a supported document larger than the budget.
    let mib = 1024 * 1024;
    let sizes = [4 * mib, 4 * mib, 1, 10 * mib, 6 * mib, 6 * mib, 1];
    for (i, size) in sizes.into_iter().enumerate() {
        let blob = BlobDescriptor {
            blob_id: format!("{i:064x}"),
            sha256: format!("{i:064x}"),
            size,
        };
        store.records.push(
            Change::edit(
                format!("{i}.diff"),
                &Base::default(),
                &"a".repeat(32),
                Some(blob),
            )
            .unwrap(),
        );
    }
    let progress = step(&mut receiver, &mut store).await;
    assert_eq!(store.batches, [2, 1, 1, 1, 2]);
    assert_eq!(progress.pending.len(), sizes.len());
}

#[tokio::test]
async fn large_folder_batches_deduplicate_and_resume_from_a_partial_checkpoint() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = device(dir.path(), "a");
    let mut b = device(dir.path(), "b");
    let mut store = Store::default();
    for n in 0..513 {
        fs::write(a.folder.join(format!("{n:04}.md")), format!("{}", n / 2)).unwrap();
    }
    step(&mut a, &mut store).await;
    for change in &store.records {
        b.ingest(change.clone()).unwrap();
    }
    let token = CancellationToken::new();
    let mut pass = b.start_pass(&mut store, &token, None).await.unwrap();
    b.batch(&mut store, &token, &mut pass).await.unwrap();
    assert_eq!(store.batches, [64]);
    assert_eq!(b.binding.applied.len(), 128);
    b.binding.save(dir.path().to_owned()).await.unwrap();
    drop(pass);
    b.binding = serde_json::from_slice(&fs::read(dir.path().join("sync.json")).unwrap()).unwrap();
    b.heads.clear();
    step(&mut b, &mut store).await;
    assert_eq!(store.batches, [64, 64, 64, 64, 1]);
    assert_eq!(store.records.len(), 513);
    for n in 0..513 {
        assert_eq!(
            fs::read_to_string(b.folder.join(format!("{n:04}.md"))).unwrap(),
            format!("{}", n / 2)
        );
    }
}

#[tokio::test]
async fn two_way_rename_delete_restart_and_recovery_do_not_echo() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = device(dir.path(), "a");
    let mut b = device(dir.path(), "b");
    let mut store = Store::default();
    fs::create_dir(a.folder.join("nested")).unwrap();
    let file = "nested/log.jsonl";
    fs::write(a.folder.join(file), "first").unwrap();
    step(&mut a, &mut store).await;
    step(&mut b, &mut store).await;
    assert_eq!(fs::read_to_string(b.folder.join(file)).unwrap(), "first");
    fs::write(b.folder.join(file), "second").unwrap();
    step(&mut b, &mut store).await;
    step(&mut a, &mut store).await;
    assert_eq!(fs::read_to_string(a.folder.join(file)).unwrap(), "second");
    assert_eq!(
        fs::read(a.recovery.join(disk::hash(b"first")).join(file)).unwrap(),
        b"first"
    );
    fs::rename(a.folder.join(file), a.folder.join("moved.md")).unwrap();
    step(&mut a, &mut store).await;
    b.binding.save(dir.path().to_owned()).await.unwrap();
    b.binding = serde_json::from_slice(&fs::read(dir.path().join("sync.json")).unwrap()).unwrap();
    b.heads.clear();
    step(&mut b, &mut store).await;
    assert!(!b.folder.join(file).exists());
    assert_eq!(fs::read(b.folder.join("moved.md")).unwrap(), b"second");
    fs::remove_file(b.folder.join("moved.md")).unwrap();
    step(&mut b, &mut store).await;
    step(&mut a, &mut store).await;
    assert!(!a.folder.join("moved.md").exists());
    assert_eq!(
        fs::read(a.recovery.join(disk::hash(b"second")).join("moved.md")).unwrap(),
        b"second"
    );
    assert_eq!(store.records.len(), 5);
    assert_eq!((a.summary().synced, a.summary().remaining), (0, 0));
}

#[tokio::test]
async fn concurrent_edits_converge_with_a_visible_separate_copy() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = device(dir.path(), "a");
    let mut b = device(dir.path(), "b");
    let mut store = Store::default();
    fs::write(a.folder.join("plan.md"), "old").unwrap();
    step(&mut a, &mut store).await;
    step(&mut b, &mut store).await;
    fs::write(a.folder.join("plan.md"), "left").unwrap();
    fs::write(b.folder.join("plan.md"), "right").unwrap();
    step(&mut a, &mut store).await;
    step(&mut b, &mut store).await;
    step(&mut a, &mut store).await;
    step(&mut b, &mut store).await;
    let primary = fs::read_to_string(a.folder.join("plan.md")).unwrap();
    let other = if primary == "left" { "right" } else { "left" };
    for node in [&a, &b] {
        assert_eq!(
            fs::read_to_string(node.folder.join("plan.md")).unwrap(),
            primary
        );
        assert_eq!(
            fs::read_to_string(
                node.folder
                    .join(CONFLICTS)
                    .join(disk::hash(other.as_bytes()))
                    .join("plan.md")
            )
            .unwrap(),
            other
        );
    }
    assert_eq!(store.records.len(), 3);
    // A Person may choose exactly the losing bytes, not just a third edit.
    fs::write(b.folder.join("plan.md"), other).unwrap();
    step(&mut b, &mut store).await;
    step(&mut a, &mut store).await;
    assert_eq!(
        fs::read(a.folder.join("plan.md")).unwrap(),
        other.as_bytes()
    );
    assert_eq!(store.records.len(), 4);
}

#[tokio::test]
async fn delayed_download_is_not_a_deletion_and_does_not_block_other_files() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = device(dir.path(), "a");
    let mut b = device(dir.path(), "b");
    let mut store = Store::default();
    fs::write(a.folder.join("a.md"), "late").unwrap();
    fs::write(a.folder.join("b.png"), [0, 255]).unwrap();
    step(&mut a, &mut store).await;
    let hash = disk::hash(b"late");
    let content = store.content.remove(&hash).unwrap();
    assert_eq!(step(&mut b, &mut store).await.pending.len(), 1);
    assert_eq!(fs::read(b.folder.join("b.png")).unwrap(), [0, 255]);
    store.content.insert(hash, content);
    step(&mut b, &mut store).await;
    assert_eq!(fs::read(b.folder.join("a.md")).unwrap(), b"late");
    assert_eq!(store.records.len(), 2);
}

#[tokio::test]
async fn ignore_rules_arrive_before_local_edits_even_when_the_blob_is_delayed() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = device(dir.path(), "a");
    let mut b = device(dir.path(), "b");
    let mut store = Store::default();
    for node in [&a, &b] {
        fs::create_dir(node.folder.join("notes")).unwrap();
    }
    let rules = "*\n!*/\n!/.gitignore\n!/notes/**\n";
    fs::write(a.folder.join(".gitignore"), rules).unwrap();
    fs::write(a.folder.join("notes/.ignore"), "private.md\n").unwrap();
    fs::write(a.folder.join("notes/shared.md"), "hello").unwrap();
    fs::write(b.folder.join("another.md"), "local").unwrap();
    fs::write(b.folder.join("notes/private.md"), "local").unwrap();
    step(&mut a, &mut store).await;
    let hash = disk::hash(rules.as_bytes());
    let delayed = store.content.remove(&hash).expect("rules must sync");
    step(&mut b, &mut store).await;
    assert!(!b.folder.join("notes/shared.md").exists());
    assert_eq!(store.records.len(), 3);
    store.content.insert(hash, delayed);
    step(&mut b, &mut store).await;
    for name in [".gitignore", "notes/.ignore", "notes/shared.md"] {
        assert_eq!(
            fs::read(b.folder.join(name)).unwrap(),
            fs::read(a.folder.join(name)).unwrap()
        );
    }
    assert_eq!(store.records.len(), 3);
    assert_eq!(b.summary().synced, 1);
    fs::write(b.folder.join("notes/another.md"), "allowed").unwrap();
    step(&mut b, &mut store).await;
    step(&mut a, &mut store).await;
    assert!(a.folder.join("notes/another.md").exists());
    assert!(!a.folder.join("another.md").exists());
    assert!(!a.folder.join("notes/private.md").exists());
}

#[tokio::test]
async fn ignore_rules_never_turn_a_new_exclusion_into_a_delete_or_expose_private_files() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = device(dir.path(), "a");
    let mut b = device(dir.path(), "b");
    let mut store = Store::default();
    fs::write(a.folder.join("note.md"), "shared").unwrap();
    step(&mut a, &mut store).await;
    step(&mut b, &mut store).await;
    let rule = "note.md\nprivate/\n";
    fs::write(a.folder.join(".ignore"), rule).unwrap();
    step(&mut a, &mut store).await;
    step(&mut b, &mut store).await;
    assert_eq!(fs::read_to_string(b.folder.join(".ignore")).unwrap(), rule);
    assert!(b.folder.join("note.md").exists());
    assert!(store.records.iter().all(|r| r.blob.is_some()));
    fs::create_dir(b.folder.join("private")).unwrap();
    fs::write(b.folder.join("private/key.md"), "never publish").unwrap();
    fs::remove_file(a.folder.join(".ignore")).unwrap();
    step(&mut a, &mut store).await;
    step(&mut b, &mut store).await;
    step(&mut b, &mut store).await;
    assert_eq!(fs::read_to_string(b.folder.join(".ignore")).unwrap(), rule);
    assert!(store.records.iter().all(|r| r.path != "private/key.md"));
    assert_eq!(b.summary().protected_rule.as_deref(), Some(".ignore"));
    fs::remove_file(b.folder.join("private/key.md")).unwrap();
    step(&mut b, &mut store).await;
    assert!(!b.folder.join(".ignore").exists());
}

#[tokio::test]
async fn ignore_rules_conflicts_preserve_both_and_never_enter_the_reader() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = device(dir.path(), "a");
    let mut b = device(dir.path(), "b");
    let mut store = Store::default();
    for (device, rule) in [(&a, "*\n"), (&b, "draft.md\n")] {
        fs::write(device.folder.join(".gitignore"), rule).unwrap();
    }
    step(&mut a, &mut store).await;
    step(&mut b, &mut store).await;
    step(&mut a, &mut store).await;
    assert_eq!(store.records.len(), 2);
    for device in [&a, &b] {
        assert_eq!(device.summary().conflicts, 1);
        let primary = fs::read_to_string(device.folder.join(".gitignore")).unwrap();
        let other = if primary == "*\n" {
            "draft.md\n"
        } else {
            "*\n"
        };
        let copy = device
            .folder
            .join(CONFLICTS)
            .join(disk::hash(other.as_bytes()))
            .join(".gitignore");
        assert_eq!(fs::read_to_string(copy).unwrap(), other);
        assert!(
            crate::index::scan(&device.folder, 100, &CancellationToken::new())
                .unwrap()
                .files
                .is_empty()
        );
    }
}

#[tokio::test]
async fn ignore_rules_block_a_remote_whitelist_that_would_publish_private_content() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = device(dir.path(), "a");
    let mut b = device(dir.path(), "b");
    let mut store = Store::default();
    fs::write(a.folder.join(".gitignore"), "private.md\n").unwrap();
    step(&mut a, &mut store).await;
    step(&mut b, &mut store).await;
    fs::write(b.folder.join("private.md"), "local").unwrap();
    fs::write(a.folder.join(".gitignore"), "!private.md\n").unwrap();
    step(&mut a, &mut store).await;
    step(&mut b, &mut store).await;
    assert_eq!(b.summary().protected_rule.as_deref(), Some(".gitignore"));
    assert_eq!(
        fs::read_to_string(b.folder.join(".gitignore")).unwrap(),
        "private.md\n"
    );
    assert!(
        store
            .records
            .iter()
            .all(|change| change.path == ".gitignore")
    );
    let incoming = b
        .folder
        .join(CONFLICTS)
        .join(disk::hash(b"!private.md\n"))
        .join(".gitignore");
    assert_eq!(fs::read_to_string(incoming).unwrap(), "!private.md\n");
}

#[tokio::test]
async fn ignores_and_symlinks_cannot_upload_or_overwrite_outside_files() {
    let dir = tempfile::tempdir().unwrap();
    let mut a = device(dir.path(), "a");
    let mut b = device(dir.path(), "b");
    let mut store = Store::default();
    let outside = dir.path().join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("file.md"), "secret").unwrap();
    fs::write(b.folder.join(".gitignore"), "local.md\n").unwrap();
    std::os::unix::fs::symlink(&outside, b.folder.join("link")).unwrap();
    fs::create_dir(a.folder.join("link")).unwrap();
    for file in ["local.md", "link/file.md", "unlisted.bin"] {
        fs::write(a.folder.join(file), "remote").unwrap();
    }
    step(&mut a, &mut store).await;
    step(&mut b, &mut store).await;
    assert_eq!(store.records.len(), 3);
    assert_eq!(store.records.last().unwrap().path, ".gitignore");
    assert!(!b.folder.join("local.md").exists());
    let summary = b.summary();
    assert_eq!((summary.ignored, summary.skipped), (1, 1));
    let _next = b
        .start_pass(&mut store, &CancellationToken::new(), None)
        .await
        .unwrap();
    assert_eq!(b.summary(), summary, "a rescan must not clear exclusions");
    assert_eq!(fs::read(outside.join("file.md")).unwrap(), b"secret");
    fs::rename(&a.folder, dir.path().join("original")).unwrap();
    fs::create_dir(&a.folder).unwrap();
    assert!(
        a.start_pass(&mut store, &CancellationToken::new(), None)
            .await
            .is_err()
    );
    assert_eq!(store.records.len(), 3);
}
