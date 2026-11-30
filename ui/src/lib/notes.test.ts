import { expect, test } from "vitest";
import { linksTo, noteFileName, noteMatches } from "./notes";

test("resolves exact note titles including ambiguous names and qualified paths", () => {
  const notes = ["docs/Plan.md", "drafts/plan.markdown", "README.md", "Plan.txt"];
  expect(noteMatches(notes, "PLAN")).toEqual(["docs/Plan.md", "drafts/plan.markdown"]);
  expect(noteMatches(notes, "docs/plan")).toEqual(["docs/Plan.md"]);
  expect(noteFileName(" Summary ")).toBe("Summary.md");
  expect(noteFileName("Summary.MDX")).toBe("Summary.MDX");
});

test("indexes navigable links and ignores code and ambiguous wiki links", () => {
  const target = "docs/Plan.md";
  const paths = [target, "drafts/plan.md"];
  expect(linksTo("[Plan](../docs/Plan.md#dates)", "drafts/readme.md", target, paths)).toBe(true);
  expect(linksTo("[[docs/Plan]]", "drafts/readme.md", target, paths)).toBe(true);
  expect(linksTo("[[Plan]]", "drafts/readme.md", target, paths)).toBe(false);
  expect(linksTo("`[[docs/Plan]]`\n\n```\n[[docs/Plan]]\n```", "drafts/readme.md", target, paths)).toBe(false);
});
