//! What Brachio knows about each supported agent, in one table.

/// How Brachio learns what an agent is doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StatusChannel {
    /// Session-scoped hooks the app installs for the agent.
    Hooks,
    /// The agent reports itself with OSC 7501 on its terminal stream.
    Osc7501,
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

/// One supported agent.
#[derive(Debug, PartialEq, Eq)]
pub struct AgentSpec {
    /// Stored in the database and sent to the window.
    pub id: &'static str,
    /// Shown to the user.
    pub name: &'static str,
    /// Executable looked up on `PATH`.
    pub program: &'static str,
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
    /// Whether the first prompt can be passed as the one positional argument. When it cannot, the
    /// agent starts empty and the prompt is typed into its terminal.
    pub prompt_argument: bool,
}

pub const CLAUDE_CODE: AgentSpec = AgentSpec {
    id: "claude_code",
    name: "Claude Code",
    program: "claude",
    resume: ResumeSupport::Flag("--resume"),
    chooses_session_id: true,
    status: StatusChannel::Hooks,
    approval_relay: true,
    brand_icon: "claude",
    prompt_argument: true,
};

pub const CODEX: AgentSpec = AgentSpec {
    id: "codex",
    name: "Codex",
    program: "codex",
    resume: ResumeSupport::Subcommand("resume"),
    chooses_session_id: false,
    status: StatusChannel::Osc7501,
    approval_relay: false,
    brand_icon: "codex",
    prompt_argument: true,
};

pub const GROK: AgentSpec = AgentSpec {
    id: "grok",
    name: "Grok",
    program: "grok",
    resume: ResumeSupport::None,
    chooses_session_id: false,
    status: StatusChannel::Osc7501,
    approval_relay: false,
    brand_icon: "grok",
    prompt_argument: true,
};

pub const GEMINI: AgentSpec = AgentSpec {
    id: "gemini",
    name: "Gemini",
    program: "gemini",
    resume: ResumeSupport::None,
    chooses_session_id: false,
    status: StatusChannel::None,
    approval_relay: false,
    brand_icon: "gemini",
    prompt_argument: true,
};

pub const OPENCODE: AgentSpec = AgentSpec {
    id: "opencode",
    name: "OpenCode",
    program: "opencode",
    resume: ResumeSupport::None,
    chooses_session_id: false,
    status: StatusChannel::None,
    approval_relay: false,
    brand_icon: "opencode",
    prompt_argument: false,
};

pub const CURSOR: AgentSpec = AgentSpec {
    id: "cursor",
    name: "Cursor",
    program: "agent",
    resume: ResumeSupport::None,
    chooses_session_id: false,
    status: StatusChannel::None,
    approval_relay: false,
    brand_icon: "cursor",
    prompt_argument: true,
};

pub const COPILOT: AgentSpec = AgentSpec {
    id: "copilot",
    name: "Copilot",
    program: "copilot",
    resume: ResumeSupport::None,
    chooses_session_id: false,
    status: StatusChannel::None,
    approval_relay: false,
    brand_icon: "copilot",
    prompt_argument: false,
};
