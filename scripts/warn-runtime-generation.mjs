// Warns on a release pull request when crates/brachio-runtime changed since the previous
// release tag and GENERATION did not. Never fails: .github/RELEASING.md leaves the call
// to a person. Run: node scripts/warn-runtime-generation.mjs [revision]
import { execFileSync } from "node:child_process";

const RUNTIME = "crates/brachio-runtime";
const CLIENT = "src-tauri/src/runtime_client.rs";
const head = process.argv[2] ?? "HEAD";

const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const warn = (message) => console.log(`::warning file=${CLIENT},title=Runtime generation::${message}`);

function generationAt(revision) {
  const match = /\bconst GENERATION: u32 = (\d+);/.exec(git("show", `${revision}:${CLIENT}`));
  if (!match) throw new Error(`no GENERATION constant in ${CLIENT} at ${revision}`);
  return Number(match[1]);
}

try {
  // A shallow clone can miss the previous tag or find an older one.
  if (git("rev-parse", "--is-shallow-repository") === "true") {
    throw new Error("the checkout is shallow; fetch the full history and tags");
  }
  // The revision itself may already carry the tag of this release.
  const tags = git("tag", "--list", "v[0-9]*", "--merged", head, "--no-contains", head);
  if (!tags) {
    console.log("No previous release tag; nothing to compare.");
  } else {
    const previous = git("describe", "--tags", "--abbrev=0", "--match", "v[0-9]*", `${head}^`);
    const changed = git("diff", "--name-only", previous, head, "--", RUNTIME);
    const before = generationAt(previous);
    const now = generationAt(head);
    if (changed && now <= before) {
      warn(
        `${RUNTIME} changed since ${previous} and GENERATION is still ${now}. ` +
          "Raise it, or say in the pull request why not (.github/RELEASING.md).",
      );
    } else {
      const runtime = changed ? "changed" : "did not change";
      console.log(`Since ${previous}: ${RUNTIME} ${runtime}, GENERATION ${before} -> ${now}.`);
    }
  }
} catch (error) {
  warn(`Could not check the runtime generation: ${error.message.split("\n")[0]}`);
}
