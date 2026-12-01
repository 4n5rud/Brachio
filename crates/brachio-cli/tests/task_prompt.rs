//! Tests prompt validation through the actual CLI without starting an agent.
use std::io::Write;
use std::process::{Command, Stdio};

#[test]
fn oversized_stdin_is_refused_before_connecting_to_the_app() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_brachio"))
        .args(["task", "create", "--title", "Example", "--prompt", "-"])
        .env("BRACHIO_HOOK_ENDPOINT", "not-a-running-brachio-endpoint")
        .env("BRACHIO_TERMINAL_KEY", "task:agent")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start CLI");
    child
        .stdin
        .take()
        .expect("stdin")
        .write_all(&vec![b'a'; 8193])
        .expect("write prompt");
    let output = child.wait_with_output().expect("wait for CLI");
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("Task prompt exceeds 8 KiB"));
}
