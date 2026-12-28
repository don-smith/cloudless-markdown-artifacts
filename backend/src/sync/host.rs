//! This module is the only sync transport. No Workspace log or blob operations.
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use cloudless_package_sdk::capabilities::{
    blobs::{BlobDescriptor, BlobState, Blobs, PersonBlobs},
    record_log::{
        PersonRecordLog, PersonScopeId, RecordLog, RecordLogEvent, RecordLogSubscription,
    },
};
use cloudless_package_sdk::{Activation, CancellationToken};
use tokio::sync::watch;

use super::model::{self, Base, Change, PURPOSE, RULE_PURPOSE};
use super::replica::{BATCH, Pass, Replica, Transport};
use super::{Result, Status, blocking, disk, invalid};
use crate::{Shared, root::storage_failed};

#[derive(Clone)]
pub struct Grants {
    pub log: RecordLog,
    blobs: Blobs,
}

impl Grants {
    pub fn from(activation: &Activation) -> Result<Self> {
        let init = activation.initialization();
        let client = activation.capabilities();
        Ok(Self {
            log: RecordLog::from_initialization(init, client.clone())?,
            blobs: Blobs::from_initialization(init, client.clone())?,
        })
    }

    pub fn select(&self, scope: PersonScopeId, data: PathBuf) -> Result<Scoped> {
        Ok(Scoped {
            log: self.log.person_scope(scope.clone())?,
            blobs: self.blobs.person_scope(scope)?,
            data,
            retained: BTreeSet::new(),
            states: BTreeMap::new(),
        })
    }
}

pub struct Scoped {
    log: PersonRecordLog,
    blobs: PersonBlobs,
    data: PathBuf,
    retained: BTreeSet<String>,
    states: BTreeMap<String, BlobState>,
}

impl Transport for Scoped {
    async fn publish(
        &mut self,
        path: &str,
        base: &Base,
        token: &str,
        bytes: Option<Vec<u8>>,
    ) -> Result<Change> {
        let blob = if let Some(bytes) = bytes {
            let stage = self.data.join("upload.tmp");
            let size = bytes.len() as u64;
            let digest = blocking(move || {
                cloudless_package_sdk::storage::write_atomic(&stage, &bytes)
                    .map_err(|_| storage_failed())?;
                Ok(disk::hash(&bytes))
            })
            .await?;
            let result = self.blobs.put(&digest, "upload.tmp", &digest, size).await;
            let _ = tokio::fs::remove_file(self.data.join("upload.tmp")).await;
            let blob = result?;
            self.retained.insert(blob.blob_id.clone());
            self.states.insert(blob.blob_id.clone(), BlobState::Present);
            Some(blob)
        } else {
            None
        };
        let change = Change::edit(path.to_owned(), base, token, blob)?;
        let canonical = serde_json::to_vec(&change).map_err(|_| invalid())?;
        let purpose = if model::rule(path) {
            RULE_PURPOSE
        } else {
            PURPOSE
        };
        self.log.append(purpose, &canonical).await?;
        Ok(change)
    }

    async fn prepare(&mut self, blobs: &[BlobDescriptor]) -> Result<()> {
        let new: Vec<_> = blobs
            .iter()
            .filter(|b| !self.retained.contains(&b.blob_id))
            .cloned()
            .collect();
        if !new.is_empty() {
            // Retain replaces an owner. Derive it from the entire sorted set,
            // not a batch number that would release other files on restart.
            let owner = batch_owner(&new);
            self.blobs.retain(&owner, &new, true).await?;
            self.retained.extend(new.into_iter().map(|b| b.blob_id));
        }
        for status in self.blobs.status(blobs).await? {
            self.states.insert(status.blob.blob_id, status.state);
        }
        Ok(())
    }

    fn state(&self, blob: &BlobDescriptor) -> BlobState {
        self.states
            .get(&blob.blob_id)
            .copied()
            .unwrap_or(BlobState::Queued)
    }

    async fn fetch(&mut self, blob: &BlobDescriptor) -> Result<Option<Vec<u8>>> {
        if self.states.get(&blob.blob_id) != Some(&BlobState::Present) {
            return Ok(None);
        }
        let mut bytes = Vec::with_capacity(blob.size as usize);
        for (offset, length) in read_ranges(blob.size) {
            bytes.extend(self.blobs.read(blob, offset, length).await?);
        }
        let expected = blob.sha256.clone();
        blocking(move || {
            if disk::hash(&bytes) != expected {
                return Err(invalid());
            }
            Ok(Some(bytes))
        })
        .await
    }
}

// Core authenticates the whole blob for every range. Request the largest
// range supported by the existing Person grant; the SDK checks reply lengths.
pub(super) fn read_ranges(size: u64) -> impl Iterator<Item = (u64, usize)> {
    const MAX: usize = 512 * 1024;
    (0..size)
        .step_by(MAX)
        .map(move |offset| (offset, MAX.min((size - offset) as usize)))
}

pub(super) fn batch_owner(blobs: &[BlobDescriptor]) -> String {
    let ids: String = blobs.iter().map(|b| b.blob_id.as_str()).collect();
    format!("files-{}", disk::hash(ids.as_bytes()))
}

/// New observations always get a turn. Content that is still in flight is
/// checked round-robin, not re-read in its entirety on every two-second tick.
#[derive(Default)]
pub(super) struct Queue {
    pub changed: BTreeSet<String>,
    waiting: BTreeSet<String>,
    cursor: Option<String>,
}

impl Queue {
    pub fn reset(&mut self) {
        *self = Self::default();
    }

    #[cfg(test)]
    pub fn waiting(&self) -> usize {
        self.waiting.len()
    }

    pub fn defer(&mut self, pending: &mut BTreeSet<String>) {
        self.waiting.append(pending);
    }

    pub fn next(&mut self) -> BTreeSet<String> {
        use std::ops::Bound::{Excluded, Unbounded};
        let mut paths = std::mem::take(&mut self.changed);
        for path in &paths {
            self.waiting.remove(path);
        }
        for _ in 0..1024 {
            let Some(first) = self.waiting.first() else {
                break;
            };
            let path = self
                .cursor
                .as_ref()
                .and_then(|last| {
                    self.waiting
                        .range::<String, _>((Excluded(last), Unbounded))
                        .next()
                })
                .unwrap_or(first)
                .clone();
            self.waiting.remove(&path);
            self.cursor = Some(path.clone());
            paths.insert(path);
        }
        paths
    }
}

pub struct Worker {
    pub data: PathBuf,
    pub grants: Grants,
    pub shared: Arc<Shared>,
    pub status: watch::Sender<Status>,
    pub cancel: CancellationToken,
}

impl Worker {
    fn message(&self, text: impl Into<String>) {
        self.status.send_modify(|s| {
            s.message = text.into();
            s.progress = None;
        });
    }

    pub async fn run(self, mut replica: Replica) {
        while !self.cancel.is_cancelled() {
            let result = self.session(&mut replica).await;
            // Preserve the applied prefix on suspension or a later transfer
            // failure, even if the scan did not finish.
            let checkpoint = replica.binding.save(self.data.clone()).await;
            if let Err(error) = checkpoint.and(result) {
                self.message(format!(
                    "Sync paused ({}). Retrying automatically.",
                    error.code().chars().take(96).collect::<String>()
                ));
            }
            tokio::select! {
                () = self.cancel.cancelled() => break,
                () = tokio::time::sleep(Duration::from_secs(4)) => (),
            }
        }
    }

    async fn session(&self, replica: &mut Replica) -> Result<()> {
        let binding = &mut replica.binding;
        let scope = match &binding.scope_id {
            Some(id) => PersonScopeId::parse(id.clone())?,
            None => {
                // The exact token was saved before launching this worker. A
                // repeated marker is harmless if the first reply was lost.
                let id = self.grants.log.create_person_scope(&binding.token).await?;
                self.grants
                    .log
                    .person_scope(id.clone())?
                    .append("markdown-artifacts.root.v1", b"{}")
                    .await?;
                binding.scope_id = Some(id.as_str().to_owned());
                binding.save(self.data.clone()).await?;
                id
            }
        };
        self.status
            .send_modify(|s| s.scope_id = Some(scope.as_str().to_owned()));
        self.message("Waiting for private folder history…");
        let mut peer = self.grants.select(scope, self.data.clone())?;
        let mut stream = peer.log.subscribe(None).await?;
        let result = self.pump(replica, &mut peer, &mut stream).await;
        stream.close().await;
        result
    }

    async fn pump(
        &self,
        replica: &mut Replica,
        peer: &mut Scoped,
        stream: &mut RecordLogSubscription,
    ) -> Result<()> {
        let mut ready = false;
        let mut full = true;
        let mut queue = Queue::default();
        let mut pass: Option<Pass> = None;
        let mut changes = self.shared.changes.subscribe();
        let mut tick = tokio::time::interval(Duration::from_secs(2));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut last = tokio::time::Instant::now();
        loop {
            tokio::select! {
                () = self.cancel.cancelled() => return Ok(()),
                event = stream.next() => {
                    let delivery = event.ok_or_else(invalid)??;
                    match delivery.event() {
                        RecordLogEvent::Record(row) if row.purpose == PURPOSE || row.purpose == RULE_PURPOSE => {
                            let change: Change = serde_json::from_slice(&row.canonical).map_err(|_| invalid())?;
                            if model::rule(&change.path) != (row.purpose == RULE_PURPOSE) { return Err(invalid()); }
                            if ready && model::rule(&change.path) {
                                self.shared.rules_changed.notify_one();
                            }
                            queue.changed.insert(change.path.clone());
                            replica.ingest(change)?;
                            if !ready && replica.heads.len().is_multiple_of(BATCH) {
                                self.message(format!("Reading sync history: {} paths found…", replica.heads.len()));
                            }
                        }
                        RecordLogEvent::ReplayEnd(end) if end.gap_free => { ready = true; full = true; }
                        RecordLogEvent::ReplayEnd(_) | RecordLogEvent::Warning(_) => return Err(invalid()),
                        _ => (),
                    }
                    delivery.acknowledge().await?;
                }
                () = self.shared.rules_changed.notified() => {
                    // Do not continue a pass with a filter built before the edit.
                    if pass.take().is_some_and(|p| p.progress.unsaved > 0) {
                        replica.binding.save(self.data.clone()).await?;
                    }
                    full = true;
                }
                event = changes.recv() => match event {
                    Ok(change) if !change.truncated => queue.changed.extend(change.changed_paths),
                    _ => full = true,
                },
                _ = tick.tick(), if ready && pass.is_none() => {
                    full |= last.elapsed() >= Duration::from_secs(30);
                    let subset = if full {
                        queue.reset();
                        last = tokio::time::Instant::now();
                        full = false;
                        None
                    } else {
                        let paths = queue.next();
                        if paths.is_empty() { continue; }
                        Some(paths)
                    };
                    peer.states.clear();
                    pass = Some(replica.start_pass(peer, &self.cancel, subset).await?);
                }
                () = tokio::task::yield_now(), if pass.is_some() => {
                    let active = pass.as_mut().ok_or_else(invalid)?;
                    replica.batch(peer, &self.cancel, active).await?;
                    if self.cancel.is_cancelled() { return Ok(()); }
                    let done = active.paths.is_empty();
                    let progress = &mut active.progress;
                    if progress.unsaved >= BATCH || (done && progress.unsaved > 0) {
                        replica.binding.save(self.data.clone()).await?;
                        self.shared.marks.mark();
                        progress.unsaved = 0;
                    }
                    let summary = replica.summary();
                    self.status.send_modify(|s| {
                        s.message = format!("{} files synced, {} remaining", summary.synced, summary.remaining);
                        if done {
                            s.ignored_paths = replica.files.iter()
                                .filter(|(_, state)| matches!(state, super::replica::FileState::Ignored))
                                .map(|(path, _)| path.clone()).collect::<BTreeSet<_>>().into();
                        }
                        s.progress = Some(summary);
                    });
                    if done {
                        queue.defer(&mut progress.pending);
                        pass = None;
                    }
                }
            }
        }
    }
}
