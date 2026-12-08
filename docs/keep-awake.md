# Keeping the computer awake

"Keep the computer awake" in Settings stops the computer from sleeping while an agent works. It is off by default. This page describes when Brachio takes and releases the hold, what happens to agents that keep running without the app, and how the behavior was checked on each platform.

## What is held

| System | What Brachio asks for |
| --- | --- |
| macOS | Two power assertions, `PreventUserIdleSystemSleep` and `PreventSystemSleep`, named "An agent is working" |
| Windows | A power request for the system and against idle sleep |
| Linux | The logind idle and sleep inhibitors over D-Bus. Linux is not a shipped desktop target; only the crate is tested there |

The setting is shown only when a test hold succeeds on the machine. When the system refuses, the setting shows the reason instead.

## When the hold is taken and released

The app process holds the computer awake when all of these are true:

- the setting is on,
- the system accepted a test hold, and
- at least one agent whose terminal has been opened since the app started is working.

An agent whose terminal was just opened counts as working until its first report, so the computer does not sleep while it starts. A task not opened since the app started does not count. If its agent is still working in the runtime, the hold starts only once the task is opened.

When no agent is working, the hold is released. Asking for the hold again while it is held, or releasing it twice, does nothing, so the system never sees more than one hold from Brachio.

If the system refuses the hold, Brachio shows "Could not keep the computer awake." and holds nothing. A failure to release is not shown, because the hold ends with the app process anyway.

## App exit and detached agents

The hold belongs to the app process. When the app exits, normally or because it was killed, the operating system drops the hold.

Agents keep running in the terminal runtime after the app exits. They do not hold the computer awake: while only the runtime is left, the computer may sleep, and a sleeping computer pauses those agents. When the app starts again and reattaches to a working agent, it takes the hold again.

## Platform smoke checks

The crate tests in `crates/brachio-power` and `src-tauri/src/keep_awake.rs` check the hold with a stand-in for the system call, and `ui/src/App.keep-awake.test.tsx` checks the app's decision with fake agent states. The checks below were run against the real system.

### macOS

Run on macOS 26.6, Apple silicon, December 2026, with a debug build of commit `261bd17`.

| Case | Result |
| --- | --- |
| Native binding: hold, repeat, release, process ends while holding | Both assertions appear once, a repeat adds none, release and process exit remove both |
| Agent starts working | Both assertions appear within about 3 seconds |
| Agent goes idle (no other open task) | Both assertions disappear within about 4 seconds |
| Agent works again after idle | Both assertions appear again |
| Setting off, agent working | No assertion |
| App exits while holding (SIGTERM, then SIGKILL in a second run) | Both assertions disappear; the agent keeps running in the runtime, with no assertion |
| App restarts while the agent still works | The app reattaches and takes the hold again |
| An idle agent in the open task, and another task not opened since start | Both assertions stayed for over 2 minutes with no agent working. Fixed after this run (#894); the fix is covered by the app test and was not run against the real app |
| Two agents working at once | Not run against the real app (see below); covered by the app test |
| System refuses the hold | Not run: the refusal could not be caused on macOS; covered by the crate and app tests |

How it was run, so it can be repeated:

1. Build the runtime and helper (`cargo build -p brachio-runtime -p brachio-cli`), then the app with the frontend embedded and another identifier, and the window hidden so it does not take focus:

   ```sh
   pnpm --dir ui build
   TAURI_CONFIG='{"identifier":"dev.brachio.smoke","app":{"windows":[{"title":"Brachio smoke","width":1280,"height":800,"visible":false,"focus":false}]}}' \
     cargo build -p brachio-app --features tauri/custom-protocol
   ```

   The app also calls `activateIgnoringOtherApps` at launch, which can bring it in front of the app you are using. For the run above, `.activate_ignoring_other_apps(false)` was added to the builder in `src-tauri/src/lib.rs` for the local build only.
2. Put `brachio-app`, `brachio-runtime` and `brachio` in `Smoke.app/Contents/MacOS/` with an `Info.plist` that sets `CFBundleIdentifier` to the same identifier, `CFBundleExecutable` to `brachio-app` and `LSUIElement` to true. Without a bundle, WebKit keeps local storage under the executable name, which another build can share.
3. Make an empty home folder. Put a stand-in agent named `claude` in its `.local/bin`, and add that folder to `PATH` in its `.zshrc`. The stand-in answers `--version`, then loops: it reads a control file named after `BRACHIO_TERMINAL_KEY` and prints `ESC ] 7501;state=working ESC \` or `state=idle` when the file changes.
4. Start `Smoke.app/Contents/MacOS/brachio-app` once with `env -i`, `HOME` set to the empty folder, `SHELL=/bin/zsh`, a short `PATH` that starts with the stand-in's folder, and its own `BRACHIO_RUNTIME_ENDPOINT`. Stop it. This creates the database and the local storage.
5. With the app stopped, add a project and tasks to `brachio.db` in `$HOME/Library/Application Support/<identifier>/` (tables `repos` and `tasks`, `agent_kind` `claude_code`, `worktree_path` a Git worktree). In `~/Library/WebKit/<identifier>/WebsiteData/Default/*/*/LocalStorage/localstorage.sqlite3`, set `brachio.keepAwake` to `true`, `brachio.repo` to the project ID and `brachio.task.<project ID>` to the task ID. Values are UTF-16LE.
6. Start the app the same way. It opens the selected task and starts the stand-in. Change the control file and read `pmset -g assertions | grep "pid <app pid>("` after each change.
7. Stop the app, the runtime and the stand-ins, and delete `~/Library/WebKit/<identifier>` and `~/Library/Caches/<identifier>`.

The window only attaches the terminals of tasks opened in it since the app started, and only the opened task's first agent tab starts by itself. Two agents working at once, and turning the setting on or off while the app runs, need the window. They were not run this way.

### Windows

Not run yet. To check, with a working agent in an open task and the setting on, run `powercfg /requests` in an administrator terminal: `brachio-app.exe` should be listed with the reason "An agent is working". It should disappear when the agent goes idle, when the setting is turned off, and when the app exits or is ended in Task Manager.
