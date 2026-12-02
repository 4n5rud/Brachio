// @vitest-environment jsdom
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";
import type { TaskRow } from "../lib/tasks";
import { ArchiveGrid } from "./ArchiveGrid";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  document.body.replaceChildren();
});

function setup() {
  const tasks: TaskRow[] = ["first", "second"].map((id) => ({
    id, repoId: "repo", title: id, agent: "claude", branch: id,
    status: { state: "idle" }, updatedAt: 0, worktreePath: `/work/${id}`,
  }));
  const restore = vi.fn(async (_id: string) => {});
  const remove = vi.fn(async (_task: TaskRow) => {});
  dispose = render(() => <ArchiveGrid archived={tasks} repos={[]} now={0}
    onRestore={restore} onDelete={remove} />, document.body);
  const [first, second] = document.querySelectorAll<HTMLElement>('[role="option"]');
  if (!first || !second) throw new Error("Expected two archive rows");
  return { tasks, first, second, restore, remove };
}

function key(target: HTMLElement, value: string) {
  return target.dispatchEvent(new KeyboardEvent("keydown", {
    key: value, bubbles: true, cancelable: true,
  }));
}

test("focused archive controls retain their default keyboard actions", async () => {
  const { tasks, first, second, restore, remove } = setup();
  first.focus();
  expect(key(first, " ")).toBe(false);
  const [restoreButton, deleteButton] = second.querySelectorAll<HTMLButtonElement>("button");
  const checkbox = second.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!restoreButton || !deleteButton || !checkbox) throw new Error("Expected archive controls");

  for (const control of [deleteButton, restoreButton, checkbox]) {
    control.focus();
    expect(key(control, "Enter")).toBe(true);
    expect(key(control, " ")).toBe(true);
    expect(document.activeElement).toBe(control);
  }
  expect(restore).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(first.getAttribute("aria-selected")).toBe("true");
  expect(second.getAttribute("aria-selected")).toBe("false");

  // jsdom does not synthesize the native activation click from keydown.
  deleteButton.click();
  expect(remove).toHaveBeenCalledExactlyOnceWith(tasks[1]);
  expect(restore).not.toHaveBeenCalled();
  await Promise.resolve();
  restoreButton.click();
  expect(restore).toHaveBeenCalledExactlyOnceWith("second");
  checkbox.click();
  expect(second.getAttribute("aria-selected")).toBe("true");
});

test("row shortcuts still move focus and restore all marked rows", async () => {
  const { tasks, first, second, restore, remove } = setup();
  first.focus();
  key(first, " ");
  key(first, "ArrowDown");
  await Promise.resolve();
  expect(document.activeElement).toBe(second);
  key(second, " ");
  key(second, "Enter");
  await vi.waitFor(() => expect(restore.mock.calls).toEqual(tasks.map((task) => [task.id])));
  expect(remove).not.toHaveBeenCalled();
});
