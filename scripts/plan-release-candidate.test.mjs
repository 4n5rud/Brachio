import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./plan-release-candidate.mjs", import.meta.url));

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "brachio-release-plan-"));
  t.after(() => rmSync(cwd, { recursive: true }));
  const run = (file, args) => execFileSync(file, args, { cwd, encoding: "utf8", stdio: "pipe" });
  const git = (...args) => run("git", args);
  git("init", "--initial-branch=main");
  git("config", "user.name", "Release Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "commit.gpgsign", "false");
  mkdirSync(join(cwd, "ui"));
  const versionFiles = (cargo, ui = cargo) => {
    writeFileSync(join(cwd, "Cargo.toml"), `[workspace.package]\nversion = "${cargo}"\n`);
    writeFileSync(join(cwd, "ui/package.json"), JSON.stringify({ version: ui }));
    git("add", "Cargo.toml", "ui/package.json");
  };
  const commit = (...message) => git("commit", "--allow-empty", ...message.flatMap((line) => ["-m", line]));
  versionFiles("0.2.0-rc.6");
  commit("chore: release 0.2.0-rc.6");
  git("tag", "v0.2.0-rc.6");
  return { commit, versionFiles, plan: () => JSON.parse(run(process.execPath, [script])) };
}

test("proposes the next RC from merge titles and direct feature commits", (t) => {
  const { commit, plan } = fixture(t);
  commit("docs: update instructions");
  commit("Merge pull request #42 from example/fix", "fix(runtime): preserve the last frame");
  commit("feat: add keyboard navigation");
  assert.deepEqual(plan(), {
    previous: "v0.2.0-rc.6",
    next: "0.2.0-rc.7",
    changes: ["fix(runtime): preserve the last frame", "feat: add keyboard navigation"],
  });
});

test("maintenance-only changes do not produce a candidate", (t) => {
  const { commit, plan } = fixture(t);
  commit("test: cover starting the runtime");
  assert.deepEqual(plan(), { previous: "v0.2.0-rc.6", next: null, changes: [] });
});

test("refuses to plan on top of an untagged or inconsistent bump", (t) => {
  const { commit, plan, versionFiles } = fixture(t);
  versionFiles("0.2.0-rc.7");
  commit("chore: release 0.2.0-rc.7");
  assert.throws(plan, /has no release tag/i);
  versionFiles("0.2.0-rc.7", "0.2.0-rc.8");
  commit("chore: inconsistent fixture");
  assert.throws(plan, /version files disagree/i);
});
