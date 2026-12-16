// @vitest-environment jsdom
import { render } from "solid-js/web";
import { onCleanup } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setLocale } from "../i18n";
import { addReviewNote, clearReviewNotes, reviewNotes } from "../lib/review-notes";
import { reviewMode, setReviewMode } from "../lib/review-view";
import { TaskView } from "./TaskView";
import type { TaskRow } from "../lib/tasks";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), insert: vi.fn(), typed: false }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
// Like the real terminal, it takes input only while it is shown.
vi.mock("./TerminalPane", () => ({
  TerminalPane: (props: { active?: boolean; registerDraftWriter?: (prepare: unknown) => () => void }) => {
    const off = props.registerDraftWriter?.((text: string) => props.active
      ? { userTyped: mocks.typed, insert: (submit: boolean) => mocks.insert(text, submit) } : undefined);
    onCleanup(() => off?.());
    return <div class="fake-terminal" />;
  },
}));

const task = { id: "a", title: "a", agent: "claude", status: { state: "idle" }, worktreePath: "/fake/a", createdAt: 0 } as unknown as TaskRow;
const patch = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n";
let dispose: (() => void) | undefined;
let root: HTMLElement;

beforeEach(() => {
  setLocale("en");
  mocks.typed = false;
  mocks.insert.mockReset();
  mocks.insert.mockResolvedValue(true);
  Object.assign(window, {
    __TAURI_INTERNALS__: {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "task_open_tabs") return { a: [] };
    if (command === "task_changes") return { patch, staged: [], untracked: [], conflicts: [], truncated: false };
    return command === "shell_list" ? [] : null;
  });
  addReviewNote("a", { location: { path: "a.ts", line: 1, side: "new" }, code: "+new", text: "why" });
  root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => (
    <TaskView task={task} visible reviewable openIds={["a"]} workspaceTasks={[]} findTask={() => task}
      statusForKey={() => ({ state: "idle" })} registerDraftTarget={() => () => {}} mailboxRevision={0} />
  ), root);
});
afterEach(() => { dispose?.(); setReviewMode("a", undefined); clearReviewNotes("a"); document.body.innerHTML = ""; });

const tab = (label: string) => [...root.querySelectorAll<HTMLButtonElement>("[role=tab]")].find((item) => item.textContent?.includes(label))!;
const slot = () => root.querySelector<HTMLElement>(".terminal-slot")!;
const send = async () => {
  // Sending fails while the terminal has not mounted, which takes longer on a busy machine.
  await vi.waitFor(() => expect(root.querySelector(".fake-terminal")).not.toBeNull());
  tab("Review changes").click();
  await vi.waitFor(() => expect(root.querySelector(".review-send")).not.toBeNull());
  [...root.querySelectorAll("button")].find((item) => item.textContent === "Send comments")!.click();
};

test("the review tab covers the terminal until the agent's tab is chosen again", async () => {
  await vi.waitFor(() => expect(slot()).not.toBeNull());
  tab("Review changes").click();
  expect(slot().hidden).toBe(true);
  tab("Claude").click();
  expect(slot().hidden).toBe(false);
  expect(root.querySelector(".review")).toBeNull();
});

test("beside the terminal, both stay when the agent's tab is chosen", async () => {
  await vi.waitFor(() => expect(slot()).not.toBeNull());
  setReviewMode("a", "side");
  tab("Claude").click();
  expect(slot().hidden).toBe(false);
  expect(root.querySelector(".review")).not.toBeNull();
});

test("sending shows the agent beside the changes and submits the comments", async () => {
  await send();
  await vi.waitFor(() => expect(reviewNotes("a")).toHaveLength(0));
  expect(mocks.insert).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("a.ts:1"), true);
  expect(reviewMode("a")).toBe("side");
});

test("text waiting in the agent's input is never sent along", async () => {
  mocks.typed = true;
  await send();
  await vi.waitFor(() => expect(root.querySelector(".notice-error")?.textContent).toContain("There is text in the agent's input"));
  expect(mocks.insert).not.toHaveBeenCalled();
  expect(reviewNotes("a")).toHaveLength(1);
});
