//! Giving Claude Code a hook that asks the app, without touching the user's own settings.
//!
//! The hook is added for one session with `claude --settings <file>`, which Claude Code merges
//! with the user's settings. The file points at the `brachio` helper next to the app. Without the
//! helper nothing is added and the agent asks in the terminal as before.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use brachio_fs::write_atomic;
use brachio_runtime::approval::{DEFAULT_WAIT, ENDPOINT_VARIABLE, KEY_VARIABLE};

/// What the terminals of Claude Code tasks need for in-app approval.
pub struct HookSetup {
    endpoint: String,
    settings: Option<PathBuf>,
    helper_folder: Option<PathBuf>,
    /// A plugin folder that teaches Claude Code the Brachio skills, added per session.
    plugin: Option<PathBuf>,
    /// The skills as one file that Codex is told to read.
    codex_instructions: Option<PathBuf>,
}

const SEND_SKILL: &str = include_str!("../skills/brachio-send/SKILL.md");
const LEAD_SKILL: &str = include_str!("../skills/brachio-lead/SKILL.md");
/// Every agent tab gets both: a task cannot tell in advance whether it will lead or be led.
const SKILLS: [(&str, &str); 2] = [("brachio-send", SEND_SKILL), ("brachio-lead", LEAD_SKILL)];

impl HookSetup {
    /// Writes the settings file under `folder` when the helper is installed. A failure only
    /// switches approval in the app off.
    pub fn prepare(folder: &Path, endpoint: String) -> Self {
        let settings = match write_settings(folder) {
            Ok(path) => path,
            Err(error) => {
                tracing::info!(%error, "in-app approval is off");
                None
            }
        };
        let helper_folder = helper_beside_app()
            .ok()
            .flatten()
            .and_then(|helper| helper.parent().map(Path::to_path_buf));
        let plugin = helper_folder.as_ref().and_then(|_| {
            write_plugin(folder)
                .map_err(|error| tracing::info!(%error, "the Brachio skills are off"))
                .ok()
        });
        let codex_instructions = helper_folder.as_ref().and_then(|_| {
            write_codex_instructions(folder)
                .map_err(|error| tracing::info!(%error, "the Brachio skills for Codex are off"))
                .ok()
        });
        Self {
            endpoint,
            settings,
            helper_folder,
            plugin,
            codex_instructions,
        }
    }

    /// Stops giving agents the hook, so they ask in their own terminal.
    pub fn without_approval(mut self) -> Self {
        self.settings = None;
        self
    }

    /// What an agent needs to use `brachio send` and `brachio check`: where the app listens, who
    /// the agent is, and the helper on its `PATH`. Empty when the helper is not installed.
    pub fn mail_environment(&self, key: &str) -> Vec<(String, String)> {
        let Some(folder) = &self.helper_folder else {
            return Vec::new();
        };
        let mut folders = vec![folder.clone()];
        if let Some(existing) = env::var_os("PATH") {
            folders.extend(env::split_paths(&existing));
        }
        let mut variables = vec![
            (ENDPOINT_VARIABLE.to_owned(), self.endpoint.clone()),
            (KEY_VARIABLE.to_owned(), key.to_owned()),
        ];
        if let Ok(path) = env::join_paths(folders) {
            variables.push(("PATH".to_owned(), path.to_string_lossy().into_owned()));
        }
        variables
    }

    /// Arguments that add the hook to a Claude Code session.
    pub fn claude_arguments(&self) -> Vec<String> {
        let mut arguments = Vec::new();
        if let Some(path) = &self.settings {
            arguments.extend(["--settings".to_owned(), path.to_string_lossy().into_owned()]);
        }
        if let Some(path) = &self.plugin {
            arguments.extend([
                "--plugin-dir".to_owned(),
                path.to_string_lossy().into_owned(),
            ]);
        }
        arguments
    }

    /// What Brachio adds to a Codex session's developer instructions: a pointer to the skills file
    /// and a sentence naming the tab, see [`brachio_agent::codex_brachio_instructions`]. The
    /// skills part is left out when the helper is not installed or the path is unsafe for
    /// `cmd.exe`, and the sentence for a marker that cannot name a tab.
    pub fn codex_brachio_instructions(&self, tab_marker: Option<&str>) -> Option<String> {
        let path = self
            .codex_instructions
            .as_ref()
            .map(|path| path.to_string_lossy().replace('\\', "/"));
        brachio_agent::codex_brachio_instructions(path.as_deref(), tab_marker)
    }

    /// Arguments that pass `instructions` as Codex's `developer_instructions`.
    /// `model_instructions_file` would replace Codex's own base instructions, so
    /// `developer_instructions` is used instead: it adds to them. A launch setting replaces the
    /// user's own value, so `instructions` should start with it, see
    /// [`brachio_agent::codex_developer_instructions`]. The value is not valid TOML on purpose, so
    /// Codex takes it as a literal.
    pub fn codex_arguments(instructions: &str) -> Vec<String> {
        vec![
            "-c".to_owned(),
            format!("developer_instructions={instructions}"),
        ]
    }

    /// Environment that tells the hook where to ask and which terminal it belongs to.
    pub fn environment(&self, key: &str) -> Vec<(String, String)> {
        if self.settings.is_none() {
            return Vec::new();
        }
        vec![
            (ENDPOINT_VARIABLE.to_owned(), self.endpoint.clone()),
            (KEY_VARIABLE.to_owned(), key.to_owned()),
        ]
    }
}

/// A skill without its front matter.
fn skill_body(skill: &str) -> String {
    let text = skill.replace("\r\n", "\n");
    match text
        .strip_prefix("---\n")
        .and_then(|rest| rest.split_once("\n---\n"))
    {
        Some((_, body)) => body.trim().to_owned(),
        None => text.trim().to_owned(),
    }
}

/// Writes the skills for Codex as one file and returns its path.
fn write_codex_instructions(folder: &Path) -> Result<PathBuf> {
    fs::create_dir_all(folder).with_context(|| format!("create {}", folder.display()))?;
    let path = folder.join("codex-instructions.md");
    let skills = SKILLS
        .iter()
        .map(|(_, skill)| skill_body(skill))
        .collect::<Vec<_>>()
        .join("\n\n");
    let text = format!(
        "{skills}\n\nWhen coordinating with another Brachio agent during a turn, run `brachio check` between steps so you see replies before starting more work."
    );
    write_atomic(&path, text.as_bytes()).with_context(|| format!("write {}", path.display()))?;
    Ok(path)
}

/// Writes the plugin that carries the Brachio skills and returns its folder.
fn write_plugin(folder: &Path) -> Result<PathBuf> {
    let plugin = folder.join("plugin");
    fs::create_dir_all(plugin.join(".claude-plugin"))?;
    write_atomic(
        &plugin.join(".claude-plugin").join("plugin.json"),
        serde_json::json!({
            "name": "brachio",
            "version": env!("CARGO_PKG_VERSION"),
            "description": "Lets agents in Brachio tasks message each other and split work into child tasks."
        })
        .to_string()
        .as_bytes(),
    )?;
    for (name, text) in SKILLS {
        let skill = plugin.join("skills").join(name);
        fs::create_dir_all(&skill).with_context(|| format!("create {}", skill.display()))?;
        write_atomic(&skill.join("SKILL.md"), text.as_bytes())?;
    }
    Ok(plugin)
}

fn write_settings(folder: &Path) -> Result<Option<PathBuf>> {
    let Some(helper) = helper_beside_app()? else {
        return Ok(None);
    };
    fs::create_dir_all(folder).with_context(|| format!("create {}", folder.display()))?;
    let path = folder.join("claude-settings.json");
    write_atomic(&path, settings_json(&helper).as_bytes())?;
    Ok(Some(path))
}

fn helper_beside_app() -> Result<Option<PathBuf>> {
    let name = if cfg!(windows) {
        "brachio.exe"
    } else {
        "brachio"
    };
    Ok(env::current_exe()?
        .parent()
        .map(|folder| folder.join(name))
        .filter(|path| path.exists()))
}

/// Claude Code runs hook commands through a shell, where backslashes would be taken as escapes,
/// so the path is written with forward slashes and quoted.
fn settings_json(helper: &Path) -> String {
    let helper = helper.to_string_lossy().replace('\\', "/");
    let prompt = serde_json::json!([{
        "matcher": "*",
        "hooks": [{
            "type": "command",
            "command": format!("\"{helper}\" hook prompt"),
            "timeout": 10
        }]
    }]);
    serde_json::json!({
        "hooks": {
            "SessionStart": prompt,
            "UserPromptSubmit": prompt,
            "Stop": prompt,
            "PostToolUse": [{
                "matcher": "*",
                "hooks": [{
                    "type": "command",
                    "command": format!("\"{helper}\" hook mail"),
                    "timeout": 10
                }]
            }],
            "PreToolUse": [{
                "matcher": "*",
                "hooks": [{
                    "type": "command",
                    "command": format!("\"{helper}\" hook pre-tool-use"),
                    "timeout": 10
                }]
            }],
            "PermissionRequest": [{
                "matcher": "*",
                "hooks": [{
                    "type": "command",
                    "command": format!("\"{helper}\" hook permission-request"),
                    // A little longer than the helper's own wait.
                    "timeout": DEFAULT_WAIT.as_secs() + 10
                }]
            }]
        }
    })
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::{settings_json, write_plugin, HookSetup, SKILLS};
    use std::path::Path;

    #[test]
    fn each_skill_is_a_short_plugin_skill_with_a_name_and_a_one_line_description() {
        let folder = tempfile::tempdir().expect("temp dir");
        let plugin = write_plugin(folder.path()).expect("write plugin");
        let manifest: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(plugin.join(".claude-plugin/plugin.json")).expect("manifest"),
        )
        .expect("json");
        assert_eq!(manifest["name"], "brachio");
        for (name, text) in SKILLS {
            let skill = std::fs::read_to_string(plugin.join(format!("skills/{name}/SKILL.md")))
                .expect("skill");
            assert_eq!(skill, text);
            // A Windows checkout may turn the shipped file's line ends into CRLF.
            assert!(skill
                .replace("\r\n", "\n")
                .starts_with(&format!("---\nname: {name}\ndescription: ")));
            assert!(
                skill.lines().count() <= 40,
                "{name}: {} lines",
                skill.lines().count()
            );
        }
    }

    #[test]
    fn without_approval_gives_claude_no_hook() {
        let setup = HookSetup {
            endpoint: "endpoint".to_owned(),
            settings: Some(Path::new("settings.json").to_path_buf()),
            helper_folder: None,
            plugin: None,
            codex_instructions: None,
        };
        assert!(!setup.environment("task:agent").is_empty());
        let off = setup.without_approval();
        assert!(off.environment("task:agent").is_empty());
        assert!(off.claude_arguments().is_empty());
    }

    #[test]
    fn codex_gets_a_single_line_argument_naming_a_file_with_both_skills() {
        let folder = tempfile::tempdir().expect("tempdir");
        let file = super::write_codex_instructions(folder.path()).expect("write");
        let setup = HookSetup {
            endpoint: String::new(),
            settings: None,
            helper_folder: Some(Path::new("helper").to_path_buf()),
            plugin: None,
            codex_instructions: Some(file.clone()),
        };
        let instructions = setup.codex_brachio_instructions(None).expect("skills");
        let arguments = HookSetup::codex_arguments(&instructions);
        assert_eq!(arguments[0], "-c");
        assert!(!arguments[1].contains('\n'));
        let named = arguments[1]
            .strip_prefix(
                "developer_instructions=Before using Brachio, read and follow the instructions in ",
            )
            .and_then(|rest| rest.strip_suffix('.'))
            .expect("key");
        assert_eq!(named, file.to_string_lossy().replace('\\', "/"));
        let text = std::fs::read_to_string(&file).expect("file");
        assert!(
            text.contains("brachio skills get brachio-send")
                && text.contains("brachio skills get brachio-lead")
        );
        assert!(text.contains("run `brachio check` between steps"));
        assert!(!text.contains("name: brachio-"), "front matter is left out");
        for program in ["C:/npm/codex.cmd", "C:/bin/codex.exe"] {
            brachio_agent::ResolvedCommand::new(Path::new(program), &arguments)
                .unwrap_or_else(|error| panic!("{program}: {error}"));
        }
        let unsafe_path = HookSetup {
            codex_instructions: Some(Path::new("C:/100%/x.md").to_path_buf()),
            ..setup
        };
        assert_eq!(unsafe_path.codex_brachio_instructions(None), None);
    }

    #[test]
    fn codex_is_told_which_tab_launched_it_with_or_without_the_helper() {
        const MARKER: &str = "0123456789abcdef0123456789abcdef-agent";
        let folder = tempfile::tempdir().expect("tempdir");
        let file = super::write_codex_instructions(folder.path()).expect("write");
        let with_skills = HookSetup {
            endpoint: String::new(),
            settings: None,
            helper_folder: Some(Path::new("helper").to_path_buf()),
            plugin: None,
            codex_instructions: Some(file),
        };
        let note = format!("This conversation belongs to Brachio tab {MARKER}.");
        let both = with_skills
            .codex_brachio_instructions(Some(MARKER))
            .expect("text");
        assert!(both.starts_with("Before using Brachio"));
        assert!(both.ends_with(&format!(" {note}")), "{both:?}");
        let arguments = HookSetup::codex_arguments(&both);
        for program in ["C:/npm/codex.cmd", "C:/bin/codex.exe"] {
            brachio_agent::ResolvedCommand::new(Path::new(program), &arguments)
                .unwrap_or_else(|error| panic!("{program}: {error}"));
        }
        let without_helper = HookSetup {
            codex_instructions: None,
            ..with_skills
        };
        assert_eq!(
            without_helper.codex_brachio_instructions(Some(MARKER)),
            Some(note)
        );
        assert_eq!(
            without_helper.codex_brachio_instructions(Some("task:agent")),
            None
        );
        assert_eq!(without_helper.codex_brachio_instructions(None), None);
    }

    #[test]
    fn the_hook_command_quotes_the_helper_and_uses_forward_slashes() {
        let settings: serde_json::Value = serde_json::from_str(&settings_json(Path::new(
            "C:\\Program Files\\Brachio\\brachio.exe",
        )))
        .expect("json");
        let hook = &settings["hooks"]["PermissionRequest"][0];
        assert_eq!(hook["matcher"], "*");
        assert_eq!(
            hook["hooks"][0]["command"],
            "\"C:/Program Files/Brachio/brachio.exe\" hook permission-request"
        );
        assert_eq!(hook["hooks"][0]["timeout"], 310);
        assert_eq!(
            settings["hooks"]["PreToolUse"][0]["hooks"][0]["command"],
            "\"C:/Program Files/Brachio/brachio.exe\" hook pre-tool-use"
        );
        let mail = &settings["hooks"]["PostToolUse"][0];
        assert_eq!(mail["matcher"], "*");
        assert_eq!(
            mail["hooks"][0]["command"],
            "\"C:/Program Files/Brachio/brachio.exe\" hook mail"
        );
        assert_eq!(mail["hooks"][0]["type"], "command");
        for event in ["SessionStart", "UserPromptSubmit", "Stop"] {
            assert_eq!(
                settings["hooks"][event][0]["hooks"][0]["command"],
                "\"C:/Program Files/Brachio/brachio.exe\" hook prompt"
            );
        }
    }

    #[test]
    fn no_launch_command_carries_a_permission_bypass_flag() {
        use brachio_agent::AgentKind;
        let folder = tempfile::tempdir().expect("tempdir");
        let setup = HookSetup {
            endpoint: "endpoint".to_owned(),
            settings: Some(folder.path().join("settings.json")),
            helper_folder: Some(Path::new("helper").to_path_buf()),
            plugin: Some(folder.path().join("plugin")),
            codex_instructions: Some(
                super::write_codex_instructions(folder.path()).expect("write"),
            ),
        };
        let mut all: Vec<String> = setup.claude_arguments();
        all.extend(HookSetup::codex_arguments(
            &setup
                .codex_brachio_instructions(Some("task-agent"))
                .expect("instructions"),
        ));
        for kind in AgentKind::ALL {
            let launches = [
                kind.interactive(),
                kind.interactive_with_prompt("do it"),
                kind.resume("abc"),
                kind.structured("do it"),
            ];
            for launch in launches {
                all.push(launch.program.to_owned());
                all.extend(launch.args);
            }
            all.extend(kind.session_id_args("abc"));
        }
        for argument in &all {
            let lower = argument.to_lowercase();
            for banned in [
                "dangerously",
                "bypass",
                "yolo",
                "skip-permissions",
                "allow-all",
                "full-auto",
                "approval-mode",
                "permission-mode",
                "sandbox",
            ] {
                assert!(!lower.contains(banned), "{banned} in {argument:?}");
            }
        }
    }
}
