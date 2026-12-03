import { describe, expect, it } from "vitest";
import { coversView, openOverlays, reportOverlay } from "./native-overlay";

const view = { left: 100, top: 100, width: 400, height: 300 };

describe("coversView", () => {
  it("hides the view under an overlay that overlaps it", () => {
    expect(coversView(view, [{ modal: false, box: { left: 450, top: 90, width: 120, height: 40 } }])).toBe(true);
  });

  it("keeps the view beside an overlay that only touches its edge or is not drawn yet", () => {
    expect(coversView(view, [{ modal: false, box: { left: 500, top: 100, width: 100, height: 100 } }])).toBe(false);
    expect(coversView(view, [{ modal: false, box: { left: 0, top: 0, width: 100, height: 100 } }])).toBe(false);
    expect(coversView(view, [{ modal: false, box: undefined }])).toBe(false);
    expect(coversView(view, [{ modal: false, box: { left: 200, top: 200, width: 0, height: 0 } }])).toBe(false);
    expect(coversView(view, [])).toBe(false);
  });

  it("hides the view under any modal dialog, wherever it is", () => {
    expect(coversView(view, [{ modal: true, box: { left: 900, top: 900, width: 10, height: 10 } }])).toBe(true);
  });
});

describe("reportOverlay", () => {
  it("lists an overlay until it closes", () => {
    const report = { element: () => undefined, modal: false };
    const close = reportOverlay(report);
    expect(openOverlays()).toContain(report);
    close();
    expect(openOverlays()).not.toContain(report);
  });
});
