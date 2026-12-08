import { createRoot, createSignal } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import type { AgentState } from "./status";
import type { PrStatusReport } from "./pr-status";
import { RETRY_MS, archiveMergedTasks, keepFromAutoArchive, mergedTasksToArchive, setAutoArchiveMergedEnabled } from "./auto-archive";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const report = (state: "open" | "merged" | "closed"): PrStatusReport =>
  ({ snapshot: { state } }) as unknown as PrStatusReport;
const task = (id: string, status: AgentState = { state: "idle" }) => ({ id, status });
const reports: Record<string, PrStatusReport> = {
  merged: report("merged"),
  working: report("merged"),
  open: report("open"),
  closed: report("closed"),
};
type Live = Map<string, Map<string, { status: AgentState }>>;
const ask = (tasks: ReturnType<typeof task>[], live: Live = new Map(), asked = new Map<string, number>(), now = 1_000_000) =>
  mergedTasksToArchive(tasks, (id) => reports[id], live, asked, now);

describe("which tasks are offered for automatic archiving", () => {
  it("takes only tasks whose pull request is merged", () => {
    expect(ask([task("merged"), task("open"), task("closed"), task("none")])).toEqual(["merged"]);
  });

  it("leaves a task alone while any of its agents is working or blocked", () => {
    expect(ask([task("working", { state: "working" })])).toEqual([]);
    const blocked: AgentState = { state: "blocked", reason: "question" };
    const second: Live = new Map([["working", new Map([["working:agent-2", { status: blocked }]])]]);
    expect(ask([task("working")], second)).toEqual([]);
    const exited: AgentState = { state: "exited", code: 0 };
    const finished: Live = new Map([["working", new Map([["working:agent", { status: exited }]])]]);
    expect(ask([task("working")], finished)).toEqual(["working"]);
  });

  it("asks again about a task only after the retry wait", () => {
    expect(ask([task("merged")], new Map(), new Map([["merged", 1_000_000 - RETRY_MS + 1]]))).toEqual([]);
    expect(ask([task("merged")], new Map(), new Map([["merged", 1_000_000 - RETRY_MS]]))).toEqual(["merged"]);
  });
});

describe("archiving merged tasks as they appear", () => {
  const watch = (first: string) => {
    invoke.mockReset().mockResolvedValue("archived");
    setAutoArchiveMergedEnabled(true);
    const batches: string[][] = [];
    const [tasks, setTasks] = createSignal([task(first)]);
    const stop = createRoot((dispose) => {
      archiveMergedTasks(tasks, () => report("merged"), () => new Map(),
        (done) => setTasks((list) => list.filter((item) => item.id !== done.id)),
        (done) => batches.push(done.map((item) => item.id)));
      return dispose;
    });
    return { batches, setTasks, stop };
  };

  it("archives a task merged during, or after, an earlier batch", async () => {
    const { batches, setTasks, stop } = watch("first");
    setTasks((list) => [...list, task("during")]);
    await vi.waitFor(() => expect(batches).toEqual([["first"], ["during"]]));
    setTasks([task("later")]);
    await vi.waitFor(() => expect(batches).toEqual([["first"], ["during"], ["later"]]));
    stop();
  });

  it("leaves a task the person restored alone, even after the retry wait", async () => {
    const { batches, setTasks, stop } = watch("undone");
    await vi.waitFor(() => expect(batches).toEqual([["undone"]]));
    keepFromAutoArchive("undone");
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + RETRY_MS * 2);
    setTasks([task("undone"), task("other")]);
    await vi.waitFor(() => expect(batches).toEqual([["undone"], ["other"]]));
    now.mockRestore();
    stop();
  });
});
