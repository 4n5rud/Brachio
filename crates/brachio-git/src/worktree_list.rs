//! The worktrees git knows for a repository, and which of them Brachio could take over as tasks.

use std::path::{Path, PathBuf};

use crate::git::{Git, GitError};

/// One entry of `git worktree list`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeEntry {
    /// Folder of the worktree.
    pub path: PathBuf,
    /// Branch checked out, without `refs/heads/`; `None` for a detached HEAD.
    pub branch: Option<String>,
    /// A bare repository has no files to work in.
    pub bare: bool,
    /// Git is missing the folder, so the entry would be removed by `git worktree prune`.
    pub prunable: bool,
}

/// Why an import request was refused.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum ImportError {
    /// The path is not a worktree of this repository that can become a task.
    #[error("{} is not a worktree of this repository that Brachio can import.", .0.display())]
    NotImportable(PathBuf),
}

/// Lists the repository's worktrees; the first entry is the main one.
///
/// # Errors
/// Fails when git cannot list the worktrees, or a path or branch in the listing is not UTF-8.
pub fn list_worktrees(git: &Git) -> Result<Vec<WorktreeEntry>, GitError> {
    let mut output = Vec::new();
    git.stream_stdout(&["worktree", "list", "--porcelain", "-z"], |chunk| {
        output.extend_from_slice(chunk);
    })?;
    // A replaced character would name a different folder.
    let output = String::from_utf8(output).map_err(|_| {
        GitError::UnexpectedOutput(
            "Cannot list worktrees: a path or branch name is not valid UTF-8.".into(),
        )
    })?;
    Ok(parse_worktree_list(&output))
}

/// Parses `git worktree list --porcelain -z`: NUL-terminated `key value` fields, where a
/// `worktree` field starts the next entry. Paths may contain newlines.
#[must_use]
pub fn parse_worktree_list(output: &str) -> Vec<WorktreeEntry> {
    let mut entries = Vec::new();
    let mut current: Option<WorktreeEntry> = None;
    for line in output.split('\0') {
        if let Some(path) = line.strip_prefix("worktree ") {
            entries.extend(current.take());
            current = Some(WorktreeEntry {
                path: PathBuf::from(path),
                branch: None,
                bare: false,
                prunable: false,
            });
        } else if let Some(entry) = current.as_mut() {
            if let Some(branch) = line.strip_prefix("branch ") {
                entry.branch = Some(
                    branch
                        .strip_prefix("refs/heads/")
                        .unwrap_or(branch)
                        .to_owned(),
                );
            } else if line == "bare" {
                entry.bare = true;
            } else if line.starts_with("prunable") {
                entry.prunable = true;
            }
        }
    }
    entries.extend(current);
    entries
}

/// A key that is equal for two spellings of one folder: resolved when the folder exists, and
/// otherwise compared as written. Windows paths ignore case and separator style.
#[must_use]
pub fn path_key(path: &Path) -> String {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = resolved.to_string_lossy().replace('\\', "/");
    let text = text
        .strip_prefix("//?/")
        .unwrap_or(&text)
        .trim_end_matches('/')
        .to_owned();
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text
    }
}

/// The commit git still records as HEAD for the worktree at `folder`, which may no longer exist.
pub(crate) fn recorded_head(git: &Git, folder: &Path) -> Result<Option<String>, GitError> {
    let output = git.run_text(&["worktree", "list", "--porcelain", "-z"])?;
    let wanted = key_of_missing(folder);
    let mut here = false;
    for line in output.split('\0') {
        if let Some(path) = line.strip_prefix("worktree ") {
            here = key_of_missing(Path::new(path)) == wanted;
        } else if let Some(head) = line.strip_prefix("HEAD ").filter(|_| here) {
            // All zeros stands for a HEAD that points at a branch which is gone.
            return Ok(Some(head.to_owned()).filter(|head| head.bytes().any(|b| b != b'0')));
        }
    }
    Ok(None)
}

/// [`path_key`] that also resolves the existing ancestors of a folder that is gone.
fn key_of_missing(path: &Path) -> String {
    match (path.exists(), path.parent(), path.file_name()) {
        (false, Some(parent), Some(name)) => {
            let name = name.to_string_lossy();
            let name = if cfg!(windows) {
                name.to_lowercase()
            } else {
                name.into_owned()
            };
            format!("{}/{name}", key_of_missing(parent))
        }
        _ => path_key(path),
    }
}

/// Worktrees that could become tasks: not the main one, not bare or missing, on a branch, and not
/// in `known`.
#[must_use]
pub fn importable(entries: &[WorktreeEntry], known: &[PathBuf]) -> Vec<WorktreeEntry> {
    let known: Vec<String> = known.iter().map(|path| path_key(path)).collect();
    entries
        .iter()
        .skip(1)
        .filter(|entry| {
            !entry.bare
                && !entry.prunable
                && entry.branch.is_some()
                && entry.path.is_dir()
                && !known.contains(&path_key(&entry.path))
        })
        .cloned()
        .collect()
}

/// Where Claude Code puts the worktrees of subagents started with worktree isolation, relative to
/// the folder the agent works in.
pub const SUBAGENT_WORKTREES_DIR: &str = ".claude/worktrees";

/// For each folder in `folders`, the worktrees inside its `.claude/worktrees/` folder: worktrees a
/// subagent made while working there. Bare and missing entries are left out, and so is any path in
/// `known`, such as a worktree that is already a task. Paths are compared with [`path_key`].
#[must_use]
pub fn subagent_worktrees(
    entries: &[WorktreeEntry],
    folders: &[PathBuf],
    known: &[PathBuf],
) -> Vec<Vec<WorktreeEntry>> {
    let known: Vec<String> = known.iter().map(|path| path_key(path)).collect();
    let candidates: Vec<(String, &WorktreeEntry)> = entries
        .iter()
        .filter(|entry| !entry.bare && !entry.prunable)
        .map(|entry| (path_key(&entry.path), entry))
        .filter(|(key, _)| !known.contains(key))
        .collect();
    folders
        .iter()
        .map(|folder| {
            let mut prefix = path_key(&folder.join(SUBAGENT_WORKTREES_DIR));
            prefix.push('/');
            candidates
                .iter()
                .filter(|(key, _)| key.starts_with(&prefix))
                .map(|(_, entry)| (*entry).clone())
                .collect()
        })
        .collect()
}

/// The entries the user asked to import. Each requested path must be one of the repository's own
/// importable worktrees, so a path from outside the repository is refused whole.
///
/// # Errors
/// Fails with the first requested path that is not importable; nothing is selected then.
pub fn select_importable(
    entries: &[WorktreeEntry],
    known: &[PathBuf],
    requested: &[PathBuf],
) -> Result<Vec<WorktreeEntry>, ImportError> {
    let candidates = importable(entries, known);
    let mut selected: Vec<WorktreeEntry> = Vec::new();
    for path in requested {
        let key = path_key(path);
        let entry = candidates
            .iter()
            .find(|entry| path_key(&entry.path) == key)
            .ok_or_else(|| ImportError::NotImportable(path.clone()))?;
        if !selected.contains(entry) {
            selected.push(entry.clone());
        }
    }
    Ok(selected)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(path: &Path, branch: Option<&str>) -> WorktreeEntry {
        WorktreeEntry {
            path: path.to_path_buf(),
            branch: branch.map(str::to_owned),
            bare: false,
            prunable: false,
        }
    }

    #[test]
    fn the_porcelain_listing_is_parsed_into_entries() {
        let output = "worktree /src/app\0HEAD aaa\0branch refs/heads/main\0\0\
                      worktree /src/app-hotfix\0HEAD bbb\0branch refs/heads/fix/crash\0\0\
                      worktree /src/app-detached\0HEAD ccc\0detached\0\0\
                      worktree /src/gone\0HEAD ddd\0branch refs/heads/old\0prunable gitdir file points to non-existent location\0\0";
        let entries = parse_worktree_list(output);
        assert_eq!(entries.len(), 4);
        assert_eq!(entries[1].branch.as_deref(), Some("fix/crash"));
        assert_eq!(entries[1].path, PathBuf::from("/src/app-hotfix"));
        assert_eq!(entries[2].branch, None);
        assert!(entries[3].prunable);
    }

    #[test]
    fn a_newline_in_a_worktree_path_stays_part_of_the_path() {
        let entries =
            parse_worktree_list("worktree /src/two\nbare\0HEAD aaa\0branch refs/heads/main\0\0");
        assert_eq!(entries[0].path, PathBuf::from("/src/two\nbare"));
        assert!(!entries[0].bare);
    }

    #[test]
    fn only_untracked_branch_worktrees_that_exist_are_importable() {
        let folder = tempfile::tempdir().expect("temp dir");
        let make = |name: &str| {
            let path = folder.path().join(name);
            std::fs::create_dir(&path).expect("dir");
            path
        };
        let main = make("main");
        let hotfix = make("hotfix");
        let known = make("known");
        let detached = make("detached");
        let entries = vec![
            entry(&main, Some("main")),
            entry(&hotfix, Some("fix/crash")),
            entry(&known, Some("known")),
            entry(&detached, None),
            entry(&folder.path().join("missing"), Some("missing")),
        ];
        let found = importable(&entries, &[known]);
        assert_eq!(found, vec![entry(&hotfix, Some("fix/crash"))]);
    }

    #[test]
    fn subagent_worktrees_are_grouped_under_the_task_folder_they_were_made_in() {
        let folder = tempfile::tempdir().expect("temp dir");
        let make = |path: PathBuf| {
            std::fs::create_dir_all(&path).expect("dir");
            path
        };
        let main = make(folder.path().join("main"));
        let task = make(folder.path().join("task-a"));
        let other = make(folder.path().join("task-b"));
        let agent = make(task.join(".claude/worktrees/agent-1"));
        let named = make(task.join(".claude/worktrees/agent-2"));
        let imported = make(task.join(".claude/worktrees/agent-3"));
        let elsewhere = make(task.join("not-worktrees/agent-4"));
        let sibling = make(folder.path().join("task-a-copy/.claude/worktrees/agent-5"));
        let other_agent = make(other.join(".claude/worktrees/agent-6"));
        let mut gone = entry(&task.join(".claude/worktrees/agent-7"), Some("gone"));
        gone.prunable = true;
        let mut bare = entry(&task.join(".claude/worktrees/agent-8"), None);
        bare.bare = true;
        let entries = vec![
            entry(&main, Some("main")),
            entry(&task, Some("task-a")),
            entry(&other, Some("task-b")),
            entry(&agent, Some("worktree-agent-1")),
            entry(&named, None),
            entry(&imported, Some("imported")),
            entry(&elsewhere, Some("elsewhere")),
            entry(&sibling, Some("sibling")),
            entry(&other_agent, Some("worktree-agent-6")),
            gone,
            bare,
        ];
        let known = vec![main, task.clone(), other.clone(), imported];
        let grouped = subagent_worktrees(&entries, &[task, other], &known);
        assert_eq!(
            grouped,
            vec![
                vec![entry(&agent, Some("worktree-agent-1")), entry(&named, None)],
                vec![entry(&other_agent, Some("worktree-agent-6"))],
            ]
        );
    }

    #[test]
    fn subagent_worktrees_match_another_spelling_of_the_task_folder() {
        let folder = tempfile::tempdir().expect("temp dir");
        let task = folder.path().join("task");
        let agent = task.join(".claude").join("worktrees").join("agent-1");
        std::fs::create_dir_all(&agent).expect("dir");
        let resolved = std::fs::canonicalize(&agent).expect("canonical");
        // git may report the resolved path (such as /private/var on macOS) while the task keeps
        // the path it was created with, and the other way around.
        let entries = vec![entry(&resolved, Some("worktree-agent-1"))];
        let spelled = task.join("..").join("task");
        let grouped = subagent_worktrees(&entries, &[spelled], &[]);
        assert_eq!(
            grouped,
            vec![vec![entry(&resolved, Some("worktree-agent-1"))]]
        );
        let entries = vec![entry(&agent, Some("worktree-agent-1"))];
        let canonical_task = std::fs::canonicalize(&task).expect("canonical");
        let grouped = subagent_worktrees(&entries, &[canonical_task], &[]);
        assert_eq!(grouped, vec![vec![entry(&agent, Some("worktree-agent-1"))]]);
    }

    #[test]
    fn a_path_outside_the_repository_worktrees_is_refused() {
        let folder = tempfile::tempdir().expect("temp dir");
        let main = folder.path().join("main");
        let hotfix = folder.path().join("hotfix");
        let outside = folder.path().join("elsewhere");
        for path in [&main, &hotfix, &outside] {
            std::fs::create_dir(path).expect("dir");
        }
        let entries = vec![entry(&main, Some("main")), entry(&hotfix, Some("fix"))];
        let chosen = select_importable(&entries, &[], &[hotfix.clone(), hotfix.clone()])
            .expect("importable");
        assert_eq!(chosen, vec![entry(&hotfix, Some("fix"))]);
        assert_eq!(
            select_importable(&entries, &[], &[hotfix, outside.clone()]),
            Err(ImportError::NotImportable(outside))
        );
        assert_eq!(
            select_importable(&entries, &[], std::slice::from_ref(&main)),
            Err(ImportError::NotImportable(main))
        );
    }
}
