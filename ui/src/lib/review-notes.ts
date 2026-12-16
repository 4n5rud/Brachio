import { createSignal } from "solid-js";
import { t } from "../i18n";
import type { DiffLocation, DiffRow } from "./diff";

/** A line comment waiting to be sent to an agent together with the task's other ones. */
export interface ReviewNote {
  id: string;
  location: DiffLocation;
  /** The commented line as the diff showed it, with its leading sign. */
  code: string;
  text: string;
}

const STORAGE_KEY = "brachio.reviewNotes";

const isNote = (value: unknown): value is ReviewNote => {
  if (!value || typeof value !== "object") return false;
  const { id, location, code, text } = value as Partial<ReviewNote>;
  return typeof id === "string" && typeof code === "string" && typeof text === "string"
    && typeof location?.path === "string" && typeof location.line === "number"
    && (location.side === "old" || location.side === "new");
};

function load(): ReadonlyMap<string, readonly ReviewNote[]> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    if (!stored || typeof stored !== "object") return new Map();
    return new Map(Object.entries(stored).map(([id, list]) => [id, Array.isArray(list) ? list.filter(isNote) : []]));
  } catch {
    return new Map();
  }
}

const [notes, setNotes] = createSignal(load());

function update(taskId: string, change: (list: readonly ReviewNote[]) => readonly ReviewNote[]) {
  const next = new Map(notes());
  const list = change(reviewNotes(taskId));
  if (list.length > 0) next.set(taskId, list);
  else next.delete(taskId);
  setNotes(next);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(next)));
  } catch {
    // The comments last until the app closes.
  }
}

const NONE: readonly ReviewNote[] = [];

export const reviewNotes = (taskId: string): readonly ReviewNote[] => notes().get(taskId) ?? NONE;

export const addReviewNote = (taskId: string, note: Omit<ReviewNote, "id">) =>
  update(taskId, (list) => [...list, { ...note, id: crypto.randomUUID() }]);

export const editReviewNote = (taskId: string, id: string, text: string) =>
  update(taskId, (list) => list.map((note) => (note.id === id ? { ...note, text } : note)));

export const removeReviewNotes = (taskId: string, ids: readonly string[]) =>
  update(taskId, (list) => list.filter((note) => !ids.includes(note.id)));

/** Forgets the comments of a task deleted for good. */
export const clearReviewNotes = (taskId: string) => update(taskId, () => NONE);

/** Whether a diff row is still the line the comment was written on. */
export const noteIsOn = (note: ReviewNote, row: DiffRow): boolean =>
  row.location !== undefined && row.text === note.code && row.location.path === note.location.path
  && row.location.line === note.location.line && row.location.side === note.location.side;

/** The message an agent gets: every comment with its place and the line it is about. */
export function composeReview(list: readonly ReviewNote[]): string {
  const items = list.map(({ location, code, text }, index) =>
    `${index + 1}. ${location.path}:${location.line} (${t(location.side === "old" ? "diff.oldLine" : "diff.newLine")})\n> ${code}\n${text}`);
  return [t("reviewTab.message"), ...items].join("\n\n");
}
