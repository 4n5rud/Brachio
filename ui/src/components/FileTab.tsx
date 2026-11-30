import { Transaction, type EditorState, type StateEffect, type Text, type TransactionSpec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { Match, Show, Switch, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { t } from "../i18n";
import { fileReferences } from "../lib/attachments";
import { changedOnDisk, createEditorState, editorGitMarks, editorTurnMarks, languageSlot, loadLanguage } from "../lib/code-editor";
import { checkpointRevision } from "../lib/checkpoints";
import { gitLines, readEditorChanges } from "../lib/editor-git";
import { openInEditor } from "../lib/editor";
import { AUTOSAVE_DELAY_MS, editorAutosaveEnabled } from "../lib/editor-settings";
import { editorComparison, editorLanguageOf, middleChange } from "../lib/editor-text";
import {
  checkEditableFile,
  fileEditProblem,
  readEditableFile,
  readFileHead,
  saveEditableCopy,
  writeEditableFile,
  type FileCheck,
  type FileVersion,
  type LineEnding,
} from "../lib/file-edit";
import { mediaOf } from "../lib/media-file";
import { invalidateNoteIndex } from "../lib/notes";
import { openFileWatch } from "../lib/open-file-watch";
import { tabState } from "../lib/tab-content";
import { clearSelectionRequest, requestSelectionSend, selectionRequest } from "../lib/selection-send";
import { isMac } from "../lib/shortcut";
import { pushToast } from "../lib/toasts";
import { DiffReview } from "./DiffReview";
import { NameDialog } from "./NameDialog";
import type { TaskMarker } from "../lib/markdown-blocks";
import { MarkdownPreview } from "./MarkdownPreview";
import { MediaFileTab } from "./MediaFileTab";
import type { TabSurfaceProps } from "./TabSurface";
import { Button } from "./ui/Button";
import { confirmDialog } from "./ui/ConfirmDialog";
import { Dialog } from "./ui/Dialog";
import { Notice } from "./ui/Notice";
import "./FileTab.css";

/** How the file was opened: editable and saved back the way it was read, or shown read-only. */
type Opened =
  | { kind: "edit"; version: FileVersion; lineEnding: LineEnding; bom: boolean; /** The text on disk. */ baseline: Text }
  | { kind: "readOnly"; reason: "too_large" | "mixed_endings"; truncated: boolean; size: number };

type DiskNotice =
  | { kind: "changed" }
  | { kind: "missing" }
  | { kind: "conflict" }
  | { kind: "saveFailed"; message: string }
  | { kind: "reloadFailed"; message: string };

/** What a file tab keeps while its view is released: the editor state holds text, cursor, folds and undo. */
interface Session {
  marker: typeof SESSION;
  state: EditorState;
  opened: Opened;
  notice?: DiskNotice;
  scroll?: StateEffect<unknown>;
  languageLoaded: boolean;
  lastTurn?: string;
  marksLoaded?: boolean;
}

const SESSION = Symbol("file-tab-session");
const isSession = (value: unknown): value is Session =>
  typeof value === "object" && value !== null && (value as { marker?: unknown }).marker === SESSION;

type Phase =
  | { kind: "loading" }
  | { kind: "ready"; session: Session }
  | { kind: "notText" }
  | { kind: "failed"; message: string };

const MIB = 1024 * 1024;
/** How long "Saved" stays in the tab's status line. */
const SAVED_SHOWN_MS = 3_000;

/**
 * A task's file in a code editor. Text is edited as read and written back with the line ending and
 * byte order mark it had; saving is Ctrl+S (Cmd+S on macOS), or a pause in typing with autosave on.
 */
export function FileTab(props: TabSurfaceProps) {
  const media = createMemo(() => {
    const path = props.tab.target ?? "";
    const format = mediaOf(path);
    return format && { path, kind: format.kind };
  });
  return (
    <Show when={media()} keyed fallback={<TextFileTab {...props} />}>
      {(file) => <MediaFileTab taskId={props.taskId} path={file.path} kind={file.kind} />}
    </Show>
  );
}

function TextFileTab(props: TabSurfaceProps) {
  const path = () => props.tab.target ?? "";
  const restored = isSession(props.state) ? props.state : undefined;
  let session = restored;
  let view: EditorView | undefined;
  let disposed = false;
  let stopWatch: (() => void) | undefined;
  let autosaveTimer: ReturnType<typeof setTimeout> | undefined;
  const [phase, setPhase] = createSignal<Phase>(restored ? { kind: "ready", session: restored } : { kind: "loading" });
  const [notice, setNotice] = createSignal<DiskNotice | undefined>(restored?.notice);
  const [saving, setSaving] = createSignal(false);
  const [resolving, setResolving] = createSignal(false);
  const [resolutionError, setResolutionError] = createSignal<string>();
  const [comparison, setComparison] = createSignal<ReturnType<typeof editorComparison>>();
  const [split, setSplit] = createSignal(true);
  const [markdownPreview, setMarkdownPreview] = createSignal(false);
  const [previewDoc, setPreviewDoc] = createSignal<Text>();
  const markdownFile = () => editorLanguageOf(path()) === "markdown";
  const [namingCopy, setNamingCopy] = createSignal(false);
  const [hasSelection, setHasSelection] = createSignal(false);
  /** How the shown file was opened, for the notices and the status line. */
  const [info, setInfo] = createSignal<Opened | undefined>(restored?.opened);
  const [justSaved, setJustSaved] = createSignal(false);
  let gitRequest = 0;
  let turnChangeTimer: ReturnType<typeof setTimeout> | undefined;
  let diskChangeTimer: ReturnType<typeof setTimeout> | undefined;
  let savedTimer: ReturnType<typeof setTimeout> | undefined;

  const showNotice = (next: DiskNotice | undefined) => {
    setNotice(next);
    if (session) session.notice = next;
    if (next) clearTimeout(autosaveTimer);
    if (!next) setResolutionError(undefined);
  };
  const current = (): EditorState | undefined => view?.state ?? session?.state;
  const isDirty = (): boolean => {
    const state = current();
    return session?.opened.kind === "edit" && state !== undefined && !state.doc.eq(session.opened.baseline);
  };
  /** Applies a change whether or not the view is mounted. */
  const apply = (spec: TransactionSpec) => {
    if (view) view.dispatch(spec);
    else if (session) session.state = session.state.update(spec).state;
  };

  const sessionFor = (text: string, opened: Omit<Extract<Opened, { kind: "edit" }>, "baseline"> | Extract<Opened, { kind: "readOnly" }>): Session => {
    const state = createEditorState(text, { readOnly: opened.kind === "readOnly" });
    return {
      marker: SESSION,
      state,
      opened: opened.kind === "edit" ? { ...opened, baseline: state.doc } : opened,
      languageLoaded: false,
    };
  };

  const open = async (): Promise<Phase> => {
    try {
      const file = await readEditableFile(props.taskId, path());
      return {
        kind: "ready",
        session: sessionFor(file.text, { kind: "edit", version: file.version, lineEnding: file.lineEnding, bom: file.bom }),
      };
    } catch (failure) {
      const { problem, message } = fileEditProblem(failure);
      if (problem === "not_text") return { kind: "notText" };
      if (problem !== "too_large" && problem !== "mixed_endings") return { kind: "failed", message };
      try {
        const head = await readFileHead(props.taskId, path());
        return {
          kind: "ready",
          session: sessionFor(head.text, { kind: "readOnly", reason: problem, truncated: head.truncated, size: head.size }),
        };
      } catch (headFailure) {
        const second = fileEditProblem(headFailure);
        return second.problem === "not_text" ? { kind: "notText" } : { kind: "failed", message: second.message };
      }
    }
  };
  /** Drops the editor view and the disk watch, keeping nothing: the file is read again. */
  const release = () => {
    stopWatch?.();
    stopWatch = undefined;
    view?.destroy();
    view = undefined;
  };
  const load = async () => {
    release();
    session = undefined;
    setPhase({ kind: "loading" });
    const next = await open();
    if (disposed) {
      // The view was released while reading; keep what was read for the next time it is shown.
      if (next.kind === "ready") props.saveState(next.session);
      return;
    }
    if (next.kind === "ready") session = next.session;
    setPhase(next);
  };
  if (!restored) void load();

  const autosaveDue = () => isDirty() && !hasDiskConflict() && editorAutosaveEnabled();
  /** Writes a due autosave of a released view. Closing a tab forgets its state at once, which skips the write. */
  const saveAfterRelease = () => {
    const key = props.tabKey;
    queueMicrotask(() => {
      if (session && tabState(key) === session && autosaveDue()) void save();
    });
  };

  const reportDirty = () => {
    props.setDirty(isDirty());
    clearTimeout(autosaveTimer);
    if (!autosaveDue()) return;
    if (disposed) saveAfterRelease();
    else autosaveTimer = setTimeout(() => void save(), AUTOSAVE_DELAY_MS);
  };

  const refreshGitMarks = async () => {
    const owned = session;
    if (!owned || owned.opened.kind !== "edit" || !view || disposed || isDirty()) return;
    const expected = owned.opened.version;
    const request = ++gitRequest;
    try {
      const changes = await readEditorChanges(props.taskId, path(), expected);
      if (!changes || disposed || request !== gitRequest || session !== owned || isDirty() ||
        owned.opened.kind !== "edit" || owned.opened.version !== expected) return;
      apply({ effects: editorGitMarks.of({ lines: gitLines(changes.headPatch), untracked: changes.untracked }) });
      if (owned.marksLoaded && changes.turn && changes.turn.id !== owned.lastTurn) {
        apply({ effects: editorTurnMarks.of(gitLines(changes.turn.patch)) });
        clearTimeout(turnChangeTimer);
        turnChangeTimer = setTimeout(() => apply({ effects: editorTurnMarks.of([]) }), 3_000);
      }
      owned.marksLoaded = true;
      if (changes.turn) owned.lastTurn = changes.turn.id;
    } catch {
      // Git information is optional for an open editor.
    }
  };

  createEffect(() => {
    checkpointRevision();
    void refreshGitMarks();
  });

  const save = async (expected?: FileVersion) => {
    const owned = session;
    const state = current();
    if (!owned || !state || owned.opened.kind !== "edit" || saving()) return;
    const opened = owned.opened;
    if (state.doc.eq(opened.baseline)) return;
    setSaving(true);
    try {
      const version = await writeEditableFile(props.taskId, path(), state.doc.toString(), expected ?? opened.version, opened.lineEnding, opened.bom);
      if (owned.opened === opened) owned.opened = { ...opened, version, baseline: state.doc };
      if (session === owned) setInfo(owned.opened);
      openFileWatch.accept(props.taskId, path(), version);
      if (markdownFile()) invalidateNoteIndex(props.taskId);
      if (session === owned) {
        showNotice(undefined);
        setJustSaved(true);
        clearTimeout(savedTimer);
        savedTimer = setTimeout(() => setJustSaved(false), SAVED_SHOWN_MS);
      } else {
        owned.notice = undefined;
      }
      reportDirty();
      void refreshGitMarks();
    } catch (failure) {
      const { problem, message } = fileEditProblem(failure);
      const next: DiskNotice = problem === "conflict" ? { kind: "conflict" } : { kind: "saveFailed", message };
      if (session === owned) showNotice(next); else owned.notice = next;
    } finally {
      setSaving(false);
    }
  };

  /** Runs `step` now, or once a composition (Korean, Japanese, Chinese input) in progress ends. */
  const afterComposition = (step: () => void) => {
    const editor = view;
    if (!editor?.composing) {
      step();
      return;
    }
    editor.contentDOM.addEventListener("compositionend", () => setTimeout(() => afterComposition(step), 0), { once: true });
  };

  /** Reads the file again and applies only the part that differs. Without `discard` it never drops unsaved edits. */
  const reload = async (discard = false) => {
    const owned = session;
    if (!owned) return;
    if (owned.opened.kind === "readOnly") {
      if (!disposed) await load();
      return;
    }
    try {
      const file = await readEditableFile(props.taskId, path());
      if (session !== owned) return;
      afterComposition(() => {
        if (session !== owned) return;
        if (!discard && isDirty()) {
          showNotice({ kind: "changed" });
          return;
        }
        const state = current();
        if (!state) return;
        const change = middleChange(state.doc.toString(), file.text);
        if (change) {
          const changes = state.changes(change);
          const scroll = (view?.scrollSnapshot() ?? owned.scroll)?.map(changes);
          owned.scroll = scroll;
          const effects: StateEffect<unknown>[] = scroll ? [scroll] : [];
          if (view) {
            const to = change.from + Math.max(0, change.insert.length - 1);
            effects.push(changedOnDisk.of({ from: change.from, to }));
            clearTimeout(diskChangeTimer);
            diskChangeTimer = setTimeout(() => apply({ effects: changedOnDisk.of(undefined) }), 3_000);
          }
          apply({ changes, effects, annotations: Transaction.addToHistory.of(false) });
        }
        owned.opened = { kind: "edit", version: file.version, lineEnding: file.lineEnding, bom: file.bom, baseline: current()?.doc ?? state.doc };
        setInfo(owned.opened);
        openFileWatch.accept(props.taskId, path(), file.version);
        showNotice(undefined);
        reportDirty();
        void refreshGitMarks();
      });
    } catch (failure) {
      if (session === owned) showNotice({ kind: "reloadFailed", message: fileEditProblem(failure).message });
    }
  };
  const discardAndReload = async () => {
    const ok = await confirmDialog({
      title: t("editor.reloadTitle").replace("{name}", () => fileName(path())),
      body: t("editor.reloadBody"),
      confirmLabel: t("editor.reloadConfirm"),
    });
    if (ok) await reload(true);
  };

  const hasDiskConflict = () => {
    const kind = notice()?.kind;
    return kind === "changed" || kind === "conflict" || kind === "missing";
  };

  const withDiskVersion = async (action: "compare" | "keep") => {
    const owned = session;
    if (!owned || saving() || resolving()) return;
    setResolving(true);
    setResolutionError(undefined);
    try {
      const disk = await readEditableFile(props.taskId, path());
      const draft = current()?.doc;
      if (disposed || session !== owned || !draft) return;
      if (action === "compare") {
        setComparison(editorComparison(disk.text, draft.toString()));
        return;
      }
      const approved = await confirmDialog({
        title: t("editor.keepMineTitle"),
        body: t("editor.keepMineBody"),
        confirmLabel: t("editor.keepMine"),
      });
      if (approved && !disposed && session === owned && current()?.doc === draft) {
        await save(disk.version);
      }
    } catch (error) {
      if (!disposed && session === owned) setResolutionError(fileEditProblem(error).message);
    } finally {
      setResolving(false);
    }
  };

  const saveCopy = async (destination: string) => {
    const owned = session;
    const draft = current()?.doc;
    if (!owned || owned.opened.kind !== "edit" || !draft || saving()) return;
    setNamingCopy(false);
    setResolutionError(undefined);
    setSaving(true);
    try {
      await saveEditableCopy(props.taskId, destination, draft.toString(), owned.opened.lineEnding, owned.opened.bom);
      pushToast({ tone: "success", title: t("editor.copySaved"), message: destination });
      // An edit made during the write still belongs to this tab.
      if (session === owned && current()?.doc === draft && !disposed && props.onClose) {
        owned.opened = { ...owned.opened, baseline: draft };
        props.setDirty(false);
        props.onClose();
      }
    } catch (error) {
      if (session === owned && !disposed) setResolutionError(fileEditProblem(error).message);
    } finally {
      setSaving(false);
    }
  };

  const onDisk = (check: FileCheck) => {
    if (markdownFile() && check.status !== "unchanged") invalidateNoteIndex(props.taskId);
    if (check.status === "missing") showNotice({ kind: "missing" });
    else if (check.status === "changed") {
      if (isDirty()) showNotice({ kind: "changed" });
      else void reload();
    }
  };

  const requestSelectionDraft = (button: HTMLButtonElement) => {
    const state = current();
    if (!state || state.selection.main.empty) return;
    const { from, to } = state.selection.main;
    const first = state.doc.lineAt(from).number;
    const last = state.doc.lineAt(to - 1).number;
    const range = first === last ? String(first) : `${first}–${last}`;
    const box = button.getBoundingClientRect();
    requestSelectionSend({
      taskId: props.taskId, sourceKey: props.tabKey, format: "reference",
      text: `${fileReferences([path()])}\nSelected lines ${range}\n`,
      x: box.left, y: box.top,
    });
  };

  const toggleMarkdownTask = ({ offset, checked }: TaskMarker) => {
    const state = current();
    if (!state || state.readOnly || view?.composing || offset < 1 || offset >= state.doc.length) return;
    const marker = state.doc.sliceString(offset - 1, offset + 2);
    if (checked ? !/^\[[xX]\]$/.test(marker) : marker !== "[ ]") return;
    apply({ changes: { from: offset, to: offset + 1, insert: checked ? " " : "x" } });
  };

  const mount = (parent: HTMLElement, owned: Session) => {
    release();
    setInfo(owned.opened);
    view = new EditorView({
      state: owned.state,
      parent,
      dispatchTransactions: (transactions, editor) => {
        editor.update(transactions);
        setHasSelection(!editor.state.selection.main.empty);
        if (markdownPreview()) setPreviewDoc(editor.state.doc);
        if (transactions.some((transaction) => transaction.docChanged)) reportDirty();
      },
    });
    setHasSelection(!owned.state.selection.main.empty);
    if (markdownPreview()) setPreviewDoc(owned.state.doc);
    if (owned.scroll) view.dispatch({ effects: owned.scroll });
    const language = editorLanguageOf(path());
    if (language && !owned.languageLoaded) {
      owned.languageLoaded = true;
      loadLanguage(language).then(
        (extension) => apply({ effects: languageSlot.reconfigure(extension) }),
        () => { owned.languageLoaded = false; },
      );
    }
    if (owned.opened.kind === "edit") {
      void refreshGitMarks();
      stopWatch = openFileWatch.watch(props.taskId, path(), owned.opened.version, onDisk);
      // A tab shown again checks at once: the file may have changed while it was hidden.
      if (owned === restored) {
        void checkEditableFile(props.taskId, path(), owned.opened.version, true)
          .then((check) => { if (!disposed && session === owned) onDisk(check); }, () => {});
        reportDirty();
      }
    }
    if (owned !== restored) queueMicrotask(() => view?.focus());
  };

  onCleanup(() => {
    disposed = true;
    if (selectionRequest()?.sourceKey === props.tabKey) clearSelectionRequest();
    stopWatch?.();
    clearTimeout(autosaveTimer);
    clearTimeout(savedTimer);
    clearTimeout(diskChangeTimer);
    clearTimeout(turnChangeTimer);
    if (!view || !session) return;
    session.state = view.state.update({ effects: [changedOnDisk.of(undefined), editorTurnMarks.of([])] }).state;
    session.scroll = view.scrollSnapshot();
    view.destroy();
    view = undefined;
    props.saveState(session);
    saveAfterRelease();
  });

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing || view?.composing) return;
    const primary = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (primary && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void save();
    }
  };

  const readOnly = () => {
    const opened = info();
    return opened?.kind === "readOnly" ? opened : undefined;
  };
  const editable = () => {
    const opened = info();
    return opened?.kind === "edit" ? opened : undefined;
  };
  const readySession = () => {
    const current = phase();
    return current.kind === "ready" ? current.session : undefined;
  };
  const failure = () => {
    const current = phase();
    return current.kind === "failed" ? current.message : undefined;
  };

  return (
    <div class="file-tab" onKeyDown={onKeyDown}>
      <Switch>
        <Match when={phase().kind === "loading"}>
          <div class="tab-surface-placeholder" role="status" aria-busy="true" />
        </Match>
        <Match when={phase().kind === "notText"}>
          <div class="tab-surface-placeholder" role="status">
            <strong>{fileName(path())}</strong>
            <span>{t("editor.notText")}</span>
            <Button size="sm" onClick={() => void openInEditor(props.taskId, path())}>{t("files.openEditor")}</Button>
          </div>
        </Match>
        <Match when={failure()}>
          {(message) => (
            <div class="tab-surface-placeholder" role="alert">
              <strong>{fileName(path())}</strong>
              <span>{t("editor.openFailed")}</span>
              <code>{message()}</code>
              <Button size="sm" onClick={() => void load()}>{t("editor.retry")}</Button>
            </div>
          )}
        </Match>
        <Match when={readySession()} keyed>
          {(owned) => (
            <>
              <Show when={readOnly()}>
                {(info) => (
                  <Notice tone="info" lead={t("editor.readOnly")}>
                    {info().reason === "mixed_endings" ? t("editor.mixedEndings")
                      : info().truncated ? t("editor.tooLargeHead").replace("{size}", formatMib(info().size)).replace("{limit}", "2")
                      : t("editor.tooLarge")}
                  </Notice>
                )}
              </Show>
              <Show when={notice()}>
                {(current) => (
                  <Notice tone={current().kind === "changed" || current().kind === "missing" ? "blocked" : "error"}
                    lead={noticeLead(current())}
                    actions={
                      <Switch>
                        <Match when={current().kind === "missing"}>
                          <Button size="sm" disabled={saving()} onClick={() => setNamingCopy(true)}>{t("editor.saveAsNew")}</Button>
                          <Show when={props.onClose}>
                            <Button size="sm" variant="ghost" disabled={saving()} onClick={props.onClose}>{t("workspace.close")}</Button>
                          </Show>
                        </Match>
                        <Match when={current().kind === "changed" || current().kind === "conflict"}>
                          <Button size="sm" disabled={saving() || resolving()} onClick={() => void withDiskVersion("keep")}>{t("editor.keepMine")}</Button>
                          <Button size="sm" disabled={saving() || resolving()} onClick={() => void (isDirty() ? discardAndReload() : reload())}>{t("editor.takeTheirs")}</Button>
                          <Button size="sm" disabled={saving() || resolving()} onClick={() => void withDiskVersion("compare")}>{t("editor.compareDisk")}</Button>
                        </Match>
                        <Match when={true}>
                          <Button size="sm" onClick={() => void (isDirty() ? discardAndReload() : reload())}>{t("editor.reload")}</Button>
                        </Match>
                      </Switch>
                    }>
                    {noticeText(current())}
                    <Show when={resolutionError()}>{(message) => <div role="alert">{message()}</div>}</Show>
                  </Notice>
                )}
              </Show>
              <div class="file-tab-content" classList={{ "file-tab-content-split": markdownPreview() }}>
              <div class="file-editor" ref={(element) => queueMicrotask(() => {
                // Mounted once the element is in the page, so the editor measures real sizes.
                if (!disposed && session === owned) mount(element, owned);
              })} />
                <Show when={markdownPreview() && previewDoc()}>
                  {(doc) => <MarkdownPreview taskId={props.taskId} path={path()} source={doc().toString()}
                    onToggle={editable() ? toggleMarkdownTask : undefined} />}
                </Show>
              </div>
              <div class="file-tab-bar">
                <span class="file-tab-path" title={path()}>{path()}</span>
                <span class="file-tab-status" role="status">
                  {saving() ? t("editor.saving") : justSaved() ? t("editor.saved") : ""}
                </span>
                <Show when={markdownFile()}>
                  <Button size="sm" variant="ghost" aria-pressed={markdownPreview()} onClick={() => {
                    if (!markdownPreview()) setPreviewDoc(current()?.doc);
                    setMarkdownPreview(!markdownPreview());
                  }}>{t("markdown.preview")}</Button>
                </Show>
                <Show when={hasSelection()}>
                  <Button class="file-selection-draft" size="sm" variant="ghost"
                    onClick={(event) => requestSelectionDraft(event.currentTarget)}>{t("editor.askAgent")}</Button>
                </Show>
                <Show when={editable()}>
                  {(info) => (
                    <>
                      <span>{info().lineEnding === "crlf" ? "CRLF" : "LF"}</span>
                      <span>{info().bom ? t("editor.utf8Bom") : "UTF-8"}</span>
                    </>
                  )}
                </Show>
              </div>
            </>
          )}
        </Match>
      </Switch>
      <Show when={comparison()}>
        {(disk) => (
          <Dialog size="settings" title={t("editor.compareDisk")} onClose={() => setComparison(undefined)}
            footer={<Button onClick={() => setComparison(undefined)}>{t("workspace.close")}</Button>}>
            <p>{t(disk().truncated ? "editor.compareShort" : "editor.compareLegend")}</p>
            <DiffReview patch={disk().patch} split={split()} onSplit={setSplit} />
          </Dialog>
        )}
      </Show>
      <Show when={namingCopy()}>
        <NameDialog title={t("editor.saveAsNew")} label={t("editor.copyPath")} confirmLabel={t("editor.saveAsNew")}
          onSubmit={(destination) => void saveCopy(destination)} onClose={() => setNamingCopy(false)} />
      </Show>
    </div>
  );
}

const fileName = (path: string) => path.replaceAll("\\", "/").split("/").pop() || path;

const formatMib = (bytes: number) => (bytes / MIB).toFixed(1);

function noticeLead(notice: DiskNotice): string {
  switch (notice.kind) {
    case "changed": return t("editor.changedLead");
    case "missing": return t("editor.missingLead");
    case "conflict": return t("editor.conflictLead");
    case "saveFailed": return t("editor.saveFailed");
    case "reloadFailed": return t("editor.reloadFailed");
  }
}

function noticeText(notice: DiskNotice): string {
  switch (notice.kind) {
    case "changed": return t("editor.changedBody");
    case "missing": return t("editor.missingBody");
    case "conflict": return t("editor.conflictBody");
    case "saveFailed": return notice.message;
    case "reloadFailed": return notice.message;
  }
}
