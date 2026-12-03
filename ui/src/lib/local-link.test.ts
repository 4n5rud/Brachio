// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { localhostPort, loopbackUrl, openInTaskBrowser } from "./local-link";
import { onContentTabRequest, type ContentTabRequest } from "./tab-request";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

describe("localhostPort", () => {
  it("accepts loopback hosts and reads the port", () => {
    expect(localhostPort("http://localhost:5173/")).toBe(5173);
    expect(localhostPort("http://127.0.0.1:41000/app")).toBe(41000);
    expect(localhostPort("http://0.0.0.0:3000")).toBe(3000);
    expect(localhostPort("https://localhost")).toBe(443);
  });

  it("rejects other hosts and schemes", () => {
    expect(localhostPort("http://example.com:3000")).toBeUndefined();
    expect(localhostPort("http://localhost.evil.test:3000")).toBeUndefined();
    expect(localhostPort("file:///etc/passwd")).toBeUndefined();
    expect(localhostPort("not a url")).toBeUndefined();
  });

  it("rewrites the host to 127.0.0.1 and keeps path and query", () => {
    expect(loopbackUrl("http://localhost:3000/a?b=1")).toBe("http://127.0.0.1:3000/a?b=1");
  });
});

describe("openInTaskBrowser", () => {
  it("opens a link to one of the task's ports in a browser tab and leaves other links to the system browser", async () => {
    Object.assign(window, { __TAURI_INTERNALS__: {} });
    invoke.mockImplementation((command: string) => Promise.resolve(
      command === "task_assign_port" ? 41000 : command === "browser_support" ? { available: true, persistent: true } : undefined));
    const requests: ContentTabRequest[] = [];
    const stop = onContentTabRequest((request) => requests.push(request));
    expect(await openInTaskBrowser("t1", "http://localhost:41000/app?x=1")).toBe(true);
    expect(await openInTaskBrowser("t1", "http://localhost:41001/")).toBe(false);
    expect(await openInTaskBrowser("t1", "https://example.com/")).toBe(false);
    stop();
    expect(requests).toEqual([{ taskId: "t1", kind: "browser", target: "http://127.0.0.1:41000/app?x=1" }]);
  });
});
