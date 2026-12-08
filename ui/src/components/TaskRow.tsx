import { For, Show, createSignal } from "solid-js";
import { t } from "../i18n";
import { listCheckpoints } from "../lib/checkpoints";
import { isMac } from "../lib/shortcut";
import { pushToast } from "../lib/toasts";
import { openTaskFolder, revealTask } from "../lib/workspace";
import { Menu, MenuItem, MenuSeparator } from "./ui/Menu";
import { chipOf, type PrChip as PrChipState } from "../lib/pr-status";
import { prReport } from "../lib/pr-status-store";
import { statusLabel, statusTone, type AgentState } from "../lib/status";
import { AGENT_NAME, shortBranch, type AgentKind, type TaskRow } from "../lib/tasks";
import { formatAge } from "../lib/time";
import { Icon } from "./Icon";
import { MailboxBadge } from "./MailboxBadge";
import { AgentChip } from "./ui/AgentChip";
import { DiffStat } from "./ui/DiffStat";
import { prChipIcon } from "./ui/PrChip";
import { StatusGlyph } from "./ui/StatusBadge";
import { sidebarRowParts } from "../lib/sidebar-rows";
import "./TaskRow.css";

/** One task in the sidebar: status, title and age, then agent, branch and diff stat, a line for the pull request and mail, and an optional note. */
export function TaskRowItem(props: {
  task: TaskRow;
  /** A worker listed under its lead task. */
  child: boolean;
  selected: boolean;
  now: number;
  unread: number;
  /** The row was added after the list was first shown, so it opens into place. */
  entering?: boolean;
  /** The agent finished while the task was not open. */
  finished?: boolean;
  /** Every agent of the task, listed when there is more than one. */
  agents?: readonly { key: string; name: string; status: AgentState }[];
  /** The pull request chip to show; read from the pull request store when left out. */
  pr?: PrChipState | null;
  onSelect: () => void;
  /** Other tasks run the same prompt with a different agent. */
  comparing?: boolean;
  /** Archives the other tasks of the comparison; left out when there is none. */
  onKeepOnly?: () => void;
  /** Opens the comparison of the group's tasks side by side. */
  onCompareResults?: () => void;
  /** Renames the task; the item is left out when missing. */
  onRename?: () => void;
  /** Opens the dialog that duplicates the task for several agents or profiles. */
  onCompare?: () => void;
  /** Agents the same prompt can be started with in a new task. */
  duplicateAgents?: readonly AgentKind[];
  onDuplicate?: (agent: AgentKind) => void;
  /** Drag and keyboard reorder handlers from the list. */
  reorder?: Record<string, unknown>;
  pinned?: boolean;
  /** Pins or unpins the task; the menu item is left out when missing. */
  onTogglePin?: () => void;
  /** Archives the task; the item is left out when the row cannot be archived. */
  onArchive?: () => void;
  /** Starts a new task from this task's latest restore point; the item is left out when missing. */
  onFork?: () => void;
  /** Starts a reviewer agent on the task's changes; the items are left out when missing. */
  onReview?: (agent: AgentKind) => void;
  onError?: (failure: unknown) => void;
}) {
  const [menu, setMenu] = createSignal<HTMLElement>();
  /** Whether the task has a restore point to fork from; unknown until the menu has asked. */
  const [forkable, setForkable] = createSignal<boolean>();
  const openMenu = (anchor: HTMLElement) => {
    setMenu(anchor);
    if (!(props.onFork || props.onReview) || !props.task.worktreePath) return;
    setForkable(undefined);
    listCheckpoints(props.task.id).then((points) => setForkable(points.length > 0), () => setForkable(false));
  };
  const inApp = "__TAURI_INTERNALS__" in window;
  const act = (action: () => void | Promise<void>) => {
    setMenu(undefined);
    Promise.resolve().then(action).catch((failure) => props.onError?.(failure));
  };
  const tone = () => statusTone(props.task.status);
  const chip = () => (props.pr !== undefined ? props.pr : chipOf(prReport(props.task.id)));
  /** One glyph slot: a spinner beats the pull request glyph, which beats the status dot. Waiting and failed states keep their own glyph. */
  const prGlyph = () => {
    const current = chip();
    return current && tone() !== "working" && tone() !== "blocked" && tone() !== "error" ? current : null;
  };
  return (
    <button
      class="task-item"
      classList={{ "task-item-child": props.child, "task-item-enter": props.entering }}
      data-current={props.selected || undefined}
      type="button"
      title={props.task.title}
      aria-current={props.selected ? "true" : undefined}
      aria-haspopup="menu"
      onClick={() => props.onSelect()}
      onContextMenu={(event) => { event.preventDefault(); openMenu(event.currentTarget); }}
      {...props.reorder}
    >
      <Show when={prGlyph()} fallback={<StatusGlyph tone={tone()} />}>
        {(current) => (
          <span class={`task-pr task-pr-${current().tone}`} title={`#${current().number} ${t(current().key)}`}>
            <Icon name={prChipIcon(current())} class="icon-xs" />
          </span>
        )}
      </Show>
      <span class="task-title">{props.task.title}</span>
      <Show when={props.finished} fallback={<span class="task-age"><Show when={props.pinned}><Icon name="pin" class="icon-xs task-pin" /></Show>{formatAge(props.task.updatedAt, props.now)}</span>}>
        <span class="task-age task-age-new" title={t("task.finishedUnread")}>
          <Show when={props.pinned}><Icon name="pin" class="icon-xs task-pin" /></Show>
          <i class="task-new-dot" aria-hidden="true" />{t("task.new")}
        </span>
      </Show>
      <span class="task-meta">
        <Show when={sidebarRowParts().agent}><AgentChip agent={props.task.agent} /></Show>
        <Show when={sidebarRowParts().branch}><span class="task-branch">{shortBranch(props.task.branch)}</span></Show>
        <Show when={sidebarRowParts().changes}>
          <DiffStat additions={props.task.additions} deletions={props.task.deletions} />
        </Show>
        <Show when={props.comparing}><span class="task-compare">{t("task.compare")}</span></Show>
      </span>
      <Show when={sidebarRowParts().agent && (props.agents?.length ?? 0) > 1}>
        <For each={props.agents}>{(agent) => (
          <span class="task-agent">
            <StatusGlyph tone={statusTone(agent.status)} />
            <span class="task-agent-name">{agent.name}</span>
            <span class={`status-${statusTone(agent.status)}`}>{statusLabel(agent.status)}</span>
          </span>
        )}</For>
      </Show>
      <Show when={props.unread > 0}>
        <span class="task-extra">
          <MailboxBadge count={props.unread} />
        </span>
      </Show>
      <Show when={sidebarRowParts().statusText && props.task.note}>
        <span class={`task-note task-note-${tone()}`}>{props.task.note}</span>
      </Show>
      <Show when={menu()}>
        {(anchor) => (
          <Menu anchor={anchor()} label={t("taskMenu.label")} onClose={() => setMenu(undefined)}>
            <MenuItem hint="↵" onSelect={() => act(props.onSelect)}>{t("taskMenu.open")}</MenuItem>
            <Show when={props.onTogglePin}>
              <MenuItem onSelect={() => act(() => props.onTogglePin?.())}>
                {props.pinned ? t("taskMenu.unpin") : t("taskMenu.pin")}
              </MenuItem>
            </Show>
            <Show when={props.onRename}>
              <MenuItem onSelect={() => act(() => props.onRename?.())}>{t("taskMenu.rename")}</MenuItem>
            </Show>
            <Show when={props.onDuplicate && props.task.prompt}>
              <For each={props.duplicateAgents ?? []}>
                {(agent) => (
                  <MenuItem onSelect={() => act(() => props.onDuplicate?.(agent))}>
                    {t("taskMenu.duplicate").replace("{agent}", () => AGENT_NAME[agent])}
                  </MenuItem>
                )}
              </For>
            </Show>
            <Show when={props.onCompare && props.task.prompt}>
              <MenuItem onSelect={() => act(() => props.onCompare?.())}>{t("taskMenu.compare")}</MenuItem>
            </Show>
            <Show when={props.onFork && props.task.worktreePath}>
              <MenuItem disabled={forkable() !== true} title={forkable() === false ? t("taskMenu.forkNone") : undefined}
                onSelect={() => act(() => props.onFork?.())}>
                {t("taskMenu.fork")}
              </MenuItem>
            </Show>
            <Show when={props.onReview && props.task.worktreePath}>
              <For each={props.duplicateAgents ?? []}>
                {(agent) => (
                  <MenuItem disabled={forkable() !== true} title={forkable() === false ? t("taskMenu.forkNone") : undefined}
                    onSelect={() => act(() => props.onReview?.(agent))}>
                    {t("taskMenu.review").replace("{agent}", () => AGENT_NAME[agent])}
                  </MenuItem>
                )}
              </For>
            </Show>
            <MenuItem disabled={!props.task.branch}
              onSelect={() => act(async () => { await navigator.clipboard.writeText(props.task.branch ?? ""); pushToast({ tone: "success", message: t("taskMenu.branchCopied") }); })}>
              {t("taskMenu.copyBranch")}
            </MenuItem>
            <Show when={inApp && props.task.worktreePath}>
              <MenuItem onSelect={() => act(() => revealTask(props.task.id))}>
                {isMac ? t("taskMenu.showMac") : t("taskMenu.showOther")}
              </MenuItem>
              <MenuItem hint={t("taskMenu.editorHint")} onSelect={() => act(() => openTaskFolder(props.task.id))}>
                {t("taskMenu.editor")}
              </MenuItem>
            </Show>
            <Show when={props.onKeepOnly}>
              <MenuSeparator />
              <MenuItem onSelect={() => act(() => props.onCompareResults?.())}>{t("taskMenu.compareResults")}</MenuItem>
              <MenuItem onSelect={() => act(() => props.onKeepOnly?.())}>{t("taskMenu.keepOnly")}</MenuItem>
            </Show>
            <Show when={props.onArchive}>
              <MenuSeparator />
              <MenuItem onSelect={() => act(() => props.onArchive?.())}>{t("taskMenu.archive")}</MenuItem>
            </Show>
          </Menu>
        )}
      </Show>
    </button>
  );
}
