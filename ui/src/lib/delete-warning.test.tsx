// @vitest-environment jsdom
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";
import { setLocale } from "../i18n";
import { ConfirmDialog } from "../components/ui/ConfirmDialog";
import { unverifiedIgnoredWarning } from "./delete-warning";

let dispose: (() => void) | undefined;
afterEach(() => { dispose?.(); document.body.innerHTML = ""; setLocale("en"); });

test("the delete dialog places the unchecked-content warning before long path names", () => {
  setLocale("en");
  const path = `backups/${"a".repeat(3000)}`;
  const warning = unverifiedIgnoredWarning([path]);
  expect(warning).toBeDefined();
  const root = document.createElement("div");
  document.body.append(root);
  const result = vi.fn();
  dispose = render(() => <ConfirmDialog title="Delete task" body={`${warning}\n\nDelete branch`} confirmLabel="Delete" onResult={result} />, root);
  const text = document.body.textContent ?? "";
  expect(text.indexOf("Later changes cannot be detected")).toBeGreaterThanOrEqual(0);
  expect(text.indexOf("Later changes cannot be detected")).toBeLessThan(text.indexOf(path));
  expect(text.indexOf(path)).toBeLessThan(text.indexOf("Delete branch"));
  const button = [...document.body.querySelectorAll("button")].find((item) => item.textContent === "Delete");
  button?.click();
  expect(result).toHaveBeenCalledWith(true);
});

test("the warning is localized and omitted when every root was verified", () => {
  expect(unverifiedIgnoredWarning([])).toBeUndefined();
  setLocale("ko");
  expect(unverifiedIgnoredWarning(["local-backups"])).toContain("감지할 수 없으며");
});
