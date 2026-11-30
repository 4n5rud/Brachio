// Run: node --test scripts/check-advisory-exceptions.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./check-advisory-exceptions.mjs", import.meta.url));

function check(expires) {
  const folder = mkdtempSync(join(tmpdir(), "advisory-"));
  try {
    writeFileSync(join(folder, "deny.toml"), `ignore = [\n  "RUSTSEC-2000-0001", # expires ${expires}\n]\n`);
    return spawnSync(process.execPath, [SCRIPT], { cwd: folder, encoding: "utf8" });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test("a date that is not on the calendar is refused", () => {
  for (const date of ["2999-02-30", "2999-02-29", "2999-04-31", "2999-13-01"]) {
    const result = check(date);
    assert.equal(result.status, 1, date);
    assert.match(result.stderr, /is not a date/, date);
  }
});

test("a leap day and a future date pass", () => {
  for (const date of ["2996-02-29", "2999-12-31"]) assert.equal(check(date).status, 0, date);
});

test("an exception lasts through its expiry day and then fails", () => {
  assert.equal(check(new Date().toISOString().slice(0, 10)).status, 0);
  const expired = check("2000-01-01");
  assert.equal(expired.status, 1);
  assert.match(expired.stderr, /expired on 2000-01-01/);
});
