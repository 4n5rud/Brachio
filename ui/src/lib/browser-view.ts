import { createSignal } from "solid-js";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** Whether this build and system can show a browser tab, and whether its storage lasts between runs. */
export interface BrowserSupport {
  available: boolean;
  persistent: boolean;
}

/** A rectangle in the window's logical pixels, where the page's native view goes. */
export interface ViewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type SizePreset = "desktop" | "tablet" | "phone";

/** The viewport of each narrow preset; `desktop` fills the tab. */
export const PRESET_SIZES: Readonly<Record<Exclude<SizePreset, "desktop">, { width: number; height: number }>> = {
  tablet: { width: 768, height: 1024 },
  phone: { width: 390, height: 844 },
};

/** A hidden page closes its view after this long and opens again at its address when shown. */
export const RELEASE_AFTER_MS = 5 * 60_000;

/** Where the page goes inside the tab area: the whole area, or a preset's size centered at the top. */
export function presetBounds(area: ViewBounds, preset: SizePreset): ViewBounds {
  if (preset === "desktop") return area;
  const size = PRESET_SIZES[preset];
  const width = Math.min(area.width, size.width);
  const height = Math.min(area.height, size.height);
  return { x: area.x + Math.round((area.width - width) / 2), y: area.y, width, height };
}

const LOCAL_HOST = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)(:\d+)?([/?#]|$)/i;

/**
 * The address typed into the address bar as the tab opens it: `https://` is added when no scheme
 * is given (`http://` for this machine), and `localhost` becomes `127.0.0.1`, because the app's
 * own pages live on `localhost` and the tab never opens them. Undefined for anything that is not
 * an http or https address.
 */
export function normalizeAddress(text: string): string | undefined {
  const typed = text.trim();
  if (!typed || /\s/.test(typed)) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(typed) && !/^[^/:]+:\d+([/?#]|$)/.test(typed)
    ? typed
    : `${LOCAL_HOST.test(typed) ? "http" : "https"}://${typed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return undefined;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname || url.username || url.password) return undefined;
  if (url.hostname.endsWith(".localhost")) return undefined;
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url.toString();
}

/** The site's icon for the tab strip. Only `https` icons load; others keep the globe. */
export function faviconUrl(page: string | undefined): string | undefined {
  if (!page) return undefined;
  try {
    const url = new URL(page);
    return url.protocol === "https:" ? `${url.origin}/favicon.ico` : undefined;
  } catch {
    return undefined;
  }
}

/** What the page of a tab last reported. */
export interface PageState {
  url?: string;
  title?: string;
  loading?: boolean;
}

/** Something the page asked for and the tab refused. */
export interface Refusal {
  reason: "address" | "download" | "permission" | "window";
  url?: string;
}

const [pages, setPages] = createSignal<ReadonlyMap<string, PageState>>(new Map());
const [refusals, setRefusals] = createSignal<ReadonlyMap<string, Refusal>>(new Map());
/** Goes up when browsing data is cleared, which closes every view; shown tabs open theirs again. */
const [generation, setGeneration] = createSignal(0);

export const pageOf = (tabId: string): PageState | undefined => pages().get(tabId);
export const refusalOf = (tabId: string): Refusal | undefined => refusals().get(tabId);
export const viewGeneration = generation;

export const dismissRefusal = (tabId: string) => setRefusals((current) => {
  if (!current.has(tabId)) return current;
  const next = new Map(current);
  next.delete(tabId);
  return next;
});

/** Applies a `browser-page` event: an address and loading state, or a title. */
export function notePage(event: PageState & { tabId: string }): void {
  const { tabId, ...change } = event;
  setPages((current) => {
    const next = new Map(current);
    const before = current.get(tabId) ?? {};
    // A new address belongs to a new document, whose title arrives on its own.
    const title = change.url !== undefined && change.url !== before.url && change.title === undefined ? undefined : before.title;
    next.set(tabId, { ...before, title, ...Object.fromEntries(Object.entries(change).filter(([, value]) => value !== undefined)) });
    return next;
  });
}

export function noteRefusal(event: Refusal & { tabId: string }): void {
  const { tabId, ...refusal } = event;
  setRefusals((current) => new Map(current).set(tabId, refusal));
}

const inApp = () => "__TAURI_INTERNALS__" in window;

let listening: Promise<void> | undefined;
/** Starts listening to the views' reports, once. */
export function listenToViews(): Promise<void> {
  if (!inApp()) return Promise.resolve();
  listening ??= Promise.all([
    listen<PageState & { tabId: string }>("browser-page", (event) => notePage(event.payload)),
    listen<Refusal & { tabId: string }>("browser-refused", (event) => noteRefusal(event.payload)),
  ]).then(() => undefined);
  return listening;
}

let support: Promise<BrowserSupport> | undefined;
export function browserSupport(): Promise<BrowserSupport> {
  if (!inApp()) return Promise.resolve({ available: false, persistent: false });
  support ??= invoke<BrowserSupport>("browser_support").catch(() => ({ available: false, persistent: false }));
  return support;
}

/** Why a browser command failed, as the app answers it. */
export type BrowserErrorCode = "unavailable" | "refused" | "not_open" | "failed";
const ERROR_CODES: ReadonlySet<unknown> = new Set<BrowserErrorCode>(["unavailable", "refused", "not_open", "failed"]);

/** The message for a failed browser command. Anything that is not one of the app's codes reads as `failed`. */
export function browserErrorKey(error: unknown): `browser.error.${BrowserErrorCode}` {
  return `browser.error.${ERROR_CODES.has(error) ? error as BrowserErrorCode : "failed"}`;
}

let leftovers: Promise<void> | undefined;
/**
 * Closes the views a reload of the interface left behind, once per start of the interface. Every
 * view opens only after this, so a reload never leaves a page over the interface.
 */
function closeLeftoverViews(): Promise<void> {
  leftovers ??= invoke<void>("browser_close_all").catch(() => {});
  return leftovers;
}

const releaseTimers = new Map<string, ReturnType<typeof setTimeout>>();

const cancelRelease = (tabId: string) => {
  clearTimeout(releaseTimers.get(tabId));
  releaseTimers.delete(tabId);
};

/** The task of each tab whose view was opened and not closed since. */
const viewTasks = new Map<string, string>();

export async function showView(taskId: string, tabId: string, url: string, bounds: ViewBounds): Promise<void> {
  cancelRelease(tabId);
  viewTasks.set(tabId, taskId);
  await closeLeftoverViews();
  return invoke("browser_show", { taskId, tabId, url, bounds });
}

export const placeView = (tabId: string, bounds: ViewBounds) => invoke<void>("browser_place", { tabId, bounds });

export const hideView = (tabId: string) => invoke<void>("browser_hide", { tabId });

export const goTo = (tabId: string, url: string) => invoke<void>("browser_go", { tabId, url });

export const stepView = (tabId: string, step: "back" | "forward" | "reload") => invoke<void>("browser_step", { tabId, step });

/** Closes the view now. The tab keeps its address and opens it again when shown. */
export function closeView(tabId: string): void {
  cancelRelease(tabId);
  viewTasks.delete(tabId);
  if (inApp()) void invoke("browser_close", { tabId }).catch(() => {});
}

/** Closes every view of a task now, for a task that left the window. */
export function closeTaskViews(taskId: string): void {
  for (const [tabId, owner] of [...viewTasks]) if (owner === taskId) closeView(tabId);
}

/** Hides the view and closes it if it stays hidden for `RELEASE_AFTER_MS`. */
export function releaseLater(tabId: string): void {
  cancelRelease(tabId);
  if (!inApp()) return;
  void hideView(tabId).catch(() => {});
  releaseTimers.set(tabId, setTimeout(() => closeView(tabId), RELEASE_AFTER_MS));
}

/** Closes a tab's view for good, forgetting what its page reported. */
export function forgetView(tabId: string): void {
  closeView(tabId);
  dismissRefusal(tabId);
  setPages((current) => {
    if (!current.has(tabId)) return current;
    const next = new Map(current);
    next.delete(tabId);
    return next;
  });
}

/** Deletes every project's browsing data. Every view closes; shown tabs open their page again. */
export async function clearBrowsingData(): Promise<void> {
  await invoke("browser_clear_data");
  setGeneration((value) => value + 1);
}
