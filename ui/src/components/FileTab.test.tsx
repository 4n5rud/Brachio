// @vitest-environment jsdom
import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, describe, expect, test, vi } from "vitest";
import { FileTab } from "./FileTab";
import { ConfirmHost } from "./ui/ConfirmDialog";
import { recordTurnBoundary } from "../lib/checkpoints";
import { isMac } from "../lib/shortcut";
import { clearSelectionRequest, selectionRequest } from "../lib/selection-send";
import { openFileWatch } from "../lib/open-file-watch";
import type { TaskTab } from "../lib/task-tabs";
import { setEditorAutosaveEnabled } from "../lib/editor-settings";
import { forgetTabState, saveTabState } from "../lib/tab-content";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

// jsdom has no layout; the editor measures text ranges after it draws.
const noRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects = noRects;
Range.prototype.getBoundingClientRect = () => new DOMRect();

const VERSION ={ size: 9, modifiedMs: 1, hash: "h1" };
const tab: TaskTab = { id: "f1", kind: "file", shell: null, target: "src/a.txt" };

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  invoke.mockReset();
  vi.unstubAllGlobals();
  clearSelectionRequest();
  setEditorAutosaveEnabled(false);
  forgetTabState("t1:file-f1");
});

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** Answers the backend commands the tab uses; `read` is what `task_file_read` resolves or rejects with. */
function backend(read: () => Promise<unknown>, extra: Record<string, (args: Record<string, unknown>) => unknown> = {}) {
  invoke.mockImplementation((command: string, args: Record<string, unknown>) => {
    if (command === "task_file_read") return read();
    if (command === "task_file_write") return Promise.resolve({ size: 1, modifiedMs: 2, hash: "h2" });
    if (command === "task_file_check") return Promise.resolve({ status: "unchanged", version: VERSION });
    const handler = extra[command];
    return handler ? Promise.resolve(handler(args)) : Promise.reject(new Error(`unexpected ${command}`));
  });
}

function mountTab(state?: unknown, target = tab.target) {
  const dirty: boolean[] = [];
  let saved: unknown;
  const root = document.createElement("div");
  document.body.append(root);
  const [shown, setShown] = createSignal(true);
  dispose = render(() => (
    <><ConfirmHost />{shown() && (
      <FileTab taskId="t1" root="/w" tab={{ ...tab, target }} tabKey="t1:file-f1" state={saved ?? state}
        saveState={(next) => { saved = next; saveTabState("t1:file-f1", next); }} setDirty={(value) => dirty.push(value)} />
    )}</>
  ), root);
  const view = () => {
    const element = root.querySelector<HTMLElement>(".cm-editor");
    return element ? EditorView.findFromDOM(element) : null;
  };
  const save = () => root.querySelector(".file-tab")?.dispatchEvent(new KeyboardEvent("keydown", {
    key: "s", bubbles: true, ctrlKey: !isMac, metaKey: isMac,
  }));
  return { root, dirty, view, save, hide: () => setShown(false), show: () => setShown(true), saved: () => saved };
}

const writes = () => invoke.mock.calls.filter(([command]) => command === "task_file_write");

describe("byte-faithful saving", () => {
  test("an edit is saved with the line ending, byte order mark and final newlines the file had", async () => {
    backend(() => Promise.resolve({ text: "one\ntwo\n\n", version: VERSION, lineEnding: "crlf", bom: true }));
    const tab = mountTab();
    await settle();
    const view = tab.view();
    expect(view?.state.doc.toString()).toBe("one\ntwo\n\n");
    view?.dispatch({ changes: { from: 3, insert: "!" } });
    tab.save();
    await settle();
    expect(writes()).toEqual([["task_file_write", {
      id: "t1", path: "src/a.txt", text: "one!\ntwo\n\n", expected: VERSION, lineEnding: "crlf", bom: true,
    }]]);
    expect(tab.dirty.at(-1)).toBe(false);
  });

  test("a file nobody touched, or whose edits were undone, is not written", async () => {
    const text = "no final newline\twith a tab  ";
    backend(() => Promise.resolve({ text, version: VERSION, lineEnding: "lf", bom: false }));
    const tab = mountTab();
    await settle();
    tab.save();
    await settle();
    expect(writes()).toEqual([]);
    const view = tab.view();
    view?.dispatch({ changes: { from: 0, to: 2, insert: "a\r\nb" } });
    expect(tab.dirty.at(-1)).toBe(true);
    // A pasted Windows line end becomes a plain one in the editor; the file's own ending is put back on save.
    expect(view?.state.doc.toString().includes("\r")).toBe(false);
    if (view) undo(view);
    expect(view?.state.doc.toString()).toBe(text);
    expect(tab.dirty.at(-1)).toBe(false);
    tab.save();
    await settle();
    expect(writes()).toEqual([]);
  });

  test("a refused save keeps the edits and says nothing was written", async () => {
    backend(() => Promise.resolve({ text: "a\n", version: VERSION, lineEnding: "lf", bom: false }));
    const tab = mountTab();
    await settle();
    invoke.mockImplementationOnce(() => Promise.reject(new Error("conflict: The file changed since it was opened. Nothing was written.")));
    tab.view()?.dispatch({ changes: { from: 1, insert: "b" } });
    tab.save();
    await settle();
    expect(tab.dirty.at(-1)).toBe(true);
    expect(tab.root.querySelector(".notice")?.textContent).toContain("nothing was written");
    expect(tab.view()?.state.doc.toString()).toBe("ab\n");
  });
});

describe("unsaved edits", () => {
  test("survive the view being released and shown again", async () => {
    backend(() => Promise.resolve({ text: "a\n", version: VERSION, lineEnding: "lf", bom: false }));
    const tab = mountTab();
    await settle();
    tab.view()?.dispatch({ changes: { from: 1, insert: "bc" } });
    tab.hide();
    expect(tab.saved()).toBeDefined();
    tab.show();
    await settle();
    expect(tab.view()?.state.doc.toString()).toBe("abc\n");
    expect(tab.dirty.at(-1)).toBe(true);
    // Shown from what was kept, not read again.
    expect(invoke.mock.calls.filter(([command]) => command === "task_file_read")).toHaveLength(1);
  });
});

test("leaving a tab writes a pending autosave at once, and closing the tab does not", async () => {
  setEditorAutosaveEnabled(true);
  backend(() => Promise.resolve({ text: "a\n", version: VERSION, lineEnding: "lf", bom: false }));
  const tab = mountTab();
  await settle();
  tab.view()?.dispatch({ changes: { from: 1, insert: "b" } });
  tab.hide();
  // A close forgets the tab's state in the same turn.
  forgetTabState("t1:file-f1");
  await settle();
  expect(writes()).toEqual([]);
  tab.show();
  await settle();
  tab.hide();
  await settle();
  expect(writes()).toEqual([["task_file_write", {
    id: "t1", path: "src/a.txt", text: "ab\n", expected: VERSION, lineEnding: "lf", bom: false,
  }]]);
  expect(tab.dirty.at(-1)).toBe(false);
});

describe("changes on disk", () => {
  const changed = { status: "changed", version: { size: 4, modifiedMs: 3, hash: "h3" } };

  test("reload a tab without unsaved edits quietly", async () => {
    let text = "one\n";
    backend(() => Promise.resolve({ text, version: VERSION, lineEnding: "lf", bom: false }));
    const tab = mountTab();
    await settle();
    tab.view()?.dispatch({ selection: { anchor: 2 } });
    text = "one\ntwo\n";
    invoke.mockImplementationOnce(() => Promise.resolve(changed));
    openFileWatch.recheck("t1");
    await settle();
    expect(tab.view()?.state.doc.toString()).toBe("one\ntwo\n");
    expect(tab.view()?.state.selection.main.anchor).toBe(2);
    expect([...tab.root.querySelectorAll(".cm-disk-changed")].map((line) => line.textContent)).toEqual(["two"]);
    expect(tab.root.querySelector(".notice")).toBeNull();
    tab.hide();
    tab.show();
    await settle();
    expect(tab.root.querySelector(".cm-disk-changed")).toBeNull();
  });

  test("leave unsaved edits alone and say the file changed", async () => {
    backend(() => Promise.resolve({ text: "one\n", version: VERSION, lineEnding: "lf", bom: false }));
    const tab = mountTab();
    await settle();
    tab.view()?.dispatch({ changes: { from: 0, insert: "my " } });
    invoke.mockImplementationOnce(() => Promise.resolve(changed));
    openFileWatch.recheck("t1");
    await settle();
    expect(tab.view()?.state.doc.toString()).toBe("my one\n");
    expect(tab.root.querySelector(".notice")?.textContent).toContain("Changed on disk");
  });

  const click = (root: ParentNode, label: string) => {
    const button = Array.from(root.querySelectorAll("button")).find((button) => button.textContent?.trim() === label);
    expect(button).toBeDefined();
    button?.click();
  };

  async function openConflict() {
    const disk = { text: "their text\n", version: changed.version, lineEnding: "lf", bom: false };
    let file = { ...disk, text: "original\n", version: VERSION };
    backend(() => Promise.resolve(file));
    const tab = mountTab();
    await settle();
    tab.view()?.dispatch({ changes: { from: 0, to: 8, insert: "my text" } });
    file = disk;
    invoke.mockImplementationOnce(() => Promise.resolve(changed));
    openFileWatch.recheck("t1");
    await settle();
    return { ...tab, disk };
  }

  test("compare shows both versions and take theirs requires confirmation", async () => {
    const tab = await openConflict();
    click(tab.root, "Compare with disk");
    await settle();
    const diff = document.body.querySelector(".diff");
    expect(diff?.querySelector(".drow.del")?.textContent).toContain("their text");
    expect(diff?.querySelector(".drow.add")?.textContent).toContain("my text");
    expect(writes()).toEqual([]);
    const comparison = document.body.querySelector('[role="dialog"]');
    expect(comparison).not.toBeNull();
    click(comparison!, "Close");

    click(tab.root, "Take theirs");
    await settle();
    expect(tab.view()?.state.doc.toString()).toBe("my text\n");
    click(document.body.querySelector('[role="alertdialog"]')!, "Discard and reload");
    await settle();
    expect(tab.view()?.state.doc.toString()).toBe("their text\n");
    expect(tab.dirty.at(-1)).toBe(false);
    expect(writes()).toEqual([]);
  });

  test("keep mine saves only against the disk version fetched before confirmation", async () => {
    const tab = await openConflict();
    click(tab.root, "Keep mine");
    await settle();
    expect(writes()).toEqual([]);
    const confirmation = document.body.querySelector('[role="alertdialog"]');
    expect(confirmation).not.toBeNull();
    click(confirmation!, "Keep mine");
    await settle();
    expect(writes()).toEqual([["task_file_write", {
      id: "t1", path: "src/a.txt", text: "my text\n", expected: tab.disk.version, lineEnding: "lf", bom: false,
    }]]);
  });

  test("when the original disappears, save a new file without changing the draft", async () => {
    backend(() => Promise.resolve({ text: "a\n", version: VERSION, lineEnding: "crlf", bom: true }), {
      task_file_save_copy: () => undefined,
    });
    const tab = mountTab();
    await settle();
    tab.view()?.dispatch({ changes: { from: 1, insert: "b" } });
    invoke.mockImplementationOnce(() => Promise.resolve({ status: "missing" }));
    openFileWatch.recheck("t1");
    await settle();
    click(tab.root, "Save as new");
    const dialog = document.body.querySelector('[role="dialog"]');
    const input = dialog?.querySelector("input");
    expect(input).not.toBeNull();
    input!.value = "draft.txt";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    click(dialog!, "Save as new");
    await settle();
    expect(invoke).toHaveBeenCalledWith("task_file_save_copy", {
      id: "t1", path: "draft.txt", text: "ab\n", lineEnding: "crlf", bom: true,
    });
    expect(tab.view()?.state.doc.toString()).toBe("ab\n");
    expect(writes()).toEqual([]);
  });
});

describe("files the editor cannot edit", () => {
  test("a file over the limit opens read-only from its start, with a notice", async () => {
    backend(() => Promise.reject(new Error("too_large: The file is too large to edit here.")), {
      task_file_read_head: () => ({ text: "start of a big file\n", truncated: true, size: 3 * 1024 * 1024 }),
    });
    const tab = mountTab();
    await settle();
    const view = tab.view();
    expect(view?.state.doc.toString()).toBe("start of a big file\n");
    expect(view?.state.readOnly).toBe(true);
    expect(tab.root.querySelector(".notice")?.textContent).toContain("Read-only");
    tab.save();
    await settle();
    expect(writes()).toEqual([]);
  });

  test("a binary or non-UTF-8 file shows a message instead of an editor", async () => {
    backend(() => Promise.reject(new Error("not_text: The file is not UTF-8 text.")));
    const tab = mountTab();
    await settle();
    expect(tab.view()).toBeNull();
    expect(tab.root.textContent).toContain("not UTF-8 text");
  });
});


test("opens SVG as an image and releases the media URL when the tab hides", async () => {
  backend(() => Promise.reject(new Error("not_text: binary")), {
    task_file_media: () => [1, 2, 3],
  });
  const create = vi.fn(() => "blob:preview");
  const revoke = vi.fn();
  vi.stubGlobal("URL", Object.assign(class extends URL {}, {
    createObjectURL: create,
    revokeObjectURL: revoke,
  }));
  const opened = mountTab(undefined, "diagram.SVG");
  await settle();
  expect(invoke).toHaveBeenCalledWith("task_file_media", { id: "t1", path: "diagram.SVG" });
  expect(opened.root.querySelector("img")?.getAttribute("src")).toBe("blob:preview");
  expect(opened.root.querySelector("svg, iframe")).toBeNull();
  expect(create.mock.calls).toHaveLength(1);
  opened.hide();
  expect(revoke).toHaveBeenCalledWith("blob:preview");
});

test("switches between fitting, actual size and image zoom", async () => {
  vi.stubGlobal("URL", Object.assign(class extends URL {}, {
    createObjectURL: vi.fn(() => "blob:preview"),
    revokeObjectURL: vi.fn(),
  }));
  backend(() => Promise.reject(new Error("not_text: binary")), { task_file_media: () => [1] });
  const { root } = mountTab(undefined, "picture.webp");
  await settle();
  const image = root.querySelector("img")!;
  Object.defineProperty(image, "naturalWidth", { value: 800 });
  image.dispatchEvent(new Event("load"));

  const controls = Array.from(root.querySelectorAll<HTMLButtonElement>(".media-zoom button"));
  const [fit, actual, , zoomIn] = controls;
  expect(image.classList.contains("media-image-fit")).toBe(true);
  actual?.click();
  expect(image.style.width).toBe("800px");
  zoomIn?.click();
  expect(image.style.width).toBe("1000px");
  fit?.click();
  expect(image.style.width).toBe("");
  expect(image.classList.contains("media-image-fit")).toBe(true);
});

test("offers the system viewer when native PDF preview is unavailable", async () => {
  backend(() => Promise.reject(new Error("not_text: binary")), { task_open_in_editor: () => undefined });
  const opened = mountTab(undefined, "report.pdf");
  await settle();
  expect(invoke).not.toHaveBeenCalledWith("task_file_media", expect.anything());
  expect(opened.root.querySelector("iframe")).toBeNull();
  opened.root.querySelector<HTMLButtonElement>("button")?.click();
  expect(invoke).toHaveBeenCalledWith("task_open_in_editor", {
    id: "t1", path: "report.pdf", editor: null, line: null,
  });
});

test("uses the web view PDF viewer when supported and releases its URL", async () => {
  vi.stubGlobal("navigator", { pdfViewerEnabled: true });
  const revoke = vi.fn();
  vi.stubGlobal("URL", Object.assign(class extends URL {}, {
    createObjectURL: vi.fn(() => "blob:report"),
    revokeObjectURL: revoke,
  }));
  backend(() => Promise.reject(new Error("not_text: binary")), {
    task_file_media: () => [1, 2, 3],
  });

  const opened = mountTab(undefined, "document.pdf");
  await settle();
  expect(opened.root.querySelector("iframe")?.getAttribute("src")).toBe("blob:report");
  opened.hide();
  expect(revoke).toHaveBeenCalledWith("blob:report");
});

test("releases a preview fetched after the tab was hidden", async () => {
  let finish!: (value: number[]) => void;
  const download = new Promise<number[]>((resolve) => { finish = resolve; });
  const revoke = vi.fn();
  vi.stubGlobal("URL", Object.assign(class extends URL {}, {
    createObjectURL: vi.fn(() => "blob:late-image"),
    revokeObjectURL: revoke,
  }));
  backend(() => Promise.reject(new Error("not_text: binary")), {
    task_file_media: () => download,
  });

  const opened = mountTab(undefined, "image.png");
  await settle();
  expect(invoke).toHaveBeenCalledWith("task_file_media", { id: "t1", path: "image.png" });
  opened.hide();
  finish([1, 2, 3]);
  await settle();
  expect(opened.root.querySelector("img")).toBeNull();
  expect(revoke).toHaveBeenCalledWith("blob:late-image");
});

test("offers a file reference for the chosen lines without sending their text", async () => {
  backend(() => Promise.resolve({ text: "one\ntwo\nthree\n", version: VERSION, lineEnding: "lf", bom: false }));
  const opened = mountTab(undefined, "src/a b.txt");
  await settle();
  expect(opened.root.querySelector(".file-selection-draft")).toBeNull();
  opened.view()?.dispatch({ selection: { anchor: 4, head: 8 } });
  const button = opened.root.querySelector<HTMLButtonElement>(".file-selection-draft");
  expect(button).not.toBeNull();
  button?.click();
  expect(selectionRequest()).toMatchObject({
    taskId: "t1", sourceKey: "t1:file-f1", format: "reference",
    text: '@"src/a b.txt"\nSelected lines 2\n',
  });
  expect(writes()).toEqual([]);
});

test("shows HEAD changes separately from a newly completed agent turn", async () => {
  let headPatch = "@@ -1 +1 @@\n-old\n+one";
  let turn: { id: string; patch: string } | null = null;
  backend(() => Promise.resolve({ text: "one\ntwo\n", version: VERSION, lineEnding: "lf", bom: false }), {
    task_file_editor_changes: () => ({ headPatch, untracked: false, turn }),
    task_checkpoint_turn: () => true,
  });
  const opened = mountTab();
  await settle();
  expect(opened.root.querySelector(".cm-git-gutter .cm-git-modified")).not.toBeNull();
  expect(opened.root.querySelector(".cm-agent-turn-changed")).toBeNull();

  headPatch += "\n@@ -2,0 +2 @@\n+two";
  turn = { id: "latest", patch: "@@ -2,0 +2 @@\n+two" };
  await recordTurnBoundary("t1", false);
  await settle();
  expect(opened.root.querySelector(".cm-git-gutter .cm-git-added")).not.toBeNull();
  expect(opened.root.querySelector(".cm-agent-turn-changed")?.textContent).toBe("two");
});

test("Markdown preview follows edits and toggles one task marker without rewriting the note", async () => {
  const source = "---\ntitle: Test\n---\n\n# Heading\n\n- [ ] Item\n\n<script>alert(1)</script>\n\n![Remote](https://example.invalid/photo.png)\n\n[Other](../other.md)\n";
  backend(() => Promise.resolve({ text: source, version: VERSION, lineEnding: "lf", bom: false }));
  const opened = mountTab(undefined, "notes/test.md");
  await settle();
  const toggle = Array.from(opened.root.querySelectorAll("button")).find((button) => button.textContent === "Preview");
  toggle?.click();
  await settle();
  const preview = opened.root.querySelector(".markdown-preview");
  expect(preview?.querySelector("h1")?.textContent).toBe("Heading");
  expect(preview?.querySelector("script, img")).toBeNull();
  expect(preview?.textContent).toContain("<script>alert(1)</script>");
  expect(preview?.querySelector('details[open]')).toBeNull();
  const checkbox = preview?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  expect(checkbox?.checked).toBe(false);
  checkbox?.click();
  expect(opened.view()?.state.doc.toString()).toBe(source.replace("[ ]", "[x]"));
  const linkHandler = vi.fn();
  window.addEventListener("brachio-open-content-tab", linkHandler, { once: true });
  preview?.querySelector<HTMLButtonElement>(".markdown-rendered .markdown-link")?.click();
  expect(linkHandler.mock.calls[0]?.[0].detail).toEqual({ taskId: "t1", kind: "file", target: "other.md" });
  expect(writes()).toEqual([]);
});

test("opens a wiki link from a note and lists inbound links on demand", async () => {
  backend(() => Promise.resolve({ text: "[[Plan]]\n", version: VERSION, lineEnding: "lf", bom: false }), {
    task_files: () => ["Note.md", "Docs/Plan.md", "Daily.md"],
    task_note_sources: () => ({ sources: [{ path: "Daily.md", text: "[[Note]]" }], scanned: 1, skippedTooLarge: 0, skippedUnreadable: 0, deferred: [] }),
  });
  const opened = mountTab(undefined, "Note.md");
  await settle();
  Array.from(opened.root.querySelectorAll("button")).find((button) => button.textContent === "Preview")?.click();
  await settle();
  expect(invoke).not.toHaveBeenCalledWith("task_note_sources", expect.anything());
  const picker = vi.fn();
  window.addEventListener("brachio-open-content-tab", picker, { once: true });
  opened.root.querySelector<HTMLButtonElement>(".markdown-rendered .markdown-link")?.click();
  await settle();
  expect(picker.mock.calls[0]?.[0].detail.target).toBe("Docs/Plan.md");

  const backlinks = opened.root.querySelector<HTMLDetailsElement>(".markdown-backlinks");
  expect(backlinks).not.toBeNull();
  if (backlinks) backlinks.open = true;
  await settle();
  expect(backlinks?.querySelector("button")?.textContent).toBe("Daily.md");
});

test("backlinks warn instead of claiming none when some notes could not be checked", async () => {
  backend(() => Promise.resolve({ text: "hello\n", version: VERSION, lineEnding: "lf", bom: false }), {
    task_files: () => ["Note.md", "Big.md"],
    task_note_sources: () => ({ sources: [], scanned: 0, skippedTooLarge: 1, skippedUnreadable: 0, deferred: [] }),
  });
  const opened = mountTab(undefined, "Note.md");
  await settle();
  Array.from(opened.root.querySelectorAll("button")).find((button) => button.textContent === "Preview")?.click();
  await settle();
  const backlinks = opened.root.querySelector<HTMLDetailsElement>(".markdown-backlinks");
  if (backlinks) backlinks.open = true;
  await settle();
  expect(backlinks?.textContent).toContain("1 notes could not be checked");
  expect(backlinks?.textContent).not.toContain("No backlinks");
});
