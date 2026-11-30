// @vitest-environment jsdom
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  onStatus: undefined as undefined | ((task: string, key: string, status: { state: string }, message: null) => void),
  newTask: undefined as undefined | ((repoId: string) => void),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, setBadgeCount: async () => {} }) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }) }));
vi.mock("./lib/window-state", () => ({ restoreWindowState: async () => {}, watchWindowState: async () => () => {} }));
vi.mock("./components/TaskView", () => ({ TaskView: (props: { onStatus: NonNullable<typeof mocks.onStatus> }) => {
  mocks.onStatus = props.onStatus;
  return <div />;
} }));
vi.mock("./components/TaskList", () => ({ TaskList: (props: { onNewTask: (repoId: string) => void }) => {
  mocks.newTask = props.onNewTask;
  return <div />;
} }));

let dispose: (() => void) | undefined;
afterEach(() => { dispose?.(); document.body.innerHTML = ""; });

test("a create refused by the agent limit leaves the new task dialog usable with the prompt", async () => {
  const store = new Map([["brachio.repo", "r"], ["brachio.task.r", "t1"], ["brachio.maxRunningAgents", "1"]]);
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
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "repo_list") return [{ id: "r", name: "Repo", path: "C:/fake", defaultBranch: "main", addedAtMs: 1, isGit: true }];
    if (command === "task_list") return [{ id: "t1", repoId: "r", title: "t1", branch: "t1", worktreePath: "C:/fake/t1", agentKind: "claude_code", createdAtMs: 1, archivedAtMs: null, agentSessionId: null }];
    if (command === "task_has_live_terminals") return true;
    if (command === "keep_awake_status") return { state: "unsupported" };
    if (command === "repo_remote_urls") return {};
    if (command === "mailbox_unread" || command === "pending_approvals" || command.includes("list") || command.includes("history")) return [];
    return undefined;
  });
  const { App } = await import("./App");
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <App />, root);
  await vi.waitFor(() => expect(mocks.onStatus).toBeDefined());
  mocks.onStatus!("t1", "t1:agent", { state: "working" }, null);
  mocks.newTask!("r");
  const button = (text: string) => [...document.querySelectorAll("button")].find((item) => item.textContent?.startsWith(text));
  const prompt = await vi.waitFor(() => {
    const box = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea');
    expect(box).not.toBeNull();
    return box!;
  });
  prompt.value = "fix the login bug";
  prompt.dispatchEvent(new InputEvent("input", { bubbles: true }));
  const create = await vi.waitFor(() => {
    const found = button("Create");
    expect(found?.disabled).toBe(false);
    return found!;
  });
  create.click();
  await new Promise((resolve) => setTimeout(resolve));
  expect(button("Cancel")?.disabled).toBe(false);
  expect([...document.querySelectorAll('[role="dialog"] [role="alert"]')].map((alert) => alert.textContent).join()).toContain("1 of 1 agents");
  expect(prompt.value).toBe("fix the login bug");
  expect(mocks.invoke.mock.calls.some(([command]) => command === "task_create")).toBe(false);
}, 30000);
