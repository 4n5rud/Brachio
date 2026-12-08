// @vitest-environment jsdom
import { batch, createRoot, createSignal } from "solid-js";
import { expect, test, vi } from "vitest";
import { refreshAfterTurn } from "./turn-refresh";

function setup() {
  const refresh = vi.fn();
  const [taskId, setTaskId] = createSignal("a");
  const [active, setActive] = createSignal(false);
  const [held, setHeld] = createSignal(false);
  createRoot(() => refreshAfterTurn({ taskId, active, held, refresh }));
  return { refresh, setTaskId, setActive, setHeld };
}

test("refreshes once when a turn ends, not when it starts", () => {
  const { refresh, setActive } = setup();
  setActive(true);
  expect(refresh).not.toHaveBeenCalled();
  setActive(false);
  expect(refresh).toHaveBeenCalledTimes(1);
});

test("switching from a working task to an idle one is not the end of a turn", () => {
  const { refresh, setActive, setTaskId } = setup();
  setActive(true);
  batch(() => { setTaskId("b"); setActive(false); });
  expect(refresh).not.toHaveBeenCalled();
});

test("waits while held, then refreshes", () => {
  const { refresh, setActive, setHeld } = setup();
  setActive(true);
  setHeld(true);
  setActive(false);
  expect(refresh).not.toHaveBeenCalled();
  setHeld(false);
  expect(refresh).toHaveBeenCalledTimes(1);
});
