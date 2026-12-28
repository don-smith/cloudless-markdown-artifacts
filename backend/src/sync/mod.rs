//! Opt-in binding for the reader's one mapped folder. Old root.json records
//! remain read-only unless a Person explicitly connects this exact mapping.
mod disk;
mod host;
mod ignored;
mod model;
mod replica;
#[cfg(test)]
mod tests;

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use cloudless_package_sdk::capabilities::record_log::{CatalogCursor, PersonScopeId};
use cloudless_package_sdk::{Activation, BackendError, CancellationToken, Context, Router};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::{Mutex, watch};
use tokio::task::JoinHandle;

use self::host::{Grants, Worker};
use self::replica::{Binding, Replica};
use crate::{Shared, State, root};

type Result<T> = std::result::Result<T, BackendError>;
fn invalid() -> BackendError {
    BackendError::new("markdown-artifacts.sync_invalid", false, json!({}))
}
fn connected() -> BackendError {
    BackendError::new("markdown-artifacts.disconnect_first", false, json!({}))
}

// The worker joins disk operations even during cancellation. Disconnect cannot
// return while a detached blocking task is still changing the mapped folder.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|_| root::storage_failed())?
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Status {
    active: bool,
    scope_id: Option<String>,
    message: String,
    recovery: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    progress: Option<replica::Summary>,
    #[serde(skip)]
    ignored_paths: Arc<std::collections::BTreeSet<String>>,
}

struct Running {
    cancel: CancellationToken,
    task: JoinHandle<()>,
    status: watch::Receiver<Status>,
}

pub(super) struct Manager {
    grants: Option<Grants>,
    data: PathBuf,
    running: Mutex<Option<Running>>,
}

impl Manager {
    pub fn new(activation: &Activation) -> Self {
        Self {
            grants: Grants::from(activation).ok(),
            data: activation.data_directory().to_owned(),
            running: Mutex::new(None),
        }
    }

    fn grants(&self) -> Result<&Grants> {
        self.grants
            .as_ref()
            .ok_or_else(|| BackendError::new("package.capability_not_granted", false, json!({})))
    }

    fn idle(&self) -> Status {
        Status {
            active: false,
            scope_id: None,
            message: "Local only".into(),
            progress: None,
            ignored_paths: Arc::default(),
            recovery: self.data.join("recovery").to_string_lossy().into_owned(),
        }
    }

    pub async fn active(&self) -> Option<Status> {
        self.running
            .lock()
            .await
            .as_ref()
            .map(|running| running.status.borrow().clone())
    }

    async fn status(&self) -> Status {
        self.active().await.unwrap_or_else(|| self.idle())
    }

    pub async fn allow_remap(&self) -> Result<()> {
        if self.running.lock().await.is_some()
            || tokio::fs::try_exists(self.data.join("sync.json"))
                .await
                .map_err(|_| root::storage_failed())?
        {
            return Err(connected());
        }
        Ok(())
    }

    pub async fn resume(&self, shared: &Arc<Shared>) -> Result<()> {
        let path = self.data.join("sync.json");
        let binding: Option<Binding> = blocking(move || match std::fs::read(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|_| invalid()),
            Err(_) => Err(root::storage_failed()),
        })
        .await?;
        if let Some(binding) = binding {
            self.launch(shared, binding).await?;
        }
        Ok(())
    }

    async fn launch(&self, shared: &Arc<Shared>, binding: Binding) -> Result<()> {
        let mut running = self.running.lock().await;
        if running.is_some() {
            return Err(connected());
        }
        let record = checked(shared, &binding.root_id)?;
        if binding.schema_version != 1
            || !model::hex(&binding.token, 32)
            || !model::hex(&binding.writer, 32)
            || binding
                .scope_id
                .as_ref()
                .is_some_and(|id| !model::hex(id, 64))
        {
            return Err(invalid());
        }
        let cancel = CancellationToken::new();
        let (status, receiver) = watch::channel(Status {
            active: true,
            scope_id: binding.scope_id.clone(),
            message: "Starting private sync…".into(),
            ..self.idle()
        });
        let worker = Worker {
            data: self.data.clone(),
            grants: self.grants()?.clone(),
            shared: shared.clone(),
            status,
            cancel: cancel.clone(),
        };
        let replica = Replica {
            folder: record.path.into(),
            recovery: self.data.join("recovery"),
            binding,
            heads: BTreeMap::new(),
            files: BTreeMap::new(),
        };
        *running = Some(Running {
            cancel,
            task: tokio::spawn(worker.run(replica)),
            status: receiver,
        });
        Ok(())
    }

    pub async fn stop(&self) {
        let mut running = self.running.lock().await;
        if let Some(active) = running.as_mut() {
            active.cancel.cancel();
            let _ = (&mut active.task).await;
        }
        *running = None;
    }
}

fn checked(shared: &Shared, id: &str) -> Result<root::RootRecord> {
    let record = shared.record()?;
    if record.root_id != id {
        return Err(invalid());
    }
    Ok(record)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Root {
    root_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Connect {
    root_id: String,
    scope_id: serde_json::Value,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Discover {
    after: Option<String>,
}
#[derive(Serialize)]
struct Page {
    scopes: Vec<String>,
    next: Option<String>,
}

async fn discover(ctx: Context<State>, input: Discover) -> Result<Page> {
    let log = &ctx.state().sync.grants()?.log;
    let after = input.after.map(CatalogCursor::parse).transpose()?;
    if after.is_none() {
        let mut stream = log.subscribe_person_scopes().await?;
        let initial = stream.next().await;
        stream.close().await;
        initial.ok_or_else(invalid)??;
    }
    let page = log.list_person_scopes(after.as_ref()).await?;
    Ok(Page {
        scopes: page.scopes.iter().map(|id| id.as_str().into()).collect(),
        next: page.next.map(|id| id.as_str().into()),
    })
}

async fn connect(ctx: Context<State>, input: Connect) -> Result<Status> {
    let state = ctx.state();
    let _lock = state.writes.lock().await;
    let record = checked(&state.shared, &input.root_id)?;
    let grants = state.sync.grants()?;
    state.sync.allow_remap().await?;
    let scope_id = match input.scope_id {
        serde_json::Value::Null => None,
        serde_json::Value::String(value) => {
            grants.select(
                PersonScopeId::parse(value.clone())?,
                state.data_directory.clone(),
            )?;
            Some(value)
        }
        _ => return Err(invalid()),
    };
    let binding = ctx
        .blocking(move |_| {
            let directory = disk::identity(std::path::Path::new(&record.path))?;
            Ok(Binding {
                schema_version: 1,
                root_id: record.root_id,
                directory,
                token: disk::random()?,
                writer: disk::random()?,
                scope_id,
                applied: BTreeMap::new(),
            })
        })
        .await?;
    binding.save(state.data_directory.clone()).await?;
    state.sync.launch(&state.shared, binding).await?;
    Ok(state.sync.status().await)
}

async fn disconnect(ctx: Context<State>, input: Root) -> Result<Status> {
    let state = ctx.state();
    let _lock = state.writes.lock().await;
    checked(&state.shared, &input.root_id)?;
    state.sync.stop().await;
    match tokio::fs::remove_file(state.data_directory.join("sync.json")).await {
        Ok(()) => (),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(_) => return Err(root::storage_failed()),
    }
    Ok(state.sync.idle())
}

pub(super) fn register(router: Router<State>) -> Router<State> {
    router
        .request("markdown-artifacts.sync.ignored", ignored::inspect)
        .request("markdown-artifacts.sync.discover", discover)
        .request("markdown-artifacts.sync.connect", connect)
        .request("markdown-artifacts.sync.disconnect", disconnect)
        .request(
            "markdown-artifacts.sync.status",
            |ctx: Context<State>, input: Root| async move {
                checked(&ctx.state().shared, &input.root_id)?;
                Ok(ctx.state().sync.status().await)
            },
        )
}
