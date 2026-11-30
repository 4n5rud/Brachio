import { invoke } from "@tauri-apps/api/core";

// Not `/releases/latest`: it skips pre-releases and answers 404 until a stable release exists.
const ENDPOINT = "https://api.github.com/repos/4n5rud/Brachio/releases?per_page=100";
const VERSION = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9a-zA-Z.-]+))?(?:\+[0-9a-zA-Z.-]+)?$/;
const NUMBER = /^\d+$/;

const order = <T extends bigint | string>(a: T, b: T) => (a > b ? 1 : a < b ? -1 : 0);

/** Semantic Versioning precedence of two `VERSION` matches. */
function compareVersions(a: RegExpExecArray, b: RegExpExecArray): number {
  for (const index of [1, 2, 3]) {
    const core = order(BigInt(a[index] ?? ""), BigInt(b[index] ?? ""));
    if (core) return core;
  }
  // A final version beats its release candidates.
  if (!a[4] || !b[4]) return a[4] ? -1 : b[4] ? 1 : 0;
  const left = a[4].split(".");
  const right = b[4].split(".");
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const x = left[index] ?? "";
    const y = right[index] ?? "";
    const xNumber = NUMBER.test(x);
    const yNumber = NUMBER.test(y);
    // Numbers compare by value and rank below words.
    const part = xNumber && yNumber ? order(BigInt(x), BigInt(y)) : xNumber !== yNumber ? (xNumber ? -1 : 1) : order(x, y);
    if (part) return part;
  }
  return Math.sign(left.length - right.length);
}

/** The highest published version above `installed`; a stable build gets pre-releases only while no stable release exists. */
export function newerRelease(installed: string, releases: unknown): string | null {
  if (!Array.isArray(releases)) throw new Error("Release check returned an unexpected response.");
  const current = VERSION.exec(installed);
  if (!current) return null;
  const published = releases.flatMap((release) => {
    if (release?.draft !== false || typeof release.tag_name !== "string") return [];
    const version = VERSION.exec(release.tag_name);
    return version ? [{ version, stable: release.prerelease === false && !version[4] }] : [];
  });
  const stableOnly = !current[4] && published.some((release) => release.stable);
  let best = current;
  for (const { version, stable } of published) {
    if ((stable || !stableOnly) && compareVersions(version, best) > 0) best = version;
  }
  if (best === current) return null;
  const core = best.slice(1, 4).join(".");
  return best[4] ? `${core}-${best[4]}` : core;
}

export async function checkForRelease(): Promise<string | null> {
  const installed = await invoke<string>("app_version");
  const response = await fetch(ENDPOINT, {
    headers: { Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Release check failed (${response.status}).`);
  return newerRelease(installed, await response.json());
}

export const openRelease = () => invoke<void>("open_update_release");
