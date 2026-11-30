// @vitest-environment jsdom
import { render } from "solid-js/web";
import { afterEach, expect, test } from "vitest";
import { PanelResizer } from "./PanelResizer";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

test("a drag reports when it starts and ends so the layout can drop its transition", () => {
  const calls: boolean[] = [];
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => (
    <PanelResizer panel="sidebar" onResize={() => {}} onCommit={() => {}} onDragChange={(dragging) => calls.push(dragging)} />
  ), root);
  const handle = root.querySelector<HTMLElement>(".panel-resizer")!;
  handle.setPointerCapture = () => {};
  const press = new MouseEvent("pointerdown", { bubbles: true, button: 0 });
  Object.assign(press, { pointerId: 1 });
  handle.dispatchEvent(press);
  expect(calls).toEqual([true]);
  handle.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
  expect(calls).toEqual([true, false]);
});
