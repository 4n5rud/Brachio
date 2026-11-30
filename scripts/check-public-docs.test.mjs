import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPublicDocs } from "./check-public-docs.mjs";

const download = (tag, asset) => `https://github.com/4n5rud/Brachio/releases/download/${tag}/${asset}`;

test("reports missing tracked files and skips paths marked skip-worktree", () => {
  const { problems } = checkPublicDocs({
    tracked: "H README.md\0H docs/missing.md\0S docs/sparse.md\0",
    read(file) {
      if (file === "README.md") return "Documentation";
      throw Object.assign(new Error("unavailable"), { code: "ENOENT" });
    },
  });
  assert.deepEqual(problems, ["docs/missing.md: could not read tracked file (ENOENT)"]);
});

test("validates exact release assets and caches each release lookup", () => {
  const calls = [];
  const releases = {
    "v1.0": { isDraft: false, assets: [{ name: "Brachio mac.dmg" }] },
    "v2.0": { isDraft: true, assets: [{ name: "app.exe" }] },
  };
  const text = [
    download("v1.0", "Brachio%20mac.dmg"),
    download("v1.0", "absent.exe"),
    download("v2.0", "app.exe"),
    download("v3.0", "app.exe"),
  ].join("\n");
  const { problems } = checkPublicDocs({
    tracked: "H README.md\0H docs/readme/README.ko.md\0",
    read: () => text,
    release(tag) {
      calls.push(tag);
      if (!releases[tag]) throw new Error("missing release");
      return releases[tag];
    },
  });
  assert.deepEqual(calls, ["v1.0", "v2.0", "v3.0"]);
  assert.equal(problems.length, 6);
  assert.match(problems.join("\n"), /README\.md:2: .*v1\.0.*absent\.exe/);
  assert.match(problems.join("\n"), /README\.ko\.md:3: .*v2\.0.*draft/);
  assert.match(problems.join("\n"), /README\.ko\.md:4: .*v3\.0.*could not verify/);
});
