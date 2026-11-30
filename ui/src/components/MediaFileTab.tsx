import { Show, createSignal, onCleanup, onMount } from "solid-js";
import { t } from "../i18n";
import { openInDefaultApp } from "../lib/editor";
import { loadMediaUrl, type MediaKind } from "../lib/media-file";
import { Button } from "./ui/Button";

const MIN_ZOOM = 25;
const MAX_ZOOM = 400;
const ZOOM_STEP = 25;

export function MediaFileTab(props: { taskId: string; path: string; kind: MediaKind }) {
  const [url, setUrl] = createSignal<string>();
  const [failure, setFailure] = createSignal<string>();
  const [zoom, setZoom] = createSignal<number>();
  const [naturalWidth, setNaturalWidth] = createSignal(0);
  const inlinePdf = props.kind === "pdf" && navigator.pdfViewerEnabled === true;
  let disposed = false;
  let picture: HTMLImageElement | undefined;

  onMount(() => {
    if (props.kind === "pdf" && !inlinePdf) return;
    void loadMediaUrl(props.taskId, props.path).then((loaded) => {
      if (disposed) URL.revokeObjectURL(loaded);
      else setUrl(loaded);
    }).catch((error: unknown) => {
      if (!disposed) setFailure(String(error));
    });
  });
  onCleanup(() => {
    disposed = true;
    const loaded = url();
    if (loaded) URL.revokeObjectURL(loaded);
  });

  const actualZoom = () => zoom() ?? (picture && naturalWidth() ? picture.clientWidth / naturalWidth() * 100 : 100);
  const changeZoom = (step: number) => {
    const current = actualZoom();
    if (step < 0 && current <= MIN_ZOOM || step > 0 && current >= MAX_ZOOM) return;
    setZoom(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(current + step))));
  };
  const openOutside = () => void openInDefaultApp(props.taskId, props.path);
  const name = () => props.path.split(/[\\/]/).pop() ?? props.path;

  return (
    <div class="file-tab">
      <Show when={failure()} fallback={
        <Show when={props.kind !== "pdf" || inlinePdf}
          fallback={<div class="tab-surface-placeholder" role="status">
            <strong>{name()}</strong>
            <span>{t("media.pdfOutside")}</span>
          </div>}>
          <Show when={url()} fallback={<div class="tab-surface-placeholder" role="status" aria-busy="true" />}>
            {(source) => props.kind === "pdf"
              ? <iframe class="media-pdf" src={source()} title={name()} />
              : <div class="media-image-stage">
                <img
                  ref={picture}
                  src={source()}
                  alt={name()}
                  classList={{ "media-image-fit": zoom() === undefined }}
                  style={{ width: zoom() === undefined ? undefined : `${naturalWidth() * (zoom() ?? 100) / 100}px` }}
                  onLoad={(event) => setNaturalWidth(event.currentTarget.naturalWidth)}
                  onError={() => setFailure(t("media.invalidImage"))}
                />
              </div>}
          </Show>
        </Show>
      }>
        {(message) => (
          <div class="tab-surface-placeholder" role="alert">
            <strong>{name()}</strong>
            <span>{t("editor.openFailed")}</span>
            <code>{message()}</code>
          </div>
        )}
      </Show>
      <div class="file-tab-bar media-tab-bar">
        <span class="file-tab-path" title={props.path}>{props.path}</span>
        <Show when={props.kind === "image" && naturalWidth() > 0 && !failure()}>
          <div class="media-zoom" role="group" aria-label={t("media.zoom")}>
            <Button size="sm" variant="ghost" aria-pressed={zoom() === undefined} onClick={() => setZoom(undefined)}>{t("media.fit")}</Button>
            <Button size="sm" variant="ghost" aria-pressed={zoom() === 100} onClick={() => setZoom(100)}>100%</Button>
            <Button size="sm" variant="ghost" aria-label={t("media.zoomOut")} disabled={zoom() === MIN_ZOOM}
              onClick={() => changeZoom(-ZOOM_STEP)}>−</Button>
            <Button size="sm" variant="ghost" aria-label={t("media.zoomIn")} disabled={zoom() === MAX_ZOOM}
              onClick={() => changeZoom(ZOOM_STEP)}>+</Button>
          </div>
        </Show>
        <Button size="sm" variant="ghost" onClick={openOutside}>{t("media.openOutside")}</Button>
      </div>
    </div>
  );
}
