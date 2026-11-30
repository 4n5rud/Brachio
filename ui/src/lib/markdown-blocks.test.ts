import { describe, expect, it } from "vitest";
import { parseMarkdown, remoteImage, safeLink } from "./markdown-blocks";

describe("parseMarkdown", () => {
  it("keeps raw HTML as text and reads headings, code and images", () => {
    const blocks = parseMarkdown("# Title\n\n<script>alert(1)</script>\n\n```\nlet a = 1;\n```\n\n![logo](https://x.test/a.png)");
    expect(blocks).toEqual([
      { kind: "heading", level: 1, children: [{ kind: "text", text: "Title" }] },
      { kind: "paragraph", children: [{ kind: "text", text: "<script>alert(1)</script>" }] },
      { kind: "code", text: "let a = 1;" },
      { kind: "paragraph", children: [{ kind: "image", alt: "logo", src: "https://x.test/a.png" }] },
    ]);
  });
});

describe("link and image rules", () => {
  it("refuses script links and non-https images", () => {
    expect(safeLink("javascript:alert(1)")).toBe(false);
    expect(safeLink("https://a.test")).toBe(true);
    expect(remoteImage("http://a.test/x.png")).toBe(false);
    expect(remoteImage("data:image/png;base64,AA")).toBe(false);
  });
});

it("keeps front matter separate, renders tables, and locates task markers in the source", () => {
  const source = "---\ntitle: Note\n---\n\n- [ ] First\n- [x] Second\n\n| Name | State |\n| --- | :---: |\n| A | Ready |";
  const blocks = parseMarkdown(source);
  expect(blocks.map((block) => block.kind)).toEqual(["frontMatter", "list", "table"]);
  const list = blocks[1];
  if (list?.kind !== "list") throw new Error("Expected a task list");
  expect(list.tasks).toEqual([
    { offset: source.indexOf("[ ]") + 1, checked: false },
    { offset: source.indexOf("[x]") + 1, checked: true },
  ]);
});

it("closes a fence only with the same character, at least as long, and nothing after it", () => {
  const code = (source: string) => parseMarkdown(source).map((block) => block.kind === "code" ? block.text : block.kind);
  expect(code("````\n```\ninner\n```\n````\nafter")).toEqual(["```\ninner\n```", "paragraph"]);
  expect(code("```\n~~~\n``` js\n`````  \nafter")).toEqual(["~~~\n``` js", "paragraph"]);
  expect(code("~~~~\n~~~\n# not a heading")).toEqual(["~~~\n# not a heading"]);
});
