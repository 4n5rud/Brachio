use std::path::PathBuf;
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use brachio_runtime::protocol;
use brachio_runtime::wire::{Action, Request};

use super::*;

fn launch_exiting(runtime: &Runtime, key: &str) {
    let (program, args) = if cfg!(windows) {
        ("cmd.exe", vec!["/d", "/c", "echo done"])
    } else {
        ("sh", vec!["-c", "echo done"])
    };
    runtime
        .execute(Request {
            version: protocol::CURRENT,
            action: Action::Launch {
                key: key.to_owned(),
                cwd: std::env::temp_dir(),
                program: program.to_owned(),
                args: args.into_iter().map(str::to_owned).collect(),
                env: Vec::new(),
                unset: vec![],
                rows: 24,
                cols: 80,
            },
        })
        .expect("launch");
}

fn scratch(name: &str) -> PathBuf {
    let directory = std::env::temp_dir().join(format!("brachio-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&directory);
    directory
}

#[test]
fn failed_forget_keeps_the_record_available_for_retry() {
    let folder = scratch("forget-retry");
    let journal = Journal::open(&folder).expect("journal");
    let record = crate::journal::SessionRecord {
        key: "task:agent".into(),
        cwd: PathBuf::new(),
        instance: "old".into(),
        pid: 1,
        rows: 24,
        cols: 80,
        ansi: "screen".into(),
        cursor: (0, 0),
        alternate_screen: false,
        output_bytes: 6,
        exited: true,
        exit_code: Some(0),
        saved_at_ms: 1,
    };
    journal.save(&record).expect("save screen");
    let runtime = Runtime::new(Some(journal));
    let path = folder.join(format!(
        "{}.json",
        brachio_runtime::paths::journal_stem(&record.key)
    ));
    let backup = folder.join("backup");
    std::fs::rename(&path, &backup).expect("hold original");
    std::fs::create_dir(&path).expect("block removal");
    assert!(runtime.forget_lost_with_prefix("task:").is_err());
    assert!(lock(&runtime.lost).expect("lost").contains_key(&record.key));
    std::fs::remove_dir(&path).expect("unblock removal");
    std::fs::rename(&backup, &path).expect("restore record");
    assert_eq!(runtime.forget_lost_with_prefix("task:").expect("retry"), 1);
    assert!(runtime
        .journal
        .as_ref()
        .expect("journal")
        .load()
        .expect("reload")
        .records
        .is_empty());
    drop(runtime);
    let restarted = Runtime::new(Some(Journal::open(&folder).expect("reopen journal")));
    assert!(!lock(&restarted.lost)
        .expect("lost after restart")
        .contains_key(&record.key));
    drop(restarted);
    std::fs::remove_dir_all(folder).expect("remove test folder");
}

#[test]
fn forget_does_not_remove_a_newer_record_created_during_disk_removal() {
    let folder = scratch("forget-concurrent");
    let mut journal = Journal::open(&folder).expect("journal");
    let record = crate::journal::SessionRecord {
        key: "task:agent".into(),
        cwd: PathBuf::new(),
        instance: "old".into(),
        pid: 1,
        rows: 24,
        cols: 80,
        ansi: "old".into(),
        cursor: (0, 0),
        alternate_screen: false,
        output_bytes: 3,
        exited: true,
        exit_code: Some(0),
        saved_at_ms: 1,
    };
    journal.save(&record).expect("save screen");
    let (entered_sender, entered) = mpsc::channel();
    let (release, released) = mpsc::channel::<()>();
    let hook = Mutex::new((entered_sender, released));
    journal.before_remove = Some(Box::new(move || {
        let hook = hook.lock().expect("hook");
        hook.0.send(()).expect("signal");
        hook.1.recv().expect("release");
    }));
    let runtime = Arc::new(Runtime::new(Some(journal)));
    let worker = Arc::clone(&runtime);
    let forgetting = std::thread::spawn(move || worker.forget("task:agent"));
    entered
        .recv_timeout(Duration::from_secs(10))
        .expect("removal started");
    let mut newer = record;
    newer.ansi = "newer".into();
    lock(&runtime.lost)
        .expect("lost")
        .insert(newer.key.clone(), newer.clone());
    release.send(()).expect("release");
    forgetting.join().expect("join").expect("forget");
    assert_eq!(
        lock(&runtime.lost).expect("lost").get(&newer.key),
        Some(&newer)
    );
    std::fs::remove_dir_all(folder).expect("remove test folder");
}

#[test]
fn the_idle_tick_reaps_programs_that_exited_and_keeps_their_last_screen() {
    let directory = scratch("reap");
    let runtime = Runtime::new(Some(Journal::open(&directory).expect("open journal")));
    launch_exiting(&runtime, "task/exits");

    let deadline = Instant::now() + Duration::from_secs(10);
    while !lock(&runtime.sessions).expect("sessions").is_empty() {
        runtime.maintain();
        assert!(Instant::now() < deadline, "ended program was never reaped");
        std::thread::sleep(Duration::from_millis(25));
    }
    let lost = lock(&runtime.lost).expect("lost");
    assert!(lost.get("task/exits").is_some_and(|record| record.exited));
    drop(lost);
    let on_disk = runtime
        .journal
        .as_ref()
        .expect("journal")
        .load()
        .expect("load");
    assert!(on_disk
        .records
        .iter()
        .any(|record| record.key == "task/exits" && record.exited));
    let _ = std::fs::remove_dir_all(directory);
}

#[test]
fn a_stalled_journal_write_does_not_hold_up_requests_for_other_terminals() {
    let directory = scratch("slow-disk");
    let mut journal = Journal::open(&directory).expect("open journal");
    let (entered_sender, entered) = mpsc::channel();
    let (release, released) = mpsc::channel::<()>();
    let hook = Mutex::new((entered_sender, released));
    journal.before_save = Some(Box::new(move || {
        let hook = hook.lock().expect("hook");
        let _ = hook.0.send(());
        let _ = hook.1.recv();
    }));
    let runtime = Arc::new(Runtime::new(Some(journal)));
    let request = |action| Request {
        version: protocol::CURRENT,
        action,
    };
    let key = "task/slow".to_owned();
    let cwd = std::env::temp_dir();
    runtime
        .execute(request(Action::Ensure {
            key: key.clone(),
            cwd,
        }))
        .expect("launch");
    let writer = Arc::clone(&runtime);
    let persisting = std::thread::spawn(move || writer.persist());
    entered
        .recv_timeout(Duration::from_secs(30))
        .expect("journal write never started");

    // Forgetting has to wait for the disk; nothing else may wait for it.
    let forgetting = Arc::clone(&runtime);
    let forget = Action::Forget {
        key: "task/other".to_owned(),
    };
    let forgotten = std::thread::spawn(move || forgetting.execute(request(forget)));
    std::thread::sleep(Duration::from_millis(500));
    let (answered, answer) = mpsc::channel();
    let inspecting = Arc::clone(&runtime);
    let inspect = Action::Inspect { key: key.clone() };
    std::thread::spawn(move || answered.send(inspecting.execute(request(inspect)).is_ok()));
    let inspected = answer.recv_timeout(Duration::from_secs(10));

    drop(release);
    persisting.join().expect("persist");
    forgotten.join().expect("join").expect("forget");
    runtime
        .execute(request(Action::Stop { key }))
        .expect("stop");
    let _ = std::fs::remove_dir_all(directory);
    assert_eq!(inspected, Ok(true), "a request waited for the disk");
}

#[test]
fn a_last_screen_that_could_not_be_written_stays_readable_and_is_written_later() {
    let directory = scratch("retry");
    let runtime = Runtime::new(Some(Journal::open(&directory).expect("open journal")));
    // A folder where the record belongs makes every write of it fail.
    let blocked = directory.join("task%2fexits.json");
    launch_exiting(&runtime, "task/exits");
    std::fs::create_dir(&blocked).expect("block");
    let deadline = Instant::now() + Duration::from_secs(30);
    while !lock(&runtime.sessions).expect("sessions").is_empty() {
        runtime.maintain();
        assert!(Instant::now() < deadline, "ended program was never reaped");
        std::thread::sleep(Duration::from_millis(25));
    }
    assert!(runtime.recover("task/exits").is_ok());

    std::fs::remove_dir(&blocked).expect("unblock");
    while !blocked.is_file() {
        runtime.maintain();
        assert!(Instant::now() < deadline, "the write was never retried");
        std::thread::sleep(Duration::from_millis(25));
    }
    let restarted = Runtime::new(Some(Journal::open(&directory).expect("reopen")));
    assert!(lock(&restarted.lost)
        .expect("lost")
        .get("task/exits")
        .is_some_and(|record| record.exited));
    let _ = std::fs::remove_dir_all(directory);
}

#[test]
fn drain_waits_for_final_exit_before_persisting_recovery_without_followers() {
    let folder = scratch("final-drain");
    let journal = Journal::open(&folder).expect("journal");
    let runtime = Runtime::new(Some(journal));
    let (updates, receiver) = tokio::sync::watch::channel(());
    let output = Arc::new(Mutex::default());
    let key = "task:agent";
    lock(&runtime.sessions).expect("sessions").insert(
        key.into(),
        Session {
            id: brachio_pty::SessionId::from_raw(1),
            pid: 1,
            cwd: PathBuf::new(),
            output: Arc::clone(&output),
            updates: receiver,
        },
    );
    // The PTY manager has already removed the child. Delay the sink's final events.
    runtime
        .draining
        .store(true, std::sync::atomic::Ordering::SeqCst);
    runtime.maintain();
    assert!(runtime.recover(key).is_err());
    assert!(!runtime.finished());

    {
        let mut state = lock(&output).expect("output");
        state.record(b"final output");
        state.exit_code = Some(7);
        state.exited = true;
    }
    updates.send(()).expect("publish exit");
    runtime.maintain();
    assert!(runtime.finished());
    for source in [
        &runtime,
        &Runtime::new(Some(Journal::open(&folder).expect("journal"))),
    ] {
        let ResponseResult::Recovered { lost, screen } = source.recover(key).expect("saved screen")
        else {
            panic!("expected recovered screen");
        };
        assert!(screen.ansi.contains("final output"));
        assert_eq!(lost.exit_code, Some(7));
    }
    std::fs::remove_dir_all(folder).expect("remove test directory");
}
