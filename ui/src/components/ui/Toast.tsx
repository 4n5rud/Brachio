import { For, Show, createEffect, onCleanup } from "solid-js";
import { t } from "../../i18n";
import { reportOverlay } from "../../lib/native-overlay";
import { dismissToast, toasts, type ToastInput, type ToastTone } from "../../lib/toasts";
import type { StatusTone } from "../../lib/status";
import { StatusGlyph } from "./StatusBadge";
import { Button } from "./Button";
import { IconButton } from "./IconButton";
import "./Toast.css";

const GLYPH: Record<ToastTone, StatusTone> = { success: "done", error: "error", info: "unknown" };

/** One message with the status glyph, at most one action and a dismiss button. */
export function Toast(props: ToastInput & { onDismiss: () => void }) {
  let toast: HTMLDivElement | undefined;
  onCleanup(reportOverlay({ element: () => toast, modal: false }));
  return (
    <div ref={toast} class="toast" classList={{ "toast-error": props.tone === "error" }}
      role={props.tone === "error" ? "alert" : "status"}>
      <StatusGlyph tone={GLYPH[props.tone]} />
      <span class="toast-text">
        <Show when={props.title}><strong>{props.title}</strong></Show>
        {props.message}
      </span>
      <Show when={props.action}>
        {(action) => <Button size="sm" onClick={() => { action().onClick(); props.onDismiss(); }}>{action().label}</Button>}
      </Show>
      <IconButton icon="x" size="sm" label={props.dismissLabel ?? t("error.dismiss")} onClick={props.onDismiss} />
    </div>
  );
}

/** Mount once near the app root: shows the toast store bottom center above the status bar. */
export function ToastHost() {
  let stack!: HTMLDivElement;
  const tops = new Map<Element, number>();
  // Toasts already shown glide to their new place when one arrives or leaves (FLIP, transform only).
  createEffect(() => {
    toasts();
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const next = new Map<Element, number>();
    for (const child of Array.from(stack.children)) {
      const top = child.getBoundingClientRect().top;
      const before = tops.get(child);
      next.set(child, top);
      if (before === undefined || before === top || reduced || !child.animate) continue;
      child.animate(
        [{ transform: `translateY(${before - top}px)` }, { transform: "none" }],
        { duration: 240, easing: "cubic-bezier(0.2, 0, 0, 1)" },
      );
    }
    tops.clear();
    next.forEach((top, child) => tops.set(child, top));
  });
  return (
    <div ref={stack} class="toast-stack">
      <For each={toasts()}>{(item) => <Toast {...item} onDismiss={() => dismissToast(item.id)} />}</For>
    </div>
  );
}
