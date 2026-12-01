// @vitest-environment jsdom
import { render } from "solid-js/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { t } from "../../i18n";
import { AlertSoundSettings } from "./AlertSoundSettings";

const { previewAlertSound } = vi.hoisted(() => ({ previewAlertSound: vi.fn() }));
vi.mock("../../lib/alert-sound", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/alert-sound")>()),
  previewAlertSound,
}));

let dispose: (() => void) | undefined;

function open() {
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <AlertSoundSettings />, root);
  return root;
}
/** The first error line on the screen (the finished-sound file row), or "" when there is none. */
const hintOf = (root: HTMLElement) => root.querySelector<HTMLElement>(".setting-row-error")?.textContent ?? "";
const playButton = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === t("sound.test"))!;
async function pick(root: HTMLElement, name: string) {
  const input = root.querySelector<HTMLInputElement>("input[type=file]")!;
  const file = new File([new Uint8Array([1, 2, 3])], name, { type: "audio/wav" });
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await vi.waitFor(() => expect(root.textContent).toContain(name));
}

beforeEach(() => {
  localStorage.clear();
  previewAlertSound.mockReset();
});
afterEach(() => {
  dispose?.();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

test("a failed preview shows the unplayable message on the file row", async () => {
  const root = open();
  await pick(root, "broken.wav");
  previewAlertSound.mockResolvedValue(false);
  playButton(root).click();
  await vi.waitFor(() => expect(hintOf(root)).toBe(t("sound.fileUnplayable")));
});

test("a good preview does not clear the unsaved-file error", async () => {
  const root = open();
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
  await pick(root, "a.wav");
  expect(hintOf(root)).toBe(t("sound.fileUnsaved"));
  previewAlertSound.mockResolvedValue(true);
  playButton(root).click();
  await vi.waitFor(() => expect(previewAlertSound).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(hintOf(root)).toBe(t("sound.fileUnsaved"));
});

test("a preview of the old file cannot report on a newly chosen file", async () => {
  const root = open();
  await pick(root, "old.wav");
  let finish!: (played: boolean) => void;
  previewAlertSound.mockReturnValue(new Promise<boolean>((resolve) => { finish = resolve; }));
  playButton(root).click();
  await vi.waitFor(() => expect(previewAlertSound).toHaveBeenCalled());
  await pick(root, "new.wav");
  finish(false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(hintOf(root)).toBe("");
});
