// @vitest-environment jsdom
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";
import { TaskView } from "./TaskView";
import type { TaskRow } from "../lib/tasks";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("./TerminalPane", () => ({ TerminalPane: () => <div /> }));

let dispose: (() => void) | undefined;
afterEach(() => { dispose?.(); document.body.innerHTML = ""; });

const row = (id: string): TaskRow => ({
  id, title: id, agent: "claude", status: { state: "unknown" }, worktreePath: `C:/fake/${id}`, createdAt: 0,
}) as TaskRow;

test("a tab failure is shown only in the task it happened in", async () => {
  Object.assign(window, {
    __TAURI_INTERNALS__: {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "task_open_tabs") return { a: [{ id: "tab", kind: "shell", shell: null }] };
    if (command === "task_close_tab") throw new Error("close refused");
    return command === "shell_list" ? [] : null;
  });
  const [task, setTask] = createSignal(row("a"));
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => (
    <TaskView task={task()} visible openIds={["a", "b"]} workspaceTasks={[]} findTask={row}
      registerDraftTarget={() => () => {}} mailboxRevision={0} />
  ), root);
  const close = await vi.waitFor(() => {
    const button = root.querySelector<HTMLButtonElement>(".tab-item button:not(.tab)");
    expect(button).not.toBeNull();
    return button!;
  });
  close.click();
  await vi.waitFor(() => expect(root.textContent).toContain("close refused"));
  setTask(row("b"));
  expect(root.textContent).not.toContain("close refused");
  setTask(row("a"));
  expect(root.textContent).toContain("close refused");
});
