import { Show, createEffect, createSignal, on, onCleanup, type JSX } from "solid-js";
import { panelsMoving } from "../lib/panel-motion";

/** Longest the content is kept after a close when no transition ever reports its end (a hidden layout, say). */
const KEEP_MS = 400;

/**
 * The shell of the sidebar or inspector. It stays in the layout when closed so its column can slide to
 * zero width; closed, it is inert and hidden from assistive technology. The content is mounted while the
 * panel is open and until the slide has ended, so a closed panel runs nothing, as before.
 */
export function CollapsiblePanel(props: { side: "sidebar" | "inspector"; open: boolean; children: JSX.Element }) {
  const [mounted, setMounted] = createSignal(props.open);
  let sawMotion = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    clearTimeout(timer);
    sawMotion = false;
    setMounted(false);
  };
  createEffect(on(() => props.open, (open) => {
    clearTimeout(timer);
    if (open) {
      setMounted(true);
      return;
    }
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      release();
      return;
    }
    timer = setTimeout(release, KEEP_MS);
  }, { defer: true }));
  // The slide has ended once the layout reports movement and then rest.
  createEffect(on(panelsMoving, (moving) => {
    if (props.open || !mounted()) return;
    if (moving) sawMotion = true;
    else if (sawMotion) release();
  }, { defer: true }));
  onCleanup(() => clearTimeout(timer));
  let shell: HTMLDivElement | undefined;
  // Written as an attribute: it is what the browser reads, and it shows in the markup.
  createEffect(() => shell?.toggleAttribute("inert", !props.open));
  return (
    <div
      ref={shell}
      class={`panel panel-${props.side}`}
      aria-hidden={props.open ? undefined : "true"}
    >
      <Show when={mounted()}>{props.children}</Show>
    </div>
  );
}
