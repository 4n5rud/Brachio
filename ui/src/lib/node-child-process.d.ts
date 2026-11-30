// The app has no Node types; only the shell test uses this.
declare module "node:child_process" {
  export function spawnSync(command: string, args: string[], options: { input: string; encoding: "utf8" }): { stdout: string };
}
