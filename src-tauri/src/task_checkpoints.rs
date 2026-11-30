//! Restore points for a task's worktree: captured when an agent turn starts and ends, listed and
//! diffed in the Changes panel, and restored only on request. They hold files only; the agent's
//! conversation is not part of them.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use brachio_agent::AgentKind;
use brachio_git::{latest_completed_checkpoint, CaptureKind, Git};
use brachio_store::{RepoRecord, TaskRecord};
use serde::Serialize;
use tauri::State;

use crate::workspace::{
    create_task_locked, lock_open_git_task, CreateTaskRequest, CreatedTask, Database,
    TaskCreateReceipts, TaskWorktreeLocks,
};

fn to_text(error: impl std::fmt::Display) -> String {
    error.to_string()
}

/// Which tasks have an agent mid-turn, as the UI last reported. A restore is refused for these.
#[derive(Default)]
pub struct TurnTracker(Mutex<HashSet<String>>);

impl TurnTracker {
    fn set_active(&self, task_id: &str, active: bool) -> Result<(), String> {
        let mut tasks = self
            .0
            .lock()
            .map_err(|_| "turn tracker poisoned".to_owned())?;
        if active {
            tasks.insert(task_id.to_owned());
        } else {
            tasks.remove(task_id);
        }
        Ok(())
    }

    fn is_active(&self, task_id: &str) -> Result<bool, String> {
        let tasks = self
            .0
            .lock()
            .map_err(|_| "turn tracker poisoned".to_owned())?;
        Ok(tasks.contains(task_id))
    }
}

/// One restore point as the panel shows it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointView {
    number: u32,
    created_at_ms: i64,
    kind: String,
    files: u32,
    additions: u32,
    deletions: u32,
}

/// The restore history and the completed snapshot available to fork.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointList {
    points: Vec<CheckpointView>,
    fork_commit: Option<String>,
}

/// The patch between a restore point and the one before it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointPatch {
    patch: String,
    truncated: bool,
    base_number: Option<u32>,
}

/// What a restore left behind for undoing it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRestored {
    backup_number: u32,
}

/// The worktree of an open task in a git project, or none for an archived or folder task.
pub(crate) fn git_worktree(database: &Database, id: &str) -> Result<Option<PathBuf>, String> {
    let connection = database.lock()?;
    let task = TaskRecord::get(&connection, id).map_err(to_text)?;
    let repo = RepoRecord::get(&connection, &task.repo_id).map_err(to_text)?;
    let usable = repo.is_git && task.archived_at_ms.is_none();
    Ok(usable.then_some(task.worktree_path))
}

pub(crate) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, brachio_git::GitError> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(to_text)?
        .map_err(to_text)
}

/// Records that the agent started or finished a turn and snapshots the worktree. Returns whether a
/// new restore point was stored; nothing is stored when no file changed.
#[tauri::command]
pub async fn task_checkpoint_turn(
    database: State<'_, Database>,
    locks: State<'_, TaskWorktreeLocks>,
    tracker: State<'_, TurnTracker>,
    id: String,
    active: bool,
) -> Result<bool, String> {
    tracker.set_active(&id, active)?;
    let Some(worktree) = git_worktree(&database, &id)? else {
        return Ok(false);
    };
    if !worktree.is_dir() {
        return Ok(false);
    }
    let _guard = locks.acquire(&format!("checkpoint:{id}")).await?;
    let kind = if active {
        CaptureKind::TurnStart
    } else {
        CaptureKind::TurnEnd
    };
    let task_id = id.clone();
    let created =
        blocking(move || brachio_git::capture_checkpoint(&Git::new(&worktree), &id, kind)).await?;
    if let Some(point) = &created {
        record_restore_point(&database, &task_id, &format!("created #{}", point.number));
    }
    Ok(created.is_some())
}

/// A task's restore points, oldest first.
#[tauri::command]
pub async fn task_checkpoint_list(
    database: State<'_, Database>,
    locks: State<'_, TaskWorktreeLocks>,
    id: String,
) -> Result<CheckpointList, String> {
    let _guard = locks.acquire(&format!("checkpoint:{id}")).await?;
    let Some(worktree) = git_worktree(&database, &id)? else {
        return Ok(CheckpointList::default());
    };
    blocking(move || {
        let git = Git::new(&worktree);
        let points = brachio_git::list_checkpoints(&git, &id)?
            .into_iter()
            .map(|point| CheckpointView {
                number: point.number,
                created_at_ms: point.created_at_secs.saturating_mul(1000),
                kind: point.kind,
                files: point.files,
                additions: point.additions,
                deletions: point.deletions,
            })
            .collect();
        Ok(CheckpointList {
            points,
            fork_commit: latest_completed_checkpoint(&git, &id)?,
        })
    })
    .await
}

/// Creates a new independent task at the most recent completed snapshot. The window
/// launches its fresh agent using the normal task creation flow.
#[tauri::command]
pub async fn task_checkpoint_fork(
    database: State<'_, Database>,
    locks: State<'_, TaskWorktreeLocks>,
    receipts: State<'_, TaskCreateReceipts>,
    id: String,
    expected_commit: String,
    request_id: String,
) -> Result<CreatedTask, String> {
    let receipt_key = format!("fork:{id}:{request_id}");
    receipts
        .once(&receipt_key, || async {
            let _checkpoint_guard = locks.acquire(&format!("checkpoint:{id}")).await?;
            let (task, _repo_guard) = lock_open_git_task(&database, &locks, &id).await?;
            let agent = task
                .agent_kind
                .as_deref()
                .and_then(AgentKind::from_id)
                .ok_or_else(|| "This task has no agent to fork.".to_owned())?;
            let (repo, profile, account_id) = {
                let connection = database.lock()?;
                (
                    RepoRecord::get(&connection, &task.repo_id).map_err(to_text)?,
                    brachio_store::task_profile(&connection, &id).map_err(to_text)?,
                    brachio_store::task_agent_account(&connection, &id)
                        .map_err(to_text)?
                        .or_else(|| Some(crate::agent_account_env::BUILT_IN.to_owned())),
                )
            };
            let (commit, changed) = blocking(move || {
                let git = Git::new(&repo.path);
                let commit = latest_completed_checkpoint(&git, &id)?.ok_or_else(|| {
                    brachio_git::GitError::UnexpectedOutput(
                        "This task has no completed turn to fork.".to_owned(),
                    )
                })?;
                if commit != expected_commit {
                    return Err(brachio_git::GitError::UnexpectedOutput(
                        "A newer turn finished. Review the restore points and try again."
                            .to_owned(),
                    ));
                }
                let changed = git
                    .run(&["merge-base", &format!("refs/heads/{}", repo.default_branch), &commit])
                    .ok()
                    .and_then(|base| {
                        git.run_text_capped(
                            &["diff", "--name-only", "-z", &base, &commit, "--"],
                            crate::handoff_summary::SUMMARY_MAX_BYTES,
                        )
                        .ok()
                    })
                    .map(|(paths, truncated)| {
                        let mut changed: Vec<String> = paths
                            .split_terminator('\0')
                            .map(str::to_owned)
                            .collect();
                        if truncated {
                            changed.pop();
                            changed.push("…".to_owned());
                        }
                        changed
                    })
                    .unwrap_or_default();
                Ok((commit, changed))
            })
            .await?;
            let prompt = crate::handoff_summary::fork_prompt(&task, &commit, &changed);
            create_task_locked(
                &database,
                CreateTaskRequest {
                    repo_id: task.repo_id,
                    parent_task_id: None,
                    title: format!("{} (fork)", task.title.chars().take(193).collect::<String>()),
                    prompt,
                    agent,
                    account_id,
                    base: Some(commit),
                    codex_conversation_id: None,
                    compare_group: None,
                    profile,
                    max_open_children: None,
                    scheduled: false,
                    after: Vec::new(),
                },
            )
            .await
        })
        .await
}

/// What one restore point changed compared with the one before it.
#[tauri::command]
pub async fn task_checkpoint_diff(
    database: State<'_, Database>,
    id: String,
    number: u32,
) -> Result<CheckpointPatch, String> {
    let Some(worktree) = git_worktree(&database, &id)? else {
        return Err("Restore points need a git task.".to_owned());
    };
    let diff =
        blocking(move || brachio_git::checkpoint_diff(&Git::new(&worktree), &id, number)).await?;
    Ok(CheckpointPatch {
        patch: diff.patch,
        truncated: diff.truncated,
        base_number: diff.base_number,
    })
}

/// Puts the task's files back as a restore point has them, after taking a backup point. The UI
/// has asked the user to confirm. Refused while the agent is working.
#[tauri::command]
pub async fn task_checkpoint_restore(
    database: State<'_, Database>,
    locks: State<'_, TaskWorktreeLocks>,
    tracker: State<'_, TurnTracker>,
    id: String,
    number: u32,
) -> Result<CheckpointRestored, String> {
    if tracker.is_active(&id)? {
        return Err("The agent is working. Wait for the turn to finish, then restore.".to_owned());
    }
    let task_id = id.clone();
    let _task_guard = locks.acquire(&format!("checkpoint:{id}")).await?;
    let (task, _repo_guard) = lock_open_git_task(&database, &locks, &id).await?;
    if tracker.is_active(&id)? {
        return Err("The agent is working. Wait for the turn to finish, then restore.".to_owned());
    }
    let worktree = task.worktree_path;
    let restored = blocking(move || {
        brachio_git::restore_checkpoint(&Git::new(&worktree), Path::new(&worktree), &id, number)
    })
    .await?;
    record_restore_point(&database, &task_id, &format!("restored #{number}"));
    Ok(CheckpointRestored {
        backup_number: restored.backup_number,
    })
}

/// Puts a restore point on the task's timeline; a failure only loses that line, so it is logged.
fn record_restore_point(database: &Database, task_id: &str, detail: &str) {
    let Ok(connection) = database.lock() else {
        return;
    };
    let at = crate::pr_status::now_ms();
    if let Err(error) =
        brachio_store::record_activity(&connection, task_id, "restore_point", Some(detail), at)
    {
        tracing::warn!(%error, "could not record a restore point");
    }
}

/// Drops all of a task's restore points, for when it is archived or deleted. A failure only
/// leaves hidden refs behind, so it is logged and not raised.
pub(crate) fn forget(git: &Git, task_id: &str) {
    if let Err(error) = brachio_git::delete_checkpoints(git, task_id) {
        tracing::warn!(%error, task_id, "could not remove restore points");
    }
}

/// `forget` for a task looked up by id, run from commands that have no repository path yet.
pub(crate) fn forget_for_task(database: &Database, task_id: &str) {
    let path = database.lock().ok().and_then(|connection| {
        let task = TaskRecord::get(&connection, task_id).ok()?;
        let repo = RepoRecord::get(&connection, &task.repo_id).ok()?;
        repo.is_git.then_some(repo.path)
    });
    if let Some(path) = path {
        forget(&Git::new(&path), task_id);
    }
}
