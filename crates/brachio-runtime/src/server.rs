//! Accepts connections and answers requests until the runtime has nothing left to serve.

use std::io;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use brachio_runtime::endpoint::{self, Liveness};
use brachio_runtime::protocol;
use brachio_runtime::transport;
use brachio_runtime::wire::{
    accepted, await_outcome, fit_response, read_message, write_message, Action, Request, Response,
    ResponseResult, StatusInfo, IO_TIMEOUT, MAX_MESSAGE, MAX_RESPONSE,
};
use interprocess::local_socket::tokio::prelude::*;
use interprocess::local_socket::tokio::Stream;
use tokio::io::{AsyncReadExt, BufReader};

use crate::journal::{self, Journal};
use crate::runtime::Runtime;
use crate::session::{get, lock, Session};

pub(crate) async fn serve(pipe: &str, state_dir: Option<PathBuf>) -> Result<()> {
    let listener = match own(pipe).await {
        Ok(listener) => listener,
        Err((code, error)) => {
            eprintln!("cannot own endpoint {pipe}: {error}");
            std::process::exit(code);
        }
    };
    // The journal is read only after this process owns the endpoint, so every record in it
    // belongs to a runtime that is gone.
    let journal = state_dir
        .map_or_else(|| journal::default_directory(pipe), Ok)
        .and_then(|directory| Journal::open(&directory));
    let journal = match journal {
        Ok(journal) => Some(journal),
        Err(error) => {
            eprintln!("running without a journal: {error}");
            None
        }
    };
    run(listener, Arc::new(Runtime::new(journal))).await
}

/// Accepts connections. Reaping and journal writes run on a blocking thread, one pass at a time,
/// so a slow disk delays only the next pass and never the accept loop.
async fn run(
    listener: interprocess::local_socket::tokio::Listener,
    runtime: Arc<Runtime>,
) -> Result<()> {
    let mut check = tokio::time::interval(Duration::from_secs(1));
    check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut maintenance: Option<tokio::task::JoinHandle<()>> = None;
    let mut connections = tokio::task::JoinSet::new();
    loop {
        let stream = tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok(stream) => stream,
                // One failed accept must not end the process that keeps every session alive.
                Err(error) => {
                    eprintln!("runtime could not accept a connection: {error}");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                }
            },
            _ = check.tick(), if maintenance.is_none() => {
                let runtime = Arc::clone(&runtime);
                maintenance = Some(tokio::task::spawn_blocking(move || runtime.maintain()));
                continue;
            }
            _ = async { (&mut maintenance.as_mut().expect("guarded")).await }, if maintenance.is_some() => {
                maintenance = None;
                while connections.try_join_next().is_some() {}
                // A program leaves the table before its followers have its last output and exit.
                if runtime.finished() && connections.is_empty() {
                    return Ok(());
                }
                continue;
            }
        };
        let runtime = Arc::clone(&runtime);
        connections.spawn(async move {
            if let Err(error) = respond(stream, runtime).await {
                let disconnected = error
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|error| error.kind() == std::io::ErrorKind::BrokenPipe);
                if !disconnected {
                    eprintln!("runtime connection ended: {error}");
                }
            }
        });
    }
}

/// Take the endpoint. Another runtime answering proves the endpoint is in use. Only a refused
/// or missing endpoint proves its owner is gone, and only then is the leftover replaced.
pub(crate) async fn own(
    pipe: &str,
) -> Result<interprocess::local_socket::tokio::Listener, (i32, io::Error)> {
    let first = match transport::listen(pipe) {
        Ok(listener) => return Ok(listener),
        Err(error) => error,
    };
    let probe = transport::connect(pipe).await;
    match endpoint::classify(&probe) {
        Liveness::Serving => Err((endpoint::EXIT_OCCUPIED, first)),
        Liveness::Unknown => Err((endpoint::EXIT_UNCERTAIN, first)),
        Liveness::Dead => transport::reclaim(pipe)
            .and_then(|()| transport::listen(pipe))
            .map_err(|error| (endpoint::EXIT_UNCERTAIN, error)),
    }
}

pub(crate) async fn respond(mut stream: Stream, runtime: Arc<Runtime>) -> Result<()> {
    let message = tokio::time::timeout(
        IO_TIMEOUT,
        read_message(&mut BufReader::new(&mut stream), MAX_MESSAGE),
    )
    .await??
    .context("connection closed before request")?;
    let request = serde_json::from_slice::<Request>(&message)
        .map_err(anyhow::Error::from)
        .and_then(accepted);
    let version = request
        .as_ref()
        .map_or(protocol::CURRENT, |request| request.version);
    let result = match request {
        Ok(Request {
            action: Action::Follow { key, after },
            ..
        }) => {
            let session =
                lock(&runtime.sessions).and_then(|sessions| get(&sessions, &key).cloned());
            match session {
                Ok(session) => {
                    return follow(&mut stream, &runtime.instance, version, session, after).await
                }
                Err(error) => Err(error),
            }
        }
        Ok(Request {
            action: Action::FollowFrame { key },
            ..
        }) => {
            let session =
                lock(&runtime.sessions).and_then(|sessions| get(&sessions, &key).cloned());
            match session {
                Ok(session) => {
                    let snapshot = session.snapshot()?;
                    if let ResponseResult::Snapshot { screen, .. } = &snapshot {
                        if let Some(offset) = screen.resume_offset {
                            send_response(&mut stream, &runtime.instance, version, Ok(snapshot))
                                .await?;
                            return follow(
                                &mut stream,
                                &runtime.instance,
                                version,
                                session,
                                offset,
                            )
                            .await;
                        }
                    }
                    Err(anyhow!(
                        "terminal frame is not at a supported replay boundary"
                    ))
                }
                Err(error) => Err(error),
            }
        }
        Ok(request) => {
            await_outcome(
                request.action.changes_state(),
                tokio::task::spawn_blocking({
                    let runtime = Arc::clone(&runtime);
                    move || runtime.execute(request)
                }),
            )
            .await??
        }
        Err(error) => Err(error),
    };
    send_response(&mut stream, &runtime.instance, version, result).await
}

pub(crate) async fn send_response(
    stream: &mut Stream,
    instance: &str,
    version: u8,
    result: Result<ResponseResult>,
) -> Result<()> {
    let result = match result {
        Ok(result) => fit_response(instance, result),
        Err(error) => ResponseResult::Error {
            error: format!("{error:#}"),
        },
    };
    tokio::time::timeout(
        IO_TIMEOUT,
        write_message(
            stream,
            &Response {
                version,
                instance,
                result,
            },
            MAX_RESPONSE,
        ),
    )
    .await?
}

pub(crate) async fn follow(
    stream: &mut Stream,
    instance: &str,
    version: u8,
    mut session: Session,
    mut offset: u64,
) -> Result<()> {
    let mut first = true;
    let mut last_status: Option<StatusInfo> = None;
    loop {
        // Mark updates before reading the journal. A write that arrives after
        // the snapshot remains observable when we begin waiting.
        session.updates.borrow_and_update();
        let result = session.describe(Some(offset));
        let (next, end, exited, status) = match &result {
            Ok(ResponseResult::Success {
                session,
                output: Some(page),
            }) => (page.next, page.end, session.exited, session.status.clone()),
            _ => return send_response(stream, instance, version, result).await,
        };
        if first || next != offset || exited || status != last_status {
            send_response(stream, instance, version, result).await?;
        }
        first = false;
        last_status = status;
        offset = next;
        if offset < end {
            continue;
        }
        if exited {
            return Ok(());
        }
        let mut input = [0];
        tokio::select! {
            changed = session.updates.changed() => { changed.context("terminal updates closed")?; }
            _ = stream.read(&mut input) => return Ok(()),
        }
    }
}

#[cfg(test)]
mod stalled_journal_tests {
    use std::sync::mpsc;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use brachio_runtime::client::Client;
    use brachio_runtime::transport;
    use brachio_runtime::wire::{Action, ResponseResult};

    use super::run;
    use crate::journal::Journal;
    use crate::runtime::Runtime;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn guarded_stop_waits_for_journal_removal_without_losing_the_session() {
        use brachio_runtime::client::ClientError;
        use brachio_runtime::wire::IO_TIMEOUT;

        let pipe = format!(
            "stop-stall-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..12]
        );
        let directory = std::env::temp_dir().join(&pipe);
        let mut journal = Journal::open(&directory).expect("open journal");
        let (entered, removal_started) = tokio::sync::oneshot::channel();
        let (release, unblock) = mpsc::channel();
        // The initial removal belongs to Ensure. Delay only the subsequent guarded stop.
        let gate = Arc::new(Mutex::new(None::<tokio::sync::oneshot::Sender<()>>));
        let removal_gate = Arc::clone(&gate);
        let unblock = Mutex::new(unblock);
        journal.before_remove = Some(Box::new(move || {
            if let Some(entered) = removal_gate.lock().expect("entry gate").take() {
                let _ = entered.send(());
                unblock
                    .lock()
                    .expect("release gate")
                    .recv_timeout(Duration::from_secs(30))
                    .expect("test released journal removal");
            }
        }));

        let runtime = Arc::new(Runtime::new(Some(journal)));
        let listener = transport::listen(&pipe).expect("listen");
        let server = tokio::spawn(run(listener, Arc::clone(&runtime)));
        let client = Client::new(&pipe);
        let key = "task:guarded".to_owned();
        let launched = client
            .call(Action::Ensure {
                key: key.clone(),
                cwd: std::env::temp_dir(),
            })
            .await
            .expect("launch");
        let ResponseResult::Success { session, .. } = launched.result else {
            panic!("expected session");
        };
        let instance = launched.instance;
        let session_id = session.session_id.to_string().parse().expect("session ID");
        assert!(matches!(
            client
                .call(Action::StopGuarded {
                    key: key.clone(),
                    instance: instance.clone(),
                    session_id: u64::MAX,
                })
                .await,
            Err(ClientError::Refused(_))
        ));

        runtime.persist();
        let journal = runtime.journal.as_ref().expect("journal");
        assert_eq!(
            journal.load().expect("read initial journal").records.len(),
            1
        );
        *gate.lock().expect("arm removal gate") = Some(entered);
        let stopper = Client::new(&pipe);
        let stop_key = key.clone();
        let stop_instance = instance.clone();
        let mut stopping = tokio::spawn(async move {
            stopper
                .call(Action::StopGuarded {
                    key: stop_key,
                    instance: stop_instance,
                    session_id,
                })
                .await
        });
        tokio::time::timeout(Duration::from_secs(30), removal_started)
            .await
            .expect("reached journal removal")
            .expect("entry signal");
        assert!(
            tokio::time::timeout(IO_TIMEOUT + Duration::from_millis(250), &mut stopping)
                .await
                .is_err(),
            "the stop replied while journal removal was blocked"
        );
        let live = client
            .call(Action::Inspect { key: key.clone() })
            .await
            .expect("inspect");
        assert_eq!(live.instance, instance);
        let ResponseResult::Success { session: live, .. } = live.result else {
            panic!("expected the same live session");
        };
        assert_eq!(live.session_id, session.session_id);
        assert!(!live.exited);

        release.send(()).expect("release journal removal");
        let stopped = tokio::time::timeout(Duration::from_secs(10), stopping)
            .await
            .expect("stop completed")
            .expect("join")
            .expect("stop response");
        assert!(matches!(stopped.result, ResponseResult::Success { .. }));
        client.call(Action::Drain).await.expect("drain");
        tokio::time::timeout(Duration::from_secs(30), server)
            .await
            .expect("runtime drained")
            .expect("join server")
            .expect("run");
        assert!(journal.load().expect("read journal").records.is_empty());
        std::fs::remove_dir_all(directory).expect("remove test journal");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stalled_journal_write_does_not_stop_new_requests() {
        let directory = std::env::temp_dir().join(format!("brachio-stall-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        let mut journal = Journal::open(&directory).expect("open journal");
        let (entered_sender, entered) = mpsc::channel();
        let (release, release_receiver) = mpsc::channel::<()>();
        let entered_sender = Mutex::new(entered_sender);
        let release_receiver = Mutex::new(release_receiver);
        journal.before_save = Some(Box::new(move || {
            let _ = entered_sender.lock().expect("entered").send(());
            let _ = release_receiver.lock().expect("release").recv();
        }));
        let runtime = Arc::new(Runtime::new(Some(journal)));
        let pipe = format!("stall-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
        let launch = Arc::clone(&runtime);
        let key = "task/stalled".to_owned();
        let cwd = std::env::temp_dir();
        tokio::task::spawn_blocking(move || {
            launch.execute(brachio_runtime::wire::Request {
                version: brachio_runtime::protocol::CURRENT,
                action: Action::Ensure { key, cwd },
            })
        })
        .await
        .expect("join")
        .expect("launch");
        let listener = transport::listen(&pipe).expect("listen");
        let server = tokio::spawn(run(listener, Arc::clone(&runtime)));

        tokio::task::spawn_blocking(move || entered.recv_timeout(Duration::from_secs(30)))
            .await
            .expect("join")
            .expect("journal write never started");
        let client = Client::new(&pipe);
        let reply = tokio::time::timeout(Duration::from_secs(10), client.call(Action::Hello))
            .await
            .expect("hello answered while the journal write is stalled")
            .expect("hello");
        assert!(matches!(reply.result, ResponseResult::Hello { .. }));

        drop(release);
        server.abort();
        let _ = runtime.execute(brachio_runtime::wire::Request {
            version: brachio_runtime::protocol::CURRENT,
            action: Action::Stop {
                key: "task/stalled".to_owned(),
            },
        });
        let _ = std::fs::remove_dir_all(directory);
    }
}

#[cfg(test)]
mod drain_tests {
    use std::path::PathBuf;
    use std::sync::atomic::Ordering;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use brachio_pty::SpawnSpec;
    use brachio_runtime::client::Client;
    use brachio_runtime::transport;
    use brachio_runtime::wire::{Action, ResponseResult};
    use tokio::sync::watch;

    use super::run;
    use crate::launcher::shell_command;
    use crate::runtime::Runtime;
    use crate::session::{lock, Session};

    /// A program can leave the manager before its last output and exit status are recorded.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_draining_runtime_stays_until_followers_have_the_last_output_and_exit() {
        let runtime = Arc::new(Runtime::new(None));
        let (updates, receiver) = watch::channel(());
        let output = Arc::new(Mutex::default());
        // A real program holds the manager's table; its sink is silent so the test decides when
        // the last output arrives.
        let (program, args) = shell_command();
        let spec = SpawnSpec {
            program,
            args,
            cwd: std::env::temp_dir(),
            env: Vec::new(),
            unset: Vec::new(),
            rows: 24,
            cols: 80,
        };
        let id = runtime
            .manager
            .spawn(&spec, Arc::new(|_| {}))
            .expect("spawn");
        let session = Session {
            id,
            pid: 1,
            cwd: PathBuf::new(),
            output: Arc::clone(&output),
            updates: receiver,
        };
        lock(&runtime.sessions)
            .expect("sessions")
            .insert("task:agent".to_owned(), session);
        let pipe = format!("drain-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
        let listener = transport::listen(&pipe).expect("listen");
        let mut server = tokio::spawn(run(listener, Arc::clone(&runtime)));
        let (_, mut following) = Client::new(&pipe)
            .follow(Action::Follow {
                key: "task:agent".to_owned(),
                after: 0,
            })
            .await
            .expect("follow");

        runtime.draining.store(true, Ordering::SeqCst);
        runtime.manager.kill(id).expect("kill");
        while !runtime.manager.ids().expect("ids").is_empty() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        // Several maintenance passes go by.
        assert!(
            tokio::time::timeout(Duration::from_secs(3), &mut server)
                .await
                .is_err(),
            "the runtime stopped under a follower"
        );
        {
            let mut state = lock(&output).expect("output");
            state.record(b"tail");
            state.exited = true;
        }
        updates.send(()).expect("notify");
        let reply = following.next().await.expect("reply").expect("open");
        let ResponseResult::Success {
            session,
            output: Some(page),
        } = reply.result
        else {
            panic!("expected output");
        };
        assert!(session.exited);
        assert_eq!(page.bytes, b"tail");
        tokio::time::timeout(Duration::from_secs(30), server)
            .await
            .expect("the drained runtime stops")
            .expect("join")
            .expect("run");
    }
}
