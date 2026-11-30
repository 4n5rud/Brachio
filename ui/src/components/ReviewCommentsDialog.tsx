import { For, Show, createSignal } from "solid-js";
import { t } from "../i18n";
import { Button } from "./ui/Button";
import { Dialog } from "./ui/Dialog";
import { Notice } from "./ui/Notice";
import { Toggle } from "./ui/Toggle";
import { sendReviewComments, type PendingReview } from "../lib/review-comments";

/**
 * Lets the person pick which of a reviewer's comments go to the reviewed task's agent. The
 * comments wait until a button is pressed; unchosen ones are dropped when the choice is sent.
 * Comments arriving while it is open are neither listed nor decided.
 */
export function ReviewCommentsDialog(props: {
  reviewerTaskId: string;
  review: PendingReview;
  onDone: () => void;
  onClose: () => void;
}) {
  // A snapshot: a refresh while open must not add comments the person has not read.
  const shown = props.review.comments;
  const shownIds = shown.map((comment) => comment.id);
  const [chosen, setChosen] = createSignal<ReadonlySet<string>>(new Set(shownIds));
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const toggle = (id: string, on: boolean) => {
    const next = new Set(chosen());
    if (on) next.add(id); else next.delete(id);
    setChosen(next);
  };
  const decide = async (ids: string[]) => {
    setBusy(true);
    setError(undefined);
    try {
      await sendReviewComments(props.reviewerTaskId, shownIds, ids);
      props.onDone();
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title={t("review.title")} size="sheet" onClose={props.onClose}
      footer={<>
        <Button variant="ghost" onClick={props.onClose}>{t("confirm.cancel")}</Button>
        <Button disabled={busy()} onClick={() => void decide([])}>{t("review.dropAll")}</Button>
        <Button variant="primary" disabled={busy() || chosen().size === 0} onClick={() => void decide([...chosen()])}>
          {t("review.send").replace("{count}", String(chosen().size))}
        </Button>
      </>}>
      <p class="muted">{t("review.note").replace("{title}", () => props.review.sourceTitle)}</p>
      <For each={shown}>
        {(comment) => (
          <Toggle label={comment.subject} hint={comment.body || undefined}
            checked={chosen().has(comment.id)} onChange={(on) => toggle(comment.id, on)} />
        )}
      </For>
      <Show when={error()}>{(message) => <Notice tone="error" lead={t("error.title")}>{message()}</Notice>}</Show>
    </Dialog>
  );
}
