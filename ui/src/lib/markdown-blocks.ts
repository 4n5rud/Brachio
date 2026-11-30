/**
 * A small Markdown reader that produces a tree, never HTML, so nothing in a file can add markup or
 * script to the page. Raw HTML in the source stays visible text.
 */
export type Inline =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong"; children: Inline[] }
  | { kind: "em"; children: Inline[] }
  | { kind: "link"; href: string; children: Inline[] }
  | { kind: "image"; src: string; alt: string }
  | { kind: "wiki"; name: string };

export interface TaskMarker { offset: number; checked: boolean }

export type Block =
  | { kind: "heading"; level: number; children: Inline[] }
  | { kind: "paragraph"; children: Inline[] }
  | { kind: "code"; text: string }
  | { kind: "list"; ordered: boolean; items: Inline[][]; tasks: (TaskMarker | undefined)[] }
  | { kind: "quote"; children: Inline[] }
  | { kind: "rule" }
  | { kind: "frontMatter"; text: string }
  | { kind: "table"; header: Inline[][]; rows: Inline[][][] };

/** Only web and mail links may be opened. */
export const safeLink = (href: string): boolean => /^(https?:\/\/|mailto:)/i.test(href.trim());
/** Only https images may be fetched, and only after a click. */
export const remoteImage = (src: string): boolean => /^https:\/\//i.test(src.trim());

const INLINE = /(`[^`\n]+`)|(!\[([^\]\n]*)\]\(([^)\s]+)[^)]*\))|(\[([^\]\n]+)\]\(([^)\s]+)[^)]*\))|(\*\*([^*\n]+)\*\*)|(\*([^*\n]+)\*)|(\[\[([^\]\n]+)\]\])/g;

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const at = match.index ?? 0;
    if (at > last) out.push({ kind: "text", text: text.slice(last, at) });
    if (match[1]) out.push({ kind: "code", text: match[1].slice(1, -1) });
    else if (match[2]) out.push({ kind: "image", alt: match[3] ?? "", src: match[4] ?? "" });
    else if (match[5]) out.push({ kind: "link", href: match[7] ?? "", children: parseInline(match[6] ?? "") });
    else if (match[8]) out.push({ kind: "strong", children: parseInline(match[9] ?? "") });
    else if (match[12]) out.push({ kind: "wiki", name: (match[13] ?? "").trim() });
    else out.push({ kind: "em", children: parseInline(match[11] ?? "") });
    last = at + match[0].length;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out;
}

const BULLET = /^\s*([-*+]|\d+[.)])\s+(.*)$/;

/** Resolves a relative note URL without allowing it to leave the task. */
export function noteTarget(note: string, href: string): string | undefined {
  const raw = href.split(/[?#]/, 1)[0] ?? "";
  let path: string;
  try { path = decodeURIComponent(raw); } catch { return undefined; }
  if (!path || /^(?:[\/]|[A-Za-z][A-Za-z0-9+.-]*:)/u.test(path) || /[\\\u0000-\u001f]/u.test(path)) return undefined;
  const parts = note.replaceAll("\\", "/").split("/").slice(0, -1);
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return undefined;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join("/") || undefined;
}

const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());

export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let position = 0;
  const offsets = lines.map((line) => {
    const start = position;
    position += line.length + 1;
    return start;
  });
  let start = 0;
  if (lines[0] === "---") {
    const end = lines.findIndex((line, index) => index > 0 && /^(---|\.\.\.)\s*$/.test(line));
    if (end > 0) {
      blocks.push({ kind: "frontMatter", text: lines.slice(0, end + 1).join("\n") });
      start = end + 1;
    }
  }
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ kind: "paragraph", children: parseInline(paragraph.join(" ")) });
    paragraph = [];
  };
  for (let i = start; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const fence = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      flush();
      const body: string[] = [];
      // Only the same character, at least as long and with nothing after it, closes the block.
      const closing = new RegExp(`^\\s*${fence[0]}{${fence.length},}\\s*$`);
      for (i++; i < lines.length && !closing.test(lines[i] ?? ""); i++) body.push(lines[i] ?? "");
      blocks.push({ kind: "code", text: body.join("\n") });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const bullet = BULLET.exec(line);
    const separator = cells(lines[i + 1] ?? "");
    if (line.includes("|") && separator.length === cells(line).length && separator.every((cell) => /^:?-{3,}:?$/.test(cell))) {
      flush();
      const header = cells(line).map(parseInline);
      const rows: Inline[][][] = [];
      for (i += 2; i < lines.length && lines[i]?.includes("|"); i++) {
        const row = cells(lines[i] ?? "");
        rows.push(header.map((_, column) => parseInline(row[column] ?? "")));
      }
      i--;
      blocks.push({ kind: "table", header, rows });
    } else if (heading) {
      flush();
      blocks.push({ kind: "heading", level: (heading[1] ?? "#").length, children: parseInline(heading[2] ?? "") });
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      blocks.push({ kind: "rule" });
    } else if (bullet) {
      flush();
      const ordered = /\d/.test(bullet[1] ?? "");
      const items: Inline[][] = [];
      const tasks: (TaskMarker | undefined)[] = [];
      for (; i < lines.length; i++) {
        const item = BULLET.exec(lines[i] ?? "");
        if (!item || /\d/.test(item[1] ?? "") !== ordered) break;
        const body = item[2] ?? "";
        const task = /^\[([ xX])\][ \t]+/.exec(body);
        const startOfBody = item[0].length - body.length;
        tasks.push(task ? { offset: (offsets[i] ?? 0) + startOfBody + 1, checked: task[1] !== " " } : undefined);
        items.push(parseInline(task ? body.slice(task[0].length) : body));
      }
      i--;
      blocks.push({ kind: "list", ordered, items, tasks });
    } else if (/^>\s?/.test(line)) {
      flush();
      const quoted: string[] = [];
      for (; i < lines.length && /^>\s?/.test(lines[i] ?? ""); i++) quoted.push((lines[i] ?? "").replace(/^>\s?/, ""));
      i--;
      blocks.push({ kind: "quote", children: parseInline(quoted.join(" ")) });
    } else if (line.trim() === "") {
      flush();
    } else {
      paragraph.push(line.trim());
    }
  }
  flush();
  return blocks;
}
