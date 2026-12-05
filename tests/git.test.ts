import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import * as git from "../src/git.js";

/** Run git directly for test setup, so assertions only exercise the module under test. */
function raw(cwd: string, args: string[]): string {
  const run = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env },
    windowsHide: true,
  });
  assert.equal(run.status, 0, `git ${args.join(" ")} failed: ${run.stderr}`);
  return run.stdout ?? "";
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** A repository with one commit, deterministic identity and no signing/hooks interference. */
function createRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-git-"));
  raw(dir, ["init", "-q", "."]);
  raw(dir, ["config", "user.email", "test@example.com"]);
  raw(dir, ["config", "user.name", "Test User"]);
  raw(dir, ["config", "commit.gpgsign", "false"]);
  raw(dir, ["config", "tag.gpgsign", "false"]);
  fs.writeFileSync(path.join(dir, "base.txt"), "base\n");
  raw(dir, ["add", "-A"]);
  raw(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

function write(dir: string, rel: string, text: string): void {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** Checkout may rewrite line endings on Windows; tests care about content, not EOL style. */
function read(dir: string, rel: string): string {
  return fs.readFileSync(path.join(dir, rel), "utf8").replace(/\r\n/g, "\n");
}

function findFile(state: git.GitStatus, rel: string): git.GitFileStatus | undefined {
  return state.files.find((file) => file.path === rel);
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

test("status reports branch, rename/from, deletions, untracked and spaced/CJK paths", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  write(repo, "untracked 中文.txt", "x\n");
  write(repo, "base.txt", "changed\n");
  write(repo, "gone.txt", "gone\n");
  raw(repo, ["add", "gone.txt"]);
  raw(repo, ["commit", "-q", "-m", "add gone"]);
  fs.rmSync(path.join(repo, "gone.txt"));
  write(repo, "旧 名.txt", "rename\n");
  raw(repo, ["add", "旧 名.txt"]);
  raw(repo, ["commit", "-q", "-m", "add old"]);
  raw(repo, ["mv", "旧 名.txt", "新 名.txt"]);

  const state = git.status(repo);
  assert.ok(samePath(state.root, repo), `unexpected root: ${state.root}`);
  assert.equal(state.branch, raw(repo, ["branch", "--show-current"]).trim());

  assert.deepEqual(findFile(state, "untracked 中文.txt"), {
    index: "?",
    worktree: "?",
    path: "untracked 中文.txt",
    from: "",
  });
  assert.equal(findFile(state, "base.txt")?.worktree, "M");
  assert.equal(findFile(state, "base.txt")?.index, " ");
  assert.equal(findFile(state, "gone.txt")?.worktree, "D");
  assert.equal(findFile(state, "新 名.txt")?.index, "R");
  assert.equal(findFile(state, "新 名.txt")?.from, "旧 名.txt");

  assert.equal(state.upstream, "");
  assert.equal(state.ahead, 0);
  assert.equal(state.behind, 0);
  assert.ok(state.branches.includes(state.branch));
  assert.match(state.log, /init/);
});

test("status returns an empty structure outside a repository", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-plain-"));
  t.after(() => cleanup(dir));
  assert.deepEqual(git.status(dir), {
    root: "",
    branch: "",
    branches: [],
    files: [],
    log: "",
    upstream: "",
    ahead: 0,
    behind: 0,
  });
  assert.equal(git.isRepo(dir), false);
  assert.equal(git.repoRoot(dir), null);
  assert.equal(git.fileDiff(dir, "a.txt"), "");
  assert.equal(git.stage(dir, ["a.txt"]).ok, false);
});

test("stage and unstage move changes through the index; empty paths mean everything", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  write(repo, "base.txt", "v2\n");
  const staged = git.stage(repo, ["base.txt"]);
  assert.ok(staged.ok, staged.error);
  let state = git.status(repo);
  assert.equal(findFile(state, "base.txt")?.index, "M");
  assert.equal(findFile(state, "base.txt")?.worktree, " ");

  const unstaged = git.unstage(repo, ["base.txt"]);
  assert.ok(unstaged.ok, unstaged.error);
  state = git.status(repo);
  assert.equal(findFile(state, "base.txt")?.index, " ");
  assert.equal(findFile(state, "base.txt")?.worktree, "M");

  write(repo, "one.txt", "1\n");
  write(repo, "two.txt", "2\n");
  const all = git.stage(repo, []);
  assert.ok(all.ok, all.error);
  state = git.status(repo);
  for (const rel of ["base.txt", "one.txt", "two.txt"]) {
    const file = findFile(state, rel);
    assert.ok(file, `missing ${rel}`);
    assert.notEqual(file.index, " ");
    assert.notEqual(file.index, "?");
  }

  const unstageAll = git.unstage(repo, []);
  assert.ok(unstageAll.ok, unstageAll.error);
  state = git.status(repo);
  assert.equal(findFile(state, "base.txt")?.index, " ");
  assert.equal(findFile(state, "one.txt")?.index, "?");
});

test("commit succeeds, rejects empty/oversized messages, and amend replaces the tip", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  write(repo, "base.txt", "v2\n");
  assert.ok(git.stage(repo, ["base.txt"]).ok);
  const second = git.commit(repo, "second commit");
  assert.ok(second.ok, second.error);
  assert.match(git.status(repo).log.split("\n")[0], /second commit/);

  const blank = git.commit(repo, "   ");
  assert.equal(blank.ok, false);
  assert.match(blank.error, /empty/);

  const oversized = git.commit(repo, "x".repeat(5_001));
  assert.equal(oversized.ok, false);

  write(repo, "base.txt", "v3\n");
  assert.ok(git.stage(repo, ["base.txt"]).ok);
  const amended = git.commit(repo, "amended message", { amend: true });
  assert.ok(amended.ok, amended.error);
  const log = git.status(repo).log.split("\n");
  assert.match(log[0], /amended message/);
  assert.equal(log.length, 2);

  const empty = git.commit(repo, "nothing new", { allowEmpty: true });
  assert.ok(empty.ok, empty.error);
  assert.equal(git.status(repo).log.split("\n").length, 3);
});

test("discard restores tracked changes and deletes untracked files", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  write(repo, "base.txt", "changed\n");
  write(repo, "drop.txt", "tmp\n");
  write(repo, "nested/deep.txt", "deep\n");
  const all = git.discard(repo, []);
  assert.ok(all.ok, all.error);
  assert.equal(git.status(repo).files.length, 0);
  assert.equal(read(repo, "base.txt"), "base\n");
  assert.equal(fs.existsSync(path.join(repo, "drop.txt")), false);
  assert.equal(fs.existsSync(path.join(repo, "nested")), false);

  write(repo, "base.txt", "changed again\n");
  write(repo, "other.txt", "o\n");
  const one = git.discard(repo, ["base.txt"]);
  assert.ok(one.ok, one.error);
  let state = git.status(repo);
  assert.equal(findFile(state, "base.txt"), undefined);
  assert.ok(findFile(state, "other.txt"));
  assert.ok(git.discard(repo, ["other.txt"]).ok);

  write(repo, "base.txt", "staged change\n");
  assert.ok(git.stage(repo, ["base.txt"]).ok);
  assert.ok(git.discard(repo, []).ok);
  assert.equal(git.status(repo).files.length, 0);
  assert.equal(read(repo, "base.txt"), "base\n");
});

test("branches create, checkout, delete (unmerged requires force) and reject invalid names", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));
  const base = git.status(repo).branch;

  assert.ok(git.createBranch(repo, "feature/x").ok);
  assert.ok(git.branches(repo).list.includes("feature/x"));
  assert.equal(git.status(repo).branch, base);

  assert.ok(git.checkout(repo, "feature/x").ok);
  assert.equal(git.status(repo).branch, "feature/x");

  assert.ok(git.createBranch(repo, "feat2", { from: base, checkout: true }).ok);
  assert.equal(git.status(repo).branch, "feat2");
  write(repo, "feat2.txt", "x\n");
  assert.ok(git.stage(repo, []).ok);
  assert.ok(git.commit(repo, "feat2 commit").ok);

  assert.ok(git.checkout(repo, base).ok);
  assert.equal(git.deleteBranch(repo, "feat2").ok, false);
  assert.ok(git.deleteBranch(repo, "feat2", { force: true }).ok);
  assert.equal(git.branches(repo).list.includes("feat2"), false);

  assert.ok(git.deleteBranch(repo, "feature/x").ok);

  const before = git.branches(repo).list.slice().sort();
  const invalid = ["-evil", "a b", "a..b", "a~b", "a^b", "a:b", "a?b", "a*b", "a[b", "a\\b", "a@{b", "@", "x.lock"];
  for (const name of invalid) {
    const result = git.createBranch(repo, name);
    assert.equal(result.ok, false, `expected rejection: ${name}`);
  }
  assert.deepEqual(git.branches(repo).list.slice().sort(), before);
});

test("stash push/list/pop/drop round trip", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  write(repo, "base.txt", "stashed\n");
  const pushed = git.stash(repo, "push", { message: "wip 中文" });
  assert.ok(pushed.ok, pushed.error);
  assert.equal(git.status(repo).files.length, 0);

  const list = git.stash(repo, "list");
  assert.ok(list.ok, list.error);
  assert.match(list.output, /wip 中文/);
  for (const line of list.output.split("\n").filter(Boolean)) {
    assert.match(line, /^stash@\{\d+\}: /);
  }

  assert.ok(git.stash(repo, "pop").ok);
  assert.equal(read(repo, "base.txt"), "stashed\n");
  assert.equal(git.stash(repo, "list").output.trim(), "");

  assert.ok(git.stash(repo, "push", { message: "second" }).ok);
  assert.match(git.stash(repo, "list").output, /second/);
  assert.ok(git.stash(repo, "drop", { index: 0 }).ok);
  assert.equal(git.stash(repo, "list").output.trim(), "");
});

test("diff, staged diff, stat and single-file diff", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  write(repo, "base.txt", "changed line\n");
  const unstaged = git.diff(repo);
  assert.match(unstaged, /-base/);
  assert.match(unstaged, /\+changed line/);

  const stat = git.diff(repo, { stat: true });
  assert.match(stat, /base\.txt/);
  assert.match(stat, /1 file changed/);

  assert.ok(git.stage(repo, ["base.txt"]).ok);
  const staged = git.diff(repo, { staged: true });
  assert.match(staged, /\+changed line/);
  assert.equal(git.diff(repo).trim(), "");

  const file = git.fileDiff(repo, "base.txt", { staged: true });
  assert.match(file, /diff --git/);
  assert.match(file, /base\.txt/);

  write(repo, "other.txt", "o\n");
  raw(repo, ["add", "other.txt"]);
  raw(repo, ["commit", "-q", "-m", "add other"]);
  write(repo, "other.txt", "o2\n");
  const filtered = git.diff(repo, { path: "other.txt" });
  assert.match(filtered, /other\.txt/);
  assert.doesNotMatch(filtered, /base\.txt/);

  assert.equal(git.fileDiff(repo, "../outside.txt"), "");
  assert.equal(git.diff(repo, { path: "../outside.txt" }), "");
});

test("worktree add/list/remove, with force for a dirty worktree", (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-wt-"));
  const repo = createRepo();
  t.after(() => cleanup(repo, parent));

  const target = path.join(parent, "worktree 一");
  const added = git.addWorktree(repo, target, "wt/one", { create: true });
  assert.ok(added.ok, added.error);

  let list = git.worktrees(repo);
  assert.equal(list.length, 2);
  const entry = list.find((item) => samePath(item.path, target));
  assert.ok(entry);
  assert.equal(entry.branch, "wt/one");
  assert.match(entry.head, /^[0-9a-f]{40}$/);

  assert.ok(git.removeWorktree(repo, target).ok);
  assert.equal(git.worktrees(repo).length, 1);
  assert.equal(fs.existsSync(target), false);

  assert.ok(git.addWorktree(repo, target, "wt/two", { create: true }).ok);
  write(target, "base.txt", "dirty\n");
  assert.equal(git.removeWorktree(repo, target).ok, false);
  assert.ok(git.removeWorktree(repo, target, { force: true }).ok);
});

test("paths escaping the repository are rejected without executing", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));
  const before = git.status(repo).files.length;

  const escapes = ["../outside.txt", "/etc/passwd", path.join(repo, "..", "x.txt"), "sub/../../outside.txt", "C:\\Windows\\x.txt"];
  for (const bad of escapes) {
    const result = git.stage(repo, [bad]);
    assert.equal(result.ok, false, `expected rejection: ${bad}`);
  }
  assert.equal(git.unstage(repo, ["../x"]).ok, false);
  assert.equal(git.discard(repo, ["../x"]).ok, false);
  assert.equal(git.stage(repo, ["ok.txt", "../bad"]).ok, false);
  assert.equal(git.status(repo).files.length, before);
  assert.equal(fs.existsSync(path.join(repo, "ok.txt")), false);
});

test("refs starting with '-' are rejected and leave the repository unchanged", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));
  const before = git.branches(repo);

  const calls = [
    () => git.createBranch(repo, "-evil"),
    () => git.createBranch(repo, "ok", { from: "-bad" }),
    () => git.checkout(repo, "-evil"),
    () => git.checkout(repo, "-evil", { create: true }),
    () => git.deleteBranch(repo, "-evil"),
  ];
  for (const call of calls) assert.equal(call().ok, false);
  assert.deepEqual(git.branches(repo), before);
});

test("createPullRequest reports a missing/unauthenticated gh without throwing", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  assert.equal(git.createPullRequest(repo, { title: "   " }).ok, false);

  const base = git.status(repo).branch;
  const saved = process.env.PATH;
  try {
    process.env.PATH = "";
    const result = git.createPullRequest(repo, { title: "test pr", body: "body", base });
    assert.equal(result.ok, false);
    assert.match(result.error, /GitHub CLI/);
    assert.match(result.error, /gh/i);
  } finally {
    if (saved === undefined) delete process.env.PATH;
    else process.env.PATH = saved;
  }
});

test("gitRun reports timeout and missing cwd as ok:false and never throws", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  const version = git.gitRun(repo, ["--version"]);
  assert.equal(version.ok, true);
  assert.match(version.output, /git version/);

  const timedOut = git.gitRun(repo, ["-c", 'alias.wait=!node -e "setTimeout(()=>{},2000)"', "wait"], {
    timeoutMs: 300,
  });
  assert.equal(timedOut.ok, false);
  assert.equal(typeof timedOut.code, "number");
  assert.ok(timedOut.error.length > 0);

  const missing = path.join(os.tmpdir(), `nexon-missing-${process.pid}-${Date.now()}`);
  const noCwd = git.gitRun(missing, ["--version"]);
  assert.equal(noCwd.ok, false);
  assert.ok(noCwd.error.length > 0);

  assert.equal(git.gitRun(repo, ["--version\0"]).ok, false);
});

test("push and pull work against a local bare remote, including force", (t) => {
  const repo = createRepo();
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-remote-"));
  const clone = path.join(os.tmpdir(), `nexon-clone-${process.pid}-${Date.now()}`);
  t.after(() => cleanup(repo, remote, clone));

  raw(remote, ["init", "-q", "--bare", "."]);
  const base = git.status(repo).branch;
  raw(repo, ["remote", "add", "origin", remote]);

  const initial = git.push(repo, { remote: "origin", branch: base, setUpstream: true });
  assert.ok(initial.ok, initial.error);
  let state = git.status(repo);
  assert.equal(state.upstream, `origin/${base}`);
  assert.equal(state.ahead, 0);
  assert.equal(state.behind, 0);

  raw(os.tmpdir(), ["clone", "-q", remote, clone]);
  raw(clone, ["config", "user.email", "clone@example.com"]);
  raw(clone, ["config", "user.name", "Clone"]);
  raw(clone, ["config", "commit.gpgsign", "false"]);
  write(clone, "remote.txt", "r\n");
  raw(clone, ["add", "-A"]);
  raw(clone, ["commit", "-q", "-m", "remote commit"]);
  raw(clone, ["push", "-q", "origin", base]);

  raw(repo, ["fetch", "-q", "origin"]);
  state = git.status(repo);
  assert.equal(state.behind, 1);

  const pulled = git.pull(repo, { remote: "origin", branch: base });
  assert.ok(pulled.ok, pulled.error);
  state = git.status(repo);
  assert.equal(state.behind, 0);
  assert.equal(state.ahead, 0);
  assert.ok(fs.existsSync(path.join(repo, "remote.txt")));

  write(repo, "local.txt", "l\n");
  assert.ok(git.stage(repo, []).ok);
  assert.ok(git.commit(repo, "local commit").ok);
  assert.equal(git.status(repo).ahead, 1);
  assert.ok(git.push(repo, { remote: "origin", branch: base }).ok);
  assert.equal(git.status(repo).ahead, 0);

  write(repo, "local.txt", "l2\n");
  assert.ok(git.stage(repo, []).ok);
  assert.ok(git.commit(repo, "rewritten", { amend: true }).ok);
  assert.equal(git.push(repo, { remote: "origin", branch: base }).ok, false);
  assert.ok(git.push(repo, { remote: "origin", branch: base, force: true }).ok);
});

test("credentials in remote output are redacted", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  raw(repo, ["remote", "add", "leaky", "https://x-access-token:s3cr3t-token@127.0.0.1:1/repo.git"]);
  const listing = git.gitRun(repo, ["remote", "-v"]);
  assert.equal(listing.ok, true);
  assert.doesNotMatch(listing.output, /s3cr3t-token/);
  assert.match(listing.output, /\*\*\*/);

  const failed = git.push(repo, { remote: "leaky" });
  assert.equal(failed.ok, false);
  assert.doesNotMatch(failed.output + failed.error, /s3cr3t-token/);
});

test("credentials are redacted for every URL scheme, not just https", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  raw(repo, ["remote", "add", "plain", "http://user:p4ssw0rd@127.0.0.1:1/repo.git"]);
  raw(repo, ["remote", "add", "ssh", "ssh://git:p4ssw0rd@127.0.0.1:1/repo.git"]);
  const listing = git.gitRun(repo, ["remote", "-v"]);
  assert.equal(listing.ok, true);
  assert.doesNotMatch(listing.output, /p4ssw0rd/);
  assert.match(listing.output, /http:\/\/\*\*\*@/);
  assert.match(listing.output, /ssh:\/\/\*\*\*@/);
});

test("paths are literal: a wildcard or pathspec magic never touches other files", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  write(repo, "base.txt", "local edit\n");
  write(repo, "other.txt", "untracked\n");

  // `*`, `?` and `:(top)` magic must be read as file names, so nothing here
  // matches and the work tree stays exactly as it was.
  for (const pattern of ["*", ":(top)*", "?.txt"]) {
    git.discard(repo, [pattern]);
    assert.equal(read(repo, "base.txt"), "local edit\n", `${pattern} must not restore the tracked file`);
    assert.equal(fs.existsSync(path.join(repo, "other.txt")), true, `${pattern} must not delete untracked files`);
  }
  assert.equal(git.status(repo).files.length, 2, "the work tree is exactly as it was");
});

test("a caller's env cannot turn pathspec expansion or GIT_DIR back on", (t) => {
  const repo = createRepo();
  const other = createRepo();
  t.after(() => cleanup(repo, other));
  write(repo, "other.txt", "untracked\n");

  const top = git.gitRun(repo, ["rev-parse", "--show-toplevel"], {
    env: { GIT_DIR: path.join(other, ".git"), GIT_WORK_TREE: other },
  });
  assert.equal(top.ok, true, top.error);
  assert.ok(samePath(top.output.trim(), repo), `GIT_DIR must be ignored, got ${top.output.trim()}`);

  // A dry run: with expansion this would list `other.txt`, with literal pathspecs it lists nothing.
  const dry = git.gitRun(repo, ["clean", "-nd", "--", "*"], { env: { GIT_LITERAL_PATHSPECS: "0" } });
  assert.doesNotMatch(dry.output, /other\.txt/, "the caller's env must not re-enable patterns");
  assert.equal(fs.existsSync(path.join(repo, "other.txt")), true);
});

test("discard removes a file that was staged but never committed", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  write(repo, "fresh.txt", "new\n");
  assert.ok(git.stage(repo, ["fresh.txt"]).ok);
  const result = git.discard(repo, ["fresh.txt"]);
  assert.ok(result.ok, result.error);
  assert.equal(fs.existsSync(path.join(repo, "fresh.txt")), false, "the staged new file is gone");
  assert.equal(git.status(repo).files.length, 0);
});

test("inherited GIT_DIR and GIT_WORK_TREE do not redirect panel actions", (t) => {
  const repo = createRepo();
  const other = createRepo();
  t.after(() => cleanup(repo, other));

  const previousDir = process.env.GIT_DIR;
  const previousTree = process.env.GIT_WORK_TREE;
  process.env.GIT_DIR = path.join(other, ".git");
  process.env.GIT_WORK_TREE = other;
  try {
    const state = git.status(repo);
    assert.ok(samePath(state.root, repo), `status resolved ${state.root}`);
    write(repo, "base.txt", "edit\n");
    assert.ok(git.discard(repo, ["base.txt"]).ok);
    assert.equal(read(repo, "base.txt"), "base\n");
    assert.equal(read(other, "base.txt"), "base\n", "the other repository is untouched");
  } finally {
    if (previousDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previousDir;
    if (previousTree === undefined) delete process.env.GIT_WORK_TREE;
    else process.env.GIT_WORK_TREE = previousTree;
  }
});
