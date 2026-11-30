import { invoke } from "@tauri-apps/api/core";
import { Match, Show, Switch, createEffect, createSignal, onCleanup } from "solid-js";
import { t } from "../i18n";
import { loadMediaUrl, mediaOf } from "../lib/media-file";
import { pushToast } from "../lib/toasts";
import { Button } from "./ui/Button";
import "./FileMediaTab.css";

export const fileMediaType = (path: string) => mediaOf(path)?.type;

type Preview = { kind: "loading" } | { kind: "ready"; url: string } | { kind: "failed"; message?: string };

const MIN_ZOOM = 25;
const MAX_ZOOM = 400;
const ZOOM_STEP = 25;

/** A read-only image or PDF. Each mount owns and releases its own object URL. */
export function FileMediaTab(props: { taskId: string; path: string; mime: string }) {
  const name = () => props.path.replaceAll("\\", "/").split("/").at(-1) || props.path;
  const pdf = () => props.mime === "application/pdf";
  const pdfFallback = () => pdf() && !navigator.pdfViewerEnabled;
  const [preview, setPreview] = createSignal<Preview>({ kind: "loading" });
  const [attempt, setAttempt] = createSignal(0);
  const [zoom, setZoom] = createSignal<number | "fit">("fit");
  const [naturalWidth, setNaturalWidth] = createSignal(0);
  const percent = () => { const value = zoom(); return value === "fit" ? 100 : value; };

  createEffect(() => {
    attempt();
    if (pdfFallback()) return;
    const id = props.taskId;
    const path = props.path;
    let released = false;
    let url: string | undefined;
    setPreview({ kind: "loading" });
    setNaturalWidth(0);
    onCleanup(() => {
      released = true;
      if (url) URL.revokeObjectURL(url);
    });
    void loadMediaUrl(id, path).then(
      (loaded) => {
        if (released) URL.revokeObjectURL(loaded);
        else {
          url = loaded;
          setPreview({ kind: "ready", url });
        }
      },
      (failure: unknown) => {
        if (!released) setPreview({ kind: "failed", message: String(failure) });
      },
    );
  });

  const openOutside = () => void invoke<void>("task_open_in_editor", {
    id: props.taskId, path: props.path, editor: null, line: null,
  }).catch((failure: unknown) => pushToast({ tone: "error", title: t("files.openFailed"), message: String(failure) }));

  const outsideButton = () => <Button size="sm" onClick={openOutside}>{t("media.openOutside")}</Button>;
  const failed = () => { const current = preview(); return current.kind === "failed" ? current : undefined; };
  const url = () => { const current = preview(); return current.kind === "ready" ? current.url : undefined; };
  const changeZoom = (delta: number) => setZoom(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, percent() + delta)));

  return (
    <div class="file-media">
      <Switch>
        <Match when={pdfFallback()}>
          <div class="tab-surface-placeholder" role="status">
            <strong>{name()}</strong>
            <span>{t("media.pdfUnsupported")}</span>
            {outsideButton()}
          </div>
        </Match>
        <Match when={failed()}>
          {(failure) => (
            <div class="tab-surface-placeholder" role="alert">
              <strong>{name()}</strong>
              <span>{t("media.openFailed")}</span>
              <Show when={failure().message}>{(message) => <code>{message()}</code>}</Show>
              <div class="file-media-actions">
                <Button size="sm" onClick={() => setAttempt((value) => value + 1)}>{t("editor.retry")}</Button>
                <Show when={pdf()}>{outsideButton()}</Show>
              </div>
            </div>
          )}
        </Match>
        <Match when={url()}>
          {(source) => (
            <Show when={pdf()} fallback={
              <>
                <div class="file-media-bar" role="group" aria-label={t("media.zoom")}>
                  <Button size="sm" aria-pressed={zoom() === "fit"} onClick={() => setZoom("fit")}>{t("media.fit")}</Button>
                  <Button size="sm" aria-pressed={zoom() === 100} onClick={() => setZoom(100)}>100%</Button>
                  <Button size="sm" aria-label={t("media.zoomOut")} disabled={zoom() === MIN_ZOOM} onClick={() => changeZoom(-ZOOM_STEP)}>−</Button>
                  <Button size="sm" aria-label={t("media.zoomIn")} disabled={zoom() === MAX_ZOOM} onClick={() => changeZoom(ZOOM_STEP)}>+</Button>
                  <output>{zoom() === "fit" ? "" : `${percent()}%`}</output>
                </div>
                <div class="file-media-stage" classList={{ "file-media-stage-fit": zoom() === "fit" }}>
                  <img src={source()} alt={name()} classList={{ "file-media-fit": zoom() === "fit" }}
                    style={{ width: zoom() !== "fit" && naturalWidth() ? `${naturalWidth() * percent() / 100}px` : undefined }}
                    onLoad={(event) => setNaturalWidth(event.currentTarget.naturalWidth)}
                    onError={() => setPreview({ kind: "failed" })} />
                </div>
              </>
            }>
              <div class="file-media-bar">{outsideButton()}</div>
              <iframe class="file-media-pdf" src={source()} title={name()} onError={() => setPreview({ kind: "failed" })} />
            </Show>
          )}
        </Match>
        <Match when={preview().kind === "loading"}>
          <div class="tab-surface-placeholder" role="status" aria-busy="true" />
        </Match>
      </Switch>
    </div>
  );
}
