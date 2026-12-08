// Read-only release planning. Run against a full checkout of main.
import { execFileSync } from "node:child_process";

const git = (...args) => execFileSync("git", args, {
  encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
}).trim();

function plan() {
  if (git("rev-parse", "--is-shallow-repository") === "true") {
    throw new Error("Fetch the full Git history and release tags before planning a candidate.");
  }
  const cargo = git("show", "HEAD:Cargo.toml");
  const workspace = /^\[workspace\.package\]\s*\n([^[]*)/m.exec(cargo)?.[1];
  const version = /^version\s*=\s*"([^"]+)"/m.exec(workspace ?? "")?.[1];
  const uiVersion = JSON.parse(git("show", "HEAD:ui/package.json")).version;
  if (!version || version !== uiVersion) throw new Error("The version files disagree.");

  const current = /^(\d+\.\d+\.\d+)-rc\.(\d+)$/.exec(version);
  if (!current) throw new Error("Start a new release series in a version PR before planning its next RC.");
  const previous = `v${version}`;
  try {
    git("describe", "--first-parent", "--tags", "--abbrev=0", "--match", previous, "HEAD");
  } catch {
    throw new Error(`Version ${version} has no release tag on this branch.`);
  }

  const changes = git("log", "--first-parent", "--reverse", "--format=%B%x00", `${previous}..HEAD`)
    .split("\0")
    .map((message) => {
      const [subject, ...body] = message.trim().split("\n");
      return subject.startsWith("Merge pull request #") ? body.find((line) => line.trim()) ?? "" : subject;
    })
    .filter((title) => /^(feat|fix|perf)(\([^)]*\))?!?:\s+/.test(title));

  return {
    previous,
    next: changes.length === 0 ? null : `${current[1]}-rc.${BigInt(current[2]) + 1n}`,
    changes,
  };
}

try {
  console.log(JSON.stringify(plan(), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
