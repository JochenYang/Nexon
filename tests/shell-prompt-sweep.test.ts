import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { withPrompt } from "../src/shell-prompt.js";

/**
 * Every process that starts a bash terminal writes its own start-up file and clears away the ones
 * earlier runs left behind. A file whose owner is still running is not left behind: its shell may
 * not have read it yet, and bash holds no claim on the file once it has, so "in use" cannot be
 * told from the file itself — only from who owns the folder.
 */
test("the start-up file of a Nexon that is still running is left alone", () => {
  // The process that runs this file is alive for as long as the test is; its folder stands for
  // another Nexon's.
  const live = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-prompt-rc-${process.ppid}-`));
  fs.writeFileSync(path.join(live, "prompt.sh"), "# another Nexon's prompt\n");
  // A folder whose owner has exited stands for what an earlier run left behind.
  const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"], { encoding: "utf8" });
  assert.ok(exited.pid, "a process was started to leave a folder behind");
  const dead = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-prompt-rc-${exited.pid}-`));
  fs.writeFileSync(path.join(dead, "prompt.sh"), "# left behind\n");

  const started = withPrompt({ file: "bash.exe", args: ["-l"], kind: "bash" });
  try {
    assert.ok(fs.existsSync(path.join(live, "prompt.sh")), "a running Nexon's start-up file was taken away");
    assert.equal(fs.existsSync(dead), false, "a folder left behind by an earlier run was not cleared");
    assert.ok(fs.existsSync(started.args[1]), "this process has its own start-up file");
  } finally {
    for (const dir of [live, dead]) fs.rmSync(dir, { recursive: true, force: true });
  }
});
