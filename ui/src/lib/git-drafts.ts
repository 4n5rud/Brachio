import { createSignal } from "solid-js";

/** Commit and pull request text typed for a task, kept while the app runs. */
export interface GitDraft {
  message?: string;
  prTitle?: string;
  prBody?: string;
}

const [drafts, setDrafts] = createSignal<ReadonlyMap<string, GitDraft>>(new Map());

export const gitDraft = (taskId: string): GitDraft | undefined => drafts().get(taskId);

export function editGitDraft(taskId: string, field: keyof GitDraft, value: string): void {
  setDrafts((current) => new Map(current).set(taskId, { ...current.get(taskId), [field]: value }));
}
