# Releasing Brachio

Maintainers only. Contributors never change the version in a feature pull request.

## One-time setup

Do this once per repository, not per release.

- Turn on private vulnerability reporting (Settings, Code security) so [`SECURITY.md`](./SECURITY.md) works.
- Make sure Actions can create releases (Settings, Actions, Workflow permissions).

## Versions and policy

One version, in two files that must match: `[workspace.package] version` in `Cargo.toml` and `version` in `ui/package.json`. CI fails when they differ.

- Pre-alpha (current): versions are `0.x`. The app is unsigned, has no automatic update, and may change anything between releases. Only the latest release is supported.
- Release candidate: `0.2.0-rc.1`, `0.2.0-rc.2`, and so on. Published as a pre-release, for testing a build on real machines before a stable release. Windows release candidates ship only the setup `.exe`, because MSI does not accept a version like `0.2.0-rc.1`.
- Stable: `0.2.0`. Before 1.0, a new feature raises the minor number and a fix raises the patch number. The version must be higher than the last stable release. A release is called stable only after its release candidate was installed and checked on each platform.

## Per-release steps

For an existing RC series, run **Actions → Plan a release candidate** or `node scripts/plan-release-candidate.mjs` on a full checkout of `main`. The report proposes the next candidate when a feature, fix, or performance change landed after the current tag. Select **Open the candidate version pull request** to let the workflow prepare the version files and open the PR. This requires the repository Actions setting that allows GitHub Actions to create pull requests. A maintainer can approve the new PR’s CI workflows if GitHub asks. With that setting off, run `node scripts/prepare-release-candidate.mjs` on a clean checkout of `main` and open the version PR using the steps below.

1. Open a pull request titled `chore: release 0.2.0-rc.1` that changes only the two version files (and the `brachio-*` entries of `Cargo.lock`, which `cargo update --workspace` rewrites). Merge it.
2. For a same-repository RC pull request, the Release workflow tags the merge commit on `main`. For a stable release, or when tagging an RC manually, tag the version merge commit and push the tag:

   ```sh
   git switch main && git pull
   git tag v0.2.0 <version-merge-commit>
   git push origin v0.2.0
   ```

3. The **Release** workflow checks that the tag matches both version files and is on `main`, drafts a GitHub release with generated notes, builds the Windows and macOS installers and attaches them. After attaching checksums, it installs and starts the packaged app on both GitHub runners.
4. Open the draft. Read the notes and verify the build on a real Windows PC and Mac, including whether closing the window leaves a shell running. Before publishing, compare the installer sizes and dependency counts with the last release and write both in the draft, for example "Windows setup 8.81 MiB (+0.05), macOS disk image 10.06 MiB (+0.06)" and the same for each crate and package count. Take the sizes from `gh release view <tag> --json assets` for the draft and for the last release, and the counts from `node scripts/size-baseline.mjs` at the tagged commit, with the last release's figures in [`docs/memory-benchmark.md`](../docs/memory-benchmark.md#size-and-dependency-baseline). A jump without a matching change in the notes needs an explanation before you publish. For a candidate, run **Actions → Publish checked release candidate** from `main`. Enter the tag and the numeric ID from the successful Release run URL, and confirm the review. The workflow checks that both installer smoke jobs passed for the same assets and tag commit, then publishes the draft as a pre-release. Publish stable releases manually. A draft that should not ship is deleted together with its tag. After you publish, add the new figures to that table in a small pull request. The READMEs link to the releases page, so a release does not change them.

## Release notes

GitHub writes them from the pull requests merged since the previous release (for a stable release, since the previous stable one). Each entry is the pull request title with its author, and first-time contributors are listed separately. That is why pull request titles are written for users, and why the title prefix matters: `labels.yml` turns `feat:`, `fix:`, `perf:`, `docs:` and `ci:`/`chore:`/`refactor:` into the labels that [`release.yml`](./release.yml) groups into New, Fixes, Performance, Documentation and Maintenance. Add the label `skip-release-notes` to leave a pull request out. The Release workflow warns when the draft has an **Other changes** section. Review the pull request titles and release labels before publishing.

## When the terminal runtime changed

`brachio-runtime` keeps agents alive across app restarts, so after an update an old runtime may still be running with the user's agents in it. If a release contains a fix that lives in the runtime, raise `GENERATION` in `src-tauri/src/runtime_client.rs`. The updated app then starts a new runtime beside the old one, which is told to take no new terminals and ends when its last agent does; agents in it stay reachable, and every new terminal uses the new runtime. Without raising it the old runtime keeps serving, fixes and all, until the user stops their agents.

## Keep-awake smoke check

Automated checks cover the keep-awake decision for mock agent status changes, overlapping tasks,
the setting being disabled, and acquisition failure. Rust tests exercise the fake hold and its
release when the last owner is dropped. They do not exercise the real window or prove that the
operating system removed a native power request; use the platform smoke check below for that.

Use two disposable tasks and test agents that can enter and leave the working state. Enable **Keep awake** in Settings and check the operating system's power requests with `pmset -g assertions` on macOS or `powercfg /requests` on Windows.

1. Start one agent and confirm the operating system lists a Brachio hold.
2. Start the second agent. Stop the first and confirm the hold persists. Stop the second and confirm it clears.
3. Start an agent with the setting disabled and confirm the hold stays clear. Enable and disable the setting during the same turn and check that the hold follows it.
4. With a hold active, quit the desktop app and choose to keep the agents running. The operating system should release the app's hold even while the terminal runtime and detached agents continue.
5. With a test build that makes acquisition return an error, start an agent with the setting enabled. Confirm the app reports the failure and the operating system lists no Brachio hold.

Only the desktop app holds the computer awake. Once the app has quit, agents kept running in `brachio-runtime` hold nothing, so the computer may sleep while they work; step 4 checks that the hold is gone after the quit.

Record the result on each supported desktop platform. These checks do not require the machine to enter sleep.

## What a release does not do yet

- The installers are not signed. Windows shows SmartScreen and macOS asks the user to allow the app. Say so in the draft until signing is set up.
- The release build bundles `brachio-runtime` and the `brachio` helper next to the app (`tauri.release.conf.json` lists them as `externalBin`, and `scripts/stage-sidecars.mjs` builds them before the bundle). On Windows the bundle also carries the newer ConPTY (`conpty.dll` and `OpenConsole.exe` from Microsoft's NuGet package, pinned by hash in `scripts/stage-sidecars.mjs` and listed in `tauri.release.windows.conf.json`), because the ConPTY built into Windows answers terminal queries itself and agents then never report their status. Before a release, check on each platform that both files sit beside the installed app, and that closing the window leaves a shell running. The packaged runtime passed a PTY smoke test on an Apple silicon Mac for [0.2.0-rc.7](https://github.com/4n5rud/Brachio/releases/tag/v0.2.0-rc.7). The README describes macOS support as experimental. Remove that label only after the checks above pass on macOS.
- The macOS build is for Apple silicon only.
- There is no automatic update.
