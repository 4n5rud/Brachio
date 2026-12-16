import type { AgentState } from "./status";
import { taskGroup } from "./tasks";

/**
 * The agent report that stands for a whole task: an agent waiting on a person, then a failed one,
 * then a working one, then the first agent's.
 */
export function leadingReport<T extends { status: AgentState }>(
  reports: ReadonlyMap<string, T> | undefined,
  taskId: string,
): T | undefined {
  const all = [...(reports?.values() ?? [])];
  return all.find((report) => report.status.state === "blocked")
    ?? all.find((report) => taskGroup(report.status) === "needs")
    ?? all.find((report) => report.status.state === "working")
    ?? reports?.get(`${taskId}:agent`)
    ?? all[0];
}
