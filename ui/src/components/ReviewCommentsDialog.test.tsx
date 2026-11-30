// @vitest-environment jsdom
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";
import { ReviewCommentsDialog } from "./ReviewCommentsDialog";
import { setLocale } from "../i18n";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  document.body.innerHTML = "";
  invoke.mockReset();
});

const review = {
  sourceTaskId: "task-1",
  sourceTitle: "Login",
  comments: [
    { id: "a", subject: "login.rs: no check", body: "add one", createdAtMs: 1 },
    { id: "b", subject: "login.rs: naming", body: "", createdAtMs: 2 },
  ],
};

function open(onDone = () => {}) {
  setLocale("en");
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <ReviewCommentsDialog reviewerTaskId="review-1" review={review} onDone={onDone} onClose={() => {}} />, root);
}
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.includes(text));

test("nothing is sent before a button is pressed", () => {
  open();
  expect(invoke).not.toHaveBeenCalled();
});

test("only the comments left on are sent", async () => {
  invoke.mockResolvedValue(1);
  const onDone = vi.fn();
  open(onDone);
  document.querySelectorAll<HTMLButtonElement>("[role=switch]")[1]!.click();
  await vi.waitFor(() => expect(button("Send 1")).toBeDefined());
  button("Send 1")!.click();
  await vi.waitFor(() => expect(onDone).toHaveBeenCalledOnce());
  expect(invoke).toHaveBeenCalledWith("review_comments_send", { reviewerTaskId: "review-1", shown: ["a", "b"], chosen: ["a"] });
});

test("Drop all sends none", async () => {
  invoke.mockResolvedValue(0);
  open();
  button("Drop all")!.click();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("review_comments_send", { reviewerTaskId: "review-1", shown: ["a", "b"], chosen: [] }));
});

test("a comment arriving while the dialog is open is neither listed nor decided", async () => {
  invoke.mockResolvedValue(2);
  setLocale("en");
  const root = document.createElement("div");
  document.body.append(root);
  const [current, setCurrent] = createSignal(review);
  dispose = render(() => <ReviewCommentsDialog reviewerTaskId="review-1" review={current()} onDone={() => {}} onClose={() => {}} />, root);
  setCurrent({ ...review, comments: [...review.comments, { id: "late", subject: "late.rs: new", body: "", createdAtMs: 3 }] });
  expect(document.body.textContent).not.toContain("late.rs");
  button("Send 2")!.click();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("review_comments_send", { reviewerTaskId: "review-1", shown: ["a", "b"], chosen: ["a", "b"] }));
});
