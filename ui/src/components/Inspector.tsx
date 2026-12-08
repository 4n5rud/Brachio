import { IconTabs, type IconTab } from "./ui/IconTabs";
import { visibleInterval } from "../lib/visible-interval";
import { For, Match, Show, Switch, createEffect, createResource, createSignal, on, onCleanup } from "solid-js";
import { t } from "../i18n";
import { useAsyncAction } from "../lib/async-action";
import type { TaskRow } from "../lib/tasks";
import { readTaskChanges } from "../lib/workspace";
import { diffFiles, diffTotals, type DiffTotals } from "../lib/diff";
import { createGitRunner, type GitActionResult } from "../lib/task-git-runner";
import { pushToast } from "../lib/toasts";
import { ChangedFiles } from "./ChangedFiles";
import { TaskGitActions } from "./TaskGitActions";
import { PullRequestFeedback } from "./PullRequestFeedback";
import { PullRequestStatus } from "./PullRequestStatus";
import { TaskMergePreview } from "./TaskMergePreview";
import { FileRow } from "./FileRow";
import { InspectorNote } from "./InspectorNote";
import { InspectorSection } from "./InspectorSection";
import { TaskFiles } from "./TaskFiles";
import { TaskPorts } from "./TaskPorts";
import { TaskProcesses } from "./TaskProcesses";
import { TaskOrchestration } from "./TaskOrchestration";
import { TaskActivityList } from "./TaskActivityList";
import { TaskOverlaps } from "./TaskOverlaps";
import { TaskCheckpoints } from "./TaskCheckpoints";
import { TaskCommits } from "./TaskCommits";
import { refreshAfterTurn } from "../lib/turn-refresh";
import { listTaskActivity } from "../lib/task-activity";
import { revealRequest } from "../lib/file-reveal";
import { openInEditor } from "../lib/editor";
import { confirmDialog } from "./ui/ConfirmDialog";
import { discardTaskFile, discardTaskHunk } from "../lib/workspace";

/** How often the open Activity tab reloads, since the core records events the interface never sees. */
const ACTIVITY_REFRESH_MS = 5_000;

type Pane = "changes" | "files" | "running" | "tasks" | "activity";

/** Right column: a compact summary of the selected task. */
export function Inspector(props: {
  task: TaskRow;
  /** False for a plain folder project, which has no changes, branch or pull request to show. */
  isGit?: boolean;
  onDraft: (taskId: string, text: string) => Promise<boolean>;
  now: number;
  /** An agent of the task is in a turn, so files may still change. */
  turnActive: boolean;
  onDiffTotals: (taskId: string, totals: DiffTotals | undefined) => void;
  /** True while a diff is open side by side, so the inspector can widen. */
  onWide?: (wide: boolean) => void;
}) {
  const [split, setSplit] = createSignal(false);
  onCleanup(() => props.onWide?.(false));
  const isGit = () => props.isGit !== false;
  const isLead = () => isGit() && !props.task.parentTaskId && !!props.task.worktreePath;
  createEffect(() => {
    if (!isLead() && pane() === "tasks") setPane("files");
  });
  const [pane, setPane] = createSignal<Pane>(isGit() ? "changes" : "files");
  createEffect(on(revealRequest, (request) => { if (request?.taskId === props.task.id) setPane("files"); }));
  createEffect(() => {
    if (!isGit() && pane() === "changes") setPane("files");
  });
  const [changes, { refetch }] = createResource(
    () => pane() === "changes" && props.task.worktreePath && props.task.id,
    async (id) => {
      try {
        return { id, data: await readTaskChanges(id) };
      } catch (error) {
        return { id, error: String(error) };
      }
    },
  );
  const [commenting, setCommenting] = createSignal(false);
  refreshAfterTurn({
    taskId: () => props.task.id,
    active: () => props.turnActive,
    held: commenting,
    refresh: () => void refetch(),
  });
  const reload = useAsyncAction(async () => { await refetch(); }, { failureToast: true });
  const [history, { refetch: refetchHistory }] = createResource(
    () => pane() === "activity" && props.task.id,
    async (id) => {
      try {
        return { id, items: await listTaskActivity(id) };
      } catch {
        return { id, items: [] };
      }
    },
  );
  createEffect(() => {
    if (pane() !== "activity") return;
    onCleanup(visibleInterval(() => void refetchHistory(), ACTIVITY_REFRESH_MS));
  });
  const currentChanges = () => changes()?.id === props.task.id ? changes() : undefined;
  createEffect(() => props.onWide?.(pane() === "changes" && split() && !!currentChanges()?.data?.patch));
  createEffect(on(currentChanges, (result) => {
    if (!result) return;
    const data = result.data;
    props.onDiffTotals(result.id, data && !data.truncated ? diffTotals(data.patch) : undefined);
  }));
  const tabs = (): IconTab<Pane>[] => [
    ...(isGit() ? [{ value: "changes" as const, label: t("inspector.changes"), icon: "diff" as const }] : []),
    { value: "files", label: t("files.title"), icon: "folder" as const },
    { value: "running", label: t("inspector.running"), icon: "terminal" as const },
    ...(isLead() ? [{ value: "tasks" as const, label: t("inspector.tasks"), icon: "list" as const }] : []),
    { value: "activity", label: t("inspector.activity"), icon: "activity" as const },
  ];
  return (
    <aside class="inspector">
      <div class="inspector-head">
        <IconTabs tabs={tabs()} value={pane()} onChange={setPane} />
      </div>
      <Switch>
        <Match when={pane() === "files"}>
          <Show when={props.task.worktreePath && props.task.id} keyed
            fallback={<InspectorSection title={t("files.title")}><InspectorNote>{t("files.empty")}</InspectorNote></InspectorSection>}>
            {(id) => (
              <TaskFiles taskId={id} root={props.task.worktreePath} onInsert={(path) => void props.onDraft(id, `@${path} `)} />
            )}
          </Show>
        </Match>
        <Match when={pane() === "running"}>
          <div class="inspector-changes">
            <Show when={props.task.id} keyed>
              {(id) => (
                <>
                  <TaskPorts taskId={id} />
                  <TaskProcesses taskId={id} />
                </>
              )}
            </Show>
          </div>
        </Match>
        <Match when={pane() === "changes"}>
          <div class="inspector-changes">
            <Show when={props.task.worktreePath && props.task.id} keyed>
              {(id) => {
                const runner = createGitRunner(id, async () => { if (props.task.id === id) await refetch(); });
                const files = () => diffFiles(currentChanges()?.data?.patch ?? "");
                const reportStageFailure = (result: GitActionResult | undefined) => {
                  if (result && !result.ok) pushToast({ tone: "error", title: t("error.title"), message: result.failure.output });
                };
                return (
                  <>
                    <ChangedFiles additions={props.task.additions} deletions={props.task.deletions}
                      loading={changes.loading || reload.pending()} error={currentChanges()?.error} data={currentChanges()?.data}
                      files={files()} busy={runner.busy()} split={split()} onSplit={setSplit}
                      onRefresh={() => void reload.run()}
                      onCommenting={setCommenting}
                      onStage={(path) => void runner.run({ action: "stageFile", path }).then(reportStageFailure)}
                      onUnstage={(path) => void runner.run({ action: "unstageFile", path }).then(reportStageFailure)}
                      onOpenInEditor={(path) => void openInEditor(id, path)}
                      onDiscardFile={async (path) => {
                        const ok = await confirmDialog({
                          title: t("changes.discardTitle").replace("{name}", () => path.slice(path.lastIndexOf("/") + 1)),
                          body: t("changes.discardBody"),
                          confirmLabel: t("changes.discard"),
                        });
                        if (!ok) return;
                        try { await discardTaskFile(id, path); } catch (failure) {
                          pushToast({ tone: "error", title: t("changes.discardFailed"), message: String(failure) });
                        }
                        await refetch();
                      }}
                      onDiscardHunk={async (patch) => {
                        const ok = await confirmDialog({ title: t("changes.discardHunkTitle"), body: t("changes.discardHunkBody"), confirmLabel: t("changes.discard") });
                        if (!ok) return;
                        try { await discardTaskHunk(id, patch); } catch (failure) {
                          pushToast({ tone: "error", title: t("changes.discardFailed"), message: String(failure) });
                        }
                        await refetch();
                      }}
                      onDraft={(text) => props.onDraft(id, text)} />
                    <TaskOverlaps taskId={id} changesRevision={currentChanges()?.data} />
                    <TaskCheckpoints taskId={id} working={props.turnActive} now={props.now}
                      split={split()} onSplit={setSplit} onDraft={(text) => props.onDraft(id, text)} />
                    <TaskCommits taskId={id} now={props.now} split={split()} onSplit={setSplit}
                      onDraft={(text) => props.onDraft(id, text)} />
                    <Show when={currentChanges()?.data}>
                      {(data) => (
                        <>
                          <Show when={data().conflicts.length > 0}>
                            <InspectorSection title={t("inspector.conflicts")}>
                              <For each={data().conflicts}>{(path) => <FileRow mark="C" path={path} />}</For>
                              <InspectorNote>
                                {data().operation === "rebase" ? t("inspector.rebaseStopped")
                                  : data().operation === "merge" ? t("inspector.mergeStopped")
                                  : t("inspector.conflictsStopped")}
                              </InspectorNote>
                            </InspectorSection>
                          </Show>
                          <TaskGitActions taskId={id} branch={props.task.branch} runner={runner}
                            files={files()} staged={data().staged} untracked={data().untracked}
                            conflicts={data().conflicts} onDraft={(text) => props.onDraft(id, text)} />
                        </>
                      )}
                    </Show>
                    <PullRequestStatus taskId={id} />
                    <PullRequestFeedback taskId={id} onDraft={(text) => props.onDraft(id, text)} />
                    <TaskMergePreview taskId={id} />
                  </>
                );
              }}
            </Show>
          </div>
        </Match>
        <Match when={pane() === "tasks" && isLead()}>
          <section class="inspector-section">
            <TaskOrchestration leadTaskId={props.task.id} />
          </section>
        </Match>
        <Match when={pane() === "activity"}>
          <TaskActivityList items={history.latest?.id === props.task.id ? history.latest.items : []} now={props.now}
            taskId={props.task.id} />
        </Match>
      </Switch>
    </aside>
  );
}
