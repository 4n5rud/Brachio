import { invoke } from "@tauri-apps/api/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listen } from "@tauri-apps/api/event";
import { isStillPending, partitionHeld, taskIdOf, watchApprovals, type ApprovalQuestion } from "./approvals";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(invoke).mockResolvedValue([]);
});

describe("approval questions", () => {
  it("finds the task in a terminal key", () => {
    expect(taskIdOf("a1b2c3:agent")).toBe("a1b2c3");
  });
});

describe("watchApprovals", () => {
  const question = (id: number) => ({ id, key: "t:agent", review: "Bash", kind: "tool", canAlwaysAllow: false } as ApprovalQuestion);

  function listeners() {
    const handlers = new Map<string, (event: { payload: unknown }) => void>();
    vi.mocked(listen).mockImplementation((async (name: string, handler: (event: { payload: unknown }) => void) => {
      handlers.set(name, handler);
      return () => {};
    }) as never);
    return (name: string, payload: unknown) => handlers.get(name)?.({ payload });
  }

  it("ignores a late duplicate after a close, even after many completed approvals", async () => {
    const emit = listeners();
    const onAsked = vi.fn();
    const stop = watchApprovals(onAsked, vi.fn());
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("pending_approvals"));
    await Promise.resolve();
    for (let id = 1; id <= 1000; id++) emit("approval-closed", id);
    emit("approval-asked", question(1));
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(onAsked).not.toHaveBeenCalled();
    stop();
  });

  it("coalesces duplicates and cancels an in-flight check on close", async () => {
    const emit = listeners();
    let resolveCheck: (questions: ApprovalQuestion[]) => void = () => {};
    vi.mocked(invoke).mockResolvedValueOnce([]).mockImplementationOnce(() => new Promise((resolve) => { resolveCheck = resolve as never; }));
    const onAsked = vi.fn();
    const stop = watchApprovals(onAsked, vi.fn());
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    emit("approval-asked", question(7));
    emit("approval-asked", question(7));
    expect(invoke).toHaveBeenCalledTimes(2);
    emit("approval-closed", 7);
    resolveCheck([question(7)]);
    await Promise.resolve();
    expect(onAsked).not.toHaveBeenCalled();
    stop();
  });

  it("validates simultaneous questions independently", async () => {
    const emit = listeners();
    const pending = [question(10), question(11)];
    vi.mocked(invoke).mockResolvedValueOnce([]).mockResolvedValue(pending);
    const onAsked = vi.fn();
    const stop = watchApprovals(onAsked, vi.fn());
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    emit("approval-asked", pending[0]);
    emit("approval-asked", pending[1]);
    emit("approval-closed", 10);
    await vi.waitFor(() => expect(onAsked).toHaveBeenCalledWith(pending[1]));
    expect(onAsked).not.toHaveBeenCalledWith(pending[0]);
    stop();
  });

  it("recovers an approval after a transient validation failure without another event", async () => {
    const emit = listeners();
    const pending = question(12);
    vi.mocked(invoke).mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("ipc")).mockResolvedValueOnce([pending]);
    const onAsked = vi.fn();
    const onError = vi.fn();
    const stop = watchApprovals(onAsked, vi.fn(), onError);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    emit("approval-asked", pending);
    await vi.waitFor(() => expect(onAsked).toHaveBeenCalledWith(pending));
    expect(onError).not.toHaveBeenCalled();
    stop();
  });

  it("eventually recovers after more than three consecutive failures", async () => {
    const emit = listeners();
    const pending = question(13);
    vi.mocked(invoke).mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error("ipc")).mockRejectedValueOnce(new Error("ipc"))
      .mockRejectedValueOnce(new Error("ipc")).mockRejectedValueOnce(new Error("ipc"))
      .mockResolvedValueOnce([pending]);
    const onAsked = vi.fn();
    const onError = vi.fn();
    const stop = watchApprovals(onAsked, vi.fn(), onError);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    vi.useFakeTimers();
    emit("approval-asked", pending);
    await vi.advanceTimersByTimeAsync(2000);
    vi.useRealTimers();
    expect(onAsked).toHaveBeenCalledWith(pending);
    expect(onError).toHaveBeenCalledTimes(1);
    stop();
  });

  it("does not show a failed check or a check resolved after disposal", async () => {
    const emit = listeners();
    const error = vi.fn();
    const onAsked = vi.fn();
    let resolveCheck: (questions: ApprovalQuestion[]) => void = () => {};
    vi.mocked(invoke).mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("ipc"))
      .mockRejectedValueOnce(new Error("ipc")).mockRejectedValueOnce(new Error("ipc"))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveCheck = resolve as never; }));
    const stop = watchApprovals(onAsked, vi.fn(), error);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    emit("approval-asked", question(1));
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    emit("approval-asked", question(2));
    stop();
    resolveCheck([question(2)]);
    await Promise.resolve();
    expect(onAsked).not.toHaveBeenCalled();
  });

  it("cancels scheduled retries when closed or disposed", async () => {
    const emit = listeners();
    vi.mocked(invoke).mockResolvedValueOnce([]).mockRejectedValue(new Error("ipc"));
    const onAsked = vi.fn();
    const onError = vi.fn();
    const stop = watchApprovals(onAsked, vi.fn(), onError);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    vi.useFakeTimers();
    emit("approval-asked", question(1));
    await Promise.resolve();
    emit("approval-closed", 1);
    emit("approval-asked", question(2));
    await Promise.resolve();
    stop();
    await vi.advanceTimersByTimeAsync(350);
    vi.useRealTimers();
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(onAsked).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
  it("unlistens both events when stopped before the subscriptions resolve", async () => {
    const resolvers: Array<(unlisten: () => void) => void> = [];
    vi.mocked(listen).mockImplementation(() => new Promise((resolve) => { resolvers.push(resolve as never); }));
    const stopAsked = vi.fn();
    const stopClosed = vi.fn();
    const stop = watchApprovals(vi.fn(), vi.fn());
    stop();
    resolvers[0]!(stopAsked);
    resolvers[1]!(stopClosed);
    await vi.waitFor(() => {
      expect(stopAsked).toHaveBeenCalledTimes(1);
      expect(stopClosed).toHaveBeenCalledTimes(1);
    });
  });

  it("releases the first listener when the second subscription fails", async () => {
    const stopAsked = vi.fn();
    vi.mocked(listen).mockResolvedValueOnce(stopAsked).mockRejectedValueOnce(new Error("denied"));
    const onError = vi.fn();
    watchApprovals(vi.fn(), vi.fn(), onError);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(stopAsked).toHaveBeenCalledTimes(1);
  });

  it("ignores events delivered after stopping", () => {
    let deliver: (event: { payload: unknown }) => void = () => {};
    vi.mocked(listen).mockImplementation((async (name: string, handler: typeof deliver) => {
      if (name === "approval-asked") deliver = handler;
      return () => {};
    }) as never);
    const onAsked = vi.fn();
    const stop = watchApprovals(onAsked, vi.fn());
    stop();
    deliver({ payload: { id: 1, key: "t:agent", review: "" } });
    expect(onAsked).not.toHaveBeenCalled();
  });

  it("shows questions that were already pending when it subscribed, once", async () => {
    vi.mocked(listen).mockResolvedValue(() => {});
    vi.mocked(invoke).mockResolvedValue([{ id: 7, key: "t:agent", review: "Bash" }]);
    const onAsked = vi.fn();
    watchApprovals(onAsked, vi.fn());
    await vi.waitFor(() => expect(onAsked).toHaveBeenCalledWith({ id: 7, key: "t:agent", review: "Bash" }));
    expect(invoke).toHaveBeenCalledWith("pending_approvals");
    expect(onAsked).toHaveBeenCalledTimes(1);
  });
});

describe("isStillPending", () => {
  it("is true only while the host lists the question", async () => {
    vi.mocked(invoke).mockResolvedValue([{ id: 7 }]);
    expect(await isStillPending(7)).toBe(true);
    expect(await isStillPending(8)).toBe(false);
  });

  it("is false when the host cannot be asked", async () => {
    vi.mocked(invoke).mockRejectedValue(new Error("ipc"));
    expect(await isStillPending(7)).toBe(false);
  });
});

describe("partitionHeld", () => {
  const question = (id: number, key: string) => ({ id, key } as ApprovalQuestion);

  it("keeps questions the task view cannot show yet and admits the rest", () => {
    const held = [question(1, "t1:agent"), question(2, "t1:tab2")];
    const result = partitionHeld(held, (q) => q.key === "t1:agent");
    expect(result.admitted).toBe(true);
    expect(result.rest.map((q) => q.id)).toEqual([2]);
  });

  it("reports nothing admitted when no question matches", () => {
    expect(partitionHeld([question(3, "t9:agent")], () => false).admitted).toBe(false);
  });
});
