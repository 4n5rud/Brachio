//! What Brachio knows about each supported agent, in one table.

/// How Brachio learns what an agent is doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StatusChannel {
    /// Session-scoped hooks the app installs for the agent.
    Hooks,
    /// The agent reports itself with OSC 7501 on its terminal stream.
    Osc7501,
    /// Activity inferred from recent terminal output.
    TerminalActivity,
    /// Nothing; the terminal is all there is.
    None,
}

/// How a stored conversation is continued.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResumeSupport {
    /// `<program> <flag> <id>`.
    Flag(&'static str),
    /// `<program> <subcommand> <id>`.
    Subcommand(&'static str),
    /// Every start is a new conversation.
    None,
}

/// How the first prompt reaches an interactive session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromptMode {
    /// A positional argument at the root command.
    Positional,
    /// One option argument of the form `--option=prompt`.
    Option(&'static str),
    /// A positional argument after an explicit subcommand.
    Subcommand(&'static str),
}

/// One supported agent.
#[derive(Debug, PartialEq, Eq)]
pub struct AgentSpec {
    /// Stored in the database and sent to the window.
    pub id: &'static str,
    /// Shown to the user.
    pub name: &'static str,
    /// Executable looked up on `PATH`.
    pub program: &'static str,
    /// How an interactive launch accepts the first prompt.
    pub prompt: PromptMode,
    /// How a conversation is continued.
    pub resume: ResumeSupport,
    /// Whether Brachio can choose the conversation id up front.
    pub chooses_session_id: bool,
    /// Where the agent's status comes from.
    pub status: StatusChannel,
    /// Whether the app answers the agent's permission questions. Without it the user approves
    /// in the agent's own terminal.
    pub approval_relay: bool,
    /// The icon the window draws for it.
    pub brand_icon: &'static str,
}

pub const CLAUDE_CODE: AgentSpec = AgentSpec {
    id: "claude_code",
    name: "Claude Code",
    program: "claude",
    prompt: PromptMode::Positional,
    resume: ResumeSupport::Flag("--resume"),
    chooses_session_id: true,
    status: StatusChannel::Hooks,
    approval_relay: true,
    brand_icon: "claude",
};

pub const CODEX: AgentSpec = AgentSpec {
    id: "codex",
    name: "Codex",
    program: "codex",
    prompt: PromptMode::Positional,
    resume: ResumeSupport::Subcommand("resume"),
    chooses_session_id: false,
    status: StatusChannel::Osc7501,
    approval_relay: false,
    brand_icon: "codex",
};

pub const GROK: AgentSpec = AgentSpec {
    id: "grok",
    name: "Grok",
    program: "grok",
    prompt: PromptMode::Positional,
    resume: ResumeSupport::None,
    chooses_session_id: false,
    status: StatusChannel::Osc7501,
    approval_relay: false,
    brand_icon: "grok",
};

pub const GEMINI: AgentSpec = AgentSpec {
    id: "gemini",
    name: "Gemini CLI",
    program: "gemini",
    prompt: PromptMode::Option("--prompt-interactive"),
    ..OBSERVATION_ONLY
};

pub const OPENCODE: AgentSpec = AgentSpec {
    id: "opencode",
    name: "OpenCode",
    program: "opencode",
    prompt: PromptMode::Option("--prompt"),
    ..OBSERVATION_ONLY
};

pub const CURSOR: AgentSpec = AgentSpec {
    id: "cursor",
    name: "Cursor Agent",
    program: "agent",
    prompt: PromptMode::Subcommand("agent"),
    ..OBSERVATION_ONLY
};

pub const COPILOT: AgentSpec = AgentSpec {
    id: "copilot",
    name: "GitHub Copilot CLI",
    program: "copilot",
    prompt: PromptMode::Option("--interactive"),
    ..OBSERVATION_ONLY
};

const OBSERVATION_ONLY: AgentSpec = AgentSpec {
    id: "",
    name: "",
    program: "",
    prompt: PromptMode::Positional,
    resume: ResumeSupport::None,
    chooses_session_id: false,
    status: StatusChannel::TerminalActivity,
    approval_relay: false,
    brand_icon: "",
};
