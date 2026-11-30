// @vitest-environment jsdom
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CollapsiblePanel } from "./CollapsiblePanel";
import { panelsMoving, trackPanelMotion } from "../lib/panel-motion";

let dispose: (() => void) | undefined;
let reduced = false;
beforeEach(() => {
  vi.useFakeTimers();
  reduced = false;
  window.matchMedia = ((query: string) => ({ matches: reduced && query.includes("reduce"), addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  vi.useRealTimers();
});

function mount(open: boolean) {
  const [isOpen, setOpen] = createSignal(open);
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => (
    <CollapsiblePanel side="sidebar" open={isOpen()}><button type="button">inside</button></CollapsiblePanel>
  ), root);
  const panel = () => root.querySelector<HTMLElement>(".panel-sidebar")!;
  return { setOpen, panel };
}

const transition = (layout: HTMLElement, type: string) => {
  const event = new Event(type, { bubbles: true }) as Event & { propertyName: string };
  event.propertyName = "--sidebar-open";
  layout.dispatchEvent(event);
};

test("an open panel shows its content and is reachable", () => {
  const { panel } = mount(true);
  expect(panel().hasAttribute("inert")).toBe(false);
  expect(panel().hasAttribute("aria-hidden")).toBe(false);
  expect(panel().querySelector("button")).not.toBeNull();
});

test("a panel that starts closed is inert and hidden from assistive technology, with nothing mounted", () => {
  const { panel } = mount(false);
  expect(panel().hasAttribute("inert")).toBe(true);
  expect(panel().getAttribute("aria-hidden")).toBe("true");
  expect(panel().querySelector("button")).toBeNull();
});

test("closing makes the panel inert at once and unmounts the content after the slide ends", () => {
  const layout = document.createElement("main");
  const stop = trackPanelMotion(layout);
  const { setOpen, panel } = mount(true);
  setOpen(false);
  expect(panel().hasAttribute("inert")).toBe(true);
  expect(panel().getAttribute("aria-hidden")).toBe("true");
  expect(panel().querySelector("button")).not.toBeNull();
  transition(layout, "transitionrun");
  expect(panelsMoving()).toBe(true);
  expect(panel().querySelector("button")).not.toBeNull();
  transition(layout, "transitionend");
  expect(panelsMoving()).toBe(false);
  expect(panel().querySelector("button")).toBeNull();
  stop();
});

test("the content is still released when no transition reports", () => {
  const { setOpen, panel } = mount(true);
  setOpen(false);
  vi.advanceTimersByTime(500);
  expect(panel().querySelector("button")).toBeNull();
});

test("under prefers-reduced-motion the content goes at once", () => {
  reduced = true;
  const { setOpen, panel } = mount(true);
  setOpen(false);
  expect(panel().querySelector("button")).toBeNull();
});

test("reopening mounts the content again and clears inert", () => {
  const { setOpen, panel } = mount(false);
  setOpen(true);
  expect(panel().hasAttribute("inert")).toBe(false);
  expect(panel().hasAttribute("aria-hidden")).toBe(false);
  expect(panel().querySelector("button")).not.toBeNull();
});

test("a stuck transition does not hold the motion flag past the safety limit", () => {
  const layout = document.createElement("main");
  const stop = trackPanelMotion(layout);
  transition(layout, "transitionrun");
  expect(panelsMoving()).toBe(true);
  vi.advanceTimersByTime(700);
  expect(panelsMoving()).toBe(false);
  stop();
});
