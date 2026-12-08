import { IconButton } from "./ui/IconButton";
import { visibleInterval } from "../lib/visible-interval";
import { AttachButton } from "./AttachButton";
import { TabClose } from "./TabClose";
import { terminalExcerpt } from "../lib/attachments";
import { takeDraftProblem } from "../lib/draft-problem";
import { readTerminalTail, terminalTailKeys } from "../lib/terminal-tail";
import { Button } from "./ui/Button";
import { For, Show, createComputed, createResource, createEffect, createMemo, createSignal, on, onCleanup, onMount, untrack } from "solid-js";
import { invoke } from "@tauri-apps/api/core";
import { t } from "../i18n";
import type { TaskRow } from "../lib/tasks";
import { AGENT_NAME } from "../lib/tasks";
import { AgentIcon } from "./AgentIcon";
import { statusTone, type AgentState } from "../lib/status";
import { Icon } from "./Icon";
import { ShellIcon } from "./BrandIcon";
import { MailboxBadge } from "./MailboxBadge";
import { ApprovalBar } from "./ApprovalBar";
import { TaskAccountLabel } from "./TaskAccountLabel";
import { TaskHeader } from "./TaskHeader";
import { StatusGlyph } from "./ui/StatusBadge";
import { Notice } from "./ui/Notice";
import type { SetupOutcome, SetupResult } from "../lib/setup-signal";
import { onShellRequest } from "../lib/shell-request";
import { Menu, MenuItem, MenuSeparator } from "./ui/Menu";
import { DropVeil } from "./DropVeil";
import { ReviewPane } from "./ReviewPane";
import { openReview, reviewMode, setReviewMode, yieldReview } from "../lib/review-view";
import { reviewNotes } from "../lib/review-notes";
import type { DiffTotals } from "../lib/diff";
import { taskIdOf } from "../lib/approvals";
import { CORE_AGENT } from "../lib/terminal";
import { MAX_MOUNTED_TERMINALS, drawnTaskIds, mountedTaskIds, touchRecent } from "../lib/terminal-parking";
import type { ApprovalQuestion } from "../lib/approvals";
import { loadLayouts, loadSecondaryAgents, loadSelectedSecondaryAgents, saveLayouts,
  saveSelectedSecondaryAgents, terminalKey, type TerminalLayout } from "../lib/terminal-layout";
import { installedShells, loadShells } from "../lib/shells";
import { loadRecentSpec, saveRecentSpec, sameSpec, tabKey, tabLabels, type TabSpec,
  type TaskTab } from "../lib/task-tabs";
import { agentOfKind, agentOfTab, hasTerminal, isAgentTab, isTabKind, type AgentTabKind } from "../lib/tab-kinds";
import { TabContentHost } from "./TabSurface";
import { BrowserFavicon } from "./BrowserFavicon";
import { browserSupport, closeView, forgetView, normalizeAddress, pageOf } from "../lib/browser-view";
import { firstLocalPage } from "../lib/local-link";
import { forgetTabState, isContentKind, planContentOpen, tabToEvict } from "../lib/tab-content";
import { markUnsaved } from "../lib/editor-settings";
import { confirmDialog } from "./ui/ConfirmDialog";
import { RenameDialog } from "./RenameDialog";
import { HandoffSummaryDialog } from "./HandoffSummaryDialog";
import { ReviewCommentsDialog } from "./ReviewCommentsDialog";
import { ReviewMenuButton } from "./ReviewMenuButton";
import { listReviewComments } from "../lib/review-comments";
import { createReorder, placeInOrder } from "../lib/drag-reorder";
import "./ui/Reorder.css";
import { onContentTabRequest, onNewTabRequest, type ContentTabRequest } from "../lib/tab-request";
import { registerGoToSource } from "../lib/actions";
import { CueMenu } from "./CueMenu";
import { PromptQueue } from "./PromptQueue";
import {
  SEND_SETTLE_MS, autoSendOn, clearTabQueue, queueAction, queuedPrompts, removeQueuedPrompt, steerBlock,
} from "../lib/prompt-queue";
import { isMac } from "../lib/shortcut";
import { clearSelectionRequest, fencedSelection, selectionRequest, type SelectionRequest } from "../lib/selection-send";
import { pushToast } from "../lib/toasts";
import { recordTaskActivity } from "../lib/task-activity";
import { prReport } from "../lib/pr-status-store";
import { feedbackItemsOf, loadFeedback, type FeedbackItem } from "../lib/pr-feedback";
import {
  autoFeedbackBlock, composeFeedback, conflictItem, markFeedbackSeen, newFeedback, prAutoFeedbackOn, prFeedbackBaselined, recordFeedbackSent,
  sentFeedbackIds, summaryDetail,
} from "../lib/pr-auto-feedback";
import type { AgentKind } from "../lib/agent-catalog";
import { tokenUsage } from "../lib/token-usage";
import { NEW_TAB_KEYS } from "../lib/shortcut";
import { TerminalPane, type PrepareDraft, type TerminalSession } from "./TerminalPane";
import { SplitResizer } from "./PanelResizer";
import { DEFAULT_SPLIT_RATIO, SPLIT_HANDLE_PX, clampSplitRatio, loadSplitRatio, saveSplitRatio } from "../lib/split-ratio";

export interface DraftTarget {
  key: string;
  agent: string;
  prepare: PrepareDraft;
}

/**
 * Main area for one task: header, tabs, the agent terminal, approval bar.
 *
 * Every task opened in this run keeps its terminal mounted, so its session
 * and screen survive switching tasks. Only the selected one is shown.
 */
export function TaskView(props: {
  task: TaskRow;
  visible: boolean;
  theme?: string;
  /** Ids of tasks whose terminal stays mounted. Keyed by id so a row update never restarts a session. */
  openIds: readonly string[];
  workspaceTasks: readonly TaskRow[];
  findTask: (id: string) => TaskRow | undefined;
  onStatus?: (taskId: string, key: string, status: AgentState, message: string | null) => void;
  statusForKey?: (taskId: string, key: string) => AgentState | undefined;
  takePrompt?: (taskId: string) => string | undefined;
  /** A permission question this task's agent is waiting on, and how to answer it. */
  questions?: readonly ApprovalQuestion[];
  requestedTab?: { key: string };
  onSecondaryKeys?: (keys: ReadonlyMap<string, readonly string[]>) => void;
  /** The name of every extra agent tab, by its key. */
  onAgentNames?: (names: ReadonlyMap<string, string>) => void;
  onSecondaryClosed?: (taskId: string, key: string) => void;
  /** Asked before the last tab of a task closes; resolves false to keep it. */
  confirmCloseLastTab?: (taskId: string) => Promise<boolean>;
  onAnswer?: (id: number, allow: boolean) => void;
  /** Tabs whose question closed without an answer from here. */
  closedElsewhere?: readonly string[];
  onDismissClosedElsewhere?: (key: string) => void;
  /** Setup commands waiting to be typed into the task's shell, which opens beside the agent. */
  hasSetupInput?: (taskId: string) => boolean;
  takeSetupInput?: (taskId: string) => string | undefined;
  onArchive?: () => void;
  onAgentSettings?: () => void;
  onDraftOriginal?: (text: string) => Promise<boolean>;
  /** Starts a reviewer agent on this task's changes; the header button is left out when missing. */
  onReview?: (agent: AgentKind) => void;
  /** Files and images chosen in the picker; they go into the agent input as a draft. */
  onAttachPaths?: (paths: string[]) => Promise<boolean>;
  onAttachPastedImage?: (image: Blob) => Promise<boolean>;
  /** Commands from brachio.toml waiting for the user's yes or no. */
  setupRequest?: { commands: readonly string[]; answer: (run: boolean) => void };
  setupFailure?: string;
  /** How the setup commands typed into the shell ended, once they have. */
  setupOutcome?: SetupOutcome;
  onSetupResult?: (taskId: string, result: SetupResult) => void;
  onRerunSetup?: () => void;
  retryingSetup?: boolean;
  onRetrySetup?: () => void;
  /** Whether the task's agent should continue its last conversation. */
  shouldResume?: (taskId: string) => boolean;
  registerDraftTarget: (taskId: string, target: () => DraftTarget | undefined) => () => void;
  unreadForTab?: (key: string | undefined) => number;
  mailboxRevision: number;
  mailPromptReady?: (id: string, key: string) => boolean;
  /** Files are being dragged over the terminal. */
  filesOver?: boolean;
  /** The task is a Git worktree, so its changes can be reviewed. */
  reviewable?: boolean;
  /** An agent of the task is in a turn, so files may still change. */
  turnActive?: boolean;
  onDiffTotals?: (taskId: string, totals: DiffTotals | undefined) => void;
  /** Opens the problem report with the error text. */
  onReportProblem?: (message: string) => void;
}) {
  const [handingOver, setHandingOver] = createSignal(false);
  const [choosingReview, setChoosingReview] = createSignal(false);
  /** The comments a review task waits to have the person pick from; refreshed when mailbox state changes. */
  const [pendingReview, { refetch: refetchReview }] = createResource(
    () => ("__TAURI_INTERNALS__" in window ? [props.task.id, props.mailboxRevision] as const : undefined),
    ([taskId]) => listReviewComments(taskId).catch(() => null),
  );
  const [workerPreamble] = createResource(
    () => (props.task.parentTaskId ? props.task.id : undefined),
    (taskId) => invoke<string | null>("task_worker_preamble", { taskId }).catch(() => null),
  );
  const [shells, setLayouts] = createSignal<ReadonlyMap<string, TerminalLayout>>(loadLayouts());
  // One left-terminal share for every split task; each slot clamps it to its own width.
  const [splitRatio, setSplitRatio] = createSignal(loadSplitRatio());
  const [tabMenu, setTabMenu] = createSignal<HTMLElement>();
  const restoredTabs = new Set<string>();
  const [tabsByTask, setTabsByTask] = createSignal<ReadonlyMap<string, readonly TaskTab[]>>(new Map());
  const [tabsReady, setTabsReady] = createSignal(false);
  const [tabsSaving, setTabsSaving] = createSignal(false);
  const [recentSpec, setRecentSpec] = createSignal<TabSpec | undefined>(loadRecentSpec());
  const failedSetup = () => {
    const outcome = props.setupOutcome;
    return outcome?.state === "failed" ? outcome : undefined;
  };
  // Tab failures are kept per task; a failure to read the stored tabs concerns every task.
  const [tabErrors, setTabErrors] = createSignal<ReadonlyMap<string, string>>(new Map());
  const setTabError = (id: string, message: string) => setTabErrors((current) => new Map(current).set(id, message));
  const [loadError, setLoadError] = createSignal("");
  const tabError = () => loadError() || tabErrors().get(props.task.id);
  let disposed = false;
  onCleanup(() => { disposed = true; });
  onMount(() => {
    void loadShells();
    if (!("__TAURI_INTERNALS__" in window)) return;
    const legacy = Object.fromEntries(loadSecondaryAgents());
    void invoke<Record<string, TaskTab[]>>("task_open_tabs", { legacy }).then((stored) => {
      if (disposed) return;
      // A kind this build does not know is left out rather than breaking the bar.
      const tabs = Object.fromEntries(Object.entries(stored).map(([id, list]) => [id, list.filter((tab) => isTabKind(tab.kind))]));
      for (const list of Object.values(tabs)) for (const tab of list) restoredTabs.add(tab.id);
      setTabsByTask(new Map(Object.entries(tabs)));
      setTabsReady(true);
    }).catch((failure) => { if (!disposed) setLoadError(String(failure)); });
  });
  const [selectedSecondary, setSelectedSecondary] =
    createSignal<ReadonlyMap<string, string>>(loadSelectedSecondaryAgents());
  const tabsOf = (id: string): readonly TaskTab[] => tabsByTask().get(id) ?? [];
  // When each tab was last shown in this run, so the tab limit closes the one left longest.
  const lastUsed = new Map<string, number>();
  let useClock = 0;
  // Content tabs whose view reported edits that closing would lose.
  const [dirtyTabs, setDirtyTabs] = createSignal<ReadonlySet<string>>(new Set());
  const setTabDirty = (tabId: string, dirty: boolean) => setDirtyTabs((current) => {
    if (current.has(tabId) === dirty) return current;
    const next = new Set(current);
    if (dirty) next.add(tabId); else next.delete(tabId);
    return next;
  });
  // Each task's temporary file tab: a single click opened it and the next single click replaces it.
  // Only this run knows it; a tab restored at start is always kept.
  const [temporaryTabs, setTemporaryTabs] = createSignal<ReadonlyMap<string, string>>(new Map());
  const isTemporary = (id: string, tab: TaskTab) => temporaryTabs().get(id) === tab.id;
  const setTemporary = (id: string, tabId: string | undefined) => setTemporaryTabs((current) => {
    if (current.get(id) === tabId) return current;
    const next = new Map(current);
    if (tabId) next.set(id, tabId); else next.delete(id);
    return next;
  });
  /** A double click or an edit keeps a temporary tab. */
  const keepTab = (id: string, tab: TaskTab) => {
    if (isTemporary(id, tab)) setTemporary(id, undefined);
  };
  const onContentDirty = (id: string, tab: TaskTab, dirty: boolean) => {
    setTabDirty(tab.id, dirty);
    markUnsaved(tabKey(id, tab), dirty, tab.target);
    if (dirty) keepTab(id, tab);
  };
  const selectedTab = (id: string): TaskTab | undefined => {
    const wanted = selectedSecondary().get(id);
    return tabsOf(id).find((tab) => tab.id === wanted);
  };
  const isTabSelected = (id: string, tab: TaskTab) => selectedTab(id)?.id === tab.id;
  const isSecondarySelected = (id: string) => selectedTab(id) !== undefined;
  const secondaryWriters = new Map<string, PrepareDraft>();
  const primaryWriters = new Map<string, PrepareDraft>();
  const shellOf = (id: string | null) =>
    installedShells().find((shell) => id === null ? shell.isDefault : shell.id === id) ?? { id: id ?? "" };
  const shellName = (id: string | null) =>
    installedShells().find((shell) => id === null ? shell.isDefault : shell.id === id)?.name ?? t("task.shell");
  const labels = createMemo(() => tabLabels(props.task.agent, tabsOf(props.task.id), shellName, (tabId) => pageOf(tabId)?.title));
  onCleanup(registerGoToSource(() => tabsOf(props.task.id).map((tab) => ({
    id: `tab:${props.task.id}:${tab.id}`,
    projectId: props.task.repoId ?? "",
    projectName: "",
    kind: isAgentTab(tab) ? "agent" as const : "terminal" as const,
    title: labels().get(tab.id) ?? "",
    path: props.task.worktreePath ?? undefined,
    tone: isAgentTab(tab) ? statusTone(props.task.status) : "unknown" as const,
    focus: () => selectTab(props.task.id, tab),
  }))));
  const agentTabs = (id: string) => tabsOf(id).filter(isAgentTab);
  createEffect(() => {
    props.onSecondaryKeys?.(new Map([...tabsByTask()].map(([id, list]) =>
      [id, list.filter(isAgentTab).map((tab) => tabKey(id, tab))])));
    const names = new Map<string, string>();
    for (const [id, list] of tabsByTask()) {
      const agent = props.findTask(id)?.agent;
      if (!agent || !list.some(isAgentTab)) continue;
      const named = tabLabels(agent, list, shellName);
      for (const tab of list) if (isAgentTab(tab)) names.set(tabKey(id, tab), named.get(tab.id) ?? "");
    }
    props.onAgentNames?.(names);
  });
  const selectTab = (id: string, tab: TaskTab | undefined) => {
    if (tab) lastUsed.set(tab.id, ++useClock);
    yieldReview(id);
    setSelectedSecondary((current) => {
      const next = new Map(current);
      if (tab) next.set(id, tab.id);
      else next.delete(id);
      return next;
    });
    saveSelectedSecondaryAgents(selectedSecondary());
    if (props.task.id === id && layout() === "shell") setLayout("agent");
  };
  const selectAgent = (id: string, extra: boolean) => {
    const first = agentTabs(id)[0];
    selectTab(id, extra ? first : undefined);
  };
  const openTab = async (spec: TabSpec, target?: string): Promise<TaskTab | undefined> => {
    const id = props.task.id;
    if (!tabsReady() || tabsSaving()) return undefined;
    const tabId = crypto.randomUUID();
    setTabsSaving(true);
    setTabError(id, "");
    try {
      // The target is kept as the backend stored it, so a later lookup and a restart agree.
      const stored = await invoke<string | null>("task_add_tab",
        { taskId: id, tabId, kind: spec.kind, shell: spec.shell, target: target ?? null });
      if (disposed) return undefined;
      const tab: TaskTab = { id: tabId, kind: spec.kind, shell: spec.shell, target: stored ?? null };
      setTabsByTask((current) => new Map(current).set(id, [...tabsOf(id), tab]));
      // The shortcut reopens a terminal kind; a file or page is always opened from where it is listed.
      if (!isContentKind(spec.kind)) {
        setRecentSpec(spec);
        saveRecentSpec(spec);
      }
      selectTab(id, tab);
      return tab;
    } catch (failure) {
      setTabError(id, String(failure));
      return undefined;
    } finally {
      setTabsSaving(false);
    }
  };
  const closeTab = async (tab: TaskTab, asked = false) => {
    const id = props.task.id;
    if (!tabsReady() || tabsSaving()) return;
    if (!asked && dirtyTabs().has(tab.id) && !(await confirmUnsaved(tab))) return;
    const queued = queuedPrompts(tabKey(id, tab)).length;
    if (!asked && queued > 0 && !(await confirmQueued(tab, queued))) return;
    if (tabsOf(id).length === 1 && props.confirmCloseLastTab && !(await props.confirmCloseLastTab(id))) return;
    setTabsSaving(true);
    setTabError(id, "");
    try {
      await invoke("task_close_tab", { taskId: id, tabId: tab.id });
      if (disposed) return;
      const wasSelected = isTabSelected(id, tab);
      setTabsByTask((current) => new Map(current).set(id, tabsOf(id).filter((other) => other.id !== tab.id)));
      forgetTabState(tabKey(id, tab));
      if (tab.kind === "browser") forgetView(tab.id);
      // Only once the tab is really gone: a refused close keeps its queued prompts.
      clearTabQueue(tabKey(id, tab));
      setTabDirty(tab.id, false);
      markUnsaved(tabKey(id, tab), false);
      if (isTemporary(id, tab)) setTemporary(id, undefined);
      lastUsed.delete(tab.id);
      props.onSecondaryClosed?.(id, tabKey(id, tab));
      if (wasSelected) selectTab(id, undefined);
    } catch (failure) {
      setTabError(id, String(failure));
    } finally {
      setTabsSaving(false);
    }
  };
  const confirmUnsaved = (tab: TaskTab) => confirmDialog({
    title: t("tab.unsavedTitle").replace("{name}", () => labels().get(tab.id) ?? ""),
    body: t("tab.unsavedBody"),
    confirmLabel: t("tab.unsavedClose"),
    cancelLabel: t("tab.unsavedKeep"),
  });
  const reorderTabs = (ids: readonly string[]) => {
    const id = props.task.id;
    const before = tabsOf(id);
    setTabsByTask((current) => new Map(current).set(id, placeInOrder(before, ids)));
    invoke("task_reorder_tabs", { taskId: id, tabIds: ids }).catch((failure) => {
      setTabsByTask((current) => new Map(current).set(id, before));
      setTabError(id, String(failure));
    });
  };
  const confirmQueued = (tab: TaskTab, count: number) => confirmDialog({
    title: t("tab.queuedTitle").replace("{name}", () => labels().get(tab.id) ?? ""),
    body: t("tab.queuedBody"),
    loss: [{ label: t("task.lossQueuedPrompts"), count }],
    confirmLabel: t("tab.queuedClose"),
    cancelLabel: t("tab.unsavedKeep"),
    tone: "danger",
  });
  // Shows a file or page in a tab: the tab that already shows it, else a new one. At the limit the
  // tab left longest closes first, after asking when it has unsaved edits. The target is checked
  // and written the stored way before anything closes, so a refused one costs no tab.
  const openContent = async (request: ContentTabRequest) => {
    const id = props.task.id;
    const stillHere = () => !disposed && props.task.id === id && tabsReady() && !tabsSaving();
    if (request.taskId !== id || !props.task.worktreePath || !stillHere()) return;
    let target: string;
    try {
      target = await invoke<string>("task_tab_target", { kind: request.kind, target: request.target });
    } catch (failure) {
      setTabError(id, String(failure));
      return;
    }
    if (!stillHere()) return;
    const temporary = request.temporary === true;
    const plan = planContentOpen(tabsOf(id), request.kind, target,
      { temporary, temporaryId: temporaryTabs().get(id), dirty: dirtyTabs() });
    if (plan.action === "select") {
      selectTab(id, plan.tab);
      if (plan.keep) keepTab(id, plan.tab);
      return;
    }
    if (plan.action === "replace") {
      // The new tab takes the replaced one's place in the strip.
      const at = tabsOf(id).findIndex((tab) => tab.id === plan.tab.id);
      await closeTab(plan.tab, true);
      if (!stillHere() || tabsOf(id).some((tab) => tab.id === plan.tab.id)) return;
      const opened = await openTab({ kind: request.kind, shell: null }, target);
      if (!opened) return;
      setTemporary(id, opened.id);
      const ids = tabsOf(id).map((tab) => tab.id).filter((tabId) => tabId !== opened.id);
      ids.splice(Math.min(at, ids.length), 0, opened.id);
      if (ids.some((tabId, index) => tabsOf(id)[index]?.id !== tabId)) reorderTabs(ids);
      return;
    }
    // Restored tabs can be over the limit, so close until there is room.
    for (;;) {
      const evict = tabToEvict(tabsOf(id), request.kind, lastUsed, selectedTab(id)?.id);
      if (!evict) break;
      if (dirtyTabs().has(evict.id) && !(await confirmUnsaved(evict))) return;
      if (!stillHere()) return;
      await closeTab(evict, true);
      if (!stillHere() || tabsOf(id).some((tab) => tab.id === evict.id)) return;
    }
    const opened = await openTab({ kind: request.kind, shell: null }, target);
    if (opened && temporary) setTemporary(id, opened.id);
  };
  // One request at a time; the latest one that arrives meanwhile runs next, so the double click
  // that follows a single click still keeps the tab the single click is opening.
  let contentBusy = false;
  let queuedContent: ContentTabRequest | undefined;
  const requestContent = async (request: ContentTabRequest) => {
    if (contentBusy) {
      queuedContent = request;
      return;
    }
    contentBusy = true;
    try {
      await openContent(request);
    } finally {
      contentBusy = false;
    }
    const next = queuedContent;
    queuedContent = undefined;
    if (next && !disposed) await requestContent(next);
  };
  onCleanup(onContentTabRequest((request) => void requestContent(request)));
  const [tabActions, setTabActions] = createSignal<{ anchor: HTMLElement; tab: TaskTab }>();
  const [renamingTab, setRenamingTab] = createSignal<TaskTab>();
  const renameTab = (tab: TaskTab, name: string) => {
    const id = props.task.id;
    setRenamingTab(undefined);
    const stored = name === "" ? null : name;
    const update = (value: string | null | undefined) =>
      setTabsByTask((current) => new Map(current).set(id, tabsOf(id).map((other) => (other.id === tab.id ? { ...other, name: value } : other))));
    const before = tab.name;
    update(stored);
    invoke("task_rename_tab", { taskId: id, tabId: tab.id, name: stored }).catch((failure) => {
      update(before);
      setTabError(id, String(failure));
    });
  };
  // A new browser tab asks for its address, offering the task's first local server.
  const [browser] = createResource(browserSupport);
  const [pageDraft, setPageDraft] = createSignal<{ value: string; error?: string }>();
  const askForPage = async () => {
    const first = await firstLocalPage(props.task.id).catch(() => undefined);
    setPageDraft({ value: first ?? "" });
  };
  const openPage = (text: string) => {
    const url = normalizeAddress(text);
    if (!url) {
      setPageDraft({ value: text, error: t("browser.badAddress") });
      return;
    }
    setPageDraft(undefined);
    void requestContent({ taskId: props.task.id, kind: "browser", target: url });
  };
  const closeTabs = async (tabs: readonly TaskTab[]) => {
    for (const tab of tabs) await closeTab(tab);
  };
  let tabRow: HTMLDivElement | undefined;
  const tabReorder = createReorder({
    axis: "x",
    ids: () => tabsOf(props.task.id).map((tab) => tab.id),
    container: () => tabRow,
    scroller: () => tabRow,
    label: (tabId) => labels().get(tabId) ?? "",
    onReorder: (ids) => reorderTabs(ids),
  });
  const quickSpec = (): TabSpec => recentSpec() ?? { kind: "shell", shell: null };
  onCleanup(onNewTabRequest((id) => {
    if (id === props.task.id && props.task.worktreePath) void openTab(quickSpec());
  }));
  const setShells = (update: (current: ReadonlyMap<string, TerminalLayout>) => ReadonlyMap<string, TerminalLayout>) => {
    setLayouts((current) => update(current));
    saveLayouts(shells());
  };
  const reviewing = () => (props.reviewable && props.task.worktreePath ? reviewMode(props.task.id) : undefined);
  const reviewFull = () => reviewing() === "full";
  const layout = () => shells().get(props.task.id) ?? "agent";
  const setLayout = (next: TerminalLayout) => {
    if (props.task.worktreePath) {
      yieldReview(props.task.id);
      setShells((current) => new Map(current).set(props.task.id, next));
    }
  };
  onCleanup(onShellRequest((id) => {
    if (id === props.task.id) setLayout("shell");
  }));
  const selectKey = (key: string) => {
    const id = props.task.id;
    if (key === terminalKey(id, "agent")) selectAgent(id, false);
    else {
      const tab = agentTabs(id).find((candidate) => tabKey(id, candidate) === key);
      if (tab) selectTab(id, tab);
    }
  };
  createEffect(on([() => props.requestedTab, tabsReady], ([request, ready]) => {
    if (request && ready) selectKey(request.key);
  }));
  const selectionTargets = (sourceKey: string) => {
    const id = props.task.id;
    const primary = terminalKey(id, "agent");
    const targets = [{ key: primary, label: AGENT_NAME[props.task.agent] }];
    for (const tab of agentTabs(id)) {
      targets.push({ key: tabKey(id, tab), label: labels().get(tab.id) ?? "" });
    }
    return targets.filter((target) => target.key !== sourceKey);
  };
  const sendSelection = async (key: string, picked: SelectionRequest) => {
    selectKey(key);
    // The destination tab becomes active first; a hidden terminal refuses input.
    await new Promise((resolve) => setTimeout(resolve, 80));
    if (props.task.id !== picked.taskId || activeAgentTab() !== key) return;
    const writer = key === terminalKey(picked.taskId, "agent") ? primaryWriters.get(picked.taskId) : secondaryWriters.get(key);
    const prepared = writer?.(picked.format === "reference" ? picked.text : fencedSelection(picked.text));
    if (prepared && await prepared.insert()) pushToast({ tone: "success", message: t("selection.sent") });
    else pushToast({ tone: "error", message: t("selection.notReady") });
  };
  // A hidden terminal takes no input, so the agent's tab is shown beside the changes first.
  const sendReview = async (id: string, key: string, text: string): Promise<string | undefined> => {
    setReviewMode(id, "side");
    selectKey(key);
    await new Promise((resolve) => setTimeout(resolve, 80));
    if (props.task.id !== id || activeAgentTab() !== key) return t("draft.problem.changed");
    if (props.questions?.some((question) => question.key === key)) return t("draft.problem.approval");
    if (tabTone(key) === "working") return t("reviewTab.working");
    const writer = key === terminalKey(id, "agent") ? primaryWriters.get(id) : secondaryWriters.get(key);
    const prepared = writer?.(text);
    if (!prepared) {
      const problem = writer?.problem?.();
      return t(problem === "exited" || problem === "blocked" ? `draft.problem.${problem}` : "draft.problem.notReady");
    }
    if (prepared.userTyped) return t("queue.steer.typing");
    queueHolds.set(key, Date.now());
    const sent = await prepared.insert(true).catch(() => false);
    if (sent) return undefined;
    queueHolds.delete(key);
    return t("draft.problem.changed");
  };
  // Queued prompts go to a tab when its agent is idle. A tab is held after a send (or a draft) until
  // the agent has left idle, so one prompt is never followed at once by the next.
  const noteSentPrompt = (how: "queue" | "steer", tab?: string) => {
    const detail = tab ? `${how}:${tab}` : how;
    if ("__TAURI_INTERNALS__" in window) void recordTaskActivity(props.task.id, "prompt_sent", detail, Date.now()).catch(() => {});
  };
  const queueHolds = new Map<string, number>();
  const [queueTick, setQueueTick] = createSignal(0);
  const drainQueue = (key: string) => {
    const tone = tabTone(key);
    if (tone !== "ready") { queueHolds.delete(key); return; }
    const item = queuedPrompts(key)[0];
    if (!item) return;
    const heldAt = queueHolds.get(key);
    if (heldAt !== undefined && Date.now() - heldAt < SEND_SETTLE_MS) return;
    const writer = key === terminalKey(props.task.id, "agent") ? primaryWriters.get(props.task.id) : secondaryWriters.get(key);
    const prepared = writer?.(item.text);
    const action = prepared && queueAction({ tone, hasItems: true, auto: autoSendOn(key), userTyped: prepared.userTyped,
      holding: false });
    if (!prepared || !action) return;
    queueHolds.set(key, action === "draft" ? Number.POSITIVE_INFINITY : Date.now());
    void prepared.insert(action === "send").then((ok) => {
      if (ok && action === "send") noteSentPrompt("queue");
      if (ok) removeQueuedPrompt(key, item.id);
      else queueHolds.delete(key);
    }).catch(() => queueHolds.delete(key));
  };
  onMount(() => {
    onCleanup(visibleInterval(() => setQueueTick((tick) => tick + 1), 1500));
  });
  createEffect(() => {
    queueTick();
    const id = props.task.id;
    if (!props.visible) return;
    for (const key of [terminalKey(id, "agent"), ...agentTabs(id).map((tab) => tabKey(id, tab))]) drainQueue(key);
  });
  // With "send PR feedback automatically" on, new failed checks, review comments and a merge conflict go to the
  // task's first agent as one prompt. The pull request is read by the task list's own refresh; this only looks at
  // its latest answer, and tries again on the next tick when the agent is not idle or the input holds text.
  const feedbackReads = new Map<string, { checkedAt: number | null; items: FeedbackItem[]; partial: boolean } | "loading">();
  const sendPrFeedback = () => {
    const id = props.task.id;
    if (!prAutoFeedbackOn(id)) return;
    const key = terminalKey(id, "agent");
    const heldAt = queueHolds.get(key);
    if (tabTone(key) !== "ready" || (heldAt !== undefined && Date.now() - heldAt < SEND_SETTLE_MS)) return;
    const report = prReport(id);
    const snapshot = report?.snapshot;
    if (!report || !snapshot || snapshot.state !== "open") return;
    const read = feedbackReads.get(id);
    if (read === "loading") return;
    if (read === undefined || read.checkedAt !== report.checkedAtMs) {
      feedbackReads.set(id, "loading");
      void loadFeedback(id).then((feedback) => {
        feedbackReads.set(id, {
          checkedAt: report.checkedAtMs, items: feedbackItemsOf(feedback), partial: !!feedback.inlineError,
        });
      }).catch(() => feedbackReads.delete(id));
      return;
    }
    const conflict = conflictItem(snapshot);
    const present = read.partial ? undefined
      : new Set([...read.items, ...(conflict ? [conflict] : [])].map((item) => item.id));
    // Comments that were there when the setting was turned on are not new.
    if (!prFeedbackBaselined(id)) {
      markFeedbackSeen(id, read.items.filter((item) => item.kind === "comment").map((item) => item.id), present);
    }
    const send = composeFeedback(newFeedback({ enabled: true, items: read.items, snapshot, sent: sentFeedbackIds(id) }));
    if (!send) return;
    const prepared = primaryWriters.get(id)?.(send.text);
    if (!prepared || autoFeedbackBlock({ enabled: true, hasNew: true, tone: "ready", userTyped: prepared.userTyped })) return;
    queueHolds.set(key, Date.now());
    void prepared.insert(true).then((ok) => {
      if (!ok) { queueHolds.delete(key); return; }
      const at = Date.now();
      recordFeedbackSent(id, at, send.text, send.items.map((item) => item.id), present);
      if ("__TAURI_INTERNALS__" in window) void recordTaskActivity(id, "prompt_sent", `pr:${summaryDetail(send.summary)}`, at).catch(() => {});
    }).catch(() => queueHolds.delete(key));
  };
  createEffect(() => {
    queueTick();
    if (props.visible) sendPrFeedback();
  });
  const [queueOpen, setQueueOpen] = createSignal(false);
  const agentOfKey = (key: string): AgentKind => {
    const tab = agentTabs(props.task.id).find((candidate) => tabKey(props.task.id, candidate) === key);
    return tab ? agentOfKind(tab.kind) : props.task.agent;
  };
  // Typed into the working agent and sent with Enter, which is how the agent itself folds in a follow-up.
  const steerTab = async (key: string, text: string) => {
    const writer = key === terminalKey(props.task.id, "agent") ? primaryWriters.get(props.task.id) : secondaryWriters.get(key);
    const prepared = writer?.(text);
    if (prepared && steerBlock({ agent: agentOfKey(key), tone: tabTone(key), userTyped: prepared.userTyped, text }) === "typing") {
      pushToast({ tone: "error", message: t("queue.steer.typing") });
      return false;
    }
    if (prepared && await prepared.insert(true)) {
      noteSentPrompt("steer", selectionTargets("").find((target) => target.key === key)?.label);
      return true;
    }
    pushToast({ tone: "error", message: t("queue.steerFailed") });
    return false;
  };
  const tailLabel = (key: string) => {
    const title = props.findTask(taskIdOf(key))?.title ?? key;
    return `${title} · ${key.split(":")[1]?.startsWith("shell") ? t("task.shell") : t("attach.agentTab")}`;
  };
  const tailChoices = (own: string) =>
    terminalTailKeys().filter((key) => key !== own).map((key) => ({ key, label: tailLabel(key) }));
  const attach = async (draft: () => Promise<boolean> | undefined) => {
    try {
      if (!(await draft())) {
        const problem = takeDraftProblem();
        if (problem) props.onReportProblem?.(problem);
      }
    } catch (failure) {
      props.onReportProblem?.(String(failure));
    }
  };
  const activeAgentTab = () => {
    if (layout() === "shell" || reviewFull()) return undefined;
    const id = props.task.id;
    const tab = selectedTab(id);
    if (!tab) return terminalKey(id, "agent");
    return isAgentTab(tab) ? tabKey(id, tab) : undefined;
  };
  const agentTabKey = () => {
    const tab = selectedTab(props.task.id);
    return tab && isAgentTab(tab) ? tabKey(props.task.id, tab) : terminalKey(props.task.id, "agent");
  };
  const pendingAgentName = (key: string) => {
    const tab = agentTabs(props.task.id).find((candidate) => tabKey(props.task.id, candidate) === key);
    return AGENT_NAME[tab ? agentOfKind(tab.kind) : props.task.agent];
  };
  const approval = () => props.questions?.find((question) => question.key === activeAgentTab());
  const [sending, setSending] = createSignal<number>();
  // A request restored after a failed answer comes back with the same id.
  createEffect(() => {
    const id = sending();
    if (id !== undefined && !props.questions?.some((question) => question.id === id)) setSending(undefined);
  });
  const answer = (id: number, allow: boolean) => {
    setSending(id);
    props.onAnswer?.(id, allow);
  };
  const closedHere = () => {
    const key = activeAgentTab();
    return key && !approval() && props.closedElsewhere?.includes(key) ? key : undefined;
  };
  const otherApproval = () => props.questions?.find((question) => question.key !== approval()?.key);
  const tabTone = (key: string | undefined) => {
    if (!key) return statusTone({ state: "unknown" });
    if (props.questions?.some((question) => question.key === key)) return "blocked";
    return statusTone(props.statusForKey?.(props.task.id, key) ?? { state: "unknown" });
  };
  createEffect(() => {
    const id = props.task.id;
    if (props.hasSetupInput?.(id) && !shells().has(id)) setLayout("split");
  });
  const closeShell = () => {
    setShells((current) => {
      const next = new Map(current);
      next.delete(props.task.id);
      return next;
    });
  };
  // A task with an in-app terminal never parks: unmounting would stop its program.
  const [unhosted, setUnhosted] = createSignal<ReadonlySet<string>>(new Set());
  const noteHosted = (id: string, hosted: boolean) => {
    if (hosted) return;
    setUnhosted((current) => (current.has(id) ? current : new Set(current).add(id)));
  };
  const [recent, setRecent] = createSignal<readonly string[]>([]);
  createEffect(() => {
    const id = props.task.id;
    setRecent((history) => touchRecent(history, id));
  });
  const mounted = createMemo(() => mountedTaskIds(props.openIds, recent(), unhosted(), MAX_MOUNTED_TERMINALS));
  // Tasks beyond the six most recent are parked: the program runs on, the screen is dropped.
  const parkedIds = new Set<string>();
  const [waking, setWaking] = createSignal<ReadonlySet<string>>(new Set());
  createComputed(() => {
    const live = new Set(mounted());
    for (const id of props.openIds) {
      if (live.has(id) || parkedIds.has(id)) continue;
      parkedIds.add(id);
      // A parked task gives back its pages' memory; each page opens again at its address when shown.
      for (const tab of untrack(() => tabsOf(id))) if (tab.kind === "browser") closeView(tab.id);
    }
    for (const id of live) {
      if (!parkedIds.delete(id)) continue;
      setWaking((current) => new Set(current).add(id));
      requestAnimationFrame(() => setTimeout(() => setWaking((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      }), 0));
    }
  });
  const drawn = createMemo(() => drawnTaskIds(mounted(), waking()));
  const mountedBefore = new Set<string>();
  // Called once per terminal: the first prompt goes only to the first session.
  const sessionFor = (id: string): TerminalSession | undefined => {
    const task = props.findTask(id);
    const cwd = task?.worktreePath;
    if (task === undefined || cwd === undefined) return undefined;
    const resume = props.shouldResume?.(task.id) || mountedBefore.has(task.id);
    mountedBefore.add(task.id);
    return {
      agent: CORE_AGENT[task.agent],
      cwd,
      prompt: props.takePrompt?.(task.id),
      // A pane mounted again after parking continues the conversation instead of starting one.
      resume,
      sessionId: task.agentSessionId,
      key: terminalKey(task.id, "agent"),
    };
  };
  return (
    <section class="task-view" classList={{ "view-hidden": !props.visible }}>
      <TaskHeader title={props.task.title} status={props.task.status}
        branch={props.task.branch} additions={props.task.additions} deletions={props.task.deletions}
        tokens={tokenUsage(props.task.id)}
        account={<TaskAccountLabel taskId={props.task.id} onSettings={props.onAgentSettings} />}
        actions={<>
          <CueMenu taskId={props.task.id} repoId={props.task.repoId} />
          <Show when={props.task.worktreePath}>
            <IconButton icon="archive" label={t("task.archive")} disabled={!props.onArchive}
              onClick={() => props.onArchive?.()} />
          </Show>
        </>} />
      <div class="tabs" role="tablist" ref={tabRow}>
        <button class="tab" role="tab" aria-selected={!reviewFull() && layout() !== "shell" && !isSecondarySelected(props.task.id)} type="button"
          onClick={() => selectAgent(props.task.id, false)}>
          <StatusGlyph tone={tabTone(terminalKey(props.task.id, "agent"))} />
          <AgentIcon agent={props.task.agent} />
          {AGENT_NAME[props.task.agent]}
          <MailboxBadge count={props.unreadForTab?.(terminalKey(props.task.id, "agent")) ?? 0} />
        </button>
        {/* The main session is the task itself, so its x archives the task (App asks first). */}
        <Show when={props.task.worktreePath && props.onArchive}>
          <TabClose label={t("task.archive")} onClose={() => props.onArchive?.()} />
        </Show>
        <For each={tabsOf(props.task.id)}>
          {(tab) => (
            <div class="tab-item" role="presentation"
              data-selected={!reviewFull() && layout() !== "shell" && isTabSelected(props.task.id, tab)}
              data-temporary={isTemporary(props.task.id, tab) || undefined}
              {...tabReorder.item(tab.id)}>
              <button class="tab" role="tab" type="button" aria-haspopup="menu"
                aria-selected={!reviewFull() && layout() !== "shell" && isTabSelected(props.task.id, tab)}
                title={isTemporary(props.task.id, tab) ? t("tab.temporaryHint") : undefined}
                onClick={() => { selectTab(props.task.id, tab); }}
                onDblClick={() => keepTab(props.task.id, tab)}
                onContextMenu={(event) => { event.preventDefault(); setTabActions({ anchor: event.currentTarget, tab }); }}>
                <Show when={agentOfTab(tab)} fallback={
                  <Show when={tab.kind === "shell"} fallback={tab.kind === "browser"
                    ? <BrowserFavicon tabId={tab.id} target={tab.target} />
                    : <Icon name="file" class="icon-sm" />}>
                    <ShellIcon shell={shellOf(tab.shell)} class="icon-sm" />
                  </Show>}>
                  {(agent) => (
                    <>
                      <StatusGlyph tone={tabTone(tabKey(props.task.id, tab))} />
                      <AgentIcon agent={agent()} />
                    </>
                  )}
                </Show>
                {labels().get(tab.id)}
                <Show when={isAgentTab(tab)}>
                  <MailboxBadge count={props.unreadForTab?.(tabKey(props.task.id, tab)) ?? 0} />
                </Show>
                <Show when={dirtyTabs().has(tab.id)}>
                  <span class="tab-unsaved" role="img" aria-label={t("tab.unsaved")} title={t("tab.unsaved")} />
                </Show>
              </button>
              <TabClose disabled={tabsSaving()} onClose={() => void closeTab(tab)} />
            </div>
          )}
        </For>
        <Show when={shells().has(props.task.id)}>
          <div class="tab-item" role="presentation" data-selected={!reviewFull() && layout() === "shell"}>
            <button class="tab" role="tab" aria-selected={!reviewFull() && layout() === "shell"} type="button"
              onClick={() => setLayout("shell")}>
              <Icon name="terminal" class="icon-sm" />
              {t("task.shell")}
            </button>
            <TabClose onClose={closeShell} />
          </div>
        </Show>
        <Show when={props.reviewable && props.task.worktreePath}>
          <button class="tab" role="tab" type="button" aria-selected={reviewing() !== undefined}
            onClick={() => openReview(props.task.id)}>
            <Icon name="diff" class="icon-sm" />
            {t("reviewTab.title")}
            <Show when={reviewNotes(props.task.id).length}>
              {(count) => <span class="tab-count" aria-label={t("reviewTab.count").replace("{count}", String(count()))}>{count()}</span>}
            </Show>
          </button>
        </Show>
        <Show when={props.task.worktreePath}>
          <IconButton icon="plus" size="sm" class="tab-add" label={t("task.addTab")} hint={t("task.addTabHint")} aria-haspopup="menu"
            aria-expanded={tabMenu() !== undefined}
            onClick={(event) => setTabMenu(tabMenu() ? undefined : event.currentTarget)} />
        </Show>
        <Show when={activeAgentTab()}>
          {(key) => <AttachButton class="tab-queue" defaultPath={props.task.worktreePath ?? undefined}
            tails={() => tailChoices(key())}
            onPaths={(paths) => void attach(() => props.onAttachPaths?.(paths))}
            onTail={(tail) => void attach(() => {
              const lines = readTerminalTail(tail);
              return lines ? props.onDraftOriginal?.(terminalExcerpt(tailLabel(tail), lines)) : undefined;
            })} />}
        </Show>
        <Show when={activeAgentTab()}>
          {(key) => <IconButton icon="list" size="sm" class="tab-queue" label={t("queue.title")} hint={t("queue.hint")}
            badge={queuedPrompts(key()).length} aria-expanded={queueOpen()}
            onClick={() => setQueueOpen(!queueOpen())} />}
        </Show>
        <Show when={activeAgentTab() && props.workspaceTasks.length > 1}>
          <IconButton icon="mail" size="sm" class="tab-handoff" label={t("handoff.open")} hint={t("handoff.openHint")} onClick={() => setHandingOver(true)} />
        </Show>
        <Show when={props.onReview && props.task.worktreePath && !pendingReview()}>
          <ReviewMenuButton taskId={props.task.id} agent={props.task.agent} onReview={(agent) => props.onReview?.(agent)} />
        </Show>
        <Show when={pendingReview()?.comments.length ? pendingReview() : undefined}>
          {(review) => <IconButton icon="mail" size="sm" class="tab-handoff" label={t("review.open")} hint={t("review.openHint")}
            badge={review().comments.length} onClick={() => setChoosingReview(true)} />}
        </Show>
        <Show when={choosingReview() ? pendingReview() : undefined}>
          {(review) => (
            <ReviewCommentsDialog reviewerTaskId={props.task.id} review={review()}
              onDone={() => { setChoosingReview(false); void refetchReview(); }}
              onClose={() => setChoosingReview(false)} />
          )}
        </Show>
        <Show when={handingOver() ? activeAgentTab() : undefined}>
          {(key) => (
            <HandoffSummaryDialog targetKey={key()}
              sources={props.workspaceTasks.filter((task) => task.id !== props.task.id && task.worktreePath)}
              initialSourceId={props.task.parentTaskId ?? props.workspaceTasks.find((task) => task.id !== props.task.id)?.id ?? ""}
              onDraft={(text) => props.onDraftOriginal?.(text) ?? Promise.resolve(false)}
              onClose={() => setHandingOver(false)} />
          )}
        </Show>
        <Show when={tabActions()}>
          {(current) => (
            <Menu anchor={current().anchor} label={t("tabMenu.label")} onClose={() => setTabActions(undefined)}>
              <MenuItem onSelect={() => { setTabActions(undefined); setRenamingTab(current().tab); }}>{t("tabMenu.rename")}</MenuItem>
              {/* A file or page is shown once per task: two tabs editing one file would each keep their own
                  unsaved text, and a copy would skip the tab limit. Terminal tabs copy their kind and shell. */}
              <Show when={!isContentKind(current().tab.kind)}>
                <MenuItem disabled={!tabsReady() || tabsSaving()}
                  onSelect={() => { setTabActions(undefined); void openTab({ kind: current().tab.kind, shell: current().tab.shell }); }}>
                  {t("tabMenu.duplicate")}
                </MenuItem>
              </Show>
              <MenuSeparator />
              <MenuItem disabled={tabsSaving()} onSelect={() => { setTabActions(undefined); void closeTab(current().tab); }}>{t("tabMenu.close")}</MenuItem>
              <MenuItem disabled={tabsSaving() || tabsOf(props.task.id).length < 2}
                onSelect={() => { setTabActions(undefined); void closeTabs(tabsOf(props.task.id).filter((tab) => tab.id !== current().tab.id)); }}>
                {t("tabMenu.closeOthers")}
              </MenuItem>
              <MenuItem disabled={tabsSaving() || tabsOf(props.task.id).findIndex((tab) => tab.id === current().tab.id) === tabsOf(props.task.id).length - 1}
                onSelect={() => {
                  const tabs = tabsOf(props.task.id);
                  setTabActions(undefined);
                  void closeTabs(tabs.slice(tabs.findIndex((tab) => tab.id === current().tab.id) + 1));
                }}>
                {t("tabMenu.closeRight")}
              </MenuItem>
            </Menu>
          )}
        </Show>
        <Show when={pageDraft()}>
          {(draft) => (
            <RenameDialog title={t("browser.openTitle")} label={t("browser.address")} saveLabel={t("browser.openSave")}
              value={draft().value} maxLength={2048} hint={t("browser.openHint")} error={draft().error}
              onSave={openPage} onClose={() => setPageDraft(undefined)} />
          )}
        </Show>
        <Show when={renamingTab()}>
          {(tab) => (
            <RenameDialog title={t("rename.tab")} value={labels().get(tab().id) ?? ""} maxLength={60} allowEmpty
              hint={t("rename.tabHint")} onSave={(name) => renameTab(tab(), name)} onClose={() => setRenamingTab(undefined)} />
          )}
        </Show>
        <Show when={selectionRequest()?.taskId === props.task.id ? selectionRequest() : undefined}>
          {(request) => (
            <SelectionMenu request={request()} targets={selectionTargets(request().sourceKey)}
              onPick={(key) => {
                const picked = request();
                clearSelectionRequest();
                void sendSelection(key, picked).catch((error: unknown) => pushToast({ tone: "error", message: String(error) }));
              }}
              onClose={clearSelectionRequest} />
          )}
        </Show>
        <Show when={tabMenu()}>
          {(anchor) => (
            <Menu anchor={anchor()} label={t("task.tabs")} onClose={() => setTabMenu(undefined)}>
              <For each={AGENT_SPECS}>
                {(spec) => (
                  <MenuItem icon={<AgentIcon agent={agentOfKind(spec.kind)} />}
                    disabled={!tabsReady() || tabsSaving()}
                    onSelect={() => { setTabMenu(undefined); void openTab(spec); }}>
                    {AGENT_NAME[agentOfKind(spec.kind)]}
                    <RecentChip show={sameSpec(spec, quickSpec())} />
                  </MenuItem>
                )}
              </For>
              <MenuSeparator />
              <For each={installedShells()} fallback={
                <MenuItem icon={<Icon name="terminal" class="icon-sm" />} disabled={!tabsReady() || tabsSaving()}
                  onSelect={() => { setTabMenu(undefined); void openTab({ kind: "shell", shell: null }); }}>
                  {t("task.shell")}
                  <RecentChip show={sameSpec({ kind: "shell", shell: null }, quickSpec())} />
                </MenuItem>
              }>
                {(shell) => (
                  <MenuItem icon={<ShellIcon shell={shell} class="icon-sm" />} disabled={!tabsReady() || tabsSaving()}
                    onSelect={() => { setTabMenu(undefined); void openTab({ kind: "shell", shell: shell.id }); }}>
                    {shell.name}
                    <RecentChip show={sameSpec({ kind: "shell", shell: shell.id }, quickSpec())
                      || (shell.isDefault && sameSpec({ kind: "shell", shell: null }, quickSpec()))} />
                  </MenuItem>
                )}
              </For>
              <Show when={browser()?.available}>
                <MenuItem icon={<Icon name="globe" class="icon-sm" />} disabled={!tabsReady() || tabsSaving()}
                  onSelect={() => { setTabMenu(undefined); void askForPage(); }}>
                  {t("tab.browser")}
                </MenuItem>
              </Show>
              <MenuSeparator />
              <MenuItem icon={<Icon name="split" class="icon-sm" />}
                onSelect={() => { setTabMenu(undefined); setLayout(layout() === "split" ? "agent" : "split"); }}>
                {layout() === "split" ? t("task.unsplit") : t("task.splitSideBySide")}
              </MenuItem>
            </Menu>
          )}
        </Show>
      </div>
      <div class="pane">
        <Show when={workerPreamble()}>
          {(preamble) => (
            <details class="terminal-recovery">
              <summary>{t("task.workerPreamble")}</summary>
              <pre class="terminal-recovery-prompt">{preamble()}</pre>
            </details>
          )}
        </Show>
        <Show when={props.task.prompt}>
          {(prompt) => (
            <details class="terminal-recovery">
              <summary>{t("task.originalPrompt")}</summary>
              <pre class="terminal-recovery-prompt">{prompt()}</pre>
              <div class="terminal-recovery-actions">
                <Button size="sm" onClick={async () => {
                  try {
                    const drafted = await props.onDraftOriginal?.(prompt());
                    if (drafted) pushToast({ tone: "success", message: t("task.promptDrafted") });
                    else {
                      const problem = takeDraftProblem();
                      if (problem) pushToast({ tone: "error", message: problem });
                    }
                  } catch (error) {
                    pushToast({ tone: "error", title: t("error.title"), message: String(error) });
                  }
                }}>{t("task.draftOriginalPrompt")}</Button>
              </div>
            </details>
          )}
        </Show>
        <Show when={tabError()}>{(message) => <Notice tone="error" lead={t("error.title")}>{message()}</Notice>}</Show>
        <Show when={props.setupOutcome?.state === "done"}>
          <Notice tone="success">{t("setup.done")}</Notice>
        </Show>
        <Show when={failedSetup()}>
          {(failed) => (
            <Notice tone="error" lead={t("setup.failed")}
              actions={<Button size="sm" variant="primary" onClick={() => props.onRerunSetup?.()}>{t("setup.rerun")}</Button>}>
              {t("setup.failedCode").replace("{command}", failed().command).replace("{code}", String(failed().code))} {t("setup.failedNote")}
            </Notice>
          )}
        </Show>
        <Show when={props.setupFailure}>
          {(message) => (
            <Notice tone="error" lead={t("setup.copyFailed")}
              actions={<Button size="sm" variant="primary" disabled={props.retryingSetup}
                onClick={() => props.onRetrySetup?.()}>{t("setup.retryCopy")}</Button>}>
              {message()} {t("setup.copyFailedNote")}
            </Notice>
          )}
        </Show>
        <div class="pane-body" data-review={reviewing()}>
          <Show when={props.filesOver}><DropVeil target="terminal" /></Show>
          <Show when={waking().has(props.task.id)}>
            <Notice tone="info" lead={props.task.status.state === "exited"
              ? t("terminal.parkedStopped").replace("{agent}", AGENT_NAME[props.task.agent])
              : t("terminal.parkedRunning").replace("{agent}", AGENT_NAME[props.task.agent])}>
              {t("terminal.parkedNote")}
            </Notice>
          </Show>
          <For each={drawn()}>
            {(id) => {
              const primarySession = sessionFor(id);
              const selected = () => props.visible && id === props.task.id && !reviewFull();
              const mode = () => shells().get(id);
              const extraSelected = () => isSecondarySelected(id);
              let slot: HTMLDivElement | undefined;
              // The room both terminals share; a hidden slot reports 0 until it is shown again.
              const [splitRoom, setSplitRoom] = createSignal(0);
              onMount(() => {
                const element = slot;
                if (!element) return;
                const observer = new ResizeObserver(() => setSplitRoom(element.clientWidth - SPLIT_HANDLE_PX));
                observer.observe(element);
                onCleanup(() => observer.disconnect());
              });
              const shownRatio = () => clampSplitRatio(splitRatio(), splitRoom());
              const splitColumns = () => {
                const left = shownRatio();
                return `minmax(0, ${left}fr) ${SPLIT_HANDLE_PX}px minmax(0, ${Math.round((1 - left) * 1000) / 1000}fr)`;
              };
              return (
                <div ref={slot} class="terminal-slot" classList={{ "terminal-split": mode() === "split" }}
                  style={mode() === "split" ? { "grid-template-columns": splitColumns() } : undefined}
                  hidden={id !== props.task.id || reviewFull()}>
                  <div class="terminal-cell" hidden={mode() === "shell"}>
                    <div class="terminal-cell" hidden={extraSelected()}>
                      <TerminalPane
                        session={primarySession}
                        leave="park"
                        onHosted={(hosted) => noteHosted(id, hosted)}
                        onReport={props.onReportProblem}
                        onAgentSettings={props.onAgentSettings}
                        onInsertPrompt={props.findTask(id)?.prompt
                          ? () => props.onDraftOriginal?.(props.findTask(id)?.prompt ?? "") ?? Promise.resolve(false)
                          : undefined}
                        active={selected() && mode() !== "shell" && !extraSelected()}
                        theme={props.theme}
                        mailRevision={props.unreadForTab?.(terminalKey(id, "agent")) ? props.mailboxRevision : 0}
                        mailReady={props.mailPromptReady?.(id, terminalKey(id, "agent"))
                          && !props.questions?.some((question) => question.key === terminalKey(id, "agent"))}
                        onStatus={(status, message) => props.onStatus?.(id, terminalKey(id, "agent"), status, message)}
                        onPasteImage={props.onAttachPastedImage}
                        registerDraftWriter={(prepare) => {
                          primaryWriters.set(id, prepare);
                          const unregister = props.registerDraftTarget(id, () => {
                          const task = props.findTask(id);
                          if (!task || !selected() || mode() === "shell") return undefined;
                          if (!extraSelected()) {
                            return { key: terminalKey(id, "agent"), agent: AGENT_NAME[task.agent], prepare };
                          }
                          const tab = selectedTab(id);
                          if (!tab || !isAgentTab(tab)) return undefined;
                          const key = tabKey(id, tab);
                          const extra = secondaryWriters.get(key);
                          return extra
                            ? { key, agent: AGENT_NAME[agentOfKind(tab.kind)], prepare: extra }
                            : undefined;
                          });
                          return () => {
                            unregister();
                            if (primaryWriters.get(id) === prepare) primaryWriters.delete(id);
                          };
                        }}
                      />
                    </div>
                    <For each={tabsOf(id)}>
                      {(tab) => {
                        const task = props.findTask(id);
                        if (!task?.worktreePath) return null;
                        const cwd = task.worktreePath;
                        const key = tabKey(id, tab);
                        const tabSelected = () => isTabSelected(id, tab);
                        if (!hasTerminal(tab.kind)) {
                          return (
                            <div class="terminal-cell" hidden={!tabSelected()}>
                              <TabContentHost taskId={id} root={cwd} tab={tab} tabKey={key} name={labels().get(tab.id)}
                                shown={selected() && mode() !== "shell" && tabSelected()} theme={props.theme}
                                onDirty={(dirty) => onContentDirty(id, tab, dirty)} onClose={() => void closeTab(tab)} />
                            </div>
                          );
                        }
                        return (
                          <div class="terminal-cell" hidden={!tabSelected()}>
                            <Show when={agentOfTab(tab)} fallback={
                              <TerminalPane
                                session={{ agent: null, cwd, key }}
                                active={selected() && mode() !== "shell" && tabSelected()}
                                focus={tabSelected()}
                                leave="park"
                                onHosted={(hosted) => noteHosted(id, hosted)}
                                onReport={props.onReportProblem}
                                theme={props.theme}
                              />
                            }>
                              {(agent) => (
                              <TerminalPane
                                session={{ agent: CORE_AGENT[agent()], cwd,
                                  key, sessionId: tab.id, resume: restoredTabs.has(tab.id) }}
                                active={selected() && mode() !== "shell" && tabSelected()}
                                leave="park"
                                onHosted={(hosted) => noteHosted(id, hosted)}
                                onReport={props.onReportProblem}
                                onAgentSettings={props.onAgentSettings}
                                theme={props.theme}
                                mailRevision={props.unreadForTab?.(key) ? props.mailboxRevision : 0}
                                mailReady={props.mailPromptReady?.(id, key)
                                  && !props.questions?.some((question) => question.key === key)}
                                onStatus={(status, message) => props.onStatus?.(id, key, status, message)}
                                onPasteImage={props.onAttachPastedImage}
                        registerDraftWriter={(prepare) => {
                                  secondaryWriters.set(key, prepare);
                                  return () => {
                                    if (secondaryWriters.get(key) === prepare) secondaryWriters.delete(key);
                                  };
                                }}
                              />
                              )}
                            </Show>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                  <Show when={mode() === "split" && props.findTask(id)?.worktreePath}>
                    <SplitResizer ratio={shownRatio()}
                      onResize={(ratio) => setSplitRatio(clampSplitRatio(ratio, splitRoom()))}
                      onCommit={() => saveSplitRatio(splitRatio())}
                      onReset={() => { setSplitRatio(DEFAULT_SPLIT_RATIO); saveSplitRatio(DEFAULT_SPLIT_RATIO); }} />
                  </Show>
                  <Show when={mode() && props.findTask(id)?.worktreePath}>
                    {(cwd) => (
                      <div class="terminal-cell" hidden={mode() === "agent"}>
                        <TerminalPane session={{ agent: null, cwd: cwd(), key: terminalKey(id, "shell"), initialInput: props.takeSetupInput?.(id), onSetupResult: (result) => props.onSetupResult?.(id, result) }} theme={props.theme}
                          active={selected() && mode() !== "agent"} focus={mode() === "shell"}
                          leave="park" onHosted={(hosted) => noteHosted(id, hosted)} onReport={props.onReportProblem} />
                      </div>
                    )}
                  </Show>
                </div>
              );
            }}
          </For>
          <Show when={props.visible && reviewing() ? props.task.id : undefined} keyed>
            {(id) => (
              <div class="review-host">
                <ReviewPane taskId={id} mode={reviewing() ?? "full"} turnActive={props.turnActive ?? false}
                  targets={selectionTargets("")} preferredTarget={agentTabKey()}
                  isWorking={(key) => tabTone(key) === "working"} onSend={(key, text) => sendReview(id, key, text)}
                  onDiffTotals={props.onDiffTotals} />
              </div>
            )}
          </Show>
        </div>
        <Show when={queueOpen() ? activeAgentTab() : undefined} keyed>
          {(key) => <PromptQueue tabKey={key} agent={agentOfKey(key)} tone={tabTone(key)} onSteer={(text) => steerTab(key, text)} />}
        </Show>
        <Show when={otherApproval()}>
          {(pending) => (
            <Notice tone="blocked" lead={t("approval.otherTabLead").replace("{agent}",
              pendingAgentName(pending().key))}
              actions={<Button size="sm"
                onClick={() => selectKey(pending().key)}>{t("approval.openTab")}</Button>}>
              {t("approval.otherTabNote")}
            </Notice>
          )}
        </Show>
        <Show when={props.setupRequest}>
          {(request) => (
            <ApprovalBar title={t("setup.title")} agent="brachio.toml" body={t("setup.body")}
              review={request().commands.join("\n")} allowLabel={t("setup.run")} denyLabel={t("setup.deny")}
              hint={t("setup.hint")}
              onAllow={() => request().answer(true)} onDeny={() => request().answer(false)} />
          )}
        </Show>
        <Show when={closedHere()} keyed>
          {(key) => (
            <Notice tone="info" lead={t("approval.closedElsewhere")}
              actions={<Button size="sm" onClick={() => props.onDismissClosedElsewhere?.(key)}>{t("approval.dismiss")}</Button>}>
              {t("approval.closedElsewhereNote")}
            </Notice>
          )}
        </Show>
        <Show when={props.onAnswer && approval()?.id} keyed>
          {(id) => (
            <Show when={approval()?.kind === "qa_run"}
              fallback={
                <ApprovalBar review={approval()?.review ?? ""} agent={AGENT_NAME[props.task.agent]}
                  sending={sending() === id}
                  onAllow={() => answer(id, true)} onDeny={() => answer(id, false)} />
              }>
              <ApprovalBar title={t("approval.qa.title")} agent="brachio.toml" body={t("approval.qa.body")}
                review={approval()?.review ?? ""} allowLabel={t("approval.qa.run")} denyLabel={t("approval.qa.deny")}
                hint={t("approval.qa.hint")} sending={sending() === id}
                onAllow={() => answer(id, true)} onDeny={() => answer(id, false)} />
            </Show>
          )}
        </Show>
      </div>
    </section>
  );
}

const AGENT_SPECS: readonly (TabSpec & { kind: AgentTabKind })[] = [{ kind: "claude_code", shell: null }, { kind: "codex", shell: null }];

/** The shortcut that opens the kind used last, shown on that kind's row. */
// TODO: replace with the shared Menu shortcut chip once the primitive lands.
function RecentChip(props: { show: boolean }) {
  return <Show when={props.show}><kbd class="menu-chip">{NEW_TAB_KEYS()}</kbd></Show>;
}

/** Choose the agent tab that receives the selection; with one candidate there is a single item. */
function SelectionMenu(props: {
  request: { x: number; y: number };
  targets: readonly { key: string; label: string }[];
  onPick: (key: string) => void;
  onClose: () => void;
}) {
  const anchor = document.createElement("span");
  anchor.style.cssText = `position:fixed;left:${props.request.x}px;top:${props.request.y - 4}px;width:0;height:0`;
  document.body.append(anchor);
  onCleanup(() => anchor.remove());
  return (
    <Menu anchor={anchor} label={t("selection.send")} onClose={props.onClose}>
      <For each={props.targets}>{(target) => (
        <MenuItem keys={props.targets.length === 1 ? [isMac ? "⌘" : "Ctrl", "Shift", "E"] : undefined}
          onSelect={() => props.onPick(target.key)}>
          {props.targets.length === 1 ? t("selection.send") : `${t("selection.send")}: ${target.label}`}
        </MenuItem>
      )}</For>
    </Menu>
  );
}
