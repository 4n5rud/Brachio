import { onCleanup } from "solid-js";
import { t } from "../i18n";
import { reportOverlay } from "../lib/native-overlay";
import { Icon } from "./Icon";
import "./DropVeil.css";

/**
 * Shown while something is dragged over the window. `window` covers it for a folder to add as a
 * project; `terminal` covers one terminal pane for files whose paths go into the agent input.
 */
export function DropVeil(props: { target?: "window" | "terminal" }) {
  const terminal = () => props.target === "terminal";
  let veil: HTMLDivElement | undefined;
  onCleanup(reportOverlay({ element: () => veil, modal: false }));
  return (
    <div ref={veil} class="drop-veil" classList={{ "drop-veil-terminal": terminal() }} role="status">
      <div>
        <Icon name={terminal() ? "download" : "plus"} class="icon drop-veil-icon" />
        <strong>{terminal() ? t("terminal.dropTitle") : t("sidebar.dropTitle")}</strong>
        <span>{terminal() ? t("terminal.dropNote") : t("sidebar.dropBody")}</span>
      </div>
    </div>
  );
}
