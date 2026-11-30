// @vitest-environment jsdom
import { invoke } from "@tauri-apps/api/core";
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";
import { HandoffSummaryDialog } from "./HandoffSummaryDialog";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  document.body.innerHTML = "";
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("only the latest request for the selected source can be drafted, also after a failure and a retry", async () => {
  const requests: { resolve: (text: string) => void; reject: () => void }[] = [];
  vi.mocked(invoke).mockImplementation(() => new Promise((resolve, reject) => {
    requests.push({ resolve: (text) => resolve({ text, maxBytes: 7000 }), reject: () => reject("no records") });
  }));
  const drafted: string[] = [];
  dispose = render(() => (
    <HandoffSummaryDialog targetKey="t:agent" initialSourceId="a" onClose={() => {}}
      sources={[{ id: "a", title: "A" }, { id: "b", title: "B" }]}
      onDraft={async (text) => { drafted.push(text); return true; }} />
  ), document.body);
  const select = document.querySelector("select")!;
  const choose = (id: string) => { select.value = id; select.dispatchEvent(new Event("change", { bubbles: true })); };
  const button = (label: string) =>
    [...document.querySelectorAll("button")].find((item) => item.textContent === label)!;
  const draft = () => button("Insert as draft");

  requests[0]!.resolve("summary of A");
  await settle();
  choose("b");
  requests[1]!.reject();
  await settle();
  expect(document.querySelector("textarea")!.value).toBe("");
  expect(draft().disabled).toBe(true);

  choose("a");
  choose("b");
  choose("a");
  requests[2]!.resolve("old A");
  await settle();
  expect(draft().disabled).toBe(true);
  requests[4]!.reject();
  await settle();

  button("Try again").click();
  requests[5]!.resolve("new A");
  requests[3]!.resolve("late B");
  await settle();
  draft().click();
  expect(drafted).toEqual(["new A"]);
});
