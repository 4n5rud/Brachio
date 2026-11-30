//! Short-lived receipts for commands that create things, so a double click, a retry or a window
//! that reconnects runs the work once and every repeat gets the first answer.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::sync::OnceCell;

/// How long a finished answer is kept for repeats.
const KEEP: Duration = Duration::from_secs(120);
/// Finished answers kept at most, and requests running at most, so a runaway client cannot grow
/// the map.
const MAX_RECEIPTS: usize = 512;

struct Slot<T> {
    cell: Arc<OnceCell<T>>,
    /// When the work succeeded; `None` while it runs or after it failed.
    finished: Option<Instant>,
}

/// Remembers the answer for each client-chosen request id.
pub struct RequestReceipts<T> {
    slots: Mutex<HashMap<String, Slot<T>>>,
    keep: Duration,
}

impl<T> Default for RequestReceipts<T> {
    fn default() -> Self {
        Self {
            slots: Mutex::new(HashMap::new()),
            keep: KEEP,
        }
    }
}

impl<T: Clone> RequestReceipts<T> {
    /// Runs `work` for the first caller with this id. A repeat that arrives while it runs waits
    /// for that run, and a repeat that arrives after it succeeded gets its answer. A failed run
    /// leaves nothing behind, so retrying the same id runs the work again.
    ///
    /// # Errors
    /// Whatever `work` returns, or a message when too many requests are running or the receipt
    /// table is poisoned.
    pub async fn once<F, Fut>(&self, request_id: &str, work: F) -> Result<T, String>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, String>>,
    {
        let cell = self.slot(request_id)?;
        let result = cell.get_or_try_init(work).await.cloned();
        if result.is_ok() {
            self.mark_finished(request_id, &cell);
        }
        result
    }

    fn slot(&self, request_id: &str) -> Result<Arc<OnceCell<T>>, String> {
        let mut slots = self
            .slots
            .lock()
            .map_err(|_| "The request table is unavailable.".to_owned())?;
        let now = Instant::now();
        // A running request is never dropped. An empty cell nobody holds failed or was cancelled.
        slots.retain(|_, slot| match slot.finished {
            Some(finished) => now.duration_since(finished) < self.keep,
            None => slot.cell.initialized() || Arc::strong_count(&slot.cell) > 1,
        });
        if let Some(slot) = slots.get(request_id) {
            return Ok(Arc::clone(&slot.cell));
        }
        let running = slots
            .values()
            .filter(|slot| slot.finished.is_none())
            .count();
        if running >= MAX_RECEIPTS {
            return Err("Too many requests are running. Try again shortly.".to_owned());
        }
        let mut finished: Vec<(Instant, String)> = slots
            .iter()
            .filter_map(|(key, slot)| Some((slot.finished?, key.clone())))
            .collect();
        if finished.len() >= MAX_RECEIPTS {
            finished.sort_unstable();
            for (_, key) in &finished[..=finished.len() - MAX_RECEIPTS] {
                slots.remove(key);
            }
        }
        let cell = Arc::new(OnceCell::new());
        slots.insert(
            request_id.to_owned(),
            Slot {
                cell: Arc::clone(&cell),
                finished: None,
            },
        );
        Ok(cell)
    }

    /// Starts the retention of an answer when it is first seen.
    fn mark_finished(&self, request_id: &str, cell: &Arc<OnceCell<T>>) {
        if let Ok(mut slots) = self.slots.lock() {
            if let Some(slot) = slots
                .get_mut(request_id)
                .filter(|slot| Arc::ptr_eq(&slot.cell, cell))
            {
                slot.finished.get_or_insert_with(Instant::now);
            }
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    #[tokio::test]
    async fn a_repeated_request_runs_once_and_gets_the_first_answer() {
        let receipts = RequestReceipts::<u32>::default();
        let runs = AtomicUsize::new(0);
        let first = receipts
            .once("a", || async {
                runs.fetch_add(1, Ordering::SeqCst);
                Ok(7)
            })
            .await
            .unwrap();
        let again = receipts
            .once("a", || async {
                runs.fetch_add(1, Ordering::SeqCst);
                Ok(8)
            })
            .await
            .unwrap();
        assert_eq!((first, again, runs.load(Ordering::SeqCst)), (7, 7, 1));
    }

    #[tokio::test]
    async fn two_clicks_at_once_share_one_run() {
        let receipts = RequestReceipts::<u32>::default();
        let runs = AtomicUsize::new(0);
        let slow = || async {
            runs.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(50)).await;
            Ok(1)
        };
        let (one, two) = tokio::join!(receipts.once("a", slow), receipts.once("a", slow));
        assert_eq!((one.unwrap(), two.unwrap()), (1, 1));
        assert_eq!(runs.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_failed_request_can_be_retried_with_the_same_id() {
        let receipts = RequestReceipts::<u32>::default();
        let failed = receipts
            .once("a", || async { Err("disk full".to_owned()) })
            .await;
        assert_eq!(failed, Err("disk full".to_owned()));
        let retried = receipts.once("a", || async { Ok(3) }).await;
        assert_eq!(retried, Ok(3));
    }

    #[tokio::test]
    async fn a_request_still_running_is_not_evicted_by_newer_ones() {
        let receipts = RequestReceipts::<u32>::default();
        let (release, released) = tokio::sync::oneshot::channel::<()>();
        let first = receipts.once("slow", || async {
            released.await.unwrap();
            Ok(1)
        });
        let rest = async {
            for n in 0..600 {
                receipts.once(&n.to_string(), || async { Ok(0) }).await?;
            }
            let repeat = receipts.once("slow", || async { Ok(2) });
            let finish = async { release.send(()).unwrap() };
            tokio::join!(repeat, finish).0
        };
        let (first, repeat) = tokio::join!(biased; first, rest);
        assert_eq!((first, repeat), (Ok(1), Ok(1)));
    }

    #[tokio::test]
    async fn retention_starts_when_the_work_finishes_not_when_it_starts() {
        let receipts = RequestReceipts::<u32> {
            keep: Duration::from_secs(1),
            ..Default::default()
        };
        let slow = receipts
            .once("a", || async {
                tokio::time::sleep(Duration::from_millis(1_100)).await;
                Ok(1)
            })
            .await;
        let repeat = receipts.once("a", || async { Ok(2) }).await;
        assert_eq!((slow, repeat), (Ok(1), Ok(1)));
    }

    #[tokio::test]
    async fn a_waiter_that_takes_over_a_failed_run_is_still_shared() {
        // Nothing finished is kept, so only the running slot can hand out the same cell.
        let receipts = RequestReceipts::<u32> {
            keep: Duration::ZERO,
            ..Default::default()
        };
        let (release, released) = tokio::sync::oneshot::channel::<()>();
        let failing = receipts.once("a", || async {
            tokio::task::yield_now().await;
            Err("disk full".to_owned())
        });
        let retrying = receipts.once("a", || async {
            released.await.unwrap();
            Ok(1)
        });
        let late = async {
            tokio::task::yield_now().await;
            tokio::task::yield_now().await;
            let repeat = receipts.once("a", || async { Ok(2) });
            let finish = async { release.send(()).unwrap() };
            tokio::join!(biased; repeat, finish).0
        };
        let (failed, retried, repeat) = tokio::join!(biased; failing, retrying, late);
        assert_eq!(failed, Err("disk full".to_owned()));
        assert_eq!((retried, repeat), (Ok(1), Ok(1)));
    }

    #[tokio::test]
    async fn different_ids_do_not_share_answers() {
        let receipts = RequestReceipts::<u32>::default();
        assert_eq!(receipts.once("a", || async { Ok(1) }).await, Ok(1));
        assert_eq!(receipts.once("b", || async { Ok(2) }).await, Ok(2));
    }
}
