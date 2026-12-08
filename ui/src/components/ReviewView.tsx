import { For, Show, createMemo, createSignal } from "solid-js";
import { t } from "../i18n";
import { diffFiles, diffRows, diffTotals } from "../lib/diff";
import { gitOutput } from "../lib/git-failure";
import { noteIsOn, type ReviewNote } from "../lib/review-notes";
import type { ReviewMode } from "../lib/review-view";
import type { ChangesData } from "./ChangedFiles";
import { DiffLayout, DiffReview, type DiffNotes } from "./DiffReview";
import { FileRow } from "./FileRow";
import { InspectorNote, OutputLog } from "./InspectorNote";
import { ReviewNoteCard } from "./ReviewNoteCard";
import { Button } from "./ui/Button";
import { DiffStat } from "./ui/DiffStat";
import { Select } from "./ui/Input";
import { IconButton } from "./ui/IconButton";
import { Menu, MenuItem } from "./ui/Menu";
import { Notice } from "./ui/Notice";
import { StatusGlyph } from "./ui/StatusBadge";
import "./ReviewView.css";

export interface ReviewTarget { key: string; label: string }

/** A task's changes at reading width: its files, the diff of one, and the comments collected for an agent. */
export function ReviewView(props: {
  mode: ReviewMode;
  data?: ChangesData;
  loading: boolean;
  error?: string;
  notes: readonly ReviewNote[];
  targets: readonly ReviewTarget[];
  target?: string;
  /** The chosen agent is in a turn, so comments wait. */
  working: boolean;
  sending: boolean;
  /** Why the comments did not go out; they are kept. */
  sendError?: string;
  /** Files changed while a comment was being written, so the diff shown is older. */
  stale: boolean;
  onShowNew: () => void;
  onRefresh: () => void;
  onMode: (mode: ReviewMode) => void;
  onCommit: () => void;
  onTarget: (key: string) => void;
  onSend: () => void;
  onAddNote: DiffNotes["onAdd"];
  onEditNote: DiffNotes["onEdit"];
  onRemoveNote: DiffNotes["onRemove"];
  onOpenFile: (path: string) => void;
  onDiscardHunk?: (patch: string) => void;
  onCommenting?: (open: boolean) => void;
}) {
  const [chosen, setChosen] = createSignal<string>();
  const [split, setSplit] = createSignal(false);
  const [fileMenu, setFileMenu] = createSignal<HTMLElement>();
  const patch = () => props.data?.patch ?? "";
  const files = createMemo(() => {
    const sections = patch().split(/^(?=diff --git )/m).filter((section) => section.startsWith("diff --git "));
    return diffFiles(patch()).map((file, index) => ({ ...file, patch: sections[index] ?? "" }));
  });
  const untracked = () => props.data?.untracked ?? [];
  const count = () => files().length + untracked().length;
  const path = createMemo(() => files().find((file) => file.path === chosen())?.path ?? files()[0]?.path);
  const file = () => files().find((item) => item.path === path());
  const totals = createMemo(() => diffTotals(patch()));
  const detached = createMemo(() => {
    if (!props.data) return [];
    const rows = diffRows(patch());
    return props.notes.filter((note) => !rows.some((row) => noteIsOn(note, row)));
  });
  const open = () => count() > 0 || detached().length > 0;
  const notes = (): DiffNotes => ({
    notes: props.notes, onAdd: props.onAddNote, onEdit: props.onEditNote, onRemove: props.onRemoveNote,
  });
  return (
    <section class="review" aria-label={t("reviewTab.title")}>
      <div class="review-bar">
        <Show when={count() > 0}>
          <Button size="sm" aria-haspopup="menu" aria-expanded={fileMenu() !== undefined}
            onClick={(event) => setFileMenu(fileMenu() ? undefined : event.currentTarget)}>
            {t("reviewTab.files").replace("{count}", String(count()))}
          </Button>
          <DiffStat additions={props.data?.truncated ? undefined : totals().additions}
            deletions={props.data?.truncated ? undefined : totals().deletions} />
        </Show>
        <span class="review-space" />
        <Show when={file()}><DiffLayout split={split()} onSplit={setSplit} /></Show>
        <IconButton size="sm" icon="refresh" label={t("inspector.refresh")} busy={props.loading} onClick={() => props.onRefresh()} />
        <Button size="sm" aria-pressed={props.mode === "side"}
          onClick={() => props.onMode(props.mode === "side" ? "full" : "side")}>{t("reviewTab.side")}</Button>
        <Button size="sm" onClick={() => props.onCommit()}>{t("reviewTab.commit")}</Button>
      </div>
      <Show when={fileMenu()}>
        {(anchor) => (
          <Menu anchor={anchor()} label={t("inspector.changedFiles")} onClose={() => setFileMenu(undefined)}>
            <div class="review-file-menu">
              <For each={files()}>{(item) => (
                <MenuItem onSelect={() => { setFileMenu(undefined); setChosen(item.path); }}>{item.path}</MenuItem>
              )}</For>
              <For each={untracked()}>{(item) => (
                <MenuItem onSelect={() => { setFileMenu(undefined); props.onOpenFile(item); }}>{item}</MenuItem>
              )}</For>
            </div>
          </Menu>
        )}
      </Show>
      <Show when={props.sendError}>
        {(reason) => <Notice tone="error" lead={t("reviewTab.sendFailed")}>{reason()}</Notice>}
      </Show>
      <Show when={props.error && props.data}>
        <Notice tone="error" lead={t("inspector.changesFailed")}
          actions={<Button size="sm" onClick={() => props.onRefresh()}>{t("inspector.tryAgain")}</Button>} />
      </Show>
      <Show when={props.stale}>
        <Notice tone="info" lead={t("reviewTab.stale")}
          actions={<Button size="sm" onClick={() => props.onShowNew()}>{t("reviewTab.showNew")}</Button>} />
      </Show>
      <Show when={props.working && props.notes.length > 0}>
        <Notice tone="progress">{t("reviewTab.working")}</Notice>
      </Show>
      <div class="review-body">
        <Show when={props.data && open()} fallback={
          <div class="review-center">
            <Show when={props.data} fallback={
              <Show when={props.error} fallback={
                <span class="review-loading" role="status"><StatusGlyph tone="working" />{t("inspector.loadingChanges")}</span>
              }>
                {(error) => (
                  <>
                    <InspectorNote tone="error">{t("inspector.changesFailed")}</InspectorNote>
                    <OutputLog text={gitOutput(error())} />
                    <Button busy={props.loading} onClick={() => props.onRefresh()}>{t("inspector.tryAgain")}</Button>
                  </>
                )}
              </Show>
            }>
              <span role="status">{t("inspector.noChanges")}</span>
            </Show>
          </div>
        }>
          <div class="review-files">
            <For each={files()}>{(item) => (
              <FileRow mark={item.status} path={item.path} additions={item.additions} deletions={item.deletions}
                selected={item.path === path()} onSelect={() => setChosen(item.path)} />
            )}</For>
            <For each={untracked()}>{(item) => <FileRow mark="U" path={item} onSelect={() => props.onOpenFile(item)} />}</For>
          </div>
          <div class="review-diff">
            <Show when={detached().length > 0}>
              <div class="review-detached">
                <InspectorNote>{t("reviewTab.detached")}</InspectorNote>
                <For each={detached()}>{(note) => (
                  <ReviewNoteCard note={note} place onEdit={(text) => props.onEditNote(note.id, text)} onRemove={() => props.onRemoveNote(note.id)} />
                )}</For>
              </div>
            </Show>
            <Show when={path()} keyed fallback={
              <Show when={untracked().length > 0}><div class="review-center">{t("reviewTab.onlyNew")}</div></Show>
            }>
              <DiffReview patch={file()?.patch ?? ""} split={split()} review={notes()}
                onDiscardHunk={props.onDiscardHunk} onCommenting={props.onCommenting} />
            </Show>
            <Show when={props.data?.truncated}><InspectorNote>{t("inspector.truncated")}</InspectorNote></Show>
          </div>
        </Show>
      </div>
      <Show when={props.notes.length > 0}>
        <div class="review-send">
          <span>{t("reviewTab.count").replace("{count}", String(props.notes.length))}</span>
          <span class="review-space" />
          <Show when={props.targets.length > 1}>
            <Select compact aria-label={t("reviewTab.target")} value={props.target}
              onChange={(event) => props.onTarget(event.currentTarget.value)}>
              <For each={props.targets}>{(item) => <option value={item.key}>{item.label}</option>}</For>
            </Select>
          </Show>
          <Button variant="primary" size="sm" loading={props.sending} loadingLabel={t("reviewTab.sending")}
            disabled={props.working || !props.target} onClick={() => props.onSend()}>
            {t(props.sendError ? "reviewTab.resend" : "reviewTab.send")}
          </Button>
        </div>
      </Show>
    </section>
  );
}
