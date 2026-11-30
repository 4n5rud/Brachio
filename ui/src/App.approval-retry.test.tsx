// @vitest-environment jsdom
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, setBadgeCount: async () => {} }) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }) }));
vi.mock("./lib/window-state", () => ({ restoreWindowState: async () => {}, watchWindowState: async () => () => {} }));
vi.mock("./components/TerminalPane", () => ({ TerminalPane: () => <div /> }));

let dispose: (() => void) | undefined;
afterEach(() => { dispose?.(); document.body.innerHTML = ""; });

test("a request restored after a failed answer can be answered again", async () => {
  const store = new Map([["brachio.repo", "r"], ["brachio.task.r", "t1"]]);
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
  const question = { id: 7, key: "t1:agent", review: "Bash: make", kind: "tool", canAlwaysAllow: false };
  let answers = 0;
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "approval_answer") {
      answers += 1;
      throw new Error("host busy");
    }
    if (command === "pending_approvals") return [question];
    if (command === "repo_list") return [{ id: "r", name: "Repo", path: "C:/fake", defaultBranch: "main", addedAtMs: 1, isGit: true }];
    if (command === "task_list") return [{ id: "t1", repoId: "r", title: "t1", branch: "t1", worktreePath: "C:/fake/t1", agentKind: "claude_code", createdAtMs: 1, archivedAtMs: null, agentSessionId: null }];
    if (command === "task_has_live_terminals") return true;
    if (command === "keep_awake_status") return { state: "unsupported" };
    if (command === "repo_remote_urls" || command === "task_open_tabs") return {};
    if (command.includes("review")) return null;
    if (command === "mailbox_unread" || command.includes("list")) return [];
    return undefined;
  });
  const { App } = await import("./App");
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <App />, root);
  const deny = () => vi.waitFor(() => {
    const found = [...document.querySelectorAll("button")].find((button) => button.textContent?.startsWith("Deny"));
    expect(found?.disabled).toBe(false);
    return found!;
  });
  (await deny()).click();
  await vi.waitFor(() => expect(answers).toBe(1));
  (await deny()).click();
  await vi.waitFor(() => expect(answers).toBe(2));
}, 30000);
