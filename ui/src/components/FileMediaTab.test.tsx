// @vitest-environment jsdom
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";
import { FileMediaTab, fileMediaType } from "./FileMediaTab";
import { FileTab } from "./FileTab";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

let dispose: (() => void) | undefined;
const originalPdfViewer = Object.getOwnPropertyDescriptor(navigator, "pdfViewerEnabled");

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
  if (originalPdfViewer) Object.defineProperty(navigator, "pdfViewerEnabled", originalPdfViewer);
  else Reflect.deleteProperty(navigator, "pdfViewerEnabled");
  vi.restoreAllMocks();
  invoke.mockReset();
});

function mount(path: string, pdfViewerEnabled = true) {
  Object.defineProperty(navigator, "pdfViewerEnabled", { configurable: true, value: pdfViewerEnabled });
  const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test-media");
  const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const mime = fileMediaType(path);
  if (!mime) throw new Error("Unexpected unsupported fixture");
  dispose = render(() => <FileMediaTab taskId="task" path={path} mime={mime} />, document.body);
  return { createUrl, revokeUrl };
}

test("renders an SVG through an image URL and offers fit, actual size and zoom", async () => {
  invoke.mockResolvedValue(new Uint8Array([1, 2, 3]).buffer);
  const { createUrl, revokeUrl } = mount("art/logo.SVG");

  const image = await vi.waitFor(() => {
    const element = document.querySelector("img");
    expect(element?.getAttribute("src")).toBe("blob:test-media");
    return element!;
  });
  expect(createUrl.mock.calls[0]?.[0]).toMatchObject({ type: "image/svg+xml" });
  expect(document.querySelector("svg, iframe, object")).toBeNull();
  Object.defineProperty(image, "naturalWidth", { value: 240 });
  image.dispatchEvent(new Event("load"));
  const buttons = [...document.querySelectorAll("button")];
  buttons.find((button) => button.textContent === "100%")?.click();
  expect(image.style.width).toBe("240px");
  buttons.find((button) => button.getAttribute("aria-label") === "Zoom in")?.click();
  expect(image.style.width).toBe("300px");
  expect(document.querySelector("output")?.textContent).toBe("125%");
  buttons.find((button) => button.textContent === "Fit")?.click();
  expect(image.classList.contains("file-media-fit")).toBe(true);
  expect(image.style.width).toBe("");
  dispose?.();
  dispose = undefined;
  expect(revokeUrl).toHaveBeenCalledWith("blob:test-media");
});

test("displays PDF in the built-in frame when available", async () => {
  invoke.mockResolvedValue([37, 80, 68, 70]);
  const { createUrl } = mount("docs/notes.pdf");

  await vi.waitFor(() => expect(document.querySelector("iframe")?.getAttribute("src")).toBe("blob:test-media"));
  expect(createUrl.mock.calls[0]?.[0]).toMatchObject({ type: "application/pdf" });
});

test("opens a PDF in the system default viewer when inline support is unavailable", () => {
  invoke.mockResolvedValue(undefined);
  mount("docs/notes.pdf", false);

  expect(document.querySelector("iframe")).toBeNull();
  const button = [...document.querySelectorAll("button")].find((item) => item.textContent === "Open outside Brachio");
  expect(button).toBeDefined();
  button?.click();
  expect(invoke).toHaveBeenCalledExactlyOnceWith("task_open_in_editor", {
    id: "task", path: "docs/notes.pdf", editor: null, line: null,
  });
});

test("revokes a URL that arrives after its tab was released", async () => {
  let finish: (bytes: number[]) => void = () => {};
  invoke.mockReturnValue(new Promise<number[]>((resolve) => { finish = resolve; }));
  const { revokeUrl } = mount("image.png");

  dispose?.();
  dispose = undefined;
  finish([1]);
  await vi.waitFor(() => expect(revokeUrl).toHaveBeenCalledWith("blob:test-media"));
});

test("a file tab opens SVG directly through the media reader", async () => {
  invoke.mockResolvedValue([1]);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:svg");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  dispose = render(() => (
    <FileTab taskId="task" root="/worktree" tab={{ id: "file", kind: "file", shell: null, target: "art/logo.svg" }}
      tabKey="task:file" state={undefined} saveState={() => {}} setDirty={() => {}} />
  ), document.body);

  await vi.waitFor(() => expect(document.querySelector("img")?.getAttribute("src")).toBe("blob:svg"));
  expect(invoke).toHaveBeenCalledExactlyOnceWith("task_file_media", { id: "task", path: "art/logo.svg" });
});
