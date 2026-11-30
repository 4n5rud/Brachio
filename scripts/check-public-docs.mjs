// Checks tracked files for content that should not ship in a public repository:
// machine-local paths in documents, notes from private tooling, and README download
// links to releases that are not published. Run: node scripts/check-public-docs.mjs [--links]
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const TEXT = /\.(md|html|json|toml|ya?ml|txt|ts|tsx|js|mjs|rs|css)$/i;
const SKIP = /(^|\/)(node_modules|target|dist)\/|pnpm-lock\.yaml$|Cargo\.lock$|^scripts\/check-public-docs\.mjs$/;
// Path rules apply to documents only; code and tests use made-up names on purpose.
const DOC = /\.(md|html|toml|ya?ml|txt)$/i;
// Extra private terms (names, handles, folders) come from the environment so they never land in the repo.
const privateTerms = (process.env.BRACHIO_PRIVATE_TERMS ?? "")
  .split(",")
  .map((term) => term.trim())
  .filter(Boolean);
const escape = (term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const rules = [
  { name: "machine-local Windows user path", docsOnly: true, re: /[A-Za-z]:[\\/]+Users[\\/]+(?!you\b|runneradmin\b|<)[^\\/\s"'`)]+/ },
  { name: "machine-local macOS/Linux home path", docsOnly: true, re: /\/(Users|home)\/(?!you\b|runner\b|<|\$)[A-Za-z0-9._-]+\// },
  { name: "personal workspace folder", re: /[A-Za-z]:[\\/]+WorkSpace[\\/]/i },
  { name: "notes vault path", re: /obsidian[\\/]+vault/i },
  { name: "competitor parity wording", re: /parity list/i },
  { name: "private guideline name", re: /\b(myWorkFlow|unslop-ui)\b/ },
  { name: "design tool artifact command or id", re: /upload_asset|claude\.ai\/(code\/)?artifact/i },
  ...privateTerms.map((term) => ({ name: "private term", re: new RegExp(escape(term), "i") })),
];

const README = /^(?:README\.md|docs\/readme\/README\.[\w-]+\.md)$/;
const DOWNLOAD = /releases\/download\/(v[\w.-]+)\/([^\s<>()\]"'#?]+)/g;

export function checkPublicDocs({ tracked, read, release }) {
  // Git marks sparse-checkout and manually excluded paths with S (skip-worktree).
  const files = tracked.split("\0")
    .filter((entry) => entry && !entry.startsWith("S "))
    .map((entry) => entry.slice(2))
    .filter((file) => TEXT.test(file) && !SKIP.test(file));

  const problems = [];
  const releases = new Map();
  for (const file of files) {
    let text;
    try {
      text = read(file);
    } catch (error) {
      const code = error.code ?? "read failed";
      problems.push(`${file}: could not read tracked file (${code})`);
      continue;
    }
    const checkDownloads = release && README.test(file);
    text.split(/\r?\n/).forEach((line, index) => {
      const location = `${file}:${index + 1}`;
      for (const rule of rules) {
        if (rule.docsOnly && !DOC.test(file)) continue;
        if (rule.re.test(line)) problems.push(`${location}: ${rule.name}`);
      }
      if (!checkDownloads) return;
      for (const [, tag, encodedAsset] of line.matchAll(DOWNLOAD)) {
        if (!releases.has(tag)) {
          try {
            releases.set(tag, release(tag));
          } catch {
            releases.set(tag, null);
          }
        }
        const result = releases.get(tag);
        if (!result) {
          problems.push(`${location}: release ${tag}: could not verify that it exists`);
          continue;
        }
        if (result.isDraft) {
          problems.push(`${location}: release ${tag} is still a draft`);
          continue;
        }
        let asset;
        try {
          asset = decodeURIComponent(encodedAsset);
        } catch {
          problems.push(`${location}: release ${tag} has an invalid asset URL`);
          continue;
        }
        if (!result.assets.some(({ name }) => name === asset)) {
          problems.push(`${location}: release ${tag} is missing asset ${JSON.stringify(asset)}`);
        }
      }
    });
  }
  return { count: files.length, problems };
}

function readRelease(tag) {
  const result = JSON.parse(execFileSync("gh", ["release", "view", tag, "--json", "isDraft,assets"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }));
  if (typeof result.isDraft !== "boolean" || !Array.isArray(result.assets)) {
    throw new Error("invalid release response");
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { count, problems } = checkPublicDocs({
    tracked: execFileSync("git", ["ls-files", "-t", "-z"], { encoding: "utf8" }),
    read: (file) => readFileSync(file, "utf8"),
    release: process.argv.includes("--links") ? readRelease : undefined,
  });
  if (problems.length) {
    console.error(problems.join("\n"));
    console.error(`\n${problems.length} problem(s). See .github/CONTRIBUTING.md, "Public documents".`);
    process.exitCode = 1;
  } else {
    console.log(`Public document check passed (${count} files).`);
  }
}
