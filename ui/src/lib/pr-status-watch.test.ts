// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { loadPrStatus } from "./pr-status";
import { watchPrStatuses } from "./pr-status-store";

vi.mock("./pr-status", async (original) => ({ ...(await original<typeof import("./pr-status")>()), loadPrStatus: vi.fn() }));

afterEach(() => { vi.useRealTimers(); });

it("starts no second background lookup while one is unanswered, even after it fails", async () => {
  vi.useFakeTimers();
  let fail: (reason: Error) => void = () => {};
  vi.mocked(loadPrStatus).mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
  const stop = watchPrStatuses(() => ["a", "b", "c"]);

  await vi.advanceTimersByTimeAsync(20_000);
  expect(vi.mocked(loadPrStatus).mock.calls.map(([id]) => id)).toEqual(["a"]);

  fail(new Error("no backend"));
  await vi.advanceTimersByTimeAsync(20_000);
  expect(vi.mocked(loadPrStatus).mock.calls.map(([id]) => id)).toEqual(["a", "b"]);

  stop();
  fail(new Error("no backend"));
  await vi.advanceTimersByTimeAsync(20_000);
  expect(vi.mocked(loadPrStatus)).toHaveBeenCalledTimes(2);
});
