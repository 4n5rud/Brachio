import { invoke } from "@tauri-apps/api/core";
import { createSignal } from "solid-js";
import { noteTarget, parseMarkdown, type Inline } from "./markdown-blocks";
import { listTaskFiles } from "./workspace";
import { isMarkdown } from "./file-highlight";

interface NewNoteRequest {
  taskId: string;
  folder?: string;
  initial?: string;
}

const [request, setRequest] = createSignal<NewNoteRequest>();
export const newNoteRequest = request;
export const requestNewNote = (next: NewNoteRequest | undefined) => setRequest(next);
const [created, setCreated] = createSignal<{ taskId: string; path: string }>();
export const noteCreated = created;
export const reportNoteCreated = (taskId: string, path: string) => {
  setCreated({ taskId, path });
  invalidateNoteIndex(taskId);
};

const stem = (path: string) => path.replace(/\.(?:md|markdown|mdx)$/i, "").normalize("NFC").toLowerCase();

export const noteMatches = (paths: readonly string[], title: string): string[] => indexedNames(paths)(title);

export const noteFileName = (title: string) => isMarkdown(title.trim()) ? title.trim() : `${title.trim()}.md`;

const [indexChange, setIndexChange] = createSignal<{ taskId: string }>();
export const noteIndexChange = indexChange;
export const invalidateNoteIndex = (taskId: string) => setIndexChange({ taskId });

function indexedNames(paths: readonly string[]): (title: string) => string[] {
  const byTitle = new Map<string, string[]>();
  for (const path of paths) {
    if (!isMarkdown(path)) continue;
    const qualified = stem(path);
    for (const name of new Set([qualified, qualified.split("/").at(-1) ?? ""])) {
      const matches = byTitle.get(name);
      if (matches) matches.push(path);
      else byTitle.set(name, [path]);
    }
  }
  return (title) => byTitle.get(stem(title.trim())) ?? [];
}

export function linksTo(text: string, from: string, target: string, paths: readonly string[]): boolean {
  return noteLinksTo(text, from, target, indexedNames(paths));
}

function noteLinksTo(text: string, from: string, target: string, find: (title: string) => string[]): boolean {
  const links = (items: Inline[]): boolean => items.some((item) => {
    if (item.kind === "link") return noteTarget(from, item.href) === target;
    if (item.kind === "wiki") {
      const matches = find(item.name);
      return matches.length === 1 && matches[0] === target;
    }
    return "children" in item && links(item.children);
  });
  return parseMarkdown(text.replace(/^\uFEFF/u, "")).some((block) => {
    if ("children" in block) return links(block.children);
    if (block.kind === "list") return block.items.some(links);
    if (block.kind === "table") return block.header.some(links) || block.rows.some((row) => row.some(links));
    return false;
  });
}

const NOTE_BATCH = 128;

interface NoteSources {
  sources: { path: string; text: string }[];
  scanned: number;
  skippedTooLarge: number;
  skippedUnreadable: number;
  deferred: string[];
}

/** Notes that link to `target`, plus how many candidates could not be checked (so "none" is only trusted when skipped is 0). */
export async function noteBacklinks(taskId: string, target: string): Promise<{ paths: string[]; skipped: number }> {
  const paths = (await listTaskFiles(taskId)).filter(isMarkdown);
  const find = indexedNames(paths);
  const queue = paths.filter((path) => path !== target);
  const found: string[] = [];
  let skipped = 0;
  while (queue.length) {
    const batch = queue.splice(0, NOTE_BATCH);
    const result = await invoke<NoteSources>("task_note_sources", { id: taskId, paths: batch });
    for (const { path, text } of result.sources) if (noteLinksTo(text, path, target, find)) found.push(path);
    skipped += result.skippedTooLarge + result.skippedUnreadable;
    if (result.deferred.length === batch.length && result.scanned === 0) skipped += result.deferred.length;
    else queue.unshift(...result.deferred);
  }
  return { paths: found, skipped };
}
