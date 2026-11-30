import { For, Show, createEffect, onCleanup } from "solid-js";
import { Icon, type IconName } from "../Icon";
import "./SegmentedControl.css";

export interface SegmentOption<T extends string> {
  value: T;
  label: string;
  icon?: IconName;
  disabled?: boolean;
}

/** Two to four mutually exclusive options shown at once; it switches a state, never runs an action. */
export function SegmentedControl<T extends string>(props: {
  options: readonly SegmentOption<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Names the group for assistive technology. */
  label?: string;
  class?: string;
}) {
  let group!: HTMLDivElement;
  let indicator!: HTMLSpanElement;
  const place = () => {
    const selected = group.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!selected) return;
    // The width follows the selected option at once; only the position slides, after the first placement.
    indicator.style.width = `${selected.offsetWidth}px`;
    indicator.style.transform = `translateX(${selected.offsetLeft}px)`;
    requestAnimationFrame(() => indicator.setAttribute("data-ready", ""));
  };
  createEffect(() => {
    props.value;
    props.options;
    place();
    // Labels and fonts change the button widths without changing the value.
    const observer = new ResizeObserver(place);
    for (const button of group.querySelectorAll("button")) observer.observe(button);
    onCleanup(() => observer.disconnect());
  });
  return (
    <div ref={group} class={props.class ? `segmented ${props.class}` : "segmented"} role="group" aria-label={props.label}>
      <span ref={indicator} class="segmented-indicator" aria-hidden="true" />
      <For each={props.options}>{(option) => (
        <button type="button" disabled={option.disabled} aria-pressed={props.value === option.value}
          onClick={() => props.onChange(option.value)}>
          <Show when={option.icon}>{(name) => <Icon name={name()} class="icon-sm" />}</Show>
          {option.label}
        </button>
      )}</For>
    </div>
  );
}
