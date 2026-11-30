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

fn sources(root: &Path, paths: Vec<String>) -> Vec<NoteSource> {
    let mut index = Vec::new();
    let mut remaining = MAX_INDEX_BYTES;
    for path in paths.into_iter().take(MAX_NOTES) {
        let extension = Path::new(&path)
            .extension()
            .and_then(|extension| extension.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !matches!(extension.as_str(), "md" | "markdown" | "mdx") {
            continue;
        }
        let Ok(file) = resolve_preview_path(root, &path) else {
            continue;
        };
        let Ok(file) = std::fs::File::open(file) else {
            continue;
        };
        let mut text = String::new();
        let limit = MAX_NOTE_BYTES.min(remaining as u64);
        if file.take(limit + 1).read_to_string(&mut text).is_err() || text.len() as u64 > limit {
            continue;
        }
        remaining -= text.len();
        index.push(NoteSource { path, text });
    }
    index
}

/// Reads at most a bounded batch of Markdown files for backlink lookup.
#[tauri::command]
pub async fn task_note_sources(
    database: State<'_, Database>,
    id: String,
    paths: Vec<String>,
) -> Result<Vec<NoteSource>, String> {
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
        assert_eq!(index.len(), 1);
        assert_eq!(index[0].path, "one.MD");
        assert_eq!(index[0].text, "[[other]]");
    }
}
