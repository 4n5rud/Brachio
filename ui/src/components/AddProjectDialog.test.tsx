// @vitest-environment jsdom
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";
import { t } from "../i18n";
import { cancelClone, cloneProject, watchCloneProgress } from "../lib/workspace";
import { AddProjectDialog } from "./AddProjectDialog";

vi.mock("../lib/workspace", () => ({
  cancelClone: vi.fn(async () => {}),
  cloneProject: vi.fn(),
  initProject: vi.fn(),
  watchCloneProgress: vi.fn(),
}));

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.clearAllMocks();
  localStorage.clear();
  document.body.replaceChildren();
});

function click(text: string) {
  const button = [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === text);
  if (!button) throw new Error(`Missing button: ${text}`);
  button.click();
}

function start() {
  const unwatch = vi.fn();
  let register!: (stopListening: () => void) => void;
  vi.mocked(watchCloneProgress).mockReturnValue(new Promise((resolve) => { register = resolve; }));
  localStorage.setItem("brachio.projectParent", "/projects");
  dispose = render(() => <AddProjectDialog mode="clone" onAdded={vi.fn()} onClose={vi.fn()} />, document.body);
  const input = document.querySelector<HTMLInputElement>('input[placeholder^="https:"]');
  if (!input) throw new Error("Missing clone URL");
  input.value = "https://github.com/example/project.git";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  click(t("project.clone"));
  expect(watchCloneProgress).toHaveBeenCalledOnce();
  return { unwatch, finishRegistration: () => register(unwatch) };
}

test("Stop during listener registration prevents clone submission", async () => {
  const { unwatch, finishRegistration } = start();
  click(t("project.stopClone"));
  finishRegistration();
  await vi.waitFor(() => expect(unwatch).toHaveBeenCalledOnce());
  expect(cloneProject).not.toHaveBeenCalled();
});

test("disposing during listener registration prevents clone submission", async () => {
  const { unwatch, finishRegistration } = start();
  dispose?.();
  dispose = undefined;
  finishRegistration();
  await vi.waitFor(() => expect(unwatch).toHaveBeenCalledOnce());
  expect(cloneProject).not.toHaveBeenCalled();
});

test("Stop after submission cancels the submitted job and releases the listener", async () => {
  const { unwatch, finishRegistration } = start();
  let reject!: (reason: string) => void;
  vi.mocked(cloneProject).mockReturnValue(new Promise((_resolve, fail) => { reject = fail; }));
  finishRegistration();
  await vi.waitFor(() => expect(cloneProject).toHaveBeenCalledOnce());
  click(t("project.stopClone"));
  const submitted = vi.mocked(cloneProject).mock.calls[0];
  if (!submitted) throw new Error("Missing clone submission");
  expect(cancelClone).toHaveBeenCalledExactlyOnceWith(submitted[0]);
  reject("cancelled");
  await vi.waitFor(() => expect(unwatch).toHaveBeenCalledOnce());
});
