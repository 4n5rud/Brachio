// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { addCue, cuesOf, deleteCue, loadCues, type ProjectCue } from "./cues";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const ipc = vi.mocked(invoke);

beforeEach(() => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  ipc.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

function cue(repoId: string, id: string): ProjectCue {
  return { id, repoId, kind: "prompt", label: id, body: id };
}

function deferredLoad() {
  let resolve!: (cues: ProjectCue[]) => void;
  ipc.mockReturnValueOnce(new Promise<ProjectCue[]>((done) => { resolve = done; }));
  return resolve;
}

test("a list response cannot undo a successful add or delete", async () => {
  const old = cue("mutations", "old");
  const added = cue("mutations", "new");
  ipc.mockResolvedValueOnce([old]);
  await loadCues(old.repoId);
  const resolve = deferredLoad();
  const pending = loadCues(old.repoId);
  ipc.mockResolvedValueOnce(undefined).mockResolvedValueOnce(added);
  await deleteCue(old);
  await addCue(added.repoId, added.kind, added.label, added.body);
  resolve([old]);
  await pending;
  expect(cuesOf(old.repoId)).toEqual([added]);
});

test("only the latest read is applied per repository", async () => {
  const first = cue("first", "new");
  const second = cue("second", "other");
  const resolveOlder = deferredLoad();
  const older = loadCues(first.repoId);
  const resolveOther = deferredLoad();
  const other = loadCues(second.repoId);
  ipc.mockResolvedValueOnce([first]);
  await loadCues(first.repoId);
  resolveOlder([]);
  resolveOther([second]);
  await Promise.all([older, other]);
  expect(cuesOf(first.repoId)).toEqual([first]);
  expect(cuesOf(second.repoId)).toEqual([second]);
});

test("adding a cue already observed by a read does not duplicate it", async () => {
  const added = cue("seen", "new");
  let resolveAdd!: (cue: ProjectCue) => void;
  ipc.mockReturnValueOnce(new Promise<ProjectCue>((resolve) => { resolveAdd = resolve; }));
  const pending = addCue(added.repoId, added.kind, added.label, added.body);
  ipc.mockResolvedValueOnce([added]);
  await loadCues(added.repoId);
  resolveAdd(added);
  await pending;
  expect(cuesOf(added.repoId)).toEqual([added]);
});
