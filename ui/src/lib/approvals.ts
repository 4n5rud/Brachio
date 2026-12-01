import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** A question Brachio asks before it goes ahead: running QA, or a task an agent wants created. */
export interface ApprovalQuestion {
  id: number;
  /** The terminal the agent runs in, including a secondary tab ID when present. */
  key: string;
  review: string;
  /** A QA run Brachio would start, or a task an agent wants created. */
  kind: "qa_run" | "create_task";
}

export const taskIdOf = (key: string): string => key.split(":")[0] ?? key;

/** Resolves to false when the question was already over, for example because the agent stopped waiting. */
export const answerApproval = (id: number, allow: boolean) => invoke<boolean>("approval_answer", { id, allow });

/** Why the app cannot take requests from agents for this run, or null when it can. */
export const approvalUnavailable = () => invoke<string | null>("approval_unavailable");

/** Splits held questions into those `admit` accepted and those still waiting. */
export function partitionHeld(held: readonly ApprovalQuestion[], admit: (question: ApprovalQuestion) => boolean) {
  const rest = held.filter((question) => !admit(question));
  return { admitted: rest.length !== held.length, rest };
}

export const pendingApprovals = () => invoke<ApprovalQuestion[]>("pending_approvals");

/** Whether the host still waits on this question; false when it cannot be asked. */
export const isStillPending = (id: number) =>
  pendingApprovals().then((open) => open.some((question) => question.id === id), () => false);

/** Calls back for every question that opens or closes. Returns a function that stops listening, even before the subscriptions resolve. */
export function watchApprovals(
  onAsked: (question: ApprovalQuestion) => void,
  onClosed: (id: number) => void,
  onError: (error: unknown) => void = (error) => console.warn("Could not subscribe to approvals", error),
  /** The asking agent hung up before an answer from the app; `onClosed` follows for the same question. */
  onHungUp?: (id: number) => void,
): () => void {
  let disposed = false;
  const shown = new Set<number>();
  // Closed while the initial snapshot was on its way, which may still list them.
  let ended: Set<number> | undefined = new Set<number>();
  // Only outstanding validations are retained; a close invalidates the corresponding response.
  const checking = new Map<number, { timer?: ReturnType<typeof setTimeout> }>();
  const cancelCheck = (id: number) => {
    const check = checking.get(id);
    if (check?.timer !== undefined) clearTimeout(check.timer);
    checking.delete(id);
  };
  const show = (question: ApprovalQuestion) => {
    if (disposed || shown.has(question.id) || ended?.has(question.id)) return;
    cancelCheck(question.id);
    shown.add(question.id);
    onAsked(question);
  };
  const asked = listen<ApprovalQuestion>("approval-asked", ({ payload: question }) => {
    if (disposed || shown.has(question.id) || ended?.has(question.id) || checking.has(question.id)) return;
    const token: { timer?: ReturnType<typeof setTimeout> } = {};
    checking.set(question.id, token);
    const check = (attempt: number) => {
      void pendingApprovals().then((open) => {
        if (checking.get(question.id) !== token) return;
        cancelCheck(question.id);
        if (open.some((item) => item.id === question.id)) show(question);
      }, (error) => {
        if (disposed || checking.get(question.id) !== token) return;
        // Keep reconciling while the question is live, with a capped interval and one warning.
        if (attempt === 2) onError(error);
        if (disposed || checking.get(question.id) !== token) return;
        const delay = Math.min(100 * 2 ** Math.min(attempt, 6), 5000);
        token.timer = setTimeout(() => check(attempt + 1), delay);
      });
    };
    check(0);
  });
  const closed = listen<number>("approval-closed", (event) => {
    if (disposed) return;
    cancelCheck(event.payload);
    ended?.add(event.payload);
    shown.delete(event.payload);
    onClosed(event.payload);
  });
  const hungUp = onHungUp
    ? listen<number>("approval-hung-up", (event) => { if (!disposed) onHungUp(event.payload); })
    : undefined;
  const release = (subscription: Promise<() => void>) => void subscription.then((unlisten) => unlisten(), () => {});
  // Questions asked before the listeners existed, or while the page was reloaded, come from the host.
  Promise.all([asked, closed, hungUp]).then(
    () => pendingApprovals().then((open) => open.forEach(show), onError).finally(() => { ended = undefined; }),
    (error) => {
      disposed = true;
      for (const id of checking.keys()) cancelCheck(id);
      release(asked);
      release(closed);
      if (hungUp) release(hungUp);
      onError(error);
    },
  );
  return () => {
    disposed = true;
    for (const id of checking.keys()) cancelCheck(id);
    release(asked);
    release(closed);
    if (hungUp) release(hungUp);
  };
}
