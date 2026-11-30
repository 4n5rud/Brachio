// @vitest-environment jsdom
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  removeProject: undefined as undefined | ((id: string) => void),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, setBadgeCount: async () => {} }) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }) }));
vi.mock("./lib/window-state", () => ({ restoreWindowState: async () => {}, watchWindowState: async () => () => {} }));
vi.mock("./components/TaskView", () => ({ TaskView: () => <div /> }));
vi.mock("./components/TaskList", () => ({ TaskList: (props: { onRemoveProject: (id: string) => void }) => {
  mocks.removeProject = props.onRemoveProject;
  return <div />;
} }));

let dispose: (() => void) | undefined;
afterEach(() => { dispose?.(); document.body.innerHTML = ""; });

test("removing a project names its unsaved files and forgets them only once it is removed", async () => {
  const store = new Map([["brachio.repo", "r"]]);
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
  let refuse = true;
  let removals = 0;
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "repo_remove") {
      removals += 1;
      if (refuse) throw new Error("busy");
    }
    if (command === "repo_list") return [{ id: "r", name: "Repo", path: "C:/fake", defaultBranch: "main", addedAtMs: 1, isGit: true }];
    if (command === "task_list") return [{ id: "t1", repoId: "r", title: "t1", branch: "t1", worktreePath: "C:/fake/t1", agentKind: "claude_code", createdAtMs: 1, archivedAtMs: null, agentSessionId: null }];
    if (command === "mailbox_unread" || command === "pending_approvals" || command.endsWith("_list") || command === "task_list_archived") return [];
    if (command === "repo_remote_urls") return {};
    if (command === "keep_awake_status") return { state: "unsupported" };
    return undefined;
  });
  const { App } = await import("./App");
  const { markUnsaved, unsavedTabs } = await import("./lib/editor-settings");
  const { saveTabState, tabState } = await import("./lib/tab-content");
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <App />, root);
  await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("task_has_live_terminals", { id: "t1" }));
  markUnsaved("t1:file-a", true, "src/draft.ts");
  markUnsaved("other:file-b", true, "src/kept.ts");
  saveTabState("t1:file-a", "draft");
  const remove = async () => {
    mocks.removeProject!("r");
    const dialog = await vi.waitFor(() => {
      const found = document.querySelector('[role="alertdialog"]');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(dialog.textContent).toContain("src/draft.ts");
    expect(dialog.textContent).not.toContain("src/kept.ts");
    [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Remove project")!.click();
  };
  await remove();
  await vi.waitFor(() => expect(removals).toBe(1));
  await new Promise((resolve) => setTimeout(resolve));
  expect([...unsavedTabs()]).toEqual(["t1:file-a", "other:file-b"]);
  expect(tabState("t1:file-a")).toBe("draft");
  refuse = false;
  await remove();
  await vi.waitFor(() => expect([...unsavedTabs()]).toEqual(["other:file-b"]));
  expect(tabState("t1:file-a")).toBeUndefined();
}, 30000);
