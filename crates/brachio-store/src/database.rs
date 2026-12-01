//! Opening the database and running migrations.

use std::path::Path;

use rusqlite::Connection;

const MIGRATIONS: &[&str] = &[
    include_str!("../migrations/0001_init.sql"),
    include_str!("../migrations/0002_repo_name_task_agent.sql"),
    include_str!("../migrations/0003_task_agent_session.sql"),
    include_str!("../migrations/0004_task_secondary_tabs.sql"),
    include_str!("../migrations/0005_task_pr_status.sql"),
    include_str!("../migrations/0006_messages.sql"),
    include_str!("../migrations/0007_repo_is_git.sql"),
    include_str!("../migrations/0008_retired_secondary_tabs.sql"),
    include_str!("../migrations/0009_worker_report_generation.sql"),
    include_str!("../migrations/0010_task_orchestration.sql"),
    include_str!("../migrations/0011_qa_results.sql"),
    include_str!("../migrations/0012_handoff_review_note.sql"),
    include_str!("../migrations/0013_orchestration_scheduler.sql"),
    include_str!("../migrations/0014_task_activity.sql"),
    include_str!("../migrations/0015_task_pins.sql"),
    include_str!("../migrations/0016_task_compare_group.sql"),
    include_str!("../migrations/0017_task_tabs.sql"),
    include_str!("../migrations/0018_manual_order.sql"),
    include_str!("../migrations/0019_task_tab_name.sql"),
    include_str!("../migrations/0020_project_cues.sql"),
    include_str!("../migrations/0021_message_dismissed.sql"),
    include_str!("../migrations/0022_usage_analytics.sql"),
    include_str!("../migrations/0023_prompt_history.sql"),
    include_str!("../migrations/0024_start_failures.sql"),
    include_str!("../migrations/0025_task_agent_kind_explicit.sql"),
    include_str!("../migrations/0026_task_profile.sql"),
    include_str!("../migrations/0027_task_linked_prs.sql"),
    include_str!("../migrations/0028_task_tab_target.sql"),
    include_str!("../migrations/0029_agent_accounts.sql"),
    include_str!("../migrations/0030_task_tab_conversation.sql"),
    include_str!("../migrations/0031_task_reviews.sql"),
    include_str!("../migrations/0032_message_notices.sql"),
];

/// Why a storage call failed.
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    /// SQLite returned an error.
    #[error("sqlite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    /// No row has the given id.
    #[error("no {table} row with id {id}")]
    NotFound {
        /// Table that was searched.
        table: &'static str,
        /// The id that was not found.
        id: String,
    },
    /// The request is not acceptable as given.
    #[error("{0}")]
    Invalid(String),
    /// A newer Brachio changed the database in a way this version does not understand.
    #[error("this database was written by a newer Brachio (schema {found}, this one knows {known}); update Brachio")]
    NewerSchema {
        /// Schema version stored in the file.
        found: usize,
        /// Newest schema version this build can handle.
        known: usize,
    },
}

/// Opens (or creates) the database and applies pending migrations.
///
/// # Errors
/// Fails when the file cannot be opened or a migration fails.
pub fn open(path: &Path) -> Result<Connection, StoreError> {
    let connection = Connection::open(path)?;
    connection.pragma_update(None, "journal_mode", "WAL")?;
    prepare(connection)
}

/// In-memory database for tests.
///
/// # Errors
/// Fails when a migration fails.
pub fn open_in_memory() -> Result<Connection, StoreError> {
    prepare(Connection::open_in_memory()?)
}

fn prepare(mut connection: Connection) -> Result<Connection, StoreError> {
    connection.pragma_update(None, "foreign_keys", "ON")?;
    migrate(&mut connection)?;
    Ok(connection)
}

fn migrate(connection: &mut Connection) -> Result<(), StoreError> {
    let current = user_version(connection)?;
    if current > MIGRATIONS.len() {
        return Err(StoreError::NewerSchema {
            found: current,
            known: MIGRATIONS.len(),
        });
    }
    for (index, sql) in MIGRATIONS.iter().enumerate().skip(current) {
        let transaction = connection.transaction()?;
        transaction.execute_batch(sql)?;
        transaction.pragma_update(
            None,
            "user_version",
            i64::try_from(index + 1).unwrap_or(i64::MAX),
        )?;
        transaction.commit()?;
    }
    Ok(())
}

fn user_version(connection: &Connection) -> Result<usize, StoreError> {
    let version: i64 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    Ok(usize::try_from(version).unwrap_or(0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrations_apply_once() {
        let mut connection = open_in_memory().expect("open database");
        assert_eq!(
            user_version(&connection).expect("read version"),
            MIGRATIONS.len()
        );
        migrate(&mut connection).expect("second run is a no-op");
        let tables: i64 = connection
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE name = 'tasks'",
                [],
                |row| row.get(0),
            )
            .expect("count tables");
        assert_eq!(tables, 1);
    }

    #[test]
    fn a_database_from_a_newer_brachio_is_refused() {
        let mut connection = open_in_memory().expect("open database");
        connection
            .pragma_update(
                None,
                "user_version",
                i64::try_from(MIGRATIONS.len() + 1).unwrap_or(i64::MAX),
            )
            .expect("pretend a newer schema");
        let error = migrate(&mut connection).expect_err("must not run on a newer schema");
        assert!(matches!(error, StoreError::NewerSchema { .. }), "{error}");
    }

    const HISTORICAL_TASK: &str =
        "INSERT INTO repos (id, path, default_branch) VALUES ('r', '/project', 'main');
         INSERT INTO tasks (id, repo_id, title, prompt, branch, worktree_path, state, created_at_ms, agent_kind)
         VALUES ('t', 'r', 'Historical task', 'Review', 'feature', '/worktree', 'active', 42, 'codex');";

    const HISTORICAL_QA: &str =
        "INSERT INTO qa_results (id, task_id, command, cwd, outcome, exit_code, duration_ms, commit_sha,
           verified_by_brachio, stdout, stderr, truncated, retry_allowed, created_at_ms)
         VALUES (17, 't', 'test command', '/worktree', 'passed', 0, 13, 'abc', 1, 'passed', '', 0, 1, 50);";

    fn historical_database(path: &Path, version: usize) -> Connection {
        let connection = Connection::open(path).expect("create historical file");
        connection
            .pragma_update(None, "foreign_keys", "ON")
            .expect("enable foreign keys");
        for sql in &MIGRATIONS[..version] {
            connection.execute_batch(sql).expect("historical migration");
        }
        connection
            .pragma_update(
                None,
                "user_version",
                i64::try_from(version).expect("fixture version fits SQLite integer"),
            )
            .expect("set historical schema version");
        connection
            .execute_batch(HISTORICAL_TASK)
            .expect("insert historical task");
        connection
    }

    #[test]
    fn qa_results_arrive_after_upgrading_schema_10() {
        let folder = tempfile::tempdir().expect("temporary fixture directory");
        let path = folder.path().join("schema-10.sqlite");
        let previous = historical_database(&path, 10);
        previous
            .execute_batch(
                "INSERT INTO task_secondary_tabs (task_id, tab_id) VALUES ('t', 'reviewer');",
            )
            .expect("save legacy secondary tab");
        drop(previous);

        let upgraded = open(&path).expect("upgrade historical task");
        upgraded
            .execute_batch(HISTORICAL_QA)
            .expect("old task accepts a QA result");
        drop(upgraded);

        let reopened = open(&path).expect("reopen upgraded file");
        assert_eq!(
            user_version(&reopened).expect("read upgraded schema version"),
            MIGRATIONS.len()
        );
        assert_eq!(
            crate::TaskRecord::get(&reopened, "t")
                .expect("load preserved task")
                .title,
            "Historical task"
        );
        let tabs = crate::task_tabs(&reopened, "t").expect("load migrated tab");
        assert_eq!(tabs[0].tab_id, "reviewer");
        assert_eq!(tabs[0].kind.as_str(), "claude_code");
        assert_eq!(
            crate::latest_qa_result(&reopened, "t")
                .expect("read QA results")
                .expect("find stored QA result")
                .id,
            17
        );
        assert_eq!(
            crate::task_agent_account(&reopened, "t").expect("read task account binding"),
            None
        );
    }

    #[test]
    fn upgrading_schema_29_preserves_tabs_qa_and_account_associations() {
        let folder = tempfile::tempdir().expect("temporary fixture directory");
        let path = folder.path().join("schema-29.sqlite");
        let previous = historical_database(&path, 29);
        previous
            .execute_batch(HISTORICAL_QA)
            .expect("insert historical QA result");
        previous.execute_batch(
            "INSERT INTO task_tabs (task_id, tab_id, kind, target) VALUES ('t', 'extra', 'codex', 'account');
             INSERT INTO agent_accounts (id, agent, name, is_default, created_at_ms)
             VALUES ('account', 'codex', 'Saved account', 1, 45);
             INSERT INTO task_agent_account (task_id, account_id) VALUES ('t', 'account');",
        ).expect("save tab and account associations");
        drop(previous);

        drop(open(&path).expect("upgrade account-aware database"));
        let reopened = open(&path).expect("reopen upgraded file");
        assert_eq!(
            user_version(&reopened).expect("read upgraded schema version"),
            MIGRATIONS.len()
        );
        assert_eq!(
            crate::TaskRecord::get(&reopened, "t")
                .expect("load preserved task")
                .title,
            "Historical task"
        );
        let tabs = crate::task_tabs(&reopened, "t").expect("load migrated tab");
        assert_eq!(tabs[0].tab_id, "extra");
        assert_eq!(tabs[0].target.as_deref(), Some("account"));
        assert_eq!(
            crate::task_tab_conversation(&reopened, "t", "extra").expect("read Codex conversation"),
            None
        );
        let qa = crate::latest_qa_result(&reopened, "t")
            .expect("read QA results")
            .expect("find stored QA result");
        assert_eq!(
            (qa.id, qa.commit_sha.as_str(), qa.stdout.as_str()),
            (17, "abc", "passed")
        );
        let account_id = crate::task_agent_account(&reopened, "t")
            .expect("read task account binding")
            .expect("find saved account binding");
        assert_eq!(
            crate::agent_account(&reopened, &account_id)
                .expect("load saved account")
                .name,
            "Saved account"
        );
    }

    #[test]
    fn the_failed_account_upgrade_rolls_back_and_can_be_retried() {
        let folder = tempfile::tempdir().expect("temporary fixture directory");
        let path = folder.path().join("schema-28.sqlite");
        let previous = historical_database(&path, 28);
        previous
            .execute_batch(HISTORICAL_QA)
            .expect("insert historical QA result");
        // The last statement of migration 29 fails after it has created a table and indexes.
        previous
            .execute_batch("CREATE TABLE task_agent_account (blocker TEXT);")
            .expect("install migration blocker");
        drop(previous);

        assert!(matches!(open(&path), Err(StoreError::Sqlite(_))));
        let after_failure = Connection::open(&path).expect("open file after failed upgrade");
        assert_eq!(
            user_version(&after_failure).expect("read schema after failure"),
            28
        );
        let account_objects: i64 = after_failure
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE tbl_name = 'agent_accounts'",
                [],
                |row| row.get(0),
            )
            .expect("count rolled-back tables and indexes");
        assert_eq!(account_objects, 0);
        after_failure
            .execute_batch("DROP TABLE task_agent_account;")
            .expect("remove migration blocker");
        drop(after_failure);

        let recovered = open(&path).expect("retry migration");
        assert_eq!(
            user_version(&recovered).expect("read recovered schema version"),
            MIGRATIONS.len()
        );
        assert_eq!(
            crate::TaskRecord::get(&recovered, "t")
                .expect("load preserved task")
                .title,
            "Historical task"
        );
        assert_eq!(
            crate::latest_qa_result(&recovered, "t")
                .expect("read QA results")
                .expect("find stored QA result")
                .id,
            17
        );
        assert_eq!(
            crate::task_agent_account(&recovered, "t").expect("read task account binding"),
            None
        );
    }

    #[test]
    fn session_mode_is_constrained() {
        let connection = open_in_memory().expect("open database");
        connection
            .execute_batch(
                "INSERT INTO repos (id, path, default_branch) VALUES ('r', '/x', 'main');
                 INSERT INTO tasks (id, repo_id, title, prompt, branch, worktree_path, state, created_at_ms)
                 VALUES ('t', 'r', 'T', 'p', 'b', '/w', 'new', 0);",
            )
            .expect("insert a repo and a task");
        let bad_mode = connection.execute(
            "INSERT INTO sessions (id, task_id, agent_kind, mode, status, started_at_ms)
             VALUES ('s', 't', 'codex', 'telnet', 'x', 0)",
            [],
        );
        assert!(
            bad_mode.is_err(),
            "the mode column must reject unknown modes"
        );
    }

    #[test]
    fn an_existing_database_keeps_its_order_and_can_then_be_reordered() {
        let mut connection = Connection::open_in_memory().expect("open");
        for sql in &MIGRATIONS[..17] {
            connection.execute_batch(sql).expect("old migration");
        }
        connection
            .pragma_update(None, "user_version", 17)
            .expect("version");
        connection
            .execute_batch(
                "INSERT INTO repos (id, name, path, default_branch, added_at_ms) VALUES
                    ('r1', 'one', '/1', 'main', 1), ('r2', 'two', '/2', 'main', 2);
                 INSERT INTO tasks (id, repo_id, title, prompt, branch, worktree_path, state, created_at_ms)
                 VALUES ('t1', 'r1', 't', 'p', 'b1', '/w1', 'active', 1),
                        ('t2', 'r1', 't', 'p', 'b2', '/w2', 'active', 2);
                 INSERT INTO task_tabs (task_id, tab_id, kind) VALUES ('t1', 'a', 'shell'), ('t1', 'b', 'shell');",
            )
            .expect("old rows");

        migrate(&mut connection).expect("upgrade");

        let repos: Vec<String> = crate::RepoRecord::list(&connection)
            .expect("repos")
            .into_iter()
            .map(|repo| repo.id)
            .collect();
        assert_eq!(repos, ["r1", "r2"]);
        crate::RepoRecord::reorder(&mut connection, &["r2".to_owned(), "r1".to_owned()])
            .expect("reorder");
        let repos: Vec<String> = crate::RepoRecord::list(&connection)
            .expect("repos")
            .into_iter()
            .map(|repo| repo.id)
            .collect();
        assert_eq!(repos, ["r2", "r1"]);
        let tasks: Vec<String> = crate::TaskRecord::list_open(&connection)
            .expect("tasks")
            .into_iter()
            .map(|task| task.id)
            .collect();
        assert_eq!(tasks, ["t2", "t1"]);
        crate::reorder_task_tabs(&mut connection, "t1", &["b".to_owned(), "a".to_owned()])
            .expect("tabs");
        let tabs: Vec<String> = crate::task_tabs(&connection, "t1")
            .expect("tabs")
            .into_iter()
            .map(|tab| tab.tab_id)
            .collect();
        assert_eq!(tabs, ["b", "a"]);
    }

    #[test]
    fn a_shell_tab_keeps_its_shell_as_the_tab_target_after_the_upgrade() {
        let mut connection = Connection::open_in_memory().expect("open");
        for sql in &MIGRATIONS[..27] {
            connection.execute_batch(sql).expect("old migration");
        }
        connection
            .pragma_update(None, "user_version", 27)
            .expect("version");
        connection
            .execute_batch(
                "INSERT INTO repos (id, name, path, default_branch, added_at_ms) VALUES ('r1', 'one', '/1', 'main', 1);
                 INSERT INTO tasks (id, repo_id, title, prompt, branch, worktree_path, state, created_at_ms)
                 VALUES ('t1', 'r1', 't', 'p', 'b1', '/w1', 'active', 1);
                 INSERT INTO task_tabs (task_id, tab_id, kind, shell_id) VALUES
                    ('t1', 'a', 'shell', 'zsh'), ('t1', 'b', 'shell', NULL), ('t1', 'c', 'codex', NULL);",
            )
            .expect("old rows");

        migrate(&mut connection).expect("upgrade");

        let targets: Vec<(String, Option<String>)> = crate::task_tabs(&connection, "t1")
            .expect("tabs")
            .into_iter()
            .map(|tab| (tab.tab_id, tab.target))
            .collect();
        assert_eq!(
            targets,
            [
                ("a".to_owned(), Some("zsh".to_owned())),
                ("b".to_owned(), None),
                ("c".to_owned(), None),
            ]
        );
    }

    #[test]
    fn tasks_without_a_recorded_agent_become_claude_code_and_other_ids_stay() {
        let mut connection = Connection::open_in_memory().expect("open");
        for sql in &MIGRATIONS[..23] {
            connection.execute_batch(sql).expect("old migration");
        }
        connection
            .pragma_update(None, "user_version", 23)
            .expect("version");
        connection
            .execute_batch(
                "INSERT INTO repos (id, name, path, default_branch, added_at_ms)
                 VALUES ('r', 'one', '/1', 'main', 1);
                 INSERT INTO tasks (id, repo_id, title, prompt, branch, worktree_path, state, created_at_ms, agent_kind)
                 VALUES ('none', 'r', 't', 'p', 'b1', '/w1', 'active', 1, NULL),
                        ('codex', 'r', 't', 'p', 'b2', '/w2', 'active', 2, 'codex'),
                        ('odd', 'r', 't', 'p', 'b3', '/w3', 'active', 3, 'future_agent');",
            )
            .expect("old rows");

        migrate(&mut connection).expect("upgrade");

        let kind = |id: &str| -> Option<String> {
            connection
                .query_row("SELECT agent_kind FROM tasks WHERE id = ?1", [id], |row| {
                    row.get(0)
                })
                .expect("task")
        };
        assert_eq!(kind("none").as_deref(), Some("claude_code"));
        assert_eq!(kind("codex").as_deref(), Some("codex"));
        assert_eq!(kind("odd").as_deref(), Some("future_agent"));
    }
}
