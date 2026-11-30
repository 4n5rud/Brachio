import { invoke } from "@tauri-apps/api/core";
import type { FileVersion } from "./file-edit";

export type GitLineKind = "added" | "modified" | "removed";
export interface GitLine {
  line: number;
  kind: GitLineKind;
}

interface EditorChanges {
  headPatch: string;
  untracked: boolean;
  turn: { id: string; patch: string } | null;
}

export const readEditorChanges = (id: string, path: string, version: FileVersion) =>
  invoke<EditorChanges | null>("task_file_editor_changes", { id, path, version });

/** Git was asked for zero context, so each hunk describes one contiguous replacement. */
export function gitLines(patch: string): GitLine[] {
  const marks: GitLine[] = [];
  for (const entry of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const removed = Number(entry[2] ?? 1);
    const at = Number(entry[3]);
    const added = Number(entry[4] ?? 1);
    for (let offset = 0; offset < added; offset++) {
      marks.push({ line: at + offset, kind: offset < removed ? "modified" : "added" });
    }
    if (removed > added) marks.push({ line: at + (added || 1), kind: "removed" });
  }
  return marks;
}
