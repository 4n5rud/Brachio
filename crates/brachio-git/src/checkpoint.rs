//! Restore points: file-only snapshots of a task's worktree, kept as hidden commits under
//! `refs/brachio/checkpoints/<task>/<n>`. A snapshot is built in a throwaway index, so the
//! user's branch, index and HEAD are never touched.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

use crate::git::{Git, GitError};

/// Most restore points kept per task; the oldest are dropped first.
pub const MAX_CHECKPOINTS: usize = 50;
/// Largest patch returned for one restore point.
const MAX_DIFF_BYTES: usize = 1024 * 1024;
const REF_ROOT: &str = "refs/brachio/checkpoints";
const ZERO_OID: &str = "";

/// Why a snapshot was taken.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureKind {
    /// The agent is about to start a turn, so this keeps the user's own edits apart from the agent's.
    TurnStart,
    /// The agent finished a turn.
    TurnEnd,
    /// The state just before a restore overwrote the files.
    BeforeRestore,
}

impl CaptureKind {
    fn code(self) -> &'static str {
        match self {
            Self::TurnStart => "turn_start",
            Self::TurnEnd => "turn_end",
            Self::BeforeRestore => "before_restore",
        }
    }
}

/// One stored restore point.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Checkpoint {
    /// Position in the task's history; grows by one for each new snapshot.
    pub number: u32,
    /// The hidden commit holding the snapshot.
    pub commit: String,
    /// When it was taken, in Unix seconds.
    pub created_at_secs: i64,
    /// A `CaptureKind` code, or whatever an older version wrote.
    pub kind: String,
    /// Files changed since the previous restore point.
    pub files: u32,
    /// Lines added since the previous restore point.
    pub additions: u32,
    /// Lines removed since the previous restore point.
    pub deletions: u32,
}

/// What one restore point changed compared with the one before it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckpointDiff {
    /// The unified diff, possibly cut at a size limit.
    pub patch: String,
    /// Whether the patch was cut.
    pub truncated: bool,
    /// The restore point compared against; none for the oldest.
    pub base_number: Option<u32>,
}

/// The outcome of a restore.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Restored {
    /// The restore point holding the files as they were just before the restore; restoring it undoes this one.
    pub backup_number: u32,
}

fn rejected(message: impl Into<String>) -> GitError {
    GitError::UnexpectedOutput(message.into())
}

fn ref_prefix(task_id: &str) -> Result<String, GitError> {
    let valid = !task_id.is_empty()
        && task_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !valid {
        return Err(rejected("The task id cannot name restore points."));
    }
    Ok(format!("{REF_ROOT}/{task_id}"))
}

/// A throwaway index file that is removed when dropped.
struct TempIndex(PathBuf);

impl TempIndex {
    fn create(git: &Git, seed_from_real_index: bool) -> Result<Self, GitError> {
        static COUNTER: AtomicU32 = AtomicU32::new(0);
        let git_dir = PathBuf::from(git.run(&["rev-parse", "--absolute-git-dir"])?);
        let name = format!(
            "brachio-checkpoint-{}-{}.index",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        );
        let path = git_dir.join(name);
        // The copy keeps git's cached file stats, so unchanged files are not hashed again.
        let real = git_dir.join("index");
        if seed_from_real_index && real.is_file() {
            fs::copy(&real, &path)?;
        }
        Ok(Self(path))
    }

    fn git(&self, git: &Git) -> Git {
        git.clone()
            .with_env("GIT_INDEX_FILE", &self.0.to_string_lossy())
    }
}

impl Drop for TempIndex {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
        let mut lock = self.0.clone().into_os_string();
        lock.push(".lock");
        let _ = fs::remove_file(lock);
    }
}

fn identity(git: &Git) -> Git {
    git.clone()
        .with_env("GIT_AUTHOR_NAME", "Brachio")
        .with_env("GIT_AUTHOR_EMAIL", "brachio@localhost")
        .with_env("GIT_COMMITTER_NAME", "Brachio")
        .with_env("GIT_COMMITTER_EMAIL", "brachio@localhost")
}

/// Lists a task's restore points, oldest first.
///
/// # Errors
/// Fails when the task id is invalid or git fails.
pub fn list_checkpoints(git: &Git, task_id: &str) -> Result<Vec<Checkpoint>, GitError> {
    let prefix = ref_prefix(task_id)?;
    let format =
        "--format=%(refname)%00%(objectname)%00%(committerdate:unix)%00%(contents:subject)";
    let pattern = format!("{prefix}/");
    let text = git.run_text(&["for-each-ref", format, &pattern])?;
    let mut found: Vec<Checkpoint> = text
        .lines()
        .filter_map(|line| parse_row(line, &pattern))
        .collect();
    found.sort_by_key(|checkpoint| checkpoint.number);
    Ok(found)
}

/// The latest restore point, as a new task can branch from it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForkPoint {
    /// The restore point's number.
    pub number: u32,
    /// The commit to branch from: the restore point's files on top of the branch's history.
    pub commit: String,
    /// The commit's abbreviated hash, for showing.
    pub short: String,
    /// When it was taken, as `YYYY-MM-DD HH:MM` in the local time zone.
    pub taken_at: String,
}

/// Finds the commit a fork of the task starts from: its latest restore point.
///
/// # Errors
/// Fails when the task has no restore point, the task id is invalid or git fails.
pub fn latest_fork_point(git: &Git, task_id: &str) -> Result<ForkPoint, GitError> {
    let Some(latest) = list_checkpoints(git, task_id)?.pop() else {
        return Err(rejected("There is no restore point to fork from yet."));
    };
    let commit = commit_on_branch(git, &latest)?;
    let short = git.run(&["rev-parse", "--short", &commit])?;
    let taken_at = git.run(&[
        "show",
        "-s",
        "--date=format-local:%Y-%m-%d %H:%M",
        "--format=%cd",
        &latest.commit,
    ])?;
    Ok(ForkPoint {
        number: latest.number,
        commit,
        short,
        taken_at,
    })
}

/// A commit that holds the restore point's files and follows the branch's HEAD. A restore point
/// has no parent, so a branch started on it could be neither compared with nor merged into any
/// other.
fn commit_on_branch(git: &Git, point: &Checkpoint) -> Result<String, GitError> {
    let head = git.run(&["rev-parse", "--verify", "HEAD^{commit}"])?;
    let tree = |commit: &str| git.run(&["rev-parse", &format!("{commit}^{{tree}}")]);
    let files = tree(&point.commit)?;
    if tree(&head)? == files {
        return Ok(head);
    }
    identity(git).run(&[
        "-c",
        "commit.gpgsign=false",
        "commit-tree",
        &files,
        "-p",
        &head,
        "-m",
        &format!("Start from restore point {}", point.number),
    ])
}

/// The task's changes as a reviewer reads them: what the restore point holds that `target` does
/// not, counted from where the worktree's branch and `target` meet. Returns the patch and whether it was cut at `max_bytes`.
///
/// # Errors
/// Fails when `target` is unknown, shares no history with the branch, or git fails.
pub fn review_patch(
    git: &Git,
    commit: &str,
    target: &str,
    max_bytes: usize,
) -> Result<(String, bool), GitError> {
    // A restore point has no parent, so the meeting point comes from the branch.
    let base = git.run(&["merge-base", target, "HEAD"])?;
    git.run_text_capped(
        &[
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            &base,
            commit,
        ],
        max_bytes,
    )
}

fn parse_row(line: &str, pattern: &str) -> Option<Checkpoint> {
    let mut parts = line.split('\0');
    let number = parts.next()?.strip_prefix(pattern)?.parse().ok()?;
    let commit = parts.next()?.to_owned();
    let created_at_secs = parts.next()?.parse().ok()?;
    let mut words = parts.next()?.split_whitespace();
    let (Some("checkpoint"), Some(kind)) = (words.next(), words.next()) else {
        return None;
    };
    let mut stat = |sign: &str| -> u32 {
        words
            .next()
            .and_then(|word| word.strip_prefix(sign))
            .and_then(|count| count.parse().ok())
            .unwrap_or(0)
    };
    let files = stat("files=");
    let additions = stat("+");
    let deletions = stat("-");
    Some(Checkpoint {
        number,
        commit,
        created_at_secs,
        kind: kind.to_owned(),
        files,
        additions,
        deletions,
    })
}

struct Taken {
    number: u32,
    created: Option<Checkpoint>,
}

/// Snapshots the worktree, including untracked files and skipping ignored ones. Returns the new
/// restore point, or none when nothing changed since the latest one.
///
/// # Errors
/// Fails when the task id is invalid or git fails.
pub fn capture_checkpoint(
    git: &Git,
    task_id: &str,
    kind: CaptureKind,
) -> Result<Option<Checkpoint>, GitError> {
    let taken = take(git, task_id, kind)?;
    prune_to(git, task_id, MAX_CHECKPOINTS)?;
    Ok(taken.created)
}

fn take(git: &Git, task_id: &str, kind: CaptureKind) -> Result<Taken, GitError> {
    let tree = snapshot_tree(git)?;
    record(git, task_id, kind, &tree)
}

/// Writes the worktree's files as a tree, without storing a restore point.
fn snapshot_tree(git: &Git) -> Result<String, GitError> {
    let index = TempIndex::create(git, true)?;
    let indexed = index.git(git);
    indexed.run(&["add", "-A", "--", "."])?;
    indexed.run(&["write-tree"])
}

fn record(git: &Git, task_id: &str, kind: CaptureKind, tree: &str) -> Result<Taken, GitError> {
    let prefix = ref_prefix(task_id)?;
    let existing = list_checkpoints(git, task_id)?;
    let latest = existing.last();
    let latest_tree = latest
        .map(|checkpoint| git.run(&["rev-parse", &format!("{}^{{tree}}", checkpoint.commit)]))
        .transpose()?;
    if let (Some(latest), Some(latest_tree)) = (latest, &latest_tree) {
        if latest_tree == tree {
            return Ok(Taken {
                number: latest.number,
                created: None,
            });
        }
    }

    let (files, additions, deletions) = match &latest_tree {
        Some(base) => change_counts(git, base, tree)?,
        None => (0, 0, 0),
    };
    let subject = format!(
        "checkpoint {} files={files} +{additions} -{deletions}",
        kind.code()
    );
    let commit = identity(git).run(&[
        "-c",
        "commit.gpgsign=false",
        "commit-tree",
        tree,
        "-m",
        &subject,
    ])?;
    let number = latest.map_or(1, |checkpoint| checkpoint.number + 1);
    let reference = format!("{prefix}/{number}");
    git.run(&["update-ref", &reference, &commit, ZERO_OID])?;
    let created_at_secs = git
        .run(&["show", "-s", "--format=%ct", &commit])?
        .parse()
        .unwrap_or(0);
    Ok(Taken {
        number,
        created: Some(Checkpoint {
            number,
            commit,
            created_at_secs,
            kind: kind.code().to_owned(),
            files,
            additions,
            deletions,
        }),
    })
}

fn change_counts(git: &Git, from: &str, to: &str) -> Result<(u32, u32, u32), GitError> {
    let text = git.run_text(&["diff-tree", "-r", "--numstat", from, to])?;
    let (mut files, mut additions, mut deletions) = (0, 0, 0);
    for line in text.lines() {
        let mut parts = line.split('\t');
        let (Some(added), Some(removed)) = (parts.next(), parts.next()) else {
            continue;
        };
        files += 1;
        // Binary files report "-", which counts as a changed file with no lines.
        additions += added.parse::<u32>().unwrap_or(0);
        deletions += removed.parse::<u32>().unwrap_or(0);
    }
    Ok((files, additions, deletions))
}

fn prune_to(git: &Git, task_id: &str, limit: usize) -> Result<(), GitError> {
    let prefix = ref_prefix(task_id)?;
    let all = list_checkpoints(git, task_id)?;
    let excess = all.len().saturating_sub(limit);
    delete_refs(git, &prefix, all.iter().take(excess).map(|c| c.number))
}

fn delete_refs(
    git: &Git,
    prefix: &str,
    numbers: impl Iterator<Item = u32>,
) -> Result<(), GitError> {
    let commands: String = numbers
        .map(|number| format!("delete {prefix}/{number}\n"))
        .collect();
    if commands.is_empty() {
        return Ok(());
    }
    git.run_with_input(&["update-ref", "--stdin"], commands.as_bytes())
        .map(drop)
}

/// Removes every restore point of a task, for when the task is archived or deleted.
///
/// # Errors
/// Fails when the task id is invalid or git fails.
pub fn delete_checkpoints(git: &Git, task_id: &str) -> Result<(), GitError> {
    let prefix = ref_prefix(task_id)?;
    let all = list_checkpoints(git, task_id)?;
    delete_refs(git, &prefix, all.iter().map(|c| c.number))
}

/// The change one restore point made over the one before it.
///
/// # Errors
/// Fails when the restore point does not exist or git fails.
pub fn checkpoint_diff(git: &Git, task_id: &str, number: u32) -> Result<CheckpointDiff, GitError> {
    let all = list_checkpoints(git, task_id)?;
    let position = all
        .iter()
        .position(|checkpoint| checkpoint.number == number)
        .ok_or_else(|| rejected("That restore point no longer exists."))?;
    let Some(base) = position.checked_sub(1).map(|before| &all[before]) else {
        return Ok(CheckpointDiff {
            patch: String::new(),
            truncated: false,
            base_number: None,
        });
    };
    let (patch, truncated) = git.run_text_capped(
        &[
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            &base.commit,
            &all[position].commit,
        ],
        MAX_DIFF_BYTES,
    )?;
    Ok(CheckpointDiff {
        patch,
        truncated,
        base_number: Some(base.number),
    })
}

/// Puts the worktree's files back as a restore point has them. A backup restore point is taken
/// first, so the restore can be undone. The branch, index and HEAD are not touched, and neither
/// are the contents of nested repositories. Content the backup would not hold is never replaced.
///
/// # Errors
/// Fails when the restore point does not exist or git or the file system fails. A restore that
/// would write into a nested repository, or lose ignored, skip-worktree or assume-unchanged
/// content, is refused before anything changes.
pub fn restore_checkpoint(
    git: &Git,
    worktree: &Path,
    task_id: &str,
    number: u32,
) -> Result<Restored, GitError> {
    let target = list_checkpoints(git, task_id)?
        .into_iter()
        .find(|checkpoint| checkpoint.number == number)
        .ok_or_else(|| rejected("That restore point no longer exists."))?;
    let target_tree = git.run(&["rev-parse", &format!("{}^{{tree}}", target.commit)])?;
    // Everything is decided before the first file changes.
    let now_tree = snapshot_tree(git)?;
    let wanted = tree_entries(git, &target_tree)?;
    let present = tree_entries(git, &now_tree)?;
    refuse_writing_into_nested_repositories(&wanted, &present)?;
    // A nested repository is never removed: no snapshot holds its contents.
    let stale: Vec<&String> = present
        .iter()
        .filter(|(path, entry)| !entry.gitlink && !wanted.contains_key(*path))
        .map(|(path, _)| path)
        .collect();
    if !stale.iter().all(|name| can_change(name)) {
        return Err(rejected(
            "A restore point names a path that cannot be changed.",
        ));
    }
    refuse_losing_content(git, worktree, &wanted, &present, &stale)?;
    let backup = record(git, task_id, CaptureKind::BeforeRestore, &now_tree)?;

    apply(git, worktree, &target_tree, &stale).map_err(|error| {
        rejected(format!(
            "The restore stopped part way. Restore point #{} holds the files as they were. {error}",
            backup.number
        ))
    })?;

    prune_to(git, task_id, MAX_CHECKPOINTS)?;
    Ok(Restored {
        backup_number: backup.number,
    })
}

fn apply(git: &Git, worktree: &Path, tree: &str, stale: &[&String]) -> Result<(), GitError> {
    for name in stale {
        remove_file_and_empty_parents(worktree, name)?;
    }
    let index = TempIndex::create(git, false)?;
    let indexed = index.git(git);
    indexed.run(&["read-tree", tree])?;
    indexed.run(&["checkout-index", "-a", "-f"]).map(drop)
}

struct TreeEntry {
    /// A nested repository, recorded by its commit only.
    gitlink: bool,
    oid: String,
}

fn tree_entries(git: &Git, tree: &str) -> Result<BTreeMap<String, TreeEntry>, GitError> {
    let text = git.run_text(&["ls-tree", "-r", "-z", "--full-tree", tree])?;
    text.split('\0')
        .filter(|record| !record.is_empty())
        .map(|record| {
            let (info, path) = record
                .split_once('\t')
                .filter(|(_, path)| !path.contains(char::REPLACEMENT_CHARACTER))
                .ok_or_else(|| rejected("A restore point names a path that cannot be read."))?;
            let entry = TreeEntry {
                gitlink: info.starts_with("160000 "),
                oid: info.rsplit(' ').next().unwrap_or_default().to_owned(),
            };
            Ok((path.to_owned(), entry))
        })
        .collect()
}

fn refuse_writing_into_nested_repositories(
    wanted: &BTreeMap<String, TreeEntry>,
    present: &BTreeMap<String, TreeEntry>,
) -> Result<(), GitError> {
    // Case is ignored because the file system may ignore it.
    let nested: Vec<String> = present
        .iter()
        .filter(|(_, entry)| entry.gitlink)
        .map(|(path, _)| format!("{}/", path.to_lowercase()))
        .collect();
    let blocked: Vec<&str> = wanted
        .iter()
        .filter(|(_, entry)| !entry.gitlink)
        .filter(|(path, _)| {
            let path = format!("{}/", path.to_lowercase());
            nested
                .iter()
                .any(|repo| path.starts_with(repo) || repo.starts_with(&path))
        })
        .map(|(path, _)| path.as_str())
        .collect();
    if blocked.is_empty() {
        return Ok(());
    }
    Err(rejected(format!(
        "Nothing was changed. Restoring would overwrite a nested repository, which no restore point can bring back. Move it aside first. Affected: {}",
        examples(&blocked)
    )))
}

/// Refuses when removing `stale` or checking out `wanted` would destroy content that `present`,
/// the backup, does not hold. Nothing is added to git's object store to find this out.
fn refuse_losing_content(
    git: &Git,
    worktree: &Path,
    wanted: &BTreeMap<String, TreeEntry>,
    present: &BTreeMap<String, TreeEntry>,
    stale: &[&String],
) -> Result<(), GitError> {
    let held = Held::read(git, present)?;
    let mut lost = BTreeSet::new();
    // Files whose content decides: path, and the object ids that would make replacing it safe.
    let mut compare: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    let replaced = wanted.keys().chain(stale.iter().copied());
    for path in replaced {
        let target = wanted.get(path);
        // A file or link where a folder has to go is removed by the checkout.
        let in_the_way = path
            .match_indices('/')
            .map(|(end, _)| &path[..end])
            .find(|parent| {
                fs::symlink_metadata(worktree.join(parent)).is_ok_and(|meta| !meta.is_dir())
            });
        if let Some(parent) = in_the_way {
            if !held.holds(parent) {
                lost.insert(parent.to_owned());
            }
            continue;
        }
        let meta = match fs::symlink_metadata(worktree.join(path)) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if meta.is_dir() {
            // The checkout removes a folder standing where a file goes, with all it holds.
            match target {
                Some(entry) if !entry.gitlink => {
                    held.unheld_under(worktree, path, &mut lost)?;
                }
                Some(_) => {}
                // A folder where a file is to be removed would stop the restore part way.
                None => {
                    lost.insert(path.clone());
                }
            }
        } else if !held.holds(path) {
            let same_content_is_safe = meta.is_file() && !path.starts_with('"');
            if same_content_is_safe && !path.contains('\n') {
                let backup = present.get(path);
                let oids = target.into_iter().chain(backup).map(|e| e.oid.as_str());
                compare.insert(path, oids.collect());
            } else {
                lost.insert(path.clone());
            }
        }
    }
    let compare: Vec<(&str, Vec<&str>)> = compare.into_iter().collect();
    for chunk in compare.chunks(100) {
        let input: String = chunk.iter().map(|(path, _)| format!("{path}\n")).collect();
        let hashed = git.run_with_input(&["hash-object", "--stdin-paths"], input.as_bytes())?;
        let mut hashes = hashed.lines();
        for (path, safe) in chunk {
            if !hashes.next().is_some_and(|oid| safe.contains(&oid)) {
                lost.insert((*path).to_owned());
            }
        }
    }
    if lost.is_empty() {
        return Ok(());
    }
    let lost: Vec<&str> = lost.iter().map(String::as_str).collect();
    Err(rejected(format!(
        "Nothing was changed. Restoring would destroy content the backup cannot bring back (ignored, skip-worktree or assume-unchanged files). Move or copy these aside first. Affected: {}",
        examples(&lost)
    )))
}

/// The paths whose current content the backup tree holds.
struct Held {
    paths: BTreeSet<String>,
    ignore_case: bool,
}

impl Held {
    fn read(git: &Git, present: &BTreeMap<String, TreeEntry>) -> Result<Self, GitError> {
        let ignore_case = match git.run(&["config", "--type=bool", "core.ignorecase"]) {
            Ok(value) => value == "true",
            Err(GitError::Failed { status: 1, .. }) => false,
            Err(error) => return Err(error),
        };
        let mut held = Self {
            paths: BTreeSet::new(),
            ignore_case,
        };
        held.paths = present
            .iter()
            .filter(|(_, entry)| !entry.gitlink)
            .map(|(path, _)| held.key(path))
            .collect();
        // `git add` does not read these from disk, so the backup has the index's older content.
        for record in git.run_text(&["ls-files", "-v", "-z"])?.split('\0') {
            if let Some((tag, path)) = record.split_once(' ') {
                if tag == "S" || tag.chars().all(|c| c.is_ascii_lowercase()) {
                    let key = held.key(path);
                    held.paths.remove(&key);
                }
            }
        }
        Ok(held)
    }

    fn key(&self, path: &str) -> String {
        if self.ignore_case {
            path.to_lowercase()
        } else {
            path.to_owned()
        }
    }

    fn holds(&self, path: &str) -> bool {
        self.paths.contains(&self.key(path))
    }

    /// Adds the files below `folder` that the backup does not hold.
    fn unheld_under(
        &self,
        worktree: &Path,
        folder: &str,
        lost: &mut BTreeSet<String>,
    ) -> Result<(), GitError> {
        for child in fs::read_dir(worktree.join(folder))? {
            let child = child?;
            let path = format!("{folder}/{}", child.file_name().to_string_lossy());
            if child.file_type()?.is_dir() {
                self.unheld_under(worktree, &path, lost)?;
            } else if !self.holds(&path) {
                lost.insert(path);
            }
        }
        Ok(())
    }
}

fn examples(paths: &[&str]) -> String {
    let shown = paths[..paths.len().min(5)].join(", ");
    match paths.len().saturating_sub(5) {
        0 => shown,
        more => format!("{shown} and {more} more"),
    }
}

fn can_change(relative: &str) -> bool {
    Path::new(relative)
        .components()
        .all(|part| matches!(part, Component::Normal(name) if !name.eq_ignore_ascii_case(".git")))
}

fn remove_file_and_empty_parents(worktree: &Path, relative: &str) -> Result<(), GitError> {
    let file = worktree.join(relative);
    match fs::remove_file(&file) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let mut folder = file.parent();
    while let Some(dir) = folder.filter(|dir| *dir != worktree && dir.starts_with(worktree)) {
        // Only an empty folder can be removed, which is the stop signal.
        if fs::remove_dir(dir).is_err() {
            break;
        }
        folder = dir.parent();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(git: &Git, args: &[&str]) {
        if let Err(error) = git.run(args) {
            panic!("git {args:?} failed: {error}");
        }
    }

    #[test]
    fn oldest_restore_points_are_pruned_past_the_limit() {
        let dir = tempfile::tempdir().expect("temp dir");
        let git = Git::new(dir.path());
        run(&git, &["init", "-q", "-b", "main"]);
        for round in 0..5 {
            fs::write(dir.path().join("a.txt"), format!("{round}\n")).expect("write");
            take(&git, "t1", CaptureKind::TurnEnd).expect("take");
            prune_to(&git, "t1", 3).expect("prune");
        }
        let numbers: Vec<u32> = list_checkpoints(&git, "t1")
            .expect("list")
            .iter()
            .map(|checkpoint| checkpoint.number)
            .collect();
        assert_eq!(numbers, [3, 4, 5]);
    }
}
