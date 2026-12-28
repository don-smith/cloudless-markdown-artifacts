//! Run as a Cloudless system test in an isolated archive, not in the Package workspace.
#[path = "support/headless.rs"]
mod headless;
use cloudless_package_host::{InstallPersonal, PackageHostCommand, ReconcileWorkspaces};
use headless::*;
use serde_json::{Value, json};
use std::{fs, path::Path, time::Duration};

const PACKAGE: &str = "team.cloudless.markdown-artifacts";
async fn call(node: &Desktop, ws: &str, operation: &str, args: Value) -> Value {
    node.request(
        ws,
        PACKAGE,
        &format!("markdown-artifacts.{operation}"),
        args,
    )
    .await
}
async fn eventually(mut condition: impl AsyncFnMut() -> bool) {
    tokio::time::timeout(DEADLINE, async {
        while !condition().await {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    })
    .await
    .expect("local condition did not converge");
}
async fn observe(node: &Desktop, ws: &str, id: &Value, file: &Path, bytes: Option<&[u8]>) {
    let mut status = Value::Null;
    let limit = tokio::time::Instant::now() + DEADLINE;
    loop {
        if fs::read(file).ok().as_deref() == bytes {
            return;
        }
        assert!(
            tokio::time::Instant::now() < limit,
            "file did not converge: {status}"
        );
        status = call(node, ws, "sync.status", json!({"rootId":id})).await["message"].clone();
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

// Synthetic IDs, not user data. Match the observed size buckets, including
// 1,352 repeated bodies, 50 half-to-one MiB files and 42 over one MiB.
fn scaled_size(id: usize) -> usize {
    let (start, count, bytes) = match id {
        0..1352 => (0, 1352, 20_145_361),
        1352..9232 => (1352, 7880, 58_003_112),
        9232..9577 => (9232, 345, 92_368_686),
        9577..9627 => (9577, 50, 37_483_832),
        _ => (9627, 41, 100_422_473),
    };
    bytes / count + usize::from(id - start < bytes % count)
}

// Reconnecting on the same Installation exercises the expensive case: every
// status lookup must authenticate bytes that are already present locally.
#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
#[ignore = "run explicitly against the debug Host with ARTIFACTS_DIST"]
async fn cached_large_files_after_reconnect() {
    no_external_configuration();
    let root = fixture_root();
    let app = stage(root.path());
    let profile = root.path().join("cached");
    let node = Desktop::open(&app, &profile).await;
    let ws = &node
        .core
        .create_workspace("Cached files")
        .unwrap()
        .id()
        .to_string();
    node.host
        .execute(PackageHostCommand::ReconcileWorkspaces(
            ReconcileWorkspaces {},
        ))
        .await
        .unwrap();
    node.host
        .execute(PackageHostCommand::InstallPersonal(InstallPersonal {
            directory: std::env::var_os("ARTIFACTS_DIST").unwrap().into(),
            expected_identity: PACKAGE.parse().unwrap(),
            accepted_risks: vec!["filesystem".into(), "network".into(), "process".into()],
        }))
        .await
        .unwrap();
    let source = root.path().join("original");
    let clone = root.path().join("empty");
    fs::create_dir(&source).unwrap();
    fs::create_dir(&clone).unwrap();
    // The 61,953,401-byte batch observed during manual verification, with
    // synthetic contents and the twelve large diffs clustered together.
    let large = [
        6_142_731, 6_528_633, 3_519_605, 6_568_791, 3_181_997, 4_039_207, 7_043_349, 7_194_502,
        3_526_911, 4_594_532, 4_037_054, 3_398_079,
    ];
    for i in 0..128 {
        let len = large
            .get(i)
            .copied()
            .unwrap_or(if i < 122 { 18_776 } else { 18_775 });
        let mut bytes = vec![b'x'; len];
        bytes[..3].copy_from_slice(format!("{i:03}").as_bytes());
        fs::write(source.join(format!("{i:03}.diff")), bytes).unwrap();
    }
    let original =
        call(&node, ws, "root.set", json!({"path":source})).await["root"]["rootId"].clone();
    call(
        &node,
        ws,
        "sync.connect",
        json!({"rootId":original,"scopeId":null}),
    )
    .await;
    let scope = wait_for_cached_files(&node, ws, &original).await;
    call(&node, ws, "sync.disconnect", json!({"rootId":original})).await;
    let target = call(&node, ws, "root.set", json!({"path":clone})).await["root"]["rootId"].clone();
    call(
        &node,
        ws,
        "sync.connect",
        json!({"rootId":target,"scopeId":scope}),
    )
    .await;
    node.stop().await;
    let node = Desktop::open(&app, &profile).await;
    node.host
        .execute(PackageHostCommand::ReconcileWorkspaces(
            ReconcileWorkspaces {},
        ))
        .await
        .unwrap();
    assert_eq!(wait_for_cached_files(&node, ws, &target).await, scope);
    for i in 0..128 {
        let file = format!("{i:03}.diff");
        assert!(
            fs::read(source.join(&file)).unwrap() == fs::read(clone.join(&file)).unwrap(),
            "{file}"
        );
    }
    node.stop().await;
}

async fn wait_for_cached_files(node: &Desktop, ws: &str, id: &Value) -> Value {
    let start = std::time::Instant::now();
    let mut last = Value::Null;
    loop {
        let status = call(node, ws, "sync.status", json!({"rootId":id})).await;
        if status["message"] != last {
            last = status["message"].clone();
            eprintln!("{:?}: {last}", start.elapsed());
        }
        assert!(!last.as_str().unwrap().contains("paused"), "{last}");
        if status["progress"]["synced"] == 128 && status["progress"]["remaining"] == 0 {
            return status["scopeId"].clone();
        }
        assert!(
            start.elapsed() < Duration::from_secs(480),
            "cached files stalled: {last}"
        );
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn private_folder_through_two_hosts() {
    no_external_configuration();
    let root = fixture_root();
    let app = stage(root.path());
    let a = Desktop::open(&app, &root.path().join("a")).await;
    let b = Desktop::open(&app, &root.path().join("b")).await;
    let other = Desktop::open(&app, &root.path().join("other")).await;
    let workspace = a.core.create_workspace("Folder smoke").unwrap().id();
    let ws = &workspace.to_string();
    for device in [&b, &other] {
        a.core.remember_loopback_peer_for_tests(&device.core);
        device.core.remember_loopback_peer_for_tests(&a.core);
    }
    let invite = a.core.create_workspace_invitation(workspace).await.unwrap();
    other
        .core
        .join_workspace_with_person_name(&invite, "Another person")
        .await
        .unwrap();
    let pairing = a
        .core
        .create_device_pairing_invitation(workspace)
        .await
        .unwrap();
    b.core.link_device(&pairing, "Second device").await.unwrap();
    for device in [&a, &b, &other] {
        device
            .host
            .execute(PackageHostCommand::ReconcileWorkspaces(
                ReconcileWorkspaces {},
            ))
            .await
            .unwrap();
        device
            .host
            .execute(PackageHostCommand::InstallPersonal(InstallPersonal {
                directory: std::env::var_os("ARTIFACTS_DIST").unwrap().into(),
                expected_identity: PACKAGE.parse().unwrap(),
                accepted_risks: vec!["filesystem".into(), "network".into(), "process".into()],
            }))
            .await
            .unwrap();
    }
    let alice = root.path().join("alice-files");
    let bob = root.path().join("bob-files");
    fs::create_dir(&alice).unwrap();
    fs::create_dir(&bob).unwrap();
    fs::write(alice.join("plan.md"), "initial").unwrap();
    // Including plan.md and long.md: 11,022 paths, 9,670 distinct bodies,
    // 335,612,181 bytes on disk (315,466,820 distinct bytes).
    let scale = std::env::var_os("ARTIFACTS_SCALE").is_some();
    let batch = (0..if scale { 11_020 } else { 36 })
        .map(|n| {
            let id = n % 9668;
            let mut body = format!(r#"{{"event":{id}}}"#);
            if scale {
                let len = scaled_size(id);
                body.extend(std::iter::repeat_n(' ', len - body.len()));
            }
            let extension = if id >= 9232 {
                "diff"
            } else {
                ["md", "jsonl", "png"][n % 3]
            };
            (
                format!("repo-{:02}/workstreams/run-{n:05}.{extension}", n % 80),
                body,
            )
        })
        .collect::<Vec<_>>();
    for (file, text) in &batch {
        fs::create_dir_all(alice.join(file).parent().unwrap()).unwrap();
        fs::write(alice.join(file), text).unwrap();
    }
    let large = vec![b'x'; if scale { 7_043_349 } else { 600_001 }];
    if scale {
        let bytes = |n| {
            batch
                .iter()
                .take(n)
                .map(|(_, body)| body.len())
                .sum::<usize>()
                + large.len()
                + 7
        };
        assert_eq!(bytes(9668), 315_466_820);
        assert_eq!(bytes(batch.len()), 335_612_181);
    }
    fs::File::create(alice.join("excluded.png"))
        .unwrap()
        .set_len(180_001)
        .unwrap();
    fs::File::create(alice.join("excluded.json"))
        .unwrap()
        .set_len(10 * 1024 * 1024 + 1)
        .unwrap();
    fs::write(alice.join("long.md"), &large).unwrap();
    fs::write(alice.join(".gitignore"), "scratch.md\n/another.md\n").unwrap();
    fs::write(alice.join("repo-00/.ignore"), "private.md\n").unwrap();
    fs::write(alice.join("scratch.md"), "ignored").unwrap();
    fs::create_dir(alice.join(".git")).unwrap();
    fs::write(alice.join(".git/config.md"), "private").unwrap();
    let start = std::time::Instant::now();
    let aid = call(&a, ws, "root.set", json!({"path":alice})).await["root"]["rootId"].clone();
    let bid = call(&b, ws, "root.set", json!({"path":bob})).await["root"]["rootId"].clone();
    call(&a, ws, "sync.connect", json!({"rootId":aid,"scopeId":null})).await;
    eventually(async || {
        call(&a, ws, "sync.status", json!({"rootId":aid})).await["scopeId"].is_string()
    })
    .await;
    let scope = call(&a, ws, "sync.status", json!({"rootId":aid})).await["scopeId"].clone();
    call(&other, ws, "sync.discover", json!({})).await;
    eventually(async || call(&b, ws, "sync.discover", json!({})).await["scopes"] == json!([scope]))
        .await;
    call(
        &b,
        ws,
        "sync.connect",
        json!({"rootId":bid,"scopeId":scope}),
    )
    .await;
    let mut b = b;
    if scale {
        let mut resumed = false;
        loop {
            let got = batch
                .iter()
                .filter(|(file, _)| bob.join(file).is_file())
                .count();
            let source = call(&a, ws, "sync.status", json!({"rootId":aid})).await;
            let sink = call(&b, ws, "sync.status", json!({"rootId":bid})).await;
            eprintln!(
                "{:?}: {got}/{} batch files; source={} sink={}",
                start.elapsed(),
                batch.len(),
                source["message"],
                sink["message"]
            );
            assert!(
                start.elapsed() < Duration::from_secs(1800),
                "large transfer stalled"
            );
            if !resumed && got >= 256 {
                assert!(got < batch.len());
                b.stop().await;
                b = Desktop::open(&app, &root.path().join("b")).await;
                a.core.remember_loopback_peer_for_tests(&b.core);
                b.core.remember_loopback_peer_for_tests(&a.core);
                b.host
                    .execute(PackageHostCommand::ReconcileWorkspaces(
                        ReconcileWorkspaces {},
                    ))
                    .await
                    .unwrap();
                assert_eq!(
                    call(&b, ws, "sync.status", json!({"rootId":bid})).await["scopeId"],
                    scope
                );
                resumed = true;
            }
            if got == batch.len() {
                break;
            }
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
        assert!(resumed);
    }
    observe(&b, ws, &bid, &bob.join("plan.md"), Some(b"initial")).await;
    observe(&b, ws, &bid, &bob.join("long.md"), Some(&large)).await;
    for (file, text) in &batch {
        observe(&b, ws, &bid, &bob.join(file), Some(text.as_bytes())).await;
    }
    for (node, id, exclusions) in [(&a, &aid, 1), (&b, &bid, 0)] {
        eventually(async || {
            let status = call(node, ws, "sync.status", json!({"rootId":id})).await;
            let p = &status["progress"];
            p["synced"] == batch.len() + 2
                && p["remaining"] == 0
                && p["largeImages"] == exclusions
                && p["largeDocuments"] == exclusions
        })
        .await;
    }
    assert!(!bob.join("excluded.png").exists());
    assert!(!bob.join("excluded.json").exists());
    assert!(!bob.join("scratch.md").exists());
    assert!(!bob.join(".git/config.md").exists());
    for name in [".gitignore", "repo-00/.ignore"] {
        assert_eq!(
            fs::read(bob.join(name)).unwrap(),
            fs::read(alice.join(name)).unwrap()
        );
    }
    for path in ["another.md", "repo-00/private.md"] {
        fs::write(bob.join(path), "local only").unwrap();
    }
    let ignored = call(
        &b,
        ws,
        "sync.ignored",
        json!({"rootId":bid,"group":"rules"}),
    )
    .await;
    assert_eq!(
        ignored["paths"],
        json!(["another.md", "repo-00/private.md"])
    );
    let ignored = call(
        &a,
        ws,
        "sync.ignored",
        json!({"rootId":aid,"group":"rules"}),
    )
    .await;
    assert_eq!(ignored["paths"], json!(["scratch.md"]));
    eprintln!(
        "Verified {} files byte-for-byte in {:?}",
        batch.len() + 2,
        start.elapsed()
    );
    // No visible artifact changes when a rule matches no files. The
    // dedicated watcher hint should still send the edit in reverse.
    let changed_rules = b"private.md\nnever-created.md\n";
    fs::write(bob.join("repo-00/.ignore"), changed_rules).unwrap();
    tokio::time::timeout(
        Duration::from_secs(20),
        observe(
            &a,
            ws,
            &aid,
            &alice.join("repo-00/.ignore"),
            Some(changed_rules),
        ),
    )
    .await
    .expect("rule edit did not arrive before the periodic scan");
    fs::write(bob.join("plan.md"), "updated").unwrap();
    observe(&a, ws, &aid, &alice.join("plan.md"), Some(b"updated")).await;
    fs::rename(alice.join("plan.md"), alice.join("new.md")).unwrap();
    observe(&b, ws, &bid, &bob.join("new.md"), Some(b"updated")).await;
    observe(&b, ws, &bid, &bob.join("plan.md"), None).await;
    fs::remove_file(bob.join("new.md")).unwrap();
    observe(&a, ws, &aid, &alice.join("new.md"), None).await;
    assert_eq!(
        call(&other, ws, "sync.discover", json!({})).await["scopes"],
        json!([])
    );
    let journal = "events.jsonl";
    fs::write(alice.join(journal), "first").unwrap();
    observe(&b, ws, &bid, &bob.join(journal), Some(b"first")).await;
    b.stop().await;
    fs::write(bob.join(journal), "offline edit").unwrap();
    fs::write(alice.join(journal), "online edit").unwrap();
    let b = Desktop::open(&app, &root.path().join("b")).await;
    a.core.remember_loopback_peer_for_tests(&b.core);
    b.core.remember_loopback_peer_for_tests(&a.core);
    b.host
        .execute(PackageHostCommand::ReconcileWorkspaces(
            ReconcileWorkspaces {},
        ))
        .await
        .unwrap();
    assert_eq!(
        call(&b, ws, "sync.status", json!({"rootId":bid})).await["scopeId"],
        scope
    );
    let (winner, loser) = if digest(b"offline edit") < digest(b"online edit") {
        ("offline edit", "online edit")
    } else {
        ("online edit", "offline edit")
    };
    for (device, id, folder) in [(&a, &aid, &alice), (&b, &bid, &bob)] {
        let conflict = folder
            .join("Cloudless Conflicts")
            .join(digest(loser.as_bytes()))
            .join(journal);
        observe(device, ws, id, &conflict, Some(loser.as_bytes())).await;
        observe(
            device,
            ws,
            id,
            &folder.join(journal),
            Some(winner.as_bytes()),
        )
        .await;
    }
    assert!(!alice.join("another.md").exists());
    assert!(!alice.join("repo-00/private.md").exists());
    let current = call(&b, ws, "root.get", json!({})).await;
    assert_eq!(current["privateSync"]["scopeId"], scope);
    assert!(
        b.try_request(ws, PACKAGE, "markdown-artifacts.root.clear", json!({}))
            .await
            .is_err()
    );
    let disconnected = call(&b, ws, "sync.disconnect", json!({"rootId":bid})).await;
    assert_eq!(disconnected["active"], false);
    assert_eq!(
        call(&b, ws, "root.get", json!({})).await["root"]["rootId"],
        bid
    );
    assert_eq!(fs::read(bob.join(journal)).unwrap(), winner.as_bytes());
    call(&b, ws, "root.clear", json!({})).await;
    assert!(call(&b, ws, "root.get", json!({})).await["root"].is_null());
    assert_eq!(fs::read(alice.join(journal)).unwrap(), winner.as_bytes());
    assert_eq!(fs::read(bob.join(journal)).unwrap(), winner.as_bytes());
    b.stop().await;
    a.stop().await;
    other.stop().await;
}
