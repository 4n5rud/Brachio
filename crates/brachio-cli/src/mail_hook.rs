//! `brachio hook mail`: tells a Claude Code agent, at no cost when there is nothing to tell, that
//! mail is waiting.
//!
//! Claude Code runs this after each tool call and when the user sends a prompt. It prints one
//! line of context when there is unread mail the app has yet to announce.
//! Every failure prints nothing and the agent carries on.

use std::io::{Read, Write};

use brachio_runtime::approval::{ENDPOINT_VARIABLE, KEY_VARIABLE};
use brachio_runtime::mailbox::{self, MailRequest, MailResponse};

pub fn run() {
    let (Ok(endpoint), Ok(key)) = (
        std::env::var(ENDPOINT_VARIABLE),
        std::env::var(KEY_VARIABLE),
    ) else {
        return;
    };
    let mut input = String::new();
    if std::io::stdin().read_to_string(&mut input).is_err() {
        return;
    }
    let Some(event) = event_name(&input) else {
        return;
    };
    show_unread_notice(&endpoint, key, &event);
}

pub fn prompt_ready() {
    let (Ok(endpoint), Ok(key)) = (
        std::env::var(ENDPOINT_VARIABLE),
        std::env::var(KEY_VARIABLE),
    ) else {
        return;
    };
    let Ok(input) = serde_json::from_reader::<_, serde_json::Value>(std::io::stdin().lock()) else {
        return;
    };
    let ready = match input
        .get("hook_event_name")
        .and_then(serde_json::Value::as_str)
    {
        Some("SessionStart" | "Stop") => true,
        Some("UserPromptSubmit") => false,
        _ => return,
    };
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return;
    };
    let _ = runtime.block_on(mailbox::call(
        &endpoint,
        &MailRequest::PromptReady { key, ready },
    ));
}

fn event_name(input: &str) -> Option<String> {
    let parsed: serde_json::Value = serde_json::from_str(input).ok()?;
    let event = parsed.get("hook_event_name")?.as_str()?.to_owned();
    matches!(event.as_str(), "PostToolUse" | "UserPromptSubmit").then_some(event)
}

fn show_unread_notice(endpoint: &str, key: String, event: &str) {
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return;
    };
    let _ = runtime.block_on(mailbox::call_with_ack(
        endpoint,
        &MailRequest::UnreadNotice {
            key,
            acknowledge: true,
        },
        mailbox::CALL_TIMEOUT,
        |response| {
            let unread = match response {
                MailResponse::NoticeOffer { unread, ids } if !ids.is_empty() => Some(*unread),
                MailResponse::UnreadNotice { unread } => *unread,
                _ => None,
            };
            if let Some(unread) = unread {
                let mut output = std::io::stdout().lock();
                writeln!(output, "{}", announcement(event, unread))?;
                output.flush()?;
            }
            Ok(())
        },
    ));
}

fn announcement(event: &str, unread: u32) -> String {
    let plural = if unread == 1 { "message" } else { "messages" };
    serde_json::json!({
        "hookSpecificOutput": {
            "hookEventName": event,
            "additionalContext":
                format!("Brachio: {unread} unread {plural}. Run `brachio check` when convenient.")
        }
    })
    .to_string()
}
