/**
 * Coalesce repeated refresh triggers (focus, events, timers) into one run plus one trailing run per
 * cycle. Triggers during the first run share that cycle's promise (which resolves after the trailing
 * run). A trigger arriving during the trailing run is never lost: it is queued for one follow-up
 * cycle and its returned promise resolves only after a `run()` started *after* that trigger has
 * finished, without extending the current chain forever.
 */
interface Cycle {
  promise: Promise<void>;
  trailing: boolean;
}

export function createCoalescedRunner(run: () => Promise<void>): () => Promise<void> {
  let current: Cycle | null = null;
  let next: Cycle | null = null;
  let wantTrailing = false;

  const makeCycle = (after?: Promise<void>): Cycle => {
    const cycle: Cycle = { promise: Promise.resolve(), trailing: false };
    const execute = async (): Promise<void> => {
      await run();
      if (wantTrailing) {
        wantTrailing = false;
        cycle.trailing = true;
        await run();
      }
    };
    cycle.promise = after ? after.then(execute, execute) : execute();
    const settle = (): void => {
      if (current === cycle) {
        current = next;
        next = null;
      }
    };
    void cycle.promise.then(settle, settle);
    return cycle;
  };

  return (): Promise<void> => {
    if (next !== null) {
      // Already scheduled follow-up cycle; fold into its trailing slot if it has not started it yet.
      if (!next.trailing) wantTrailing = true;
      return next.promise;
    }
    if (current === null) {
      current = makeCycle();
      return current.promise;
    }
    if (!current.trailing) {
      wantTrailing = true;
      return current.promise;
    }
    next = makeCycle(current.promise);
    return next.promise;
  };
}
