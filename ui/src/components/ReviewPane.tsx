import { createEffect, createResource, createSignal, on } from "solid-js";
import { t } from "../i18n";
import { diffTotals, type DiffTotals } from "../lib/diff";
import { addReviewNote, composeReview, editReviewNote, removeReviewNotes, reviewNotes } from "../lib/review-notes";
import { changesEdited, noteChangesEdited, requestChangesPane, setReviewMode, type ReviewMode } from "../lib/review-view";
import { requestContentTab } from "../lib/tab-request";
import { pushToast } from "../lib/toasts";
import { refreshAfterTurn } from "../lib/turn-refresh";
import { discardTaskHunk, readTaskChanges } from "../lib/workspace";
import type { ChangesData } from "./ChangedFiles";
import { ReviewView, type ReviewTarget } from "./ReviewView";
import { confirmDialog } from "./ui/ConfirmDialog";

/** Reads one task's changes for the review tab. Mounted per task: `taskId` never changes. */
export function ReviewPane(props: {
  taskId: string;
  mode: ReviewMode;
  turnActive: boolean;
  targets: readonly ReviewTarget[];
  /** The agent tab to offer first. */
  preferredTarget?: string;
  isWorking: (key: string) => boolean;
  /** Sends a message to an agent tab; resolves to why it did not go out, or undefined once it did. */
  onSend: (key: string, text: string) => Promise<string | undefined>;
  onDiffTotals?: (taskId: string, totals: DiffTotals | undefined) => void;
}) {
  const id = props.taskId;
  const [changes, { refetch }] = createResource<{ data?: ChangesData; error?: string }, true>(() => true, async (_, info) => {
    try {
      return { data: await readTaskChanges(id) };
    } catch (failure) {
      return { data: info.value?.data, error: String(failure) };
    }
  });
  const current = () => changes.latest;
  createEffect(() => {
    const result = current();
    if (!result?.data || result.error) return;
    props.onDiffTotals?.(id, result.data.truncated ? undefined : diffTotals(result.data.patch));
  });
  createEffect(on(changesEdited, (event) => { if (event?.taskId === id) void refetch(); }, { defer: true }));
  const [commenting, setCommenting] = createSignal(false);
  const afterTurn = refreshAfterTurn({
    taskId: () => id, active: () => props.turnActive, held: commenting, refresh: () => void refetch(),
  });
  const [picked, setPicked] = createSignal<string>();
  const target = () => [picked(), props.preferredTarget].find((key) => props.targets.some((item) => item.key === key))
    ?? props.targets[0]?.key;
  const [sending, setSending] = createSignal(false);
  const [sendError, setSendError] = createSignal<string>();
  const send = async () => {
    const key = target();
    const notes = reviewNotes(id);
    if (!key || notes.length === 0 || sending() || props.isWorking(key)) return;
    // The terminal takes focus on the way, so the agent chosen now stays chosen.
    setPicked(key);
    setSending(true);
    setSendError(undefined);
    try {
      const problem = await props.onSend(key, composeReview(notes));
      if (problem === undefined) {
        removeReviewNotes(id, notes.map((note) => note.id));
        pushToast({ tone: "success", message: t("reviewTab.sent") });
      } else setSendError(problem);
    } catch (failure) {
      setSendError(String(failure));
    } finally {
      setSending(false);
    }
  };
  const discardHunk = async (patch: string) => {
    const agreed = await confirmDialog({
      title: t("changes.discardHunkTitle"), body: t("changes.discardHunkBody"), confirmLabel: t("changes.discard"),
    });
    if (!agreed) return;
    try {
      await discardTaskHunk(id, patch);
    } catch (failure) {
      pushToast({ tone: "error", title: t("changes.discardFailed"), message: String(failure) });
    }
    noteChangesEdited(id);
  };
  return (
    <ReviewView mode={props.mode} data={current()?.data} error={current()?.error} loading={changes.loading}
      notes={reviewNotes(id)} targets={props.targets} target={target()} onTarget={setPicked}
      working={target() !== undefined && props.isWorking(target()!)} sending={sending()} sendError={sendError()}
      stale={afterTurn.waiting()} onShowNew={afterTurn.refreshNow} onRefresh={() => void refetch()}
      onMode={(mode) => setReviewMode(id, mode)} onCommit={() => requestChangesPane(id)} onSend={() => void send()}
      onAddNote={(location, code, text) => addReviewNote(id, { location, code, text })}
      onEditNote={(note, text) => editReviewNote(id, note, text)} onRemoveNote={(note) => removeReviewNotes(id, [note])}
      onOpenFile={(path) => requestContentTab({ taskId: id, kind: "file", target: path, temporary: true })}
      onDiscardHunk={(patch) => void discardHunk(patch)} onCommenting={setCommenting} />
  );
}
