// @vitest-environment jsdom
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, expect, test, vi } from "vitest";
import { Combobox } from "./Combobox";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  document.body.replaceChildren();
});

function setup(projects: boolean) {
  const options = projects ? [
    { id: "first", value: "app", label: "app", subline: "/first/app" },
    { id: "second", value: "app", label: "app", subline: "/second/app" },
  ] : [{ value: "main", label: "main" }];
  const onPick = vi.fn();
  dispose = render(() => {
    const [value, setValue] = createSignal(projects ? "app" : "main");
    return <Combobox value={value()} options={projects ? options : options.filter((option) => option.value.includes(value()))} listLabel="Options"
      onValue={setValue} onPick={projects ? onPick : undefined} />;
  }, document.body);
  const input = document.querySelector<HTMLInputElement>('input[role="combobox"]');
  if (!input) throw new Error("Expected combobox input");
  input.focus();
  return { input, onPick, options };
}

function key(input: HTMLInputElement, value: string) {
  return input.dispatchEvent(new KeyboardEvent("keydown", {
    key: value, bubbles: true, cancelable: true,
  }));
}

test("keyboard picks the explicitly highlighted project even when names match", () => {
  const { input, onPick, options } = setup(true);
  key(input, "ArrowDown");
  expect(key(input, "Enter")).toBe(false);
  expect(onPick).toHaveBeenCalledExactlyOnceWith(options[1]);
  expect(input.value).toBe("app");
  expect(key(input, "Enter")).toBe(true);
});

test("typing the exact project name does not activate an option without navigation", () => {
  const { input, onPick } = setup(true);
  key(input, "ArrowDown");
  input.value = "app";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  expect(key(input, "Enter")).toBe(true);
  expect(onPick).not.toHaveBeenCalled();
});

test("a free-form branch without suggestions remains available for submission", () => {
  const { input } = setup(false);
  input.value = "feature/my-branch";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  expect(key(input, "Enter")).toBe(true);
  expect(input.value).toBe("feature/my-branch");
});
