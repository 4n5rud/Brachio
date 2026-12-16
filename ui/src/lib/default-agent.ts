import { AGENT_CATALOG, AGENT_KINDS, type AgentKind } from "./agent-catalog";

/** The agent a new task starts with: the first in the catalog that is installed, or Claude Code when none is known to be. */
export function defaultAgent(installed: readonly string[] | undefined): AgentKind {
  return AGENT_KINDS.find((kind) => installed?.includes(AGENT_CATALOG[kind].coreId)) ?? "claude";
}
