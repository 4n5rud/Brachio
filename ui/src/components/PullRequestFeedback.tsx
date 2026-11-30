import { Button } from "./ui/Button";
import { Toggle } from "./ui/Toggle";
import { IconButton } from "./ui/IconButton";
import { For, Show, createSignal } from "solid-js";
import { t } from "../i18n";
import { takeDraftProblem } from "../lib/draft-problem";
import { openExternalLink } from "../lib/pr-status";
import { prAutoFeedbackOn, setPrAutoFeedback } from "../lib/pr-auto-feedback";
import { DRAFT_LIMIT, feedbackItemsOf, loadFeedback, type FeedbackItem } from "../lib/pr-feedback";
import { Icon } from "./Icon";
import { FileRow } from "./FileRow";
import { ActionRow, InspectorSection } from "./InspectorSection";
import { InspectorNote } from "./InspectorNote";
import "./PullRequestFeedback.css";

export type { FeedbackItem };

export function PullRequestFeedback(props: { taskId: string; onDraft: (text: string) => Promise<boolean> }) {
  const [items, setItems] = createSignal<FeedbackItem[]>([]);
  const [busy, setBusy] = createSignal(false);
  const [loaded, setLoaded] = createSignal(false);
  const [error, setError] = createSignal("");
  const [inlineError, setInlineError] = createSignal<string | null>(null);

  const load = async () => {
    setBusy(true);
    setError("");
    setInlineError(null);
    setItems([]);
    setLoaded(false);
    try {
      const feedback = await loadFeedback(props.taskId);
      setItems(feedbackItemsOf(feedback));
      setInlineError(feedback.inlineError);
      setLoaded(true);
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  };

  const draft = async () => {
    setError("");
    try {
      const text = items().map((item) => item.text).join("\n");
      if (!(await props.onDraft(text.slice(0, DRAFT_LIMIT)))) setError(takeDraftProblem() ?? "");
    } catch (failure) {
      setError(String(failure));
    }
  };

  return (
    <PullRequestFeedbackView items={items()} loaded={loaded()} busy={busy()} error={error()} inlineError={inlineError()}
      onLoad={() => void load()} onInsert={() => void draft()}
      auto={prAutoFeedbackOn(props.taskId)} onAuto={(on) => setPrAutoFeedback(props.taskId, on)} />
  );
}

export function PullRequestFeedbackView(props: {
  items: readonly FeedbackItem[];
  loaded: boolean;
  busy: boolean;
  error: string;
  inlineError: string | null;
  onLoad: () => void;
  onInsert: () => void;
  /** The task's setting to send new feedback to the agent by itself; the switch is hidden without a handler. */
  auto?: boolean;
  onAuto?: (on: boolean) => void;
}) {
  const open = (url: string) => void openExternalLink(url).catch(() => {});

  return (
    <InspectorSection title={t("prFeedback.title")}
      end={props.loaded || props.error ? (
        <IconButton size="sm" icon="refresh" label={t("prFeedback.refresh")} disabled={props.busy} onClick={props.onLoad} />
      ) : undefined}>
      <Show when={props.onAuto}>{(onAuto) => (
        <Toggle checked={props.auto ?? false} onChange={onAuto()} label={t("prFeedback.auto")}
          hint={props.auto ? t("prFeedback.autoOn") : t("prFeedback.autoOff")} />
      )}</Show>
      <Show when={props.loaded}>
        <Show when={props.items.length} fallback={<InspectorNote>{t("prFeedback.empty")}</InspectorNote>}>
          <For each={props.items}>{(item) => item.kind === "check" ? (
            <FileRow mark="failed" path={item.label} label={item.label}
              actionLabel={t("prStatus.openLog")} onAction={() => open(item.url)} />
          ) : (
            <div class="thread-note">
              <Icon name="ghComment" class="icon-xs" /> <b>{item.label}</b> {(item.body ?? "").slice(0, 240)}
            </div>
          )}</For>
        </Show>
        <Show when={props.inlineError !== null}>
          <InspectorNote tone="error">{t("prFeedback.inlineUnavailable")} {props.inlineError}</InspectorNote>
        </Show>
        <ActionRow>
          <Show when={props.items.length}>
            <Button variant={props.inlineError === null ? "primary" : "secondary"} size="sm" onClick={props.onInsert}>
              {t(props.inlineError === null ? "diff.insert" : "prFeedback.insertChecks")}
            </Button>
          </Show>
          <Show when={props.inlineError !== null}>
            <Button size="sm" icon="refresh" disabled={props.busy} onClick={props.onLoad}>{t("prFeedback.retry")}</Button>
          </Show>
        </ActionRow>
      </Show>
      <Show when={props.error}><InspectorNote tone="error">{props.error}</InspectorNote></Show>
      <Show when={!props.loaded}>
        <Button size="sm" loading={props.busy} loadingLabel={t("prFeedback.loading")} onClick={props.onLoad}>
          {t(props.error ? "prFeedback.retry" : "prFeedback.load")}
        </Button>
      </Show>
    </InspectorSection>
  );
}
