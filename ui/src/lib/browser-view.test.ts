import { describe, expect, it } from "vitest";
import { faviconUrl, normalizeAddress, notePage, pageOf, presetBounds } from "./browser-view";

describe("normalizeAddress", () => {
  it("adds a scheme: https for the web, http for this machine", () => {
    expect(normalizeAddress("example.com/docs")).toBe("https://example.com/docs");
    expect(normalizeAddress("example.com:8443")).toBe("https://example.com:8443/");
    expect(normalizeAddress("127.0.0.1:3000")).toBe("http://127.0.0.1:3000/");
    expect(normalizeAddress("  http://example.com  ")).toBe("http://example.com/");
  });

  it("opens localhost as 127.0.0.1, where the app's own pages are not", () => {
    expect(normalizeAddress("localhost:5173/a?b=1")).toBe("http://127.0.0.1:5173/a?b=1");
    expect(normalizeAddress("http://LOCALHOST:3000")).toBe("http://127.0.0.1:3000/");
  });

  it("refuses anything that is not a plain web address", () => {
    for (const bad of [
      "", "   ", "file:///etc/passwd", "javascript:alert(1)", "tauri://localhost/", "http://tauri.localhost/",
      "https://name@example.com/", "ftp://example.com", "two words", "data:text/html,hi",
    ]) {
      expect(normalizeAddress(bad), bad).toBeUndefined();
    }
  });
});

describe("presetBounds", () => {
  const area = { x: 100, y: 50, width: 1200, height: 800 };

  it("fills the tab on desktop", () => {
    expect(presetBounds(area, "desktop")).toEqual(area);
  });

  it("centers a narrow preset at the top and never grows past the tab", () => {
    expect(presetBounds(area, "phone")).toEqual({ x: 505, y: 50, width: 390, height: 800 });
    expect(presetBounds(area, "tablet")).toEqual({ x: 316, y: 50, width: 768, height: 800 });
    expect(presetBounds({ x: 0, y: 0, width: 300, height: 2000 }, "phone")).toEqual({ x: 0, y: 0, width: 300, height: 844 });
  });
});

describe("faviconUrl", () => {
  it("asks the site root for its icon over https only", () => {
    expect(faviconUrl("https://example.com/a/b?c")).toBe("https://example.com/favicon.ico");
    expect(faviconUrl("http://127.0.0.1:3000/")).toBeUndefined();
    expect(faviconUrl("not an address")).toBeUndefined();
    expect(faviconUrl(undefined)).toBeUndefined();
  });
});

describe("notePage", () => {
  it("keeps the title until the page moves to another address", () => {
    notePage({ tabId: "p1", url: "https://a.test/", loading: true });
    notePage({ tabId: "p1", title: "A" });
    notePage({ tabId: "p1", url: "https://a.test/", loading: false });
    expect(pageOf("p1")).toEqual({ url: "https://a.test/", loading: false, title: "A" });
    notePage({ tabId: "p1", url: "https://b.test/", loading: true });
    expect(pageOf("p1")).toEqual({ url: "https://b.test/", loading: true, title: undefined });
  });
});
