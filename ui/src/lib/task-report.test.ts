import { expect, test } from "vitest";
import type { AgentState } from "./status";
import { leadingReport } from "./task-report";

const lead = (...entries: [string, AgentState][]) =>
  leadingReport(new Map(entries.map(([key, status]) => [key, { status }])), "t")?.status;

const idle: AgentState = { state: "idle" };
const working: AgentState = { state: "working" };
const error: AgentState = { state: "error" };
const crashed: AgentState = { state: "exited", code: 101 };
const blocked: AgentState = { state: "blocked", reason: "question" };

test("a second agent's failure shows over an idle or working first agent", () => {
  expect(lead(["t:agent", idle], ["t:agent-2", error])).toEqual(error);
  expect(lead(["t:agent", working], ["t:agent-2", crashed])).toEqual(crashed);
});

test("an agent waiting on a person shows over a failed one", () => {
  expect(lead(["t:agent", error], ["t:agent-2", blocked])).toEqual(blocked);
});

test("a working agent shows over idle and cleanly exited ones", () => {
  expect(lead(["t:agent", idle], ["t:agent-2", working])).toEqual(working);
  expect(lead(["t:agent", { state: "exited", code: 0 }], ["t:agent-2", working])).toEqual(working);
});

test("with nothing pressing the first agent's state shows, then any other", () => {
  expect(lead(["t:agent-2", { state: "unknown" }], ["t:agent", idle])).toEqual(idle);
  expect(lead(["t:agent-2", idle])).toEqual(idle);
  expect(lead()).toBeUndefined();
});
