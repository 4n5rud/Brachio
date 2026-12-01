// @vitest-environment jsdom
import { invoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BATCH,
  keepUnchanged,
  subagentLabel,
  subagentWorktrees,
  watchSubagentWorktrees,
  type SubagentWorktree,
} from "./subagent-worktrees";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("subagentLabel", () => {
  it("names a row by its branch, or by its folder without one", () => {
    expect(subagentLabel({ path: "/repo/.claude/worktrees/agent-1", branch: "worktree-agent-1" })).toBe("worktree-agent-1");
    expect(subagentLabel({ path: "/repo/.claude/worktrees/agent-2/", branch: null })).toBe("agent-2");
    expect(subagentLabel({ path: "C:\\repo\\.claude\\worktrees\\agent-3", branch: null })).toBe("agent-3");
  });
});

describe("keepUnchanged", () => {
  const one: SubagentWorktree = { path: "/a/.claude/worktrees/agent-1", branch: "worktree-agent-1" };
  const two: SubagentWorktree = { path: "/a/.claude/worktrees/agent-2", branch: null };

  it("keeps the previous map when nothing changed", () => {
    const previous = new Map([["task", [one]]]);
    expect(keepUnchanged(previous, { task: [{ ...one }] })).toBe(previous);
  });

  it("reuses unchanged lists and drops removed tasks", () => {
    const kept = [one];
    const previous = new Map([["a", kept], ["b", [two]]]);
    const next = keepUnchanged(previous, { a: [{ ...one }] });
    expect(next).not.toBe(previous);
    expect(next.get("a")).toBe(kept);
    expect(next.has("b")).toBe(false);
  });

  it("takes a list whose worktrees changed", () => {
    const previous = new Map([["a", [one]]]);
    const next = keepUnchanged(previous, { a: [one, two] });
    expect(next.get("a")).toEqual([one, two]);
  });
});

describe("watchSubagentWorktrees", () => {
  const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}${index}`);
  const owned = (id: string): SubagentWorktree => ({ path: `/repo/.claude/worktrees/${id}`, branch: `worktree-${id}` });
  // Like the backend: looks up only the first BATCH ids and answers for those that own a worktree.
  const backend = (owners: ReadonlySet<string>) => {
    vi.mocked(invoke).mockImplementation(async (_command, args) => {
      const asked = (args as { ids: string[] }).ids.slice(0, BATCH);
      return Object.fromEntries(asked.filter((id) => owners.has(id)).map((id) => [id, [owned(id)]]));
    });
  };
  const calls = () => vi.mocked(invoke).mock.calls.map(([, args]) => (args as { ids: string[] }).ids.length);

  beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(window, { __TAURI_INTERNALS__: {} });
    vi.mocked(invoke).mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it("looks up 64 tasks in one call", async () => {
    const list = ids("a", 64);
    backend(new Set([list[63]!]));
    const watcher = watchSubagentWorktrees(() => list);
    watcher.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls()).toEqual([64]);
    expect(subagentWorktrees("a63")).toEqual([owned("a63")]);
    watcher.stop();
  });

  it("finds the worktree of the 65th task with a second call", async () => {
    const list = ids("b", 65);
    backend(new Set([list[64]!]));
    const watcher = watchSubagentWorktrees(() => list);
    watcher.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls()).toEqual([64, 1]);
    expect(subagentWorktrees("b64")).toEqual([owned("b64")]);
    watcher.stop();
  });

  it("merges the answers of several batches", async () => {
    const list = ids("c", 130);
    backend(new Set([list[0]!, list[70]!, list[129]!]));
    const watcher = watchSubagentWorktrees(() => list);
    watcher.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls()).toEqual([64, 64, 2]);
    for (const id of ["c0", "c70", "c129"]) expect(subagentWorktrees(id)).toEqual([owned(id)]);
    expect(subagentWorktrees("c1")).toEqual([]);
    watcher.stop();
  });

  it("removes the entry of a deleted task", async () => {
    let list = ids("d", 70);
    backend(new Set(["d1", "d69"]));
    const watcher = watchSubagentWorktrees(() => list);
    watcher.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(subagentWorktrees("d69")).toEqual([owned("d69")]);
    list = list.filter((id) => id !== "d69");
    watcher.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(subagentWorktrees("d69")).toEqual([]);
    expect(subagentWorktrees("d1")).toEqual([owned("d1")]);
    watcher.stop();
  });

  it("drops a stale answer when the task list changes during the lookup, then reads again", async () => {
    let list = ids("e", 70);
    let release = () => {};
    let hold: Promise<void> | undefined = new Promise((resolve) => { release = resolve; });
    vi.mocked(invoke).mockImplementation(async (_command, args) => {
      await hold;
      const asked = (args as { ids: string[] }).ids;
      return Object.fromEntries(asked.filter((id) => id === "e0" || id === "e1").map((id) => [id, [owned(id)]]));
    });
    const watcher = watchSubagentWorktrees(() => list);
    watcher.refresh();
    await vi.advanceTimersByTimeAsync(0);
    list = list.filter((id) => id !== "e0");
    hold = undefined;
    release();
    await vi.advanceTimersByTimeAsync(0);
    // The first answer named the deleted task e0; it was never shown, and the second read replaced it.
    expect(subagentWorktrees("e0")).toEqual([]);
    expect(subagentWorktrees("e1")).toEqual([owned("e1")]);
    expect(calls()).toEqual([64, 64, 5]);
    watcher.stop();
  });
});
