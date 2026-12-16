import { Show, createEffect, createSignal, on } from "solid-js";
import { faviconUrl, pageOf } from "../lib/browser-view";
import { Icon } from "./Icon";

/** The page's site icon on its tab, or the globe until the icon loads or when it cannot. */
export function BrowserFavicon(props: { tabId: string; target?: string | null }) {
  const icon = () => faviconUrl(pageOf(props.tabId)?.url ?? props.target ?? undefined);
  const [failed, setFailed] = createSignal(false);
  createEffect(on(icon, () => setFailed(false)));
  return (
    <Show when={!failed() && icon()} fallback={<Icon name="globe" class="icon-sm" />}>
      {(src) => <img class="icon-sm tab-favicon" src={src()} alt="" referrerpolicy="no-referrer" onError={() => setFailed(true)} />}
    </Show>
  );
}
