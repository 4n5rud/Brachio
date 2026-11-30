//! The keep-awake commands. The hold itself lives in `brachio-power`.
//!
//! Only the app process holds the computer awake, and only while an agent is working and the
//! setting is on. Agents that keep running without the app (detached, in `brachio-runtime`) do not
//! hold anything: when the app process ends the operating system drops its hold, and while only
//! the runtime is left the computer may sleep.

use brachio_power::{KeepAwake, Support};
use serde::Serialize;
use tauri::State;

/// How the setting should look: offered, shown as unavailable with the reason, or hidden.
#[derive(Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum KeepAwakeStatus {
    Supported,
    Unavailable { reason: String },
    Unsupported,
}

/// Whether this system can be kept awake. Checked on the machine, not by operating system name,
/// because Linux desktops differ in whether an inhibitor answers.
#[tauri::command]
pub async fn keep_awake_status() -> KeepAwakeStatus {
    let support = tauri::async_runtime::spawn_blocking(brachio_power::support)
        .await
        .unwrap_or(Support::Unsupported);
    match support {
        Support::Supported => KeepAwakeStatus::Supported,
        Support::Unavailable(reason) => KeepAwakeStatus::Unavailable { reason },
        Support::Unsupported => KeepAwakeStatus::Unsupported,
    }
}

/// Holds the system awake while `on` is true and releases the hold otherwise.
#[tauri::command]
pub fn keep_awake_set(keep: State<'_, KeepAwake>, on: bool) -> Result<(), String> {
    keep.set(on)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    /// What the fake operating system saw: holds taken and holds alive now.
    #[derive(Default)]
    struct Power {
        taken: AtomicUsize,
        alive: AtomicUsize,
    }

    struct FakeHold(Arc<Power>);

    impl Drop for FakeHold {
        fn drop(&mut self) {
            self.0.alive.fetch_sub(1, Ordering::SeqCst);
        }
    }

    fn keep_awake_with(power: &Arc<Power>, refuse: bool) -> KeepAwake {
        let power = Arc::clone(power);
        KeepAwake::with(move || {
            if refuse {
                return Err("the power service refused".to_owned());
            }
            power.taken.fetch_add(1, Ordering::SeqCst);
            power.alive.fetch_add(1, Ordering::SeqCst);
            Ok(FakeHold(Arc::clone(&power)))
        })
    }

    #[test]
    fn sending_the_same_wish_again_keeps_one_hold() {
        let power = Arc::new(Power::default());
        let keep = keep_awake_with(&power, false);
        keep.set(true).expect("hold");
        keep.set(true).expect("hold again");
        assert_eq!(
            (
                power.taken.load(Ordering::SeqCst),
                power.alive.load(Ordering::SeqCst)
            ),
            (1, 1)
        );
        keep.set(false).expect("release");
        keep.set(false).expect("release again");
        assert_eq!(power.alive.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn dropping_the_control_object_releases_the_hold_within_two_seconds() {
        let power = Arc::new(Power::default());
        let keep = keep_awake_with(&power, false);
        keep.set(true).expect("hold");
        assert_eq!(power.alive.load(Ordering::SeqCst), 1);
        drop(keep);
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline && power.alive.load(Ordering::SeqCst) != 0 {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(power.alive.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_refused_hold_comes_back_as_an_error_and_nothing_is_held() {
        let power = Arc::new(Power::default());
        let keep = keep_awake_with(&power, true);
        assert_eq!(keep.set(true), Err("the power service refused".to_owned()));
        assert_eq!(
            (
                power.taken.load(Ordering::SeqCst),
                power.alive.load(Ordering::SeqCst)
            ),
            (0, 0)
        );
    }
}
