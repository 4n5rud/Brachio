import { Show, createEffect, createResource, createSignal, on, onCleanup, onMount } from "solid-js";
import { t, type MessageKey } from "../i18n";
import {
  browserErrorKey, browserSupport, dismissRefusal, goTo, listenToViews, normalizeAddress, pageOf, placeView, presetBounds, refusalOf,
  releaseLater, hideView, showView, stepView, viewGeneration, type SizePreset, type ViewBounds,
} from "../lib/browser-view";
import { openOverlays, overlayCovers } from "../lib/native-overlay";
import { openExternalLink } from "../lib/pr-status";
import { visibleInterval } from "../lib/visible-interval";
import type { TabSurfaceProps } from "./TabSurface";
import { Button } from "./ui/Button";
import { IconButton } from "./ui/IconButton";
import { Notice } from "./ui/Notice";
import { SegmentedControl } from "./ui/SegmentedControl";
import "./BrowserTab.css";

/** What a browser tab keeps while its view is released. */
interface SavedPage {
  url: string;
  preset: SizePreset;
}

const isSavedPage = (value: unknown): value is SavedPage =>
  typeof value === "object" && value !== null && typeof (value as SavedPage).url === "string";

/** How often the tab checks that its area has not moved, which a resize observer does not see. */
const PLACE_CHECK_MS = 500;

/** `url` when it is an http or https address, which the system browser may be asked to open. */
const webAddress = (url: string | undefined) => (url && /^https?:\/\//i.test(url) ? url : undefined);

const sameBounds =(a: ViewBounds | undefined, b: ViewBounds) =>
  a !== undefined && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/**
 * A web page in a task tab. The page is a native view that the app places over this tab's area,
 * so this component only draws the address bar and keeps the view on the area: it moves the view
 * when the area moves, and hides it while a menu or dialog covers it or the tab is not shown.
 */
export function BrowserTab(props: TabSurfaceProps) {
  const saved = isSavedPage(props.state) ? props.state : undefined;
  const start = saved?.url ?? props.tab.target ?? "";
  const [support] = createResource(browserSupport);
  const [preset, setPreset] = createSignal<SizePreset>(saved?.preset ?? "desktop");
  const [address, setAddress] = createSignal(pageOf(props.tab.id)?.url ?? start);
  const [failure, setFailure] = createSignal<MessageKey>();
  const page = () => pageOf(props.tab.id);
  const current = () => page()?.url ?? start;
  let field!: HTMLInputElement;
  let area!: HTMLDivElement;
  void listenToViews();

  createEffect(on(() => page()?.url, (url) => {
    if (!url) return;
    if (document.activeElement !== field) setAddress(url);
    props.saveState({ url, preset: preset() } satisfies SavedPage);
  }));
  createEffect(on(preset, (value) => props.saveState({ url: current(), preset: value } satisfies SavedPage), { defer: true }));

  // What was last sent, so an unchanged area costs no call.
  let sent: { bounds: ViewBounds; shown: boolean; generation: number } | undefined;
  let frame = 0;
  const place = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (!support()?.available || !area) return;
      const rect = area.getBoundingClientRect();
      const box = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
      const shown = rect.width >= 1 && rect.height >= 1 && !overlayCovers(box);
      const bounds = presetBounds({ x: rect.left, y: rect.top, width: rect.width, height: rect.height }, preset());
      const generation = viewGeneration();
      if (sent && sent.shown === shown && sent.generation === generation && (!shown || sameBounds(sent.bounds, bounds))) return;
      const created = sent !== undefined && sent.generation === generation;
      const wasShown = sent?.shown === true;
      sent = { bounds, shown, generation };
      const call = !shown ? hideView(props.tab.id)
        : created && wasShown ? placeView(props.tab.id, bounds)
          : showView(props.taskId, props.tab.id, current(), bounds);
      call.then(() => setFailure(undefined), (error: unknown) => {
        sent = undefined;
        setFailure(browserErrorKey(error));
      });
    });
  };

  onMount(() => {
    const observer = new ResizeObserver(place);
    observer.observe(area);
    window.addEventListener("resize", place);
    onCleanup(() => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    });
    onCleanup(visibleInterval(place, PLACE_CHECK_MS));
  });
  createEffect(() => {
    openOverlays();
    preset();
    viewGeneration();
    if (support()?.available) place();
  });
  onCleanup(() => {
    cancelAnimationFrame(frame);
    if (support()?.available) releaseLater(props.tab.id);
  });

  const open = (event: SubmitEvent) => {
    event.preventDefault();
    const url = normalizeAddress(address());
    if (!url) {
      setFailure("browser.badAddress");
      return;
    }
    setAddress(url);
    field.blur();
    goTo(props.tab.id, url).then(() => setFailure(undefined), (error: unknown) => setFailure(browserErrorKey(error)));
  };
  const step = (which: "back" | "forward" | "reload") =>
    void stepView(props.tab.id, which).catch((error: unknown) => setFailure(browserErrorKey(error)));
  const openOutside = (url: string) => void openExternalLink(url).catch(() => setFailure("browser.openOutsideFailed"));

  return (
    <div class="browser-tab">
      <form class="browser-bar" onSubmit={open}>
        <IconButton icon="arrowLeft" size="sm" label={t("browser.back")} disabled={!support()?.available}
          onClick={() => step("back")} />
        <IconButton icon="arrowRight" size="sm" label={t("browser.forward")} disabled={!support()?.available}
          onClick={() => step("forward")} />
        <IconButton icon="refresh" size="sm" label={t("browser.reload")} busy={page()?.loading === true}
          disabled={!support()?.available} onClick={() => step("reload")} />
        <input ref={field} class="browser-address" type="text" spellcheck={false} autocomplete="off"
          aria-label={t("browser.address")} value={address()} disabled={!support()?.available}
          onInput={(event) => setAddress(event.currentTarget.value)}
          onFocus={(event) => event.currentTarget.select()}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            setAddress(current());
            field.blur();
          }} />
        <SegmentedControl label={t("browser.size")} value={preset()} onChange={setPreset} options={[
          { value: "desktop", label: t("browser.desktop"), icon: "monitor" },
          { value: "tablet", label: t("browser.tablet"), icon: "tablet" },
          { value: "phone", label: t("browser.phone"), icon: "phone" },
        ]} />
        <IconButton icon="external" size="sm" label={t("browser.openOutside")} onClick={() => openOutside(current())} />
      </form>
      <Show when={refusalOf(props.tab.id)}>
        {(refusal) => (
          <Notice tone="info" lead={t(`browser.refused.${refusal().reason}`)}
            actions={<>
              <Show when={webAddress(refusal().url)}>
                {(url) => (
                  <Button size="sm" onClick={() => openOutside(url())}>
                    {t("browser.openOutside")}
                  </Button>
                )}
              </Show>
              <Button size="sm" variant="ghost" onClick={() => dismissRefusal(props.tab.id)}>{t("approval.dismiss")}</Button>
            </>}>
            <Show when={refusal().url}>{(url) => <code class="browser-refused-url">{url()}</code>}</Show>
          </Notice>
        )}
      </Show>
      <Show when={failure()}>{(key) => <Notice tone="error" lead={t(key())} />}</Show>
      <div ref={area} class="browser-page" data-preset={preset()}>
        <Show when={support() && !support()?.available}>
          <div class="tab-surface-placeholder" role="status">
            <strong>{t("browser.unavailable")}</strong>
            <span>{t("browser.unavailableNote")}</span>
          </div>
        </Show>
      </div>
    </div>
  );
}
