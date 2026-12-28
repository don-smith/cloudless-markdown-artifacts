//! Folder reconciliation. Only a version actually materialized on this device
//! becomes the parent of a local edit. A newly received record is not a parent.
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::Arc;

use cloudless_package_sdk::{
    CancellationToken,
    capabilities::blobs::{BlobDescriptor, BlobState},
};
use serde::{Deserialize, Serialize};

use super::disk::{self, Scan};
use super::model::{self, Base, Change, Heads};
use super::{Result, blocking, invalid};
use crate::root::storage_failed;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Binding {
    pub schema_version: u32,
    pub root_id: String,
    pub directory: (u64, u64),
    pub token: String,
    pub writer: String,
    pub scope_id: Option<String>,
    pub applied: BTreeMap<String, Base>,
}

pub trait Transport {
    async fn publish(
        &mut self,
        path: &str,
        base: &Base,
        token: &str,
        bytes: Option<Vec<u8>>,
    ) -> Result<Change>;
    async fn prepare(&mut self, blobs: &[BlobDescriptor]) -> Result<()>;
    async fn fetch(&mut self, blob: &BlobDescriptor) -> Result<Option<Vec<u8>>>;
    fn state(&self, _blob: &BlobDescriptor) -> BlobState {
        BlobState::Queued
    }
}

pub struct Replica {
    pub binding: Binding,
    pub folder: PathBuf,
    pub recovery: PathBuf,
    pub heads: BTreeMap<String, Heads>,
    // Per-path outcomes survive queue rotation. Only Binding is persisted.
    pub files: BTreeMap<String, FileState>,
}

pub enum FileState {
    Synced,
    Pending(BlobState),
    LargeImage,
    LargeDocument,
    Ignored,
    ProtectedRule,
    Skipped,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub synced: usize,
    pub remaining: usize,
    pub large_images: usize,
    pub large_documents: usize,
    pub ignored: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protected_rule: Option<String>,
    pub skipped: usize,
    pub failed: usize,
    pub unavailable: usize,
    pub conflicts: usize,
}

impl Replica {
    pub fn summary(&self) -> Summary {
        let mut result = Summary::default();
        for (path, state) in &self.files {
            match state {
                FileState::Synced => result.synced += 1,
                FileState::Pending(state) => {
                    result.remaining += 1;
                    match state {
                        BlobState::Failed => result.failed += 1,
                        BlobState::Unavailable => result.unavailable += 1,
                        _ => (),
                    }
                }
                FileState::LargeImage => result.large_images += 1,
                FileState::LargeDocument => result.large_documents += 1,
                FileState::Ignored => result.ignored += 1,
                FileState::ProtectedRule => result.protected_rule = Some(path.clone()),
                FileState::Skipped => result.skipped += 1,
            }
        }
        result.conflicts = self.heads.values().filter(|h| h.conflicted()).count();
        result
    }

    pub fn ingest(&mut self, change: Change) -> Result<()> {
        change.validate()?;
        self.heads
            .entry(change.path.clone())
            .or_default()
            .ingest(change);
        Ok(())
    }

    async fn scan(&self, cancel: &CancellationToken) -> Result<Arc<Scan>> {
        let (folder, identity, recovery) = (
            self.folder.clone(),
            self.binding.directory,
            self.recovery.clone(),
        );
        let token = cancel.clone();
        blocking(move || Scan::open(folder, identity, recovery, &token).map(Arc::new)).await
    }

    // Reconcile policy before deciding which ordinary files can be published
    // or written. A missing rule blob is not permission to use stale filters.
    async fn rules(
        &mut self,
        transport: &mut impl Transport,
        cancel: &CancellationToken,
        scan: &mut Arc<Scan>,
        progress: &mut Progress,
    ) -> Result<bool> {
        let mut rules = BTreeSet::new();
        for path in scan
            .files
            .ignore_files
            .iter()
            .chain(self.heads.keys())
            .chain(self.binding.applied.keys())
        {
            if model::rule(path) && model::limit(path).is_some() {
                rules.insert((path.matches('/').count(), path.clone()));
            }
        }
        for (_, path) in rules {
            if cancel.is_cancelled() {
                return Ok(false);
            }
            self.files.remove(&path);
            if !scan.accepts(&path) {
                continue;
            }
            let before = self.binding.applied.get(&path).cloned().unwrap_or_default();
            if let Some((next, files)) = self.heads.get(&path).and_then(|h| h.projection(&before))
                && next != before
            {
                for blob in files.values() {
                    transport.prepare(std::slice::from_ref(blob)).await?;
                }
            }
            match self.file(transport, scan.clone(), &path, cancel).await {
                Ok(Outcome::Waiting(state)) => {
                    self.files.insert(path.clone(), FileState::Pending(state));
                    progress.pending.insert(path);
                    return Ok(false);
                }
                Ok(Outcome::ProtectedRule) => {
                    self.files.insert(path, FileState::ProtectedRule);
                    return Ok(false);
                }
                Err(error) if error.code() == "markdown-artifacts.sync_file" => {
                    self.files.insert(path, FileState::Skipped);
                    return Ok(false);
                }
                Err(error) => return Err(error),
                Ok(outcome) => {
                    if self
                        .binding
                        .applied
                        .get(&path)
                        .is_some_and(|base| base != &before)
                    {
                        progress.unsaved += 1;
                    }
                    if matches!(outcome, Outcome::Applied) {
                        *scan = self.scan(cancel).await?;
                    }
                }
            }
        }
        Ok(true)
    }

    pub async fn start_pass(
        &mut self,
        transport: &mut impl Transport,
        cancel: &CancellationToken,
        subset: Option<BTreeSet<String>>,
    ) -> Result<Pass> {
        let mut scan = self.scan(cancel).await?;
        let mut progress = Progress::default();
        if !self
            .rules(transport, cancel, &mut scan, &mut progress)
            .await?
        {
            return Ok(Pass {
                paths: BTreeSet::new(),
                scan,
                progress,
            });
        }
        let subset =
            subset.filter(|paths| progress.unsaved == 0 && !paths.iter().any(|p| model::rule(p)));
        let full = subset.is_none();
        let mut paths = subset.unwrap_or_else(|| {
            scan.files
                .files
                .keys()
                .chain(self.binding.applied.keys())
                .chain(self.heads.keys())
                .cloned()
                .collect()
        });
        if full {
            self.files.retain(|path, _| paths.contains(path));
        }
        paths.retain(|path| {
            if model::rule(path) {
                return false;
            }
            let Some(limit) = model::limit(path) else {
                return false;
            };
            let local = scan.files.files.get(path);
            if let Some(file) = local
                && file.size > limit
            {
                let reason = if file.kind == crate::index::Kind::Image {
                    FileState::LargeImage
                } else {
                    FileState::LargeDocument
                };
                self.files.insert(path.clone(), reason);
                return false;
            }
            let before = self.binding.applied.get(path).cloned().unwrap_or_default();
            let remote = self.heads.get(path).and_then(|h| h.projection(&before));
            let pending = remote.is_some_and(|(next, _)| next != before)
                || local.is_some() != before.hash.is_some();
            // Rechecking a path must not make it disappear from the count.
            // Preserve failure reasons until this path is actually checked.
            if pending {
                if matches!(self.files.get(path), None | Some(FileState::Synced)) {
                    self.files
                        .insert(path.clone(), FileState::Pending(BlobState::Queued));
                }
            } else if before.hash.is_some() {
                self.files.entry(path.clone()).or_insert(FileState::Synced);
            } else {
                self.files.remove(path);
            }
            true
        });
        Ok(Pass {
            paths,
            scan,
            progress,
        })
    }

    // Yield between batches so the worker can acknowledge live records, publish
    // progress and durably checkpoint a prefix before a long pass completes.
    pub async fn batch(
        &mut self,
        transport: &mut impl Transport,
        cancel: &CancellationToken,
        pass: &mut Pass,
    ) -> Result<()> {
        let paths: Vec<_> = (0..BATCH).map_while(|_| pass.paths.pop_first()).collect();
        let scan = pass.scan.clone();
        let (paths, skipped) = blocking(move || {
            let mut skipped = Vec::new();
            let paths = paths
                .into_iter()
                .filter(|path| {
                    if scan.accepts(path) {
                        return true;
                    }
                    skipped.push(path.clone());
                    false
                })
                .collect::<Vec<_>>();
            Ok((paths, skipped))
        })
        .await?;
        for path in skipped {
            let before = self.binding.applied.get(&path).cloned().unwrap_or_default();
            if self
                .heads
                .get(&path)
                .and_then(|h| h.projection(&before))
                .is_some_and(|(next, _)| next.hash.is_some())
            {
                self.files.insert(path, FileState::Ignored);
            } else {
                self.files.remove(&path);
            }
        }
        let mut needed = BTreeMap::new();
        for path in &paths {
            let Some(heads) = self.heads.get(path) else {
                continue;
            };
            let before = self.binding.applied.get(path).cloned().unwrap_or_default();
            if let Some((next, files)) = heads.projection(&before)
                && next != before
            {
                for blob in files.into_values() {
                    needed.insert(blob.blob_id.clone(), blob);
                }
            }
        }
        let descriptors: Vec<_> = needed.into_values().collect();
        let mut remaining = descriptors.as_slice();
        while !remaining.is_empty() {
            if cancel.is_cancelled() {
                return Ok(());
            }
            // Core authenticates every cached blob in a status call. Bound
            // the work as well as the descriptor count, but always admit
            // the first blob so a larger supported document travels alone.
            const STATUS_BYTES: u64 = 8 * 1024 * 1024;
            let mut bytes = 0;
            let mut count = 0;
            for blob in remaining.iter().take(256) {
                if count > 0 && bytes + blob.size > STATUS_BYTES {
                    break;
                }
                bytes += blob.size;
                count += 1;
            }
            let (group, rest) = remaining.split_at(count);
            transport.prepare(group).await?;
            remaining = rest;
        }
        let progress = &mut pass.progress;
        for path in paths {
            if cancel.is_cancelled() {
                break;
            }
            let previous = self.binding.applied.get(&path).cloned();
            match self.file(transport, pass.scan.clone(), &path, cancel).await {
                Ok(Outcome::Waiting(state)) => {
                    self.files.insert(path.clone(), FileState::Pending(state));
                    progress.pending.insert(path.clone());
                }
                Ok(Outcome::ProtectedRule) => return Err(invalid()),
                Ok(Outcome::Changed | Outcome::Applied | Outcome::Unchanged) => {
                    if self
                        .binding
                        .applied
                        .get(&path)
                        .is_some_and(|base| base.hash.is_some())
                    {
                        self.files.insert(path.clone(), FileState::Synced);
                    } else {
                        self.files.remove(&path);
                    }
                }
                Err(error) if error.code() == "markdown-artifacts.sync_file" => {
                    self.files.insert(path.clone(), FileState::Skipped);
                }
                Err(error) => return Err(error),
            }
            if previous.as_ref() != self.binding.applied.get(&path) {
                progress.unsaved += 1;
            }
        }
        Ok(())
    }

    async fn file(
        &mut self,
        transport: &mut impl Transport,
        scan: Arc<Scan>,
        path: &str,
        cancel: &CancellationToken,
    ) -> Result<Outcome> {
        let before = self.binding.applied.get(path).cloned().unwrap_or_default();
        let check = scan.clone();
        let relative = path.to_owned();
        let bytes = blocking(move || {
            if !check.accepts(&relative) {
                return Err(file_error());
            }
            let bytes = check.read(&relative).map_err(|_| file_error())?;
            // Do not infer a deletion from a partial index, nor upload a file
            // skipped by the actual walk (including local ignore rules).
            if bytes.is_some() != check.listed(&relative) {
                return Err(file_error());
            }
            let digest = bytes.as_deref().map(disk::hash);
            Ok((bytes, digest))
        })
        .await?;
        let (bytes, local) = bytes;
        let mut base = before.clone();
        let remote = self
            .heads
            .get(path)
            .and_then(|heads| heads.projection(&base));
        // If an append or disk exchange committed just before a crash, replay
        // can acknowledge those bytes without issuing another edit.
        if local != base.hash
            && !remote.as_ref().is_some_and(|(winner, files)| {
                // Once both versions have been shown, restoring the losing copy
                // is a new local edit, not an unacknowledged replay.
                winner != &before
                    && (winner.hash == local
                        || local.as_ref().is_some_and(|hash| files.contains_key(hash)))
            })
        {
            let change = transport
                .publish(path, &base, &self.binding.writer, bytes)
                .await?;
            base = change.base();
            self.ingest(change)?;
            self.binding.applied.insert(path.to_owned(), base.clone());
        }
        let Some((next, files)) = self
            .heads
            .get(path)
            .and_then(|heads| heads.projection(&base))
        else {
            return Ok(Outcome::Unchanged);
        };
        if next == before && local == next.hash {
            return Ok(Outcome::Unchanged);
        }
        // Fetch all losing versions before advancing the observation clock.
        // Waiting for one blob never blocks unrelated paths.
        for (hash, blob) in &files {
            if Some(hash) == next.hash.as_ref() {
                continue;
            }
            let Some(data) = transport.fetch(blob).await? else {
                return Ok(Outcome::Waiting(transport.state(blob)));
            };
            let check = scan.clone();
            let relative = path.to_owned();
            let token = cancel.clone();
            blocking(move || {
                if token.is_cancelled() {
                    return Err(invalid());
                }
                check.conflict(&relative, &data).map_err(|_| file_error())
            })
            .await?;
        }
        if next.hash != local {
            let incoming = match next.hash.as_ref() {
                None => None,
                Some(hash) => {
                    let Some(data) = transport.fetch(&files[hash]).await? else {
                        return Ok(Outcome::Waiting(transport.state(&files[hash])));
                    };
                    Some(data)
                }
            };
            let relative = path.to_owned();
            let token = cancel.clone();
            let known = model::rule(path).then(|| {
                self.binding
                    .applied
                    .iter()
                    .filter(|(p, _)| !scan.listed(p))
                    .filter_map(|(p, base)| {
                        base.hash.as_ref().map(|hash| (p.clone(), hash.clone()))
                    })
                    .collect()
            });
            let applied = blocking(move || {
                if token.is_cancelled() {
                    return Err(invalid());
                }
                if let Some(known) = known
                    && scan
                        .protects_local_files(&relative, incoming.as_deref(), &known, &token)
                        .map_err(|_| file_error())?
                {
                    if let Some(bytes) = incoming {
                        scan.conflict(&relative, &bytes).map_err(|_| file_error())?;
                    }
                    return Ok(false);
                }
                scan.apply(&relative, local.as_deref(), incoming.as_deref())
                    .map_err(|_| file_error())?;
                Ok(true)
            })
            .await?;
            if !applied {
                return Ok(Outcome::ProtectedRule);
            }
            self.binding.applied.insert(path.into(), next);
            return Ok(Outcome::Applied);
        }
        self.binding.applied.insert(path.into(), next);
        Ok(Outcome::Changed)
    }
}

fn file_error() -> cloudless_package_sdk::BackendError {
    cloudless_package_sdk::BackendError::new(
        "markdown-artifacts.sync_file",
        true,
        serde_json::json!({}),
    )
}

enum Outcome {
    Applied,
    ProtectedRule,
    Unchanged,
    Changed,
    Waiting(BlobState),
}

pub const BATCH: usize = 128;

pub struct Pass {
    scan: Arc<Scan>,
    pub paths: BTreeSet<String>,
    pub progress: Progress,
}

#[derive(Default)]
pub struct Progress {
    pub unsaved: usize,
    pub pending: BTreeSet<String>,
}

impl Binding {
    pub async fn save(&self, data: PathBuf) -> Result<()> {
        let snapshot = self.clone();
        blocking(move || {
            let bytes = serde_json::to_vec(&snapshot).map_err(|_| storage_failed())?;
            cloudless_package_sdk::storage::write_atomic(&data.join("sync.json"), &bytes)
                .map_err(|_| storage_failed())
        })
        .await
    }
}
