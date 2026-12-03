// @vitest-environment jsdom
import { render } from "solid-js/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setLocale } from "../i18n";
import { reportOverlay } from "../lib/native-overlay";
import { BrowserTab } from "./BrowserTab";
import type { TaskTab } from "../lib/task-tabs";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(() => Promise.resolve(() => {})) }));

const area = { left: 200, top: 120, width: 800, height: 600 };
let dispose: (() => void) | undefined;

beforeEach(() => {
  setLocale("en");
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => setTimeout(() => run(0), 0));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const box = this.classList.contains("browser-page") ? area : { left: 0, top: 0, width: 0, height: 0 };
    return { ...box, x: box.left, y: box.top, right: box.left + box.width, bottom: box.top + box.height, toJSON: () => box } as DOMRect;
  });
  invoke.mockImplementation((command: string) =>
    Promise.resolve(command === "browser_support" ? { available: true, persistent: true } : undefined));
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  invoke.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const tab: TaskTab = { id: "8f0c3f53-7f0f-4b5e-9a57-1d1f3c8f6a10", kind: "browser", shell: null, target: "http://127.0.0.1:3000/" };

async function mount() {
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => (
    <BrowserTab taskId="task-1" root="/w" tab={tab} tabKey={`task-1:browser-${tab.id}`} state={undefined}
      saveState={() => {}} setDirty={() => {}} />
  ), root);
  return root;
}

const calls = (command: string) => invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);

test("the page opens over the tab area at the tab's address", async () => {
  await mount();
  await vi.waitFor(() => expect(calls("browser_show")).toHaveLength(1));
  expect(calls("browser_show")[0]).toEqual({
    taskId: "task-1", tabId: tab.id, url: "http://127.0.0.1:3000/", bounds: { x: 200, y: 120, width: 800, height: 600 },
  });
});

test("the page hides under a modal dialog and comes back when it closes", async () => {
  await mount();
  await vi.waitFor(() => expect(calls("browser_show")).toHaveLength(1));
  const close = reportOverlay({ element: () => undefined, modal: true });
  await vi.waitFor(() => expect(calls("browser_hide")).toEqual([{ tabId: tab.id }]));
  close();
  await vi.waitFor(() => expect(calls("browser_show")).toHaveLength(2));
});

test("a typed address opens only when it is a web address", async () => {
  const root = await mount();
  await vi.waitFor(() => expect(calls("browser_show")).toHaveLength(1));
  const field = root.querySelector<HTMLInputElement>(".browser-address")!;
  const submit = (text: string) => {
    field.value = text;
    field.dispatchEvent(new InputEvent("input", { bubbles: true }));
    root.querySelector("form")!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
  };
  submit("file:///etc/passwd");
  expect(root.textContent).toContain("Enter an http or https address");
  expect(calls("browser_go")).toEqual([]);
  submit("localhost:5173/app");
  await vi.waitFor(() => expect(calls("browser_go")).toEqual([{ tabId: tab.id, url: "http://127.0.0.1:5173/app" }]));
});

test("a failed command shows a message in the person's language, never the app's raw error", async () => {
  setLocale("ko");
  invoke.mockImplementation((command: string) =>
    command === "browser_support" ? Promise.resolve({ available: true, persistent: true })
      : command === "browser_show" ? Promise.reject("failed") : Promise.resolve(undefined));
  const root = await mount();
  await vi.waitFor(() => expect(root.querySelector(".notice-error")?.textContent).toContain("페이지를 보여 주지 못했습니다."));
  expect(root.textContent).not.toContain("failed");
});
