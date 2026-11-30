import { For, createSignal } from "solid-js";
import { t } from "../i18n";
import { listCheckpoints } from "../lib/checkpoints";
import { AGENT_KINDS, type AgentKind } from "../lib/agent-catalog";
import { AGENT_NAME } from "../lib/tasks";
import { IconButton } from "./ui/IconButton";
import { Menu, MenuItem } from "./ui/Menu";

/**
 * Task header button that starts a reviewer for the task's changes, with the same choices and
 * the same condition as the task menu: another agent, and a restore point to review from.
 */
export function ReviewMenuButton(props: { taskId: string; agent: AgentKind; onReview: (agent: AgentKind) => void }) {
  const [anchor, setAnchor] = createSignal<HTMLElement>();
  /** Whether the task has a restore point; unknown until the menu has asked. */
  const [reviewable, setReviewable] = createSignal<boolean>();
  const open = (button: HTMLElement) => {
    if (anchor()) return setAnchor(undefined);
    setAnchor(button);
    setReviewable(undefined);
    listCheckpoints(props.taskId).then((points) => setReviewable(points.length > 0), () => setReviewable(false));
  };
  return (
    <>
      <IconButton icon="checkCircle" size="sm" class="tab-handoff" label={t("review.start")} hint={t("review.startHint")}
        aria-expanded={anchor() !== undefined} onClick={(event) => open(event.currentTarget)} />
      {anchor() && (
        <Menu anchor={anchor()!} label={t("review.start")} onClose={() => setAnchor(undefined)}>
          <For each={AGENT_KINDS.filter((agent) => agent !== props.agent)}>
            {(agent) => (
              <MenuItem disabled={reviewable() !== true} title={reviewable() === false ? t("taskMenu.forkNone") : undefined}
                onSelect={() => { setAnchor(undefined); props.onReview(agent); }}>
                {t("taskMenu.review").replace("{agent}", () => AGENT_NAME[agent])}
              </MenuItem>
            )}
          </For>
        </Menu>
      )}
    </>
  );
}
