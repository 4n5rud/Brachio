// @vitest-environment jsdom
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setLocale } from "../i18n";
import { clearReviewNotes, reviewNotes } from "../lib/review-notes";
import { ReviewPane } from "./ReviewPane";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const file = (path: string, line: string) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${line}\n`;
const changes = (patch: string) => ({ patch, staged: [], untracked: [], conflicts: [], truncated: false });

let dispose: (() => void) | undefined;
let root: HTMLElement;
beforeEach(() => {
  setLocale("en");
  invoke.mockReset();
  invoke.mockResolvedValue(changes(file("a.ts", "first") + file("b.ts", "second")));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.assign(window, { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
});
afterEach(() => { dispose?.(); clearReviewNotes("t"); document.body.innerHTML = ""; });

async function mount(over: Partial<Parameters<typeof ReviewPane>[0]> = {}) {
  root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <ReviewPane taskId="t" mode="full" turnActive={false} targets={[{ key: "t:agent", label: "Claude Code" }]}
    isWorking={() => false} onSend={async () => undefined} {...over} />, root);
  await vi.waitFor(() => expect(root.querySelector(".diff")).not.toBeNull());
}
const button = (label: string) => [...root.querySelectorAll("button")].find((item) => item.textContent === label);
const startComment = (text: string) => {
  root.querySelector<HTMLButtonElement>(".drow.add button.ln")!.click();
  const field = root.querySelector("textarea")!;
  field.value = text;
  field.dispatchEvent(new InputEvent("input", { bubbles: true }));
};
const comment = (text: string) => {
  startComment(text);
  root.querySelector("form")!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
};

test("comments from several files go to the agent in one message and are then cleared", async () => {
  const onSend = vi.fn(async () => undefined);
  await mount({ onSend });
  comment("rename this");
  [...root.querySelectorAll<HTMLButtonElement>("button.file-row")][1]!.click();
  comment("add a test");
  expect(root.querySelector(".review-send span")?.textContent).toBe("Comments: 2");
  button("Send comments")!.click();
  await vi.waitFor(() => expect(reviewNotes("t")).toHaveLength(0));
  expect(onSend).toHaveBeenCalledOnce();
  const [key, text] = onSend.mock.calls[0] as unknown as [string, string];
  expect(key).toBe("t:agent");
  expect(text.split("\n\n").slice(1)).toEqual(["1. a.ts:1 (after)\n> +first\nrename this", "2. b.ts:1 (after)\n> +second\nadd a test"]);
});

test("comments that could not be sent stay, with the reason", async () => {
  await mount({ onSend: async () => "The agent has ended." });
  comment("rename this");
  button("Send comments")!.click();
  await vi.waitFor(() => expect(root.querySelector(".notice-error")?.textContent).toContain("The agent has ended."));
  expect(reviewNotes("t")).toHaveLength(1);
  expect(button("Send again")?.disabled).toBe(false);
});

test("nothing can be sent while the agent works", async () => {
  await mount({ isWorking: () => true });
  comment("rename this");
  expect(button("Send comments")?.disabled).toBe(true);
});

test("switching files keeps a comment being written", async () => {
  await mount();
  startComment("half written");
  [...root.querySelectorAll<HTMLButtonElement>("button.file-row")][1]!.click();
  expect(reviewNotes("t").map((note) => note.text)).toEqual(["half written"]);
});

test("a turn that ends while writing offers the new changes, and a comment on a changed line is kept", async () => {
  const [active, setActive] = createSignal(true);
  root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <ReviewPane taskId="t" mode="full" turnActive={active()} targets={[{ key: "t:agent", label: "Claude Code" }]}
    isWorking={() => false} onSend={async () => undefined} />, root);
  await vi.waitFor(() => expect(root.querySelector(".diff")).not.toBeNull());
  startComment("about the old line");
  invoke.mockResolvedValue(changes(file("a.ts", "rewritten")));
  setActive(false);
  expect(invoke).toHaveBeenCalledOnce();
  button("Show new changes")!.click();
  await vi.waitFor(() => expect(root.querySelector(".review-detached p:not(.note)")?.textContent).toBe("about the old line"));
  expect(root.querySelector(".diff")?.textContent).toContain("rewritten");
});

test("a failed second read keeps the diff on screen", async () => {
  await mount();
  invoke.mockRejectedValue("broken tree");
  root.querySelector<HTMLButtonElement>('[aria-label="Refresh"]')?.click();
  await vi.waitFor(() => expect(root.querySelector(".notice-error")).not.toBeNull());
  expect(root.querySelector(".diff")?.textContent).toContain("first");
});
