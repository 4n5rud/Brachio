// Prepare the three files allowed in a candidate version PR.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const paths = ["Cargo.toml", "ui/package.json", "Cargo.lock"];
const run = (command, args) => execFileSync(command, args, { encoding: "utf8" }).trim();
const planner = fileURLToPath(new URL("./plan-release-candidate.mjs", import.meta.url));

function bumpLockfile(lock, previous, next) {
  return lock.replace(
    /(\[\[package\]\]\r?\nname = "brachio-[^"]+"\r?\nversion = ")([^"]+)(")/g,
    (entry, prefix, version, suffix) => version === previous ? prefix + next + suffix : entry,
  );
}

function prepare() {
  if (run("git", ["status", "--porcelain", "--", ...paths])) {
    throw new Error("The release version files must start clean.");
  }
  const { previous, next } = JSON.parse(run(process.execPath, [planner]));
  if (!next) return;
  const current = previous.slice(1);
  const [cargo, ui, lock] = paths.map((path) => readFileSync(path, "utf8"));
  const nextCargo = cargo.replace(
    /(\[workspace\.package\][^[]*?^version\s*=\s*")([^"]+)(")/m,
    (entry, prefix, version, suffix) => version === current ? prefix + next + suffix : entry,
  );
  const nextUi = ui.replace(
    /(^\s*"version"\s*:\s*")([^"]+)(")/m,
    (entry, prefix, version, suffix) => version === current ? prefix + next + suffix : entry,
  );
  const nextLock = bumpLockfile(lock, current, next);
  if (nextCargo === cargo || nextUi === ui || nextLock === lock) {
    throw new Error("Could not update all three release version files.");
  }
  const originals = [cargo, ui, lock];
  try {
    writeFileSync(paths[0], nextCargo);
    writeFileSync(paths[1], nextUi);
    run("cargo", ["update", "--workspace"]);
    if (readFileSync(paths[2], "utf8") !== nextLock) {
      throw new Error("Cargo changed more than the Brachio workspace package versions.");
    }
    run("cargo", ["metadata", "--locked", "--no-deps", "--format-version", "1"]);
  } catch (error) {
    for (const [i, contents] of originals.entries()) writeFileSync(paths[i], contents);
    throw error;
  }
  console.log(next);
}

try {
  prepare();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
