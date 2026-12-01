//! Facts the first-run checklist needs that the window cannot read itself.

use std::ffi::OsStr;
use std::process::Command;
use std::time::Duration;

use serde::Serialize;

/// How long `git --version` may run before the check reports git as unavailable.
const GIT_VERSION_TIMEOUT: Duration = Duration::from_secs(5);
/// The version line is tiny; a program that prints more is not a working git.
const GIT_VERSION_MAX_STDOUT: usize = 4 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFacts {
    /// First line of `git --version`, or `None` when git cannot run.
    git: Option<String>,
    /// Version of the web view that draws the window.
    webview: Option<String>,
}

fn git_version() -> Option<String> {
    git_version_of("git", GIT_VERSION_TIMEOUT, GIT_VERSION_MAX_STDOUT)
}

/// Runs `program --version` for at most `limit` and `max_stdout` bytes of output. A program that
/// is slow, chatty or fails is reported as unavailable, and its whole process tree is killed.
fn git_version_of(
    program: impl AsRef<OsStr>,
    limit: Duration,
    max_stdout: usize,
) -> Option<String> {
    let mut command = Command::new(program);
    command.arg("--version");
    let capped = brachio_process::output_capped_tree(command, limit, max_stdout).ok()?;
    if capped.truncated || !capped.output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&capped.output.stdout);
    text.lines().next().map(|line| line.trim().to_owned())
}

/// Reads the git and web view versions.
#[tauri::command]
pub async fn system_check() -> SystemFacts {
    let git = tokio::task::spawn_blocking(git_version)
        .await
        .unwrap_or_default();
    SystemFacts {
        git,
        webview: tauri::webview_version().ok(),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::time::Instant;

    use super::*;

    fn fake_git(dir: &Path, body: &str) -> Result<PathBuf, Box<dyn std::error::Error>> {
        let path = dir.join("git");
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n"))?;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))?;
        Ok(path)
    }

    #[test]
    fn reads_the_first_line_of_a_normal_version() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let git = fake_git(dir.path(), "echo 'git version 2.45.0'; echo extra")?;
        let version = git_version_of(&git, Duration::from_secs(5), 4096);
        assert_eq!(version.as_deref(), Some("git version 2.45.0"));
        Ok(())
    }

    #[test]
    fn a_hanging_git_is_unavailable_and_returns_at_the_deadline(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let git = fake_git(dir.path(), "sleep 30")?;
        let started = Instant::now();
        let version = git_version_of(&git, Duration::from_millis(300), 4096);
        assert_eq!(version, None);
        assert!(started.elapsed() < Duration::from_secs(10));
        Ok(())
    }

    #[test]
    fn a_git_with_huge_output_is_unavailable() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let git = fake_git(dir.path(), "echo 'git version 2.45.0'; yes")?;
        let started = Instant::now();
        let version = git_version_of(&git, Duration::from_secs(20), 4096);
        assert_eq!(version, None);
        assert!(started.elapsed() < Duration::from_secs(10));
        Ok(())
    }

    #[test]
    fn a_failing_or_missing_git_is_unavailable() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let failing = fake_git(dir.path(), "echo 'git version 2.45.0'; exit 1")?;
        assert_eq!(git_version_of(&failing, Duration::from_secs(5), 4096), None);
        let missing = dir.path().join("nope");
        assert_eq!(git_version_of(&missing, Duration::from_secs(5), 4096), None);
        Ok(())
    }
}
