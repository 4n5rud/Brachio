// @vitest-environment jsdom
import { render } from "solid-js/web";
import { afterEach, expect, test } from "vitest";
import { StatusBarView } from "./StatusBar";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
});

function summaryButton(sessions: number, usageUnavailable = false) {
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <StatusBarView sessions={sessions} usageUnavailable={usageUnavailable} />, root);
  return root.querySelector<HTMLButtonElement>("button.statusbar-summary")!;
}

test("the resource summary is named for what it opens and how many sessions run", () => {
  expect(summaryButton(7).getAttribute("aria-label")).toBe("Resource use: Sessions 7");
});

test("the name says when resource use cannot be read", () => {
  expect(summaryButton(2, true).getAttribute("aria-label")).toBe("Resource use: Cannot read resource use, Sessions 2");
});
