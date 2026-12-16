// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { browserErrorKey, closeTaskViews, RELEASE_AFTER_MS, releaseLater, showView } from "./browser-view";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

const BOUNDS = { x: 0, y: 40, width: 800, height: 600 };
const commands = () => invoke.mock.calls.map(([command]) => command);

beforeAll(() => {
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  invoke.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.useRealTimers();
  invoke.mockClear();
});

describe("showView", () => {
  it("closes the views a reload left behind before the first page opens, once", async () => {
    await showView("t1", "tab-1", "https://example.com/", BOUNDS);
    await showView("t1", "tab-2", "https://example.org/", BOUNDS);
    expect(commands()).toEqual(["browser_close_all", "browser_show", "browser_show"]);
  });
});

describe("releaseLater", () => {
  it("hides the page at once and closes its view after it stays hidden", async () => {
    vi.useFakeTimers();
    releaseLater("tab-1");
    expect(commands()).toEqual(["browser_hide"]);
    vi.advanceTimersByTime(RELEASE_AFTER_MS - 1);
    expect(commands()).toEqual(["browser_hide"]);
    vi.advanceTimersByTime(1);
    expect(invoke).toHaveBeenLastCalledWith("browser_close", { tabId: "tab-1" });
  });

  it("keeps the view when the tab is shown again in time", async () => {
    vi.useFakeTimers();
    releaseLater("tab-1");
    await showView("t1", "tab-1", "https://example.com/", BOUNDS);
    vi.advanceTimersByTime(RELEASE_AFTER_MS);
    expect(commands()).toEqual(["browser_hide", "browser_show"]);
  });
});

describe("closeTaskViews", () => {
  it("closes the task's shown and hidden views at once and leaves other tasks alone", async () => {
    vi.useFakeTimers();
    await showView("archived", "shown", "https://example.com/", BOUNDS);
    await showView("archived", "hidden", "https://example.com/", BOUNDS);
    await showView("kept", "other", "https://example.com/", BOUNDS);
    releaseLater("hidden");
    invoke.mockClear();
    closeTaskViews("archived");
    expect(invoke.mock.calls).toEqual([["browser_close", { tabId: "shown" }], ["browser_close", { tabId: "hidden" }]]);
    vi.advanceTimersByTime(RELEASE_AFTER_MS);
    expect(invoke).toHaveBeenCalledTimes(2);
  });
});

describe("browserErrorKey", () => {
  it("reads the app's codes and treats anything else as a failure", () => {
    expect(browserErrorKey("not_open")).toBe("browser.error.not_open");
    expect(browserErrorKey("refused")).toBe("browser.error.refused");
    expect(browserErrorKey("A raw error from somewhere")).toBe("browser.error.failed");
    expect(browserErrorKey(new Error("refused"))).toBe("browser.error.failed");
  });
});
