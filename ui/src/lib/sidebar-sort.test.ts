// @vitest-environment jsdom
import { beforeEach, expect, test, vi } from "vitest";

const stored = new Map<string, string>();
beforeEach(() => {
  stored.clear();
  vi.resetModules();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value); },
  });
});

test("tasks that need a person come first until that is turned off", async () => {
  expect((await import("./sidebar-sort")).prioritySortEnabled()).toBe(true);
});

test("a saved choice wins", async () => {
  stored.set("brachio.prioritySort", "false");
  expect((await import("./sidebar-sort")).prioritySortEnabled()).toBe(false);
});
