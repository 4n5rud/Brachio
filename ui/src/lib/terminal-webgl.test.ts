// @vitest-environment jsdom
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import { afterEach, expect, test, vi } from "vitest";

/** A drawing context that accepts every call, since jsdom has none. */
function fakeContext(canvas: HTMLCanvasElement) {
  const answers: Record<string, unknown> = {
    canvas,
    getParameter: () => 16,
    measureText: () => ({ width: 8, fontBoundingBoxAscent: 8, fontBoundingBoxDescent: 2 }),
    getImageData: (_x: number, _y: number, width: number, height: number) =>
      ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
  };
  return new Proxy(answers, { get: (target, key: string) => target[key] ?? (() => ({})) });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

test("releasing the WebGL renderer gives the terminal back to xterm's DOM renderer", () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
    return fakeContext(this) as never;
  });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("WebGL2RenderingContext", class {});
  const host = document.createElement("div");
  document.body.append(host);
  const term = new Terminal({ rows: 4, cols: 20 });
  term.open(host);
  const addon = new WebglAddon();
  term.loadAddon(addon);
  expect(host.querySelector(".xterm-rows")).toBeNull();

  addon.dispose();

  expect(host.querySelector(".xterm-rows")?.children.length).toBe(4);
  term.dispose();
});
