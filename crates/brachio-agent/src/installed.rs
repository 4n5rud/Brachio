//! Finding agent CLIs on this machine and building the command that starts
//! them.

use std::env;
use std::ffi::OsStr;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

/// An agent CLI that cannot print its version in this time is not worth waiting for.
const VERSION_TIME_LIMIT: Duration = Duration::from_secs(5);
const BATCH_COMMAND: &str = "BRACHIO_AGENT_BATCH_COMMAND";
const CMD_PROGRAM: &str = "cmd.exe";
const CMD_FLAGS: [&str; 3] = ["/d", "/v:off", "/c"];
// CMD limits command lines, expansions, and inherited variables (Microsoft KB 830473).
const CMD_MAX_UTF16: usize = 8191;
// ConPTY resolves cmd.exe on PATH. Allow a MAX_PATH-sized executable path plus its quotes.
const CMD_LAUNCHER_UTF16: usize = 260 + 2;
// npm's cmd-shim ends with a line such as `"%_prog%" "%dp0%\node_modules\<pkg>\cli.js" %*`.
// CMD expands %*, so that prefix joins the same line as our arguments. %dp0% is the expanded
// install directory (often a long per-user path), so reserve room for it instead of reading the
// shim, whose layout differs per tool.
const BATCH_SHIM_HEADROOM: usize = 1024;

use serde::Serialize;

use crate::agent_kind::{AgentKind, Launch};

/// An agent CLI found on this machine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Installed {
    /// Which agent this is.
    pub kind: AgentKind,
    /// Full path of the executable.
    pub path: PathBuf,
    /// First line of `--version`, when the CLI answered.
    pub version: Option<String>,
}

/// The program and arguments that actually start an agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedCommand {
    /// Program to execute.
    pub program: PathBuf,
    /// Arguments, one element per argument.
    pub args: Vec<String>,
    /// Child-only environment overrides.
    pub env: Vec<(String, String)>,
}

impl Installed {
    /// `launch` resolved against this install, ready for a PTY.
    ///
    /// # Errors
    /// Fails when an argument cannot be passed safely through a batch shim.
    pub fn resolve(&self, launch: &Launch) -> io::Result<ResolvedCommand> {
        ResolvedCommand::new(&self.path, &launch.args)
    }

    /// The interactive agent, with a first prompt when it can be passed
    /// safely. With batch launchers, the caller types in the full prompt if
    /// it contains shell characters or makes the CMD command too long.
    ///
    /// `session_id` names the new conversation, for agents that accept one.
    ///
    /// # Errors
    /// Fails when a batch shim cannot safely receive the options.
    pub fn resolve_interactive(
        &self,
        prompt: Option<&str>,
        session_id: Option<&str>,
        mut options: Vec<String>,
    ) -> io::Result<(ResolvedCommand, PromptDelivery)> {
        let prompt = prompt.filter(|text| !text.trim().is_empty());
        let (mut launch, delivery) = match prompt {
            None => (self.kind.interactive(), PromptDelivery::None),
            Some(text)
                if !self.kind.spec().prompt_argument
                    || text.len() > MAX_ARGUMENT_PROMPT_BYTES
                    || (is_batch_file(&self.path) && !is_safe_for_cmd(text)) =>
            {
                (self.kind.interactive(), PromptDelivery::TypeIn)
            }
            Some(text) => (
                self.kind.interactive_with_prompt(text),
                PromptDelivery::Argument,
            ),
        };
        if let Some(id) = session_id {
            options.extend(self.kind.session_id_args(id));
        }
        let options_len = options.len();
        options.append(&mut launch.args);
        launch.args = options;
        match self.resolve(&launch) {
            Ok(command) => Ok((command, delivery)),
            Err(_) if delivery == PromptDelivery::Argument && is_batch_file(&self.path) => {
                // Retry with all launch options and without the prompt or its argument separator.
                launch.args.truncate(options_len);
                Ok((self.resolve(&launch)?, PromptDelivery::TypeIn))
            }
            Err(error) => Err(error),
        }
    }
}

/// Longest first prompt passed as a command-line argument. Longer ones are typed in, which stays
/// under the runtime's request limit and the Windows command-line limit.
const MAX_ARGUMENT_PROMPT_BYTES: usize = 16 * 1024;

/// How the first prompt reaches the agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PromptDelivery {
    /// There was no prompt.
    None,
    /// The prompt is a command-line argument.
    Argument,
    /// The caller must type the prompt into the terminal.
    TypeIn,
}

/// True when `cmd.exe` passes `text` through unchanged inside double quotes.
pub fn is_safe_for_cmd(text: &str) -> bool {
    const SPECIAL: &[char] = &['"', '%', '^', '&', '|', '<', '>', '!'];
    !text.contains(SPECIAL) && !text.chars().any(char::is_control)
}

impl ResolvedCommand {
    /// Builds the command that starts `path` with `args`.
    ///
    /// Windows batch files go through `cmd.exe`.
    ///
    /// # Errors
    /// Fails if the path or arguments cannot be represented within CMD's limits.
    pub fn new(path: &Path, args: &[String]) -> io::Result<Self> {
        if !is_batch_file(path) {
            return Ok(Self {
                program: path.to_path_buf(),
                args: args.to_vec(),
                env: Vec::new(),
            });
        }
        let path = path
            .to_str()
            .filter(|path| !path.contains('"') && !path.chars().any(char::is_control))
            .ok_or_else(|| {
                io::Error::new(io::ErrorKind::InvalidInput, "Unsupported agent batch path")
            })?;
        if args.iter().any(|arg| !is_safe_for_cmd(arg)) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Unsupported agent batch argument",
            ));
        }
        // CMD expands this token after processing /c; both process launchers can
        // pass the token verbatim without CRT-style escaping of the inner quotes.
        let mut line = format!("\"{path}\"");
        for arg in args {
            line.push_str(" \"");
            line.push_str(arg);
            // Batch shims generally forward %* to a native program. Preserve
            // trailing backslashes when that program parses its quoted argv.
            for _ in arg.bytes().rev().take_while(|byte| *byte == b'\\') {
                line.push('\\');
            }
            line.push('"');
        }
        // Count the environment entry and the expanded command, including the shell launcher
        // and separating spaces.
        let env_prefix = BATCH_COMMAND.len() + 1;
        let cmd_prefix =
            CMD_LAUNCHER_UTF16 + 1 + CMD_FLAGS.iter().map(|flag| flag.len() + 1).sum::<usize>();
        if line.encode_utf16().count() + env_prefix.max(cmd_prefix) + BATCH_SHIM_HEADROOM
            > CMD_MAX_UTF16
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Agent launch exceeds the Windows CMD length limit. Shorten the launch options, including any developer instructions, or use a native agent executable.",
            ));
        }
        Ok(Self {
            program: PathBuf::from(CMD_PROGRAM),
            args: CMD_FLAGS
                .into_iter()
                .map(str::to_owned)
                .chain(std::iter::once(format!("%{BATCH_COMMAND}%")))
                .collect(),
            env: vec![(BATCH_COMMAND.to_owned(), line)],
        })
    }
}

/// Looks up every supported agent on `PATH`.
#[must_use]
pub fn detect_all() -> Vec<Installed> {
    AgentKind::ALL.into_iter().filter_map(detect).collect()
}

/// Finds `kind` on `PATH` and asks it for its version.
#[must_use]
pub fn detect(kind: AgentKind) -> Option<Installed> {
    let mut installed = locate(kind)?;
    installed.version = read_version(&installed.path);
    Some(installed)
}

/// Finds the agent executable without starting it or probing its version.
#[must_use]
pub fn locate(kind: AgentKind) -> Option<Installed> {
    let path_var = env::var_os("PATH");
    let pathext_var = env::var_os("PATHEXT");
    let path = find_on_path(kind.program(), path_var.as_deref(), pathext_var.as_deref())?;
    Some(Installed {
        kind,
        path,
        version: None,
    })
}

/// Resolves `program` against `path_var` the way a shell would. On Windows,
/// each `PATHEXT` extension is tried too, since npm installs `claude.cmd`.
#[must_use]
pub fn find_on_path(
    program: &str,
    path_var: Option<&OsStr>,
    pathext_var: Option<&OsStr>,
) -> Option<PathBuf> {
    let extensions = executable_extensions(pathext_var);
    for dir in env::split_paths(path_var?) {
        for extension in &extensions {
            let candidate = dir.join(format!("{program}{extension}"));
            if is_executable(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

/// Suffixes to try after a program name. On Windows, use executable extensions
/// so an extensionless npm shell shim cannot shadow its Windows counterpart.
fn executable_extensions(pathext_var: Option<&OsStr>) -> Vec<String> {
    if cfg!(windows) {
        let pathext = pathext_var
            .filter(|value| !value.is_empty())
            .map_or_else(|| ".COM;.EXE;.BAT;.CMD".into(), OsStr::to_string_lossy);
        return pathext
            .split(';')
            .filter(|extension| !extension.is_empty())
            .map(str::to_ascii_lowercase)
            .collect();
    }
    vec![String::new()]
}

fn is_batch_file(path: &Path) -> bool {
    let extension = path.extension().and_then(OsStr::to_str).unwrap_or("");
    extension.eq_ignore_ascii_case("cmd") || extension.eq_ignore_ascii_case("bat")
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;

    let Ok(metadata) = path.metadata() else {
        return false;
    };
    metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn is_executable(path: &Path) -> bool {
    path.is_file()
}

fn read_version(path: &Path) -> Option<String> {
    let command = ResolvedCommand::new(path, &["--version".to_owned()]).ok()?;
    let output = brachio_process::output_within(
        Command::new(&command.program)
            .args(&command.args)
            .envs(command.env),
        VERSION_TIME_LIMIT,
    )
    .ok()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let first_line = stdout.lines().next()?.trim();
    (!first_line.is_empty()).then(|| first_line.to_owned())
}

#[cfg(test)]
mod batch_size_tests {
    use super::*;

    #[test]
    fn checks_the_quoted_batch_command_size_in_utf16() {
        let path = Path::new("C:/Program Files/agent.bat");
        // Counted by hand: the quoted shell path and flags take 276, the shim headroom 1,024,
        // and the quoted batch path with the argument framing and doubled trailing backslash
        // takes 32 (28 for the path, 2 before the argument, 1 extra backslash, 1 closing quote),
        // so 8,191 - 276 - 1,024 - 32 = 6,859 units remain for the argument, including its own
        // trailing backslash. The text before that backslash is 6,858 units.
        for text in ["x".repeat(6_858), "💡".repeat(3_429)] {
            let exact = format!("{text}\\");
            let command = ResolvedCommand::new(path, std::slice::from_ref(&exact))
                .expect("fits just below the headroom");
            let value_size = command.env[0].1.encode_utf16().count();
            assert_eq!(value_size, 6_891);
            assert!(ResolvedCommand::new(path, &[format!("x{exact}")]).is_err());
        }
    }

    #[test]
    fn types_in_prompts_that_would_overflow_once_the_shim_line_is_added() {
        let installed = Installed {
            kind: AgentKind::ClaudeCode,
            path: PathBuf::from("C:/npm/claude.cmd"),
            version: None,
        };
        let (command, delivery) = installed
            .resolve_interactive(Some(&"a".repeat(7_800)), None, vec![])
            .expect("launch without the prompt");
        assert_eq!(delivery, PromptDelivery::TypeIn);
        assert_eq!(command.env[0].1, r#""C:/npm/claude.cmd""#);
    }

    #[test]
    fn types_in_long_prompts_for_batch_shims_only() {
        let prompt = "first prompt ".repeat(700);
        let mut installed = Installed {
            kind: AgentKind::ClaudeCode,
            path: PathBuf::from("C:/npm/claude.cmd"),
            version: None,
        };
        let (command, delivery) = installed
            .resolve_interactive(Some(&prompt), Some("session"), vec![])
            .expect("launch without the prompt");
        assert_eq!(delivery, PromptDelivery::TypeIn);
        assert_eq!(
            command.env[0].1,
            r#""C:/npm/claude.cmd" "--session-id" "session""#
        );

        installed.path = PathBuf::from("C:/npm/claude.exe");
        let (command, delivery) = installed
            .resolve_interactive(Some(&prompt), Some("session"), vec![])
            .expect("launch with the prompt");
        assert_eq!(delivery, PromptDelivery::Argument);
        assert_eq!(
            command.args,
            vec!["--session-id".to_owned(), "session".to_owned(), prompt]
        );
        assert!(command.env.is_empty());
    }

    #[test]
    fn counts_developer_instructions_alongside_the_prompt() {
        let installed = Installed {
            kind: AgentKind::Codex,
            path: PathBuf::from("C:/npm/codex.cmd"),
            version: None,
        };
        let options = vec![
            "-c".to_owned(),
            format!("developer_instructions={}", "b".repeat(4_000)),
        ];
        let (command, delivery) = installed
            .resolve_interactive(Some(&"a".repeat(4_500)), None, options.clone())
            .expect("launch with developer instructions");
        assert_eq!(delivery, PromptDelivery::TypeIn);
        assert_eq!(
            command.env[0].1,
            format!(r#""C:/npm/codex.cmd" "-c" "{}""#, options[1])
        );

        let error = installed
            .resolve_interactive(
                Some("Hello"),
                None,
                vec![
                    "-c".to_owned(),
                    format!("developer_instructions={}", "b".repeat(8_200)),
                ],
            )
            .expect_err("options alone exceed CMD limits");
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        assert!(error.to_string().contains("Shorten"));
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use std::ffi::OsStr;
    use std::fs;

    use super::{find_on_path, read_version, Installed, PromptDelivery};
    use crate::AgentKind;

    #[test]
    fn npm_shell_shim_does_not_shadow_the_windows_launcher() {
        let bin = tempfile::tempdir().expect("create PATH directory");
        fs::write(bin.path().join("codex"), "#!/bin/sh\n").expect("write Unix shim");
        let launcher = bin.path().join("codex.cmd");
        fs::write(&launcher, "@echo off\r\n").expect("write Windows shim");

        let found = find_on_path(
            "codex",
            Some(bin.path().as_os_str()),
            Some(OsStr::new(".EXE;.CMD")),
        );

        assert_eq!(found, Some(launcher));
    }

    #[test]
    fn runs_a_spaced_batch_shim_and_preserves_its_arguments() {
        let root = tempfile::tempdir().expect("create temporary directory");
        let bin = root.path().join("npm bin (test)");
        fs::create_dir(&bin).expect("create shim directory");
        let path = bin.join("claude.cmd");
        fs::write(&path, "@echo off\r\necho %~1\r\n").expect("write version fixture");
        assert_eq!(read_version(&path).as_deref(), Some("--version"));
        fs::write(
            &path,
            "@echo off\r\necho [%~1][%~2][%~3][%~4][%~5][%~6]\r\n",
        )
        .expect("write argument fixture");
        let installed = Installed {
            kind: AgentKind::ClaudeCode,
            path,
            version: None,
        };
        let (command, delivery) = installed
            .resolve_interactive(
                Some("- summarize this"),
                Some("session"),
                vec![
                    "--settings".to_owned(),
                    "C:\\test data\\settings.json".to_owned(),
                ],
            )
            .expect("resolve batch command");
        let output = std::process::Command::new(command.program)
            .args(command.args)
            .envs(command.env)
            .output()
            .expect("run batch command");
        assert!(output.status.success());
        assert_eq!(delivery, PromptDelivery::Argument);
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(),
            "[--settings][C:\\test data\\settings.json][--session-id][session][--][- summarize this]");
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    fn temp_dir() -> tempfile::TempDir {
        tempfile::tempdir().expect("create temp dir")
    }

    #[test]
    fn finds_an_executable_and_skips_plain_files() {
        let plain = temp_dir();
        let bin = temp_dir();
        fs::write(plain.path().join("claude"), "").expect("write plain file");
        let executable = bin.path().join("claude");
        fs::write(&executable, "#!/bin/sh\necho 1.2.3\n").expect("write script");
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o755)).expect("chmod");
        let path_var = env::join_paths([plain.path(), bin.path()]).expect("join PATH");

        let found = find_on_path("claude", Some(&path_var), None);

        assert_eq!(found, Some(executable.clone()));
        assert_eq!(read_version(&executable).as_deref(), Some("1.2.3"));
    }

    #[test]
    fn missing_program_is_none() {
        let empty = temp_dir();
        let path_var = env::join_paths([empty.path()]).expect("join PATH");
        assert_eq!(find_on_path("codex", Some(&path_var), None), None);
        assert_eq!(find_on_path("codex", None, None), None);
    }

    #[test]
    fn prompts_with_shell_characters_are_typed_in_through_cmd() {
        let installed = Installed {
            kind: AgentKind::ClaudeCode,
            path: PathBuf::from("C:/npm/claude.cmd"),
            version: None,
        };

        let (_, plain) = installed
            .resolve_interactive(Some("add a test"), None, vec![])
            .expect("resolve");
        let (command, risky) = installed
            .resolve_interactive(Some("fix it & push"), None, vec![])
            .expect("resolve");

        assert_eq!(plain, PromptDelivery::Argument);
        assert_eq!(risky, PromptDelivery::TypeIn);

        let (long_command, long) = installed
            .resolve_interactive(Some(&"a".repeat(20 * 1024)), None, vec![])
            .expect("resolve");
        assert_eq!(long, PromptDelivery::TypeIn);
        assert!(long_command.args.iter().all(|arg| arg.len() < 1024));
        assert_eq!(command.env[0].1, "\"C:/npm/claude.cmd\"");
    }

    #[test]
    fn session_id_comes_before_the_prompt() {
        let installed = Installed {
            kind: AgentKind::ClaudeCode,
            path: PathBuf::from("/usr/bin/claude"),
            version: None,
        };

        let (command, _) = installed
            .resolve_interactive(Some("add a test"), Some("abc"), vec![])
            .expect("resolve");

        assert_eq!(command.args, vec!["--session-id", "abc", "add a test"]);
    }

    #[test]
    fn batch_files_run_through_cmd() {
        let batch = ResolvedCommand::new(Path::new("C:/npm/claude.cmd"), &["--version".to_owned()])
            .expect("resolve");
        assert_eq!(batch.program, PathBuf::from("cmd.exe"));
        assert_eq!(
            batch.args,
            vec!["/d", "/v:off", "/c", "%BRACHIO_AGENT_BATCH_COMMAND%"]
        );

        let direct = ResolvedCommand::new(Path::new("/usr/bin/codex"), &[]).expect("resolve");
        assert_eq!(direct.program, PathBuf::from("/usr/bin/codex"));
        assert!(direct.args.is_empty(), "no arguments were given");
    }
}
