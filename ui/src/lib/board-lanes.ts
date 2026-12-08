import type { PrStatusReport } from "./pr-status";
import { taskGroup, type TaskRow } from "./tasks";

/** Where a task stands on the board, derived from what it asks of the person and from its pull request. */
export type BoardLane = "needs" | "working" | "review" | "ready" | "done";

export const LANE_ORDER: readonly BoardLane[] = ["needs", "working", "review", "ready", "done"];

/**
 * Needs you: the agent waits on a person. Ready to merge: the pull request is open, not a draft,
 * approved, with passing checks and no conflict, as of a refresh that did not fail and for the commit the
 * task has locally (when that is known). In review: any other open pull request, or an agent that finished
 * its turn. Done: the pull request is merged and no agent works, or the agent exited cleanly with no open
 * pull request. Working: everything else.
 */
export function laneOf(task: Pick<TaskRow, "status">, report: PrStatusReport | undefined): BoardLane {
  const group = taskGroup(task.status);
  if (group === "needs") return "needs";
  const pr = report?.snapshot;
  if (pr?.state !== "open") {
    if (pr?.state === "merged" && task.status.state !== "working") return "done";
    return group;
  }
  const ready = report?.error === null && report.headMatchesLocal !== false
    && !pr.draft && pr.review === "approved" && pr.checks.overall === "success" && pr.conflict === "clean";
  return ready ? "ready" : "review";
}

export function groupByLane<T extends Pick<TaskRow, "status" | "id" | "updatedAt">>(
  tasks: readonly T[],
  reportOf: (id: string) => PrStatusReport | undefined,
): Map<BoardLane, T[]> {
  const lanes = new Map<BoardLane, T[]>(LANE_ORDER.map((lane) => [lane, []]));
  for (const task of tasks) lanes.get(laneOf(task, reportOf(task.id)))?.push(task);
  for (const list of lanes.values()) list.sort((a, b) => b.updatedAt - a.updatedAt);
  return lanes;
}
