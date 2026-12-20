import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { push } from "../src/git.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

test("push publishes the current branch and can set its upstream", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-git-push-"));
  const remote = path.join(dir, "remote.git");
  const work = path.join(dir, "work");
  try {
    git(dir, ["init", "--bare", remote]);
    git(dir, ["clone", remote, work]);
    git(work, ["config", "user.email", "probe@example.test"]);
    git(work, ["config", "user.name", "Probe"]);
    fs.writeFileSync(path.join(work, "a.txt"), "one\n");
    git(work, ["add", "."]);
    git(work, ["commit", "-m", "first"]);

    const result = push(work, { setUpstream: true });
    assert.equal(result.ok, true, result.error);
    assert.equal(git(remote, ["rev-parse", "HEAD"]).length, 40);
    assert.match(git(work, ["rev-parse", "--abbrev-ref", "@{upstream}"]), /origin\//);

    fs.writeFileSync(path.join(work, "a.txt"), "two\n");
    git(work, ["add", "."]);
    git(work, ["commit", "-m", "second"]);
    const again = push(work, {});
    assert.equal(again.ok, true, again.error);
    assert.equal(git(remote, ["rev-parse", "HEAD"]), git(work, ["rev-parse", "HEAD"]));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
