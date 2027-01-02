import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { createCoalescedRunner } from "../desktop/renderer/src/lib/coalesced-runner.js";

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (err: Error) => void } {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("coalesced runner: concurrent triggers share one request and one trailing refresh", async () => {
  const gates = [deferred(), deferred(), deferred()];
  let calls = 0;
  const trigger = createCoalescedRunner(async () => {
    const gate = gates[calls];
    calls += 1;
    if (gate) await gate.promise;
  });

  const first = trigger();
  const second = trigger();
  const third = trigger();
  assert.equal(calls, 1, "only one run is in flight");
  assert.equal(first, second);
  assert.equal(second, third);

  gates[0]!.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls, 2, "multiple triggers during one run produce a single trailing run");

  let finished = false;
  void first.then(() => { finished = true; });
  gates[1]!.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(finished, true, "callers resolve after the trailing refresh");
  assert.equal(calls, 2);

  gates[2]!.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
});

test("coalesced runner: a trigger during the trailing run queues one follow-up cycle automatically", async () => {
  let calls = 0;
  let stored = "v0";
  let readValue = "";
  const gates = [deferred(), deferred(), deferred()];
  const trigger = createCoalescedRunner(async () => {
    const index = calls;
    calls += 1;
    if (gates[index]) await gates[index]!.promise;
    readValue = stored;
  });

  const first = trigger();
  assert.equal(calls, 1);
  trigger();
  gates[0]!.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls, 2, "trailing run started");

  stored = "v1";
  const duringTrailing = trigger();
  assert.notEqual(duringTrailing, first, "the trigger during trailing does not share the stale chain promise");
  assert.equal(calls, 2, "follow-up cycle waits for the current chain");

  gates[1]!.resolve();
  await first;
  // Wait until the follow-up run's body has actually executed its synchronous part.
  for (let i = 0; i < 20 && calls < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls, 3, "follow-up run started automatically without another manual trigger");

  gates[2]!.resolve();
  await duringTrailing;
  assert.equal(calls, 3);
  assert.equal(readValue, "v1", "the waiting caller's cycle read the new state");
});

test("coalesced runner: sequential triggers after idle start fresh runs", async () => {
  let calls = 0;
  const trigger = createCoalescedRunner(async () => {
    calls += 1;
  });
  await trigger();
  await trigger();
  assert.equal(calls, 2);
});

test("coalesced runner: a failed run releases the slot and does not swallow the next trigger", async () => {
  let calls = 0;
  const trigger = createCoalescedRunner(async () => {
    calls += 1;
    if (calls === 1) throw new Error("boom");
  });
  await assert.rejects(() => trigger(), /boom/);
  await trigger();
  assert.equal(calls, 2, "the later trigger runs after the failure");
});

test("overview polling wraps the single read in the coalesced runner", () => {
  const app = fs.readFileSync(path.join(process.cwd(), "desktop/renderer/src/App.tsx"), "utf8");
  assert.match(app, /const loadOverviewOnce = useCallback\(async \(\) => \{/);
  assert.match(app, /createCoalescedRunner\(loadOverviewOnce\)/);
  assert.doesNotMatch(app, /const loadOverview = useCallback\(async \(\) => \{/, "the raw read is no longer the polling entry");
});
