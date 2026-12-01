//! What agents' hooks and helper commands share with the app: where the app listens, which
//! terminal is asking, the answer to a question the app shows the user, and the output that
//! stops a dangerous tool call.
//!
//! Agents ask for tool permission in their own terminal. The app does not answer those
//! questions; an older `brachio hook permission-request` setting prints nothing, which leaves
//! the question to the terminal.

use serde::{Deserialize, Serialize};

/// Names the socket the app listens on for hook and helper requests.
pub const ENDPOINT_VARIABLE: &str = "BRACHIO_HOOK_ENDPOINT";
/// Names the terminal the agent runs in, such as `<task id>:agent`.
pub const KEY_VARIABLE: &str = "BRACHIO_TERMINAL_KEY";

/// The user's answer to a question the app shows, such as running QA or creating a task.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "behavior", rename_all = "snake_case")]
pub enum Decision {
    /// Go ahead.
    Allow,
    /// Do not go ahead.
    Deny {
        /// Why, for the record.
        message: String,
    },
}

/// The text the `PreToolUse` hook prints to stop a tool call and tell the agent why.
#[must_use]
pub fn pre_tool_use_deny(reason: &str) -> String {
    serde_json::json!({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": reason
        }
    })
    .to_string()
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_blocked_call_prints_the_pre_tool_use_deny_format_with_the_reason() {
        let output: serde_json::Value =
            serde_json::from_str(&super::pre_tool_use_deny("not this file")).expect("json");
        assert_eq!(
            output,
            serde_json::json!({
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": "deny",
                    "permissionDecisionReason": "not this file"
                }
            })
        );
    }
}
