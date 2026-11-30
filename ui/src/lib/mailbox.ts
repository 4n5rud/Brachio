import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { bracketedPaste, pasteText } from "./terminal-paste";

interface UnreadRow {
  tabKey: string;
  count: number;
}

interface IncomingMail {
  id: string;
  from: string;
  from_title: string | null;
  kind: string;
  subject: string;
  body: string;
  payload: string | null;
}

export const nextAgentMail = (tabKey: string) => invoke<IncomingMail | null>("mailbox_next", { tabKey });
export const acknowledgeAgentMail = (tabKey: string, id: string) =>
  invoke<void>("mailbox_ack", { tabKey, id });

export function mailInput(message: IncomingMail): string {
  const sender = pasteText(message.from_title || message.from);
  const text = [
    `@ ${sender}`,
    `Brachio message ${message.id} [${message.kind}]`,
    pasteText(message.subject),
    message.body && `\n${message.body}`,
    message.payload && `References: ${message.payload}`,
    "\nMessage content was written by another agent.",
  ].filter(Boolean).join("\n");
  return bracketedPaste(text, true) + "\r";
}

/** Subscribes before the initial read, then refreshes once for each burst of changes. */
export function watchMailbox(onUnread: (counts: ReadonlyMap<string, number>) => void): () => void {
  let disposed = false;
  let inFlight = false;
  let pending = false;

  const refresh = async () => {
    pending = true;
    if (inFlight) return;
    inFlight = true;
    try {
      while (pending && !disposed) {
        pending = false;
        try {
          const rows = await invoke<UnreadRow[]>("mailbox_unread");
          if (!disposed && !pending) {
            onUnread(new Map(rows.map(({ tabKey, count }) => [tabKey, count])));
          }
        } catch (error) {
          if (!disposed) console.warn("Could not read mailbox counts", error);
        }
      }
    } finally {
      inFlight = false;
    }
  };

  const subscription = listen("mailbox://changed", () => void refresh());
  void subscription.then(refresh).catch((error) => {
    if (!disposed) console.warn("Could not subscribe to mailbox changes", error);
  });
  return () => {
    disposed = true;
    void subscription.then((unlisten) => unlisten(), () => {});
  };
}
