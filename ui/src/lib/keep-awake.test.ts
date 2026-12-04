import { describe, expect, it, vi } from "vitest";
import { applyKeepAwake, wantsKeepAwake } from "./keep-awake";
import type { AgentState } from "./status";

const working: AgentState = { state: "working" };
const idle: AgentState = { state: "idle" };
const blocked: AgentState = { state: "blocked", reason: "permission" };
const exited: AgentState = { state: "exited", code: 0 };

const wants = (taskStatuses: AgentState[], enabled = true, supported = true) =>
  wantsKeepAwake({ enabled, supported, taskStatuses });

describe("wanting the computer kept awake", () => {
  it("wants it once an agent starts working and not after it stops", () => {
    expect(wants([idle])).toBe(false);
    expect(wants([working])).toBe(true);
    expect(wants([idle])).toBe(false);
  });

  it("keeps wanting it while one of two overlapping tasks still works", () => {
    expect(wants([working, working])).toBe(true);
    expect(wants([idle, working])).toBe(true);
    expect(wants([idle, exited])).toBe(false);
  });

  it("does not count a task that waits for a person as working", () => {
    expect(wants([blocked])).toBe(false);
  });

  it("does not count an agent whose state is not known as working", () => {
    expect(wants([{ state: "unknown" }])).toBe(false);
    expect(wants([{ state: "unknown" }, idle])).toBe(false);
    expect(wants([{ state: "unknown" }, working])).toBe(true);
  });

  it("lets go when the setting is turned off and wants it again when turned on", () => {
    expect(wants([working], false)).toBe(false);
    expect(wants([working], true)).toBe(true);
  });

  it("does not want it where the system cannot hold", () => {
    expect(wants([working], true, false)).toBe(false);
  });

  it("wants nothing when there are no tasks", () => {
    expect(wants([])).toBe(false);
  });
});

describe("applying the wish", () => {
  it("sends the wish to the app", async () => {
    const hold = vi.fn().mockResolvedValue(undefined);
    await applyKeepAwake(true, hold, vi.fn());
    expect(hold).toHaveBeenCalledWith(true);
  });

  it("reports a failure to hold", async () => {
    const report = vi.fn();
    await applyKeepAwake(true, () => Promise.reject("refused"), report);
    expect(report).toHaveBeenCalledWith("refused");
  });

  it("stays quiet when letting go fails", async () => {
    const report = vi.fn();
    await applyKeepAwake(false, () => Promise.reject("stopped"), report);
    expect(report).not.toHaveBeenCalled();
  });
});

it("keeps the computer awake when one agent works while another asks for approval", () => {
  expect(wantsKeepAwake({
    enabled: true,
    supported: true,
    taskStatuses: [blocked],
    sessionStatuses: [blocked, working],
  })).toBe(true);
});

describe("keep-awake lifecycle with mock agent events", () => {
  it("holds through overlapping work and releases when the setting or last agent stops", async () => {
    const agents = new Map<string, AgentState>();
    const calls: boolean[] = [];
    let held = false;
    let enabled = true;
    const report = vi.fn();
    const hold = async (wanted: boolean) => {
      calls.push(wanted);
      held = wanted;
    };
    const update = async () => {
      const wanted = wantsKeepAwake({ enabled, supported: true, taskStatuses: [...agents.values()] });
      await applyKeepAwake(wanted, hold, report);
    };

    agents.set("first", working);
    await update();
    expect(held).toBe(true);

    agents.set("second", working);
    await update();
    agents.set("first", idle);
    await update();
    expect(held).toBe(true);

    enabled = false;
    await update();
    expect(held).toBe(false);
    enabled = true;
    await update();
    expect(held).toBe(true);

    agents.set("second", exited);
    await update();
    expect(held).toBe(false);
    expect(calls).toEqual([true, true, true, false, true, false]);
    expect(report).not.toHaveBeenCalled();
  });

  it("reports an acquisition failure when a mock agent starts", async () => {
    const report = vi.fn();
    const hold = vi.fn().mockRejectedValue(new Error("power unavailable"));
    const wanted = wantsKeepAwake({ enabled: true, supported: true, taskStatuses: [working] });

    await applyKeepAwake(wanted, hold, report);

    expect(hold).toHaveBeenCalledWith(true);
    expect(report).toHaveBeenCalledOnce();
    expect(report.mock.calls[0]?.[0]).toMatchObject({ message: "power unavailable" });
  });
});
