import { beforeEach, expect, test } from "vitest";
import { canAcceptDraft, clearDraftProblem, noteDraftProblem, takeDraftProblem } from "./draft-problem";

beforeEach(clearDraftProblem);

test("says why the draft did not go in, once", () => {
  noteDraftProblem("exited");
  expect(takeDraftProblem()).toBe("The agent has ended. Start it again first.");
  expect(takeDraftProblem()).toBe("The agent prompt is unavailable. Check the terminal.");
});

test("reports nothing when the person cancelled", () => {
  noteDraftProblem("cancelled");
  expect(takeDraftProblem()).toBeUndefined();
});

const ready = { agent: true, exited: false, disposed: false, blocked: false, active: true, bracketedPaste: true };

test("takes a draft while the agent is working, since its prompt stays open", () => {
  expect(canAcceptDraft(ready)).toBe(true);
});

test("still refuses a draft when the agent ended, waits for sign-in or approval, or the input is not ready", () => {
  expect(canAcceptDraft({ ...ready, exited: true })).toBe(false);
  expect(canAcceptDraft({ ...ready, blocked: true })).toBe(false);
  expect(canAcceptDraft({ ...ready, bracketedPaste: false })).toBe(false);
  expect(canAcceptDraft({ ...ready, active: false })).toBe(false);
  expect(canAcceptDraft({ ...ready, agent: false })).toBe(false);
});
