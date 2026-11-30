import { invoke } from "@tauri-apps/api/core";
import { t } from "../i18n";

export interface FeedbackCheck {
  name?: string;
  context?: string;
  conclusion?: string;
  state?: string;
  detailsUrl?: string;
  targetUrl?: string;
}

export interface FeedbackComment {
  id?: string;
  body: string;
  url?: string;
  author?: { login: string } | null;
  path?: string;
  line?: number | null;
}

export interface Feedback {
  url: string;
  statusCheckRollup: FeedbackCheck[] | null;
  reviews: FeedbackComment[];
  comments: FeedbackComment[];
  inlineComments: FeedbackComment[];
  inlineError: string | null;
}

export interface FeedbackItem {
  kind: "check" | "comment" | "conflict";
  /** Tells a check run or a comment apart from the others, so one is never sent twice. */
  id: string;
  label: string;
  text: string;
  url: string;
  body?: string;
}

const failed = new Set(["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
/** The longest prompt made from feedback; the rest is left out. */
export const DRAFT_LIMIT = 6000;

export const loadFeedback = (taskId: string) => invoke<Feedback>("task_pr_feedback", { id: taskId });

/** The failed checks and the comments of a pull request, each as the line that goes to the agent. */
export function feedbackItemsOf(feedback: Feedback): FeedbackItem[] {
  const checks = (feedback.statusCheckRollup ?? [])
    .filter((check) => failed.has(check.conclusion ?? check.state ?? ""))
    .map((check): FeedbackItem => {
      const name = check.name ?? check.context ?? t("prFeedback.check");
      const url = check.detailsUrl || check.targetUrl || feedback.url;
      // A check run has its own address; a re-run of the same check has another.
      const id = `check:${check.detailsUrl || check.targetUrl || name}`;
      return { kind: "check", id, label: name, url, text: `PR check failed: ${name} (${check.conclusion ?? check.state}) ${url}` };
    });
  const comments = [...feedback.reviews, ...feedback.comments, ...feedback.inlineComments]
    .filter((comment) => comment.body.trim())
    .map((comment): FeedbackItem => {
      const author = comment.author?.login ?? t("prFeedback.comment");
      const location = comment.path ? [comment.path, comment.line].filter(Boolean).join(":") : "";
      const url = comment.url || feedback.url;
      return {
        kind: "comment",
        id: `comment:${comment.id ?? comment.url ?? `${author}:${comment.body}`}`,
        label: [author, location].filter(Boolean).join(" "),
        body: comment.body,
        url,
        text: `PR feedback from ${location ? `${author} · ${location}` : author} (${url}): ${comment.body}`,
      };
    });
  return [...checks, ...comments];
}
