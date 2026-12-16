import { createComputed, createMemo, createSignal, untrack, type Accessor } from "solid-js";

/**
 * Calls `refresh` when a task's turn ends, or once `held` clears if it was set at that moment.
 * `waiting` is true while a refresh is put off, and `refreshNow` runs it at once.
 */
export function refreshAfterTurn(input: {
  taskId: Accessor<string>;
  active: Accessor<boolean>;
  /** Puts the refresh off, so it does not pull content away from under the person. */
  held: Accessor<boolean>;
  refresh: () => void;
}): { waiting: Accessor<boolean>; refreshNow: () => void } {
  const [due, setDue] = createSignal(false);
  const turn = createMemo(() => ({ id: input.taskId(), active: input.active() }));
  createComputed<{ id: string; active: boolean } | undefined>((previous) => {
    const current = turn();
    if (previous && previous.id !== current.id) setDue(false);
    else if (previous?.active && !current.active) setDue(true);
    return current;
  }, undefined);
  createComputed(() => {
    if (!due() || input.held()) return;
    setDue(false);
    untrack(input.refresh);
  });
  return {
    waiting: due,
    refreshNow: () => {
      if (!due()) return;
      setDue(false);
      input.refresh();
    },
  };
}
