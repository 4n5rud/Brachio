//! Read and remove saved screens only while their runtime endpoint has no other owner.
//!
//! Retention: a retired generation's saved screens are removed when their task is deleted. There
//! is no other automatic expiry.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::{paths, transport};

/// A saved terminal screen as stored by earlier runtime generations.
#[derive(Deserialize)]
pub struct SavedRecord {
    key: String,
    /// Escape sequences that redraw the screen.
    pub ansi: String,
    /// Frame height in rows.
    pub rows: u16,
    /// Frame width in columns.
    pub cols: u16,
    /// Whether the terminal program had already exited when it was saved.
    pub exited: bool,
    /// The terminal program's exit code, when available.
    pub exit_code: Option<u32>,
    /// When the record was saved, in milliseconds since the Unix epoch.
    pub saved_at_ms: u64,
}

/// A journal from a runtime that is gone. The listener prevents a runtime from taking the
/// endpoint and opening the same journal until the read or deletion finishes.
pub struct OfflineJournal {
    directory: PathBuf,
    _endpoint: interprocess::local_socket::tokio::Listener,
}

impl OfflineJournal {
    /// Opens the journal for a known endpoint of this installation if its runtime is gone.
    /// Non-canonical endpoint names are skipped because they may share a journal directory.
    ///
    /// # Errors
    /// Fails if the journal or endpoint cannot be checked.
    pub async fn open(state: &Path, endpoint: &str) -> io::Result<Option<Self>> {
        if endpoint.is_empty()
            || !endpoint
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        {
            return Ok(None);
        }
        let journals = state.join("journals");
        let directory = paths::journal_directory(state, endpoint);
        for path in [&journals, &directory] {
            match fs::symlink_metadata(path) {
                Ok(metadata) if metadata.is_dir() => {}
                Ok(_) => return Ok(None),
                Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
                Err(error) => return Err(error),
            }
        }
        let listener = match transport::take(endpoint).await {
            Ok(listener) => listener,
            Err(error) if error.kind() == io::ErrorKind::AddrInUse => return Ok(None),
            Err(error) => return Err(error),
        };
        Ok(Some(Self {
            directory,
            _endpoint: listener,
        }))
    }

    /// Returns the saved screen for this exact terminal key, if present and readable.
    #[must_use]
    pub fn recover(&self, key: &str) -> Option<SavedRecord> {
        recover(&self.directory, key)
    }

    /// Removes the terminal journals for one task, including keys for tabs now closed.
    ///
    /// # Errors
    /// Returns the first failure after attempting to remove all matching files.
    pub fn forget_task(&self, task_id: &str) -> io::Result<()> {
        forget_task(&self.directory, task_id)
    }
}

fn recover(directory: &Path, key: &str) -> Option<SavedRecord> {
    let path = directory.join(format!("{}.json", paths::journal_stem(key)));
    if !fs::symlink_metadata(&path).ok()?.is_file() {
        return None;
    }
    let record: SavedRecord = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    (record.key == key).then_some(record)
}

fn forget_task(directory: &Path, task_id: &str) -> io::Result<()> {
    if task_id.is_empty() {
        return Ok(());
    }
    let prefix = paths::journal_stem(&format!("{task_id}:"));
    let mut first_error = None;
    for entry in fs::read_dir(directory)? {
        let result = entry.and_then(|entry| {
            let name = entry.file_name();
            if name
                .to_str()
                .is_some_and(|name| name.starts_with(&prefix) && name.ends_with(".json"))
                && entry.file_type()?.is_file()
            {
                fs::remove_file(entry.path())?;
            }
            Ok(())
        });
        if let Err(error) = result {
            if error.kind() != io::ErrorKind::NotFound {
                first_error.get_or_insert(error);
            }
        }
    }
    first_error.map_or(Ok(()), Err)
}

#[cfg(test)]
mod tests {
    use super::{forget_task, recover};
    use crate::paths::journal_directory;
    use std::fs;
    use std::path::PathBuf;

    struct TestState(PathBuf);

    impl Drop for TestState {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_retired_journal_reads_legacy_records_and_cleans_only_the_selected_task() {
        let state =
            TestState(std::env::temp_dir().join(format!("journal-{}", uuid::Uuid::new_v4())));
        let older = journal_directory(&state.0, "brachio-user-12345678-g7");
        let unrelated = journal_directory(&state.0, "another-install");
        fs::create_dir_all(&older).expect("create older journal");
        fs::create_dir_all(&unrelated).expect("create unrelated journal");
        let bytes = br#"{"key":"task:agent","cwd":"repo","instance":"previous","pid":7,
            "rows":24,"cols":80,"ansi":"previous screen","cursor":[2,3],
            "alternate_screen":false,"output_bytes":15,"exited":true,"exit_code":2,"saved_at_ms":10}"#;
        fs::write(older.join("task%3aagent.json"), bytes).expect("write legacy record");
        fs::write(older.join("task%3ashell-closed.json"), bytes).expect("write closed tab");
        fs::write(older.join("task-other%3aagent.json"), bytes).expect("write different task");
        fs::write(unrelated.join("task%3aagent.json"), bytes).expect("write different install");

        let record = recover(&older, "task:agent").expect("legacy record");
        assert_eq!(record.ansi, "previous screen");
        assert_eq!(record.exit_code, Some(2));
        forget_task(&older, "task").expect("clean task journals");
        assert!(recover(&older, "task:agent").is_none());
        assert!(!older.join("task%3ashell-closed.json").exists());
        assert!(older.join("task-other%3aagent.json").exists());
        assert!(recover(&unrelated, "task:agent").is_some());
    }
}
