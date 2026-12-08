// @vitest-environment jsdom
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  taskView: undefined as undefined | { onStatus: (task: string, key: string, status: { state: string }, message: null) => void },
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, setBadgeCount: async () => {} }) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }) }));
vi.mock("./lib/window-state", () => ({ restoreWindowState: async () => {}, watchWindowState: async () => () => {} }));
vi.mock("./components/TaskView", () => ({ TaskView: (props: typeof mocks.taskView) => { mocks.taskView = props; return <div />; } }));

let dispose: (() => void) | undefined;
afterEach(() => { dispose?.(); document.body.innerHTML = ""; });

test("agent status and setting changes control the actual app's awake request", async () => {
  const store = new Map([["brachio.keepAwake", "true"], ["brachio.repo", "r"], ["brachio.task.r", "t1"]]);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
  });
  Object.assign(window, {
    __TAURI_INTERNALS__: {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  });
  const tasks = ["t1", "t2"].map((id) => ({ id, repoId: "r", title: id, branch: id, worktreePath: `C:/fake/${id}`, agentKind: "claude_code", createdAtMs: 1, archivedAtMs: null, agentSessionId: null }));
  let refuseHold = false;
  mocks.invoke.mockImplementation(async (command: string, args?: { on?: boolean }) => {
    if (command === "keep_awake_set" && args?.on && refuseHold) throw new Error("power unavailable");
    if (command === "repo_list") return [{ id: "r", name: "Repo", path: "C:/fake", defaultBranch: "main", addedAtMs: 1, isGit: true }];
    if (command === "task_list") return tasks;
    if (command === "keep_awake_status") return { state: "supported" };
    if (command === "task_has_live_terminals") return true;
    if (command === "mailbox_unread" || command === "pending_approvals") return [];
    if (command.endsWith("_list") || command === "task_list_archived") return [];
    if (command === "repo_remote_urls") return {};
    return undefined;
  });
  const { App } = await import("./App");
  const { updateKeepAwake } = await import("./lib/keep-awake");
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <App />, root);
  await vi.waitFor(() => expect(mocks.taskView).toBeDefined());
  const requested = () => mocks.invoke.mock.calls.filter(([command]) => command === "keep_awake_set").at(-1)?.[1]?.on;
  // Stored rows that have never reported a live terminal do not keep the system awake.
  expect(requested()).toBe(false);
  expect(mocks.invoke.mock.calls.some(([command, args]) =>
    command === "keep_awake_set" && args?.on)).toBe(false);
  // A just-opened terminal counts while waiting for its first real agent status.
  mocks.taskView?.onStatus("t1", "t1:agent", { state: "unknown" }, null);
  await vi.waitFor(() => expect(requested()).toBe(true));
  mocks.taskView?.onStatus("t1", "t1:agent", { state: "idle" }, null);
  await vi.waitFor(() => expect(requested()).toBe(false));
  mocks.taskView?.onStatus("t1", "t1:agent", { state: "working" }, null);
  await vi.waitFor(() => expect(requested()).toBe(true));
  mocks.taskView?.onStatus("t2", "t2:agent", { state: "working" }, null);
  mocks.taskView?.onStatus("t1", "t1:agent", { state: "idle" }, null);
  expect(requested()).toBe(true);
  updateKeepAwake(false);
  await vi.waitFor(() => expect(requested()).toBe(false));
  updateKeepAwake(true);
  await vi.waitFor(() => expect(requested()).toBe(true));
  mocks.taskView?.onStatus("t2", "t2:agent", { state: "idle" }, null);
  await vi.waitFor(() => expect(requested()).toBe(false));
  refuseHold = true;
  mocks.taskView?.onStatus("t1", "t1:agent", { state: "working" }, null);
  await vi.waitFor(() => expect(root.textContent).toContain("Could not keep the computer awake."));
}, 30000);
