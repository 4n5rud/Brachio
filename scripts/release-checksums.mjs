// Usage: node scripts/release-checksums.mjs VERSION DIRECTORY
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

async function manifest(version, directory) {
  if (!/^\d+\.\d+\.\d+(?:-rc\.\d+)?$/.test(version ?? "") || !directory) {
    throw new Error("Expected a release version and installer directory.");
  }
  const files = await readdir(directory);
  const prefix = `Brachio_${version}_`;
  const required = [`${prefix}aarch64.dmg`, `${prefix}x64-setup.exe`];
  if (!version.includes("-rc.")) {
    const msi = files.filter((name) =>
      name.startsWith(`${prefix}x64_`) && /^[\w.-]+\.msi$/.test(name),
    );
    if (msi.length === 0) throw new Error("Missing installer for Windows MSI.");
    required.push(...msi);
  }
  for (const name of required) {
    if (!files.includes(name)) throw new Error(`Missing installer: ${name}`);
    const stat = await lstat(join(directory, name));
    if (!stat.isFile()) throw new Error(`Expected a regular installer file: ${name}`);
    if (stat.size === 0) throw new Error(`Empty installer: ${name}`);
  }
  const lines = [];
  for (const name of required.sort()) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(join(directory, name))) hash.update(chunk);
    lines.push(`${hash.digest("hex")}  ${name}`);
  }
  return lines.join("\n");
}

try {
  console.log(await manifest(process.argv[2], process.argv[3]));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
