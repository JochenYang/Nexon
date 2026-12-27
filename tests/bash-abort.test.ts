import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { runBash } from "../src/bash.js";

/**
 * A command that is stopped must take what it started with it. Where the shell can be ended while
 * its child keeps running, that child keeps holding the folder it was started in — which is how a
 * test that cleans up its own folder then fails to delete it.
 *
 * The stop is sent once the command's own child is running (`started.txt` exists): a stop pressed
 * while the shell is still starting races with the child being created, and no process tree walk
 * can be asked to catch that. What is under test is a running command, stopped.
 */

const tempDirs: string[] = [];

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    // The headless conhost Windows gave the stopped command can hold the folder for a moment.
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 120 });
  }
});

test("an aborted command ends what it started, not just its shell", async () => {
  const dir = tmp("bash-abort");
  const started = path.join(dir, "started.txt");
  const marker = path.join(dir, "leaked.txt");
  const shellPath = (file: string) => file.split(path.sep).join("/");
  const controller = new AbortController();
  const run = runBash(
    `sh -c 'echo started > "${shellPath(started)}"; sleep 2; echo leaked > "${shellPath(marker)}"'`,
    dir,
    30,
    process.env as Record<string, string>,
    controller.signal,
  );
  // Stop only once the command is really running: that is the case this test is about.
  const deadline = Date.now() + 8000;
  while (!fs.existsSync(started)) {
    if (Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.equal(fs.existsSync(started), true, "the command started");
  controller.abort();
  const result = await run;
  assert.equal(result.aborted, true, "the command was stopped");
  await new Promise((resolve) => setTimeout(resolve, 2600));
  assert.equal(fs.existsSync(marker), false, "what the command started was ended with it");
});

test("an aborted node grandchild is also ended on Windows (job control breaks taskkill /T)", { skip: process.platform !== "win32" }, async () => {
  const dir = tmp("bash-abort-node");
  const started = path.join(dir, "started.txt");
  const marker = path.join(dir, "leaked.txt");
  const shellPath = (file: string) => file.split(path.sep).join("/");
  const controller = new AbortController();
  const childCode = `setTimeout(()=>require('fs').writeFileSync('${shellPath(marker)}','x'),2200)`;
  const run = runBash(
    `node -e "${childCode.replace(/"/g, '\\"')}" & echo $! > "${shellPath(started)}"; wait`,
    dir,
    30,
    process.env as Record<string, string>,
    controller.signal,
  );
  const deadline = Date.now() + 8000;
  while (!fs.existsSync(started)) {
    if (Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(fs.existsSync(started), true, "the node child started");
  controller.abort();
  await run;
  await new Promise((resolve) => setTimeout(resolve, 2500));
  assert.equal(fs.existsSync(marker), false, "the node grandchild did not survive to write its marker");
});
