//! Terminals hosted by the independent runtime: they outlive the window and can be re-attached.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{anyhow, bail, Result};
use brachio_core::status::AgentState;
use brachio_pty::SessionId;
use brachio_runtime::client::{Client, ClientError, Following};
use brachio_runtime::offline_journal::OfflineJournal;
use brachio_runtime::wire::{Action, Reply, ResponseResult, StatusInfo, MAX_MESSAGE};
use serde::{Deserialize, Serialize};
use tauri::async_runtime::{spawn, JoinHandle};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager};
use tokio::sync::{Mutex as AsyncMutex, OnceCell};
use uuid::Uuid;

use crate::runtime_client;
use crate::terminal::{send, send_message, ChannelMessage};
use crate::terminal_status::TerminalStatus;

/// How often a frame that is not yet at a replay boundary is retried.
const FRAME_ATTEMPTS: u32 = 5;
const FRAME_RETRY: Duration = Duration::from_millis(100);

/// What to run for a terminal key.
pub struct Launch {
    /// Directory the program starts in.
    pub cwd: PathBuf,
    /// Program to run.
    pub program: String,
    /// Arguments, one per element.
    pub args: Vec<String>,
    /// `NAME=value` entries.
    pub env: Vec<String>,
    /// Variables of the runtime's own environment the program does not get.
    pub unset: Vec<String>,
    /// Initial height in rows.
    pub rows: u16,
    /// Initial width in columns.
    pub cols: u16,
}

/// Handles of runtime-hosted terminals start here, far above the small numbers the in-app terminal
/// manager hands out. Each runtime numbers its sessions from 1 on its own, and an old runtime
/// can run beside the current one, so a runtime's own session id cannot name a terminal here.
const HOSTED_HANDLE_BASE: u64 = 1 << 40;

/// A terminal this app is attached to, and the runtime that hosts it: after an update that may be
/// an older one than the app would start now.
struct Attached {
    key: String,
    instance: String,
    session_id: u64,
    client: Client,
    pump: JoinHandle<()>,
    /// Cleared while the terminal is parked: output stays in the runtime, only status flows on.
    forwarding: Arc<AtomicBool>,
}

/// What a terminal that is gone last displayed, with how it ended.
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SavedScreen {
    /// Escape sequences that redraw the screen.
    pub ansi: String,
    /// Frame height in rows.
    pub rows: u16,
    /// Frame width in columns.
    pub cols: u16,
    /// Whether the program ended by itself rather than being lost with its runtime.
    pub exited: bool,
    /// Its exit code, when it ended.
    pub exit_code: Option<u32>,
}

fn saved_screen_from(result: ResponseResult) -> Option<SavedScreen> {
    let ResponseResult::Recovered { lost, screen } = result else {
        return None;
    };
    Some(SavedScreen {
        ansi: screen.ansi,
        rows: screen.rows,
        cols: screen.cols,
        exited: lost.exited,
        exit_code: lost.exit_code,
    })
}

/// App state for runtime-hosted terminals. Whether the runtime is used is decided once, so
/// terminals of the two kinds never share the session id space.
#[derive(Default)]
pub struct RuntimeTerminals {
    client: OnceCell<Client>,
    restart: AsyncMutex<()>,
    launch_lock: AsyncMutex<()>,
    attached: Arc<Mutex<HashMap<SessionId, Attached>>>,
    handles: AtomicU64,
}

impl RuntimeTerminals {
    /// Checks whether a key can be reattached without starting another process.
    pub async fn has_session(&self, key: &str) -> Result<bool> {
        let Some(client) = self.client().await? else {
            return Ok(false);
        };
        let (_, existing) = self.locate_with_restart(&client, key).await?;
        Ok(existing.is_some())
    }

    /// Keys of the task's terminals whose program is still running, in the current runtime or an
    /// older one that is still up. The runtime cannot list sessions, so the task's two fixed
    /// terminals and every extra tab it has had are asked for by name. A runtime that is not
    /// running hosts nothing. When the runtime is not used the in-app manager hosts the
    /// terminals, which `Terminals::live_keys_for_task` answers instead.
    ///
    /// # Errors
    /// Fails when a runtime cannot be asked, so the caller can refuse rather than guess.
    pub async fn live_keys_for_task(
        &self,
        task_id: &str,
        extra_tabs: &[String],
    ) -> Result<Vec<String>> {
        Ok(self
            .live_sessions_for_task(task_id, extra_tabs)
            .await?
            .into_iter()
            .map(|(key, _)| key)
            .collect())
    }

    /// Like `live_keys_for_task`, with the process ID of each running terminal's shell.
    ///
    /// # Errors
    /// Fails when a runtime cannot be asked.
    pub async fn live_sessions_for_task(
        &self,
        task_id: &str,
        extra_tabs: &[String],
    ) -> Result<Vec<(String, u32)>> {
        let Some(current) = self.client().await? else {
            return Ok(Vec::new());
        };
        let mut clients = vec![current];
        clients.extend(runtime_client::checked_older_clients().await?);
        let mut live = Vec::new();
        for key in task_terminal_keys(task_id, extra_tabs) {
            for client in &clients {
                let reply = client.call(Action::Inspect { key: key.clone() }).await;
                match reply {
                    Ok(Reply {
                        result: ResponseResult::Success { session, .. },
                        ..
                    }) if !session.exited => {
                        live.push((key.clone(), session.pid));
                        break;
                    }
                    Ok(_) | Err(ClientError::NotRunning) => {}
                    Err(ClientError::Refused(message)) if missing_terminal(&message, &key) => {}
                    Err(error) => return Err(error.into()),
                }
            }
        }
        Ok(live)
    }

    /// The last screen of a terminal that is gone, including screens saved by a retired runtime.
    /// Reading starts nothing.
    ///
    /// # Errors
    /// Fails when a runtime cannot be checked.
    pub async fn saved_screen(&self, key: &str) -> Result<Option<SavedScreen>> {
        if !runtime_client::enabled() {
            return Ok(None);
        }
        let state = brachio_runtime::paths::state_directory().ok();
        saved_screen_in(state.as_deref(), &runtime_client::own_endpoints(), key).await
    }

    /// Attach to the terminal for `key`, starting it when it does not exist. When the shell
    /// is gone but its last screen was kept, that screen is shown first.
    /// A launch is prepared only after the runtime confirms it needs to start a new process.
    /// Returns `None` when the runtime is not used, so the caller can host it in the app.
    ///
    /// # Errors
    /// Fails when the runtime is used but cannot be reached or refuses to start the program.
    pub async fn open(
        &self,
        key: String,
        launch: impl Future<Output = Result<Launch>>,
        channel: Channel<InvokeResponseBody>,
        agent: bool,
    ) -> Result<Option<(SessionId, bool)>> {
        let Some(current) = self.client().await? else {
            return Ok(None);
        };
        let _launch_guard = self.launch_lock.lock().await;
        let adopted = match pending_launch(&key)? {
            Some(record) => {
                settle_launch(&current, &record).await?;
                true
            }
            None => false,
        };
        let (client, existing) = self.locate_with_restart(&current, &key).await?;
        // A launch adopted just now is new to the window, which has seen none of its output.
        let attached = existing.is_some() && !adopted;
        if existing.is_none() {
            show_last_screen(self, &key, &channel).await;
        }
        let reply = match existing {
            Some(reply) => reply,
            None => {
                let launch = launch.await?;
                let hello = client.call(Action::Hello).await?;
                let ResponseResult::Hello { runtime } = hello.result else {
                    bail!("runtime did not provide its protocol version");
                };
                check_runtime_supports(runtime.current_version, &launch)?;
                let record = PendingLaunch {
                    key: key.clone(),
                    instance: hello.instance,
                    operation_id: Uuid::new_v4().to_string(),
                };
                let action = launch_action(&key, launch, &record);
                ensure_request_fits(&action)?;
                save_pending_launch(&record)?;
                let result = match client.call(action).await {
                    Ok(result) => result,
                    Err(ClientError::Refused(message)) => {
                        remove_pending_launch(&record)?;
                        bail!("terminal launch refused: {message}");
                    }
                    Err(error) => return Err(error.into()),
                };
                // The outcome is known now; a failed attach finds the program again by its key.
                remove_pending_launch(&record)?;
                return self
                    .attach_launch_reply(key, client, result, channel, agent, false)
                    .await;
            }
        };
        drop(_launch_guard);
        self.attach_launch_reply(key, client, reply, channel, agent, attached)
            .await
    }

    async fn attach_launch_reply(
        &self,
        key: String,
        client: Client,
        reply: Reply,
        channel: Channel<InvokeResponseBody>,
        agent: bool,
        attached: bool,
    ) -> Result<Option<(SessionId, bool)>> {
        let ResponseResult::Success { session, .. } = reply.result else {
            bail!("the terminal runtime sent an unexpected reply");
        };
        let (first, following) = if attached {
            open_frame(&client, &key).await?
        } else {
            let (first, following) = client
                .follow(Action::Follow {
                    key: key.clone(),
                    after: 0,
                })
                .await?;
            (vec![first], following)
        };
        let id = self.new_handle();
        let session_id = session
            .session_id
            .to_string()
            .parse()
            .map_err(|_| anyhow!("invalid runtime session ID"))?;
        let forwarding = Arc::new(AtomicBool::new(true));
        let reopen = (client.clone(), key.clone());
        self.register(
            id,
            key,
            client,
            (reply.instance, session_id),
            &forwarding,
            pump(
                reopen,
                first,
                following,
                channel,
                agent,
                Arc::clone(&forwarding),
            ),
        )?;
        Ok(Some((id, attached)))
    }

    /// Forget one unknown launch after the user explicitly confirms the duplicate risk.
    pub async fn forget_uncertain_launch(&self, key: &str, operation_id: &str) -> Result<()> {
        let _guard = self.launch_lock.lock().await;
        let record = pending_launch(key)?.ok_or_else(|| anyhow!("No pending launch exists."))?;
        if record.operation_id != operation_id {
            bail!("The pending launch changed. Reopen the terminal to check it again.");
        }
        remove_pending_launch(&record)
    }

    /// Sends input to an attached terminal. `None` when `id` is not runtime-hosted.
    pub async fn write(&self, id: SessionId, data: String) -> Option<Result<()>> {
        let (client, key) = self.target(id).await?;
        for text in input_chunks(&data) {
            if let Err(error) = client
                .call(Action::Write {
                    key: key.clone(),
                    text: text.to_owned(),
                })
                .await
            {
                return Some(Err(error.into()));
            }
        }
        Some(Ok(()))
    }

    /// Resizes an attached terminal. `None` when `id` is not runtime-hosted.
    pub async fn resize(&self, id: SessionId, rows: u16, cols: u16) -> Option<Result<()>> {
        let (client, key) = self.target(id).await?;
        Some(
            client
                .call(Action::Resize { key, rows, cols })
                .await
                .map(|_| ())
                .map_err(Into::into),
        )
    }

    /// Ends the program on purpose. `None` when `id` is not runtime-hosted.
    pub async fn stop(&self, id: SessionId) -> Option<Result<()>> {
        let (client, key, instance, session_id) = {
            let attached = self.attached.lock().ok()?;
            let found = attached.get(&id)?;
            (
                found.client.clone(),
                found.key.clone(),
                found.instance.clone(),
                found.session_id,
            )
        };
        let stopped = client
            .call(Action::StopGuarded {
                key,
                instance,
                session_id,
            })
            .await;
        if stopped.is_ok() {
            self.drop_attachment(id);
        }
        Some(stopped.map(|_| ()).map_err(Into::into))
    }

    /// Stops watching a terminal while its program keeps running in the runtime; opening the same
    /// key again reattaches. The shared client stays open. `None` when `id` is not runtime-hosted.
    pub fn detach(&self, id: SessionId) -> Option<Result<()>> {
        let hosted = self.attached.lock().ok()?.contains_key(&id);
        hosted.then(|| {
            self.drop_attachment(id);
            Ok(())
        })
    }

    /// Keeps a hidden terminal's status flowing without sending its output to the web view, which
    /// lets the UI unmount the terminal. Opening the same key again replaces the parked attachment.
    /// `None` when `id` is not runtime-hosted.
    pub fn park(&self, id: SessionId) -> Option<Result<()>> {
        let attached = self.attached.lock().ok()?;
        let found = attached.get(&id)?;
        found.forwarding.store(false, Ordering::Relaxed);
        Some(Ok(()))
    }

    /// The runtime client, connecting on first use. `None` when the runtime is not used. A failed
    /// connection is not remembered, so the next open tries again.
    async fn client(&self) -> Result<Option<Client>> {
        if !runtime_client::enabled() {
            return Ok(None);
        }
        let client = self.client.get_or_try_init(runtime_client::connect).await?;
        Ok(Some(client.clone()))
    }

    async fn locate_with_restart(
        &self,
        current: &Client,
        key: &str,
    ) -> Result<(Client, Option<Reply>)> {
        match locate(current, key).await {
            Err(ClientError::NotRunning) => {
                // The connector rechecks the endpoint under this lock so concurrent reopens
                // share one start. Only a confirmed missing endpoint is safe to restart.
                let _restart = self.restart.lock().await;
                let current = runtime_client::connect().await?;
                Ok(locate(&current, key).await?)
            }
            result => Ok(result?),
        }
    }

    /// Runs `forward` and records the attachment under `id`; the entry goes away when `forward`
    /// ends, whether the program exited or the stream broke, without touching the program.
    fn register(
        &self,
        id: SessionId,
        key: String,
        client: Client,
        (instance, session_id): (String, u64),
        forwarding: &Arc<AtomicBool>,
        forward: impl Future<Output = ()> + Send + 'static,
    ) -> Result<()> {
        let map = Arc::clone(&self.attached);
        let mut attached = self
            .attached
            .lock()
            .map_err(|_| anyhow!("terminal list lock poisoned"))?;
        // Held until the insert so a pump that ends at once cannot remove before it is added.
        let pump = spawn(async move {
            forward.await;
            if let Ok(mut map) = map.lock() {
                map.remove(&id);
            }
        });
        let replaced: Vec<SessionId> = attached
            .iter()
            .filter(|(_, other)| other.key == key && !other.forwarding.load(Ordering::Relaxed))
            .map(|(old, _)| *old)
            .collect();
        for old in replaced {
            if let Some(parked) = attached.remove(&old) {
                parked.pump.abort();
            }
        }
        attached.insert(
            id,
            Attached {
                key,
                instance,
                session_id,
                client,
                pump,
                forwarding: Arc::clone(forwarding),
            },
        );
        Ok(())
    }

    /// A handle for a newly attached terminal, unique in this app whichever runtime hosts it.
    fn new_handle(&self) -> SessionId {
        SessionId::from_raw(HOSTED_HANDLE_BASE + self.handles.fetch_add(1, Ordering::Relaxed))
    }

    async fn target(&self, id: SessionId) -> Option<(Client, String)> {
        let attached = self.attached.lock().ok()?;
        let found = attached.get(&id)?;
        Some((found.client.clone(), found.key.clone()))
    }

    fn drop_attachment(&self, id: SessionId) {
        let removed = self
            .attached
            .lock()
            .ok()
            .and_then(|mut map| map.remove(&id));
        if let Some(attached) = removed {
            attached.pump.abort();
        }
    }
}

/// Drops the saved screens of a deleted task from this installation's runtime generations.
/// A failure here never undoes the task deletion.
pub async fn forget_task_screens(task_id: &str) {
    let state = brachio_runtime::paths::state_directory().ok();
    forget_task_screens_in(state.as_deref(), &runtime_client::own_endpoints(), task_id).await;
}

/// Reading a retired journal holds its endpoint for a moment. A second caller in this app that
/// probes or takes the endpoint then would fail or skip the journal, so one caller runs at a time
/// and only an owner outside the app can make a journal unavailable.
static RETIRED_JOURNALS: AsyncMutex<()> = AsyncMutex::const_new(());

/// Clears orphaned journals after loading the database, without delaying window setup.
pub(crate) fn prune_retired_journals(app: AppHandle) {
    let endpoints = runtime_client::older_endpoints();
    if endpoints.is_empty() {
        return;
    }
    spawn(async move {
        let result = tauri::async_runtime::spawn_blocking(move || -> Result<HashSet<String>> {
            let database = app.state::<crate::workspace::Database>();
            let connection = database.0.lock().map_err(|error| anyhow!("{error}"))?;
            // Archived tasks still own their saved screens.
            let mut query = connection.prepare("SELECT id FROM tasks")?;
            let rows = query.query_map([], |row| row.get(0))?;
            Ok(rows.collect::<Result<_, _>>()?)
        })
        .await;
        let task_ids = match result {
            Ok(Ok(ids)) => Arc::new(ids),
            Ok(Err(error)) => {
                tracing::warn!(%error, "could not list tasks for retired journal cleanup");
                return;
            }
            Err(error) => {
                tracing::warn!(%error, "could not run retired journal cleanup");
                return;
            }
        };
        let Ok(state) = brachio_runtime::paths::state_directory() else {
            return;
        };
        let _turn = RETIRED_JOURNALS.lock().await;
        for endpoint in endpoints {
            let result = async {
                if let Some(journal) = OfflineJournal::open(&state, &endpoint).await? {
                    let task_ids = Arc::clone(&task_ids);
                    tauri::async_runtime::spawn_blocking(move || journal.prune_orphaned(&task_ids))
                        .await??;
                }
                Ok::<(), anyhow::Error>(())
            }
            .await;
            if let Err(error) = result {
                tracing::warn!(%error, %endpoint, "could not prune orphaned terminal journals");
            }
        }
    });
}

async fn forget_task_screens_in(state: Option<&Path>, endpoints: &[String], task_id: &str) {
    let _turn = RETIRED_JOURNALS.lock().await;
    let prefix = format!("{task_id}:");
    for endpoint in endpoints {
        let client = Client::new(endpoint);
        match forget_runtime_screens(&client, &prefix).await {
            Ok(()) => {}
            Err(ClientError::NotRunning) => {
                if let Some(state) = state {
                    let result = async {
                        match OfflineJournal::open(state, endpoint).await? {
                            Some(journal) => journal.forget_task(task_id)?,
                            None => tracing::warn!(%endpoint, "retired runtime's saved screens are in use elsewhere, so they were kept"),
                        }
                        Ok::<(), std::io::Error>(())
                    }
                    .await;
                    if let Err(error) = result {
                        tracing::warn!(%error, %endpoint, "could not forget the retired runtime's saved screens");
                    }
                }
            }
            Err(ClientError::Refused(reason)) => {
                tracing::debug!(%reason, "runtime kept the deleted task's saved screens");
            }
            Err(error) => {
                tracing::warn!(%error, "could not forget the deleted task's saved screens");
            }
        }
    }
}

async fn forget_runtime_screens(client: &Client, prefix: &str) -> Result<(), ClientError> {
    let hello = client.call(Action::Hello).await?;
    let ResponseResult::Hello { runtime } = hello.result else {
        return Err(ClientError::Unexpected(
            "runtime did not provide its protocol version".into(),
        ));
    };
    if runtime.current_version
        >= (Action::ForgetTask {
            prefix: String::new(),
        })
        .since()
        .0
    {
        client
            .call(Action::ForgetTask {
                prefix: prefix.to_owned(),
            })
            .await?;
        return Ok(());
    }
    // The oldest runtimes that wrote journals can only forget one saved screen at a time.
    let ResponseResult::Lost { lost } = client.call(Action::Lost).await?.result else {
        return Err(ClientError::Unexpected(
            "runtime did not return its saved screens".to_owned(),
        ));
    };
    for record in lost
        .into_iter()
        .filter(|record| record.key.starts_with(prefix))
    {
        client.call(Action::Forget { key: record.key }).await?;
    }
    Ok(())
}

/// The terminal keys a task can have, as the UI and `terminal_authorization` name them.
fn task_terminal_keys(task_id: &str, extra_tabs: &[String]) -> Vec<String> {
    let mut keys = vec![format!("{task_id}:agent"), format!("{task_id}:shell")];
    for tab in extra_tabs {
        keys.push(format!("{task_id}:agent-{tab}"));
        keys.push(format!("{task_id}:shell-{tab}"));
    }
    keys
}

/// Finds the runtime that already hosts `key`: the current one, else an older one that is still
/// running. Only "no such terminal" counts as absent; any other failure stops the open, because
/// starting a second program for the same key would be worse than not opening one.
async fn locate(current: &Client, key: &str) -> Result<(Client, Option<Reply>), ClientError> {
    let inspect = || Action::Inspect {
        key: key.to_owned(),
    };
    match current.call(inspect()).await {
        Ok(reply) => return Ok((current.clone(), Some(reply))),
        Err(ClientError::Refused(message)) if missing_terminal(&message, key) => {}
        Err(error) => return Err(error),
    }
    for old in runtime_client::checked_older_clients().await? {
        match old.call(inspect()).await {
            Ok(reply) => return Ok((old, Some(reply))),
            Err(ClientError::NotRunning) => {}
            Err(ClientError::Refused(message)) if missing_terminal(&message, key) => {}
            Err(error) => return Err(error),
        }
    }
    Ok((current.clone(), None))
}

/// Only the runtime's explicit missing-key response proves this terminal is absent.
fn missing_terminal(message: &str, key: &str) -> bool {
    message == format!("no active terminal for {key}")
}

/// Forgets a recorded launch once the runtime says what became of it.
async fn settle_launch(client: &Client, record: &PendingLaunch) -> Result<()> {
    let outcome = client
        .call(Action::LaunchOutcome {
            instance: record.instance.clone(),
            operation_id: record.operation_id.clone(),
        })
        .await
        .map(|reply| reply.result);
    let reconciled = reconcile_launch(record, outcome)?;
    remove_pending_launch(record)?;
    match reconciled {
        Reconciled::Started => Ok(()),
        Reconciled::NotStarted(error) => bail!("terminal launch failed: {error}"),
    }
}

/// Longest text sent in one write request; a typed-in first prompt can be far larger.
const WRITE_CHUNK_BYTES: usize = 16 * 1024;

/// Split input at character boundaries so each piece fits one runtime request.
fn input_chunks(data: &str) -> impl Iterator<Item = &str> {
    let mut rest = data;
    std::iter::from_fn(move || {
        if rest.is_empty() {
            return None;
        }
        let mut end = rest.len().min(WRITE_CHUNK_BYTES);
        while !rest.is_char_boundary(end) {
            end -= 1;
        }
        let (chunk, tail) = rest.split_at(end);
        rest = tail;
        Some(chunk)
    })
}

/// Refuse a request the runtime would reject before any pending record is saved for it.
fn ensure_request_fits(action: &Action) -> Result<()> {
    // Room for the version field and the line ending around the action.
    let size = serde_json::to_vec(action)?.len() as u64 + 64;
    if size > MAX_MESSAGE {
        bail!(
            "The launch command is too large for the terminal runtime ({size} bytes, limit {MAX_MESSAGE}). Shorten the first prompt."
        );
    }
    Ok(())
}

/// Refuses a launch that the running runtime cannot carry out as asked.
fn check_runtime_supports(current_version: u8, launch: &Launch) -> Result<()> {
    if current_version < 6 {
        bail!("the running terminal runtime cannot safely start a new session; update or restart the runtime");
    }
    if !launch.unset.is_empty() && current_version < brachio_runtime::protocol::UNSET_VARIABLES {
        bail!("RUNTIME_TOO_OLD: the running terminal runtime cannot remove inherited variables, so it cannot keep this account's login separate; end the agents it runs, then reopen the tab");
    }
    Ok(())
}

fn launch_action(key: &str, launch: Launch, pending: &PendingLaunch) -> Action {
    Action::LaunchOnce {
        instance: pending.instance.clone(),
        operation_id: pending.operation_id.clone(),
        key: key.to_owned(),
        cwd: launch.cwd,
        program: launch.program,
        args: launch.args,
        env: launch.env,
        unset: launch.unset,
        rows: launch.rows,
        cols: launch.cols,
    }
}

enum Reconciled {
    Started,
    NotStarted(String),
}

/// Decide what a recorded launch became; anything not provably started or failed stays uncertain.
fn reconcile_launch(
    record: &PendingLaunch,
    outcome: Result<ResponseResult, ClientError>,
) -> Result<Reconciled> {
    match outcome {
        Ok(ResponseResult::LaunchPending { .. }) => bail!("terminal launch is still in progress"),
        Ok(ResponseResult::LaunchCompleted { launch_outcome }) => match *launch_outcome {
            ResponseResult::Error { error } => Ok(Reconciled::NotStarted(error)),
            _ => Ok(Reconciled::Started),
        },
        Ok(_) => bail!("terminal runtime sent an unexpected launch outcome"),
        Err(ClientError::Refused(message))
            if message.contains("launch operation was not observed")
                || message.contains("runtime instance changed")
                || message.contains("requires protocol") =>
        {
            Err(anyhow!("BRACHIO_LAUNCH_UNCERTAIN:{}", record.operation_id))
        }
        Err(error) => Err(error.into()),
    }
}

#[derive(Serialize, Deserialize)]
struct PendingLaunch {
    key: String,
    instance: String,
    operation_id: String,
}

fn pending_dir() -> Result<PathBuf> {
    Ok(brachio_runtime::paths::state_directory()?.join("pending-launches"))
}

fn pending_launch(key: &str) -> Result<Option<PendingLaunch>> {
    pending_launch_in(&pending_dir()?, key)
}

fn pending_launch_in(folder: &Path, key: &str) -> Result<Option<PendingLaunch>> {
    if !folder.exists() {
        return Ok(None);
    }
    let mut found = None;
    for entry in fs::read_dir(folder)? {
        let path = entry?.path();
        // Records are `.json`; a crash can leave the scratch file of a save beside them.
        if path.extension().is_none_or(|extension| extension != "json") {
            continue;
        }
        let bytes = fs::read(&path)?;
        if bytes.len() > 16 * 1024 {
            bail!("pending launch record is too large");
        }
        let record: PendingLaunch = serde_json::from_slice(&bytes)?;
        if record_path(folder, &record)? != path {
            bail!("pending launch record name does not match its operation");
        }
        if record.key == key {
            if found.is_some() {
                bail!("multiple pending launches for the same terminal");
            }
            found = Some(record);
        }
    }
    Ok(found)
}

fn record_path(folder: &Path, record: &PendingLaunch) -> Result<PathBuf> {
    Uuid::parse_str(&record.operation_id)?;
    Ok(folder.join(format!("{}.json", record.operation_id)))
}

fn save_pending_launch(record: &PendingLaunch) -> Result<()> {
    save_pending_launch_in(&pending_dir()?, record)
}

fn save_pending_launch_in(folder: &Path, record: &PendingLaunch) -> Result<()> {
    fs::create_dir_all(folder)?;
    let path = record_path(folder, record)?;
    anyhow::ensure!(!path.exists(), "pending launch record already exists");
    brachio_fs::write_atomic(&path, &serde_json::to_vec(record)?)?;
    Ok(())
}

fn remove_pending_launch(record: &PendingLaunch) -> Result<()> {
    fs::remove_file(record_path(&pending_dir()?, record)?)?;
    Ok(())
}

async fn saved_screen_in(
    state: Option<&Path>,
    endpoints: &[String],
    key: &str,
) -> Result<Option<SavedScreen>> {
    let _turn = RETIRED_JOURNALS.lock().await;
    let mut live_record = None;
    let mut dead_endpoints = Vec::new();
    for endpoint in endpoints {
        let client = Client::new(endpoint);
        match client
            .call(Action::Inspect {
                key: key.to_owned(),
            })
            .await
        {
            Ok(Reply {
                result: ResponseResult::Success { session, .. },
                ..
            }) if !session.exited => {
                return Ok(None);
            }
            Ok(_) | Err(ClientError::Refused(_)) => {}
            Err(ClientError::NotRunning) => {
                dead_endpoints.push(endpoint);
                continue;
            }
            Err(error) => return Err(error.into()),
        }
        match client
            .call(Action::Recover {
                key: key.to_owned(),
            })
            .await
        {
            Ok(reply) => {
                if live_record.is_none() {
                    live_record = saved_screen_from(reply.result);
                }
            }
            Err(ClientError::NotRunning) => dead_endpoints.push(endpoint),
            Err(ClientError::Refused(_)) => {}
            Err(error) => return Err(error.into()),
        }
    }
    if live_record.is_some() {
        return Ok(live_record);
    }
    let Some(state) = state else {
        return Ok(None);
    };
    let mut newest = None;
    for endpoint in dead_endpoints {
        let journal = match OfflineJournal::open(state, endpoint).await {
            Ok(Some(journal)) => journal,
            Ok(None) => continue,
            Err(error) => {
                tracing::warn!(%error, %endpoint, "could not read the retired runtime's saved screens");
                continue;
            }
        };
        if let Some(record) = journal.recover(key) {
            if newest.as_ref().is_none_or(
                |saved: &brachio_runtime::offline_journal::SavedRecord| {
                    saved.saved_at_ms < record.saved_at_ms
                },
            ) {
                newest = Some(record);
            }
        }
    }
    Ok(newest.map(|record| SavedScreen {
        ansi: record.ansi,
        rows: record.rows,
        cols: record.cols,
        exited: record.exited,
        exit_code: record.exit_code,
    }))
}

/// Show what a shell that is gone last displayed, so a restart does not look like a blank slate.
async fn show_last_screen(
    terminals: &RuntimeTerminals,
    key: &str,
    channel: &Channel<InvokeResponseBody>,
) {
    if let Ok(Some(screen)) = terminals.saved_screen(key).await {
        send(channel, InvokeResponseBody::Raw(screen.ansi.into_bytes()));
        send_message(channel, &ChannelMessage::Restored { restored: true });
    }
}

/// Follow from the settled frame, or from the retained history when no frame settles. The replies
/// to show first come in order, before the ones `Following` yields.
async fn open_frame(client: &Client, key: &str) -> Result<(Vec<Reply>, Following), ClientError> {
    for attempt in 0..FRAME_ATTEMPTS {
        match client
            .follow(Action::FollowFrame {
                key: key.to_owned(),
            })
            .await
        {
            Err(ClientError::Refused(reason)) => {
                // A newer runtime refuses only in the middle of an escape sequence, so asking
                // again soon gets a settled frame. An older one refuses for as long as a program
                // is on the full screen, so waiting does not help and the screen is drawn at once.
                if attempt == 0 {
                    let current = offers_full_screen_frames(client).await;
                    tracing::info!(%reason, offers_full_screen_frames = current, "terminal frame refused");
                    if !current {
                        if let Some(opened) = follow_full_screen(client, key).await {
                            return Ok(opened);
                        }
                    }
                }
                tokio::time::sleep(FRAME_RETRY).await;
            }
            Ok((first, following)) => return Ok((vec![first], following)),
            Err(error) => return Err(error),
        }
    }
    tracing::info!("terminal frame never settled, replaying the retained output");
    let (first, following) = client
        .follow(Action::Follow {
            key: key.to_owned(),
            after: 0,
        })
        .await?;
    Ok((vec![first], following))
}

/// Lets the flow tests stand in for a runtime older than this app.
#[cfg(test)]
pub(crate) static PRETEND_OLD_RUNTIME: AtomicBool = AtomicBool::new(false);

/// Whether the runtime offers frames of a full-screen program, judged by the protocol version it
/// speaks. One that cannot be asked is taken as an older one, whose fallback is only tried.
async fn offers_full_screen_frames(client: &Client) -> bool {
    #[cfg(test)]
    if PRETEND_OLD_RUNTIME.load(Ordering::Relaxed) {
        return false;
    }
    match client.call(Action::Hello).await {
        Ok(Reply {
            result: ResponseResult::Hello { runtime },
            ..
        }) => runtime.current_version >= brachio_runtime::protocol::FULL_SCREEN_FRAMES,
        _ => false,
    }
}

/// A runtime older than this app never offers a frame of a full-screen program such as Codex.
/// Replaying the output it kept would then start in the middle of the program's drawing, after
/// the switch to the full screen, and leave the pane blank. Its current frame is drawn instead and
/// output continues from the byte the frame was taken at, which the runtime reads together with
/// the frame. `None` for a normal screen, which the retained history redraws as before.
async fn follow_full_screen(client: &Client, key: &str) -> Option<(Vec<Reply>, Following)> {
    let snapshot = client
        .call(Action::Snapshot {
            key: key.to_owned(),
        })
        .await
        .inspect_err(|error| tracing::info!(%error, "terminal snapshot refused"))
        .ok()?;
    let ResponseResult::Snapshot { session, screen } = &snapshot.result else {
        tracing::info!("terminal snapshot answered with something else");
        return None;
    };
    if !screen.alternate_screen {
        tracing::info!("terminal is on the normal screen, replaying the retained output");
        return None;
    }
    let after = screen.resume_offset.unwrap_or(session.output_bytes);
    tracing::info!(
        frame_bytes = screen.ansi.len(),
        rows = screen.rows,
        cols = screen.cols,
        after,
        "terminal full screen drawn from its snapshot"
    );
    let (first, following) = client
        .follow(Action::Follow {
            key: key.to_owned(),
            after,
        })
        .await
        .inspect_err(|error| tracing::info!(%error, "terminal output after the snapshot refused"))
        .ok()?;
    Some((vec![snapshot, first], following))
}

/// Forward everything the runtime reports to the web view until the program ends.
async fn pump(
    (client, key): (Client, String),
    first: Vec<Reply>,
    mut following: Following,
    channel: Channel<InvokeResponseBody>,
    agent: bool,
    forwarding: Arc<AtomicBool>,
) {
    let mut last_status = None;
    let status = agent.then(|| TerminalStatus::new(channel.clone()));
    let mut live = false;
    let mut next: VecDeque<Reply> = first.into();
    loop {
        while let Some(mut reply) = next.pop_front() {
            let forward = forwarding.load(Ordering::Relaxed);
            if live && forward && skipped_output(&reply) {
                // The runtime dropped output this pane never received. Redraw from a fresh frame
                // instead of showing a screen with a hole in it.
                send_message(&channel, &ChannelMessage::Reset { reset: true });
                match open_frame(&client, &key).await {
                    Ok((frames, resumed)) => {
                        next = frames.into();
                        let Some(frame) = next.pop_front() else {
                            send_message(&channel, &ChannelMessage::Detached { detached: true });
                            return;
                        };
                        reply = frame;
                        following = resumed;
                    }
                    Err(_) => {
                        send_message(&channel, &ChannelMessage::Detached { detached: true });
                        return;
                    }
                }
            }
            if deliver(
                reply,
                &mut last_status,
                &channel,
                status.as_ref(),
                live,
                forward,
            ) {
                return;
            }
            live = true;
        }
        match following.next().await {
            Ok(Some(reply)) => next.push_back(reply),
            Ok(None) | Err(_) => {
                send_message(&channel, &ChannelMessage::Detached { detached: true });
                return;
            }
        }
    }
}

/// Whether the runtime no longer held output this follower had not yet read.
fn skipped_output(reply: &Reply) -> bool {
    matches!(
        &reply.result,
        ResponseResult::Success { output: Some(page), .. } if page.truncated
    )
}

/// Send one reply on; `true` once the program has ended and its output is fully sent.
fn deliver(
    reply: Reply,
    last_status: &mut Option<StatusInfo>,
    channel: &Channel<InvokeResponseBody>,
    status: Option<&TerminalStatus>,
    live: bool,
    forward: bool,
) -> bool {
    let (session, bytes, drained) = match reply.result {
        ResponseResult::Snapshot { session, screen } => (session, screen.ansi.into_bytes(), true),
        ResponseResult::Success { session, output } => match output {
            Some(page) => {
                let drained = page.next == page.end;
                (session, page.bytes, drained)
            }
            None => (session, Vec::new(), true),
        },
        _ => return false,
    };
    if !bytes.is_empty() {
        if let Some(status) = status.filter(|_| live) {
            status.activity();
        }
        if forward {
            send(channel, InvokeResponseBody::Raw(bytes));
        }
    }
    if session.status != *last_status {
        let (state, message) = session
            .status
            .clone()
            .map_or((AgentState::Unknown, None), |status| {
                (status.state, status.message)
            });
        if let Some(status) = status {
            status.osc(state, message);
        }
        *last_status = session.status.clone();
    }
    if session.exited && drained {
        send_message(
            channel,
            &ChannelMessage::Exit {
                exit_code: session.exit_code,
            },
        );
        return true;
    }
    false
}

#[cfg(test)]
mod handle_tests {
    use brachio_pty::SessionId;

    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    use super::{
        locate, spawn, Attached, Client, ClientError, RuntimeTerminals, HOSTED_HANDLE_BASE,
    };

    /// Short enough for the Unix socket path limit on macOS, where temp directories are long.
    fn missing_runtime_name() -> String {
        format!(
            "missing-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..12]
        )
    }

    fn attach_to_dead_runtime(terminals: &RuntimeTerminals) -> SessionId {
        let id = terminals.new_handle();
        let client = Client::new(&missing_runtime_name());
        let pump = spawn(std::future::pending::<()>());
        terminals.attached.lock().expect("lock").insert(
            id,
            Attached {
                key: "test:agent".to_owned(),
                instance: "test".to_owned(),
                session_id: 1,
                client,
                pump,
                forwarding: Arc::new(AtomicBool::new(true)),
            },
        );
        id
    }

    #[tokio::test]
    async fn supported_forget_failure_does_not_use_the_legacy_fallback() {
        use brachio_runtime::wire::{
            read_message, write_message, Response, ResponseResult, RuntimeInfo, MAX_MESSAGE,
            MAX_RESPONSE,
        };
        use interprocess::local_socket::traits::tokio::Listener as _;
        use tokio::io::BufReader;

        let endpoint = missing_runtime_name();
        let listener = brachio_runtime::transport::listen(&endpoint).expect("listen");
        let server = tokio::spawn(async move {
            for index in 0..3 {
                let mut stream = BufReader::new(listener.accept().await.expect("accept"));
                read_message(&mut stream, MAX_MESSAGE)
                    .await
                    .expect("read")
                    .expect("request");
                let result = if index < 2 {
                    ResponseResult::Hello {
                        runtime: RuntimeInfo {
                            pid: 1,
                            oldest_version: 1,
                            current_version: 7,
                            draining: false,
                        },
                    }
                } else {
                    ResponseResult::Error {
                        error: "disk removal failed".into(),
                    }
                };
                write_message(
                    stream.get_mut(),
                    &Response {
                        version: 7,
                        instance: "test",
                        result,
                    },
                    MAX_RESPONSE,
                )
                .await
                .expect("reply");
            }
        });
        let result = super::forget_runtime_screens(&Client::new(&endpoint), "task:").await;
        assert!(
            matches!(result, Err(ClientError::Refused(message)) if message == "disk removal failed")
        );
        server.await.expect("server");
    }

    #[tokio::test]
    async fn older_runtime_uses_the_legacy_forget_fallback() {
        use brachio_runtime::wire::{
            read_message, write_message, Action, Request, Response, ResponseResult, RuntimeInfo,
            MAX_MESSAGE, MAX_RESPONSE,
        };
        use interprocess::local_socket::traits::tokio::Listener as _;
        use tokio::io::BufReader;

        let endpoint = missing_runtime_name();
        let listener = brachio_runtime::transport::listen(&endpoint).expect("listen");
        let server = tokio::spawn(async move {
            for index in 0..3 {
                let mut stream = BufReader::new(listener.accept().await.expect("accept"));
                let bytes = read_message(&mut stream, MAX_MESSAGE)
                    .await
                    .expect("read")
                    .expect("request");
                let request: Request = serde_json::from_slice(&bytes).expect("request JSON");
                let result = if index < 2 {
                    assert!(matches!(request.action, Action::Hello));
                    ResponseResult::Hello {
                        runtime: RuntimeInfo {
                            pid: 1,
                            oldest_version: 1,
                            current_version: 6,
                            draining: false,
                        },
                    }
                } else {
                    assert!(matches!(request.action, Action::Lost));
                    ResponseResult::Lost { lost: vec![] }
                };
                write_message(
                    stream.get_mut(),
                    &Response {
                        version: 6,
                        instance: "test",
                        result,
                    },
                    MAX_RESPONSE,
                )
                .await
                .expect("reply");
            }
        });
        super::forget_runtime_screens(&Client::new(&endpoint), "task:")
            .await
            .expect("legacy fallback");
        server.await.expect("server");
    }

    #[tokio::test]
    async fn detach_drops_the_attachment_without_telling_the_runtime_to_stop() {
        let terminals = RuntimeTerminals::default();
        let id = attach_to_dead_runtime(&terminals);
        // A stop would call the unreachable runtime and fail; a detach must not call it at all.
        assert!(terminals.detach(id).expect("hosted").is_ok());
        assert!(terminals.attached.lock().expect("lock").is_empty());
        assert!(terminals.detach(id).is_none());
    }

    #[tokio::test]
    async fn stop_calls_the_runtime_unlike_detach() {
        let terminals = RuntimeTerminals::default();
        let id = attach_to_dead_runtime(&terminals);
        assert!(terminals.stop(id).await.expect("hosted").is_err());
        assert!(terminals.attached.lock().expect("lock").contains_key(&id));
    }

    #[tokio::test]
    async fn guarded_stop_keeps_attachment_unless_a_success_is_confirmed() {
        use brachio_runtime::wire::{
            read_message, write_message, Response, ResponseResult, RuntimeInfo, SessionInfo,
            MAX_MESSAGE, MAX_RESPONSE,
        };
        use interprocess::local_socket::traits::tokio::Listener as _;
        use tokio::io::BufReader;

        for outcome in ["refuse", "broken", "success"] {
            let endpoint = missing_runtime_name();
            let listener = brachio_runtime::transport::listen(&endpoint).expect("listen");
            let server = tokio::spawn(async move {
                let mut hello = BufReader::new(listener.accept().await.expect("hello connection"));
                read_message(&mut hello, MAX_MESSAGE)
                    .await
                    .expect("read")
                    .expect("hello");
                write_message(
                    hello.get_mut(),
                    &Response {
                        version: 2,
                        instance: "test",
                        result: ResponseResult::Hello {
                            runtime: RuntimeInfo {
                                pid: 1,
                                oldest_version: 1,
                                current_version: 7,
                                draining: false,
                            },
                        },
                    },
                    MAX_RESPONSE,
                )
                .await
                .expect("hello response");
                let mut stop = BufReader::new(listener.accept().await.expect("stop connection"));
                read_message(&mut stop, MAX_MESSAGE)
                    .await
                    .expect("read")
                    .expect("stop request");
                if outcome != "broken" {
                    let result = if outcome == "refuse" {
                        ResponseResult::Error {
                            error: "refused".into(),
                        }
                    } else {
                        ResponseResult::Success {
                            session: SessionInfo {
                                session_id: SessionId::from_raw(1),
                                pid: 1,
                                output_bytes: 0,
                                exited: true,
                                exit_code: Some(0),
                                status: None,
                            },
                            output: None,
                        }
                    };
                    write_message(
                        stop.get_mut(),
                        &Response {
                            version: 7,
                            instance: "test",
                            result,
                        },
                        MAX_RESPONSE,
                    )
                    .await
                    .expect("refusal");
                }
            });
            let terminals = RuntimeTerminals::default();
            let id = attach_to_dead_runtime(&terminals);
            terminals
                .attached
                .lock()
                .expect("lock")
                .get_mut(&id)
                .expect("attachment")
                .client = Client::new(&endpoint);
            assert_eq!(
                terminals.stop(id).await.expect("hosted").is_ok(),
                outcome == "success"
            );
            assert_eq!(
                terminals.attached.lock().expect("lock").contains_key(&id),
                outcome != "success"
            );
            server.await.expect("server");
        }
    }

    #[tokio::test]
    async fn an_attachment_is_released_when_its_pump_ends() {
        let terminals = RuntimeTerminals::default();
        let id = terminals.new_handle();
        let client = Client::new(&missing_runtime_name());
        terminals
            .register(
                id,
                "test:agent".to_owned(),
                client,
                ("test".to_owned(), 1),
                &Arc::new(AtomicBool::new(true)),
                async {},
            )
            .expect("register");
        for _ in 0..100 {
            if terminals.attached.lock().expect("lock").is_empty() {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        panic!("the finished pump left its attachment behind");
    }

    #[tokio::test]
    async fn parking_stops_output_forwarding_but_keeps_the_attachment() {
        let terminals = RuntimeTerminals::default();
        let id = attach_to_dead_runtime(&terminals);
        assert!(terminals.park(id).expect("hosted").is_ok());
        let attached = terminals.attached.lock().expect("lock");
        let found = attached.get(&id).expect("still attached");
        assert!(!found.forwarding.load(Ordering::Relaxed));
    }

    #[tokio::test]
    async fn attaching_a_key_again_replaces_its_parked_attachment_only() {
        let terminals = RuntimeTerminals::default();
        let parked = attach_to_dead_runtime(&terminals);
        let other = attach_to_dead_runtime(&terminals);
        terminals.park(parked).expect("hosted").expect("parked");
        let client = Client::new(&missing_runtime_name());
        let fresh = terminals.new_handle();
        terminals
            .register(
                fresh,
                "test:agent".to_owned(),
                client,
                ("test".to_owned(), 1),
                &Arc::new(AtomicBool::new(true)),
                std::future::pending::<()>(),
            )
            .expect("register");
        let attached = terminals.attached.lock().expect("lock");
        assert!(!attached.contains_key(&parked));
        assert!(attached.contains_key(&other) && attached.contains_key(&fresh));
    }

    #[test]
    fn parking_an_unknown_handle_is_not_hosted() {
        let terminals = RuntimeTerminals::default();
        assert!(terminals
            .park(SessionId::from_raw(HOSTED_HANDLE_BASE + 99))
            .is_none());
    }

    #[test]
    fn detaching_an_unknown_handle_is_not_hosted() {
        let terminals = RuntimeTerminals::default();
        assert!(terminals
            .detach(SessionId::from_raw(HOSTED_HANDLE_BASE + 99))
            .is_none());
    }

    #[tokio::test]
    async fn a_missing_current_runtime_is_distinct_from_a_missing_terminal() {
        let client = Client::new(&missing_runtime_name());
        assert!(matches!(
            locate(&client, "test:agent").await,
            Err(ClientError::NotRunning)
        ));
    }

    #[test]
    fn hosted_terminals_get_distinct_handles_that_cannot_equal_an_in_app_session_id() {
        let terminals = RuntimeTerminals::default();
        let first = terminals.new_handle();
        let second = terminals.new_handle();
        assert_ne!(first, second, "two runtimes can both have a session 1");
        assert!(first > SessionId::from_raw(HOSTED_HANDLE_BASE - 1));
        assert!(first > SessionId::from_raw(1_000_000));
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use brachio_runtime::wire::{
        LostInfo, OutputPage, Reply, ResponseResult, ScreenSnapshot, SessionInfo,
    };

    use super::{
        missing_terminal, saved_screen_from, skipped_output, task_terminal_keys, SavedScreen,
    };

    #[test]
    fn only_an_explicit_missing_key_is_safe_to_ignore() {
        assert!(missing_terminal(
            "no active terminal for task:agent",
            "task:agent"
        ));
        assert!(!missing_terminal(
            "Inspect requires protocol 3",
            "task:agent"
        ));
        assert!(!missing_terminal(
            "no active terminal for another:agent",
            "task:agent"
        ));
    }

    fn journal_screen(
        state: &std::path::Path,
        endpoint: &str,
        key: &str,
        ansi: &str,
        at: u64,
    ) -> std::path::PathBuf {
        use brachio_runtime::paths::{journal_directory, journal_stem};

        let directory = journal_directory(state, endpoint);
        std::fs::create_dir_all(&directory).expect("create test journal folder");
        let path = directory.join(format!("{}.json", journal_stem(key)));
        let record = serde_json::json!({
            "key": key, "ansi": ansi, "rows": 24, "cols": 80, "exited": true,
            "exit_code": 3, "saved_at_ms": at
        });
        std::fs::write(&path, record.to_string()).expect("write saved screen");
        path
    }

    #[tokio::test]
    async fn a_retired_generation_keeps_its_screens_until_task_deletion() {
        let folder = tempfile::tempdir().expect("temporary state folder");
        let state = folder.path();
        let id = uuid::Uuid::new_v4().simple().to_string();
        let prefix = &id[..12];
        let previous = format!("bs-{prefix}-g7");
        let older = format!("bs-{prefix}-g6");
        let unrelated = format!("other-{prefix}-g7");
        let endpoints = [format!("bs-{prefix}-g8"), previous.clone(), older.clone()];
        let screen = journal_screen(state, &previous, "task:agent", "recent screen", 10);
        let old = journal_screen(state, &older, "task:agent", "old screen", 5);
        let closed_tab = journal_screen(state, &older, "task:shell-closed", "old tab", 5);
        let other_task = journal_screen(state, &previous, "task2:agent", "other task", 5);
        let other_install = journal_screen(state, &unrelated, "task:agent", "unrelated", 20);
        let saved = super::saved_screen_in(Some(state), &endpoints, "task:agent")
            .await
            .expect("read retired generation")
            .expect("saved screen");
        assert_eq!(saved.ansi, "recent screen");
        assert_eq!(saved.exit_code, Some(3));

        super::forget_task_screens_in(Some(state), &endpoints, "task").await;
        assert!(!screen.exists());
        assert!(!old.exists());
        assert!(!closed_tab.exists());
        assert!(other_task.exists());
        assert!(other_install.exists());
        assert!(
            super::saved_screen_in(Some(state), &endpoints, "task:agent")
                .await
                .expect("read after cleanup")
                .is_none()
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn simultaneous_reads_of_one_retired_generation_all_find_the_screen() {
        let folder = tempfile::tempdir().expect("temporary state folder");
        let id = uuid::Uuid::new_v4().simple().to_string();
        let endpoint = format!("bs-{}-g7", &id[..12]);
        journal_screen(folder.path(), &endpoint, "task:agent", "first", 10);
        journal_screen(folder.path(), &endpoint, "task:shell", "second", 10);
        let endpoints = [endpoint];
        let state = folder.path().to_path_buf();

        let readers: Vec<_> = (0..16)
            .map(|index| {
                let (state, endpoints) = (state.clone(), endpoints.clone());
                let key = if index % 2 == 0 {
                    "task:agent"
                } else {
                    "task:shell"
                };
                tokio::spawn(async move {
                    let screen = super::saved_screen_in(Some(&state), &endpoints, key).await;
                    (key, screen.expect("read retired generation"))
                })
            })
            .collect();
        for reader in readers {
            let (key, screen) = reader.await.expect("reader finished");
            let expected = if key == "task:agent" {
                "first"
            } else {
                "second"
            };
            assert_eq!(screen.expect("a saved screen").ansi, expected);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_generation_that_cannot_be_checked_is_skipped_not_fatal() {
        use std::os::unix::fs::PermissionsExt;

        let folder = tempfile::tempdir().expect("temporary state folder");
        let id = uuid::Uuid::new_v4().simple().to_string();
        let endpoint = format!("bs-{}-g7", &id[..12]);
        journal_screen(folder.path(), &endpoint, "task:agent", "kept", 10);
        let endpoints = [endpoint];
        let journals = folder.path().join("journals");
        let open = std::fs::Permissions::from_mode(0o700);
        std::fs::set_permissions(&journals, std::fs::Permissions::from_mode(0o000))
            .expect("lock journals folder");

        let blocked = super::saved_screen_in(Some(folder.path()), &endpoints, "task:agent").await;
        std::fs::set_permissions(&journals, open).expect("unlock journals folder");

        assert!(blocked
            .expect("an unreadable generation is not an error")
            .is_none());
        let saved = super::saved_screen_in(Some(folder.path()), &endpoints, "task:agent")
            .await
            .expect("read unlocked generation")
            .expect("saved screen");
        assert_eq!(saved.ansi, "kept");
    }

    #[tokio::test]
    async fn a_runtime_owner_blocks_offline_journal_access() {
        let folder = tempfile::tempdir().expect("temporary state folder");
        let id = uuid::Uuid::new_v4().simple().to_string();
        let endpoint = format!("bs-{}-g7", &id[..12]);
        let record = journal_screen(folder.path(), &endpoint, "task:agent", "saved", 10);
        let listener = brachio_runtime::transport::listen(&endpoint).expect("endpoint owner");

        assert!(super::OfflineJournal::open(folder.path(), &endpoint)
            .await
            .expect("check endpoint ownership")
            .is_none());
        assert!(record.exists());
        drop(listener);
    }

    fn page_reply(truncated: bool) -> Reply {
        Reply {
            version: 1,
            instance: "i".into(),
            result: ResponseResult::Success {
                session: SessionInfo {
                    session_id: serde_json::from_str("1").expect("session id"),
                    pid: 7,
                    output_bytes: 300_000,
                    exited: false,
                    exit_code: None,
                    status: None,
                },
                output: Some(OutputPage {
                    start: 40_000,
                    next: 48_000,
                    end: 300_000,
                    truncated,
                    bytes: Vec::new(),
                }),
            },
        }
    }

    #[test]
    fn a_page_that_starts_after_the_requested_offset_means_output_was_skipped() {
        assert!(skipped_output(&page_reply(true)));
        assert!(!skipped_output(&page_reply(false)));
    }

    #[test]
    fn a_recovered_screen_keeps_its_frame_and_how_the_program_ended() {
        let result = ResponseResult::Recovered {
            lost: LostInfo {
                key: "t1:agent".into(),
                cwd: PathBuf::from("w"),
                former_instance: "i".into(),
                former_pid: 7,
                exited: true,
                exit_code: Some(2),
                output_bytes: 9,
                saved_at_ms: 1,
            },
            screen: ScreenSnapshot {
                ansi: "done".into(),
                cursor: (0, 4),
                rows: 24,
                cols: 80,
                alternate_screen: false,
                resume_offset: None,
            },
        };
        assert_eq!(
            saved_screen_from(result),
            Some(SavedScreen {
                ansi: "done".into(),
                rows: 24,
                cols: 80,
                exited: true,
                exit_code: Some(2),
            })
        );
        assert_eq!(
            saved_screen_from(ResponseResult::Lost { lost: vec![] }),
            None
        );
    }

    #[test]
    fn a_task_names_its_fixed_terminals_and_every_extra_tab() {
        assert_eq!(
            task_terminal_keys("t1", &["abc".to_owned(), "old".to_owned()]),
            [
                "t1:agent",
                "t1:shell",
                "t1:agent-abc",
                "t1:shell-abc",
                "t1:agent-old",
                "t1:shell-old"
            ]
        );
        assert_eq!(task_terminal_keys("t1", &[]), ["t1:agent", "t1:shell"]);
    }
}

#[cfg(test)]
mod pending_launch_tests {
    use super::*;

    fn launch_with_argument(arg: String) -> Action {
        Action::LaunchOnce {
            instance: "instance".into(),
            operation_id: "operation".into(),
            key: "key".into(),
            cwd: PathBuf::from("/work"),
            program: "claude".into(),
            args: vec![arg],
            env: Vec::new(),
            unset: Vec::new(),
            rows: 24,
            cols: 80,
        }
    }

    #[test]
    fn a_launch_that_removes_variables_needs_a_runtime_that_removes_them() {
        let launch = |unset: &[&str]| Launch {
            cwd: PathBuf::from("/work"),
            program: "codex".into(),
            args: Vec::new(),
            env: Vec::new(),
            unset: unset.iter().map(|name| (*name).to_owned()).collect(),
            rows: 24,
            cols: 80,
        };
        let removing = launch(&["OPENAI_API_KEY"]);
        let older = brachio_runtime::protocol::UNSET_VARIABLES - 1;
        let error = check_runtime_supports(older, &removing).expect_err("older runtime");
        assert!(
            error.to_string().starts_with("RUNTIME_TOO_OLD:"),
            "the window recognizes the refusal by its prefix: {error}"
        );
        assert!(
            check_runtime_supports(brachio_runtime::protocol::UNSET_VARIABLES, &removing).is_ok()
        );
        assert!(check_runtime_supports(older, &launch(&[])).is_ok());
        assert!(check_runtime_supports(5, &launch(&[])).is_err());
    }

    #[test]
    fn a_launch_over_the_runtime_request_limit_is_refused_before_it_is_recorded() {
        assert!(ensure_request_fits(&launch_with_argument("x".repeat(70 * 1024))).is_err());
        assert!(ensure_request_fits(&launch_with_argument("x".repeat(1024))).is_ok());
    }

    #[test]
    fn typed_input_is_split_without_breaking_characters() {
        let text = "한".repeat(20_000);
        let chunks: Vec<&str> = input_chunks(&text).collect();
        assert!(chunks.len() > 1);
        assert!(chunks.iter().all(|chunk| chunk.len() <= WRITE_CHUNK_BYTES));
        assert_eq!(chunks.concat(), text);
    }

    #[test]
    fn pending_record_survives_reopen_and_contains_no_command_data() {
        let folder = tempfile::tempdir().expect("tempdir");
        let pending = PendingLaunch {
            key: "task:agent".into(),
            instance: Uuid::new_v4().to_string(),
            operation_id: Uuid::new_v4().to_string(),
        };
        save_pending_launch_in(folder.path(), &pending).expect("save");
        let loaded = pending_launch_in(folder.path(), "task:agent")
            .expect("read")
            .expect("pending");
        assert_eq!(loaded.instance, pending.instance);
        assert_eq!(loaded.operation_id, pending.operation_id);
        assert!(pending_launch_in(folder.path(), "other")
            .expect("read")
            .is_none());
        let contents = fs::read_to_string(record_path(folder.path(), &pending).expect("path"))
            .expect("record");
        assert!(!contents.contains("program"));
        assert!(!contents.contains("env"));
        assert!(save_pending_launch_in(folder.path(), &pending).is_err());
    }

    fn record() -> PendingLaunch {
        PendingLaunch {
            key: "task:agent".into(),
            instance: Uuid::new_v4().to_string(),
            operation_id: Uuid::new_v4().to_string(),
        }
    }

    fn success() -> ResponseResult {
        ResponseResult::LaunchPending {
            launch_pending: true,
        }
    }

    #[test]
    fn a_launch_the_runtime_finished_is_reattached() {
        let outcome = ResponseResult::LaunchCompleted {
            launch_outcome: Box::new(success()),
        };
        assert!(matches!(
            reconcile_launch(&record(), Ok(outcome)),
            Ok(Reconciled::Started)
        ));
    }

    #[test]
    fn a_launch_that_failed_is_reported_as_not_started() {
        let outcome = ResponseResult::LaunchCompleted {
            launch_outcome: Box::new(ResponseResult::Error {
                error: "spawn failed".into(),
            }),
        };
        let Ok(Reconciled::NotStarted(error)) = reconcile_launch(&record(), Ok(outcome)) else {
            panic!("expected not started");
        };
        assert_eq!(error, "spawn failed");
    }

    #[test]
    fn a_launch_the_runtime_never_saw_or_a_new_runtime_is_uncertain() {
        let pending = record();
        for message in [
            "launch operation was not observed by this runtime",
            "runtime instance changed; launch outcome is unknown",
        ] {
            let error = reconcile_launch(&pending, Err(ClientError::Refused(message.into())))
                .err()
                .expect("uncertain");
            assert_eq!(
                error.to_string(),
                format!("BRACHIO_LAUNCH_UNCERTAIN:{}", pending.operation_id)
            );
        }
    }

    #[test]
    fn an_unreachable_runtime_or_running_launch_never_forgets_the_record() {
        let pending = record();
        let error = reconcile_launch(&pending, Err(ClientError::NotRunning))
            .err()
            .expect("error");
        assert!(!error.to_string().contains("BRACHIO_LAUNCH_UNCERTAIN"));
        assert!(reconcile_launch(&pending, Ok(success())).is_err());
    }

    #[test]
    fn a_scratch_file_left_by_an_interrupted_save_is_not_read_as_a_record() {
        let folder = tempfile::tempdir().expect("tempdir");
        let pending = record();
        save_pending_launch_in(folder.path(), &pending).expect("save");
        let scratch = folder.path().join(".interrupted.json.42-0.tmp");
        fs::write(scratch, b"{").expect("write");
        let loaded = pending_launch_in(folder.path(), "task:agent").expect("read");
        assert_eq!(loaded.expect("pending").operation_id, pending.operation_id);
    }

    #[test]
    fn corrupted_pending_records_fail_closed() {
        let folder = tempfile::tempdir().expect("tempdir");
        fs::write(folder.path().join("broken.json"), b"{").expect("write");
        assert!(pending_launch_in(folder.path(), "task:agent").is_err());
    }
}

#[cfg(test)]
#[path = "runtime_terminal_flow_tests.rs"]
mod flow_tests;
