import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./release-checksums.mjs", import.meta.url));
const digest = "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881";

function fixture(t, version) {
  const directory = mkdtempSync(join(tmpdir(), "brachio-release-checksums-"));
  t.after(() => rmSync(directory, { recursive: true }));
  return {
    write: (suffix, data = "x") => writeFileSync(join(directory, `Brachio_${version}_${suffix}`), data),
    manifest: () => execFileSync(process.execPath, [script, version, directory], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    }),
  };
}

test("a candidate needs a nonempty installer for each published platform", (t) => {
  const files = fixture(t, "0.2.0-rc.6");
  files.write("aarch64.dmg");
  assert.throws(files.manifest, /missing installer.*x64-setup\.exe/i);
  files.write("x64-setup.exe", "");
  assert.throws(files.manifest, /empty installer.*x64-setup\.exe/i);
  files.write("x64-setup.exe");
  assert.equal(files.manifest(), [
    `${digest}  Brachio_0.2.0-rc.6_aarch64.dmg`,
    `${digest}  Brachio_0.2.0-rc.6_x64-setup.exe`,
    "",
  ].join("\n"));
});

test("a stable release also needs its Windows MSI", (t) => {
  const files = fixture(t, "0.2.0");
  files.write("aarch64.dmg");
  files.write("x64-setup.exe");
  assert.throws(files.manifest, /missing installer.*MSI/i);
  files.write("x64_en-US.msi");
  assert.match(files.manifest(), /Brachio_0\.2\.0_x64_en-US\.msi/);
});
