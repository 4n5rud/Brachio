import { invoke } from "@tauri-apps/api/core";
import { t } from "../i18n";
import type { AgentKind } from "./terminal";

export interface AgentAccount {
  id: string | null;
  name: string;
  isDefault: boolean;
}

export const listAgentAccounts = (agent: AgentKind) =>
  invoke<AgentAccount[]>("agent_accounts_list", { agent });

export const accountSelection = (account: AgentAccount) => account.id ?? "builtin";

/** Names the login source alongside a user-defined account name. */
export const accountLabel = (account: Pick<AgentAccount, "id" | "name">) => account.id === null
  ? t("settings.accountBuiltin") : `${account.name} · ${t("settings.accountIsolated")}`;

export interface TaskAgentAccountInfo {
  agent: "claude_code" | "codex";
  name: string | null;
  source: "shared" | "isolated" | "removed";
}

const SIGN_IN_REQUIRED = "ISOLATED_LOGIN_REQUIRED:";
const RUNTIME_TOO_OLD = "RUNTIME_TOO_OLD:";

/** Whether a launch stopped because the task's Brachio-only account is not signed in. */
export const needsAccountSignIn = (reason: string) => reason.startsWith(SIGN_IN_REQUIRED);

/** A launch failure the app marked, in the person's words; any other reason as it came. */
export function launchFailureDetail(reason: string): string {
  if (needsAccountSignIn(reason)) return t("settings.accountSignInRequired");
  if (reason.startsWith(RUNTIME_TOO_OLD)) return t("terminal.runtimeTooOld");
  return reason;
}

/** What a sign-in or sign-out ended with. */
export interface AuthOutcome {
  /** `false` when the person cancelled a sign-in. */
  completed: boolean;
  /** The agent's only account signed in while none was the default, and new tasks now use it. */
  madeDefault: boolean;
}
