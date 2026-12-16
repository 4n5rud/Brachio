// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { closePreview, localPreview, localhostPort, loopbackUrl, openLocalLink } from "./local-link";
import { onContentTabRequest, type ContentTabRequest } from "./tab-request";

const { invoke, support } = vi.hoisted(() => ({ invoke: vi.fn(), support: { available: false, persistent: false } }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("./browser-view", () => ({ browserSupport: () => Promise.resolve({ ...support }) }));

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

describe("openLocalLink", () => {
  const requests: ContentTabRequest[] = [];
  let stop: () => void = () => {};
  const listenForTabs = () => { stop = onContentTabRequest((request) => requests.push(request)); };
  invoke.mockImplementation((command: string) =>
    command === "task_assign_port" ? Promise.resolve(41000) : Promise.reject(new Error(command)));

  afterEach(() => {
    stop();
    requests.length = 0;
    closePreview();
  });

  it("opens a link to one of the task's ports in a browser tab when the build has them", async () => {
    support.available = true;
    listenForTabs();
    expect(await openLocalLink("t1", "http://localhost:41000/app?x=1")).toBe(true);
    expect(requests).toEqual([{ taskId: "t1", kind: "browser", target: "http://127.0.0.1:41000/app?x=1" }]);
    expect(localPreview()).toBeUndefined();
  });

  it("opens the preview dialog instead when the build has no browser tabs", async () => {
    support.available = false;
    listenForTabs();
    expect(await openLocalLink("t1", "http://localhost:41000/app?x=1")).toBe(true);
    expect(localPreview()).toEqual({ taskId: "t1", url: "http://127.0.0.1:41000/app?x=1", port: 41000 });
    expect(requests).toEqual([]);
  });

  it("leaves unregistered ports and other sites to the system browser", async () => {
    for (const available of [true, false]) {
      support.available = available;
      listenForTabs();
      expect(await openLocalLink("t1", "http://localhost:41001/")).toBe(false);
      expect(await openLocalLink("t1", "https://example.com/")).toBe(false);
      stop();
    }
    expect(requests).toEqual([]);
    expect(localPreview()).toBeUndefined();
  });
});
