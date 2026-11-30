//! Reviews of a task by a second agent. The reviewer's comments wait here until the person picks
//! which of them go to the original task's mailbox; nothing reaches the original agent before that.

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

use crate::message_record::{MAX_BODY_BYTES, MAX_SUBJECT_CHARS};
use crate::StoreError;

/// Comments one review may have waiting for the person's decision.
pub const MAX_PENDING_REVIEW_COMMENTS: usize = 100;

/// One comment of a reviewer that the person has not decided on yet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewComment {
    /// Identifier.
    pub id: String,
    /// One line.
    pub subject: String,
    /// Details.
    pub body: String,
    /// When the reviewer wrote it, in milliseconds since the Unix epoch.
    pub created_at_ms: i64,
}

/// Records that `reviewer` reviews `source`.
///
/// # Errors
/// Fails for an unknown task or when the database call fails.
pub fn link_review(
    connection: &Connection,
    reviewer: &str,
    source: &str,
    now_ms: i64,
) -> Result<(), StoreError> {
    connection.execute(
        "INSERT OR IGNORE INTO task_reviews (reviewer_task_id, source_task_id, created_at_ms)
         VALUES (?1, ?2, ?3)",
        params![reviewer, source, now_ms],
    )?;
    Ok(())
}

/// The task a reviewer task reviews, or none when it is not a reviewer.
///
/// # Errors
/// Fails when the query fails.
pub fn review_source(
    connection: &Connection,
    reviewer: &str,
) -> Result<Option<String>, StoreError> {
    Ok(connection
        .query_row(
            "SELECT source_task_id FROM task_reviews WHERE reviewer_task_id = ?1",
            [reviewer],
            |row| row.get(0),
        )
        .optional()?)
}

/// Keeps a comment of a reviewer for the person to decide on.
///
/// # Errors
/// Fails with [`StoreError::Invalid`] for an empty or long subject, a long body, a task that is
/// not a reviewer, or too many comments waiting.
pub fn add_review_comment(
    connection: &Connection,
    id: &str,
    reviewer: &str,
    subject: &str,
    body: &str,
    now_ms: i64,
) -> Result<(), StoreError> {
    let subject = subject.trim();
    if subject.is_empty() || subject.chars().any(char::is_control) {
        return Err(StoreError::Invalid(
            "a review comment needs a one-line subject".to_owned(),
        ));
    }
    if subject.chars().count() > MAX_SUBJECT_CHARS {
        return Err(StoreError::Invalid(format!(
            "the subject is longer than {MAX_SUBJECT_CHARS} characters; put details in the body"
        )));
    }
    if body.len() > MAX_BODY_BYTES {
        return Err(StoreError::Invalid(format!(
            "the body is {} bytes; the limit is {MAX_BODY_BYTES}",
            body.len()
        )));
    }
    if review_source(connection, reviewer)?.is_none() {
        return Err(StoreError::Invalid(
            "only a review task can send review comments".to_owned(),
        ));
    }
    if pending_review_comments(connection, reviewer)?.len() >= MAX_PENDING_REVIEW_COMMENTS {
        return Err(StoreError::Invalid(format!(
            "{MAX_PENDING_REVIEW_COMMENTS} comments already wait for the user; stop here"
        )));
    }
    connection.execute(
        "INSERT INTO review_comments (id, reviewer_task_id, subject, body, created_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![id, reviewer, subject, body, now_ms],
    )?;
    Ok(())
}

/// The comments of a reviewer that wait for the person, oldest first.
///
/// # Errors
/// Fails when the query fails.
pub fn pending_review_comments(
    connection: &Connection,
    reviewer: &str,
) -> Result<Vec<ReviewComment>, StoreError> {
    let mut statement = connection.prepare(
        "SELECT id, subject, body, created_at_ms FROM review_comments
         WHERE reviewer_task_id = ?1 AND decided_at_ms IS NULL ORDER BY created_at_ms, rowid",
    )?;
    let rows = statement.query_map([reviewer], |row| {
        Ok(ReviewComment {
            id: row.get(0)?,
            subject: row.get(1)?,
            body: row.get(2)?,
            created_at_ms: row.get(3)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Settles the waiting comments the person was `shown`: the ones also in `chosen` count as sent,
/// the others as dropped. A comment not in `shown` stays waiting. Returns the sent comments,
/// oldest first, for the caller to send.
///
/// # Errors
/// Fails when the database cannot be written.
pub fn decide_review_comments<S: AsRef<str>>(
    connection: &mut Connection,
    reviewer: &str,
    shown: &[S],
    chosen: &[S],
    now_ms: i64,
) -> Result<Vec<ReviewComment>, StoreError> {
    let transaction = connection.transaction()?;
    let waiting = pending_review_comments(&transaction, reviewer)?;
    let mut picked = Vec::new();
    for comment in waiting {
        if !shown.iter().any(|id| id.as_ref() == comment.id) {
            continue;
        }
        let sent = chosen.iter().any(|id| id.as_ref() == comment.id);
        transaction.execute(
            "UPDATE review_comments SET decided_at_ms = ?2, sent = ?3 WHERE id = ?1",
            params![comment.id, now_ms, i64::from(sent)],
        )?;
        if sent {
            picked.push(comment);
        }
    }
    transaction.commit()?;
    Ok(picked)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{open_in_memory, NewRepo, NewTask, RepoRecord, TaskRecord};
    use std::path::Path;

    fn connection() -> Connection {
        let connection = open_in_memory().expect("open");
        RepoRecord::insert(
            &connection,
            &NewRepo {
                id: "r",
                name: "r",
                path: Path::new("/r"),
                default_branch: "main",
                added_at_ms: 0,
                is_git: true,
            },
        )
        .expect("repo");
        for id in ["source", "reviewer"] {
            TaskRecord::insert(
                &connection,
                &NewTask {
                    id,
                    repo_id: "r",
                    parent_task_id: None,
                    title: id,
                    prompt: "p",
                    branch: id,
                    worktree_path: Path::new("/w"),
                    agent_kind: None,
                    agent_session_id: None,
                    compare_group: None,
                    created_at_ms: 1,
                },
            )
            .expect("task");
        }
        link_review(&connection, "reviewer", "source", 2).expect("link");
        connection
    }

    #[test]
    fn only_a_review_task_can_leave_comments() {
        let connection = connection();
        let error = add_review_comment(&connection, "c", "source", "s", "b", 3).expect_err("no");
        assert!(error.to_string().contains("only a review task"));
        assert_eq!(
            review_source(&connection, "reviewer")
                .expect("ok")
                .as_deref(),
            Some("source")
        );
    }

    #[test]
    fn a_decision_sends_only_the_chosen_comments_and_settles_the_rest() {
        let mut connection = connection();
        for (id, at) in [("a", 3), ("b", 4), ("c", 5)] {
            add_review_comment(&connection, id, "reviewer", id, "body", at).expect("add");
        }

        let shown = ["a", "b", "c"];
        let picked = decide_review_comments(&mut connection, "reviewer", &shown, &["c", "a"], 9)
            .expect("decide");

        assert_eq!(
            picked.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
            ["a", "c"]
        );
        assert!(pending_review_comments(&connection, "reviewer")
            .expect("ok")
            .is_empty());
        assert!(
            decide_review_comments(&mut connection, "reviewer", &shown, &["b"], 10)
                .expect("ok")
                .is_empty()
        );
    }

    #[test]
    fn a_comment_the_person_was_not_shown_stays_waiting() {
        let mut connection = connection();
        add_review_comment(&connection, "a", "reviewer", "a", "", 3).expect("add");
        add_review_comment(&connection, "late", "reviewer", "late", "", 4).expect("add");

        decide_review_comments(&mut connection, "reviewer", &["a"], &["a"], 9).expect("send");

        add_review_comment(&connection, "later", "reviewer", "later", "", 10).expect("add");
        decide_review_comments(&mut connection, "reviewer", &["late"], &[], 11).expect("drop all");

        let waiting = pending_review_comments(&connection, "reviewer").expect("ok");
        assert_eq!(
            waiting.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
            ["later"]
        );
    }

    #[test]
    fn a_subject_must_be_one_line() {
        let connection = connection();
        assert!(add_review_comment(&connection, "c", "reviewer", "a\nb", "", 3).is_err());
        assert!(add_review_comment(&connection, "c", "reviewer", "  ", "", 3).is_err());
    }
}
