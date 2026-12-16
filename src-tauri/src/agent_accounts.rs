//! Native CLI authentication and read-only Codex quota reporting.

use std::collections::HashMap;
use std::env;
use std::future::Future;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use brachio_agent::{find_on_path, AgentKind, ResolvedCommand};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::State;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{Mutex as AsyncMutex, Semaphore};
use tokio::time::timeout;

use crate::agent_account_env::{
    account_environment, config_variable, AccountEnvironment, AccountsFolder,
};
use crate::workspace::{new_id, now_ms, Database};

const STATUS_TIMEOUT: Duration = Duration::from_secs(10);
const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);
const QUOTA_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_AUTH_READS: usize = 2;
const CACHE_TTL: Duration = Duration::from_secs(60);
const CODEX_ACCOUNT_TIMEOUT: Duration = Duration::from_millis(500);
const PROTOCOL_LIMIT: u64 = 512 * 1024;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn resolved_cli(kind: AgentKind, args: &[&str]) -> Result<ResolvedCommand, String> {
    let path = env::var_os("PATH");
    let extensions = env::var_os("PATHEXT");
    let executable = find_on_path(kind.program(), path.as_deref(), extensions.as_deref())
        .ok_or_else(|| format!("{} is not installed or not on PATH", kind.program()))?;
    let args: Vec<_> = args.iter().map(|arg| (*arg).to_owned()).collect();
    ResolvedCommand::new(&executable, &args).map_err(|error| error.to_string())
}

fn cli(
    kind: AgentKind,
    args: &[&str],
    environment: &AccountEnvironment,
) -> Result<Command, String> {
    let resolved = resolved_cli(kind, args)?;
    let mut command = Command::from(configured_cli(resolved, environment));
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    command.kill_on_drop(true);
    Ok(command)
}

fn configured_cli(
    resolved: ResolvedCommand,
    environment: &AccountEnvironment,
) -> std::process::Command {
    let mut command = std::process::Command::new(resolved.program);
    command.args(resolved.args).envs(resolved.env);
    for name in &environment.unset {
        command.env_remove(name);
    }
    command.envs(environment.set.iter().cloned());
    command
}

/// A completed read is shared with callers that arrived while it was running.
struct CachedReading<T> {
    completed_at: Instant,
    result: Result<T, String>,
}

/// Serializes CLI reads and keeps the most recent answer.
struct Cached<T>(AsyncMutex<Option<CachedReading<T>>>);

impl<T> Default for Cached<T> {
    fn default() -> Self {
        Self(AsyncMutex::new(None))
    }
}

impl<T: Clone> Cached<T> {
    async fn get(
        &self,
        force: bool,
        ttl: Duration,
        read: impl Future<Output = Result<T, String>>,
    ) -> Result<T, String> {
        let requested_at = Instant::now();
        let mut last = self.0.lock().await;
        if let Some(reading) = last.as_ref() {
            let finished_while_waiting = reading.completed_at > requested_at;
            let fresh = !force && reading.result.is_ok() && reading.completed_at.elapsed() < ttl;
            if finished_while_waiting || fresh {
                return reading.result.clone();
            }
        }
        let result = read.await;
        *last = Some(CachedReading {
            completed_at: Instant::now(),
            result: result.clone(),
        });
        result
    }

    async fn clear(&self) {
        *self.0.lock().await = None;
    }
}

type AuthKey = (AgentKind, Option<String>);
type AuthCache = Arc<Cached<AgentAuthStatus>>;

/// Recent sign-in and Codex usage readings, shared by the status bar and the settings tab.
pub struct AgentReadings {
    auth: Mutex<HashMap<AuthKey, AuthCache>>,
    auth_slots: Semaphore,
    codex_usage: Cached<CodexQuota>,
}

impl Default for AgentReadings {
    fn default() -> Self {
        Self {
            auth: Mutex::default(),
            auth_slots: Semaphore::new(MAX_AUTH_READS),
            codex_usage: Cached::default(),
        }
    }
}

impl AgentReadings {
    fn auth_cache(&self, kind: AgentKind, id: Option<&str>) -> Result<AuthCache, String> {
        let mut caches = self.auth.lock().map_err(|error| error.to_string())?;
        Ok(Arc::clone(
            caches.entry((kind, id.map(str::to_owned))).or_default(),
        ))
    }

    async fn auth_status(
        &self,
        cache: &AuthCache,
        force: bool,
        read: impl Future<Output = Result<AgentAuthStatus, String>>,
    ) -> Result<AgentAuthStatus, String> {
        cache
            .get(force, CACHE_TTL, async {
                let _slot = self
                    .auth_slots
                    .acquire()
                    .await
                    .map_err(|error| error.to_string())?;
                read.await
            })
            .await
    }

    fn invalidate_auth(&self, kind: AgentKind, id: Option<&str>) -> Result<(), String> {
        let mut caches = self.auth.lock().map_err(|error| error.to_string())?;
        caches.remove(&(kind, id.map(str::to_owned)));
        Ok(())
    }
}

/// One registered login in the account picker.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountChoice {
    id: Option<String>,
    name: String,
    is_default: bool,
}

fn account_agent(kind: AgentKind) -> Result<&'static str, String> {
    config_variable(kind)
        .map(|_| kind.spec().id)
        .ok_or_else(|| format!("{} signs in from its own terminal.", kind.spec().name))
}

fn get_account(
    db: &rusqlite::Connection,
    kind: AgentKind,
    id: &str,
) -> Result<brachio_store::AgentAccount, String> {
    let agent = account_agent(kind)?;
    let account = brachio_store::agent_account(db, id).map_err(|error| error.to_string())?;
    if account.agent != agent {
        return Err("The account belongs to another agent.".to_owned());
    }
    Ok(account)
}

fn selected_environment(
    database: &Database,
    folder: &AccountsFolder,
    kind: AgentKind,
    account_id: Option<&str>,
) -> Result<AccountEnvironment, String> {
    let Some(id) = account_id else {
        return Ok(AccountEnvironment::default());
    };
    let account = get_account(&*database.lock()?, kind, id)?;
    account_environment(&folder.0, kind, &account)
}

/// The config folder of a saved Claude Code account, as the environment would hand it to the CLI.
/// Fails for an unknown id or an account of another agent.
pub(crate) fn claude_account_folder(
    database: &Database,
    folder: &AccountsFolder,
    account_id: &str,
) -> Result<std::path::PathBuf, String> {
    let environment =
        selected_environment(database, folder, AgentKind::ClaudeCode, Some(account_id))?;
    environment
        .set
        .into_iter()
        .find(|(name, _)| config_variable(AgentKind::ClaudeCode) == Some(name.as_str()))
        .map(|(_, value)| value.into())
        .ok_or_else(|| "This account has no configuration folder.".to_owned())
}

/// Lists the built-in login and the extra accounts for an agent.
#[tauri::command]
pub fn agent_accounts_list(
    agent: AgentKind,
    database: State<'_, Database>,
) -> Result<Vec<AccountChoice>, String> {
    let accounts = brachio_store::agent_accounts(&*database.lock()?, account_agent(agent)?)
        .map_err(|error| error.to_string())?;
    let builtin = AccountChoice {
        id: None,
        name: "Built-in".to_owned(),
        is_default: !accounts.iter().any(|account| account.is_default),
    };
    Ok(std::iter::once(builtin)
        .chain(accounts.into_iter().map(|account| AccountChoice {
            id: Some(account.id),
            name: account.name,
            is_default: account.is_default,
        }))
        .collect())
}

/// Registers an extra login with its own CLI configuration.
#[tauri::command]
pub fn agent_account_add(
    agent: AgentKind,
    name: String,
    database: State<'_, Database>,
) -> Result<(), String> {
    brachio_store::add_agent_account(
        &*database.lock()?,
        &new_id(),
        account_agent(agent)?,
        &name,
        now_ms(),
    )
    .map(|_| ())
    .map_err(|error| error.to_string())
}

/// Changes an extra account’s display name.
#[tauri::command]
pub fn agent_account_rename(
    agent: AgentKind,
    account_id: String,
    name: String,
    database: State<'_, Database>,
) -> Result<(), String> {
    let db = database.lock()?;
    get_account(&db, agent, &account_id)?;
    brachio_store::rename_agent_account(&db, &account_id, &name).map_err(|error| error.to_string())
}

/// Removes an extra account from Brachio.
#[tauri::command]
pub fn agent_account_remove(
    agent: AgentKind,
    account_id: String,
    readings: State<'_, AgentReadings>,
    database: State<'_, Database>,
) -> Result<(), String> {
    let db = database.lock()?;
    get_account(&db, agent, &account_id)?;
    brachio_store::remove_agent_account(&db, &account_id).map_err(|error| error.to_string())?;
    readings.invalidate_auth(agent, Some(&account_id))
}

/// Changes which login new tasks use by default.
#[tauri::command]
pub fn agent_account_set_default(
    agent: AgentKind,
    account_id: Option<String>,
    database: State<'_, Database>,
) -> Result<(), String> {
    brachio_store::set_default_agent_account(
        &*database.lock()?,
        account_agent(agent)?,
        account_id.as_deref(),
    )
    .map_err(|error| error.to_string())
}

/// Only account metadata intended for display is returned.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AgentAuthStatus {
    signed_in: bool,
    account: Option<String>,
}

/// The login pinned to a task, without credential or provider metadata.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskAccountInfo {
    agent: AgentKind,
    name: Option<String>,
    source: TaskAccountSource,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum TaskAccountSource {
    Shared,
    Isolated,
    Removed,
}

fn account_info(
    db: &rusqlite::Connection,
    task_id: &str,
) -> Result<Option<TaskAccountInfo>, String> {
    use brachio_store::{StoreError, TaskRecord};

    let task = TaskRecord::get(db, task_id).map_err(|error| error.to_string())?;
    let agent = match task.agent_kind.as_deref() {
        Some("codex") => AgentKind::Codex,
        Some("claude_code") => AgentKind::ClaudeCode,
        _ => return Ok(None),
    };
    let (name, source) = if let Some(id) =
        brachio_store::task_agent_account(db, task_id).map_err(|error| error.to_string())?
    {
        match brachio_store::agent_account(db, &id) {
            Ok(account) if account.agent == agent.spec().id => {
                (Some(account.name), TaskAccountSource::Isolated)
            }
            Ok(_) | Err(StoreError::NotFound { .. }) => (None, TaskAccountSource::Removed),
            Err(error) => return Err(error.to_string()),
        }
    } else {
        (None, TaskAccountSource::Shared)
    };
    Ok(Some(TaskAccountInfo {
        agent,
        name,
        source,
    }))
}

/// Reports the account a saved task uses.
#[tauri::command]
pub fn task_agent_account_info(
    task_id: String,
    database: State<'_, Database>,
) -> Result<Option<TaskAccountInfo>, String> {
    account_info(&*database.lock()?, &task_id)
}

/// Reads sign-in status through the installed CLI.
#[tauri::command]
pub async fn agent_auth_status(
    kind: AgentKind,
    account_id: Option<String>,
    force: Option<bool>,
    readings: State<'_, AgentReadings>,
    database: State<'_, Database>,
    folder: State<'_, AccountsFolder>,
) -> Result<AgentAuthStatus, String> {
    account_agent(kind)?;
    let (environment, cache) = if let Some(id) = account_id.as_deref() {
        let db = database.lock()?;
        let account = get_account(&db, kind, id)?;
        // Validate and register the cache under the same lock used when removing an account.
        (
            account_environment(&folder.0, kind, &account)?,
            readings.auth_cache(kind, Some(id))?,
        )
    } else {
        (
            AccountEnvironment::default(),
            readings.auth_cache(kind, None)?,
        )
    };
    let result = readings
        .auth_status(
            &cache,
            force.unwrap_or(false),
            read_auth_status(kind, &environment),
        )
        .await;
    if let Some(id) = account_id.as_deref() {
        get_account(&*database.lock()?, kind, id)?;
    }
    result
}

/// Requires an authenticated isolated login before a new agent process starts.
pub async fn check_isolated_login(
    kind: Option<AgentKind>,
    environment: &AccountEnvironment,
) -> Result<(), String> {
    let Some(kind) = kind.filter(|_| !environment.is_empty()) else {
        return Ok(());
    };
    if matches!(read_auth_status(kind, environment).await, Ok(status) if status.signed_in) {
        return Ok(());
    }
    Err("ISOLATED_LOGIN_REQUIRED: Sign in to this Brachio-only account in Settings > Agents, then retry.".to_owned())
}

async fn read_auth_status(
    kind: AgentKind,
    environment: &AccountEnvironment,
) -> Result<AgentAuthStatus, String> {
    let args: &[&str] = match kind {
        AgentKind::Codex => &["login", "status"],
        AgentKind::ClaudeCode => &["auth", "status", "--json"],
        _ => {
            return Err(format!(
                "{} signs in from its own terminal.",
                kind.spec().name
            ))
        }
    };
    let output = timeout(
        STATUS_TIMEOUT,
        cli(kind, args, environment)?
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output(),
    )
    .await
    .map_err(|_| "Agent sign-in status timed out.".to_owned())?
    .map_err(|_| "Could not read agent sign-in status.".to_owned())?;
    match kind {
        AgentKind::Codex if output.status.code() == Some(0) || output.status.code() == Some(1) => {
            Ok(AgentAuthStatus {
                signed_in: output.status.success(),
                account: None,
            })
        }
        AgentKind::Codex => Err("Codex did not report its sign-in status.".to_owned()),
        AgentKind::Grok
        | AgentKind::Gemini
        | AgentKind::OpenCode
        | AgentKind::Cursor
        | AgentKind::Copilot => Err(format!(
            "{} signs in from its own terminal.",
            kind.spec().name
        )),
        AgentKind::ClaudeCode => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct ClaudeStatus {
                logged_in: bool,
                email: Option<String>,
            }
            let info: ClaudeStatus = serde_json::from_slice(&output.stdout)
                .map_err(|_| "Claude Code did not report its sign-in status.".to_owned())?;
            Ok(AgentAuthStatus {
                signed_in: info.logged_in,
                account: info.email.filter(|_| info.logged_in),
            })
        }
    }
}

/// A native auth action selected by the user.
#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum CodexAuthAction {
    /// Launch the CLI's sign-in flow.
    SignIn,
    /// Sign out using the CLI.
    SignOut,
}

/// The browser sign-in the app started, if one is running, so it can be cancelled. Only one runs
/// at a time.
#[derive(Default)]
pub struct SignInRun(Mutex<Option<Arc<AtomicBool>>>);

impl SignInRun {
    fn begin(&self) -> Result<Arc<AtomicBool>, String> {
        let mut running = self.0.lock().map_err(|error| error.to_string())?;
        if running.is_some() {
            return Err("A sign-in is already running.".to_owned());
        }
        let cancel = Arc::new(AtomicBool::new(false));
        *running = Some(Arc::clone(&cancel));
        Ok(cancel)
    }

    fn finish(&self) {
        if let Ok(mut running) = self.0.lock() {
            *running = None;
        }
    }

    /// Asks the running sign-in to stop; false when none is running.
    fn cancel(&self) -> bool {
        let running = self.0.lock().ok();
        running
            .as_ref()
            .and_then(|slot| slot.as_ref())
            .is_some_and(|cancel| {
                cancel.store(true, Ordering::Release);
                true
            })
    }
}

/// What a sign-in or sign-out ended with.
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuthOutcome {
    /// `false` when the person cancelled a sign-in.
    pub completed: bool,
    /// The account signed in as the agent's only account while none was the default, and new
    /// tasks now use it.
    pub made_default: bool,
}

/// Runs the explicitly selected vendor CLI command. Credentials stay with the CLI.
#[tauri::command]
pub async fn codex_auth_action(
    action: CodexAuthAction,
    kind: Option<AgentKind>,
    account_id: Option<String>,
    database: State<'_, Database>,
    folder: State<'_, AccountsFolder>,
    run: State<'_, SignInRun>,
    readings: State<'_, AgentReadings>,
) -> Result<AuthOutcome, String> {
    let kind = kind.unwrap_or(AgentKind::Codex);
    account_agent(kind)?;
    let environment = selected_environment(&database, &folder, kind, account_id.as_deref())?;
    let result = codex_auth_change(action, kind, environment, &run).await;
    readings.invalidate_auth(kind, account_id.as_deref())?;
    readings.codex_usage.clear().await;
    let completed = result?;
    Ok(settle_default(
        &database,
        kind,
        action,
        account_id.as_deref(),
        completed,
    ))
}

/// After a sign-in the CLI finished, makes the account the agent's default when it is the only
/// account and none is the default. The sign-in itself succeeded, so a failure here is logged
/// and the default stays as it was.
fn settle_default(
    database: &Database,
    kind: AgentKind,
    action: CodexAuthAction,
    account_id: Option<&str>,
    completed: bool,
) -> AuthOutcome {
    let made_default = match (action, account_id) {
        (CodexAuthAction::SignIn, Some(id)) if completed => database
            .lock()
            .and_then(|db| {
                brachio_store::default_signed_in_account(&db, account_agent(kind)?, id)
                    .map_err(|error| error.to_string())
            })
            .unwrap_or_else(|error| {
                tracing::warn!("could not make the signed-in account the default: {error}");
                false
            }),
        _ => false,
    };
    AuthOutcome {
        completed,
        made_default,
    }
}

async fn codex_auth_change(
    action: CodexAuthAction,
    kind: AgentKind,
    environment: AccountEnvironment,
    run: &SignInRun,
) -> Result<bool, String> {
    if matches!(action, CodexAuthAction::SignIn) {
        let args: &[&str] = if kind == AgentKind::ClaudeCode {
            &["auth", "login"]
        } else {
            &["login"]
        };
        return agent_sign_in(kind, args, environment, run).await;
    }
    let args: &[&str] = if kind == AgentKind::ClaudeCode {
        &["auth", "logout"]
    } else {
        &["logout"]
    };
    let status = timeout(
        STATUS_TIMEOUT,
        cli(kind, args, &environment)?
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status(),
    )
    .await
    .map_err(|_| "Agent authentication timed out. Retry from the agent CLI.".to_owned())?
    .map_err(|_| "Could not start agent authentication.".to_owned())?;
    if status.success() {
        Ok(true)
    } else {
        Err("Agent authentication did not complete. Check the agent CLI.".to_owned())
    }
}

/// The vendor login CLI runs inside its own process tree, so cancelling can stop
/// the CLI and anything it started.
async fn agent_sign_in(
    kind: AgentKind,
    args: &[&str],
    environment: AccountEnvironment,
    run: &SignInRun,
) -> Result<bool, String> {
    let resolved = resolved_cli(kind, args)?;
    let mut command = configured_cli(resolved, &environment);
    // A Windows console lets the user also see the CLI's fallback instructions.
    if !cfg!(windows) {
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
    }
    let cancel = run.begin()?;
    let ended = tauri::async_runtime::spawn_blocking(move || {
        brachio_process::run_tree_cancellable(command, true, LOGIN_TIMEOUT, &cancel)
    })
    .await;
    run.finish();
    match ended.map_err(|error| error.to_string())? {
        Ok(brachio_process::Ended::Exited(status)) if status.success() => Ok(true),
        Ok(brachio_process::Ended::Exited(_)) => {
            Err("Agent authentication did not complete. Check the agent CLI.".to_owned())
        }
        Ok(brachio_process::Ended::Cancelled) => Ok(false),
        Ok(brachio_process::Ended::TimedOut) => {
            Err("Agent authentication timed out. Retry from the agent CLI.".to_owned())
        }
        Err(_) => Err("Could not start agent authentication.".to_owned()),
    }
}

/// Stops the browser sign-in the app started and its helper processes. The browser tab the CLI
/// opened stays open; with the CLI gone, its sign-in page has nothing to finish.
#[tauri::command]
pub fn codex_auth_cancel(run: State<'_, SignInRun>) -> bool {
    run.cancel()
}

/// One quota window reported by the Codex app server.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct QuotaWindow {
    used_percent: f64,
    window_duration_mins: Option<i64>,
    resets_at: Option<i64>,
}

/// Usage windows for the active Codex account.
#[derive(Serialize, Deserialize, Clone)]
pub struct CodexQuota {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    account: Option<String>,
    #[serde(default, rename = "planType")]
    plan_type: Option<String>,
    primary: Option<QuotaWindow>,
    secondary: Option<QuotaWindow>,
}

/// Reads usage through the local Codex app-server protocol, without a model request.
#[tauri::command]
pub async fn codex_usage(
    account_id: Option<String>,
    force: Option<bool>,
    readings: State<'_, AgentReadings>,
    include_account: Option<bool>,
    database: State<'_, Database>,
    folder: State<'_, AccountsFolder>,
) -> Result<CodexQuota, String> {
    let environment =
        selected_environment(&database, &folder, AgentKind::Codex, account_id.as_deref())?;
    let include_account = include_account.unwrap_or(false);
    if account_id.is_some() || include_account {
        return timeout(
            QUOTA_TIMEOUT,
            read_codex_usage(&environment, include_account),
        )
        .await
        .map_err(|_| "Codex usage lookup timed out.".to_owned())?;
    }
    readings
        .codex_usage
        .get(force.unwrap_or(false), CACHE_TTL, async {
            timeout(QUOTA_TIMEOUT, read_codex_usage(&environment, false))
                .await
                .map_err(|_| "Codex usage lookup timed out.".to_owned())?
        })
        .await
}

async fn read_codex_usage(
    environment: &AccountEnvironment,
    include_account: bool,
) -> Result<CodexQuota, String> {
    let unavailable = || "Codex did not return usage for this login.".to_owned();
    let mut child = cli(AgentKind::Codex, &["app-server"], environment)?
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| unavailable())?;
    let mut input = child.stdin.take().ok_or_else(unavailable)?;
    let output = child.stdout.take().ok_or_else(unavailable)?;
    let mut lines = BufReader::new(output.take(PROTOCOL_LIMIT)).lines();
    send(
        &mut input,
        &json!({
            "id": 1,
            "method": "initialize",
            "params": { "clientInfo": { "name": "brachio", "version": env!("CARGO_PKG_VERSION") } },
        }),
    )
    .await?;
    receive(&mut lines, 1).await?;
    send(&mut input, &json!({ "method": "initialized" })).await?;
    let account = if include_account {
        let read = async {
            send(
                &mut input,
                &json!({ "id": 2, "method": "account/read", "params": { "refreshToken": false } }),
            )
            .await?;
            receive(&mut lines, 2).await
        };
        timeout(CODEX_ACCOUNT_TIMEOUT, read)
            .await
            .ok()
            .and_then(Result::ok)
            .and_then(|metadata| metadata["account"]["email"].as_str().map(str::to_owned))
    } else {
        None
    };

    send(
        &mut input,
        &json!({ "id": 3, "method": "account/rateLimits/read", "params": null }),
    )
    .await?;
    let usage = receive(&mut lines, 3).await;
    // Closing stdio first lets npm's Windows launcher and its child exit together.
    drop(input);
    drop(lines);
    let _ = timeout(Duration::from_millis(500), child.wait()).await;
    match usage.and_then(|mut reply| {
        serde_json::from_value::<CodexQuota>(reply["rateLimits"].take()).map_err(|_| unavailable())
    }) {
        Ok(mut quota) => {
            quota.account = account;
            Ok(quota)
        }
        Err(_) if account.is_some() => Ok(CodexQuota {
            account,
            plan_type: None,
            primary: None,
            secondary: None,
        }),
        Err(error) => Err(error),
    }
}

async fn send(input: &mut tokio::process::ChildStdin, message: &Value) -> Result<(), String> {
    let mut line = message.to_string();
    line.push('\n');
    input
        .write_all(line.as_bytes())
        .await
        .map_err(|_| "Codex usage request could not be sent.".to_owned())
}

async fn receive(
    lines: &mut tokio::io::Lines<impl tokio::io::AsyncBufRead + Unpin>,
    id: u64,
) -> Result<Value, String> {
    let unavailable = || "Codex did not return usage for this login.".to_owned();
    while let Some(line) = lines.next_line().await.map_err(|_| unavailable())? {
        let Ok(mut message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if message["id"].as_u64() == Some(id) {
            return message
                .as_object_mut()
                .and_then(|message| message.remove("result"))
                .ok_or_else(unavailable);
        }
    }
    Err(unavailable())
}

/// Opens the provider's Claude usage page without forwarding any credentials.
#[tauri::command]
pub async fn open_claude_usage() -> Result<(), String> {
    const URL: &str = "https://claude.ai/settings/usage";
    #[cfg(windows)]
    let mut command = {
        let mut command = Command::new("cmd.exe");
        command
            .creation_flags(CREATE_NO_WINDOW)
            .args(["/d", "/c", "start", ""]);
        command
    };
    #[cfg(target_os = "macos")]
    let mut command = Command::new("open");
    #[cfg(not(any(windows, target_os = "macos")))]
    let mut command = Command::new("xdg-open");
    command
        .arg(URL)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if command.status().await.is_ok_and(|status| status.success()) {
        Ok(())
    } else {
        Err("Could not open Claude usage in the default browser.".to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_account_env::launch_environment;
    use std::sync::atomic::AtomicUsize;

    async fn counted(reads: &AtomicUsize, answer: Result<u32, String>) -> Result<u32, String> {
        reads.fetch_add(1, Ordering::SeqCst);
        answer
    }

    #[tokio::test]
    async fn auth_reads_are_shared_per_account_and_globally_limited() {
        let readings = AgentReadings::default();
        let running = AtomicUsize::new(0);
        let reads = AtomicUsize::new(0);
        let slow = || async {
            reads.fetch_add(1, Ordering::SeqCst);
            assert!(running.fetch_add(1, Ordering::SeqCst) < 2);
            tokio::time::sleep(Duration::from_millis(30)).await;
            running.fetch_sub(1, Ordering::SeqCst);
            Ok(AgentAuthStatus {
                signed_in: true,
                account: None,
            })
        };
        let check = |kind, id| {
            let readings = &readings;
            async move {
                let cache = readings.auth_cache(kind, id).expect("account cache");
                readings
                    .auth_status(&cache, true, slow())
                    .await
                    .expect("successful fake auth read")
            }
        };
        let (a, b, c, d) = tokio::join!(
            check(AgentKind::Codex, Some("a")),
            check(AgentKind::Codex, Some("a")),
            check(AgentKind::Codex, Some("b")),
            check(AgentKind::ClaudeCode, None),
        );
        assert!(a.signed_in && b.signed_in && c.signed_in && d.signed_in);
        assert_eq!(reads.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn invalidating_one_account_drops_its_reading_only() {
        let readings = AgentReadings::default();
        let kind = AgentKind::Codex;
        let first = readings
            .auth_cache(kind, Some("first"))
            .expect("account cache");
        let second = readings
            .auth_cache(kind, Some("second"))
            .expect("account cache");
        let signed_in = || async {
            Ok(AgentAuthStatus {
                signed_in: true,
                account: None,
            })
        };
        readings
            .auth_status(&first, false, signed_in())
            .await
            .expect("successful fake auth read");
        readings
            .auth_status(&second, false, signed_in())
            .await
            .expect("successful fake auth read");
        readings
            .invalidate_auth(kind, Some("first"))
            .expect("invalidate first account");
        let first = readings
            .auth_cache(kind, Some("first"))
            .expect("account cache");
        let second = readings
            .auth_cache(kind, Some("second"))
            .expect("account cache");
        let signed_out = || async {
            Ok(AgentAuthStatus {
                signed_in: false,
                account: None,
            })
        };
        assert!(
            !readings
                .auth_status(&first, false, signed_out())
                .await
                .expect("successful fake auth read")
                .signed_in
        );
        assert!(
            readings
                .auth_status(&second, false, signed_out())
                .await
                .expect("successful fake auth read")
                .signed_in
        );
    }

    #[tokio::test]
    async fn a_fresh_reading_is_reused() {
        let cache = Cached::<u32>::default();
        let reads = AtomicUsize::new(0);
        assert_eq!(
            cache.get(false, CACHE_TTL, counted(&reads, Ok(1))).await,
            Ok(1)
        );
        assert_eq!(
            cache.get(false, CACHE_TTL, counted(&reads, Ok(2))).await,
            Ok(1)
        );
        assert_eq!(reads.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn an_expired_reading_is_read_again() {
        let cache = Cached::<u32>::default();
        let reads = AtomicUsize::new(0);
        cache
            .get(false, Duration::ZERO, counted(&reads, Ok(1)))
            .await
            .expect("read succeeds");
        let second = cache
            .get(false, Duration::ZERO, counted(&reads, Ok(2)))
            .await;
        assert_eq!(second, Ok(2));
        assert_eq!(reads.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn force_skips_the_cache_and_replaces_it() {
        let cache = Cached::<u32>::default();
        let reads = AtomicUsize::new(0);
        cache
            .get(false, CACHE_TTL, counted(&reads, Ok(1)))
            .await
            .expect("read succeeds");
        assert_eq!(
            cache.get(true, CACHE_TTL, counted(&reads, Ok(2))).await,
            Ok(2)
        );
        assert_eq!(
            cache.get(false, CACHE_TTL, counted(&reads, Ok(3))).await,
            Ok(2)
        );
        assert_eq!(reads.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn failures_are_not_kept() {
        let cache = Cached::<u32>::default();
        let reads = AtomicUsize::new(0);
        let failed = cache
            .get(false, CACHE_TTL, counted(&reads, Err("no".into())))
            .await;
        assert_eq!(failed, Err("no".to_owned()));
        assert_eq!(
            cache.get(false, CACHE_TTL, counted(&reads, Ok(5))).await,
            Ok(5)
        );
        assert_eq!(reads.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn clear_drops_the_reading() {
        let cache = Cached::<u32>::default();
        let reads = AtomicUsize::new(0);
        cache
            .get(false, CACHE_TTL, counted(&reads, Ok(1)))
            .await
            .expect("read succeeds");
        cache.clear().await;
        assert_eq!(
            cache.get(false, CACHE_TTL, counted(&reads, Ok(2))).await,
            Ok(2)
        );
    }

    #[tokio::test]
    async fn simultaneous_requests_share_one_read() {
        let cache = Cached::<u32>::default();
        let reads = AtomicUsize::new(0);
        let slow = || async {
            reads.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(50)).await;
            Ok(7)
        };
        let (a, b, c) = tokio::join!(
            cache.get(false, CACHE_TTL, slow()),
            cache.get(false, CACHE_TTL, slow()),
            cache.get(false, CACHE_TTL, slow()),
        );
        assert_eq!((a, b, c), (Ok(7), Ok(7), Ok(7)));
        assert_eq!(reads.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn simultaneous_forced_requests_share_one_read() {
        let cache = Cached::<u32>::default();
        let reads = AtomicUsize::new(0);
        let slow = || async {
            reads.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(20)).await;
            Ok(7)
        };
        let (a, b) = tokio::join!(
            cache.get(true, CACHE_TTL, slow()),
            cache.get(true, CACHE_TTL, slow()),
        );
        assert_eq!((a, b), (Ok(7), Ok(7)));
        assert_eq!(reads.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn simultaneous_failed_requests_share_one_read() {
        let cache = Cached::<u32>::default();
        let reads = AtomicUsize::new(0);
        let slow = || async {
            reads.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(20)).await;
            Err("unavailable".to_owned())
        };
        let (a, b) = tokio::join!(
            cache.get(false, CACHE_TTL, slow()),
            cache.get(false, CACHE_TTL, slow()),
        );
        assert_eq!(
            (a, b),
            (Err("unavailable".to_owned()), Err("unavailable".to_owned()))
        );
        assert_eq!(reads.load(Ordering::SeqCst), 1);
        assert_eq!(
            cache.get(false, CACHE_TTL, counted(&reads, Ok(9))).await,
            Ok(9)
        );
        assert_eq!(reads.load(Ordering::SeqCst), 2);
    }

    #[cfg(unix)]
    #[test]
    fn isolated_cli_login_status_and_logout_leave_other_logins_untouched() {
        use crate::agent_account_env::account_environment;

        let folders = tempfile::tempdir().expect("temporary accounts");
        let script = folders.path().join("fake-cli.sh");
        std::fs::write(
            &script,
            r#"set -eu
variable="$1"
action="$2"
fallback="$3"
case "$variable" in
  CODEX_HOME) config="${CODEX_HOME:-$fallback}" ;;
  CLAUDE_CONFIG_DIR) config="${CLAUDE_CONFIG_DIR:-$fallback}" ;;
esac
case "$action" in
  login) printf 'signed-in' > "$config/login-marker" ;;
  status) test -f "$config/login-marker" ;;
  logout) rm -f "$config/login-marker" ;;
esac
"#,
        )
        .expect("fake CLI script");
        let db = brachio_store::open_in_memory().expect("database");
        for (kind, variable) in [
            (AgentKind::Codex, "CODEX_HOME"),
            (AgentKind::ClaudeCode, "CLAUDE_CONFIG_DIR"),
        ] {
            let agent = kind.spec().id;
            let id_prefix = agent.replace('_', "-");
            let builtin = folders.path().join(format!("{agent}-builtin"));
            std::fs::create_dir(&builtin).expect("built-in config");
            let chosen = brachio_store::add_agent_account(
                &db,
                &format!("{id_prefix}-chosen"),
                agent,
                "Chosen",
                1,
            )
            .expect("chosen account");
            let other = brachio_store::add_agent_account(
                &db,
                &format!("{id_prefix}-other"),
                agent,
                "Other",
                2,
            )
            .expect("other account");
            let chosen_env =
                account_environment(folders.path(), kind, &chosen).expect("chosen environment");
            let other_env =
                account_environment(folders.path(), kind, &other).expect("other environment");
            let run = |action: &str, environment: &AccountEnvironment| {
                // The inherited home deliberately points at the built-in account. The selected
                // account must override it for every status and authentication operation.
                let resolved = ResolvedCommand {
                    program: "/bin/sh".into(),
                    args: vec![
                        script.to_string_lossy().into_owned(),
                        variable.to_owned(),
                        action.to_owned(),
                        builtin.to_string_lossy().into_owned(),
                    ],
                    env: vec![(variable.to_owned(), builtin.to_string_lossy().into_owned())],
                };
                configured_cli(resolved, environment)
                    .status()
                    .expect("run fake CLI")
                    .success()
            };
            assert!(run("login", &AccountEnvironment::default()));
            assert!(run("login", &other_env));
            assert!(
                !run("status", &chosen_env),
                "a fresh isolated home must not inherit built-in login"
            );
            assert!(run("login", &chosen_env));
            assert!(run("status", &chosen_env));
            assert!(run("logout", &chosen_env));
            assert!(!run("status", &chosen_env));
            assert!(run("status", &other_env), "another isolated login survives");
            assert!(
                run("status", &AccountEnvironment::default()),
                "built-in login survives"
            );
            assert_eq!(
                std::fs::read_to_string(builtin.join("login-marker")).expect("built-in marker"),
                "signed-in"
            );
        }
    }

    #[test]
    fn only_a_finished_sign_in_of_the_only_account_makes_it_the_default() {
        let database = Database(Mutex::new(
            brachio_store::open_in_memory().expect("database"),
        ));
        let id = {
            let db = database.lock().expect("lock");
            brachio_store::add_agent_account(&db, "x1", "codex", "Work", 1)
                .expect("account")
                .id
        };
        let default = || {
            brachio_store::default_agent_account(&database.lock().expect("lock"), "codex")
                .expect("default")
                .map(|account| account.id)
        };
        let settle = |action, account: Option<&str>, completed| {
            settle_default(&database, AgentKind::Codex, action, account, completed)
        };
        let unchanged = |completed| AuthOutcome {
            completed,
            made_default: false,
        };
        assert_eq!(
            settle(CodexAuthAction::SignIn, Some(&id), false),
            unchanged(false)
        );
        assert_eq!(
            settle(CodexAuthAction::SignOut, Some(&id), true),
            unchanged(true)
        );
        assert_eq!(settle(CodexAuthAction::SignIn, None, true), unchanged(true));
        assert_eq!(
            default(),
            None,
            "a cancelled sign-in or a sign-out keeps the CLI login"
        );
        assert_eq!(
            settle(CodexAuthAction::SignIn, Some(&id), true),
            AuthOutcome {
                completed: true,
                made_default: true
            }
        );
        assert_eq!(default().as_deref(), Some("x1"));
    }

    // The tests below run on every platform CI covers. Their fake CLI is this test binary started
    // again for `environment_probe_child`, which records the variables it was started with. A
    // shell script or a batch file cannot tell an empty variable from a missing one on every
    // platform, and an empty one is not the same to every CLI.

    const PROBE_OUTPUT: &str = "BRACHIO_TEST_PROBE_OUTPUT";

    const CLAUDE_AUTH: [&str; 3] = [
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN",
    ];
    const CODEX_AUTH: [&str; 4] = [
        "OPENAI_API_KEY",
        "CODEX_API_KEY",
        "CODEX_ACCESS_TOKEN",
        "OPENAI_IDENTITY_TOKEN_FILE",
    ];

    /// The auth variables a launch of `kind` has to blank, written out here so the test does not
    /// just repeat the production list.
    fn auth_names(kind: AgentKind) -> &'static [&'static str] {
        match kind {
            AgentKind::ClaudeCode => &CLAUDE_AUTH,
            _ => &CODEX_AUTH,
        }
    }

    /// Every variable the probe reports.
    fn watched_names() -> impl Iterator<Item = &'static str> {
        ["CODEX_HOME", "CLAUDE_CONFIG_DIR"]
            .into_iter()
            .chain(CLAUDE_AUTH)
            .chain(CODEX_AUTH)
    }

    /// Marks the test binary started as the launching app.
    const LAUNCHER: &str = "BRACHIO_TEST_LAUNCHER";
    /// The account's variables for the launcher, one `NAME=value` per line.
    const LAUNCH_SET: &str = "BRACHIO_TEST_LAUNCH_SET";
    /// The variables the launcher removes, one name per line.
    const LAUNCH_UNSET: &str = "BRACHIO_TEST_LAUNCH_UNSET";

    /// This test binary, started again to run only the test `name`.
    fn this_test(name: &str, env: Vec<(String, String)>) -> Result<ResolvedCommand, String> {
        let module = module_path!()
            .split_once("::")
            .map_or(module_path!(), |(_, rest)| rest);
        Ok(ResolvedCommand {
            program: std::env::current_exe().map_err(|error| error.to_string())?,
            args: vec![
                "--exact".to_owned(),
                format!("{module}::{name}"),
                "--test-threads=1".to_owned(),
            ],
            env,
        })
    }

    /// The fake CLI. Run directly by the test harness, it does nothing.
    #[test]
    fn environment_probe_child() {
        let Some(output) = std::env::var_os(PROBE_OUTPUT) else {
            return;
        };
        let seen: String = watched_names()
            .filter_map(|name| {
                std::env::var_os(name).map(|value| format!("{name}={}\n", value.to_string_lossy()))
            })
            .collect();
        std::fs::write(output, seen).expect("write what the probe saw");
    }

    /// The app, started with the inherited variables as its own environment. It starts the fake
    /// CLI the way the app starts an agent CLI. Run directly by the test harness, it does nothing.
    #[test]
    fn environment_launcher_child() {
        if std::env::var_os(LAUNCHER).is_none() {
            return;
        }
        let set = std::env::var(LAUNCH_SET).unwrap_or_default();
        let unset = std::env::var(LAUNCH_UNSET).unwrap_or_default();
        let environment = AccountEnvironment {
            set: set
                .lines()
                .filter_map(|line| line.split_once('='))
                .map(|(name, value)| (name.to_owned(), value.to_owned()))
                .collect(),
            unset: unset.lines().map(str::to_owned).collect(),
        };
        let probe = this_test("environment_probe_child", Vec::new()).expect("probe command");
        let status = configured_cli(probe, &environment)
            .env_remove(LAUNCHER)
            .stdout(Stdio::null())
            .status()
            .expect("start the fake CLI");
        assert!(status.success(), "the fake CLI failed: {status}");
    }

    /// Starts the app with `inherited` in its own environment, lets it start the fake CLI under
    /// `environment`, and returns the value the CLI saw for each watched variable that was
    /// present, including an empty one. A missing variable has no entry.
    fn probe(
        inherited: &[(&str, &str)],
        environment: &AccountEnvironment,
    ) -> Result<HashMap<String, String>, String> {
        let folder = tempfile::tempdir().map_err(|error| error.to_string())?;
        let output = folder.path().join("seen.txt");
        let mut variables: Vec<(String, String)> = inherited
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect();
        variables.extend([
            (LAUNCHER.to_owned(), "1".to_owned()),
            (
                PROBE_OUTPUT.to_owned(),
                output.to_string_lossy().into_owned(),
            ),
            (
                LAUNCH_SET.to_owned(),
                environment
                    .set
                    .iter()
                    .map(|(name, value)| format!("{name}={value}\n"))
                    .collect(),
            ),
            (LAUNCH_UNSET.to_owned(), environment.unset.join("\n")),
        ]);
        let launcher = this_test("environment_launcher_child", variables)?;
        let status = std::process::Command::new(launcher.program)
            .args(launcher.args)
            .envs(launcher.env)
            .stdout(Stdio::null())
            .status()
            .map_err(|error| error.to_string())?;
        if !status.success() {
            return Err(format!("the launcher failed: {status}"));
        }
        let seen = std::fs::read_to_string(&output).map_err(|error| error.to_string())?;
        Ok(seen
            .lines()
            .filter_map(|line| line.split_once('='))
            .map(|(name, value)| (name.to_owned(), value.to_owned()))
            .collect())
    }

    fn agent_variables() -> [(AgentKind, &'static str); 2] {
        [
            (AgentKind::Codex, "CODEX_HOME"),
            (AgentKind::ClaudeCode, "CLAUDE_CONFIG_DIR"),
        ]
    }

    #[test]
    fn an_isolated_launch_gives_the_cli_the_account_folder_as_its_config_folder(
    ) -> Result<(), String> {
        let root = tempfile::tempdir().map_err(|error| error.to_string())?;
        let db = brachio_store::open_in_memory().map_err(|error| error.to_string())?;
        for (kind, variable) in agent_variables() {
            let account = brachio_store::add_agent_account(
                &db,
                &format!("{}-id", kind.spec().id.replace('_', "-")),
                kind.spec().id,
                "Work",
                1,
            )
            .map_err(|error| error.to_string())?;
            let environment = account_environment(root.path(), kind, &account)?;
            // The inherited value is another login's folder and must lose.
            let seen = probe(&[(variable, "inherited-folder")], &environment)?;
            let expected = root.path().join(&account.id);
            assert_eq!(
                seen.get(variable).map(String::as_str),
                Some(expected.to_string_lossy().as_ref()),
                "{variable}"
            );
            assert!(expected.is_dir());
        }
        Ok(())
    }

    #[test]
    fn an_isolated_launch_removes_auth_variables_inherited_from_the_app() -> Result<(), String> {
        let root = tempfile::tempdir().map_err(|error| error.to_string())?;
        let db = brachio_store::open_in_memory().map_err(|error| error.to_string())?;
        for (kind, variable) in agent_variables() {
            let account = brachio_store::add_agent_account(
                &db,
                &format!("{}-id", kind.spec().id.replace('_', "-")),
                kind.spec().id,
                "Work",
                1,
            )
            .map_err(|error| error.to_string())?;
            let environment = account_environment(root.path(), kind, &account)?;
            let inherited: Vec<(&str, &str)> = auth_names(kind)
                .iter()
                .map(|name| (*name, "parent-secret"))
                .collect();
            let seen = probe(&inherited, &environment)?;
            // Present but empty is not enough: Codex reads an empty OPENAI_IDENTITY_TOKEN_FILE as
            // a request for workload identity.
            for name in auth_names(kind) {
                assert_eq!(
                    seen.get(*name),
                    None,
                    "{name} must not reach an isolated account, not even empty"
                );
            }
            assert!(seen.contains_key(variable), "{variable}");
        }
        Ok(())
    }

    #[test]
    fn a_system_login_launch_leaves_the_inherited_config_folder_and_auth_variables_alone(
    ) -> Result<(), String> {
        let db = brachio_store::open_in_memory().map_err(|error| error.to_string())?;
        db.execute_batch(
            "INSERT INTO repos (id, path, default_branch) VALUES ('r', '/x', 'main');
             INSERT INTO tasks (id, repo_id, title, prompt, branch, worktree_path, state, created_at_ms)
             VALUES ('t', 'r', 'T', 'p', 'b', '/w', 'new', 0);",
        )
        .map_err(|error| error.to_string())?;
        let root = tempfile::tempdir().map_err(|error| error.to_string())?;
        for (kind, variable) in agent_variables() {
            let environment = launch_environment(&db, root.path(), "t", kind)?;
            assert!(environment.is_empty(), "the system login adds nothing");
            let mut inherited = vec![(variable, "system-folder")];
            inherited.extend(auth_names(kind).iter().map(|name| (*name, "system-key")));
            let seen = probe(&inherited, &environment)?;
            assert_eq!(
                seen.get(variable).map(String::as_str),
                Some("system-folder")
            );
            for name in auth_names(kind) {
                assert_eq!(seen.get(*name).map(String::as_str), Some("system-key"));
            }
        }
        Ok(())
    }

    #[test]
    fn an_account_folder_with_spaces_and_non_ascii_text_reaches_the_cli_unchanged(
    ) -> Result<(), String> {
        let root = tempfile::Builder::new()
            .prefix("Brachio 계정 폴더 é ")
            .tempdir()
            .map_err(|error| error.to_string())?;
        let db = brachio_store::open_in_memory().map_err(|error| error.to_string())?;
        for (kind, variable) in agent_variables() {
            let account = brachio_store::add_agent_account(
                &db,
                &format!("{}-id", kind.spec().id.replace('_', "-")),
                kind.spec().id,
                "Work",
                1,
            )
            .map_err(|error| error.to_string())?;
            let environment = account_environment(root.path(), kind, &account)?;
            let seen = probe(&[], &environment)?;
            let expected = root.path().join(&account.id);
            assert_eq!(
                seen.get(variable).map(String::as_str),
                Some(expected.to_string_lossy().as_ref())
            );
        }
        Ok(())
    }

    #[test]
    fn a_task_reports_its_saved_login_source_even_after_removal() {
        let db = brachio_store::open_in_memory().expect("database");
        db.execute_batch(
            "INSERT INTO repos (id, path, default_branch) VALUES ('r', '/x', 'main');
             INSERT INTO tasks (id, repo_id, title, prompt, branch, worktree_path, state, created_at_ms, agent_kind)
             VALUES ('t', 'r', 'T', 'p', 'b', '/w', 'new', 0, 'codex');",
        )
        .expect("task");

        let read = || {
            account_info(&db, "t")
                .expect("info")
                .expect("Codex account")
        };
        assert!(matches!(read().source, TaskAccountSource::Shared));
        brachio_store::add_agent_account(&db, "x", "codex", "Work", 1).expect("add account");
        brachio_store::set_task_agent_account(&db, "t", "x").expect("set task account");
        let info = read();
        assert!(matches!(info.source, TaskAccountSource::Isolated));
        assert_eq!(info.name.as_deref(), Some("Work"));
        brachio_store::remove_agent_account(&db, "x").expect("remove account");
        assert!(matches!(read().source, TaskAccountSource::Removed));
    }
}
