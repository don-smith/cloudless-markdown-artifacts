//! The Port Contract through the SDK harness, per actor: every operation's answer, path escapes,
//! a missing folder, paging, and the bounds of every answer. Every request and answer is checked
//! against `ports.json`.

mod support;

use std::fs;
use std::path::Path;
use std::sync::OnceLock;

use base64::Engine as _;
use cloudless_generated_package_backend::ports::{
    ACTOR_UNAUTHORIZED, ASSET_PAGE_BYTES, CONTRACT, PAGE_BYTES, TREE_PAGE,
};
use cloudless_generated_package_backend::{
    INVALID_OFFSET, NOT_FOUND, OUTSIDE_ROOT, REVISION_CHANGED, ROOT_NOT_SET, router,
};
use cloudless_package_contract::port_contract::{CompiledPortContracts, compile_port_contracts};
use cloudless_package_sdk::BackendError;
use cloudless_package_sdk::testing::{Harness, HarnessBuilder};
use serde_json::{Value, json};
use support::{library, library_listing, map};

const ANA: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const BEN: &str = "2222222222222222222222222222222222222222222222222222222222222222";
/// The Host's bound on one encoded Port value.
const PORT_VALUE_BYTES: usize = 256 * 1024;

fn person(key: &str) -> Value {
    json!({ "kind": "person", "identity": key })
}

fn agent() -> Value {
    json!({ "kind": "agent", "principal": "a".repeat(64), "identity": "b".repeat(64) })
}

fn contracts() -> &'static CompiledPortContracts {
    static COMPILED: OnceLock<CompiledPortContracts> = OnceLock::new();
    COMPILED.get_or_init(|| {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let manifest: Value =
            serde_json::from_slice(&fs::read(root.join("cloudless.package.json")).unwrap())
                .unwrap();
        assert_eq!(manifest["portContract"]["path"], "ports.json");
        let ports = fs::read(root.join("ports.json")).unwrap();
        let compiled = compile_port_contracts(&ports).unwrap();
        assert_eq!(manifest["identity"], CONTRACT);
        compiled
    })
}

/// An activated harness on `data`, run by Ana's Installation.
async fn active(data: &Path) -> Harness {
    let mut harness = HarnessBuilder::new(router().into_backend())
        .package_identity(CONTRACT)
        .installation(ANA, "Ana")
        .process_minor(1)
        .data_directory(data)
        .start()
        .await;
    harness.activate().await.unwrap();
    harness
}

/// Calls a query Port as `actor`, checking the request and the answer against the contract.
async fn port(
    harness: &mut Harness,
    actor: &Value,
    name: &str,
    request: Value,
) -> Result<Value, BackendError> {
    contracts()
        .validate(CONTRACT, name, "request", &request)
        .unwrap_or_else(|_| panic!("{name} request breaks the contract: {request}"));
    let answer = harness
        .request(
            "cloudless.port.query.v1",
            json!({ "contract": CONTRACT, "major": 1, "minor": 0, "port": name, "actor": actor, "request": request }),
        )
        .await?;
    assert_eq!(answer["$cloudlessPortEnvelope"], 1, "{answer}");
    let value = answer["$cloudlessPortValue"].clone();
    let size = serde_json::to_vec(&value).unwrap().len();
    assert!(size < PORT_VALUE_BYTES / 2, "{name} answered {size} bytes");
    contracts()
        .validate(CONTRACT, name, "response", &value)
        .unwrap_or_else(|_| panic!("{name} response breaks the contract: {value:#}"));
    Ok(value)
}

async fn refused(harness: &mut Harness, actor: &Value, name: &str, request: Value) -> BackendError {
    port(harness, actor, name, request.clone())
        .await
        .expect_err(&format!("{name} {request} should be refused"))
}

fn write(path: &Path, bytes: &[u8]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, bytes).unwrap();
}

/// Every page of `tree.list`, joined.
async fn whole_tree(harness: &mut Harness, actor: &Value) -> (Vec<Value>, usize) {
    let first = port(harness, actor, "tree.list", json!({})).await.unwrap();
    let revision = first["revision"].clone();
    let mut entries = first["entries"].as_array().unwrap().clone();
    let mut pages = 1;
    let mut next = first["nextOffset"].clone();
    while let Some(offset) = next.as_u64() {
        let page = port(
            harness,
            actor,
            "tree.list",
            json!({ "revision": revision, "offset": offset }),
        )
        .await
        .unwrap();
        assert_eq!(page["offset"], offset);
        entries.extend(page["entries"].as_array().unwrap().iter().cloned());
        next = page["nextOffset"].clone();
        pages += 1;
    }
    (entries, pages)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_guide_is_a_guide_and_every_read_needs_a_folder() {
    let data = tempfile::tempdir().unwrap();
    let mut harness = active(data.path()).await;
    assert!(contracts().has_guide(CONTRACT));
    for actor in [person(ANA), agent()] {
        let guide = port(&mut harness, &actor, "runtime.guide", json!({}))
            .await
            .unwrap();
        assert!(
            guide["markdown"]
                .as_str()
                .unwrap()
                .starts_with("# Markdown Artifacts guide")
        );
        let root = port(&mut harness, &actor, "root.get", json!({}))
            .await
            .unwrap();
        assert_eq!(
            root,
            json!({ "configured": false, "rootId": null, "name": null, "path": null })
        );
        for (name, request) in [
            ("tree.list", json!({})),
            ("document.read", json!({ "path": "README.md" })),
            ("asset.read", json!({ "path": "images/diagram.png" })),
        ] {
            let error = refused(&mut harness, &actor, name, request).await;
            assert_eq!(error.code(), ROOT_NOT_SET, "{name}");
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_person_of_another_installation_is_refused_and_the_folder_cannot_be_changed() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    library(root.path(), outside.path());
    let mut harness = active(data.path()).await;
    map(&mut harness, root.path()).await;
    for name in [
        "runtime.guide",
        "root.get",
        "tree.list",
        "document.read",
        "asset.read",
    ] {
        let request = if name.ends_with(".read") {
            json!({ "path": "README.md" })
        } else {
            json!({})
        };
        let error = refused(&mut harness, &person(BEN), name, request).await;
        assert_eq!(error.code(), ACTOR_UNAUTHORIZED, "{name}");
    }
    // Mapping, clearing, stories and UI state are not Ports.
    for name in [
        "root.set",
        "root.clear",
        "story.open",
        "ui_state.get",
        "tree.snapshot",
    ] {
        let error = harness
            .request(
                "cloudless.port.query.v1",
                json!({ "contract": CONTRACT, "major": 1, "minor": 0, "port": name, "actor": person(ANA), "request": {} }),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code(), "package.unknown_port", "{name}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn root_get_names_the_folder_and_only_a_person_sees_its_path() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    library(root.path(), outside.path());
    let mut harness = active(data.path()).await;
    let mapped = map(&mut harness, root.path()).await;
    let canonical = mapped["root"]["path"].as_str().unwrap();
    let name = Path::new(canonical).file_name().unwrap().to_str().unwrap();

    let ana = port(&mut harness, &person(ANA), "root.get", json!({}))
        .await
        .unwrap();
    assert_eq!(ana["configured"], true);
    assert_eq!(ana["rootId"], mapped["root"]["rootId"]);
    assert_eq!(ana["name"], name);
    assert_eq!(ana["path"], canonical);

    let agent = port(&mut harness, &agent(), "root.get", json!({}))
        .await
        .unwrap();
    assert_eq!(agent["name"], name);
    assert_eq!(agent["rootId"], mapped["root"]["rootId"]);
    assert_eq!(agent["path"], Value::Null);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tree_list_gives_the_readers_listing_with_paths() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    library(root.path(), outside.path());
    let mut harness = active(data.path()).await;
    map(&mut harness, root.path()).await;

    let (entries, pages) = whole_tree(&mut harness, &agent()).await;
    assert_eq!(pages, 1);
    let kinds: Vec<(String, String)> = entries
        .iter()
        .map(|entry| {
            (
                entry["path"].as_str().unwrap().to_owned(),
                entry["kind"].as_str().unwrap().to_owned(),
            )
        })
        .collect();
    // The same rows as the UI's listing, in the same order.
    let names: Vec<(u32, String, String)> = kinds
        .iter()
        .map(|(path, kind)| {
            let depth = u32::try_from(path.matches('/').count()).unwrap();
            let name = path.rsplit('/').next().unwrap().to_owned();
            (depth, name, kind.clone())
        })
        .collect();
    let expected: Vec<(u32, String, String)> = library_listing()
        .into_iter()
        .map(|(depth, name, kind)| (depth, name.to_owned(), kind.to_owned()))
        .collect();
    assert_eq!(names, expected);
    assert!(kinds.contains(&("guides/deep/inner/leaf.md".into(), "markdown".into())));
    let readme = entries
        .iter()
        .find(|entry| entry["path"] == "README.md")
        .unwrap();
    assert_eq!(readme["size"], 10);
    let folder = entries
        .iter()
        .find(|entry| entry["path"] == "guides")
        .unwrap();
    assert_eq!(folder["size"], Value::Null);
    assert!(!kinds.iter().any(|(path, _)| path.starts_with("ignored")
        || path.starts_with(".git/")
        || path == "linked.md"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tree_list_pages_a_large_folder_and_refuses_a_stale_revision() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let count = TREE_PAGE * 2 + 5;
    for index in 0..count {
        write(&root.path().join(format!("notes/n{index}.md")), b"x\n");
    }
    let mut harness = active(data.path()).await;
    map(&mut harness, root.path()).await;

    let (entries, pages) = whole_tree(&mut harness, &person(ANA)).await;
    assert_eq!(entries.len(), count + 1, "the folder and every note");
    assert!(pages >= 3, "{pages} pages");
    assert_eq!(entries[0]["path"], "notes");
    assert_eq!(entries[1]["path"], "notes/n0.md");
    assert_eq!(entries[count]["path"], format!("notes/n{}.md", count - 1));

    let first = port(&mut harness, &person(ANA), "tree.list", json!({}))
        .await
        .unwrap();
    let revision = first["revision"].as_u64().unwrap();
    let error = refused(
        &mut harness,
        &person(ANA),
        "tree.list",
        json!({ "revision": revision + 1, "offset": 1 }),
    )
    .await;
    assert_eq!(error.code(), REVISION_CHANGED);
    assert!(error.retryable());
    let error = refused(
        &mut harness,
        &person(ANA),
        "tree.list",
        json!({ "offset": count + 1 }),
    )
    .await;
    assert_eq!(error.code(), INVALID_OFFSET);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn document_read_pages_a_large_document_byte_for_byte() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    // A four-byte character straddles the first page boundary, and quotes inflate the encoding.
    let mut text = "a".repeat(PAGE_BYTES - 2);
    text.push('😀');
    text.push_str(&"\"quoted\"\n".repeat(30_000));
    write(&root.path().join("big.md"), text.as_bytes());
    let mut harness = active(data.path()).await;
    map(&mut harness, root.path()).await;

    let mut joined = String::new();
    let mut offset = 0;
    let mut pages = 0;
    loop {
        let page = port(
            &mut harness,
            &agent(),
            "document.read",
            json!({ "path": "big.md", "offset": offset }),
        )
        .await
        .unwrap();
        assert_eq!(page["kind"], "markdown");
        assert_eq!(page["offset"], offset);
        assert_eq!(page["size"], text.len());
        joined.push_str(page["text"].as_str().unwrap());
        pages += 1;
        match page["nextOffset"].as_u64() {
            Some(next) => offset = next,
            None => break,
        }
    }
    assert_eq!(joined, text);
    assert!(pages >= 3, "{pages} pages");

    let error = refused(
        &mut harness,
        &agent(),
        "document.read",
        json!({ "path": "big.md", "offset": PAGE_BYTES - 1 }),
    )
    .await;
    assert_eq!(error.code(), INVALID_OFFSET, "inside a character");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reads_refuse_paths_outside_the_folder_and_files_the_listing_does_not_serve() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    library(root.path(), outside.path());
    write(&root.path().join(".env"), b"SECRET=1\n");
    let mut harness = active(data.path()).await;
    map(&mut harness, root.path()).await;

    let readme = port(
        &mut harness,
        &agent(),
        "document.read",
        json!({ "path": "README.md" }),
    )
    .await
    .unwrap();
    assert_eq!(readme["text"], "# Library\n");
    assert_eq!(readme["nextOffset"], Value::Null);
    let html = port(
        &mut harness,
        &agent(),
        "document.read",
        json!({ "path": "story.html" }),
    )
    .await
    .unwrap();
    assert_eq!(html["kind"], "html");

    for name in ["document.read", "asset.read"] {
        for (path, reason) in [
            ("../escape.md", "dot_segment"),
            ("guides/../../escape.md", "dot_segment"),
            ("linked.md", "outside_root"),
        ] {
            let error = refused(&mut harness, &agent(), name, json!({ "path": path })).await;
            assert_eq!(error.code(), OUTSIDE_ROOT, "{name} {path}");
            assert_eq!(error.details()["reason"], reason, "{name} {path}");
        }
    }
    for path in [
        ".env",
        "ignored/secret.md",
        "debug.log",
        ".git/notes.md",
        "binary.bin",
        "images/diagram.png",
        "guides",
        "missing.md",
    ] {
        let error = refused(
            &mut harness,
            &agent(),
            "document.read",
            json!({ "path": path }),
        )
        .await;
        assert_eq!(error.code(), NOT_FOUND, "{path}");
    }
    let error = refused(
        &mut harness,
        &agent(),
        "asset.read",
        json!({ "path": "README.md" }),
    )
    .await;
    assert_eq!(error.code(), NOT_FOUND, "a document is not an asset");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn asset_read_pages_an_image_as_base64() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let mut image = b"\x89PNG\r\n\x1a\n".to_vec();
    image.extend((0..170_000u32).map(|index| (index % 251) as u8));
    write(&root.path().join("images/big.png"), &image);
    write(&root.path().join("images/small.svg"), b"<svg/>\n");
    let mut harness = active(data.path()).await;
    map(&mut harness, root.path()).await;

    let small = port(
        &mut harness,
        &agent(),
        "asset.read",
        json!({ "path": "images/small.svg" }),
    )
    .await
    .unwrap();
    assert_eq!(small["mediaType"], "image/svg+xml");
    assert_eq!(small["nextOffset"], Value::Null);

    let mut joined = Vec::new();
    let mut offset = 0;
    let mut pages = 0;
    loop {
        let page = port(
            &mut harness,
            &person(ANA),
            "asset.read",
            json!({ "path": "images/big.png", "offset": offset }),
        )
        .await
        .unwrap();
        assert_eq!(page["mediaType"], "image/png");
        assert_eq!(page["size"], image.len());
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(page["base64"].as_str().unwrap())
            .unwrap();
        assert!(bytes.len() <= ASSET_PAGE_BYTES);
        joined.extend(bytes);
        pages += 1;
        match page["nextOffset"].as_u64() {
            Some(next) => offset = next,
            None => break,
        }
    }
    assert_eq!(joined, image);
    assert_eq!(pages, 3);
    let error = refused(
        &mut harness,
        &person(ANA),
        "asset.read",
        json!({ "path": "images/big.png", "offset": image.len() }),
    )
    .await;
    assert_eq!(error.code(), INVALID_OFFSET);
}
