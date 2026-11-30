// @vitest-environment jsdom
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";
import { ReviewMenuButton } from "./ReviewMenuButton";
import { setLocale, t } from "../i18n";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  document.body.innerHTML = "";
  invoke.mockReset();
});

const point = { number: 1, createdAtMs: 0, kind: "turn_end", files: 1, additions: 1, deletions: 0 };

function open(onReview: (agent: string) => void) {
  setLocale("en");
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <ReviewMenuButton taskId="task-1" agent="claude" onReview={onReview} />, root);
  document.querySelector<HTMLButtonElement>("button")!.click();
  return () => [...document.querySelectorAll<HTMLButtonElement>("[role=menuitem]")]
    .find((item) => item.textContent?.includes("Review with"));
}

test("the header button starts a review once the task has a restore point", async () => {
  invoke.mockResolvedValue([point]);
  const onReview = vi.fn();
  const item = open(onReview);
  await vi.waitFor(() => expect(item()?.disabled).toBe(false));
  item()!.click();
  expect(onReview).toHaveBeenCalledOnce();
  expect(onReview.mock.calls[0]![0]).not.toBe("claude");
});

test("the header button is disabled with the reason when there is no restore point", async () => {
  invoke.mockResolvedValue([]);
  const onReview = vi.fn();
  const item = open(onReview);
  await vi.waitFor(() => expect(item()?.title).toBe(t("taskMenu.forkNone")));
  expect(item()?.disabled).toBe(true);
  item()!.click();
  expect(onReview).not.toHaveBeenCalled();
});
