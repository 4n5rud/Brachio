import { createSignal } from "solid-js";

/** Longest a panel move is trusted to run; a missed end event cannot hold the terminal fit back longer. */
const SAFETY_MS = 600;

const [running, setRunning] = createSignal(0);
let safety: ReturnType<typeof setTimeout> | undefined;

/** True while the sidebar or inspector column is sliding, so work that follows the layout can wait. */
export const panelsMoving = () => running() > 0;

const started = () => {
  setRunning((count) => count + 1);
  clearTimeout(safety);
  safety = setTimeout(() => setRunning(0), SAFETY_MS);
};

const finished = () => {
  setRunning((count) => Math.max(0, count - 1));
  if (running() === 0) clearTimeout(safety);
};

/** Follows the column transitions of the layout element; returns the function that stops following. */
export function trackPanelMotion(layout: HTMLElement): () => void {
  const own = (event: TransitionEvent) => event.target === layout && event.propertyName.endsWith("-open");
  const run = (event: TransitionEvent) => { if (own(event)) started(); };
  const end = (event: TransitionEvent) => { if (own(event)) finished(); };
  layout.addEventListener("transitionrun", run);
  layout.addEventListener("transitionend", end);
  layout.addEventListener("transitioncancel", end);
  return () => {
    layout.removeEventListener("transitionrun", run);
    layout.removeEventListener("transitionend", end);
    layout.removeEventListener("transitioncancel", end);
  };
}
