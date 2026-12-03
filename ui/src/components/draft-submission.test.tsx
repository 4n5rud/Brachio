// @vitest-environment jsdom
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";
import { t } from "../i18n";
import { addCue } from "../lib/cues";
import { clearTabQueue, queuedPrompts } from "../lib/prompt-queue";
import { CuesDialog } from "./CuesDialog";
import { PromptQueue } from "./PromptQueue";

vi.mock("../lib/cues", () => ({ addCue: vi.fn(), cuesOf: () => [], deleteCue: vi.fn() }));

const tabKey = "draft-submission-test";
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  clearTabQueue(tabKey);
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function edit(selector: string, value: string) {
  const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
  if (!field) throw new Error(`Missing field: ${selector}`);
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  return field;
}

function button(text: string) {
  const control = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === text);
  if (!control) throw new Error(`Missing button: ${text}`);
  return control;
}

test("pending steering cannot queue the same text and preserves edits", async () => {
  let finish!: (sent: boolean) => void;
  const steer = vi.fn((_text: string) => new Promise<boolean>((resolve) => { finish = resolve; }));
  dispose = render(() => <PromptQueue tabKey={tabKey} agent="codex" tone="working" onSteer={steer} />, document.body);
  const field = edit("textarea", "Original");
  button(t("queue.steerButton")).click();
  button(t("queue.addButton")).click();
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
  expect(queuedPrompts(tabKey)).toEqual([]);
  edit("textarea", "New draft");
  finish(true);
  await vi.waitFor(() => expect(button(t("queue.steerButton")).disabled).toBe(false));
  expect(steer).toHaveBeenCalledExactlyOnceWith("Original");
  expect(field.value).toBe("New draft");
  button(t("queue.addButton")).click();
  expect(queuedPrompts(tabKey).map((item) => item.text)).toEqual(["New draft"]);
});

test("a failed steer leaves the submitted draft available to retry", async () => {
  const steer = vi.fn(async (_text: string) => false);
  dispose = render(() => <PromptQueue tabKey={tabKey} agent="codex" tone="working" onSteer={steer} />, document.body);
  const field = edit("textarea", "Retry this");
  button(t("queue.steerButton")).click();
  await vi.waitFor(() => expect(button(t("queue.steerButton")).disabled).toBe(false));
  expect(field.value).toBe("Retry this");
});

test("saving a cue preserves the form when the body has been edited", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  let finish!: () => void;
  vi.mocked(addCue).mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
  dispose = render(() => <CuesDialog repoId="repo" repoName="Project" onClose={() => {}} />, document.body);
  const label = edit(".modal input", "Label");
  const body = edit(".modal textarea", "Original");
  button(t("cue.add")).click();
  edit(".modal textarea", "New body");
  finish();
  await vi.waitFor(() => expect(button(t("cue.add")).disabled).toBe(false));
  expect(addCue).toHaveBeenCalledExactlyOnceWith("repo", "prompt", "Label", "Original");
  expect(label.value).toBe("Label");
  expect(body.value).toBe("New body");
});
