// @vitest-environment jsdom
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";
import { TaskGitActions } from "./TaskGitActions";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

let dispose: (() => void) | undefined;
afterEach(() => { dispose?.(); document.body.innerHTML = ""; });

function open(taskId: string) {
  dispose?.();
  document.body.innerHTML = "";
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => (
    <TaskGitActions taskId={taskId} runner={{ busy: () => false, run: async () => undefined }}
      files={[]} staged={[]} untracked={[]} conflicts={[]} onDraft={async () => true} />
  ), root);
  const [message, body] = root.querySelectorAll("textarea");
  return [message!, root.querySelector<HTMLInputElement>("input[type=text]")!, body!] as const;
}

test("typed commit and pull request text stay with their task", () => {
  const fields = open("a");
  ["fix the thing", "Fix the thing", "Details"].forEach((text, index) => {
    fields[index]!.value = text;
    fields[index]!.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
  expect(open("b").map((field) => field.value)).toEqual(["", "", ""]);
  expect(open("a").map((field) => field.value)).toEqual(["fix the thing", "Fix the thing", "Details"]);
});

test("commit waits for staged files unless Git stopped in a merge", () => {
  const commitEnabled = (taskId: string, staged: string[], operation: "merge" | null) => {
    dispose?.();
    document.body.innerHTML = "";
    const root = document.createElement("div");
    document.body.append(root);
    dispose = render(() => (
      <TaskGitActions taskId={taskId} runner={{ busy: () => false, run: async () => undefined }}
        files={[]} staged={staged} untracked={[]} conflicts={[]} operation={operation} onDraft={async () => true} />
    ), root);
    const message = root.querySelector("textarea")!;
    message.value = "fix the thing";
    message.dispatchEvent(new InputEvent("input", { bubbles: true }));
    return !root.querySelector<HTMLButtonElement>("button.button-primary")!.disabled;
  };
  expect(commitEnabled("c", [], null)).toBe(false);
  expect(commitEnabled("d", ["a.ts"], null)).toBe(true);
  expect(commitEnabled("e", [], "merge")).toBe(true);
});
