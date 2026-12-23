//! Reading text files in chunks and listed images as `data:` URLs, and each way a read fails.

mod support;

use std::fs;
use std::path::Path;

use cloudless_generated_package_backend::read::{CHUNK_BYTES, MAX_DOCUMENT_BYTES, MAX_IMAGE_BYTES};
use cloudless_generated_package_backend::{
    ASSET_READ, DOCUMENT_READ, INVALID_OFFSET, NOT_FOUND, NOT_TEXT, OUTSIDE_ROOT, TOO_LARGE,
};
use cloudless_package_sdk::testing::Harness;
use serde_json::{Value, json};
use support::{active, library, map};

fn write(path: &Path, bytes: &[u8]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, bytes).unwrap();
}

async fn read(harness: &mut Harness, path: &str, offset: u64) -> Value {
    harness
        .request(DOCUMENT_READ, json!({ "path": path, "offset": offset }))
        .await
        .unwrap()
}

/// The Host's limit on one encoded UI response (`MAX_UI_PAYLOAD_BYTES` in the Package contract).
const MAX_UI_PAYLOAD_BYTES: usize = 256 * 1024;

async fn refused(harness: &mut Harness, operation: &str, payload: Value) -> (String, bool, Value) {
    let error = harness.request(operation, payload).await.unwrap_err();
    (
        error.code().to_owned(),
        error.retryable(),
        error.details().clone(),
    )
}

/// Reads every chunk of `path` and returns the joined bytes and the chunks' offsets.
async fn read_whole(harness: &mut Harness, path: &str) -> (Vec<u8>, Vec<u64>) {
    let mut bytes = Vec::new();
    let mut offsets = Vec::new();
    let mut offset = 0;
    let first = read(harness, path, 0).await;
    let mut chunk = first.clone();
    loop {
        offsets.push(offset);
        let text = chunk["text"].as_str().unwrap();
        assert!(text.len() <= CHUNK_BYTES, "a chunk holds at most 192 KiB");
        let encoded = serde_json::to_vec(&chunk).unwrap().len();
        assert!(
            encoded <= MAX_UI_PAYLOAD_BYTES,
            "the response at offset {offset} encodes to {encoded} bytes"
        );
        assert!(
            !text.is_empty() || chunk["nextOffset"].is_null(),
            "every chunk makes progress"
        );
        assert_eq!(chunk["size"], first["size"]);
        assert_eq!(chunk["mtime"], first["mtime"]);
        bytes.extend_from_slice(text.as_bytes());
        match chunk["nextOffset"].as_u64() {
            None => return (bytes, offsets),
            Some(next) => {
                assert_eq!(next, offset + text.len() as u64);
                offset = next;
                chunk = read(harness, path, offset).await;
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_large_file_rebuilds_byte_for_byte_across_a_character_on_the_chunk_boundary() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    // A four-byte character straddles the 192 KiB boundary: it starts two bytes before it.
    let mut text = "a".repeat(CHUNK_BYTES - 2);
    text.push('😀');
    let mut line = 0;
    while text.len() < 600_000 {
        text.push_str(&format!("line {line}: é, ü, 中文 and 😀\n"));
        line += 1;
    }
    write(&root.path().join("notes/large.md"), text.as_bytes());
    let mut harness = active(data.path()).await;
    map(&mut harness, root.path()).await;

    let (bytes, offsets) = read_whole(&mut harness, "notes/large.md").await;
    assert_eq!(bytes, text.as_bytes());
    assert_eq!(offsets.len(), 4, "600 KB is four chunks");
    assert_eq!(
        offsets[1],
        (CHUNK_BYTES - 2) as u64,
        "the first chunk ends before the character"
    );

    let first = read(&mut harness, "notes/large.md", 0).await;
    assert_eq!(first["size"], json!(text.len()));
    let modified = fs::metadata(root.path().join("notes/large.md"))
        .unwrap()
        .modified()
        .unwrap()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis();
    assert_eq!(first["mtime"], json!(modified));

    // An offset inside the character, or past the end, was never issued.
    for offset in [
        (CHUNK_BYTES - 1) as u64,
        text.len() as u64,
        text.len() as u64 + 1,
    ] {
        let (code, retryable, _) = refused(
            &mut harness,
            DOCUMENT_READ,
            json!({ "path": "notes/large.md", "offset": offset }),
        )
        .await;
        assert_eq!(code, INVALID_OFFSET, "offset {offset}");
        assert!(!retryable);
    }
    harness.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn escape_heavy_files_stay_within_the_hosts_response_limit() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    // Each JSON-escapes to two bytes per byte (`\n`, `\"`) or six (`\u0001`).
    let newlines = vec![b'\n'; 600_000];
    let quotes = vec![b'"'; 600_000];
    let controls = vec![0x01; 300_000];
    // Quoted CSV with an ANSI escape and multibyte characters, so cuts land beside characters
    // of every width.
    let mut mixed = String::new();
    let mut row = 0;
    while mixed.len() < 900_000 {
        mixed.push_str(&format!(
            "\"{row}\",\"\u{1b}[31mé\u{1b}[0m\",\"中😀\\\"\t\"\r\n"
        ));
        row += 1;
    }
    let files: [(&str, &[u8]); 4] = [
        ("newlines.txt", &newlines),
        ("quotes.csv", &quotes),
        ("controls.log", &controls),
        ("mixed.csv", mixed.as_bytes()),
    ];
    for (name, bytes) in files {
        write(&root.path().join(name), bytes);
    }
    let mut harness = active(data.path()).await;
    map(&mut harness, root.path()).await;

    for (name, bytes) in files {
        let (joined, offsets) = read_whole(&mut harness, name).await;
        assert_eq!(joined, bytes, "{name} rebuilds byte for byte");
        assert!(offsets.len() > 1, "{name} takes more than one chunk");
    }
    harness.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn small_and_empty_files_are_one_chunk() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    write(&root.path().join("README.md"), "# Héllo\n".as_bytes());
    write(&root.path().join("empty.md"), b"");
    write(&root.path().join("notes.txt"), b"plain\n");
    let mut harness = active(data.path()).await;
    map(&mut harness, root.path()).await;

    let readme = read(&mut harness, "README.md", 0).await;
    assert_eq!(readme["text"], json!("# Héllo\n"));
    assert_eq!(readme["size"], json!(9));
    assert_eq!(readme["nextOffset"], Value::Null);

    let empty = read(&mut harness, "empty.md", 0).await;
    assert_eq!(empty["text"], json!(""));
    assert_eq!(empty["size"], json!(0));
    assert_eq!(empty["nextOffset"], Value::Null);

    assert_eq!(
        read(&mut harness, "notes.txt", 0).await["text"],
        json!("plain\n")
    );
    harness.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unreadable_documents_fail_with_a_stable_code() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    library(root.path(), outside.path());
    let oversize = MAX_DOCUMENT_BYTES + 1;
    write(
        &root.path().join("huge.md"),
        &vec![b'a'; usize::try_from(oversize).unwrap()],
    );
    // Valid UTF-8 for the whole first chunk, then a stray byte.
    let mut late = vec![b'a'; CHUNK_BYTES + 10];
    late.push(0xFF);
    write(&root.path().join("late.md"), &late);
    write(&root.path().join("latin1.md"), b"caf\xe9\n");
    std::os::unix::fs::symlink(outside.path(), root.path().join("escape")).unwrap();
    let mut harness = active(data.path()).await;
    map(&mut harness, root.path()).await;

    let document = |path: &str| (DOCUMENT_READ, json!({ "path": path, "offset": 0 }));
    let cases = [
        (document("huge.md"), TOO_LARGE),
        (document("latin1.md"), NOT_TEXT),
        (document("binary.bin"), NOT_TEXT),
        (document("late.md"), NOT_TEXT),
        (document("missing.md"), NOT_FOUND),
        (document("guides"), NOT_FOUND),
        (document("../outside.md"), OUTSIDE_ROOT),
        (document("linked.md"), OUTSIDE_ROOT),
        (document("escape/elsewhere.md"), OUTSIDE_ROOT),
    ];
    for ((operation, payload), expected) in cases {
        let (code, retryable, details) = refused(&mut harness, operation, payload.clone()).await;
        assert_eq!(code, expected, "{payload}");
        assert!(!retryable, "{payload}");
        if expected == TOO_LARGE {
            assert_eq!(
                details,
                json!({ "size": oversize, "limit": MAX_DOCUMENT_BYTES })
            );
        }
    }
    harness.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn listed_images_come_back_as_data_urls_typed_by_their_bytes() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    library(root.path(), outside.path());
    // A PNG named as a JPEG is still a PNG.
    write(
        &root.path().join("images/named.jpg"),
        b"\x89PNG\r\n\x1a\nbytes",
    );
    write(&root.path().join("images/fake.png"), b"not an image");
    write(
        &root.path().join("images/big.png"),
        &[
            b"\x89PNG\r\n\x1a\n".as_slice(),
            &vec![0; usize::try_from(MAX_IMAGE_BYTES).unwrap()],
        ]
        .concat(),
    );
    write(
        &root.path().join("images/limit.png"),
        &[
            b"\x89PNG\r\n\x1a\n".as_slice(),
            &vec![0; usize::try_from(MAX_IMAGE_BYTES).unwrap() - 8],
        ]
        .concat(),
    );
    write(
        &root.path().join("ignored/hidden.png"),
        b"\x89PNG\r\n\x1a\n",
    );
    let mut harness = active(data.path()).await;
    map(&mut harness, root.path()).await;

    let png = harness
        .request(ASSET_READ, json!({ "path": "images/diagram.png" }))
        .await
        .unwrap();
    assert_eq!(
        png,
        json!({ "dataUrl": "data:image/png;base64,iVBORw0KGgo=", "size": 8 })
    );
    let svg = harness
        .request(ASSET_READ, json!({ "path": "images/logo.svg" }))
        .await
        .unwrap();
    assert_eq!(
        svg["dataUrl"],
        json!("data:image/svg+xml;base64,PHN2Zy8+Cg==")
    );
    let named = harness
        .request(ASSET_READ, json!({ "path": "images/named.jpg" }))
        .await
        .unwrap();
    assert!(
        named["dataUrl"]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,")
    );
    let limit = harness
        .request(ASSET_READ, json!({ "path": "images/limit.png" }))
        .await
        .unwrap();
    assert_eq!(limit["size"], json!(MAX_IMAGE_BYTES));

    let asset = |path: &str| json!({ "path": path });
    for (payload, expected) in [
        (asset("images/big.png"), TOO_LARGE),
        (asset("images/fake.png"), NOT_FOUND),
        (asset("images/missing.png"), NOT_FOUND),
        // Listed, but not an image: a document is never read through `asset.read`.
        (asset("README.md"), NOT_FOUND),
        // Present, but ignored, so not listed.
        (asset("ignored/hidden.png"), NOT_FOUND),
        (asset("linked.md"), OUTSIDE_ROOT),
        (asset("../images/diagram.png"), OUTSIDE_ROOT),
    ] {
        let (code, retryable, _) = refused(&mut harness, ASSET_READ, payload.clone()).await;
        assert_eq!(code, expected, "{payload}");
        assert!(!retryable, "{payload}");
    }
    harness.shutdown().await.unwrap();
}
