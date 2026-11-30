import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPublicDocs } from "./check-public-docs.mjs";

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

test("refuses README links that point at one release", () => {
  const base = "https://github.com/4n5rud/Brachio/releases";
  const text = [base, `${base}/download/v1.0/app.exe`, `${base}/latest`, `${base}/tag/v1.0`].join("\n");
  const { problems } = checkPublicDocs({
    tracked: "H docs/readme/README.ko.md\0H docs/notes.md\0",
    read: () => text,
  });
  assert.deepEqual(
    problems,
    [2, 3, 4].map((line) => `docs/readme/README.ko.md:${line}: link to the releases page, not to one release`),
  );
});
