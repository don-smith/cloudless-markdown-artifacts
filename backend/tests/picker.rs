//! The folder chooser: a build without one refuses at once, and the helper protocol.
//!
//! The protocol parser's tests are copied from Skill Sets with `picker.rs` (its `#[cfg(test)]`
//! module). These drive the subscription through the harness and the helper through the real
//! executable, which dispatches on its argument before any runtime starts.

mod support;

use std::io::{Read, Write};
use std::process::{Command, Stdio};

use cloudless_generated_package_backend::picker::{
    HELPER_ARG, Outcome, PICKER_FAILED, REQUEST, parse_response,
};

const EXECUTABLE: &str = env!("CARGO_BIN_EXE_cloudless-generated-package-backend");

/// Runs the helper with `input` on stdin and returns its output and exit status.
///
/// Stdin stays open until the helper has exited: closing it is the helper's lifeline signal,
/// which would race the answer.
fn helper(input: &[u8]) -> (Vec<u8>, Option<i32>) {
    let mut child = Command::new(EXECUTABLE)
        .arg(HELPER_ARG)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(input).unwrap();
    let mut stdout = Vec::new();
    child
        .stdout
        .take()
        .unwrap()
        .read_to_end(&mut stdout)
        .unwrap();
    let status = child.wait().unwrap();
    drop(stdin);
    (stdout, status.code())
}

#[test]
fn the_helper_refuses_a_request_it_does_not_know() {
    let (stdout, status) = helper(b"{\"version\":2,\"operation\":\"choose-folder\"}\n");

    assert_eq!(status, Some(2));
    assert_eq!(
        stdout,
        b"{\"code\":\"picker_request_invalid\",\"outcome\":\"error\",\"version\":1}\n"
    );
    assert_eq!(parse_response(&stdout).unwrap(), Outcome::Failed);
}

#[test]
fn the_helper_answers_with_one_closed_line() {
    assert_eq!(
        parse_response(b"{\"version\":1,\"outcome\":\"selected\",\"path\":\"/a\"}\n").unwrap(),
        Outcome::Selected("/a".to_owned())
    );
    let refused =
        parse_response(b"{\"version\":1,\"outcome\":\"selected\",\"path\":\"a\"}\n").unwrap_err();
    assert_eq!(refused.code(), PICKER_FAILED);
    assert!(refused.retryable());
}

#[cfg(not(any(target_os = "macos", feature = "linux-desktop-picker")))]
#[test]
fn a_helper_without_a_chooser_answers_unavailable() {
    let (stdout, status) = helper(REQUEST);

    assert_eq!(status, Some(2));
    assert_eq!(
        stdout,
        b"{\"code\":\"picker_unavailable\",\"outcome\":\"error\",\"version\":1}\n"
    );
}

#[cfg(not(any(target_os = "macos", feature = "linux-desktop-picker")))]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_build_without_a_chooser_refuses_the_picker() {
    use cloudless_generated_package_backend::{PICKER_CHOOSE, PICKER_UNAVAILABLE, ROOT_GET};
    use support::{active, empty};

    let data = tempfile::tempdir().unwrap();
    let mut harness = active(data.path()).await;

    let root = harness.request(ROOT_GET, empty()).await.unwrap();
    assert_eq!(root["pickerAvailable"], serde_json::json!(false));

    let Err(refused) = harness.subscribe_confirmed(PICKER_CHOOSE, empty()).await else {
        panic!("the picker must be refused");
    };
    assert_eq!(refused.code(), PICKER_UNAVAILABLE);
    assert!(!refused.retryable());
    harness.shutdown().await.unwrap();
}

#[cfg(any(target_os = "macos", feature = "linux-desktop-picker"))]
#[test]
fn a_build_with_a_chooser_reports_it() {
    assert!(cloudless_generated_package_backend::picker::available());
    let _ = REQUEST;
}
