// @vitest-environment jsdom
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";
import { TaskRowItem } from "./TaskRow";
import { setLocale, t } from "../i18n";
import type { TaskRow } from "../lib/tasks";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  document.body.innerHTML = "";
  invoke.mockReset();
});

const task: TaskRow = {
  id: "task-1",
  repoId: "repo",
  title: "Login",
  agent: "claude",
  branch: "brachio/login",
  status: { state: "idle" },
  updatedAt: 0,
  worktreePath: "/work/login",
};

const point = { number: 1, createdAtMs: 0, kind: "turn_end", files: 1, additions: 1, deletions: 0 };

function openMenu(onFork: () => void) {
  setLocale("en");
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <TaskRowItem task={task} child={false} selected={false} now={0} unread={0} pr={null}
    onSelect={() => {}} onFork={onFork} />, root);
  root.querySelector(".task-item")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  return () => [...document.querySelectorAll<HTMLButtonElement>("[role=menuitem]")]
    .find((item) => item.textContent?.includes(t("taskMenu.fork")));
}

test("Fork from here runs the fork once the task has a restore point", async () => {
  invoke.mockResolvedValue([point]);
  const onFork = vi.fn();
  const item = openMenu(onFork);
  await vi.waitFor(() => expect(item()?.disabled).toBe(false));
  expect(invoke).toHaveBeenCalledWith("task_checkpoint_list", { id: "task-1" });
  item()!.click();
  await vi.waitFor(() => expect(onFork).toHaveBeenCalledOnce());
});

test("Fork from here is disabled with the reason when there is no restore point", async () => {
  invoke.mockResolvedValue([]);
  const onFork = vi.fn();
  const item = openMenu(onFork);
  await vi.waitFor(() => expect(item()?.title).toBe(t("taskMenu.forkNone")));
  expect(item()?.disabled).toBe(true);
  item()!.click();
  expect(onFork).not.toHaveBeenCalled();
});

test("the menu has no fork item when the window offers no fork", () => {
  setLocale("en");
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <TaskRowItem task={task} child={false} selected={false} now={0} unread={0} pr={null}
    onSelect={() => {}} />, root);
  root.querySelector(".task-item")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  expect(document.querySelector("[role=menuitem]")).not.toBeNull();
  expect([...document.querySelectorAll("[role=menuitem]")].some((item) => item.textContent?.includes(t("taskMenu.fork")))).toBe(false);
  expect(invoke).not.toHaveBeenCalled();
});

test("Review with another agent starts the review once the task has a restore point", async () => {
  invoke.mockResolvedValue([point]);
  setLocale("en");
  const onReview = vi.fn();
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <TaskRowItem task={task} child={false} selected={false} now={0} unread={0} pr={null}
    onSelect={() => {}} onReview={onReview} duplicateAgents={["codex"]} />, root);
  root.querySelector(".task-item")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  const item = () => [...document.querySelectorAll<HTMLButtonElement>("[role=menuitem]")]
    .find((entry) => entry.textContent?.includes("Review with"));
  await vi.waitFor(() => expect(item()?.disabled).toBe(false));
  item()!.click();
  await vi.waitFor(() => expect(onReview).toHaveBeenCalledWith("codex"));
});

test("each agent shows its own state once the task has more than one", () => {
  setLocale("en");
  const agents = [
    { key: "task-1:agent", name: "Claude Code", status: { state: "working" } as const },
    { key: "task-1:agent-x", name: "Codex", status: { state: "error" } as const },
  ];
  const [shown, setShown] = createSignal(agents.slice(0, 1));
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <TaskRowItem task={task} child={false} selected={false} now={0} unread={0} pr={null}
    agents={shown()} onSelect={() => {}} />, root);
  const rows = () => [...root.querySelectorAll(".task-agent")].map((row) => [...row.children].slice(1).map((part) => part.textContent));
  expect(rows()).toEqual([]);
  setShown(agents);
  expect(rows()).toEqual([["Claude Code", "Working"], ["Codex", "Error"]]);
});
