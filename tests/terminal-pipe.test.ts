import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";

import { Terminal } from "../src/terminal.js";

/** The child a spawn failure leaves behind: streams, a kill, and events the test fires. */
class FakeChild extends EventEmitter {
  stdin = null;
  stdout = null;
  stderr = null;
  kill(): boolean {
    return true;
  }
}

test("pipe terminal: a spawn error marks the terminal exited and reports it once", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-pipe-error-"));
  const child = new FakeChild();
  // The real shell path must exist so resolveShell accepts it; the fake spawn never runs it.
  const start = (() => child) as unknown as typeof import("node:child_process").spawn;
  const term = new Terminal(dir, "pipe-error", "bad", { shell: process.execPath, spawn: start });
  const codes: number[] = [];
  try {
    const exited = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no exit was reported; the stream would hang")), 5000);
      term.onExit = (code) => {
        codes.push(code);
        clearTimeout(timer);
        resolve(code);
      };
    });
    assert.equal(term.running(), true, "the terminal starts as running");
    child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
    const code = await exited;
    assert.ok(code > 0, `a spawn failure reports a non-zero exit code (got ${code})`);
    assert.equal(term.running(), false, "the terminal reports itself ended");
    assert.equal(term.read(0).exit, code, "the snapshot carries the same exit code");
    assert.match(term.read(0).output, /spawn error/, "the reason is still written to the terminal");

    // A late exit event must not overwrite the real cause or report a second time.
    child.emit("exit", 0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(codes, [code], "onExit fires once, with the spawn failure's code");
    assert.equal(term.read(0).exit, code);
  } finally {
    term.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold the folder briefly */ }
  }
});
