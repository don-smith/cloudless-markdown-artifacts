//! One causal register per relative path. A missing blob is a deletion, not an
//! absent download. Clock entries identify random bindings, never device names.
use std::collections::BTreeMap;

use cloudless_package_sdk::capabilities::blobs::BlobDescriptor;
use serde::{Deserialize, Serialize};

use super::{Result, invalid};
use crate::{index, paths, read};

pub const CONFLICTS: &str = "Cloudless Conflicts";
pub const PURPOSE: &str = "markdown-artifacts.file.v1";
// Older readers must skip configuration records, not reject them as invalid files.
pub const RULE_PURPOSE: &str = "markdown-artifacts.rules.v1";

pub fn rule(path: &str) -> bool {
    index::IGNORE_FILES.contains(&path.rsplit('/').next().unwrap_or_default())
}

pub fn limit(path: &str) -> Option<u64> {
    paths::check_relative(path).ok()?;
    if path.split('/').any(|part| {
        [".git", ".hg", ".svn", CONFLICTS]
            .iter()
            .any(|reserved| part.eq_ignore_ascii_case(reserved))
    }) {
        return None;
    }
    if rule(path) {
        return Some(read::MAX_DOCUMENT_BYTES);
    }
    let name = path.rsplit('/').next()?;
    match index::classify(name)? {
        index::Kind::Image => Some(read::MAX_IMAGE_BYTES),
        _ => Some(read::MAX_DOCUMENT_BYTES),
    }
}

pub fn hex(value: &str, size: usize) -> bool {
    value.len() == size
        && value
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

type Clock = BTreeMap<String, u64>;

fn covers(a: &Clock, b: &Clock) -> bool {
    b.iter()
        .all(|(key, count)| a.get(key).is_some_and(|n| n >= count))
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Base {
    pub hash: Option<String>,
    pub clock: Clock,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Change {
    pub path: String,
    pub clock: Clock,
    pub blob: Option<BlobDescriptor>,
}

impl Change {
    pub fn edit(
        path: String,
        base: &Base,
        binding: &str,
        blob: Option<BlobDescriptor>,
    ) -> Result<Self> {
        let mut clock = base.clock.clone();
        let n = clock.entry(binding.into()).or_default();
        *n = n.checked_add(1).ok_or_else(invalid)?;
        let change = Self { path, clock, blob };
        change.validate()?;
        Ok(change)
    }

    pub fn validate(&self) -> Result<()> {
        let max = limit(&self.path).ok_or_else(invalid)?;
        if self.clock.is_empty()
            || self.clock.len() > 128
            || self.clock.iter().any(|(id, n)| !hex(id, 32) || *n == 0)
            || self
                .blob
                .as_ref()
                .is_some_and(|b| b.size > max || !hex(&b.sha256, 64) || !hex(&b.blob_id, 64))
        {
            return Err(invalid());
        }
        Ok(())
    }

    pub fn base(&self) -> Base {
        Base {
            hash: self.blob.as_ref().map(|b| b.sha256.clone()),
            clock: self.clock.clone(),
        }
    }
}

#[derive(Default)]
pub struct Heads(Vec<Change>);

impl Heads {
    pub fn conflicted(&self) -> bool {
        let mut hashes = self
            .0
            .iter()
            .filter_map(|v| v.blob.as_ref().map(|blob| &blob.sha256));
        let first = hashes.next();
        hashes.any(|h| Some(h) != first)
    }

    /// Replay can arrive out of order, including an earlier version after a delete.
    pub fn ingest(&mut self, change: Change) {
        if self
            .0
            .iter()
            .any(|v| v == &change || (v.clock != change.clock && covers(&v.clock, &change.clock)))
        {
            return;
        }
        self.0
            .retain(|v| v.clock == change.clock || !covers(&change.clock, &v.clock));
        self.0.push(change);
    }

    /// Concurrent edits beat a deletion. Choose a deterministic primary; every
    /// other distinct version must be materialized before recording this clock.
    pub fn projection(&self, base: &Base) -> Option<(Base, BTreeMap<String, BlobDescriptor>)> {
        let mut joined = Clock::new();
        let mut files = BTreeMap::new();
        for version in &self.0 {
            for (id, count) in &version.clock {
                let n = joined.entry(id.clone()).or_default();
                *n = (*n).max(*count);
            }
            if let Some(blob) = &version.blob {
                files.insert(blob.sha256.clone(), blob.clone());
            }
        }
        // Never move the disk back to a partial history after a reconnect.
        if !covers(&joined, &base.clock) {
            return None;
        }
        let hash = files.keys().next().cloned();
        Some((
            Base {
                hash,
                clock: joined,
            },
            files,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn invalid_paths_never_select_files() {
        for bad in [
            "../a.md",
            "/a.md",
            ".git/a.md",
            "a/.SVN/a.md",
            "Cloudless Conflicts/a.md",
            "a.bin",
            "a\\b.md",
        ] {
            assert!(limit(bad).is_none(), "{bad}");
        }
        assert!(limit("events.jsonl").is_some());
    }
}
