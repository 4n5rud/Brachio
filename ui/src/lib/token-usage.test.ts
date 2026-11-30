// @vitest-environment jsdom
import { invoke } from "@tauri-apps/api/core";
import { describe, expect, it, vi } from "vitest";
import { formatTokens, tokenTotal, tokenUsage, watchTokenUsage } from "./token-usage";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

describe("formatTokens", () => {
  it("writes small counts whole and larger ones with k and M", () => {
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(1_500)).toBe("1.5k");
    expect(formatTokens(12_345)).toBe("12k");
    expect(formatTokens(2_000_000)).toBe("2M");
    expect(formatTokens(4_560_000)).toBe("4.6M");
  });
});

describe("tokenTotal", () => {
  it("adds input, output and both cache counts", () => {
    expect(tokenTotal({ input: 5, output: 17, cacheRead: 100, cacheWrite: 50 })).toBe(172);
  });
});

describe("watchTokenUsage", () => {
  it("reads past the backend's batch limit, drops untracked tasks and does not overlap polls", async () => {
    vi.useFakeTimers();
    Object.assign(window, { __TAURI_INTERNALS__: {} });
    const usage = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 };
    let hold: Promise<void> | undefined;
    vi.mocked(invoke).mockImplementation(async (_command, args) => {
      await hold;
      const asked = (args as { ids: string[] }).ids.slice(0, 64);
      return Object.fromEntries(asked.filter((id) => id !== "t1").map((id) => [id, usage]));
    });
    let ids = Array.from({ length: 70 }, (_, index) => `t${index}`);
    const stop = watchTokenUsage(() => ids);
    await vi.advanceTimersByTimeAsync(0);
    expect(tokenUsage("t69")).toEqual(usage);
    expect(tokenUsage("t0")).toEqual(usage);
    expect(tokenUsage("t1")).toBeUndefined();

    ids = ids.slice(1).reverse();
    let release = () => {};
    hold = new Promise((resolve) => { release = resolve; });
    vi.mocked(invoke).mockClear();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(tokenUsage("t0")).toBeUndefined();
    expect(tokenUsage("t69")).toEqual(usage);

    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(tokenUsage("t2")).toEqual(usage);
    stop();
    vi.useRealTimers();
  });
});
