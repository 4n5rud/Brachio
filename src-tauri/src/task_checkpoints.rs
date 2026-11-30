//! Restore points for a task's worktree: captured when an agent turn starts and ends, listed and
//! diffed in the Changes panel, and restored only on request. They hold files only; the agent's
//! conversation is not part of them.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use brachio_agent::AgentKind;
use brachio_git::{CaptureKind, Git};
use brachio_store::{RepoRecord, TaskRecord};
use serde::Serialize;
use tauri::State;

use crate::agent_account_env::BUILT_IN;
use crate::workspace::{
    create_task, lock_open_git_task, CreateTaskRequest, CreatedTask, Database, TaskWorktreeLocks,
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
    id: String,
) -> Result<Vec<CheckpointView>, String> {
    let Some(worktree) = git_worktree(&database, &id)? else {
        return Ok(Vec::new());
    };
    let points = blocking(move || brachio_git::list_checkpoints(&Git::new(&worktree), &id)).await?;
    Ok(points
        .into_iter()
        .map(|point| CheckpointView {
            number: point.number,
            created_at_ms: point.created_at_secs.saturating_mul(1000),
            kind: point.kind,
            files: point.files,
            additions: point.additions,
            deletions: point.deletions,
        })
        .collect())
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

/// The prompt of a forked task: the original prompt, a blank line, then the handoff summary.
/// `template` carries `{title}`, `{commit}` and `{time}`, in the language the app shows.
fn forked_prompt(original: &str, template: &str, title: &str, commit: &str, time: &str) -> String {
    // The title comes last so a title that looks like a placeholder is kept as written.
    let summary = template
        .replace("{commit}", commit)
        .replace("{time}", time)
        .replace("{title}", title);
    if original.trim().is_empty() {
        summary
    } else {
        format!("{original}\n\n{summary}")
    }
}

/// Starts a new task from the task's latest restore point: a fresh branch and worktree at that
/// snapshot, the same project, agent, account and profile, and the original prompt followed by
/// `handoff`. The original task is not touched. Fails when the task has no restore point.
#[tauri::command]
pub async fn fork_task(
    database: State<'_, Database>,
    worktrees: State<'_, TaskWorktreeLocks>,
    task_id: String,
    title: String,
    handoff: String,
) -> Result<CreatedTask, String> {
    let (task, account, profile) = {
        let connection = database.lock()?;
        let task = TaskRecord::get(&connection, &task_id).map_err(to_text)?;
        let account = brachio_store::task_agent_account(&connection, &task_id).map_err(to_text)?;
        let profile = brachio_store::task_profile(&connection, &task_id).map_err(to_text)?;
        (task, account, profile)
    };
    let Some(agent) = task.agent_kind.as_deref().and_then(AgentKind::from_id) else {
        return Err("This task does not record which agent it uses.".to_owned());
    };
    let Some(worktree) = git_worktree(&database, &task_id)? else {
        return Err("Only an open task in a git project can be forked.".to_owned());
    };
    let id = task_id.clone();
    let point = blocking(move || brachio_git::latest_fork_point(&Git::new(&worktree), &id)).await?;
    let prompt = forked_prompt(
        &task.prompt,
        &handoff,
        &task.title,
        &point.short,
        &point.taken_at,
    );
    let request = CreateTaskRequest {
        repo_id: task.repo_id,
        parent_task_id: None,
        title,
        prompt,
        agent,
        // Without an account row the task used the built-in login, so say so rather than let the
        // default account be picked.
        account_id: Some(account.unwrap_or_else(|| BUILT_IN.to_owned())),
        base: Some(point.commit),
        codex_conversation_id: None,
        compare_group: None,
        profile,
        max_open_children: None,
        scheduled: false,
        after: Vec::new(),
    };
    create_task(&database, &worktrees, request).await
}

/// The most of a task's changes a reviewer is handed in its prompt.
const REVIEW_PATCH_BYTES: usize = 200 * 1024;

/// The prompt of a review task. `template` carries `{title}`, `{task}`, `{commit}`, `{target}` and
/// `{diff}`, in the language the app shows; `cut_note` is added after a diff that was cut short.
fn review_prompt(template: &str, cut_note: &str, fields: &ReviewFields<'_>) -> String {
    let diff = if fields.cut {
        format!("{}\n{cut_note}", fields.diff.trim_end())
    } else {
        fields.diff.trim_end().to_owned()
    };
    let values = [
        ("{commit}", fields.commit),
        ("{target}", fields.target),
        ("{title}", fields.title),
        ("{source}", fields.source),
        ("{task}", fields.task.trim()),
        ("{diff}", diff.as_str()),
    ];
    // One pass, so a value that looks like a placeholder is kept as written.
    let mut out = String::with_capacity(template.len() + diff.len());
    let mut rest = template;
    while let Some(start) = rest.find('{') {
        out.push_str(&rest[..start]);
        rest = &rest[start..];
        if let Some((key, value)) = values.iter().find(|(key, _)| rest.starts_with(key)) {
            out.push_str(value);
            rest = &rest[key.len()..];
        } else {
            out.push('{');
            rest = &rest[1..];
        }
    }
    out.push_str(rest);
    out
}

struct ReviewFields<'a> {
    title: &'a str,
    /// The id of the task under review, which the reviewer addresses its comments to.
    source: &'a str,
    task: &'a str,
    commit: &'a str,
    target: &'a str,
    diff: &'a str,
    cut: bool,
}

/// Starts a review of the task's changes: a new task for `agent` at the task's latest restore
/// point, so it sees the files as they are now, whose prompt holds the original task prompt and
/// the diff against the project's default branch. The prompt asks it to report comments and not
/// to change files. The original task is not touched; nothing is applied to it.
#[tauri::command]
pub async fn review_task(
    database: State<'_, Database>,
    worktrees: State<'_, TaskWorktreeLocks>,
    task_id: String,
    agent: AgentKind,
    title: String,
    template: String,
    cut_note: String,
) -> Result<CreatedTask, String> {
    let (task, default_branch) = {
        let connection = database.lock()?;
        let task = TaskRecord::get(&connection, &task_id).map_err(to_text)?;
        let repo = RepoRecord::get(&connection, &task.repo_id).map_err(to_text)?;
        (task, repo.default_branch)
    };
    let Some(worktree) = git_worktree(&database, &task_id)? else {
        return Err("Only an open task in a git project can be reviewed.".to_owned());
    };
    let id = task_id.clone();
    let (point, target, diff, cut) = blocking(move || {
        let git = Git::new(&worktree);
        let point = brachio_git::latest_fork_point(&git, &id)?;
        let target = brachio_git::merge_target(&git, &default_branch).reference;
        let (diff, cut) =
            brachio_git::review_patch(&git, &point.commit, &target, REVIEW_PATCH_BYTES)?;
        Ok((point, target, diff, cut))
    })
    .await?;
    if diff.trim().is_empty() {
        return Err("The task has no changes against the default branch to review.".to_owned());
    }
    let prompt = review_prompt(
        &template,
        &cut_note,
        &ReviewFields {
            title: &task.title,
            source: &task_id,
            task: &task.prompt,
            commit: &point.short,
            target: target
                .trim_start_matches("refs/remotes/")
                .trim_start_matches("refs/heads/"),
            diff: &diff,
            cut,
        },
    );
    let request = CreateTaskRequest {
        repo_id: task.repo_id,
        parent_task_id: None,
        title,
        prompt,
        agent,
        account_id: None,
        base: Some(point.commit),
        codex_conversation_id: None,
        compare_group: None,
        profile: None,
        max_open_children: None,
        scheduled: false,
        after: Vec::new(),
    };
    // Creating the task does not start its agent: the window does that after this command
    // returns, so the link below exists before the reviewer can send its first comment.
    let created = create_task(&database, &worktrees, request).await?;
    brachio_store::link_review(
        &*database.lock()?,
        &created.task.id,
        &task_id,
        crate::pr_status::now_ms(),
    )
    .map_err(to_text)?;
    Ok(created)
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

#[cfg(test)]
mod tests {
    use super::{forked_prompt, review_prompt, ReviewFields};

    const TEMPLATE: &str = "Forked from {title} at {commit} ({time}).";

    #[test]
    fn the_handoff_follows_the_original_prompt_after_a_blank_line() {
        assert_eq!(
            forked_prompt(
                "Add login",
                TEMPLATE,
                "Login",
                "abc1234",
                "2026-11-30 09:15"
            ),
            "Add login\n\nForked from Login at abc1234 (2026-11-30 09:15)."
        );
    }

    #[test]
    fn a_task_without_a_prompt_starts_from_the_handoff_alone() {
        assert_eq!(
            forked_prompt("  \n", TEMPLATE, "Login", "abc1234", "now"),
            "Forked from Login at abc1234 (now)."
        );
    }

    #[test]
    fn a_title_that_looks_like_a_placeholder_is_kept_as_written() {
        assert_eq!(
            forked_prompt("p", "{title} / {commit}", "{commit}", "abc1234", "t"),
            "p\n\n{commit} / abc1234"
        );
    }

    fn fields<'a>(task: &'a str, diff: &'a str, cut: bool) -> ReviewFields<'a> {
        ReviewFields {
            title: "Login",
            source: "task-1",
            task,
            commit: "abc1234",
            target: "origin/main",
            diff,
            cut,
        }
    }

    const REVIEW: &str =
        "Review {title} ({source}) at {commit} against {target}.\nTask: {task}\n{diff}";

    #[test]
    fn a_review_prompt_carries_the_task_and_the_diff() {
        assert_eq!(
            review_prompt(REVIEW, "(cut)", &fields("Add login\n", "+a\n", false)),
            "Review Login (task-1) at abc1234 against origin/main.\nTask: Add login\n+a"
        );
    }

    #[test]
    fn a_cut_diff_says_so() {
        assert_eq!(
            review_prompt("{diff}", "(cut)", &fields("t", "+a\n", true)),
            "+a\n(cut)"
        );
    }

    #[test]
    fn task_text_that_looks_like_a_placeholder_is_kept_as_written() {
        assert_eq!(
            review_prompt("{task}|{diff}", "", &fields("{diff}", "+x", false)),
            "{diff}|+x"
        );
    }
}
