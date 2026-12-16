import { expect, test } from "vitest";
import { defaultAgent } from "./default-agent";

test("prefers Claude Code when it is installed", () => {
  expect(defaultAgent(["codex", "claude_code"])).toBe("claude");
});

test("falls back to the first installed agent of the catalog", () => {
  expect(defaultAgent(["opencode", "codex"])).toBe("codex");
});

test("keeps Claude Code while nothing is known or installed", () => {
  expect(defaultAgent(undefined)).toBe("claude");
  expect(defaultAgent([])).toBe("claude");
});
