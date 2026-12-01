import { invoke } from "@tauri-apps/api/core";
import { For, Show, createEffect, createMemo, createResource, createSignal, onCleanup } from "solid-js";
import { Dynamic } from "solid-js/web";
import { t } from "../i18n";
import { loadMediaUrl, mediaOf } from "../lib/media-file";
import { noteTarget, parseMarkdown, remoteImage, safeLink, type Block, type Inline, type TaskMarker } from "../lib/markdown-blocks";
import { noteBacklinks, noteIndexChange, noteMatches, requestNewNote } from "../lib/notes";
import { visibleInterval } from "../lib/visible-interval";
import { listTaskFiles } from "../lib/workspace";
import { requestContentTab } from "../lib/tab-request";
import { pushToast } from "../lib/toasts";
import { Dialog } from "./ui/Dialog";
import { Button } from "./ui/Button";

function labelOf(parts: Inline[]): string {
  return parts.map((part) => "children" in part ? labelOf(part.children) : "text" in part ? part.text : part.kind === "wiki" ? part.name : part.alt).join("");
}

export function MarkdownPreview(props: {
  taskId: string; path: string; source: string; onToggle?: (marker: TaskMarker) => void;
}) {
  const blocks = createMemo(() => parseMarkdown(props.source));
  const headings = createMemo(() => blocks().flatMap((block, index) =>
    block.kind === "heading" ? [{ index, label: labelOf(block.children) }] : []));
  const [remote, setRemote] = createSignal(false);
  const [wikiChoice, setWikiChoice] = createSignal<{ name: string; matches: string[] }>();
  const [backlinksOpen, setBacklinksOpen] = createSignal(false);
  const [backlinks, { refetch: refreshBacklinks }] = createResource(backlinksOpen, async () => {
    try { return await noteBacklinks(props.taskId, props.path); }
    catch { return null; }
  });
  createEffect(() => {
    if (noteIndexChange()?.taskId === props.taskId && backlinksOpen()) void refreshBacklinks();
  });
  createEffect(() => {
    if (backlinksOpen()) onCleanup(visibleInterval(() => {
      if (!backlinks.loading) void refreshBacklinks();
    }, 15_000));
  });
  let wikiRequest = 0;
  const cache = new Map<string, Promise<string | undefined>>();
  let disposed = false;
  let preview!: HTMLDivElement;
  onCleanup(() => {
    disposed = true;
    for (const pending of cache.values()) void pending.then((url) => { if (url) URL.revokeObjectURL(url); });
  });
  const localImage = (target: string) => {
    if (disposed) return Promise.resolve(undefined);
    const existing = cache.get(target);
    if (existing) return existing;
    if (cache.size >= 12) return Promise.resolve(undefined);
    const loading = loadMediaUrl(props.taskId, target).catch(() => undefined);
    cache.set(target, loading);
    return loading;
  };

  const openLink = (url: string) => {
    if (safeLink(url)) {
      void invoke("open_note_link", { url }).catch((error: unknown) => pushToast({ tone: "error", message: String(error) }));
      return;
    }
    const target = noteTarget(props.path, url);
    if (target) requestContentTab({ taskId: props.taskId, kind: "file", target });
  };
  const openFile = (target: string) => requestContentTab({ taskId: props.taskId, kind: "file", target });
  const openWiki = async (name: string) => {
    const revision = ++wikiRequest;
    try {
      const matches = noteMatches(await listTaskFiles(props.taskId), name);
      if (disposed || revision !== wikiRequest) return;
      if (matches.length === 1) openFile(matches[0]!);
      else setWikiChoice({ name, matches });
    } catch (error) {
      if (!disposed && revision === wikiRequest) pushToast({ tone: "error", message: String(error) });
    }
  };
  const createLinkedNote = (name: string) => {
    const target = noteTarget(props.path, name);
    if (!target) return;
    const slash = target.lastIndexOf("/");
    requestNewNote({ taskId: props.taskId, folder: slash < 0 ? "" : target.slice(0, slash), initial: target.slice(slash + 1) });
    setWikiChoice(undefined);
  };

  const inline = (node: Inline) => {
    switch (node.kind) {
      case "text": return node.text;
      case "code": return <code>{node.text}</code>;
      case "strong": return <strong><For each={node.children}>{inline}</For></strong>;
      case "em": return <em><For each={node.children}>{inline}</For></em>;
      case "link": {
        const allowed = safeLink(node.href) || !!noteTarget(props.path, node.href);
        return allowed
          ? <button type="button" class="markdown-link" onClick={() => openLink(node.href)}><For each={node.children}>{inline}</For></button>
          : <span><For each={node.children}>{inline}</For></span>;
      }
      case "wiki":
        return <button type="button" class="markdown-link" onClick={() => void openWiki(node.name)}>{node.name}</button>;
      case "image": {
        if (remoteImage(node.src)) {
          return <Show when={remote()} fallback={<span>{node.alt || node.src}</span>}>
            <img src={node.src} alt={node.alt} loading="lazy" referrerpolicy="no-referrer" />
          </Show>;
        }
        const target = noteTarget(props.path, node.src);
        if (!target || mediaOf(target)?.kind !== "image") return <span>{node.alt}</span>;
        const [url] = createResource(() => target, localImage);
        return <Show when={url()} fallback={<span>{node.alt}</span>}>
          {(source) => <img src={source()} alt={node.alt} loading="lazy" />}
        </Show>;
      }
    }
  };
  const render = (block: Block) => {
    switch (block.kind) {
      case "heading": return <Dynamic component={`h${block.level}`}><For each={block.children}>{inline}</For></Dynamic>;
      case "paragraph": return <p><For each={block.children}>{inline}</For></p>;
      case "code": return <pre><code>{block.text}</code></pre>;
      case "quote": return <blockquote><For each={block.children}>{inline}</For></blockquote>;
      case "rule": return <hr />;
      case "frontMatter": return <details><summary>{t("markdown.frontMatter")}</summary><pre>{block.text}</pre></details>;
      case "list": return <Dynamic component={block.ordered ? "ol" : "ul"}>
        <For each={block.items}>{(item, index) => {
          const marker = block.tasks[index()];
          return <li>
            <Show when={marker}>
              {(task) => <input type="checkbox" checked={task().checked} disabled={!props.onToggle}
                aria-label={labelOf(item)} onChange={() => props.onToggle?.(task())} />}
            </Show>
            <For each={item}>{inline}</For>
          </li>;
        }}</For>
      </Dynamic>;
      case "table": return <table>
        <thead><tr><For each={block.header}>{(cell) => <th scope="col"><For each={cell}>{inline}</For></th>}</For></tr></thead>
        <tbody><For each={block.rows}>{(row) => <tr><For each={row}>{(cell) => <td><For each={cell}>{inline}</For></td>}</For></tr>}</For></tbody>
      </table>;
    }
  };
  return <section class="markdown-preview" aria-label={t("markdown.preview")}>
    <header class="markdown-preview-tools">
      <Show when={headings().length}>
        <details>
          <summary>{t("markdown.outline")}</summary>
          <For each={headings()}>{(heading) =>
            <button type="button" class="markdown-link" onClick={() => preview.children[heading.index]?.scrollIntoView({ block: "start" })}>
              {heading.label}
            </button>
          }</For>
        </details>
      </Show>
      <Show when={!remote() && /!\[[^\]]*\]\(https:\/\//i.test(props.source)}>
        <Button size="sm" variant="ghost" onClick={() => setRemote(true)}>{t("markdown.loadImages")}</Button>
      </Show>
    </header>
    <details class="markdown-backlinks" onToggle={(event) => setBacklinksOpen(event.currentTarget.open)}>
      <summary>{t("markdown.backlinks")}</summary>
      <Show when={backlinks.loading}><span role="status">{t("markdown.loadingLinks")}</span></Show>
      <Show when={backlinks() === null}><span role="alert">{t("markdown.linkReadFailed")}</span></Show>
      <For each={backlinks()?.paths ?? []} fallback={!backlinks.loading && backlinks()?.paths.length === 0 && backlinks()?.skipped === 0 && <span>{t("markdown.noBacklinks")}</span>}>
        {(target) => <button type="button" class="markdown-link" onClick={() => openFile(target)}>{target}</button>}
      </For>
      <Show when={backlinks()?.skipped}>
        <span role="status">{t("markdown.backlinksPartial").replace("{count}", String(backlinks()?.skipped ?? 0))}</span>
      </Show>
    </details>
    <div class="markdown-rendered" ref={preview}>
      <For each={blocks()}>{(block) => <div class="markdown-block">{render(block)}</div>}</For>
    </div>
    <Show when={wikiChoice()}>
      {(choice) => <Dialog title={choice().name} size="confirm" onClose={() => setWikiChoice(undefined)}
        footer={<Button size="sm" onClick={() => setWikiChoice(undefined)}>{t("workspace.close")}</Button>}>
        <For each={choice().matches} fallback={
          <Button size="sm" disabled={!noteTarget(props.path, choice().name)}
            onClick={() => createLinkedNote(choice().name)}>{t("markdown.newNote")}</Button>
        }>
          {(target) => <div><button type="button" class="markdown-link" onClick={() => {
            setWikiChoice(undefined);
            openFile(target);
          }}>{target}</button></div>}
        </For>
      </Dialog>}
    </Show>
  </section>;
}
