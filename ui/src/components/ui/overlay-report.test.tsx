// @vitest-environment jsdom
import { Show, createSignal, type JSX } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openOverlays } from "../../lib/native-overlay";
import { Combobox } from "./Combobox";
import { Dialog } from "./Dialog";
import { Menu, MenuItem } from "./Menu";
import { Popover } from "./Popover";
import { Toast } from "./Toast";
import { Tooltip } from "./Tooltip";

// The browser tab's page hides while one of these is open; each must report itself while open.

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
  vi.useRealTimers();
});

const reported = () => openOverlays().map((report) => ({ modal: report.modal, drawn: report.element() !== undefined }));

/** Renders `overlay` while a switch is on, and returns the switch. */
function toggled(overlay: (anchor: HTMLElement) => JSX.Element) {
  const anchor = document.createElement("button");
  document.body.append(anchor);
  const [open, setOpen] = createSignal(false);
  dispose = render(() => <Show when={open()}>{overlay(anchor)}</Show>, document.body.appendChild(document.createElement("div")));
  return setOpen;
}

describe("overlays report themselves while open", () => {
  const cases: [string, (anchor: HTMLElement) => JSX.Element, boolean][] = [
    ["Dialog", () => <Dialog title="Title" onClose={() => {}}>Body</Dialog>, true],
    ["Menu", (anchor) => <Menu anchor={anchor} label="Menu" onClose={() => {}}><MenuItem onSelect={() => {}}>Item</MenuItem></Menu>, false],
    ["Popover", (anchor) => <Popover anchor={anchor} label="Popover" onClose={() => {}}>Body</Popover>, false],
    ["Toast", () => <Toast tone="info" message="Saved." onDismiss={() => {}} />, false],
  ];
  for (const [name, overlay, modal] of cases) {
    it(name, () => {
      const setOpen = toggled(overlay);
      expect(reported()).toEqual([]);
      setOpen(true);
      expect(reported()).toEqual([{ modal, drawn: true }]);
      setOpen(false);
      expect(reported()).toEqual([]);
    });
  }

  it("Tooltip", () => {
    vi.useFakeTimers();
    dispose = render(() => <Tooltip label="Name">{(trigger) => <button {...trigger}>x</button>}</Tooltip>, document.body);
    const button = document.querySelector("button")!;
    button.dispatchEvent(new Event("pointerenter"));
    expect(reported()).toEqual([]);
    vi.advanceTimersByTime(600);
    expect(reported()).toEqual([{ modal: false, drawn: true }]);
    button.dispatchEvent(new Event("pointerleave"));
    expect(reported()).toEqual([]);
  });

  it("Combobox list", () => {
    dispose = render(() => <Combobox value="" options={[{ value: "main", label: "main" }]} listLabel="Branches" onValue={() => {}} />, document.body);
    const input = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    input.focus();
    const key = (value: string) => input.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true }));
    key("ArrowDown");
    expect(reported()).toEqual([{ modal: false, drawn: true }]);
    key("Escape");
    expect(reported()).toEqual([]);
  });
});
