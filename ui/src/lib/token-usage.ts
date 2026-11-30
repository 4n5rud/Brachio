import { invoke } from "@tauri-apps/api/core";
import { visibleInterval } from "./visible-interval";
import { createSignal } from "solid-js";
import { t } from "../i18n";

/** Token counts of one agent session, read from the agent's own local log. No money is estimated. */
export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const POLL_MS = 15_000;
/** The most tasks the backend reads in one request. */
const BATCH = 64;

const [usages, setUsages] = createSignal<ReadonlyMap<string, TokenUsage>>(new Map());

/** The task's tokens, or undefined when its log is not available. */
export const tokenUsage = (taskId: string): TokenUsage | undefined => usages().get(taskId);

export const tokenTotal = (usage: TokenUsage): number => usage.input + usage.output + usage.cacheRead + usage.cacheWrite;

/** 950, 12.3k, 4.5M. */
export function formatTokens(count: number): string {
  if (count < 1_000) return String(count);
  if (count < 1_000_000) return `${(count / 1_000).toFixed(count < 10_000 ? 1 : 0)}k`.replace(".0k", "k");
  return `${(count / 1_000_000).toFixed(1)}M`.replace(".0M", "M");
}

/** "12k tokens" for a row or chip. */
export const tokenLabel = (usage: TokenUsage): string => `${formatTokens(tokenTotal(usage))} ${t("tokens.label")}`;

/** The breakdown shown in a tooltip. */
export const tokenDetail = (usage: TokenUsage): string => t("tokens.detail")
  .replace("{input}", formatTokens(usage.input)).replace("{output}", formatTokens(usage.output))
  .replace("{read}", formatTokens(usage.cacheRead)).replace("{write}", formatTokens(usage.cacheWrite));

/** Reads the totals of `ids` now and then every 15 seconds. Returns the function that stops it. */
export function watchTokenUsage(ids: () => readonly string[]): () => void {
  if (!("__TAURI_INTERNALS__" in window)) return () => {};
  let stopped = false;
  let reading = false;
  // Keeps the tracked tasks' entries, except those of `answered`, which `found` replaces.
  const store = (answered: readonly string[], found: Record<string, TokenUsage>) => setUsages((current) => {
    const tracked = new Set(ids());
    const next = new Map(current);
    for (const id of answered) next.delete(id);
    for (const [id, usage] of Object.entries(found)) next.set(id, usage);
    for (const id of next.keys()) if (!tracked.has(id)) next.delete(id);
    return next;
  });
  const read = async () => {
    // A poll that outlasts the interval is left to finish, so answers never overtake each other.
    if (reading) return;
    reading = true;
    const wanted = [...ids()];
    store([], {});
    for (let start = 0; start < wanted.length && !stopped; start += BATCH) {
      const batch = wanted.slice(start, start + BATCH);
      try {
        const found = await invoke<Record<string, TokenUsage>>("tasks_token_usage", { ids: batch });
        if (!stopped) store(batch, found);
      } catch {
        // The totals are a convenience; the earlier ones stay until a read succeeds.
      }
    }
    reading = false;
  };
  const first = window.setTimeout(() => void read(), 0);
  const stopPolling = visibleInterval(() => void read(), POLL_MS);
  return () => { stopped = true; window.clearTimeout(first); stopPolling(); };
}
