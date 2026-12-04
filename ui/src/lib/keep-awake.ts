import { invoke } from "@tauri-apps/api/core";
import { createSignal } from "solid-js";
import type { AgentState } from "./status";

const STORAGE_KEY = "brachio.keepAwake";

function load(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

const [enabled, setEnabled] = createSignal(load());
export type KeepAwakeStatus =
  | { state: "supported" }
  | { state: "unavailable"; reason: string }
  | { state: "unsupported" };

const [status, setStatus] = createSignal<KeepAwakeStatus>({ state: "unsupported" });

/** Whether the user asked to keep the computer awake while an agent works. */
export const keepAwakeEnabled = enabled;

/** Whether this system can be kept awake: offered, shown as unavailable with a reason, or hidden. */
export const keepAwakeStatus = status;

/** Whether the setting works right now. */
export const keepAwakeSupported = () => status().state === "supported";

export function updateKeepAwake(next: boolean): void {
  setEnabled(next);
  try {
    localStorage.setItem(STORAGE_KEY, String(next));
  } catch {
    // Without storage the choice lasts until the app closes.
  }
}

/** Asks the app whether keeping awake works here. Only the desktop app can answer. */
export function detectKeepAwake(): void {
  invoke<KeepAwakeStatus>("keep_awake_status").then(setStatus, () => setStatus({ state: "unsupported" }));
}

/** Holds the computer awake or lets it sleep; rejects when the system refuses. */
export const holdAwake = (on: boolean) => invoke<void>("keep_awake_set", { on });

/**
 * Whether the computer should be held awake now: the setting is on, it works here, and an agent
 * reports that it works. An agent whose state is unknown (for example a task not opened since the
 * app started) does not count, so such a task cannot hold the computer awake on its own.
 */
export function wantsKeepAwake(input: {
  enabled: boolean;
  supported: boolean;
  taskStatuses: readonly AgentState[];
  sessionStatuses?: readonly AgentState[];
}): boolean {
  return input.enabled && input.supported && [...input.taskStatuses, ...(input.sessionStatuses ?? [])].some((status) => status.state === "working");
}

/** Sends the wish to the app. A failure to hold is reported; a failure to let go is not. */
export function applyKeepAwake(
  on: boolean,
  hold: (on: boolean) => Promise<void>,
  reportFailure: (failure: unknown) => void,
): Promise<void> {
  return hold(on).catch((failure) => {
    if (on) reportFailure(failure);
  });
}
