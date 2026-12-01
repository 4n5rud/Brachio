//! Runs the real `brachio hook permission-request` the way an agent's hook from an older version's
//! settings would. The app no longer answers permission questions, so the hook must not ask it.

use std::process::Stdio;
use std::time::Duration;

use brachio_runtime::transport;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use uuid::Uuid;

const BRACHIO: &str = env!("CARGO_BIN_EXE_brachio");
const QUESTION: &str = r#"{"session_id":"s1","hook_event_name":"PermissionRequest","tool_name":"Bash","tool_input":{"command":"pnpm add zod"},"tool_use_id":"t1"}"#;

#[tokio::test]
async fn the_old_permission_hook_prints_nothing_exits_normally_and_never_asks_the_app() {
    let name = format!("hook-{}", &Uuid::new_v4().simple().to_string()[..12]);
    let listener = transport::listen(&name).expect("listen");
    let app = tokio::spawn(async move {
        use interprocess::local_socket::tokio::prelude::*;
        listener.accept().await.is_ok()
    });

    let mut child = Command::new(BRACHIO)
        .args(["hook", "permission-request"])
        .env("BRACHIO_HOOK_ENDPOINT", &name)
        .env("BRACHIO_TERMINAL_KEY", "task1:agent")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start brachio");
    let mut stdin = child.stdin.take().expect("stdin");
    stdin
        .write_all(QUESTION.as_bytes())
        .await
        .expect("send question");
    drop(stdin);
    let output = tokio::time::timeout(Duration::from_secs(10), child.wait_with_output())
        .await
        .expect("the hook returns at once")
        .expect("finish");

    assert_eq!(output.status.code(), Some(0));
    assert!(output.stdout.is_empty(), "{:?}", output.stdout);
    assert!(output.stderr.is_empty(), "{:?}", output.stderr);
    // Give a connection that was never made a moment to arrive.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!app.is_finished(), "the hook connected to the app");
    app.abort();
}
