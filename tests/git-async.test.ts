import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import * as git from "../src/git.js";

/** Empty config and explicit identity so the developer's git setup cannot shape a result. */
const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-git-async-config-"));
const emptyConfig = path.join(configDir, "gitconfig");
fs.writeFileSync(emptyConfig, "");
process.env.GIT_CONFIG_GLOBAL = emptyConfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_AUTHOR_NAME = "Test User";
process.env.GIT_AUTHOR_EMAIL = "test@example.com";
process.env.GIT_COMMITTER_NAME = "Test User";
process.env.GIT_COMMITTER_EMAIL = "test@example.com";
after(() => fs.rmSync(configDir, { recursive: true, force: true }));

function raw(cwd: string, args: string[]): string {
  const run = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env }, windowsHide: true });
  assert.equal(run.status, 0, `git ${args.join(" ")} failed: ${run.stderr}`);
  return run.stdout ?? "";
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function write(dir: string, rel: string, text: string): void {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function createRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-git-async-"));
  raw(dir, ["init", "-q", "."]);
  write(dir, "base.txt", "base\n");
  raw(dir, ["add", "-A"]);
  raw(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

function samePath(a: string, b: string): boolean {
  const canonical = (value: string): string => {
    try {
      return fs.realpathSync.native(value);
    } catch {
      return path.resolve(value);
    }
  };
  const left = canonical(a);
  const right = canonical(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

test("statusAsync matches status, including upstream ahead/behind", async (t) => {
  const repo = createRepo();
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-git-async-remote-"));
  t.after(() => cleanup(repo, remote));
  raw(remote, ["init", "-q", "--bare", "."]);
  const branch = raw(repo, ["branch", "--show-current"]).trim();
  raw(repo, ["remote", "add", "origin", remote]);
  raw(repo, ["push", "-q", "-u", "origin", branch]);
  write(repo, "ahead.txt", "ahead\n");
  raw(repo, ["add", "-A"]);
  raw(repo, ["commit", "-q", "-m", "ahead"]);

  write(repo, "staged.txt", "staged\n");
  raw(repo, ["add", "staged.txt"]);
  write(repo, "base.txt", "changed\n");
  write(repo, "new.txt", "new\n");

  const sync = git.status(repo);
  const asyncResult = await git.statusAsync(repo);
  assert.ok(samePath(asyncResult.root, sync.root));
  assert.equal(asyncResult.branch, sync.branch);
  assert.deepEqual(asyncResult.branches, sync.branches);
  assert.deepEqual(asyncResult.files, sync.files);
  assert.equal(asyncResult.log, sync.log);
  assert.equal(asyncResult.upstream, sync.upstream);
  assert.equal(asyncResult.ahead, sync.ahead);
  assert.equal(asyncResult.behind, sync.behind);
  assert.equal(asyncResult.ahead, 1);
  assert.ok(asyncResult.upstream.length > 0);
});

test("reviewAsync matches review for unstaged and staged sources", async (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  write(repo, "base.txt", "changed\n");
  write(repo, "staged.txt", "staged\n");
  raw(repo, ["add", "staged.txt"]);
  write(repo, "new.txt", "one\ntwo\n");
  write(repo, "新 名.txt", "v\n");

  for (const source of ["unstaged", "staged"] as const) {
    const sync = git.review(repo, source);
    const asyncListing = await git.reviewAsync(repo, source);
    assert.ok(samePath(asyncListing.root, sync.root));
    assert.equal(asyncListing.branch, sync.branch);
    assert.equal(asyncListing.base, sync.base);
    assert.equal(asyncListing.truncated, sync.truncated);
    assert.equal(asyncListing.files.length, sync.files.length);
    assert.deepEqual(
      asyncListing.files.map((file) => file.path).sort(),
      sync.files.map((file) => file.path).sort(),
    );
    assert.deepEqual(
      asyncListing.files.map((file) => [file.path, file.untracked]),
      sync.files.map((file) => [file.path, file.untracked]),
    );
    assert.deepEqual(asyncListing.files, sync.files);
  }
});

test("diffAsync, gitRunAsync and commitGraphAsync match their sync counterparts", async (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  write(repo, "base.txt", "changed\n");
  write(repo, "staged.txt", "staged\n");
  raw(repo, ["add", "staged.txt"]);
  write(repo, "new.txt", "new\n");

  assert.equal(await git.diffAsync(repo), git.diff(repo));
  assert.equal(await git.diffAsync(repo, { staged: true }), git.diff(repo, { staged: true }));
  assert.equal(await git.diffAsync(repo, { stat: true }), git.diff(repo, { stat: true }));
  assert.equal(await git.diffAsync(repo, { path: "base.txt" }), git.diff(repo, { path: "base.txt" }));
  assert.equal(
    await git.diffAsync(repo, { path: "base.txt", staged: true }),
    git.diff(repo, { path: "base.txt", staged: true }),
  );
  assert.equal(await git.diffAsync(repo, { path: "../outside" }), "");

  assert.deepEqual(
    await git.gitRunAsync(repo, ["hash-object", "--stdin"], { input: "hello\n" }),
    git.gitRun(repo, ["hash-object", "--stdin"], { input: "hello\n" }),
  );
  assert.deepEqual(
    await git.gitRunAsync(repo, ["rev-parse", "--verify", "--quiet", "no-such-ref"]),
    git.gitRun(repo, ["rev-parse", "--verify", "--quiet", "no-such-ref"]),
  );

  assert.deepEqual(await git.commitGraphAsync(repo), git.commitGraph(repo));
});

test("reviewAsync keeps every untracked row when there are more than 200", async (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  const count = 205;
  for (let i = 0; i < count; i++) {
    write(repo, `u-${String(i).padStart(3, "0")}.txt`, `file ${i}\n`);
  }

  const listing = await git.reviewAsync(repo, "unstaged");
  assert.equal(listing.files.length, count);
  assert.equal(listing.files.every((file) => file.untracked), true);
  const patched = listing.files.filter((file) => file.patch.startsWith("diff --git "));
  assert.equal(patched.length, 200);
  const first = listing.files.find((file) => file.path === "u-000.txt");
  const last = listing.files.find((file) => file.path === "u-204.txt");
  assert.ok(first);
  assert.ok(last);
  assert.notEqual(first.patch, "");
  assert.equal(last.patch, "");
  assert.equal(last.added, 0);
  assert.equal(last.removed, 0);
  // Every row is still listed, so the listing-truncated flag keeps its documented meaning.
  assert.equal(listing.truncated, false);
});

test("worktreeExtrasAsync reports worktrees, remotes and stashes without throwing", async (t) => {
  const repo = createRepo();
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-git-async-extra-remote-"));
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-git-async-plain-"));
  t.after(() => cleanup(repo, remote, plain));
  raw(remote, ["init", "-q", "--bare", "."]);
  raw(repo, ["remote", "add", "origin", remote]);
  write(repo, "base.txt", "stash me\n");
  raw(repo, ["stash", "push", "-m", "saved change"]);

  const extras = await git.worktreeExtrasAsync(repo);
  assert.deepEqual(extras.remotes, ["origin"]);
  assert.equal(extras.stashes.length, 1);
  assert.match(extras.stashes[0], /saved change/);
  assert.equal(extras.worktrees.some((entry) => samePath(entry, repo)), true);

  const empty = await git.worktreeExtrasAsync(plain);
  assert.deepEqual(empty, { worktrees: [], remotes: [], stashes: [] });
});
