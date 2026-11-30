import { expect, test } from "vitest";
import { guardFetcher } from "./guarded-resource";

const info = { value: undefined, refetching: false } as never;

test("a failing fetcher reports its message and returns nothing", async () => {
  const errors: (string | undefined)[] = [];
  const load = guardFetcher<string, number>(() => Promise.reject(new Error("git failed")), (message) => errors.push(message));
  expect(await load("task", info)).toBeUndefined();
  expect(errors).toEqual([undefined, "Error: git failed"]);
});

test("a later success clears the earlier error", async () => {
  const errors: (string | undefined)[] = [];
  const load = guardFetcher<string, number>((source) => Promise.resolve(source.length), (message) => errors.push(message));
  expect(await load("abc", info)).toBe(3);
  expect(errors).toEqual([undefined]);
});

function deferred() {
  const errors: (string | undefined)[] = [];
  const calls = new Map<string, { resolve: (value: number) => void; reject: (reason: Error) => void }>();
  const load = guardFetcher<string, number>(
    (source) => new Promise((resolve, reject) => calls.set(source, { resolve, reject })),
    (message) => errors.push(message),
  );
  return { load, calls, shown: () => errors.at(-1) };
}

test("a late failure of an older request leaves the newer success without an error", async () => {
  const { load, calls, shown } = deferred();
  const older = load("a", info);
  const newer = load("b", info);
  calls.get("b")!.resolve(2);
  await newer;
  calls.get("a")!.reject(new Error("a failed"));
  await older;
  expect(shown()).toBeUndefined();
});

test("a late failure does not replace the newer request's failure", async () => {
  const { load, calls, shown } = deferred();
  const older = load("a", info);
  const newer = load("b", info);
  calls.get("b")!.reject(new Error("b failed"));
  await newer;
  calls.get("a")!.reject(new Error("a failed"));
  await older;
  expect(shown()).toBe("Error: b failed");
});

test("a request pending when the source is cleared cannot report", async () => {
  const { load, calls, shown } = deferred();
  const pending = load("a", info);
  load.invalidate();
  calls.get("a")!.reject(new Error("a failed"));
  await pending;
  expect(shown()).toBeUndefined();
});
