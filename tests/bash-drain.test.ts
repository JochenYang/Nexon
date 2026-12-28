import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";

import { runBash } from "../src/bash.js";

/** Control exit and late pipe data independently. No PID is assigned or signalled. */
function start(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let child: ChildProcess | undefined;
  t.mock.method(ChildProcess.prototype, "spawn", function (this: ChildProcess) {
    child = this;
    Object.assign(this, { stdout, stderr });
  });
  const controller = new AbortController();
  const deltas: string[] = [];
  const result = runBash("true", process.cwd(), 1, {}, controller.signal, delta => deltas.push(delta));
  const exit = (code: number | null) => {
    assert.ok(child, "the shell started");
    Object.assign(child, { exitCode: code });
    child.emit("exit", code, null);
  };
  return { result, controller, deltas, stdout, stderr, exit };
}

for (const cause of ["timeout", "abort"] as const) {
  test(`${cause} during output drain leaves a successful exit intact`, async (t) => {
    const run = start(t);
    t.mock.timers.tick(900);
    run.exit(0);
    if (cause === "abort") run.controller.abort();
    t.mock.timers.tick(150);
    const result = await run.result;
    assert.equal(result.exitCode, 0);
    assert.equal(result.aborted, false);
    assert.equal(result.timedOut, false);
  });

  test(`${cause} while the shell is running still affects the result`, async (t) => {
    const run = start(t);
    if (cause === "abort") run.controller.abort();
    else t.mock.timers.tick(1000);
    run.exit(null);
    t.mock.timers.tick(150);
    const result = await run.result;
    assert.equal(result.aborted, cause === "abort");
    assert.equal(result.timedOut, cause === "timeout");
  });
}

test("trailing output is delivered only until drain finishes", async (t) => {
  const run = start(t);
  run.stdout.write("before\n");
  run.exit(0);
  run.stdout.write("late-out\n");
  run.stderr.write("late-err\n");
  t.mock.timers.tick(150);
  assert.equal((await run.result).output, "before\nlate-out\nlate-err\n");
  run.stdout.write("after-finish\n");
  assert.deepEqual(run.deltas, ["before\n", "late-out\n", "late-err\n"]);
});
