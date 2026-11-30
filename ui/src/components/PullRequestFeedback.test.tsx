// @vitest-environment jsdom
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";
import { PullRequestFeedbackView } from "./PullRequestFeedback";
import { setLocale, t } from "../i18n";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  document.body.innerHTML = "";
});

const view = (auto: boolean, onAuto: (on: boolean) => void) => (
  <PullRequestFeedbackView items={[]} loaded={false} busy={false} error="" inlineError={null}
    onLoad={() => {}} onInsert={() => {}} auto={auto} onAuto={onAuto} />
);

test("the automatic-send switch starts off and reports the new value", () => {
  setLocale("en");
  const onAuto = vi.fn();
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => view(false, onAuto), root);
  expect(root.textContent).toContain(t("prFeedback.auto"));
  expect(root.textContent).toContain(t("prFeedback.autoOff"));
  const toggle = root.querySelector<HTMLButtonElement>("button[role=switch]")!;
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  toggle.click();
  expect(onAuto).toHaveBeenCalledWith(true);
});

test("the switch is not shown without a handler", () => {
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => (
    <PullRequestFeedbackView items={[]} loaded={false} busy={false} error="" inlineError={null} onLoad={() => {}} onInsert={() => {}} />
  ), root);
  expect(root.querySelector("button[role=switch]")).toBeNull();
});
