import { IconButton } from "./ui/IconButton";
import { Menu, MenuItem } from "./ui/Menu";
import { AddProjectItems } from "./AddProjectItems";
import type { AddProjectKind } from "../lib/project-choices";
import { For, Show, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import { SubagentWorktreeRow } from "./SubagentWorktreeRow";
import { subagentWorktrees, watchSubagentWorktrees, type SubagentWorktree } from "../lib/subagent-worktrees";
import { t } from "../i18n";
import { SETTINGS_KEYS } from "../lib/shortcut";
import { AGENT_KINDS } from "../lib/agent-catalog";
import { compareSiblings, orderWithChildren, orderWithCompare, pinnedFirst, taskGroup, type AgentKind, type TaskRow } from "../lib/tasks";
import type { PrChip } from "../lib/pr-status";
import { FolderRepos } from "./FolderRepos";
import { watchPrStatuses } from "../lib/pr-status-store";
import { Icon } from "./Icon";
import { attentionOf, sortByAttention } from "../lib/attention";
import { prioritySortEnabled } from "../lib/sidebar-sort";
import { TaskRowItem } from "./TaskRow";
import type { AgentState } from "../lib/status";
import { HiddenByFilter, TaskFilter } from "./TaskFilter";
import { hiddenCount, passesFilter, sidebarFilter } from "../lib/sidebar-filter";
import { createReorder } from "../lib/drag-reorder";
import "./ui/Reorder.css";

const COLLAPSED_KEY = "brachio.collapsedProjects";

function loadCollapsedProjects(): Set<string> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]");
    return new Set(Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

/** Sidebar task list across all registered projects. */
export function TaskList(props: {
  tasks: readonly TaskRow[];
  repos: readonly { id: string; name: string; isGit?: boolean }[];
  selectedId: string | undefined;
  onSelect: (id: string) => void;
  onNewTask?: (repoId: string) => void;
  /** Opens the dialog that imports a Git project's existing worktrees. */
  onImportWorktrees?: (repoId: string) => void;
  /** Takes the project off the list after the person confirms; its files stay. */
  onRemoveProject?: (repoId: string) => void;
  /** Adds a git repository found inside a folder project as a project of its own. */
  onAddFolderRepo?: (path: string) => Promise<void>;
  onAddRepo?: (kind: AddProjectKind) => void;
  onOpenArchived?: () => void;
  /** Opens Settings; its button sits at the foot of the sidebar. */
  onSettings?: () => void;
  /** Opens the rename dialog for a task. */
  onRenameTask?: (id: string) => void;
  onCompareTask?: (id: string) => void;
  /** Starts a new task with this task's prompt and another agent. */
  onDuplicateTask?: (id: string, agent: AgentKind) => void;
  /** Starts a new task from the task's latest restore point. */
  onForkTask?: (id: string) => void;
  /** Starts a reviewer agent on the task's changes. */
  onReviewTask?: (id: string, agent: AgentKind) => void;
  /** Tells which tasks are on screen, in order, for the number shortcuts. */
  onVisibleChange?: (ids: string[]) => void;
  /** Saves the project order after a drag or Alt+arrow move. */
  onReorderProjects?: (ids: string[]) => void;
  /** Saves one project's task order. */
  onReorderTasks?: (repoId: string, ids: string[]) => void;
  onArchiveTask?: (id: string) => void;
  /** Archives the other tasks of a comparison and keeps this one. */
  onKeepOnly?: (id: string) => void;
  onCompareResults?: (id: string) => void;
  /** Ids of the pinned tasks; they come first in their project. */
  pinned?: ReadonlySet<string>;
  onTogglePin?: (id: string, pinned: boolean) => void;
  onError?: (failure: unknown) => void;
  /** A project to show: its group opens when the object changes. */
  reveal?: { id: string };
  /** Starting set of collapsed projects; read from storage when left out. */
  initialCollapsed?: ReadonlySet<string>;
  /** Pull request chip per task; read from the pull request store when left out. */
  prFor?: (taskId: string) => PrChip | null;
  /** Worktrees subagents made inside a task's folder; read from git in the app when left out. */
  subagentsFor?: (taskId: string) => readonly SubagentWorktree[];
  needsYou: number;
  now: number;
  unreadForTask?: (taskId: string) => number;
  finishedUnread?: (taskId: string) => boolean;
  /** Every agent of a task with its state. */
  agentsFor?: (taskId: string) => readonly { key: string; name: string; status: AgentState }[];
}) {
  let groupsEl: HTMLElement | undefined;
  // Tasks seen so far. The first non-empty list is the baseline, so rows that were there at start do not all move at once.
  const known = new Set<string>();
  let baselined = false;
  createEffect(() => {
    for (const task of props.tasks) known.add(task.id);
    if (props.tasks.length > 0) baselined = true;
  });
  const projectReorder = createReorder({
    axis: "y",
    ids: () => props.repos.map((repo) => repo.id),
    container: () => groupsEl,
    scroller: () => groupsEl,
    handle: ".project-heading",
    label: (id) => projects().get(id) ?? "",
    onReorder: (ids) => props.onReorderProjects?.(ids),
  });
  const [addMenu, setAddMenu] = createSignal<HTMLElement>();
  const [projectMenu, setProjectMenu] = createSignal<{ id: string; anchor: HTMLElement }>();
  const projects = createMemo(() => new Map(props.repos.map((repo) => [repo.id, repo.name])));
  const groupIds = createMemo(() => [...projects().keys(), ""]);
  const folderProjects = createMemo(() => new Set(props.repos.filter((repo) => repo.isGit === false).map((repo) => repo.id)));
  const tasksByGroup = createMemo(() => {
    const groups = new Map(props.repos.map((repo) => [repo.id, [] as TaskRow[]]));
    const folders: TaskRow[] = [];
    for (const task of props.tasks) {
      if (!passesFilter(task, sidebarFilter(), props.selectedId)) continue;
      (groups.get(task.repoId ?? "") ?? folders).push(task);
    }
    groups.set("", folders);
    return groups;
  });
  // Pull request status of every task with a worktree, read one at a time. It only runs inside
  // the app, where the backend can answer.
  if ("__TAURI_INTERNALS__" in window) {
    onCleanup(watchPrStatuses(() => props.tasks.filter((task) => task.worktreePath).map((task) => task.id)));
  }
  // Worktrees subagents made in each task's folder. They are read again when a task is added or
  // removed, on window focus, and every 15 seconds.
  const worktreeTaskIds = createMemo(() => props.tasks.filter((task) => task.worktreePath).map((task) => task.id).join("\n"));
  if (!props.subagentsFor && "__TAURI_INTERNALS__" in window) {
    const watch = watchSubagentWorktrees(() => worktreeTaskIds().split("\n").filter((id) => id.length > 0));
    createEffect(on(worktreeTaskIds, () => watch.refresh()));
    onCleanup(watch.stop);
  }
  const subagentsOf = (taskId: string) => (props.subagentsFor ?? subagentWorktrees)(taskId);
  const [collapsed, setCollapsed] = createSignal<ReadonlySet<string>>(props.initialCollapsed ?? loadCollapsedProjects());
  createEffect(() => {
    const ids = groupIds().flatMap((id) => collapsed().has(id)
      ? []
      : orderWithCompare(orderWithChildren(pinnedFirst(tasksByGroup().get(id) ?? [], props.pinned ?? new Set()))).map((task) => task.id));
    props.onVisibleChange?.(ids);
  });
  const otherAgents = (task: TaskRow): AgentKind[] => AGENT_KINDS.filter((agent) => agent !== task.agent);
  const countsTitle = (tasks: readonly TaskRow[]) => {
    const needs = tasks.filter((task) => taskGroup(task.status) === "needs").length;
    const parts = [t("sidebar.countTasks").replace("{count}", String(tasks.length))];
    if (needs > 0) parts.push(t("sidebar.countNeeds").replace("{count}", String(needs)));
    return parts.join(", ");
  };
  createEffect(() => {
    const target = props.reveal;
    if (!target) return;
    setCollapsed((prev) => {
      if (!prev.has(target.id)) return prev;
      const next = new Set(prev);
      next.delete(target.id);
      try {
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
      } catch {
        // The groups remain usable for this run.
      }
      return next;
    });
  });
  const toggle = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      try {
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
      } catch {
        // The groups remain usable for this run.
      }
      return next;
    });

  return (
    <aside class="sidebar">
      <div class="sidebar-head">
        <h2>{t("sidebar.projects")}</h2>
        {/* Only shown when something needs the user, so a bare 0 is not mistaken for a project count. */}
        <Show when={props.needsYou > 0}>
          <span class="count" role="img" title={t("group.needs")} aria-label={`${t("group.needs")} ${props.needsYou}`}>{props.needsYou}</span>
        </Show>
        <TaskFilter />
        <Show when={props.onAddRepo}>
          <IconButton icon="plus" size="sm" label={t("sidebar.addProject")} aria-haspopup="menu"
            aria-expanded={addMenu() !== undefined}
            onClick={(event) => setAddMenu(addMenu() ? undefined : event.currentTarget)} />
          <Show when={addMenu()}>
            {(anchor) => (
              <Menu anchor={anchor()} label={t("sidebar.addProject")} onClose={() => setAddMenu(undefined)}>
                <AddProjectItems onPick={(kind) => { setAddMenu(undefined); props.onAddRepo?.(kind); }} />
              </Menu>
            )}
          </Show>
        </Show>
      </div>
      <HiddenByFilter count={hiddenCount(props.tasks, sidebarFilter(), props.selectedId)} />
      <Show when={projectMenu()}>
        {(open) => (
          <Menu anchor={open().anchor} label={t("sidebar.projectActions")} onClose={() => setProjectMenu(undefined)}>
            <MenuItem danger onSelect={() => { const id = open().id; setProjectMenu(undefined); props.onRemoveProject?.(id); }}>
              {t("project.remove")}
            </MenuItem>
          </Menu>
        )}
      </Show>
      <nav class="task-groups" aria-label={t("sidebar.projects")} ref={groupsEl}>
        <For each={groupIds()}>
          {(id) => {
            const name = () => projects().get(id) ?? t("sidebar.folderWorkspaces");
            const tasks = () => {
              const listed = tasksByGroup().get(id) ?? [];
              const ordered = prioritySortEnabled()
                ? sortByAttention(listed, (task) => attentionOf(task.status, props.finishedUnread?.(task.id) ?? false))
                : listed;
              return orderWithCompare(orderWithChildren(pinnedFirst(ordered, props.pinned ?? new Set())));
            };
            const expanded = () => !collapsed().has(id);
            let card: HTMLElement | undefined;
            const taskReorder = createReorder({
              axis: "y",
              ids: () => tasks().map((task) => task.id),
              container: () => card,
              scroller: () => groupsEl,
              label: (taskId) => tasks().find((task) => task.id === taskId)?.title ?? "",
              onReorder: (ids) => props.onReorderTasks?.(id, ids),
            });
            return (
              <section class="project-card" ref={card} {...(id && props.onReorderProjects ? projectReorder.item(id) : {})}>
                <div class="project-heading"
                  onContextMenu={(event) => {
                    if (!id || !props.onRemoveProject) return;
                    event.preventDefault();
                    setProjectMenu({ id, anchor: event.currentTarget });
                  }}>
                  <button class="group-head" type="button" aria-expanded={expanded()}
                    title={expanded() ? undefined : countsTitle(tasks())} onClick={() => toggle(id)}>
                    <Icon name={expanded() ? "chevronDown" : "chevronRight"} class="icon-xs" />
                    <span class="project-name" title={name()}>{name()}</span>
                    <span class="count">{tasks().length}</span>
                  </button>
                  <Show when={id && !folderProjects().has(id) && props.onImportWorktrees}>
                    <IconButton class="project-import" data-no-drag icon="download" size="sm"
                      title={t("sidebar.importWorktrees")} label={t("sidebar.importWorktreesIn").replace("{project}", () => name())}
                      onClick={() => props.onImportWorktrees?.(id)} />
                  </Show>
                  <Show when={id && props.onNewTask}>
                    <IconButton class="project-new-task" data-no-drag icon="plus" size="sm"
                      title={t("sidebar.newTask")} label={t("sidebar.newTaskIn").replace("{project}", () => name())}
                      onClick={() => props.onNewTask?.(id)} />
                  </Show>
                  <Show when={id && props.onRemoveProject}>
                    <IconButton class="project-more" data-no-drag icon="more" size="sm"
                      label={t("sidebar.projectActions")} aria-haspopup="menu" aria-expanded={projectMenu()?.id === id}
                      onClick={(event) => setProjectMenu(projectMenu()?.id === id ? undefined : { id, anchor: event.currentTarget })} />
                  </Show>
                </div>
                <Show when={expanded()}>
                  <For each={tasks()} fallback={<p class="project-empty">{t("sidebar.noProjectTasks")}</p>}>
                    {(task) => {
                      // Only a row that appears after the list was first filled opens into place.
                      const entering = baselined && !known.has(task.id);
                      const child = () => task.parentTaskId !== undefined && tasks().some((other) => other.id === task.parentTaskId);
                      return (
                        <>
                          <TaskRowItem
                            task={task}
                            child={child()}
                            entering={entering}
                            selected={task.id === props.selectedId}
                            now={props.now}
                            unread={props.unreadForTask?.(task.id) ?? 0}
                            finished={props.finishedUnread?.(task.id)}
                            agents={props.agentsFor?.(task.id)}
                            pr={props.prFor?.(task.id)}
                            onSelect={() => props.onSelect(task.id)}
                            reorder={props.onReorderTasks ? taskReorder.item(task.id) : undefined}
                            pinned={props.pinned?.has(task.id)}
                            onTogglePin={props.onTogglePin ? () => props.onTogglePin?.(task.id, !props.pinned?.has(task.id)) : undefined}
                            onRename={props.onRenameTask ? () => props.onRenameTask?.(task.id) : undefined}
                            onCompare={props.onCompareTask && task.repoId ? () => props.onCompareTask?.(task.id) : undefined}
                            duplicateAgents={otherAgents(task)}
                            onDuplicate={props.onDuplicateTask ? (agent) => props.onDuplicateTask?.(task.id, agent) : undefined}
                            onReview={props.onReviewTask ? (agent) => props.onReviewTask?.(task.id, agent) : undefined}
                            onFork={props.onForkTask ? () => props.onForkTask?.(task.id) : undefined}
                            onArchive={task.worktreePath ? () => props.onArchiveTask?.(task.id) : undefined}
                            comparing={compareSiblings(props.tasks, task).length > 0}
                            onKeepOnly={props.onKeepOnly && compareSiblings(props.tasks, task).length > 0
                              ? () => props.onKeepOnly?.(task.id) : undefined}
                            onCompareResults={props.onCompareResults && compareSiblings(props.tasks, task).length > 0
                              ? () => props.onCompareResults?.(task.id) : undefined}
                            onError={props.onError}
                          />
                          <For each={subagentsOf(task.id)}>
                            {(worktree) => <SubagentWorktreeRow worktree={worktree} underChild={child()} />}
                          </For>
                        </>
                      );
                    }}
                  </For>
                  <Show when={folderProjects().has(id) && props.onAddFolderRepo}>
                    <FolderRepos projectId={id} onAdd={(path) => props.onAddFolderRepo?.(path) ?? Promise.resolve()} />
                  </Show>
                </Show>
              </section>
            );
          }}
        </For>
      </nav>
      <Show when={props.onSettings || props.onOpenArchived}>
        <div class="sidebar-foot">
          <Show when={props.onSettings}>
            <IconButton icon="gear" label={t("titlebar.settings")} keys={SETTINGS_KEYS().split("+")}
              onClick={() => props.onSettings?.()} />
          </Show>
          <Show when={props.onOpenArchived}>
            <IconButton class="sidebar-foot-end" icon="archive" label={t("task.archived")} onClick={() => props.onOpenArchived?.()} />
          </Show>
        </div>
      </Show>
    </aside>
  );
}
