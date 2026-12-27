//! Reading text files and images from the mapped folder.
//!
//! A text file is read in chunks of at most [`CHUNK_BYTES`], each cut on a UTF-8 character
//! boundary, so every chunk is valid text and the chunks join to the file's exact bytes. A chunk
//! also ends before its JSON-escaped text passes [`CHUNK_ENCODED_BYTES`], so an escape-heavy
//! file (quoted CSV, short lines, control characters) still answers within the Host's 256 KiB
//! limit on one encoded response. The first
//! chunk checks the whole file is UTF-8, so a file that is not text fails before any of it shows.
//! An image is read whole, at most [`MAX_IMAGE_BYTES`], and returned as a `data:` URL whose media
//! type comes from the file's own first bytes, never its name.
//!
//! Every function here is blocking and runs inside `ctx.blocking`. Nothing here writes.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use base64::Engine as _;
use cloudless_package_sdk::{BackendError, CancellationToken};
use serde::Serialize;
use serde_json::json;

use crate::paths::ResolveError;

/// The file is larger than the reader shows. Not retryable. `details` has `size` and `limit`.
pub const TOO_LARGE: &str = "markdown-artifacts.too_large";
/// The file is not UTF-8 text. Not retryable.
pub const NOT_TEXT: &str = "markdown-artifacts.not_text";
/// The offset is past the end of the file or inside a character: the file changed since an
/// earlier chunk, or the offset was never issued. Not retryable as it is; start from 0.
pub const INVALID_OFFSET: &str = "markdown-artifacts.invalid_offset";

/// The most bytes one `document.read` chunk holds (the contract's `text.maxLength` in characters
/// is the same number, and a character is at least one byte).
pub const CHUNK_BYTES: usize = 192 * 1024;
/// The most bytes one chunk's `text` takes once serialized as a JSON string, quotes included. The
/// Host refuses an encoded response over 256 KiB (`MAX_UI_PAYLOAD_BYTES`) and fails the mount;
/// the last KiB is left for the rest of the response (`size`, `mtime`, `nextOffset` and keys).
pub const CHUNK_ENCODED_BYTES: usize = 255 * 1024;
/// The largest text file the reader reads: 10 MiB, the contract's `size` maximum.
pub const MAX_DOCUMENT_BYTES: u64 = 10 * 1024 * 1024;
/// The largest image `asset.read` returns. Its base64 `data:` URL, prefix included, stays within
/// the contract's `dataUrl.maxLength`.
pub const MAX_IMAGE_BYTES: u64 = 180_000;
/// How much of a file is read between cancellation checks.
const READ_BLOCK_BYTES: usize = 1024 * 1024;

/// One chunk of a text file, as `document.read` answers it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Chunk {
    pub text: String,
    /// The whole file's size in bytes.
    pub size: u64,
    /// The file's modified time in milliseconds since the Unix epoch.
    pub mtime: i64,
    /// Where the next chunk starts, or `None` after the last.
    pub next_offset: Option<u64>,
}

/// One image, as `asset.read` answers it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Image {
    pub data_url: String,
    pub size: u64,
}

fn too_large(size: u64, limit: u64) -> BackendError {
    BackendError::new(TOO_LARGE, false, json!({ "size": size, "limit": limit }))
}

fn not_text() -> BackendError {
    BackendError::new(NOT_TEXT, false, json!({}))
}

fn invalid_offset() -> BackendError {
    BackendError::new(INVALID_OFFSET, false, json!({}))
}

fn cancelled() -> BackendError {
    BackendError::new("cancelled", true, json!({}))
}

/// A read that fails after the path resolved: the file went away, or it cannot be read now.
fn io_error(error: &std::io::Error) -> BackendError {
    if error.kind() == std::io::ErrorKind::NotFound {
        ResolveError::NotFound.error()
    } else {
        BackendError::new(crate::STORAGE_FAILED, true, json!({}))
    }
}

const fn is_continuation(byte: u8) -> bool {
    byte & 0b1100_0000 == 0b1000_0000
}

/// Where a chunk of `buffer`, which starts on a character boundary, ends: at most `limit` bytes
/// in, moved back to the start of a character when byte `limit` continues one. `buffer` holds at
/// least one byte past `limit` when the file goes on, so the boundary is visible.
///
/// It moves back at most three bytes, the most a UTF-8 character continues for; a longer run of
/// continuation bytes is not UTF-8, which the chunk's own check then reports.
#[must_use]
pub fn chunk_end(buffer: &[u8], limit: usize) -> usize {
    if buffer.len() <= limit {
        return buffer.len();
    }
    let mut end = limit;
    while end > limit.saturating_sub(3) && end > 0 && is_continuation(buffer[end]) {
        end -= 1;
    }
    if end == 0 { limit } else { end }
}

/// The bytes `byte` takes inside a JSON string as `serde_json` writes it: `"`, `\` and the
/// control characters with a short escape take two, other control characters take six
/// (`\u00XX`), and every other byte, DEL and non-ASCII included, is written as it is.
#[must_use]
pub const fn escaped_len(byte: u8) -> usize {
    match byte {
        b'"' | b'\\' | 0x08 | 0x0C | b'\n' | b'\r' | b'\t' => 2,
        0x00..=0x1F => 6,
        _ => 1,
    }
}

/// Where a chunk of `buffer`, which starts on a character boundary, ends: at most `raw_limit`
/// bytes in, before its text serialized as a JSON string (quotes included) passes
/// `encoded_budget`, and moved back to the start of a character as [`chunk_end`] does.
#[must_use]
pub fn encoded_chunk_end(buffer: &[u8], raw_limit: usize, encoded_budget: usize) -> usize {
    let scan = buffer.len().min(raw_limit);
    let mut used = 2;
    let mut end = 0;
    while end < scan {
        let cost = escaped_len(buffer[end]);
        if used + cost > encoded_budget {
            break;
        }
        used += cost;
        end += 1;
    }
    chunk_end(buffer, end)
}

/// Reads all of `file`, checking for cancellation between blocks.
fn read_all(
    file: &mut File,
    size: u64,
    cancel: &CancellationToken,
) -> Result<Vec<u8>, BackendError> {
    let mut bytes = Vec::with_capacity(usize::try_from(size).unwrap_or(0));
    let mut block = vec![0; READ_BLOCK_BYTES];
    loop {
        if cancel.is_cancelled() {
            return Err(cancelled());
        }
        let read = file.read(&mut block).map_err(|error| io_error(&error))?;
        if read == 0 {
            return Ok(bytes);
        }
        bytes.extend_from_slice(&block[..read]);
        if bytes.len() as u64 > MAX_DOCUMENT_BYTES {
            // The file grew past the limit after its size was read.
            return Err(too_large(bytes.len() as u64, MAX_DOCUMENT_BYTES));
        }
    }
}

/// Reads up to `limit` bytes of `file` from where it stands.
fn read_up_to(file: &mut File, limit: usize) -> Result<Vec<u8>, BackendError> {
    let mut bytes = Vec::with_capacity(limit);
    file.take(limit as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| io_error(&error))?;
    Ok(bytes)
}

/// Reads the chunk of the text file at `path` that starts at `offset`. `path` is canonical and
/// inside the mapped folder.
///
/// # Errors
///
/// `not_found` for a folder or a file that went away, `too_large` past [`MAX_DOCUMENT_BYTES`],
/// `not_text` for bytes that are not UTF-8 (the whole file is checked when `offset` is 0),
/// `invalid_offset`, `storage_failed` when the file cannot be read, or `cancelled`.
pub fn document(
    path: &Path,
    offset: u64,
    cancel: &CancellationToken,
) -> Result<Chunk, BackendError> {
    document_page(path, offset, CHUNK_BYTES, CHUNK_ENCODED_BYTES, cancel)
}

/// Reads the chunk of the text file at `path` that starts at `offset`, as [`document`] does, with
/// at most `raw_limit` bytes whose JSON-escaped text takes at most `encoded_budget` bytes.
///
/// # Errors
///
/// As [`document`].
pub fn document_page(
    path: &Path,
    offset: u64,
    raw_limit: usize,
    encoded_budget: usize,
    cancel: &CancellationToken,
) -> Result<Chunk, BackendError> {
    let mut file = File::open(path).map_err(|error| io_error(&error))?;
    let metadata = file.metadata().map_err(|error| io_error(&error))?;
    if !metadata.is_file() {
        return Err(ResolveError::NotFound.error());
    }
    let size = metadata.len();
    if size > MAX_DOCUMENT_BYTES {
        return Err(too_large(size, MAX_DOCUMENT_BYTES));
    }
    let mtime = crate::index::mtime_millis(&metadata);
    if offset > size || (offset == size && size > 0) {
        return Err(invalid_offset());
    }

    let buffer = if offset == 0 {
        let whole = read_all(&mut file, size, cancel)?;
        if std::str::from_utf8(&whole).is_err() {
            return Err(not_text());
        }
        whole
    } else {
        file.seek(SeekFrom::Start(offset))
            .map_err(|error| io_error(&error))?;
        // One byte past the chunk shows whether the chunk would end inside a character.
        read_up_to(&mut file, raw_limit + 1)?
    };
    if buffer.first().is_some_and(|byte| is_continuation(*byte)) {
        return Err(invalid_offset());
    }
    let end = encoded_chunk_end(&buffer, raw_limit, encoded_budget);
    let text = std::str::from_utf8(&buffer[..end]).map_err(|_| not_text())?;
    let next = offset + end as u64;
    Ok(Chunk {
        text: text.to_owned(),
        size,
        mtime,
        next_offset: (next < size && end > 0).then_some(next),
    })
}

/// The media type of an image, from its first bytes, or `None` when they name no image the
/// reader shows.
#[must_use]
pub fn sniff_image(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" && matches!(&bytes[8..12], b"avif" | b"avis") {
        return Some("image/avif");
    }
    if bytes.starts_with(b"BM") && bytes.len() >= 14 {
        return Some("image/bmp");
    }
    if is_svg(bytes) {
        return Some("image/svg+xml");
    }
    None
}

/// SVG has no magic number: it is XML text whose first element is `<svg`, after an optional BOM,
/// XML declaration, comments and doctype.
fn is_svg(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(4096)];
    let Ok(text) = std::str::from_utf8(head).or_else(|error| {
        // The 4096-byte window may end inside a character.
        std::str::from_utf8(&head[..error.valid_up_to()])
    }) else {
        return false;
    };
    let mut rest = text.trim_start_matches('\u{feff}').trim_start();
    loop {
        if rest.starts_with("<svg") {
            return true;
        }
        let skipped = if rest.starts_with("<?") {
            rest.find("?>").map(|end| end + 2)
        } else if rest.starts_with("<!--") {
            rest.find("-->").map(|end| end + 3)
        } else if rest.starts_with("<!") {
            rest.find('>').map(|end| end + 1)
        } else {
            None
        };
        match skipped {
            Some(end) => rest = rest[end..].trim_start(),
            None => return false,
        }
    }
}

/// Reads the image at `path`, which is canonical, inside the mapped folder, and listed as an
/// image.
///
/// # Errors
///
/// `not_found` for a folder, a file that went away, or bytes that are not an image the reader
/// shows (`details.reason` is `not_an_image`); `too_large` past [`MAX_IMAGE_BYTES`];
/// `storage_failed`; or `cancelled`.
pub fn image(path: &Path, cancel: &CancellationToken) -> Result<Image, BackendError> {
    let (media, bytes) = image_bytes(path, cancel)?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(Image {
        data_url: format!("data:{media};base64,{encoded}"),
        size: bytes.len() as u64,
    })
}

/// Reads the image at `path`, as [`image`] does, and returns its media type and bytes.
///
/// # Errors
///
/// As [`image`].
pub fn image_bytes(
    path: &Path,
    cancel: &CancellationToken,
) -> Result<(&'static str, Vec<u8>), BackendError> {
    let mut file = File::open(path).map_err(|error| io_error(&error))?;
    let metadata = file.metadata().map_err(|error| io_error(&error))?;
    if !metadata.is_file() {
        return Err(ResolveError::NotFound.error());
    }
    let size = metadata.len();
    if size > MAX_IMAGE_BYTES {
        return Err(too_large(size, MAX_IMAGE_BYTES));
    }
    if cancel.is_cancelled() {
        return Err(cancelled());
    }
    // One byte past the limit shows a file that grew since its size was read.
    let limit = usize::try_from(MAX_IMAGE_BYTES).unwrap_or(usize::MAX) + 1;
    let bytes = read_up_to(&mut file, limit)?;
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err(too_large(bytes.len() as u64, MAX_IMAGE_BYTES));
    }
    let media = sniff_image(&bytes).ok_or_else(|| {
        BackendError::new(crate::NOT_FOUND, false, json!({ "reason": "not_an_image" }))
    })?;
    Ok((media, bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_chunk_never_ends_inside_a_character() {
        // "é" is two bytes, "😀" four.
        let text = "ab😀cd".as_bytes();
        for limit in 1..text.len() {
            let end = chunk_end(text, limit);
            assert!(end <= limit, "limit {limit}");
            assert!(std::str::from_utf8(&text[..end]).is_ok(), "limit {limit}");
        }
        assert_eq!(chunk_end(text, 3), 2, "the emoji starts at byte 2");
        assert_eq!(chunk_end(text, 6), 6, "the emoji ends at byte 6");
        assert_eq!(chunk_end(text, 100), text.len());
        assert_eq!(
            chunk_end("é".as_bytes(), 1),
            1,
            "a lone continuation run is left to the UTF-8 check"
        );
    }

    /// The length `serde_json` gives `text` as a JSON string, quotes included.
    fn encoded(text: &[u8]) -> usize {
        serde_json::to_vec(std::str::from_utf8(text).unwrap())
            .unwrap()
            .len()
    }

    #[test]
    fn escaped_lengths_match_serde_json() {
        for byte in 0..=0x7F_u8 {
            assert_eq!(escaped_len(byte) + 2, encoded(&[byte]), "byte {byte:#04x}");
        }
        assert_eq!(encoded("é😀".as_bytes()), 2 + 6, "non-ASCII is not escaped");
    }

    #[test]
    fn an_encoded_chunk_ends_within_its_budget_on_a_character() {
        // Plain text: the raw limit binds, as before.
        assert_eq!(encoded_chunk_end(b"abcdef", 4, 100), 4);
        assert_eq!(encoded_chunk_end(b"abc", 4, 100), 3);
        // Budget 8 is the quotes and six bytes: exactly six plain bytes, three newlines, or one
        // `\u0001`.
        assert_eq!(encoded_chunk_end(b"abcdefgh", 100, 8), 6);
        assert_eq!(encoded_chunk_end(b"\n\n\n\n", 100, 8), 3);
        assert_eq!(encoded_chunk_end(b"\"\\\"\\", 100, 8), 3);
        assert_eq!(encoded_chunk_end(b"\x01\x01", 100, 8), 1);
        // A six-byte escape that would cross the budget starts the next chunk.
        assert_eq!(encoded_chunk_end(b"abc\x01", 100, 8), 3);
        // A character the budget would split starts the next chunk.
        assert_eq!(encoded_chunk_end("abcd😀".as_bytes(), 100, 8), 4);
        assert_eq!(encoded_chunk_end("abcd😀".as_bytes(), 100, 10), 8);
        for budget in 2..40 {
            let text = "a\"é\n😀\u{1}中\\x".repeat(3);
            let end = encoded_chunk_end(text.as_bytes(), 100, budget);
            assert!(
                encoded(&text.as_bytes()[..end]) <= budget,
                "budget {budget}"
            );
            assert!(
                std::str::from_utf8(&text.as_bytes()[..end]).is_ok(),
                "budget {budget}"
            );
        }
    }

    #[test]
    fn images_are_recognized_by_their_bytes() {
        assert_eq!(sniff_image(b"\x89PNG\r\n\x1a\nrest"), Some("image/png"));
        assert_eq!(sniff_image(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("image/jpeg"));
        assert_eq!(sniff_image(b"GIF89a..."), Some("image/gif"));
        assert_eq!(sniff_image(b"RIFF\0\0\0\0WEBPVP8 "), Some("image/webp"));
        assert_eq!(sniff_image(b"\0\0\0\x1cftypavif\0\0"), Some("image/avif"));
        assert_eq!(
            sniff_image(b"BM\0\0\0\0\0\0\0\0\0\0\0\0"),
            Some("image/bmp")
        );
        assert_eq!(
            sniff_image(b"<svg xmlns='http://www.w3.org/2000/svg'/>"),
            Some("image/svg+xml")
        );
        assert_eq!(
            sniff_image(
                b"\xef\xbb\xbf<?xml version='1.0'?>\n<!-- drawn -->\n<!DOCTYPE svg>\n<svg/>"
            ),
            Some("image/svg+xml")
        );
        assert_eq!(sniff_image(b"<html><svg/></html>"), None);
        assert_eq!(sniff_image(b"plain text"), None);
        assert_eq!(sniff_image(b""), None);
    }
}
