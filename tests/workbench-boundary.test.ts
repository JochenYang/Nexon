import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import * as git from "../src/git.js";
import { startServer } from "../src/server.js";
import { SessionStore, trustFolder } from "../src/session.js";

/**
 * The second half of the folder boundary: the forms that do not name a file. A whole-folder stage
 * or restore (`git add -A`, `reset` + `checkout -- .` + `clean -fd`), a diff by path, and the
 * workbench's own file routes all walk a Windows junction like an ordinary directory, so each of
 * them has to refuse a path that leads out of the folder.
 */

function raw(cwd: string, args: string[]): string {
  const run = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env }, windowsHide: true });
  assert.equal(run.status, 0, `git ${args.join(" ")} failed: ${run.stderr}`);
  return run.stdout ?? "";
}

function createRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-whole-boundary-"));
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

/** Turn the repository's own `sub` into a link to `outside`, which holds the same file, changed. */
function leadOutside(repo: string, outside: string): boolean {
  fs.rmSync(path.join(repo, "sub"), { recursive: true, force: true });
  try {
    fs.symlinkSync(outside, path.join(repo, "sub"), process.platform === "win32" ? "junction" : "dir");
  } catch {
    return false;
  }
  fs.writeFileSync(path.join(outside, "x.txt"), "changed outside\n");
  fs.writeFileSync(path.join(outside, "secret.txt"), "OUTSIDE-SECRET\n");
  return true;
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function read(dir: string, name: string): string {
  return fs.readFileSync(path.join(dir, name), "utf8").replace(/\r\n/g, "\n");
}

test("a whole-folder stage or restore is refused while a changed path leads out", (t) => {
  const repo = createRepo();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-whole-boundary-outside-"));
  t.after(() => cleanup(repo, outside));
  if (!leadOutside(repo, outside)) {
    t.skip("this machine does not allow creating a directory link");
    return;
  }
  // A file of the repository's own, so the by-name form still has something to act on.
  fs.writeFileSync(path.join(repo, "own.txt"), "mine\n");

  const staged = git.stage(repo, []);
  assert.equal(staged.ok, false, "the whole folder was staged through the link");
  assert.match(staged.error, /escapes repository root/);

  const discarded = git.discard(repo, []);
  assert.equal(discarded.ok, false, "the whole folder was restored through the link");
  assert.match(discarded.error, /escapes repository root/);
  assert.equal(fs.existsSync(path.join(outside, "secret.txt")), true, "a file beyond the link was deleted");
  assert.equal(read(outside, "x.txt"), "changed outside\n", "a file beyond the link was restored");

  // What is still allowed: the files of the folder, named one by one.
  assert.equal(git.stage(repo, ["own.txt"]).ok, true, "a file inside is staged by name");
  assert.equal(git.unstage(repo, ["own.txt"]).ok, true, "a file inside is unstaged by name");
});

test("the whole-folder form still works in a folder where nothing leads out", () => {
  const repo = createRepo();
  try {
    fs.writeFileSync(path.join(repo, "sub", "x.txt"), "changed\n");
    fs.writeFileSync(path.join(repo, "new.txt"), "new\n");
    assert.equal(git.stage(repo, []).ok, true);
    const staged = git.review(repo, "staged");
    assert.deepEqual(staged.files.map((file) => file.path).sort(), ["new.txt", "sub/x.txt"]);
    assert.equal(git.discard(repo, []).ok, true);
    assert.equal(read(repo, "sub/x.txt"), "base\n", "the tracked file is back");
    assert.equal(fs.existsSync(path.join(repo, "new.txt")), false, "the untracked file is gone");
  } finally {
    cleanup(repo);
  }
});

test("a diff of a path that leads out of the repository is empty", (t) => {
  const repo = createRepo();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-whole-boundary-outside-"));
  t.after(() => cleanup(repo, outside));
  if (!leadOutside(repo, outside)) {
    t.skip("this machine does not allow creating a directory link");
    return;
  }

  const patch = git.diff(repo, { path: "sub/x.txt" });
  assert.equal(patch, "", "the diff of a path through the link carried what lies beyond");
  assert.ok(!patch.includes("changed outside"));
  assert.equal(git.fileDiff(repo, "sub/x.txt"), "", "the single-file diff carried what lies beyond");
  assert.equal(git.diff(repo, { path: "sub/x.txt", staged: true }), "");
});

test("the workbench's file routes refuse a path that leads out of the folder", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-route-boundary-"));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  const outside = path.join(root, "outside");
  for (const dir of [home, project, outside]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(project, "inside.txt"), "INSIDE\n");
  fs.writeFileSync(path.join(outside, "secret.txt"), "OUTSIDE-SECRET\n");
  t.after(() => cleanup(root));
  try {
    fs.symlinkSync(outside, path.join(project, "link"), process.platform === "win32" ? "junction" : "dir");
  } catch {
    t.skip("this machine does not allow creating a directory link");
    return;
  }

  // The workbench reads a folder the person opened (trusted); the boundary under test is the link.
  trustFolder(project, home);
  const running = await startServer({ store: new SessionStore(home), mcp: false });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}` };
  const get = async (action: string, asked: string) => {
    const res = await fetch(
      `${url.origin}/api/workbench/${action}?cwd=${encodeURIComponent(project)}&path=${encodeURIComponent(asked)}`,
      { headers, signal: AbortSignal.timeout(5_000) },
    );
    return { status: res.status, text: await res.text() };
  };

  try {
    const folder = await get("files", "link");
    assert.equal(folder.status, 400, "a folder through the link was listed");
    const file = await get("file", "link/secret.txt");
    assert.equal(file.status, 400, "a file through the link was read");
    assert.ok(!file.text.includes("OUTSIDE-SECRET"), "the answer carried what lies beyond the link");
    const download = await get("download", "link/secret.txt");
    assert.equal(download.status, 400, "a file through the link was downloaded");
    assert.ok(!download.text.includes("OUTSIDE-SECRET"));

    // The folder's own files are untouched by the check.
    const own = await get("files", ".");
    assert.equal(own.status, 200);
    assert.ok(own.text.includes("inside.txt"));
    const ownFile = await get("file", "inside.txt");
    assert.equal(ownFile.status, 200);
    assert.ok(ownFile.text.includes("INSIDE"));
  } finally {
    running.hub.close();
    await new Promise<void>((resolve) => running.http.close(() => resolve()));
  }
});
