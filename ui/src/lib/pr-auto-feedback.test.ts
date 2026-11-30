import { describe, expect, test } from "vitest";
import {
  autoFeedbackBlock, composeFeedback, markFeedbackSeen, newFeedback, parseSummary, sentFeedbackIds, summaryDetail,
} from "./pr-auto-feedback";
import { feedbackItemsOf, type Feedback, type FeedbackItem } from "./pr-feedback";
import type { PullRequestSnapshot } from "./pr-status";
import { describeActivity } from "./task-activity";
import { setLocale } from "../i18n";

setLocale("en");

const snapshot = (over: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot => ({
  repository: "o/r", number: 7, url: "https://github.com/o/r/pull/7", state: "open", draft: false, baseBranch: "main",
  headBranch: "feat", headSha: "abc123",
  checks: { overall: "failure", passing: 0, failing: 1, pending: 0, skipped: 0 }, failedChecks: [],
  review: "not_required", conflict: "clean", ...over,
});

const feedback: Feedback = {
  url: "https://github.com/o/r/pull/7",
  statusCheckRollup: [
    { name: "build", conclusion: "FAILURE", detailsUrl: "https://github.com/o/r/actions/runs/1" },
    { name: "lint", conclusion: "SUCCESS", detailsUrl: "https://github.com/o/r/actions/runs/2" },
  ],
  reviews: [{ id: "R1", body: "Please rename this.", author: { login: "ann" } }],
  comments: [{ id: "C1", body: "  ", author: { login: "bob" } }],
  inlineComments: [{ body: "Off by one.", url: "https://github.com/o/r/pull/7#discussion_r9", author: { login: "ann" }, path: "a.rs", line: 4 }],
  inlineError: null,
};
const items = feedbackItemsOf(feedback);

describe("what to send", () => {
  test("only failed checks and non-empty comments, each with its own id", () => {
    expect(items.map((item) => item.id)).toEqual([
      "check:https://github.com/o/r/actions/runs/1",
      "comment:R1",
      "comment:https://github.com/o/r/pull/7#discussion_r9",
    ]);
  });

  test("nothing when the setting is off", () => {
    expect(newFeedback({ enabled: false, items, snapshot: snapshot(), sent: new Set() })).toEqual([]);
  });

  test("what was sent before is left out, a new run of the same check is not", () => {
    const sent = new Set(["check:https://github.com/o/r/actions/runs/1", "comment:R1"]);
    expect(newFeedback({ enabled: true, items, snapshot: snapshot(), sent }).map((item) => item.id))
      .toEqual(["comment:https://github.com/o/r/pull/7#discussion_r9"]);
    const rerun = feedbackItemsOf({ ...feedback, statusCheckRollup: [{ name: "build", conclusion: "FAILURE", detailsUrl: "https://github.com/o/r/actions/runs/3" }] });
    expect(newFeedback({ enabled: true, items: rerun, snapshot: snapshot(), sent }).map((item) => item.id))
      .toContain("check:https://github.com/o/r/actions/runs/3");
  });

  test("a merge conflict is sent once per head commit", () => {
    const conflicting = snapshot({ conflict: "conflicting" });
    const first = newFeedback({ enabled: true, items: [], snapshot: conflicting, sent: new Set() });
    expect(first.map((item) => item.id)).toEqual(["conflict:abc123"]);
    expect(newFeedback({ enabled: true, items: [], snapshot: conflicting, sent: new Set(["conflict:abc123"]) })).toEqual([]);
    expect(newFeedback({ enabled: true, items: [], snapshot: snapshot({ conflict: "conflicting", headSha: "def" }), sent: new Set(["conflict:abc123"]) }))
      .toHaveLength(1);
  });

  test("a pull request that is not open sends nothing", () => {
    expect(newFeedback({ enabled: true, items, snapshot: snapshot({ state: "merged" }), sent: new Set() })).toEqual([]);
    expect(newFeedback({ enabled: true, items, snapshot: null, sent: new Set() })).toEqual([]);
  });
});

describe("whether to send now", () => {
  const ok = { enabled: true, hasNew: true, tone: "ready" as const, userTyped: false };
  test("goes when on, new, idle and nothing typed", () => expect(autoFeedbackBlock(ok)).toBeUndefined());
  test("off", () => expect(autoFeedbackBlock({ ...ok, enabled: false })).toBe("off"));
  test("nothing new", () => expect(autoFeedbackBlock({ ...ok, hasNew: false })).toBe("nothing"));
  test.each(["working", "blocked", "error", "done", "unknown"] as const)("not while %s", (tone) =>
    expect(autoFeedbackBlock({ ...ok, tone })).toBe("notIdle"));
  test("never over what the person typed", () => expect(autoFeedbackBlock({ ...ok, userTyped: true })).toBe("typing"));
});

describe("the prompt", () => {
  test("one prompt of the same lines the feedback panel inserts", () => {
    const send = composeFeedback([...items, { kind: "conflict", id: "conflict:abc123", label: "main", url: "u", text: "PR has a merge conflict" }]);
    expect(send?.text.split("\n")).toEqual([
      "PR check failed: build (FAILURE) https://github.com/o/r/actions/runs/1",
      "PR feedback from ann (https://github.com/o/r/pull/7): Please rename this.",
      "PR feedback from ann · a.rs:4 (https://github.com/o/r/pull/7#discussion_r9): Off by one.",
      "PR has a merge conflict",
    ]);
    expect(send?.summary).toEqual({ checks: ["build"], comments: 2, conflict: true });
  });

  test("items that do not fit wait for the next send", () => {
    const long = (id: string): FeedbackItem => ({ kind: "comment", id, label: "x", url: "u", text: "x".repeat(4000) });
    const send = composeFeedback([long("a"), long("b")]);
    expect(send?.items.map((item) => item.id)).toEqual(["a"]);
  });

  test("an empty list makes no prompt", () => expect(composeFeedback([])).toBeUndefined());

  test("an item longer than the limit says it was cut and where the rest is, without splitting a character", () => {
    const note = "\n[Truncated: read the full text at https://x/1]";
    const item = (text: string): FeedbackItem => ({ kind: "comment", id: "a", label: "x", url: "https://x/1", text });
    expect(composeFeedback([item("x".repeat(6000))])?.text).toBe("x".repeat(6000));
    expect(composeFeedback([item("x".repeat(6001))])?.text).toBe("x".repeat(6000 - note.length) + note);
    const head = "x".repeat(6000 - note.length - 1);
    const send = composeFeedback([item(`${head}\u{1f600}${"y".repeat(100)}`), { ...item("next"), id: "b" }]);
    expect(send?.text).toBe(head + note);
    expect(send?.items.map((taken) => taken.id)).toEqual(["a"]);
  });

  test("the history line survives storage and stays short", () => {
    const send = composeFeedback(items);
    const detail = summaryDetail(send!.summary);
    expect(detail.length).toBeLessThan(190);
    expect(parseSummary(detail)).toEqual(send?.summary);
    expect(parseSummary("not json")).toBeUndefined();
  });

  test("the history row names what was sent", () => {
    const send = composeFeedback([...items, { kind: "conflict", id: "conflict:abc123", label: "main", url: "u", text: "x" }])!;
    const row = describeActivity({ id: 1, kind: "prompt_sent", detail: `pr:${summaryDetail(send.summary)}`, at: 5 });
    expect(row.detail).toBe("PR feedback · Failed checks: build · New comments: 2 · Merge conflict");
  });
});

describe("what counts as sent", () => {
  test("comments past the storage cap are not forgotten while the pull request still has them", () => {
    const old: FeedbackItem[] = Array.from({ length: 501 }, (_, index) =>
      ({ kind: "comment", id: `comment:${index}`, label: "x", url: "u", text: "x" }));
    markFeedbackSeen("many", old.map((item) => item.id), new Set(old.map((item) => item.id)));
    const now = [...old, { ...old[0]!, id: "comment:new" }];
    const fresh = () => newFeedback({ enabled: true, items: now, snapshot: snapshot(), sent: sentFeedbackIds("many") });
    expect(fresh().map((item) => item.id)).toEqual(["comment:new"]);
    markFeedbackSeen("many", ["comment:new"], new Set(now.map((item) => item.id)));
    expect(fresh()).toEqual([]);
  });
});
