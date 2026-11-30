// The stylesheet tests read CSS source text; vite returns an empty string for CSS imported with ?raw in vitest.
declare module "node:fs" {
  export function readFileSync(path: URL, encoding: "utf8"): string;
}
