//! Runs the real `brachio hook pre-tool-use` the way Claude Code would.

use brachio_runtime::mailbox::{MailRequest, MailResponse};
use brachio_runtime::transport;
use brachio_runtime::wire::{read_message, write_message, MAX_MESSAGE, MAX_RESPONSE};
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::process::Command;
use uuid::Uuid;

const BRACHIO: &str = env!("CARGO_BIN_EXE_brachio");
const HOME: &str = "/Users/tester";

fn call(tool: &str, input: &serde_json::Value) -> String {
    serde_json::json!({
        "session_id": "s1",
        "hook_event_name": "PreToolUse",
        "tool_name": tool,
        "tool_input": input,
        "tool_use_id": "t1"
    })
    .to_string()
}

/// Runs the hook and returns its standard output and exit status.
async fn hook(endpoint: Option<&str>, input: &str) -> (String, i32) {
    let mut command = Command::new(BRACHIO);
    command
        .args(["hook", "pre-tool-use"])
        .env("HOME", HOME)
        .env_remove("BRACHIO_HOOK_ENDPOINT")
        .env_remove("BRACHIO_TERMINAL_KEY")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    if let Some(endpoint) = endpoint {
        command
            .env("BRACHIO_HOOK_ENDPOINT", endpoint)
            .env("BRACHIO_TERMINAL_KEY", "task1:agent");
    }
    let mut child = command.spawn().expect("start brachio");
    let mut stdin = child.stdin.take().expect("stdin");
    stdin.write_all(input.as_bytes()).await.expect("send");
    drop(stdin);
    let output = child.wait_with_output().await.expect("finish");
    (
        String::from_utf8_lossy(&output.stdout).trim().to_owned(),
        output.status.code().unwrap_or(-1),
    )
}

#[tokio::test]
async fn a_secret_read_is_refused_in_the_agents_format_and_the_app_is_told() {
    let endpoint = format!("pre-{}", &Uuid::new_v4().simple().to_string()[..12]);
    let listener = transport::listen(&endpoint).expect("listen");
    let server = tokio::spawn(async move {
        use interprocess::local_socket::tokio::prelude::*;
        let stream = listener.accept().await.expect("accept");
        let mut reader = BufReader::new(stream);
        let message = read_message(&mut reader, MAX_MESSAGE)
            .await
            .expect("read")
            .expect("a request");
        write_message(reader.get_mut(), &MailResponse::ToolBlocked, MAX_RESPONSE)
            .await
            .expect("answer");
        let _ = reader.get_mut().shutdown().await;
        serde_json::from_slice::<MailRequest>(&message).expect("decode")
    });
    let input = call(
        "Bash",
        &serde_json::json!({ "command": "cat ~/.ssh/id_rsa" }),
    );
    let (output, status) = hook(Some(&endpoint), &input).await;
    assert_eq!(status, 0);
    let answer: serde_json::Value = serde_json::from_str(&output).expect("json answer");
    assert_eq!(answer["hookSpecificOutput"]["hookEventName"], "PreToolUse");
    assert_eq!(answer["hookSpecificOutput"]["permissionDecision"], "deny");
    assert!(answer["hookSpecificOutput"]["permissionDecisionReason"]
        .as_str()
        .is_some_and(|reason| reason.contains("SSH private key")));
    match server.await.expect("app task") {
        MailRequest::ToolBlocked { key, tool, .. } => {
            assert_eq!((key.as_str(), tool.as_str()), ("task1:agent", "Bash"));
        }
        other => panic!("unexpected request {other:?}"),
    }
}

#[tokio::test]
async fn a_refusal_stands_even_when_the_app_is_not_running() {
    let input = call(
        "Read",
        &serde_json::json!({ "file_path": "$HOME/.aws/credentials" }),
    );
    let missing = format!("pre-{}", &Uuid::new_v4().simple().to_string()[..12]);
    for endpoint in [None, Some(missing.as_str())] {
        let (output, status) = hook(endpoint, &input).await;
        assert_eq!(status, 0);
        assert!(
            output.contains("\"permissionDecision\":\"deny\""),
            "{output}"
        );
    }
}

#[tokio::test]
async fn everything_else_prints_nothing_and_exits_normally() {
    let ordinary = call("Read", &serde_json::json!({ "file_path": "src/main.rs" }));
    let public_key = call(
        "Read",
        &serde_json::json!({ "file_path": "~/.ssh/id_rsa.pub" }),
    );
    for input in [
        ordinary.as_str(),
        public_key.as_str(),
        "not json",
        "",
        r#"{"tool_name":"Read"}"#,
        r#"{"tool_name":"Read","tool_input":"~/.ssh/id_rsa"}"#,
    ] {
        let (output, status) = hook(None, input).await;
        assert_eq!((output.as_str(), status), ("", 0), "{input}");
    }
}
