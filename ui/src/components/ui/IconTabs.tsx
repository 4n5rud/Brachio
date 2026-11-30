import { For, createEffect } from "solid-js";
import { Icon, type IconName } from "../Icon";
import "./IconTabs.css";

export interface IconTab<T extends string> {
  value: T;
  /** Accessible name and tooltip. */
  label: string;
  icon: IconName;
}

/** View switcher for a compact panel: one icon per view, the active one underlined. */
export function IconTabs<T extends string>(props: {
  tabs: readonly IconTab<T>[];
  value: T;
  onChange: (value: T) => void;
  label?: string;
}) {
  let list!: HTMLDivElement;
  let indicator!: HTMLSpanElement;
  createEffect(() => {
    props.value;
    const selected = list.querySelector<HTMLElement>('[aria-selected="true"]');
    selected?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    if (!selected) return;
    // Every tab has the same width, so the underline only needs to move; it slides after the first placement.
    indicator.style.transform = `translateX(${selected.offsetLeft}px)`;
    requestAnimationFrame(() => indicator.setAttribute("data-ready", ""));
  });
  return (
    <div ref={list} class="icon-tabs" role="tablist" aria-label={props.label}>
      <span ref={indicator} class="icon-tabs-indicator" aria-hidden="true" />
      <For each={props.tabs}>{(tab) => (
        <button type="button" role="tab" title={tab.label} aria-label={tab.label}
          aria-selected={props.value === tab.value} onClick={() => props.onChange(tab.value)}>
          <Icon name={tab.icon} />
        </button>
      )}</For>
    </div>
  );
}
