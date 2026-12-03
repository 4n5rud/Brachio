//! What the runtime keeps of programs that are gone: their last screen, in memory and on disk.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use brachio_runtime::wire::{LostInfo, ResponseResult, ScreenSnapshot};

use crate::journal::{Journal, SessionRecord};
use crate::runtime::Runtime;
use crate::session::{lock, lost_info, ScreenMark, Session};

#[cfg(test)]
mod prefix_tests;
#[cfg(test)]
mod stop_tests;
#[cfg(test)]
mod tests;

/// The longest wait between two attempts to write an ended program's last screen.
const MAX_RETRY_SECONDS: u64 = 60;

/// When to write the last screen of an ended program; the default is at the next pass.
#[derive(Clone, Copy, Default)]
pub(crate) struct PendingSave {
    failures: u32,
    not_before: Option<Instant>,
}

impl PendingSave {
    /// Waits 1, 2, 4... seconds, up to the limit.
    fn after_failure(self) -> Self {
        let failures = self.failures.saturating_add(1);
        let seconds = (1_u64 << (failures - 1).min(6)).min(MAX_RETRY_SECONDS);
        Self {
            failures,
            not_before: Some(Instant::now() + Duration::from_secs(seconds)),
        }
    }
}

impl Journal {
    /// Records left by runtimes that are gone. Corrupt files are reported and set aside.
    pub(crate) fn read_lost(&self) -> HashMap<String, SessionRecord> {
        match self.load() {
            Ok(loaded) => {
                for path in &loaded.unreadable {
                    eprintln!(
                        "warning: set aside corrupt journal file as {}",
                        path.display()
                    );
                }
                loaded
                    .records
                    .into_iter()
                    .map(|record| (record.key.clone(), record))
                    .collect()
            }
            Err(error) => {
                eprintln!("cannot read the journal: {error}");
                HashMap::new()
            }
        }
    }
}

impl Runtime {
    /// Write the screen of every shell that changed since the last write.
    pub(crate) fn persist(&self) {
        let Some(journal) = &self.journal else { return };
        // `saved` orders journal writes and is held across them, so it is only ever taken without
        // the sessions lock: no request holding that lock waits for the disk.
        let Ok(mut saved) = lock(&self.saved) else {
            return;
        };
        self.save_ended(journal, &mut saved);
        // Only a session that changed since its last save has its screen formatted.
        let records: Vec<(SessionRecord, ScreenMark)> = {
            let Ok(sessions) = lock(&self.sessions) else {
                return;
            };
            let Ok(stopped) = lock(&self.stopped) else {
                return;
            };
            sessions
                .iter()
                .filter(|(key, _)| !stopped.contains(key.as_str()))
                .filter(|(key, session)| {
                    session
                        .mark()
                        .is_ok_and(|mark| saved.get(key.as_str()) != Some(&mark))
                })
                .filter_map(|(key, session)| session.record(key, &self.instance).ok())
                .collect()
        };
        for (record, mark) in records {
            if saved.get(&record.key) != Some(&mark) && journal.save(&record).is_ok() {
                saved.insert(record.key, mark);
            }
        }
    }

    /// Write the last screen of every ended program that is not on disk yet and is due.
    fn save_ended(&self, journal: &Journal, saved: &mut HashMap<String, ScreenMark>) {
        let now = Instant::now();
        let Ok(due) = lock(&self.ended).map(|mut ended| {
            let due: Vec<(String, PendingSave)> = ended
                .iter()
                .filter(|(_, pending)| pending.not_before.is_none_or(|at| at <= now))
                .map(|(key, pending)| (key.clone(), *pending))
                .collect();
            for (key, _) in &due {
                ended.remove(key);
            }
            due
        }) else {
            return;
        };
        for (key, pending) in due {
            // Gone from `lost` when it was forgotten or its key was started again.
            let Ok(Some(record)) = lock(&self.lost).map(|lost| lost.get(&key).cloned()) else {
                continue;
            };
            if let Err(error) = journal.save(&record) {
                eprintln!("cannot write the last screen of {key}, will retry: {error}");
                if let Ok(mut ended) = lock(&self.ended) {
                    // A newer end of the same key is already due at once.
                    ended
                        .entry(key.clone())
                        .or_insert_with(|| pending.after_failure());
                }
            }
            saved.remove(&key);
        }
    }

    /// One idle-tick pass: reclaim ended programs, then save changed screens.
    pub(crate) fn maintain(&self) {
        match lock(&self.sessions) {
            Ok(mut sessions) => {
                if let Err(error) = self.keep_ended_programs(&mut sessions) {
                    eprintln!("cannot reap ended programs: {error:#}");
                }
            }
            Err(error) => eprintln!("cannot reap ended programs: {error:#}"),
        }
        self.persist();
    }

    /// Move every program that ended by itself out of the live set, keeping its last screen.
    pub(crate) fn keep_ended_programs(
        &self,
        sessions: &mut HashMap<String, Session>,
    ) -> Result<()> {
        let active = self.manager.ids()?;
        let ended: Vec<String> = sessions
            .iter()
            .filter(|(_, session)| {
                // The manager removes a child before the flusher publishes its final
                // output and exit. A closed sink cannot deliver any more events.
                !active.contains(&session.id)
                    && (lock(&session.output).is_ok_and(|state| state.exited)
                        || session.updates.has_changed().is_err())
            })
            .map(|(key, _)| key.clone())
            .collect();
        for key in ended {
            if let Some(session) = sessions.remove(&key) {
                if let Err(error) = self.keep_ended(&key, &session) {
                    eprintln!("cannot keep the last screen of {key}: {error:#}");
                }
            }
        }
        Ok(())
    }

    /// A shell that ended by itself keeps its last screen, unless the user stopped it. Runs under
    /// the sessions lock, so the next [`Runtime::persist`] writes it to disk.
    fn keep_ended(&self, key: &str, session: &Session) -> Result<()> {
        if lock(&self.stopped)?.remove(key) {
            return Ok(());
        }
        let (mut record, _) = session.record(key, &self.instance)?;
        record.exited = true;
        lock(&self.lost)?.insert(key.to_owned(), record);
        if self.journal.is_some() {
            lock(&self.ended)?.insert(key.to_owned(), PendingSave::default());
        }
        Ok(())
    }

    /// Drop the saved screens of every gone shell whose key starts with `prefix`, such as
    /// `"<task id>:"` for a permanently deleted task. Running shells are left alone.
    pub(crate) fn forget_lost_with_prefix(&self, prefix: &str) -> Result<usize> {
        if prefix.is_empty() {
            anyhow::bail!("a key prefix is required");
        }
        let keys: Vec<String> = lock(&self.lost)?
            .keys()
            .filter(|key| key.starts_with(prefix))
            .cloned()
            .collect();
        let mut first_error = None;
        let mut forgotten = 0;
        for key in &keys {
            match self.forget(key) {
                Ok(()) => forgotten += 1,
                Err(error) => {
                    first_error.get_or_insert(error);
                }
            }
        }
        first_error.map_or(Ok(forgotten), Err)
    }

    /// Waits for the disk, so it must not be called with the sessions lock held.
    pub(crate) fn forget(&self, key: &str) -> Result<()> {
        let mut saved = lock(&self.saved)?;
        let previous = lock(&self.lost)?.get(key).cloned();
        if let Some(journal) = &self.journal {
            journal.remove(key)?;
        }
        let mut lost = lock(&self.lost)?;
        if lost.get(key) == previous.as_ref() {
            lost.remove(key);
        }
        saved.remove(key);
        Ok(())
    }

    pub(crate) fn list_lost(&self) -> Result<ResponseResult> {
        let lost = lock(&self.lost)?;
        let mut listed: Vec<LostInfo> = lost.values().map(lost_info).collect();
        listed.sort_by(|a, b| a.key.cmp(&b.key));
        Ok(ResponseResult::Lost { lost: listed })
    }

    pub(crate) fn recover(&self, key: &str) -> Result<ResponseResult> {
        let lost = lock(&self.lost)?;
        let record = lost
            .get(key)
            .with_context(|| format!("no saved screen for {key}"))?;
        Ok(ResponseResult::Recovered {
            lost: lost_info(record),
            screen: ScreenSnapshot {
                ansi: record.ansi.clone(),
                cursor: record.cursor,
                rows: record.rows,
                cols: record.cols,
                alternate_screen: record.alternate_screen,
                resume_offset: None,
            },
        })
    }
}
