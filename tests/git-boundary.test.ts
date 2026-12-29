import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import * as git from "../src/git.js";

function raw(cwd: string, args: string[]): string {
  const run = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env }, windowsHide: true });
  assert.equal(run.status, 0, `git ${args.join(" ")} failed: ${run.stderr}`);
  return run.stdout ?? "";
}

function createRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-boundary-"));
  raw(dir, ["init", "-q", "."]);
  raw(dir, ["config", "user.email", "test@example.com"]);
  raw(dir, ["config", "user.name", "Test User"]);
  raw(dir, ["config", "commit.gpgsign", "false"]);
  fs.mkdirSync(path.join(dir, "sub"));
  fs.writeFileSync(path.join(dir, "sub", "x.txt"), "base\n");
  raw(dir, ["add", "-A"]);
  raw(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

/**
 * A directory inside the repository that leads somewhere else: a junction on Windows, a directory
 * symlink elsewhere. Git treats a junction as an ordinary directory, so it lists, reads and writes
 * what lies beyond it; the module must not.
 */
function linkOutside(repo: string, outside: string): boolean {
  const link = path.join(repo, "sub");
  fs.rmSync(link, { recursive: true, force: true });
  try {
    fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch {
    return false;
  }
}

test("a folder that leads outside the repository is neither listed, read nor written", async (t) => {
  const repo = createRepo();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-boundary-outside-"));
  t.after(() => {
    for (const dir of [repo, outside]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  if (!linkOutside(repo, outside)) {
    t.skip("this machine does not allow creating a directory link");
    return;
  }

  // What lies beyond the link: a file git will happily list as `sub/secret.txt`.
  fs.writeFileSync(path.join(outside, "secret.txt"), "OUTSIDE-SECRET\n");
  fs.writeFileSync(path.join(outside, "x.txt"), "changed outside\n");

  // Reading: the review listing must not carry the outside file or its content.
  const listing = git.review(repo, "unstaged");
  assert.deepEqual(listing.files.map((file) => file.path), [], "a path through the link was listed");
  assert.ok(!JSON.stringify(listing).includes("OUTSIDE-SECRET"), "content beyond the link was returned");

  // Fetching one file's patch by path refuses the path through the link as well.
  const fetched = await git.reviewFilePatch(repo, "unstaged", "sub/secret.txt");
  assert.equal(fetched.ok, false);
  assert.equal(fetched.ok ? "" : fetched.code, "outside");
  assert.ok(!(fetched.ok ? "" : fetched.error).includes("OUTSIDE-SECRET"));

  // Writing by path: stage and discard refuse the path instead of touching what lies beyond.
  const staged = git.stage(repo, ["sub/secret.txt"]);
  assert.equal(staged.ok, false);
  assert.match(staged.error, /escapes repository root/);
  const discarded = git.discard(repo, ["sub/x.txt"]);
  assert.equal(discarded.ok, false);
  assert.equal(fs.readFileSync(path.join(outside, "x.txt"), "utf8").replace(/\r\n/g, "\n"), "changed outside\n");

  // Writing by patch: a hunk that names a path through the link is refused before git runs.
  const patch = [
    "diff --git a/sub/x.txt b/sub/x.txt",
    "--- a/sub/x.txt",
    "+++ b/sub/x.txt",
    "@@ -1 +1 @@",
    "-base",
    "+changed",
    "",
  ].join("\n");
  const applied = git.applyHunk(repo, patch, "discard");
  assert.equal(applied.ok, false);
  assert.match(applied.error, /outside the repository/);
  assert.equal(fs.readFileSync(path.join(outside, "x.txt"), "utf8").replace(/\r\n/g, "\n"), "changed outside\n");
});

test("a file header placed behind a hunk is still checked", (t) => {
  const repo = createRepo();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-boundary-outside-"));
  t.after(() => {
    for (const dir of [repo, outside]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  if (!linkOutside(repo, outside)) {
    t.skip("this machine does not allow creating a directory link");
    return;
  }
  fs.writeFileSync(path.join(outside, "pwn.txt"), "OUTSIDE-PWN\n");

  // A legitimate hunk of the repository's own file, then a second file section that has no
  // `diff --git` line: git reads it as the next file of the patch, so its paths must be checked
  // even though they follow a hunk.
  const patch = [
    "diff --git a/base.txt b/base.txt",
    "--- a/base.txt",
    "+++ b/base.txt",
    "@@ -1 +1 @@",
    "-base",
    "+changed",
    "--- /dev/null",
    "+++ b/sub/pwn.txt",
    "@@ -0,0 +1 @@",
    "+OUTSIDE-PWN",
    "",
  ].join("\n");
  const applied = git.applyHunk(repo, patch, "discard");
  assert.equal(applied.ok, false, "the section behind the hunk was not checked");
  assert.match(applied.error, /outside the repository/);
  assert.equal(fs.existsSync(path.join(outside, "pwn.txt")), true);
  assert.equal(fs.readFileSync(path.join(outside, "pwn.txt"), "utf8").replace(/\r\n/g, "\n"), "OUTSIDE-PWN\n");
});

test("a rename or copy line in a patch cannot name a path outside the repository", (t) => {
  const repo = createRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  const copy = [
    "diff --git a/w.txt b/w.txt",
    "copy from C:/Windows/win.ini",
    "copy to w.txt",
    "--- a/w.txt",
    "+++ b/w.txt",
    "@@ -0,0 +1 @@",
    "+copied",
    "",
  ].join("\n");
  const refused = git.applyHunk(repo, copy, "stage");
  assert.equal(refused.ok, false);
  assert.match(refused.error, /outside the repository/);

  const rename = [
    "diff --git a/old.txt b/new.txt",
    "rename from ../outside/old.txt",
    "rename to new.txt",
    "--- a/old.txt",
    "+++ b/new.txt",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    "",
  ].join("\n");
  assert.equal(git.applyHunk(repo, rename, "stage").ok, false);
});

test("a path inside the repository is still listed and written", (t) => {
  const repo = createRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  fs.writeFileSync(path.join(repo, "sub", "x.txt"), "changed\n");
  const listing = git.review(repo, "unstaged");
  assert.deepEqual(listing.files.map((file) => file.path), ["sub/x.txt"]);
  assert.equal(git.stage(repo, ["sub/x.txt"]).ok, true);
  const staged = git.review(repo, "staged");
  assert.deepEqual(staged.files.map((file) => file.path), ["sub/x.txt"]);
});
