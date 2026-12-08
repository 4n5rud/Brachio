//! Verifies that the runtime can host arbitrary programs and report what they say about themselves.

use std::process::{Child, Command, Stdio};
use std::time::Duration;

use brachio_runtime::client::Client;
use brachio_runtime::wire::{Action, Reply, ResponseResult};
use uuid::Uuid;

const RUNTIME: &str = env!("CARGO_BIN_EXE_brachio-runtime");

struct Server(Child);

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn start() -> (Server, Client) {
    start_with(&[])
}

/// Starts a runtime that has `inherited` in its own environment.
fn start_with(inherited: &[(&str, &str)]) -> (Server, Client) {
    let name = format!("launch-{}", &Uuid::new_v4().simple().to_string()[..12]);
    let state = std::env::temp_dir().join(format!("brachio-state-{name}"));
    let server = Server(
        Command::new(RUNTIME)
            .args(["--pipe", &name, "--state-dir"])
            .arg(state)
            .arg("serve")
            .envs(inherited.iter().copied())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start runtime"),
    );
    (server, Client::new(&name))
}

async fn ready(client: &Client) {
    for _ in 0..200 {
        if client.call(Action::Hello).await.is_ok() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    panic!("runtime did not become ready");
}

fn launch(program: &str, args: &[&str], env: &[&str]) -> Action {
    launch_without(program, args, env, &[])
}

fn launch_without(program: &str, args: &[&str], env: &[&str], unset: &[&str]) -> Action {
    Action::Launch {
        key: "agent".to_owned(),
        cwd: std::env::temp_dir(),
        program: program.to_owned(),
        args: args.iter().map(|arg| (*arg).to_owned()).collect(),
        env: env.iter().map(|entry| (*entry).to_owned()).collect(),
        unset: unset.iter().map(|name| (*name).to_owned()).collect(),
        rows: 30,
        cols: 100,
    }
}

#[tokio::test]
async fn a_launched_program_receives_its_arguments_and_environment() {
    let (_host, client) = start();
    ready(&client).await;
    let action = if cfg!(windows) {
        launch(
            "cmd.exe",
            &["/d", "/c", "echo %BRACHIO_PROBE%"],
            &["BRACHIO_PROBE=launched-ok"],
        )
    } else {
        launch(
            "sh",
            &["-c", "echo $BRACHIO_PROBE"],
            &["BRACHIO_PROBE=launched-ok"],
        )
    };
    client.call(action).await.expect("launch");
    assert!(output_until_exit(&client).await.contains("launched-ok"));
}

#[tokio::test]
async fn a_variable_the_launch_removes_does_not_reach_the_program() {
    let (_host, client) = start_with(&[
        ("BRACHIO_INHERITED", "from-the-runtime"),
        ("BRACHIO_ALSO_INHERITED", "kept"),
    ]);
    ready(&client).await;
    let action = if cfg!(windows) {
        launch_without(
            "cmd.exe",
            &[
                "/d",
                "/c",
                "if defined BRACHIO_INHERITED (echo removed=[no]) else (echo removed=[yes]) & echo kept=[%BRACHIO_ALSO_INHERITED%]",
            ],
            &[],
            &["BRACHIO_INHERITED"],
        )
    } else {
        launch_without(
            "sh",
            &[
                "-c",
                "if [ -z \"${BRACHIO_INHERITED+set}\" ]; then removed=yes; else removed=no; fi; echo \"removed=[$removed] kept=[$BRACHIO_ALSO_INHERITED]\"",
            ],
            &[],
            &["BRACHIO_INHERITED"],
        )
    };
    client.call(action).await.expect("launch");
    let output = output_until_exit(&client).await;
    assert!(output.contains("removed=[yes]"), "{output}");
    assert!(output.contains("kept=[kept]"), "{output}");
}

#[tokio::test]
async fn a_variable_to_remove_must_be_a_plain_name() {
    let (_host, client) = start();
    ready(&client).await;
    let program = if cfg!(windows) { "cmd.exe" } else { "sh" };
    let error = client
        .call(launch_without(program, &[], &[], &["NAME=value"]))
        .await
        .expect_err("a name with a value");
    assert!(error.to_string().contains("plain name"), "{error}");
}

/// Everything the program under the key "agent" writes until it exits.
async fn output_until_exit(client: &Client) -> String {
    let (first, mut following) = client
        .follow(Action::Follow {
            key: "agent".to_owned(),
            after: 0,
        })
        .await
        .expect("follow");
    let mut seen = Vec::new();
    let absorb = |seen: &mut Vec<u8>, reply: Reply| {
        let ResponseResult::Success { session, output } = reply.result else {
            return false;
        };
        if let Some(page) = output {
            seen.extend(page.bytes);
        }
        session.exited
    };
    let mut exited = absorb(&mut seen, first);
    while !exited {
        let reply = tokio::time::timeout(Duration::from_secs(8), following.next())
            .await
            .expect("output arrived in time")
            .expect("follow reply");
        let Some(reply) = reply else { break };
        exited = absorb(&mut seen, reply);
    }
    String::from_utf8_lossy(&seen).into_owned()
}

#[tokio::test]
async fn the_first_snapshot_uses_the_dimensions_requested_at_launch() {
    let (_host, client) = start();
    ready(&client).await;
    let (program, args): (&str, &[&str]) = if cfg!(windows) {
        ("cmd.exe", &["/d"])
    } else {
        ("sh", &["-i"])
    };
    client
        .call(launch(program, args, &[]))
        .await
        .expect("launch");
    let reply = client
        .call(Action::Snapshot {
            key: "agent".to_owned(),
        })
        .await
        .expect("read initial snapshot");
    client
        .call(Action::Stop {
            key: "agent".to_owned(),
        })
        .await
        .expect("stop test shell");
    let ResponseResult::Snapshot { screen, .. } = reply.result else {
        panic!("expected a screen snapshot");
    };
    assert_eq!((screen.rows, screen.cols), (30, 100));
}

#[tokio::test]
async fn a_malformed_environment_entry_is_refused() {
    let (_host, client) = start();
    ready(&client).await;
    let program = if cfg!(windows) { "cmd.exe" } else { "sh" };
    let error = client
        .call(launch(program, &[], &["NO_EQUALS_SIGN"]))
        .await
        .expect_err("malformed environment");
    assert!(error.to_string().contains("NAME=value"), "{error}");
}

#[cfg(unix)]
#[tokio::test]
async fn status_reports_from_the_program_reach_followers() {
    let (_host, client) = start();
    ready(&client).await;
    let script = "printf '\\033]7501;state=working\\007'; sleep 1; printf '\\033]7501;state=idle\\007'; sleep 3";
    client
        .call(launch("sh", &["-c", script], &[]))
        .await
        .expect("launch");

    let (first, mut following) = client
        .follow(Action::Follow {
            key: "agent".to_owned(),
            after: 0,
        })
        .await
        .expect("follow");
    let mut states = Vec::new();
    let absorb = |states: &mut Vec<&'static str>, reply: Reply| {
        if let ResponseResult::Success { session, .. } = reply.result {
            let state = session
                .status
                .map(|status| serde_json::to_value(status).expect("encode status"))
                .and_then(|value| value["state"].as_str().map(str::to_owned));
            match state.as_deref() {
                Some("working") if !states.contains(&"working") => states.push("working"),
                Some("idle") if !states.contains(&"idle") => states.push("idle"),
                _ => {}
            }
        }
    };
    absorb(&mut states, first);
    while !states.contains(&"idle") {
        let reply = tokio::time::timeout(Duration::from_secs(8), following.next())
            .await
            .expect("status arrived in time")
            .expect("follow reply")
            .expect("connection open");
        absorb(&mut states, reply);
    }
    assert_eq!(states, ["working", "idle"]);
}

/// A full-screen program such as Codex that has written more than the runtime keeps can still be
/// reattached: the frame redraws its screen, where replaying the kept output would leave it blank.
#[cfg(unix)]
#[tokio::test]
async fn a_full_screen_program_with_long_output_is_reattached_from_its_frame() {
    let (_host, client) = start();
    ready(&client).await;
    let script = "printf '\\033[?1049h'; i=0; while [ $i -lt 400 ]; do \
                  printf '\\033[H%01000d' 0; i=$((i+1)); done; \
                  printf '\\033[H\\033[2Jbrachio-full-screen-ready'; sleep 20";
    client
        .call(launch("sh", &["-c", script], &[]))
        .await
        .expect("launch");

    let mut frame = None;
    for _ in 0..200 {
        match client
            .follow(Action::FollowFrame {
                key: "agent".to_owned(),
            })
            .await
        {
            Ok((first, _following)) => {
                if let ResponseResult::Snapshot { screen, .. } = first.result {
                    if screen.ansi.contains("brachio-full-screen-ready") {
                        frame = Some(screen);
                        break;
                    }
                }
            }
            Err(brachio_runtime::client::ClientError::Refused(_)) => {}
            Err(error) => panic!("{error}"),
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    let frame = frame.expect("a frame of the full screen to follow from");
    assert!(frame.alternate_screen);
    assert!(frame.resume_offset.expect("resume offset") > 256 * 1024);
    client
        .call(Action::Stop {
            key: "agent".to_owned(),
        })
        .await
        .expect("stop");
}
