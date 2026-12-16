// @vitest-environment jsdom
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";
import { setLocale } from "../i18n";
import { BrowserTab } from "./BrowserTab";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(() => Promise.resolve(() => {})) }));

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  document.body.innerHTML = "";
});

test("a build without browser tabs says so and opens no view", async () => {
  setLocale("en");
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  invoke.mockImplementation((command: string) =>
    Promise.resolve(command === "browser_support" ? { available: false, persistent: false } : undefined));
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => (
    <BrowserTab taskId="task-1" root="/w" tab={{ id: "b1", kind: "browser", shell: null, target: "https://a.test/" }}
      tabKey="task-1:browser-b1" state={undefined} saveState={() => {}} setDirty={() => {}} />
  ), root);
  await vi.waitFor(() => expect(root.textContent).toContain("Browser tabs are not available in this build."));
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(["browser_support"]);
  vi.unstubAllGlobals();
});
