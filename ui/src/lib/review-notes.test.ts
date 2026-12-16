// @vitest-environment jsdom
import { afterEach, expect, test } from "vitest";
import { setLocale } from "../i18n";
import { addReviewNote, clearReviewNotes, composeReview, editReviewNote, noteIsOn, removeReviewNotes, reviewNotes } from "./review-notes";

afterEach(() => { clearReviewNotes("a"); clearReviewNotes("b"); });

const location = { path: "src/a.ts", line: 4, side: "new" as const };

test("comments are kept per task, edited and removed by id", () => {
  addReviewNote("a", { location, code: "+x", text: "first" });
  addReviewNote("a", { location, code: "+x", text: "second" });
  addReviewNote("b", { location, code: "+x", text: "other task" });
  const [first] = reviewNotes("a");
  editReviewNote("a", first!.id, "changed");
  expect(reviewNotes("a").map((note) => note.text)).toEqual(["changed", "second"]);
  removeReviewNotes("a", [first!.id]);
  expect(reviewNotes("a").map((note) => note.text)).toEqual(["second"]);
  expect(reviewNotes("b")).toHaveLength(1);
});

test("a comment leaves its line once the text there is different", () => {
  const note = { id: "1", location, code: "+x", text: "why" };
  expect(noteIsOn(note, { text: "+x", location: { ...location } })).toBe(true);
  expect(noteIsOn(note, { text: "+y", location: { ...location } })).toBe(false);
  expect(noteIsOn(note, { text: "+x", location: { ...location, line: 5 } })).toBe(false);
});

test("the message lists every comment with its place and line", () => {
  setLocale("en");
  expect(composeReview([
    { id: "1", location, code: "+x", text: "why" },
    { id: "2", location: { path: "b.ts", line: 9, side: "old" }, code: "-y", text: "keep this" },
  ]).split("\n\n").slice(1)).toEqual([
    "1. src/a.ts:4 (after)\n> +x\nwhy",
    "2. b.ts:9 (before)\n> -y\nkeep this",
  ]);
});
