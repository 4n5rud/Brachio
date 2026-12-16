import { createSignal } from "solid-js";
import { browserSupport } from "./browser-view";
import { requestContentTab } from "./tab-request";
import { registeredPorts, validPort } from "./task-ports";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]);

/** The port of a link that points at this machine, or undefined for any other link. */
export function localhostPort(link: string): number | undefined {
  try {
    const url = new URL(link);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (!LOOPBACK.has(url.hostname)) return undefined;
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    return validPort(port) ? port : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The link rewritten to 127.0.0.1, so Brachio and the registered ports agree on one host. The
 * browser tab never opens `localhost`, where the app's own pages live.
 */
export function loopbackUrl(link: string): string {
  const url = new URL(link);
  url.hostname = "127.0.0.1";
  return url.toString();
}

/** The page of the task's first registered port, which a new browser tab offers first. */
export async function firstLocalPage(taskId: string): Promise<string | undefined> {
  const [first] = await registeredPorts(taskId);
  return first && `${first.secure ? "https" : "http"}://127.0.0.1:${first.port}/`;
}

export interface PreviewTarget {
  taskId: string;
  /** Loopback address with the port from the terminal link. */
  url: string;
  port: number;
}

const [preview, setPreview] = createSignal<PreviewTarget>();
export const localPreview = preview;
export const closePreview = () => setPreview(undefined);

/**
 * Opens a terminal link to one of the task's registered ports inside Brachio: in a browser tab
 * when this build has browser tabs, otherwise in the preview dialog. Returns false for any other
 * link, so the caller opens it in the system browser.
 */
export async function openLocalLink(taskId: string, link: string): Promise<boolean> {
  const port = localhostPort(link);
  if (port === undefined) return false;
  const [known, support] = await Promise.all([registeredPorts(taskId), browserSupport()]);
  if (!known.some((entry) => entry.port === port)) return false;
  const url = loopbackUrl(link);
  if (support.available) requestContentTab({ taskId, kind: "browser", target: url });
  else setPreview({ taskId, url, port });
  return true;
}
