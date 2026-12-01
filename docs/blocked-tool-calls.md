# Blocked tool calls

Status: implemented for Claude Code tasks.

Brachio adds a `PreToolUse` hook to the Claude Code sessions it starts. The hook refuses a short, fixed set of tool calls that read or change the files where credentials live. It is a guard against clear mistakes, not a sandbox, and it does not replace the agent's own permission prompt: every call it does not refuse goes through the agent's usual permission flow in its terminal, unchanged.

The list below is the same as the one in `crates/brachio-agent/src/dangerous.rs`. Change both together.

## What is blocked

Paths are compared after `~`, `$HOME`, `${HOME}` and absolute spellings are resolved, `.` and `..` are removed, and case is ignored.

| Credential | Path under the home folder |
|---|---|
| SSH private keys | `.ssh/id_*`, except names ending in `.pub` |
| AWS credentials | `.aws/credentials` |
| Google Cloud credentials | `.config/gcloud/credentials.db`, `access_tokens.db`, `application_default_credentials.json`, and `legacy_credentials/` |
| Docker registry login | `.docker/config.json` |
| Login files for tools | `.netrc`, `.npmrc`, `.pypirc` |
| Kubernetes config | `.kube/config` |
| GnuPG keys | `.gnupg/` |
| macOS keychain files | `Library/Keychains/` |
| Codex and Claude Code logins | `.codex/auth.json`, `.claude/.credentials.json` |

It also blocks `security dump-keychain`, and `security find-generic-password` or `find-internet-password` with `-w` or `-g`, which print the secret.

## Which calls are looked at

- File tools (`Read`, `Grep`, `Glob`, `LS`, `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `NotebookRead`): the `file_path`, `path` and `notebook_path` arguments, and the `pattern` of `Glob`.
- `Bash`: the command is split into words, and each word is read as a path. The whole shell language is not analysed, so a command that builds the path another way is not caught. A command that only mentions one of these paths, such as `echo ~/.npmrc`, is blocked too.

Relative paths are not resolved, and project files such as `.env` are not on the list, because a task can need them.

## What the agent and the user see

- The agent gets the tool call refused with a reason that names what it touched and tells it to ask the user.
- The user is not asked. The task's Activity history shows a line "blocked credential access" with the tool and the reason, under the label used for calls refused by project rules.

## Failure behavior

The hook fails open. If the input has another shape, the home folder is unknown, a path cannot be resolved, or the app is not running, the hook prints nothing and the call continues as before. When a call is refused, the refusal stands even if the app cannot be told. There is no setting to turn the hook off.
