import { invoke } from "@tauri-apps/api/core";

export interface ReviewComment {
  id: string;
  subject: string;
  body: string;
  createdAtMs: number;
}

export interface PendingReview {
  sourceTaskId: string;
  sourceTitle: string;
  comments: ReviewComment[];
}

/** The reviewed task and the comments waiting for a decision; null when the task is not a review. */
export const listReviewComments = (reviewerTaskId: string) =>
  invoke<PendingReview | null>("review_comments_list", { reviewerTaskId });

/** Sends the chosen comments to the reviewed task's mailbox and drops the other shown ones. */
export const sendReviewComments = (reviewerTaskId: string, shown: string[], chosen: string[]) =>
  invoke<number>("review_comments_send", { reviewerTaskId, shown, chosen });
