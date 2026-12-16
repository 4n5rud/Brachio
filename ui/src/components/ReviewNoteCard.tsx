import { Show, createSignal, onCleanup } from "solid-js";
import { t } from "../i18n";
import type { ReviewNote } from "../lib/review-notes";
import { Button } from "./ui/Button";
import { TextArea } from "./ui/Input";

/** A collected comment, with the verbs to change or drop it before it is sent. */
export function ReviewNoteCard(props: {
  note: ReviewNote;
  /** Names the file and line, for a comment that is not under its line. */
  place?: boolean;
  onEdit: (text: string) => void;
  onRemove: () => void;
  /** True while the comment is being changed. */
  onEditing?: (editing: boolean) => void;
}) {
  const [draft, setDraft] = createSignal<string>();
  const change = (text: string | undefined) => {
    setDraft(text);
    props.onEditing?.(text !== undefined);
  };
  onCleanup(() => { if (draft() !== undefined) props.onEditing?.(false); });
  const save = () => {
    const text = draft()?.trim();
    if (!text) return;
    props.onEdit(text);
    change(undefined);
  };
  return (
    <div class="comment-box review-note">
      <Show when={props.place}>
        <span class="where">{props.note.location.path}:{props.note.location.line}</span>
      </Show>
      <Show when={draft() !== undefined} fallback={
        <>
          <p>{props.note.text}</p>
          <div class="row-gap">
            <Button variant="ghost" size="sm" onClick={() => change(props.note.text)}>{t("reviewTab.edit")}</Button>
            <Button variant="ghost" size="sm" onClick={() => props.onRemove()}>{t("reviewTab.remove")}</Button>
          </div>
        </>
      }>
        <form onSubmit={(event) => { event.preventDefault(); save(); }}
          onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); change(undefined); } }}>
          <TextArea aria-label={t("diff.comment")} rows={3} maxLength={2000} value={draft() ?? ""}
            ref={(field) => queueMicrotask(() => field.focus())}
            onInput={(event) => setDraft(event.currentTarget.value)} />
          <div class="row-gap">
            <Button variant="primary" size="sm" type="submit" disabled={!draft()?.trim()}>{t("reviewTab.save")}</Button>
            <Button variant="ghost" size="sm" onClick={() => change(undefined)}>{t("diff.cancel")}</Button>
          </div>
        </form>
      </Show>
    </div>
  );
}
