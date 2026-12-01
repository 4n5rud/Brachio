//! Archives a task whose pull request is merged, when nothing would be left behind. The user
//! turns this on in settings; the worktree and branch are never touched.

use brachio_git::Git;
use brachio_store::record_activity;
use rusqlite::Connection;
use serde::Serialize;
use tauri::State;

use crate::pr_status::PrStatuses;
use crate::workspace::{
    archive_unless_children_open, lock_open_git_task, now_ms, Database, TaskWorktreeLocks,
    OPEN_CHILDREN_PREFIX,
};

/// What happened to a task that looked ready to archive.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AutoArchive {
    /// The task is archived.
    Archived,
    /// Its checked-out commit is not known to be the head of a merged pull request.
    NotMerged,
    /// The worktree holds changes that are not committed.
    Uncommitted,
    /// It leads child tasks that are still open.
    HasOpenChildren,
}

/// Archives a clean worktree at the merged PR's head commit and records why it was archived.
fn archive_merged(
    connection: &Connection,
    id: &str,
    merged_pr: Option<(u64, String)>,
    porcelain: &str,
    local_head: Option<&str>,
    at_ms: i64,
) -> Result<AutoArchive, String> {
    let Some((number, merged_head)) = merged_pr else {
        return Ok(AutoArchive::NotMerged);
    };
    if !porcelain.trim().is_empty() {
        return Ok(AutoArchive::Uncommitted);
    }
    if local_head != Some(merged_head.as_str()) {
        return Ok(AutoArchive::NotMerged);
    }
    match archive_unless_children_open(connection, id, at_ms) {
        Ok(()) => {}
        Err(refusal) if refusal.starts_with(OPEN_CHILDREN_PREFIX) => {
            return Ok(AutoArchive::HasOpenChildren)
        }
        Err(error) => return Err(error),
    }
    let detail = format!("pull request #{number} merged");
    if let Err(error) = record_activity(connection, id, "auto_archived", Some(&detail), at_ms) {
        tracing::warn!(%error, "could not record the automatic archive");
    }
    tracing::info!(
        task = id,
        pull_request = number,
        "archived a task whose pull request is merged"
    );
    Ok(AutoArchive::Archived)
}

fn inspect_worktree(git: &Git) -> Result<(String, Option<String>), String> {
    let porcelain = git
        .run(&["status", "--porcelain", "--untracked-files=normal"])
        .map_err(|error| error.to_string())?;
    let head = git.run(&["rev-parse", "--verify", "HEAD^{commit}"]).ok();
    Ok((porcelain, head))
}

/// Archives the task if its clean worktree is at the merged pull request's head commit.
/// The caller checks that no agent of the task is working.
#[tauri::command]
pub async fn task_archive_if_merged(
    database: State<'_, Database>,
    worktrees: State<'_, TaskWorktreeLocks>,
    statuses: State<'_, PrStatuses>,
    id: String,
) -> Result<AutoArchive, String> {
    if statuses.merged_head(&id)?.is_none() {
        return Ok(AutoArchive::NotMerged);
    }
    // Held so a git action or a deletion cannot change the worktree between the check and the archive.
    let (task, _guard) = lock_open_git_task(&database, &worktrees, &id).await?;
    let path = task.worktree_path.clone();
    let (porcelain, local_head) =
        tauri::async_runtime::spawn_blocking(move || inspect_worktree(&Git::new(&path)))
            .await
            .map_err(|error| error.to_string())??;
    let merged_pr = statuses.merged_head(&id)?;
    let outcome = archive_merged(
        &*database.lock()?,
        &id,
        merged_pr,
        &porcelain,
        local_head.as_deref(),
        now_ms(),
    )?;
    if outcome == AutoArchive::Archived {
        crate::task_checkpoints::forget_for_task(&database, &id);
    }
    Ok(outcome)
}

#[cfg(test)]
mod tests {
    use brachio_store::{open_in_memory, task_activity, NewRepo, RepoRecord};
    use std::path::Path;

    use super::{archive_merged, inspect_worktree, AutoArchive, Git};

    fn database() -> rusqlite::Connection {
        let connection = open_in_memory().expect("open database");
        let repo = NewRepo {
            id: "r",
            name: "r",
            path: Path::new("/repo"),
            default_branch: "main",
            added_at_ms: 0,
            is_git: true,
        };
        RepoRecord::insert(&connection, &repo).expect("insert repo");
        connection
            .execute_batch(
                "INSERT INTO tasks (id, repo_id, title, prompt, branch, worktree_path, state, created_at_ms, parent_task_id)
                 VALUES ('t', 'r', 'T', '', 'b', '/w', 'active', 0, NULL),
                        ('lead', 'r', 'L', '', 'l', '/l', 'active', 0, NULL),
                        ('kid', 'r', 'K', '', 'k', '/k', 'active', 0, 'lead');",
            )
            .expect("insert tasks");
        connection
    }

    fn archived(connection: &rusqlite::Connection, id: &str) -> bool {
        connection
            .query_row(
                "SELECT archived_at_ms IS NOT NULL FROM tasks WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .expect("read task")
    }

    #[test]
    fn only_a_merged_pull_request_with_a_clean_worktree_archives_and_the_reason_is_recorded() {
        let connection = database();
        let head = "0123456789abcdef0123456789abcdef01234567";
        let pr = Some((7, head.to_owned()));
        assert_eq!(
            archive_merged(&connection, "t", None, "", Some(head), 1).expect("check"),
            AutoArchive::NotMerged
        );
        assert_eq!(
            archive_merged(
                &connection,
                "t",
                pr.clone(),
                " M src/lib.rs\n",
                Some(head),
                2
            )
            .expect("check"),
            AutoArchive::Uncommitted
        );
        assert_eq!(
            archive_merged(&connection, "t", pr.clone(), "?? notes.txt", Some(head), 3)
                .expect("check"),
            AutoArchive::Uncommitted
        );
        assert_eq!(
            archive_merged(&connection, "t", pr.clone(), "", None, 4).expect("check"),
            AutoArchive::NotMerged
        );
        assert!(!archived(&connection, "t"));
        assert_eq!(
            archive_merged(&connection, "t", pr, "", Some(head), 5).expect("check"),
            AutoArchive::Archived
        );
        assert!(archived(&connection, "t"));
        let events = task_activity(&connection, "t").expect("activity");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, "auto_archived");
        assert_eq!(events[0].detail.as_deref(), Some("pull request #7 merged"));
    }

    #[test]
    fn a_lead_with_open_children_stays() {
        let connection = database();
        let head = "0123456789abcdef0123456789abcdef01234567";
        assert_eq!(
            archive_merged(
                &connection,
                "lead",
                Some((1, head.to_owned())),
                "",
                Some(head),
                1
            )
            .expect("check"),
            AutoArchive::HasOpenChildren
        );
        assert!(!archived(&connection, "lead"));
    }

    #[test]
    fn a_clean_worktree_one_commit_past_the_merged_head_stays_open() {
        let connection = database();
        let dir = tempfile::tempdir().expect("temporary repository");
        let git = Git::new(dir.path());
        git.run(&["init", "-q"]).expect("initialize repository");
        let commit = |message: &str| {
            git.run(&[
                "-c",
                "user.name=Archive Test",
                "-c",
                "user.email=archive@example.test",
                "commit",
                "--allow-empty",
                "-qm",
                message,
            ])
            .expect("create commit");
        };
        commit("merged");
        let merged_head = git.run(&["rev-parse", "HEAD"]).expect("merged commit");
        commit("local only");
        let (porcelain, local_head) = inspect_worktree(&git).expect("inspect worktree");
        assert!(local_head.is_some());
        assert_ne!(Some(merged_head.as_str()), local_head.as_deref());
        assert!(porcelain.is_empty());
        assert_eq!(
            archive_merged(
                &connection,
                "t",
                Some((7, merged_head)),
                &porcelain,
                local_head.as_deref(),
                1,
            )
            .expect("check"),
            AutoArchive::NotMerged
        );
        assert!(!archived(&connection, "t"));
        assert!(task_activity(&connection, "t")
            .expect("activity")
            .is_empty());
    }
}
