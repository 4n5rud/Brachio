//! Bounded reads for the note index, using the editor's task-relative path checks.

use std::io::Read;
use std::path::Path;

use brachio_store::TaskRecord;
use serde::Serialize;
use tauri::State;

use crate::workspace::{resolve_preview_path, Database};

const MAX_NOTES: usize = 128;
const MAX_NOTE_BYTES: u64 = 128 * 1024;
const MAX_INDEX_BYTES: usize = 2 * 1024 * 1024;

#[derive(Serialize)]
pub struct NoteSource {
    path: String,
    text: String,
}

/// Notes read in one request plus what was left unchecked, so callers never mistake a partial scan for a complete one.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteSources {
    sources: Vec<NoteSource>,
    /// Markdown candidates that were read in full.
    scanned: usize,
    skipped_too_large: usize,
    skipped_unreadable: usize,
    /// Candidates not read because this request ran out of count or byte budget; a fresh request can retry them.
    deferred: Vec<String>,
}

fn sources(root: &Path, paths: Vec<String>) -> NoteSources {
    let mut result = NoteSources {
        sources: Vec::new(),
        scanned: 0,
        skipped_too_large: 0,
        skipped_unreadable: 0,
        deferred: Vec::new(),
    };
    let mut remaining = MAX_INDEX_BYTES;
    for (position, path) in paths.into_iter().enumerate() {
        let extension = Path::new(&path)
            .extension()
            .and_then(|extension| extension.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !matches!(extension.as_str(), "md" | "markdown" | "mdx") {
            continue;
        }
        if position >= MAX_NOTES {
            result.deferred.push(path);
            continue;
        }
        let Ok(file) = resolve_preview_path(root, &path) else {
            result.skipped_unreadable += 1;
            continue;
        };
        let Ok(file) = std::fs::File::open(file) else {
            result.skipped_unreadable += 1;
            continue;
        };
        let mut text = String::new();
        let limit = MAX_NOTE_BYTES.min(remaining as u64);
        if file.take(limit + 1).read_to_string(&mut text).is_err() {
            result.skipped_unreadable += 1;
            continue;
        }
        if text.len() as u64 > limit {
            if limit < MAX_NOTE_BYTES {
                result.deferred.push(path);
            } else {
                result.skipped_too_large += 1;
            }
            continue;
        }
        remaining -= text.len();
        result.scanned += 1;
        result.sources.push(NoteSource { path, text });
    }
    result
}

/// Reads at most a bounded batch of Markdown files for backlink lookup.
#[tauri::command]
pub async fn task_note_sources(
    database: State<'_, Database>,
    id: String,
    paths: Vec<String>,
) -> Result<NoteSources, String> {
    let task = TaskRecord::get(&*database.lock()?, &id).map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || sources(&task.worktree_path, paths))
        .await
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn index_ignores_oversized_non_markdown_and_outside_files() {
        let folder = tempfile::tempdir().expect("test folder");
        let root = folder.path();
        std::fs::write(root.join("one.MD"), "[[other]]").expect("note");
        std::fs::write(root.join("text.txt"), "[[other]]").expect("regular file");
        std::fs::write(root.join("big.md"), "x".repeat(129 * 1024)).expect("oversized note");
        let index = sources(
            root,
            ["one.MD", "text.txt", "big.md", "../outside.md"]
                .into_iter()
                .map(str::to_owned)
                .collect(),
        );
        assert_eq!(index.sources.len(), 1);
        assert_eq!(index.sources[0].path, "one.MD");
        assert_eq!(index.sources[0].text, "[[other]]");
        assert_eq!(index.scanned, 1);
        assert_eq!(index.skipped_too_large, 1);
        assert_eq!(index.skipped_unreadable, 1);
        assert!(index.deferred.is_empty());
    }

    #[test]
    fn index_defers_notes_that_exceed_the_request_budget() {
        let folder = tempfile::tempdir().expect("test folder");
        let root = folder.path();
        let paths: Vec<String> = (0..17).map(|n| format!("note{n}.md")).collect();
        for path in &paths {
            std::fs::write(root.join(path), "x".repeat(MAX_NOTE_BYTES as usize)).expect("note");
        }
        let first = sources(root, paths);
        assert_eq!(first.scanned, 16);
        assert_eq!(first.deferred, vec!["note16.md".to_owned()]);
        assert_eq!(first.skipped_too_large, 0);
        let retry = sources(root, first.deferred);
        assert_eq!(retry.scanned, 1);
        assert!(retry.deferred.is_empty());
    }

    #[test]
    fn index_defers_candidates_past_the_count_limit() {
        let folder = tempfile::tempdir().expect("test folder");
        let root = folder.path();
        let paths: Vec<String> = (0..=MAX_NOTES).map(|n| format!("n{n}.md")).collect();
        for path in &paths {
            std::fs::write(root.join(path), "a").expect("note");
        }
        let index = sources(root, paths);
        assert_eq!(index.scanned, MAX_NOTES);
        assert_eq!(index.deferred, vec![format!("n{MAX_NOTES}.md")]);
    }

    #[cfg(unix)]
    #[test]
    fn index_counts_unreadable_notes() {
        use std::os::unix::fs::PermissionsExt;
        let folder = tempfile::tempdir().expect("test folder");
        let root = folder.path();
        let locked = root.join("locked.md");
        std::fs::write(&locked, "[[x]]").expect("note");
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).expect("chmod");
        let readable = std::fs::File::open(&locked).is_ok();
        let index = sources(root, vec!["locked.md".to_owned()]);
        if !readable {
            assert_eq!(index.skipped_unreadable, 1);
            assert_eq!(index.scanned, 0);
        }
    }
}
