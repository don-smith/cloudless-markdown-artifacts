//! Live refresh: a recursive watcher on the mapped folder, the worker that rescans it, and the
//! `changed` events that follow.
//!
//! Adapted from Skill Sets: `cloudless-skillsets:backend/src/folder/watch.rs` ([`relevant`],
//! [`Marks`], the watcher callback) and `cloudless-skillsets:backend/src/worker.rs` (the
//! [`DEBOUNCE`] and [`PERIOD`] scheduling, the start/stop worker). Skill Sets watches several
//! folders and pings without a payload; this Package watches one root, drops events for paths the
//! listing ignores ([`Filter`]), and sends what changed.
//!
//! A watch event is only a hint. The worker walks the whole root again after [`DEBOUNCE`], and
//! every [`PERIOD`] in any case, and compares the new listing with the last one
//! ([`index::changes`]). When files changed or the revision moved, every `changed` subscriber
//! gets one [`Change`] through a `broadcast` channel of [`CHANGE_BACKLOG`]. A folder that cannot
//! be watched, for example because the inotify limit is reached, is still rescanned every
//! [`PERIOD`], and the listing carries a [`WATCH_UNAVAILABLE`] diagnostic.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;

use cloudless_package_sdk::CancellationToken;
use ignore::Match;
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use notify::event::{AccessKind, AccessMode, EventKind, MetadataKind, ModifyKind};
use notify::{RecommendedWatcher, RecursiveMode, Watcher as _};
use serde::Serialize;
use tokio::sync::{Notify, broadcast};
use tokio::task::JoinHandle;

use crate::index::{self, Diagnostic};
use crate::{Shared, root};

/// How often the root is rescanned while a folder is mapped and the Package is active.
pub const PERIOD: Duration = Duration::from_secs(30);
/// How long watcher hints gather before the root is rescanned.
pub const DEBOUNCE: Duration = Duration::from_millis(300);
/// How many changes a `changed` subscriber may fall behind before it is told it lagged.
pub const CHANGE_BACKLOG: usize = 16;
/// Diagnostic: the folder cannot be watched, so changes appear at the next periodic rescan.
pub const WATCH_UNAVAILABLE: &str = "markdown-artifacts.watch_unavailable";
/// The longest diagnostic message (`diagnostic.message.maxLength`).
const MAX_MESSAGE_CHARS: usize = 512;
/// Version-control folders the listing never descends into.
const VCS_FOLDERS: [&str; 3] = [".git", ".hg", ".svn"];

/// One `markdown-artifacts.changed` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    /// The listing's revision after the change.
    pub revision: u64,
    /// The files added, removed or changed, at most [`index::MAX_CHANGED_PATHS`].
    pub changed_paths: Vec<String>,
    /// More changed than `changed_paths` names, or the subscriber missed changes: read
    /// everything again.
    pub truncated: bool,
}

/// What a `changed` subscriber sends for one broadcast receive: the change itself; after it fell
/// behind, one `truncated` change at `revision()`; and nothing once the channel closed.
pub fn forwarded(
    received: Result<Change, broadcast::error::RecvError>,
    revision: impl FnOnce() -> u64,
) -> Option<Change> {
    match received {
        Ok(change) => Some(change),
        Err(broadcast::error::RecvError::Lagged(_)) => Some(Change {
            revision: revision(),
            changed_paths: Vec::new(),
            truncated: true,
        }),
        Err(broadcast::error::RecvError::Closed) => None,
    }
}

/// Whether a file system event can mean that a file changed. Opening or reading a file (which
/// the scan itself does) never does; without this filter, inotify's open events would make every
/// scan schedule the next one.
#[must_use]
pub fn relevant(kind: &EventKind) -> bool {
    match kind {
        EventKind::Access(AccessKind::Close(AccessMode::Write)) => true,
        EventKind::Access(_)
        | EventKind::Modify(ModifyKind::Metadata(MetadataKind::AccessTime)) => false,
        _ => true,
    }
}

/// Which event paths can change the listing: not inside a version-control folder, not ignored
/// by an ignore file the last walk read, and not an existing file of a kind that is never listed.
///
/// It is a hint filter. A path it wrongly drops is picked up by the next periodic rescan.
#[derive(Debug, Default)]
pub struct Filter {
    root: PathBuf,
    /// Each ignore file with the folder it applies to, deepest first.
    ignores: Vec<(PathBuf, Gitignore)>,
}

impl Filter {
    /// The filter for the canonical folder `root`, from the ignore files at the
    /// `/`-separated relative paths `ignore_files`. Blocking: it reads them.
    #[must_use]
    pub fn new(root: &Path, ignore_files: &[String]) -> Self {
        let mut ignores: Vec<_> = ignore_files
            .iter()
            .filter_map(|relative| {
                let file = root.join(relative);
                let folder = file.parent()?.to_path_buf();
                let mut builder = GitignoreBuilder::new(&folder);
                // A line that cannot be parsed is skipped, as the walk skips it.
                let _ = builder.add(&file);
                let priority = (file.ends_with(".ignore"), folder.components().count());
                Some((priority, (folder, builder.build().ok()?)))
            })
            .collect();
        // `.ignore` has precedence over `.gitignore`; within each kind
        // the nearest directory wins.
        ignores.sort_by_key(|(key, _)| std::cmp::Reverse(*key));
        Self {
            root: root.to_path_buf(),
            ignores: ignores.into_iter().map(|(_, entry)| entry).collect(),
        }
    }

    /// Whether a change at the absolute path `path` can change the listing. Blocking: it looks
    /// at whether `path` is a folder.
    #[must_use]
    pub fn admits(&self, path: &Path) -> bool {
        let Ok(relative) = path.strip_prefix(&self.root) else {
            // The root itself, or a path reported some other way: rescan.
            return true;
        };
        if relative.components().any(|component| {
            component
                .as_os_str()
                .to_str()
                .is_some_and(|name| VCS_FOLDERS.contains(&name))
        }) {
            return false;
        }
        let folder = path.is_dir();
        let name = path.file_name().and_then(|name| name.to_str());
        if name.is_some_and(|name| index::IGNORE_FILES.contains(&name)) {
            return true;
        }
        if path.is_file() && name.is_none_or(|name| index::classify(name).is_none()) {
            return false;
        }
        self.allowed(path, folder)
    }

    /// Rule files control their own directory, but cannot enter a subtree
    /// excluded by an ancestor, even if it does not exist here yet.
    pub fn admits_rule(&self, path: &Path) -> bool {
        let Some(parent) = path.parent() else {
            return false;
        };
        parent
            .ancestors()
            .take_while(|p| *p != self.root)
            .all(|p| self.allowed(p, true))
    }

    fn allowed(&self, path: &Path, folder: bool) -> bool {
        for (base, ignore) in &self.ignores {
            if !path.starts_with(base) || path == base {
                continue;
            }
            match ignore.matched_path_or_any_parents(path, folder) {
                Match::Ignore(_) => return false,
                Match::Whitelist(_) => return true,
                Match::None => {}
            }
        }
        true
    }
}

/// Whether the root was marked since the worker last looked.
#[derive(Default)]
pub struct Marks {
    dirty: AtomicBool,
    wake: Notify,
}

impl Marks {
    /// Marks the root and wakes the worker.
    pub fn mark(&self) {
        self.dirty.store(true, Ordering::SeqCst);
        self.wake.notify_one();
    }

    /// Takes the mark: whether the root was marked.
    pub fn take(&self) -> bool {
        self.dirty.swap(false, Ordering::SeqCst)
    }

    /// Resolves after the next [`Marks::mark`], or at once when one is pending.
    pub async fn woken(&self) {
        self.wake.notified().await;
    }
}

/// The watch worker of one activation: running while a folder is mapped and the Package is
/// neither suspended nor disposed.
#[derive(Default)]
pub struct Worker {
    inner: tokio::sync::Mutex<Running>,
}

#[derive(Default)]
struct Running {
    stopped: bool,
    task: Option<(CancellationToken, JoinHandle<()>)>,
}

impl Running {
    async fn stop(&mut self) {
        if let Some((token, task)) = self.task.take() {
            token.cancel();
            let _ = task.await;
        }
    }

    fn start(&mut self, shared: &Arc<Shared>) {
        if self.stopped || shared.record().is_err() {
            return;
        }
        let token = CancellationToken::new();
        let task = tokio::spawn(run(shared.clone(), token.clone()));
        self.task = Some((token, task));
    }
}

impl Worker {
    /// Starts watching the mapped folder again, after it changed or was cleared. Nothing runs
    /// without a mapped folder, or while the worker is stopped.
    pub async fn restart(&self, shared: &Arc<Shared>) {
        let mut running = self.inner.lock().await;
        running.stop().await;
        running.start(shared);
    }

    /// Stops the worker for a suspend or dispose, and waits for it.
    pub async fn stop(&self) {
        let mut running = self.inner.lock().await;
        running.stopped = true;
        running.stop().await;
    }

    /// Lets the worker run again after a suspend.
    pub async fn resume(&self, shared: &Arc<Shared>) {
        let mut running = self.inner.lock().await;
        running.stopped = false;
        running.stop().await;
        running.start(shared);
    }
}

async fn run(shared: Arc<Shared>, token: CancellationToken) {
    let mut watcher: Option<RecommendedWatcher> = None;
    let mut tick = tokio::time::interval(PERIOD);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            biased;
            () = token.cancelled() => break,
            _ = tick.tick() => {
                // The first tick is at once: watch, then build the listing changes compare with.
                if watcher.is_none() {
                    watcher = watch(&shared, &token).await;
                }
            }
            () = shared.marks.woken() => {
                tokio::select! {
                    biased;
                    () = token.cancelled() => break,
                    () = tokio::time::sleep(DEBOUNCE) => {}
                }
                if !shared.marks.take() {
                    continue;
                }
            }
        }
        shared.marks.take();
        rescan(&shared, &token).await;
    }
    drop(watcher);
}

/// Starts the watcher on the mapped folder, recording why when it cannot.
async fn watch(shared: &Arc<Shared>, token: &CancellationToken) -> Option<RecommendedWatcher> {
    let record = shared.record().ok()?;
    let weak = Arc::downgrade(shared);
    let started = cloudless_package_sdk::blocking(token, move |_| {
        let root = root::open(&record)?;
        Ok(start(&root, weak).map_err(|error| error.to_string()))
    })
    .await;
    match started {
        Ok(Ok(watcher)) => {
            shared.set_watch_failure(None);
            Some(watcher)
        }
        Ok(Err(reason)) => {
            shared.set_watch_failure(Some(unavailable(&reason)));
            None
        }
        // Cancelled, or the root is unavailable: the next tick tries again.
        Err(_) => None,
    }
}

/// The diagnostic for a folder that cannot be watched, because of `reason`.
#[must_use]
pub fn unavailable(reason: &str) -> Diagnostic {
    let message = format!(
        "Changes appear within {} seconds: the folder cannot be watched ({reason}).",
        PERIOD.as_secs()
    );
    Diagnostic {
        code: WATCH_UNAVAILABLE.to_owned(),
        message: Some(message.chars().take(MAX_MESSAGE_CHARS).collect()),
    }
}

fn start(root: &Path, shared: Weak<Shared>) -> notify::Result<RecommendedWatcher> {
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        let Some(shared) = shared.upgrade() else {
            return;
        };
        let wanted = match event {
            Err(_) => true,
            Ok(event) if event.need_rescan() => true,
            Ok(event) if !relevant(&event.kind) => false,
            Ok(event) if event.paths.is_empty() => true,
            Ok(event) => {
                if event.paths.iter().any(|path| {
                    path.file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| index::IGNORE_FILES.contains(&n))
                }) {
                    shared.rules_changed.notify_one();
                }
                let filter = shared.filter();
                event.paths.iter().any(|path| filter.admits(path))
            }
        };
        if wanted {
            shared.marks.mark();
        }
    })?;
    watcher.watch(root, RecursiveMode::Recursive)?;
    Ok(watcher)
}

/// Walks the mapped folder again and tells every subscriber what changed, if anything did.
async fn rescan(shared: &Arc<Shared>, token: &CancellationToken) {
    let Ok(record) = shared.record() else {
        return;
    };
    let _walk = tokio::select! {
        biased;
        () = token.cancelled() => return,
        walk = shared.walks.lock() => walk,
    };
    let (generation, previous) = {
        let catalog = shared.catalog();
        (catalog.generation(), catalog.current())
    };
    let failure = shared.watch_failure();
    let scanned = cloudless_package_sdk::blocking(token, move |cancel| {
        let root = root::open(&record)?;
        let mut listing = index::scan(&root, index::MAX_ENTRIES, cancel)?;
        listing.diagnostics.extend(failure);
        let filter = Filter::new(&root, &listing.ignore_files);
        Ok((listing, filter))
    })
    .await;
    // Cancelled, or the root is unavailable: the listing stays as it was.
    let Ok((listing, filter)) = scanned else {
        return;
    };
    if token.is_cancelled() {
        return;
    }
    shared.set_filter(filter);
    let Some((revision, current)) = shared.catalog().commit(generation, listing) else {
        return;
    };
    // The first listing of this root: there is nothing to compare it with.
    let Some((previous_revision, previous)) = previous else {
        return;
    };
    let changes = index::changes(&previous, &current, index::MAX_CHANGED_PATHS);
    if changes.paths.is_empty() && !changes.truncated && revision == previous_revision {
        return;
    }
    // Having no subscriber is not an error.
    let _ = shared.changes.send(Change {
        revision,
        changed_paths: changes.paths,
        truncated: changes.truncated,
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_and_opens_are_not_file_changes() {
        assert!(!relevant(&EventKind::Access(AccessKind::Open(
            AccessMode::Read
        ))));
        assert!(!relevant(&EventKind::Access(AccessKind::Close(
            AccessMode::Read
        ))));
        assert!(!relevant(&EventKind::Modify(ModifyKind::Metadata(
            MetadataKind::AccessTime
        ))));
        assert!(relevant(&EventKind::Access(AccessKind::Close(
            AccessMode::Write
        ))));
        assert!(relevant(&EventKind::Create(
            notify::event::CreateKind::File
        )));
        assert!(relevant(&EventKind::Remove(notify::event::RemoveKind::Any)));
        assert!(relevant(&EventKind::Modify(ModifyKind::Name(
            notify::event::RenameMode::Both
        ))));
    }

    #[test]
    fn marks_collect_until_taken() {
        let marks = Marks::default();
        assert!(!marks.take());
        marks.mark();
        marks.mark();
        assert!(marks.take());
        assert!(!marks.take());
    }

    #[test]
    fn a_long_reason_is_cut_to_the_message_limit() {
        let diagnostic = unavailable(&"x".repeat(2_000));
        assert_eq!(diagnostic.code, WATCH_UNAVAILABLE);
        assert_eq!(
            diagnostic.message.unwrap().chars().count(),
            MAX_MESSAGE_CHARS
        );
    }
}
