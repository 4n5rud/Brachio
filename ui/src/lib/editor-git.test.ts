import { expect, test } from "vitest";
import { gitLines } from "./editor-git";

test("distinguishes replacements, additions and the line after a deletion", () => {
  expect(gitLines([
    "@@ -1 +1,2 @@",
    "-old",
    "+modified",
    "+added",
    "@@ -4,2 +4,0 @@",
    "-removed",
    "-removed",
    "@@ -8,0 +8 @@",
    "+another",
  ].join("\n"))).toEqual([
    { line: 1, kind: "modified" },
    { line: 2, kind: "added" },
    { line: 5, kind: "removed" },
    { line: 8, kind: "added" },
  ]);
});
