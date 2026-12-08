// @vitest-environment jsdom
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";
import { TaskView } from "./TaskView";
import { MAX_MOUNTED_TERMINALS } from "../lib/terminal-parking";
import type { TaskRow } from "../lib/tasks";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("./TerminalPane", () => ({ TerminalPane: () => <div /> }));

let dispose: (() => void) | undefined;
afterEach(() => { dispose?.(); document.body.innerHTML = ""; });

const PAGE_TAB = "7d0c2f4e-1b2a-4c3d-8e9f-0a1b2c3d4e5f";

const row = (id: string): TaskRow => ({
  id, title: id, agent: "claude", status: { state: "unknown" }, worktreePath: `C:/fake/${id}`, createdAt: 0,
}) as TaskRow;

test("a parked task closes the views of its browser tabs", async () => {
  Object.assign(window, {
    __TAURI_INTERNALS__: {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "task_open_tabs") {
      return { a: [{ id: PAGE_TAB, kind: "browser", shell: null, target: "https://example.com/" }] };
    }
    return command === "shell_list" ? [] : null;
  });
  // One more task than stay mounted, so selecting all the others parks the first.
  const ids = Array.from({ length: MAX_MOUNTED_TERMINALS + 1 }, (_, index) => String.fromCharCode(97 + index));
  const [task, setTask] = createSignal(row("a"));
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => (
    <TaskView task={task()} visible openIds={ids} workspaceTasks={[]} findTask={row}
      registerDraftTarget={() => () => {}} mailboxRevision={0} />
  ), root);
  await vi.waitFor(() => expect(root.querySelector(".tab-item button:not(.tab)")).not.toBeNull());
  const closes = () => mocks.invoke.mock.calls.filter(([command]) => command === "browser_close");

  for (const id of ids.slice(1, -1)) setTask(row(id));
  expect(closes()).toEqual([]);
  setTask(row(ids.at(-1)!));
  expect(closes()).toEqual([["browser_close", { tabId: PAGE_TAB }]]);
});
