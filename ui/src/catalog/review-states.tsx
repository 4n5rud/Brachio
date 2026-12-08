import { For } from "solid-js";
import { ReviewView } from "../components/ReviewView";
import type { ReviewNote } from "../lib/review-notes";

const PATCH = [
  "diff --git a/src/login.ts b/src/login.ts",
  "--- a/src/login.ts",
  "+++ b/src/login.ts",
  "@@ -12,3 +12,4 @@",
  "   const user = await verify(form);",
  "-  return redirect('/');",
  "+  const next = form.get('next');",
  "+  return redirect(safePath(next) ?? '/');",
  " }",
  "diff --git a/src/path.ts b/src/path.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/path.ts",
  "@@ -0,0 +1 @@",
  "+export const safePath = (value) => value;",
].join("\n");
const LONG = Array.from({ length: 60 }, (_, index) => {
  const path = `packages/web/src/features/checkout/component-with-a-very-long-name-${index + 1}.tsx`;
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${"a very long line ".repeat(30)}`;
}).join("\n");
const NOTES: ReviewNote[] = [
  { id: "1", location: { path: "src/login.ts", line: 14, side: "new" }, code: "+  return redirect(safePath(next) ?? '/');", text: "Add a test for an empty value." },
  { id: "2", location: { path: "src/login.ts", line: 40, side: "new" }, code: "+gone", text: "This line is no longer in the diff." },
];
const none = () => {};
const data = { patch: PATCH, staged: [], untracked: ["src/new.test.ts"], conflicts: [], truncated: false };
const base: Parameters<typeof ReviewView>[0] = {
  mode: "full", data, loading: false, notes: [], target: "a", targets: [{ key: "a", label: "Claude Code" }, { key: "b", label: "Codex" }],
  working: false, sending: false, stale: false, onShowNew: none, onRefresh: none, onMode: none, onCommit: none, onTarget: none,
  onSend: none, onAddNote: none, onEditNote: none, onRemoveNote: none, onOpenFile: none, onDiscardHunk: none,
};
const STATES: readonly [string, Partial<typeof base>, number?][] = [
  ["Default", {}],
  ["Comments collected", { notes: NOTES }],
  ["Narrow, beside the terminal", { mode: "side", notes: NOTES }, 560],
  ["Files changed while writing", { stale: true, notes: NOTES.slice(0, 1) }],
  ["The agent is working", { working: true, notes: NOTES.slice(0, 1) }],
  ["Nothing changed", { data: { ...data, patch: "", untracked: [] } }],
  ["Only new files", { data: { ...data, patch: "" } }],
  ["Many files and long lines", { data: { ...data, patch: LONG } }],
  ["Large diff cut", { data: { ...data, truncated: true } }],
  ["Loading", { data: undefined, loading: true }],
  ["Sending", { notes: NOTES.slice(0, 1), sending: true }],
  ["Changes could not be read", { data: undefined, error: "fatal: unable to read tree 3f19c0a" }],
  ["Reading again failed", { error: "fatal: unable to read tree 3f19c0a" }],
  ["Comments could not be sent", { notes: NOTES.slice(0, 1), sendError: "The agent has ended. Start it again first." }],
];

/** The Review changes tab in every state it can show. */
export function ReviewStates() {
  return (
    <For each={STATES}>{([cap, over, width]) => (
      <div class="review-state">
        <span class="catalog-cap">{cap}</span>
        <div style={{ width: width ? `${width}px` : "100%", height: "420px", border: "1px solid var(--color-line)" }}>
          <ReviewView {...base} {...over} />
        </div>
      </div>
    )}</For>
  );
}
