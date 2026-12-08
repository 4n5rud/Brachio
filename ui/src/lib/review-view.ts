import { createSignal } from "solid-js";

/** The changes fill the task's tab area, or stand beside the selected terminal. */
export type ReviewMode = "full" | "side";

const [modes, setModes] = createSignal<ReadonlyMap<string, ReviewMode>>(new Map());

/** How a task's changes are shown; undefined while they are not. */
export const reviewMode = (taskId: string): ReviewMode | undefined => modes().get(taskId);

export function setReviewMode(taskId: string, mode: ReviewMode | undefined): void {
  if (reviewMode(taskId) === mode) return;
  setModes((current) => {
    const next = new Map(current);
    if (mode) next.set(taskId, mode);
    else next.delete(taskId);
    return next;
  });
}

/** Shows the changes, keeping them beside the terminal when they already are. */
export const openReview = (taskId: string): void => setReviewMode(taskId, reviewMode(taskId) ?? "full");

/** Another tab was chosen: changes that fill the area give way, changes beside it stay. */
export function yieldReview(taskId: string): void {
  if (reviewMode(taskId) === "full") setReviewMode(taskId, undefined);
}

const [edited, setEdited] = createSignal<{ taskId: string }>();

/** The task whose files the app itself just changed, so every view of its changes reads them again. */
export const changesEdited = edited;
export const noteChangesEdited = (taskId: string): void => { setEdited({ taskId }); };

const [paneRequest, setPaneRequest] = createSignal<{ taskId: string }>();

/** The last request to show a task's Changes panel, where it is committed. */
export const changesPaneRequest = paneRequest;
export const requestChangesPane = (taskId: string): void => { setPaneRequest({ taskId }); };
