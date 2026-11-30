//! The comments a review task made about another task. They wait for the person, who picks which
//! of them go to the original task's mailbox.

use brachio_store::{
    decide_review_comments, pending_review_comments, review_source, send_message, NewMessage,
    ReviewComment, TaskRecord,
};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::workspace::Database;

const SUBJECT_PREFIX: &str = "Review: ";
const SUBJECT_CHARS: usize = 190;

/// What a review task has waiting for the person.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingReview {
    source_task_id: String,
    source_title: String,
    comments: Vec<ReviewComment>,
}

/// The reviewed task and the comments not yet decided on, or none when the task is not a review.
#[tauri::command]
pub fn review_comments_list(
    database: State<'_, Database>,
    reviewer_task_id: String,
) -> Result<Option<PendingReview>, String> {
    let connection = database.lock()?;
    let Some(source) =
        review_source(&connection, &reviewer_task_id).map_err(|error| error.to_string())?
    else {
        return Ok(None);
    };
    let source_title = TaskRecord::get(&connection, &source)
        .map_err(|error| error.to_string())?
        .title;
    let comments = pending_review_comments(&connection, &reviewer_task_id)
        .map_err(|error| error.to_string())?;
    Ok(Some(PendingReview {
        source_task_id: source,
        source_title,
        comments,
    }))
}

/// The person's decision on the comments they were shown: the chosen ones go to the reviewed task's
/// mailbox and the other shown ones are dropped. Returns how many were sent.
#[tauri::command]
pub fn review_comments_send(
    app: AppHandle,
    database: State<'_, Database>,
    reviewer_task_id: String,
    shown: Vec<String>,
    chosen: Vec<String>,
) -> Result<usize, String> {
    let sent = {
        let mut connection = database.lock()?;
        let source = review_source(&connection, &reviewer_task_id)
            .map_err(|error| error.to_string())?
            .ok_or_else(|| "This task is not a review.".to_owned())?;
        let (from_key, to_key) = (
            format!("{reviewer_task_id}:agent"),
            format!("{source}:agent"),
        );
        let now = crate::pr_status::now_ms();
        let waiting = pending_review_comments(&connection, &reviewer_task_id)
            .map_err(|error| error.to_string())?;
        // Sending first, under the comment's own id, so a failure leaves the comments waiting and
        // trying again does not send one twice.
        for comment in waiting
            .iter()
            .filter(|comment| shown.contains(&comment.id) && chosen.contains(&comment.id))
        {
            let subject: String = comment.subject.chars().take(SUBJECT_CHARS).collect();
            send_message(
                &connection,
                &NewMessage {
                    id: &uuid::Uuid::new_v4().hyphenated().to_string(),
                    from_key: &from_key,
                    to_key: &to_key,
                    kind: "status",
                    priority: "normal",
                    subject: &format!("{SUBJECT_PREFIX}{subject}"),
                    body: &comment.body,
                    payload_json: None,
                    reply_to: None,
                    request_id: Some(&comment.id),
                    created_at_ms: now,
                },
            )
            .map_err(|error| error.to_string())?;
        }
        decide_review_comments(&mut connection, &reviewer_task_id, &shown, &chosen, now)
            .map_err(|error| error.to_string())?
            .len()
    };
    if let Err(error) = app.emit(crate::mailbox::CHANGED_EVENT, ()) {
        tracing::debug!(%error, "could not tell the window about the review messages");
    }
    Ok(sent)
}
