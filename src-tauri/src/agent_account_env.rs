//! The environment that makes an agent CLI use one of the extra accounts.
//!
//! Each extra account has its own config folder under the app's data folder. Claude Code reads
//! it through `CLAUDE_CONFIG_DIR` and Codex through `CODEX_HOME`, and the CLI keeps its sign-in
//! there. Brachio only passes the folder; it never reads or stores the credentials.

use std::path::{Path, PathBuf};

use brachio_agent::AgentKind;
use brachio_store::AgentAccount;
use rusqlite::Connection;

/// The folder that holds one config folder per extra account.
pub struct AccountsFolder(pub PathBuf);

/// What the new-task dialog sends to choose the login the CLI already has on this computer.
pub const BUILT_IN: &str = "builtin";

/// The variable through which the agent CLI is told where its config and sign-in live.
#[must_use]
pub const fn config_variable(kind: AgentKind) -> Option<&'static str> {
    match kind {
        AgentKind::ClaudeCode => Some("CLAUDE_CONFIG_DIR"),
        AgentKind::Codex => Some("CODEX_HOME"),
        AgentKind::Grok
        | AgentKind::Gemini
        | AgentKind::OpenCode
        | AgentKind::Cursor
        | AgentKind::Copilot => None,
    }
}

/// The config folder of an account, created private to the user when it is first needed.
fn config_folder(root: &Path, account: &AgentAccount) -> Result<PathBuf, String> {
    let id = Path::new(&account.id);
    if id.file_name() != Some(id.as_os_str()) {
        return Err("The isolated account has an invalid folder name.".to_owned());
    }
    let folder = root.join(id);
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&folder).map_err(|error| error.to_string())?;
    let expected = root
        .canonicalize()
        .map_err(|error| error.to_string())?
        .join(id);
    let actual = folder.canonicalize().map_err(|error| error.to_string())?;
    if actual != expected {
        return Err("A Brachio-only account requires a separate configuration folder.".to_owned());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700))
            .map_err(|error| error.to_string())?;
    }
    Ok(folder)
}

/// What a launch under an extra account changes in the agent CLI's environment.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AccountEnvironment {
    /// Variables given to the CLI: the account's config folder.
    pub set: Vec<(String, String)>,
    /// Inherited variables taken out of the CLI's environment, such as a machine-wide API key.
    /// They are removed rather than set to an empty value because a CLI can read an empty
    /// variable as a setting: Codex takes an empty `OPENAI_IDENTITY_TOKEN_FILE` as a request for
    /// workload identity and then cannot report a valid sign-in.
    pub unset: Vec<String>,
}

impl AccountEnvironment {
    /// Whether the launch keeps the CLI's own login on this computer.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.set.is_empty() && self.unset.is_empty()
    }
}

/// What makes `kind` use the account's folder and nothing inherited from another login.
///
/// # Errors
/// Fails when the account belongs to another agent, the agent has no account support, or the
/// folder cannot be created.
pub fn account_environment(
    root: &Path,
    kind: AgentKind,
    account: &AgentAccount,
) -> Result<AccountEnvironment, String> {
    let variable = config_variable(kind)
        .ok_or_else(|| format!("{} has no separate accounts.", kind.spec().name))?;
    if account.agent != kind.spec().id {
        return Err(format!(
            "The account {:?} is for another agent.",
            account.name
        ));
    }
    let folder = config_folder(root, account)?;
    // A machine-wide API key must not take precedence over the selected CLI login.
    let auth_variables: &[&str] = match kind {
        AgentKind::ClaudeCode => &[
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "CLAUDE_CODE_OAUTH_TOKEN",
        ],
        AgentKind::Codex => &[
            "OPENAI_API_KEY",
            "CODEX_API_KEY",
            "CODEX_ACCESS_TOKEN",
            "OPENAI_IDENTITY_TOKEN_FILE",
        ],
        AgentKind::Grok
        | AgentKind::Gemini
        | AgentKind::OpenCode
        | AgentKind::Cursor
        | AgentKind::Copilot => &[],
    };
    Ok(AccountEnvironment {
        set: vec![(variable.to_owned(), folder.to_string_lossy().into_owned())],
        unset: auth_variables
            .iter()
            .map(|name| (*name).to_owned())
            .collect(),
    })
}

/// The account a new task gets: the one chosen, else the agent's default. `None` is the
/// built-in account.
///
/// # Errors
/// Fails when the chosen account does not exist, is for another agent, or when `kind` has no
/// account support and one was chosen.
pub fn resolve_choice(
    connection: &Connection,
    kind: AgentKind,
    choice: Option<&str>,
) -> Result<Option<String>, String> {
    let agent = kind.spec().id;
    match choice {
        Some(BUILT_IN) => Ok(None),
        Some(id) => {
            let account = brachio_store::agent_account(connection, id)
                .map_err(|_| "That account no longer exists.".to_owned())?;
            if account.agent != agent {
                return Err(format!(
                    "The account {:?} is for another agent.",
                    account.name
                ));
            }
            Ok(Some(account.id))
        }
        None if config_variable(kind).is_none() => Ok(None),
        None => Ok(brachio_store::default_agent_account(connection, agent)
            .map_err(|error| error.to_string())?
            .map(|account| account.id)),
    }
}

/// What the task's account adds to a launch of `kind`: nothing for the built-in account. A task
/// whose account was removed stops here instead of starting under a different login.
///
/// # Errors
/// Fails when the task's account was removed or its folder cannot be created.
pub fn launch_environment(
    connection: &Connection,
    root: &Path,
    task_id: &str,
    kind: AgentKind,
) -> Result<AccountEnvironment, String> {
    let Some(id) = brachio_store::task_agent_account(connection, task_id)
        .map_err(|error| error.to_string())?
    else {
        return Ok(AccountEnvironment::default());
    };
    let account = brachio_store::agent_account(connection, &id).map_err(|_| {
        "The account this task was created with has been removed. Create a new task with another account."
            .to_owned()
    })?;
    if account.agent != kind.spec().id {
        return Ok(AccountEnvironment::default());
    }
    account_environment(root, kind, &account)
}

/// The config folders of `agent`'s extra accounts that exist, for reading their session logs.
/// Nothing is created or opened here. A folder that is a link elsewhere is left out, as a launch
/// refuses it too.
///
/// # Errors
/// Fails when the accounts cannot be listed.
pub fn existing_account_folders(
    connection: &Connection,
    root: &Path,
    agent: &str,
) -> Result<Vec<PathBuf>, String> {
    let accounts =
        brachio_store::agent_accounts(connection, agent).map_err(|error| error.to_string())?;
    let Ok(canonical_root) = root.canonicalize() else {
        return Ok(Vec::new());
    };
    Ok(accounts
        .iter()
        .filter_map(|account| {
            let id = Path::new(&account.id);
            if id.file_name() != Some(id.as_os_str()) {
                return None;
            }
            let folder = root.join(id);
            let actual = folder.canonicalize().ok()?;
            (actual == canonical_root.join(id) && actual.is_dir()).then_some(folder)
        })
        .collect())
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let db = brachio_store::open_in_memory().unwrap();
        db.execute_batch(
            "INSERT INTO repos (id, path, default_branch) VALUES ('r', '/x', 'main');
             INSERT INTO tasks (id, repo_id, title, prompt, branch, worktree_path, state, created_at_ms)
             VALUES ('t', 'r', 'T', 'p', 'b', '/w', 'new', 0);",
        )
        .unwrap();
        db
    }

    #[test]
    fn each_agent_gets_its_own_variable_and_an_account_folder() {
        let root = tempfile::tempdir().unwrap();
        let db = db();
        let claude = brachio_store::add_agent_account(&db, "c1", "claude_code", "Work", 1).unwrap();
        let codex = brachio_store::add_agent_account(&db, "x1", "codex", "Work", 1).unwrap();
        let env = account_environment(root.path(), AgentKind::ClaudeCode, &claude).unwrap();
        let folder = root.path().join("c1").to_string_lossy().into_owned();
        assert_eq!(env.set, [("CLAUDE_CONFIG_DIR".to_owned(), folder)]);
        assert!(env.unset.contains(&"CLAUDE_CODE_OAUTH_TOKEN".to_owned()));
        assert!(root.path().join("c1").is_dir());
        let env = account_environment(root.path(), AgentKind::Codex, &codex).unwrap();
        let folder = root.path().join("x1").to_string_lossy().into_owned();
        assert_eq!(env.set, [("CODEX_HOME".to_owned(), folder)]);
        assert!(env.unset.contains(&"OPENAI_IDENTITY_TOKEN_FILE".to_owned()));
        assert!(account_environment(root.path(), AgentKind::Codex, &claude).is_err());
        assert!(account_environment(root.path(), AgentKind::Grok, &claude).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_another_login_is_not_an_isolated_account_folder() {
        let root = tempfile::tempdir().expect("isolated root");
        let shared = tempfile::tempdir().expect("shared config");
        let db = db();
        let account =
            brachio_store::add_agent_account(&db, "x1", "codex", "Work", 1).expect("add account");
        std::os::unix::fs::symlink(shared.path(), root.path().join(&account.id))
            .expect("link to shared configuration");

        let error = account_environment(root.path(), AgentKind::Codex, &account)
            .expect_err("a linked configuration can change another login");
        assert!(error.contains("separate"), "{error}");
    }

    #[test]
    fn a_task_without_an_account_adds_nothing_and_a_removed_account_stops_the_launch() {
        let root = tempfile::tempdir().unwrap();
        let db = db();
        assert!(launch_environment(&db, root.path(), "t", AgentKind::Codex)
            .unwrap()
            .is_empty());
        brachio_store::add_agent_account(&db, "x1", "codex", "Work", 1).unwrap();
        brachio_store::set_task_agent_account(&db, "t", "x1").unwrap();
        let env = launch_environment(&db, root.path(), "t", AgentKind::Codex).unwrap();
        assert_eq!(env.set[0].0, "CODEX_HOME");
        // The task's other agent tabs are not changed by an account of Codex.
        assert!(
            launch_environment(&db, root.path(), "t", AgentKind::ClaudeCode)
                .unwrap()
                .is_empty()
        );
        brachio_store::remove_agent_account(&db, "x1").unwrap();
        let error = launch_environment(&db, root.path(), "t", AgentKind::Codex).unwrap_err();
        assert!(error.contains("removed"));
    }

    #[test]
    fn a_new_task_uses_the_chosen_account_else_the_default_else_the_built_in_one() {
        let db = db();
        brachio_store::add_agent_account(&db, "x1", "codex", "A", 1).unwrap();
        brachio_store::add_agent_account(&db, "x2", "codex", "B", 2).unwrap();
        brachio_store::add_agent_account(&db, "c1", "claude_code", "C", 3).unwrap();
        let pick = |kind, choice| resolve_choice(&db, kind, choice);
        assert_eq!(pick(AgentKind::Codex, None).unwrap(), None);
        brachio_store::set_default_agent_account(&db, "codex", Some("x2")).unwrap();
        assert_eq!(pick(AgentKind::Codex, None).unwrap().as_deref(), Some("x2"));
        assert_eq!(
            pick(AgentKind::Codex, Some("x1")).unwrap().as_deref(),
            Some("x1")
        );
        assert_eq!(pick(AgentKind::Codex, Some(BUILT_IN)).unwrap(), None);
        assert_eq!(pick(AgentKind::ClaudeCode, None).unwrap(), None);
        assert!(pick(AgentKind::Codex, Some("c1")).is_err());
        assert!(pick(AgentKind::Codex, Some("gone")).is_err());
        assert_eq!(pick(AgentKind::Grok, None).unwrap(), None);
    }
}
