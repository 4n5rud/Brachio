import { createSignal } from "solid-js";

/**
 * A native view (the browser tab's page) is drawn above the whole interface, so no menu or dialog
 * can appear over it. Overlay components report themselves here while they are open, and a
 * native view hides while one of them covers it.
 */
export interface OverlayReport {
  /** The overlay's element, measured when the view checks; undefined until it is drawn. */
  element: () => Element | undefined;
  /** A modal dialog hides every native view, wherever it is drawn. */
  modal: boolean;
}

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

const [reports, setReports] = createSignal<readonly OverlayReport[]>([]);

/** The overlays open now. A native view reads this to know when to check again. */
export const openOverlays = reports;

/** Reports an open overlay until the returned function is called. */
export function reportOverlay(report: OverlayReport): () => void {
  setReports((current) => [...current, report]);
  return () => setReports((current) => current.filter((other) => other !== report));
}

const intersects = (a: Box, b: Box) =>
  a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;

/** Whether one of the open overlays is modal or overlaps `view`. */
export function coversView(view: Box, overlays: readonly { box: Box | undefined; modal: boolean }[]): boolean {
  return overlays.some(({ box, modal }) => modal || (box !== undefined && box.width > 0 && box.height > 0 && intersects(view, box)));
}

/** Measures the open overlays and tells whether any covers `view`. */
export function overlayCovers(view: Box): boolean {
  return coversView(view, reports().map((report) => {
    const rect = report.element()?.getBoundingClientRect();
    return { modal: report.modal, box: rect && { left: rect.left, top: rect.top, width: rect.width, height: rect.height } };
  }));
}
