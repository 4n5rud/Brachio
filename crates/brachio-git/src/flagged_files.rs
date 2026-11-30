//! Tracked files git is told not to look at (assume-unchanged, skip-worktree). Status and diff
//! stay silent about local edits to them, so deletion has to compare their contents itself.

use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use crate::git::{Git, GitError};
use crate::nul_records::NulRecords;

const MAX_PRESENT: usize = 20_000;
const MAX_CONTENT_BYTES: u64 = 256 * 1024 * 1024;
/// Stays well below the shortest command line limit.
const MAX_ARGUMENT_BYTES: usize = 8000;
const EXAMPLES: usize = 5;

/// Fails when a flagged file holds anything other than what the index records. A flagged file that
/// is absent, as a sparse checkout leaves it, loses nothing. No git object is written.
pub(crate) fn refuse_unrecorded_content(git: &Git) -> Result<(), GitError> {
    let mut found = Found::default();
    let mut records = NulRecords::default();
    git.stream_stdout(&["ls-files", "-v", "--stage", "-z"], |chunk| {
        records.push(chunk, |record| found.add(git.repo(), record));
    })?;
    records
        .finish(|record| found.add(git.repo(), record))
        .map_err(GitError::UnexpectedOutput)?;
    if found.unverifiable {
        return Err(refusal(
            "assume-unchanged or skip-worktree files could not all be checked within the limits",
        ));
    }
    for (path, oid) in &found.links {
        let target = fs::read_link(git.repo().join(path))?;
        let hashed = git.run_with_input(
            &["hash-object", "--stdin", "--no-filters"],
            target.as_os_str().as_encoded_bytes(),
        )?;
        if hashed != *oid {
            found.changed.push(path.clone());
        }
    }
    let mut rest = found.files.as_slice();
    while !rest.is_empty() {
        let mut length = 0;
        let take = rest
            .iter()
            .take_while(|(path, _)| {
                length += path.len() + 3;
                length <= MAX_ARGUMENT_BYTES
            })
            .count()
            .max(1);
        let (chunk, left) = rest.split_at(take);
        rest = left;
        let filtered = hashes(git, &[], chunk)?;
        // Bytes identical to the index are safe even where line ending conversion says otherwise.
        let raw = hashes(git, &["--no-filters"], chunk)?;
        for (((path, oid), filtered), raw) in chunk.iter().zip(&filtered).zip(&raw) {
            if filtered != oid && raw != oid {
                found.changed.push(path.clone());
            }
        }
    }
    if found.changed.is_empty() {
        return Ok(());
    }
    let more = found.changed.len().saturating_sub(EXAMPLES);
    found.changed.truncate(EXAMPLES);
    let mut names = found.changed.join(", ");
    if more > 0 {
        names = format!("{names} and {more} more");
    }
    Err(refusal(&format!(
        "files marked assume-unchanged or skip-worktree have local content that git does not report ({names})"
    )))
}

fn hashes(
    git: &Git,
    options: &[&str],
    files: &[(String, String)],
) -> Result<Vec<String>, GitError> {
    let mut args = vec!["hash-object"];
    args.extend(options);
    args.push("--");
    args.extend(files.iter().map(|(path, _)| path.as_str()));
    let hashed: Vec<String> = git.run(&args)?.lines().map(str::to_owned).collect();
    if hashed.len() != files.len() {
        return Err(refusal("git did not hash every flagged file"));
    }
    Ok(hashed)
}

fn refusal(reason: &str) -> GitError {
    GitError::UnexpectedOutput(format!(
        "Cannot safely confirm deletion: {reason}. Copy what you need, then restore the files or clear the flag with git update-index before trying again."
    ))
}

/// The flagged entries that exist in the folder, as path and recorded object ID.
#[derive(Default)]
struct Found {
    files: Vec<(String, String)>,
    links: Vec<(String, String)>,
    changed: Vec<String>,
    bytes: u64,
    unverifiable: bool,
}

impl Found {
    /// Takes one `<tag> <mode> <oid> <stage>\t<path>` record.
    fn add(&mut self, root: &Path, record: &str) {
        let Some((info, path)) = record.split_once('\t') else {
            self.unverifiable = true;
            return;
        };
        let mut fields = info.split(' ');
        let tag = fields.next().unwrap_or_default();
        if tag != "S" && !tag.chars().all(|c| c.is_ascii_lowercase()) {
            return;
        }
        let mode = fields.next().unwrap_or_default();
        let oid = fields.next().unwrap_or_default().to_owned();
        // A name that was not UTF-8 was altered on the way here and cannot be looked up.
        if path.contains(char::REPLACEMENT_CHARACTER)
            || self.files.len() + self.links.len() + self.changed.len() >= MAX_PRESENT
        {
            self.unverifiable = true;
            return;
        }
        let metadata = match fs::symlink_metadata(root.join(path)) {
            Ok(metadata) => metadata,
            Err(error)
                if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) =>
            {
                return;
            }
            Err(_) => {
                self.unverifiable = true;
                return;
            }
        };
        if metadata.is_symlink() && mode == "120000" {
            self.links.push((path.to_owned(), oid));
        } else if metadata.is_file() && mode != "160000" {
            self.bytes = self.bytes.saturating_add(metadata.len());
            if self.bytes > MAX_CONTENT_BYTES {
                self.unverifiable = true;
            } else {
                self.files.push((path.to_owned(), oid));
            }
        } else if !(metadata.is_dir() && mode == "160000" && is_empty(&root.join(path))) {
            self.changed.push(path.to_owned());
        }
    }
}

fn is_empty(folder: &Path) -> bool {
    fs::read_dir(folder).is_ok_and(|mut entries| entries.next().is_none())
}
