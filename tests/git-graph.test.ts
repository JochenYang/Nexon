import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { commitGraph } from "../src/git.js";

test("the commit graph is bounded text with branch decorations", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-git-graph-"));
  const run = (args: string[]) => {
    execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  };
  try {
    run(["init", "-b", "main"]);
    run(["config", "user.email", "probe@example.test"]);
    run(["config", "user.name", "Probe"]);
    fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
    run(["add", "."]);
    run(["commit", "-m", "first"]);
    fs.writeFileSync(path.join(dir, "a.txt"), "two\n");
    run(["add", "."]);
    run(["commit", "-m", "second"]);
    const commits = commitGraph(dir, 10);
    assert.equal(commits.ok, true);
    assert.equal(commits.commits.length, 2);
    assert.equal(commits.commits[0]?.subject, "second");
    assert.equal(commits.commits[1]?.subject, "first");
    assert.deepEqual(commits.commits[0]?.parents, [commits.commits[1]!.hash]);
    assert.ok(commits.commits[0]!.refs.some((ref) => ref.includes("main")));
    assert.equal(commitGraph(path.join(dir, "missing"), 10).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
