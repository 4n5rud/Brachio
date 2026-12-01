# ApprovalBar

A request Brachio waits on before it goes ahead, docked under the task's terminal with the full request visible, so the person answers where the context is.

## Use
- Shown while a task waits on a lead's child task request, setup commands from `brachio.toml`, or a QA run. An agent's own tool permission prompts (Claude Code, Codex and the others) are answered in its terminal, never here.
- The head is a question: "Allow this request?", "Run setup commands?", "Run the QA command?". The muted end names who asks.
- The body shows the whole request in `terminal` style. It scrolls past 132px and never truncates. QA shows command, folder and commit as a key list.
- Actions: Allow once (primary, `↵`), Deny (ghost, `Esc`). The keys work while focus is inside the bar.
- Edge: 2px `color-status-blocked` on top. No full amber fill.
- Hint: one short sentence, such as "The agent waits until you answer." or "Nothing runs until you allow it."

## States
| State | Look |
|---|---|
| Pending | as shown |
| Sending | buttons disabled, Allow once shows the working arc |
| Closed without an answer here | the bar collapses; a notice says the agent stopped waiting |
| Another tab waits | a blocked Notice with "Open the tab awaiting approval" |
| Long request | wraps inside the block |

## Don't
- Don't use a modal. Several tasks can wait at once; each keeps its own bar.
- Don't hide the request behind "Show details".
