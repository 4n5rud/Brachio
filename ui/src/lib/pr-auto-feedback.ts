import { createSignal } from "solid-js";
import { DRAFT_LIMIT, type FeedbackItem } from "./pr-feedback";
import type { PullRequestSnapshot } from "./pr-status";
import type { StatusTone } from "./status";

/** What one automatic send carries; it is also what the activity history shows. */
export interface FeedbackSummary {
  /** Names of the failed checks, as many as fit in a history line. */
  checks: string[];
  comments: number;
  conflict: boolean;
}

export interface FeedbackSend {
  text: string;
  /** The items the text carries; only these count as sent. */
  items: FeedbackItem[];
  summary: FeedbackSummary;
}

/** Why nothing goes to the agent now. The next look decides again. */
export type AutoFeedbackBlock = "off" | "nothing" | "notIdle" | "typing";

/**
 * Whether new feedback may go to the agent now: the setting is on, there is something new, the agent
 * is idle (not working, waiting for approval or ended) and the person has typed nothing in its input.
 */
export function autoFeedbackBlock(input: {
  enabled: boolean;
  hasNew: boolean;
  tone: StatusTone;
  userTyped: boolean;
}): AutoFeedbackBlock | undefined {
  if (!input.enabled) return "off";
  if (!input.hasNew) return "nothing";
  if (input.tone !== "ready") return "notIdle";
  if (input.userTyped) return "typing";
  return undefined;
}

/** The merge conflict of an open pull request as a line for the agent; one per head commit. */
export function conflictItem(snapshot: PullRequestSnapshot): FeedbackItem | undefined {
  if (snapshot.state !== "open" || snapshot.conflict !== "conflicting") return undefined;
  return {
    kind: "conflict",
    id: `conflict:${snapshot.headSha}`,
    label: snapshot.baseBranch,
    url: snapshot.url,
    text: `PR has a merge conflict with ${snapshot.baseBranch}: resolve it (${snapshot.url})`,
  };
}

/**
 * What is new: the failed checks, comments and merge conflict of an open pull request that were not
 * sent before. Nothing when the setting is off.
 */
export function newFeedback(input: {
  enabled: boolean;
  items: readonly FeedbackItem[];
  snapshot: PullRequestSnapshot | null | undefined;
  sent: ReadonlySet<string>;
}): FeedbackItem[] {
  if (!input.enabled || !input.snapshot || input.snapshot.state !== "open") return [];
  const conflict = conflictItem(input.snapshot);
  return [...input.items, ...(conflict ? [conflict] : [])].filter((item) => !input.sent.has(item.id));
}

const HISTORY_NAMES = 3;
const NAME_CHARS = 30;

// An item too long for any prompt is cut where the agent can see it, with the address of the rest.
function fit(item: FeedbackItem): FeedbackItem {
  if (item.text.length <= DRAFT_LIMIT) return item;
  const note = `\n[Truncated: read the full text at ${item.url}]`;
  let end = DRAFT_LIMIT - note.length;
  const last = item.text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { ...item, text: item.text.slice(0, end) + note };
}

/** Joins items into one prompt of the same lines the feedback panel inserts. Items past the limit wait. */
export function composeFeedback(items: readonly FeedbackItem[]): FeedbackSend | undefined {
  const taken: FeedbackItem[] = [];
  let length = 0;
  for (const item of items.map(fit)) {
    const next = length + (taken.length ? 1 : 0) + item.text.length;
    if (taken.length && next > DRAFT_LIMIT) break;
    taken.push(item);
    length = next;
  }
  if (!taken.length) return undefined;
  const checks = taken.filter((item) => item.kind === "check");
  return {
    text: taken.map((item) => item.text).join("\n"),
    items: taken,
    summary: {
      checks: checks.slice(0, HISTORY_NAMES).map((item) => item.label.slice(0, NAME_CHARS)),
      comments: taken.filter((item) => item.kind === "comment").length,
      conflict: taken.some((item) => item.kind === "conflict"),
    },
  };
}

/** What the history stores for a send: one line of JSON, short enough for an activity detail. */
export const summaryDetail = (summary: FeedbackSummary): string => JSON.stringify(summary);

export function parseSummary(detail: string): FeedbackSummary | undefined {
  try {
    const value = JSON.parse(detail) as Partial<FeedbackSummary>;
    if (!Array.isArray(value.checks) || typeof value.comments !== "number") return undefined;
    return { checks: value.checks.map(String), comments: value.comments, conflict: value.conflict === true };
  } catch {
    return undefined;
  }
}

interface TaskState {
  on: boolean;
  /** Comments that existed when the setting was turned on are not new. */
  baselined: boolean;
  sent: string[];
  log: { at: number; text: string }[];
}

const STORAGE_KEY = "brachio.prAutoFeedback";
const MAX_SENT_IDS = 500;
const MAX_LOG = 20;

function load(): ReadonlyMap<string, TaskState> {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Record<string, TaskState>;
    return new Map(Object.entries(raw).filter(([, state]) => Array.isArray(state?.sent) && Array.isArray(state?.log)));
  } catch {
    return new Map();
  }
}

const [states, setStates] = createSignal<ReadonlyMap<string, TaskState>>(load());

const EMPTY: TaskState = { on: false, baselined: false, sent: [], log: [] };

const update = (taskId: string, change: (state: TaskState) => TaskState) => {
  setStates((all) => {
    const next = new Map(all);
    const state = change(all.get(taskId) ?? EMPTY);
    if (!state.on && state.sent.length === 0 && state.log.length === 0) next.delete(taskId);
    else next.set(taskId, state);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(next)));
    } catch {
      // The setting still works for this session.
    }
    return next;
  });
};

/** Off unless the person turned it on for this task. */
export const prAutoFeedbackOn = (taskId: string): boolean => states().get(taskId)?.on ?? false;
export const setPrAutoFeedback = (taskId: string, on: boolean) =>
  update(taskId, (state) => ({ ...state, on, baselined: on ? state.baselined : false }));

export const prFeedbackBaselined = (taskId: string): boolean => states().get(taskId)?.baselined ?? false;
export const sentFeedbackIds = (taskId: string): ReadonlySet<string> => new Set(states().get(taskId)?.sent);

// Only ids the pull request no longer has are dropped: forgetting a present one would send it again.
const remember = (sent: readonly string[], ids: readonly string[], present: ReadonlySet<string> | undefined) => {
  const all = [...new Set([...sent, ...ids])];
  let excess = all.length - MAX_SENT_IDS;
  return present ? all.filter((id) => present.has(id) || excess-- <= 0) : all;
};

/**
 * Marks ids as sent, or as seen without sending (the comments there already were when turned on). `present`
 * is every id the pull request has now; leave it out after a partial read, so that nothing is dropped.
 */
export const markFeedbackSeen = (taskId: string, ids: readonly string[], present?: ReadonlySet<string>) =>
  update(taskId, (state) => ({ ...state, baselined: true, sent: remember(state.sent, ids, present) }));

/** Keeps the full text of a send, which the activity history shows on request. */
export const recordFeedbackSent = (
  taskId: string, at: number, text: string, ids: readonly string[], present?: ReadonlySet<string>,
) =>
  update(taskId, (state) => ({
    ...state,
    baselined: true,
    sent: remember(state.sent, ids, present),
    log: [...state.log, { at, text }].slice(-MAX_LOG),
  }));

/** The text that was sent at that moment, while it is still kept. */
export const sentFeedbackText = (taskId: string, at: number): string | undefined =>
  states().get(taskId)?.log.find((entry) => entry.at === at)?.text;

/** Forgets a task that was deleted for good. */
export const clearTaskPrFeedback = (taskId: string) =>
  setStates((all) => {
    if (!all.has(taskId)) return all;
    const next = new Map(all);
    next.delete(taskId);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(next)));
    } catch {
      // Nothing to do.
    }
    return next;
  });
