// @vitest-environment jsdom
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, expect, test } from "vitest";
import { TaskList } from "./TaskList";
import type { TaskRow } from "../lib/tasks";
import type { SubagentWorktree } from "../lib/subagent-worktrees";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  document.body.innerHTML = "";
});

const task = (id: string, extra: Partial<TaskRow> = {}): TaskRow => ({
  id,
  repoId: "repo",
  title: `Task ${id}`,
  agent: "claude",
  branch: `brachio/${id}`,
  status: { state: "idle" },
  updatedAt: 0,
  worktreePath: `/work/${id}`,
  ...extra,
});

test("subagent worktrees are listed under their task as read-only rows", () => {
  const subagents: Record<string, SubagentWorktree[]> = {
    lead: [
      { path: "/work/lead/.claude/worktrees/agent-1", branch: "worktree-agent-1" },
      { path: "/work/lead/.claude/worktrees/agent-2", branch: null },
    ],
  };
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => (
    <TaskList
      tasks={[task("lead"), task("other")]}
      repos={[{ id: "repo", name: "Repo", isGit: true }]}
      selectedId={undefined}
      onSelect={() => {}}
      initialCollapsed={new Set()}
      prFor={() => null}
      subagentsFor={(id) => subagents[id] ?? []}
      needsYou={0}
      now={0}
    />
  ), root);
  const rows = [...root.querySelectorAll<HTMLElement>(".task-item")];
  const titles = rows.map((row) => row.querySelector(".task-title")?.textContent);
  expect(titles).toEqual(["Task lead", "worktree-agent-1", "agent-2", "Task other"]);
  const subagentRows = rows.filter((row) => row.classList.contains("task-item-subagent"));
  expect(subagentRows).toHaveLength(2);
  expect(subagentRows[0]?.title).toContain("/work/lead/.claude/worktrees/agent-1");
  expect(subagentRows[0]?.classList.contains("task-item-child")).toBe(true);
  // Subagent rows are not tasks: they take no part in reordering.
  expect(subagentRows.every((row) => !row.hasAttribute("data-reorder-id"))).toBe(true);
});

test("a project's menu offers removal and reports which project", () => {
  const removed: string[] = [];
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => (
    <TaskList
      tasks={[]}
      repos={[{ id: "repo", name: "Repo", isGit: true }]}
      selectedId={undefined}
      onSelect={() => {}}
      initialCollapsed={new Set()}
      prFor={() => null}
      needsYou={0}
      now={0}
      onRemoveProject={(id) => removed.push(id)}
    />
  ), root);
  root.querySelector<HTMLButtonElement>(".project-more")?.click();
  const item = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((node) => node.textContent?.includes("Remove project"));
  expect(item).toBeDefined();
  item?.click();
  expect(removed).toEqual(["repo"]);
});

test("only a task added after the list was filled opens into place", async () => {
  const [tasks, setTasks] = createSignal<TaskRow[]>([]);
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => (
    <TaskList
      tasks={tasks()}
      repos={[{ id: "repo", name: "Repo", isGit: true }]}
      selectedId={undefined}
      onSelect={() => {}}
      initialCollapsed={new Set()}
      prFor={() => null}
      needsYou={0}
      now={0}
    />
  ), root);
  const entering = () => [...root.querySelectorAll<HTMLElement>(".task-item-enter")].map((row) => row.querySelector(".task-title")?.textContent);
  // The tasks that load at start do not move.
  setTasks([task("a"), task("b")]);
  expect(root.querySelectorAll(".task-item")).toHaveLength(2);
  expect(entering()).toEqual([]);
  // A new one does.
  setTasks([task("a"), task("b"), task("c")]);
  expect(entering()).toEqual(["Task c"]);
});
