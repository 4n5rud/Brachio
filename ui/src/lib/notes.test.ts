import { beforeEach, expect, test, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { linksTo, noteBacklinks, noteFileName, noteMatches } from "./notes";
import { listTaskFiles } from "./workspace";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./workspace", () => ({ listTaskFiles: vi.fn() }));

const reply = (over: Record<string, unknown> = {}) => ({
  sources: [], scanned: 0, skippedTooLarge: 0, skippedUnreadable: 0, deferred: [], ...over,
});

beforeEach(() => vi.resetAllMocks());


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

test("checks every candidate in batches of 128 and finds a link in the last one", async () => {
  const notes = Array.from({ length: 130 }, (_, n) => `n${n}.md`);
  vi.mocked(listTaskFiles).mockResolvedValue(["target.md", ...notes]);
  vi.mocked(invoke).mockImplementation(async (_cmd, args) => {
    const paths = (args as { paths: string[] }).paths;
    return reply({
      scanned: paths.length,
      sources: paths.map((path) => ({ path, text: path === "n129.md" ? "[[target]]" : "x" })),
    });
  });
  expect(await noteBacklinks("t1", "target.md")).toEqual({ paths: ["n129.md"], skipped: 0 });
  expect(vi.mocked(invoke).mock.calls.map(([, args]) => (args as { paths: string[] }).paths.length)).toEqual([128, 2]);
});

test("retries candidates deferred by the byte budget and counts unreadable and oversized ones", async () => {
  vi.mocked(listTaskFiles).mockResolvedValue(["target.md", "a.md", "b.md", "c.md", "d.md"]);
  vi.mocked(invoke)
    .mockResolvedValueOnce(reply({ scanned: 1, sources: [{ path: "a.md", text: "x" }], deferred: ["b.md"], skippedUnreadable: 1, skippedTooLarge: 1 }))
    .mockResolvedValueOnce(reply({ scanned: 1, sources: [{ path: "b.md", text: "[[target]]" }] }));
  expect(await noteBacklinks("t1", "target.md")).toEqual({ paths: ["b.md"], skipped: 2 });
  expect((vi.mocked(invoke).mock.calls[1]?.[1] as { paths: string[] }).paths).toEqual(["b.md"]);
});

test("gives up on a batch that makes no progress instead of looping", async () => {
  vi.mocked(listTaskFiles).mockResolvedValue(["target.md", "a.md"]);
  vi.mocked(invoke).mockResolvedValue(reply({ deferred: ["a.md"] }));
  expect(await noteBacklinks("t1", "target.md")).toEqual({ paths: [], skipped: 1 });
});
