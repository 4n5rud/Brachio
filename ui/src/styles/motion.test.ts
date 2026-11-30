import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const motion = read("./motion.css");
const tokens = read("./tokens.css");
const designTokens = read("../../../docs/design-system/tokens.css");

const overlays = [".menu", ".menu-sub", ".popover", ".tooltip", ".scrim", ".modal"];

/** Selectors of one top-level block, e.g. every selector in the reduced-motion media query. */
function reducedBlock() {
  const start = motion.indexOf("@media (prefers-reduced-motion: reduce)");
  expect(start).toBeGreaterThan(-1);
  return motion.slice(start);
}

describe("overlay entrance motion", () => {
  it("animates every overlay on the way in", () => {
    const head = motion.slice(0, motion.indexOf("@media"));
    for (const selector of overlays) expect(head).toMatch(new RegExp(`${selector.replace(".", "\\.")} \\{\\n  animation: [a-z-]+ var\\(--duration-(base|slow)\\) var\\(--ease-out\\)`));
  });

  it("turns all of it off under prefers-reduced-motion: reduce", () => {
    const block = reducedBlock();
    for (const selector of overlays) expect(block).toContain(selector);
    expect(block).toMatch(/animation: none/);
  });

  it("moves only transform and opacity", () => {
    const frames = [...motion.matchAll(/@keyframes [\w-]+ \{[\s\S]*?\n\}/g)].map((match) => match[0]);
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) {
      const properties = [...frame.matchAll(/^\s{4}([a-z-]+):/gm)].map((match) => match[1]);
      expect(properties.every((property) => property === "opacity" || property === "transform")).toBe(true);
    }
  });

  it("defines the motion tokens in the app and in the design system", () => {
    for (const source of [tokens, designTokens]) {
      expect(source).toContain("--duration-base: 180ms");
      expect(source).toContain("--duration-slow: 240ms");
      expect(source).toMatch(/--ease-out: cubic-bezier/);
      expect(source).toMatch(/--ease-in: cubic-bezier/);
    }
  });
});
