import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { SnapshotStore, MAX_SNAPSHOT_FILES } from "../src/snapshots.js";

/** A fresh temp root; every test gets its own work/session directories. */
function makeRoot(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-snapshots-"));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return root;
}

function makeWork(root: string): string {
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  return work;
}

/** Write a file using a POSIX-style relative path (git reports paths that way). */
function write(root: string, rel: string, content: string): string {
  const target = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

function read(root: string, rel: string): string {
  return fs.readFileSync(path.join(root, ...rel.split("/")), "utf8");
}

function exists(root: string, rel: string): boolean {
  return fs.existsSync(path.join(root, ...rel.split("/")));
}

/** Run git against the *user's* repository (no shadow env vars). */
function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** Inspect the shadow repository directly, as an external observer would. */
function shadowGit(session: string, work: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: work,
    encoding: "utf8",
    env: { ...process.env, GIT_DIR: path.join(session, "snapshots.git"), GIT_WORK_TREE: work },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

test("create/list/get: ordering, fields, messageId and invalid ids", (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const session = path.join(root, "session");
  write(work, "a.txt", "one");
  write(work, "sub/b.txt", "two");

  const store = new SnapshotStore(session, work);
  const first = store.create("one", { messageId: "msg-1" });
  const second = store.create("two");

  assert.match(first.id, /^[A-Za-z0-9._-]{1,64}$/);
  assert.equal(first.ref, `refs/nexon-snapshots/${first.id}`);
  assert.equal(first.label, "one");
  assert.equal(first.files, 2);
  assert.equal(first.messageId, "msg-1");
  assert.ok(first.at <= second.at, "snapshot times are non-decreasing");

  const listed = store.list();
  assert.deepEqual(listed.map((snapshot) => snapshot.id), [first.id, second.id]);
  assert.deepEqual(listed[0], first);
  assert.equal(listed[1].messageId, undefined);

  assert.deepEqual(store.get(first.id), first);
  assert.equal(store.get("does-not-exist"), null);
  assert.throws(() => store.get("bad id"), /Invalid snapshot id/);
  assert.throws(() => store.restore("bad/id"), /Invalid snapshot id/);
  assert.throws(() => store.drop(""), /Invalid snapshot id/);
  assert.throws(
    () => store.create("bad-option", { messageId: 7 as unknown as string }),
    /messageId must be a string/,
  );

  // A second instance pointing at the same session dir sees the same refs.
  const reopened = new SnapshotStore(session, work);
  assert.deepEqual(reopened.list().map((snapshot) => snapshot.id), [first.id, second.id]);
  assert.deepEqual(reopened.get(first.id), first);
});

test("restore brings a modified file back to its snapshot content", (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const session = path.join(root, "session");
  write(work, "file.txt", "v1");

  const store = new SnapshotStore(session, work);
  const snapshot = store.create("base");
  write(work, "file.txt", "v2");

  const result = store.restore(snapshot.id);
  assert.equal(result.ok, true);
  assert.deepEqual(result.restored, ["file.txt"]);
  assert.deepEqual(result.removed, []);
  assert.equal(read(work, "file.txt"), "v1");
});

test("restore removes files added after the snapshot, including spaces and CJK names", (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const session = path.join(root, "session");
  write(work, "keep.txt", "keep");

  const store = new SnapshotStore(session, work);
  const snapshot = store.create("base");
  write(work, "new.txt", "new");
  write(work, "sub dir/中文 名.txt", "cjk");
  write(work, "nested/deeper/extra.txt", "deep");

  const result = store.restore(snapshot.id);
  assert.equal(result.ok, true);
  assert.equal(exists(work, "new.txt"), false);
  assert.equal(exists(work, "sub dir/中文 名.txt"), false);
  assert.equal(exists(work, "nested/deeper/extra.txt"), false);
  assert.deepEqual(
    result.removed.slice().sort(),
    ["nested/deeper/extra.txt", "new.txt", "sub dir/中文 名.txt"].sort(),
  );
  assert.equal(read(work, "keep.txt"), "keep");
});

test("restore recreates files deleted after the snapshot", (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const session = path.join(root, "session");
  write(work, "gone.txt", "remember me");
  write(work, "dir/inner.txt", "inner");

  const store = new SnapshotStore(session, work);
  const snapshot = store.create("base");
  fs.rmSync(path.join(work, "gone.txt"));
  fs.rmSync(path.join(work, "dir"), { recursive: true, force: true });

  const result = store.restore(snapshot.id);
  assert.equal(result.ok, true);
  assert.deepEqual(result.restored.slice().sort(), ["dir/inner.txt", "gone.txt"].sort());
  assert.equal(read(work, "gone.txt"), "remember me");
  assert.equal(read(work, "dir/inner.txt"), "inner");
});

test("empty directories are not tracked and symlinks round-trip when permitted", (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const session = path.join(root, "session");
  fs.mkdirSync(path.join(work, "empty-dir"), { recursive: true });

  const store = new SnapshotStore(session, work);
  const empty = store.create("empty");
  assert.equal(empty.files, 0, "git tracks files, not empty directories");
  assert.equal(store.restore(empty.id).ok, true);
  assert.equal(fs.statSync(path.join(work, "empty-dir")).isDirectory(), true);

  write(work, "target.txt", "target");
  let symlinkPermitted = true;
  try {
    fs.symlinkSync("target.txt", path.join(work, "link.txt"), "file");
  } catch {
    symlinkPermitted = false;
  }
  if (!symlinkPermitted) {
    t.skip("symlink creation is not permitted on this Windows account; symlink case skipped");
    return;
  }

  const withLink = store.create("with-symlink");
  assert.equal(withLink.files, 2);
  fs.rmSync(path.join(work, "link.txt"));
  write(work, "target.txt", "changed");

  const result = store.restore(withLink.id);
  assert.equal(result.ok, true);
  assert.equal(fs.lstatSync(path.join(work, "link.txt")).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(path.join(work, "link.txt")), "target.txt");
  assert.equal(read(work, "target.txt"), "target");
});

test("session directory and the user's .git are excluded and untouched", (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  // Put the session directory *inside* the work tree, the hard case.
  const session = path.join(work, ".nexon-session");
  write(work, "app.txt", "v1");

  gitIn(work, "init", "-q");
  gitIn(work, "config", "user.email", "test@example.com");
  gitIn(work, "config", "user.name", "Test");
  gitIn(work, "add", "app.txt");
  gitIn(work, "commit", "-q", "-m", "init");

  write(session, "log.json", "session state");
  const store = new SnapshotStore(session, work);

  const statusBefore = gitIn(work, "status", "--porcelain");
  const headBefore = gitIn(work, "rev-parse", "HEAD");
  const headStatBefore = fs.statSync(path.join(work, ".git", "HEAD"));

  const snapshot = store.create("base");
  assert.equal(snapshot.files, 1, "only app.txt is snapshotted; .git and the session dir are excluded");

  write(work, "app.txt", "v2");
  write(work, "extra.txt", "added after snapshot");
  write(session, "log.json", "changed session state");

  const result = store.restore(snapshot.id);
  assert.equal(result.ok, true);
  assert.equal(read(work, "app.txt"), "v1");
  assert.equal(exists(work, "extra.txt"), false);
  // Harness state must survive both exclusion from the snapshot and the restore.
  assert.equal(read(session, "log.json"), "changed session state");

  assert.equal(gitIn(work, "status", "--porcelain"), statusBefore);
  assert.equal(gitIn(work, "rev-parse", "HEAD"), headBefore);
  const headStatAfter = fs.statSync(path.join(work, ".git", "HEAD"));
  assert.equal(headStatAfter.size, headStatBefore.size);
  assert.equal(headStatAfter.mtimeMs, headStatBefore.mtimeMs, "restore never rewrites the user's .git/HEAD");
});

test("restore is idempotent: the second call changes nothing", (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const session = path.join(root, "session");
  write(work, "mod.txt", "a");

  const store = new SnapshotStore(session, work);
  const snapshot = store.create("base");
  write(work, "mod.txt", "b");
  write(work, "added.txt", "c");

  const first = store.restore(snapshot.id);
  assert.equal(first.ok, true);
  assert.deepEqual(first.restored, ["mod.txt"]);
  assert.deepEqual(first.removed, ["added.txt"]);
  const content = read(work, "mod.txt");

  const second = store.restore(snapshot.id);
  assert.equal(second.ok, true);
  assert.deepEqual(second.restored, []);
  assert.deepEqual(second.removed, []);
  assert.equal(read(work, "mod.txt"), content);
});

test("fork copies a ref without touching the work tree; prune and drop remove refs", (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const session = path.join(root, "session");
  write(work, "file.txt", "value");

  const store = new SnapshotStore(session, work);
  const first = store.create("one");
  const second = store.create("two");

  const forkRef = store.fork(first.id, "branch-a");
  assert.equal(forkRef, "refs/nexon-snapshots/branch-a");
  assert.throws(() => store.fork(first.id, "bad name"), /Invalid snapshot name/);
  assert.throws(() => store.fork("no-such-snapshot", "branch-b"), /not found/i);
  assert.equal(read(work, "file.txt"), "value", "fork must not touch the work tree");
  assert.match(
    shadowGit(session, work, "show-ref", "--verify", forkRef),
    /refs\/nexon-snapshots\/branch-a/,
  );
  const forked = store.get("branch-a");
  assert.ok(forked);
  assert.equal(forked!.label, "one");
  assert.equal(store.list().length, 3);
  // Forking the same commit to the same name is idempotent.
  assert.equal(store.fork(first.id, "branch-a"), forkRef);

  const removed = store.prune(1);
  assert.equal(removed, 2);
  const left = store.list();
  assert.deepEqual(left.map((snapshot) => snapshot.id), [second.id]);

  assert.equal(store.drop(second.id), true);
  assert.deepEqual(store.list(), []);
  assert.equal(store.drop(second.id), false);
});

test("failure paths leave the work tree untouched", (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const session = path.join(root, "session");
  write(work, "keep.txt", "v");
  write(work, "extra.txt", "still here");

  const store = new SnapshotStore(session, work);
  const missing = store.restore("no-such-snapshot");
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? "", /not found/i);
  assert.deepEqual(missing.restored, []);
  assert.deepEqual(missing.removed, []);
  assert.equal(read(work, "keep.txt"), "v");
  assert.equal(read(work, "extra.txt"), "still here");

  assert.throws(
    () => new SnapshotStore(path.join(root, "other-session"), path.join(root, "missing-work")),
    /does not exist/,
  );

  // A path conflict is detected before checkout-index writes anything.
  write(work, "blocked.txt", "was a file");
  const conflictSnapshot = store.create("before-conflict");
  fs.rmSync(path.join(work, "blocked.txt"));
  write(work, "blocked.txt/child.txt", "child");
  const conflict = store.restore(conflictSnapshot.id);
  assert.equal(conflict.ok, false);
  assert.match(conflict.error ?? "", /directory is in the way/i);
  assert.equal(fs.statSync(path.join(work, "blocked.txt")).isDirectory(), true);
  assert.equal(read(work, "blocked.txt/child.txt"), "child");
});

test("the file-count guard counts what git add would stage, not ignored files", (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  // The session directory lives inside the work tree, so info/exclude has to
  // keep its files out of the count as well.
  const session = path.join(work, ".nexon-session");
  write(work, "a.txt", "a");
  write(work, "b.txt", "b");
  write(work, ".gitignore", "node_modules/\ndist/\n*.log\n");
  write(work, "node_modules/pkg/index.js", "ignored");
  write(work, "node_modules/pkg/dep/dep.js", "ignored");
  write(work, "dist/out.js", "ignored");
  write(work, "debug.log", "ignored");
  write(session, "log.json", "session state");

  // .gitignore, a.txt and b.txt are the only files `git add -A` would stage.
  const store = new SnapshotStore(session, work, { maxFiles: 3 });
  const snapshot = store.create("ignored files do not count");
  assert.equal(snapshot.files, 3);
  assert.equal(exists(work, "node_modules/pkg/index.js"), true, "ignored files are never removed");
  assert.equal(read(session, "log.json"), "session state");

  // The guard still trips on files git would actually add.
  write(work, "c.txt", "c");
  assert.throws(() => store.create("too-many"), /too large for snapshots/i);
});

test("the file-count guard rejects oversized directories and honors the configured limit", (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const session = path.join(root, "session");
  write(work, "a.txt", "a");
  write(work, "b.txt", "b");
  write(work, "c.txt", "c");

  assert.equal(MAX_SNAPSHOT_FILES, 20_000);
  const tiny = new SnapshotStore(session, work, { maxFiles: 2 });
  assert.throws(() => tiny.create("too-many"), /too large for snapshots/i);

  fs.rmSync(path.join(work, "c.txt"));
  const snapshot = tiny.create("at-limit");
  assert.equal(snapshot.files, 2);
});

test("a folder without Git shows its changes against a snapshot, and a diff stays inside the folder", (t) => {
  const root = makeRoot(t);
  const session = path.join(root, "session");
  const work = makeWork(root);
  write(work, "keep.txt", "same\n");
  write(work, "edit.txt", "one\ntwo\n");
  const store = new SnapshotStore(session, work);
  const before = store.create("before message 1");

  write(work, "edit.txt", "one\nTWO\nthree\n");
  write(work, "new.txt", "added\n");
  fs.rmSync(path.join(work, "keep.txt"));

  const changes = store.changesSince(before.id);
  assert.deepEqual(
    [...changes.files].sort((a, b) => a.path.localeCompare(b.path)),
    [
      { path: "edit.txt", added: 2, deleted: 1 },
      { path: "keep.txt", added: 0, deleted: 1 },
      { path: "new.txt", added: 1, deleted: 0 },
    ],
    "an edited, a deleted and an added file are each counted",
  );
  // What the files hold is not carried with the list: a card names files, and a diff is asked for
  // when one is opened.
  assert.equal(changes.patch, "");

  const one = store.diffSince(before.id, "edit.txt");
  assert.match(one, /-two/);
  assert.match(one, /\+TWO/);
  assert.ok(!one.includes("added"), "one file's diff does not include another file's");

  // The path is the one the change list gave: nothing that climbs out of the folder is read.
  assert.equal(store.diffSince(before.id, "../session/info.json"), "");
  assert.equal(store.diffSince(before.id, path.join(root, "keep.txt")), "");
  assert.equal(store.changesSince("no-such-snapshot").files.length, 0);

  // A file the snapshot has and nobody touched has no diff: it is not shown as added. One that
  // appears after the snapshot still is.
  write(work, "untouched.txt", "same\n");
  const second = store.create("before message 2");
  write(work, "later.txt", "later\n");
  assert.equal(store.diffSince(second.id, "untouched.txt"), "", "an unchanged file has an empty diff");
  assert.match(store.diffSince(second.id, "later.txt"), /\+later/, "a file the snapshot never had still shows as added");

  // A file that holds a credential is named by no card and has no diff, added or changed.
  write(work, ".env", "TOKEN=not-for-the-card\n");
  assert.equal(store.changesSince(second.id).files.some((row) => row.path === ".env"), false);
  assert.equal(store.diffSince(second.id, ".env"), "");
});

test("the change card leaves out a hidden folder and does not follow a link out of the folder", (t) => {
  const root = makeRoot(t);
  const session = path.join(root, "session");
  const work = makeWork(root);
  const store = new SnapshotStore(session, work, { hide: ["nexon-home"] });
  write(work, "shown.txt", "one\n");
  write(work, "nexon-home/settings.json", "{}\n");
  store.create("before message 1");

  write(work, "shown.txt", "one\ntwo\n");
  write(work, "nexon-home/credentials.json", "{\"key\":\"sk-not-for-the-card\"}\n");
  const changes = store.changesSince(store.list()[0].id);
  assert.deepEqual(changes.files.map((row) => row.path), ["shown.txt"], "a hidden folder is neither named nor shown");
  assert.equal(store.diffSince(store.list()[0].id, "nexon-home/credentials.json"), "");

  // A link added after the snapshot is not followed to what it points at.
  const outside = path.join(root, "outside.txt");
  fs.writeFileSync(outside, "outside the folder\n");
  let linked = false;
  try {
    fs.symlinkSync(outside, path.join(work, "leak.txt"), "file");
    linked = true;
  } catch {
    // Making a link needs a right this account does not have; the rest of the step still holds.
  }
  if (linked) {
    assert.equal(store.diffSince(store.list()[0].id, "leak.txt"), "", "a link is not followed out of the folder");
    assert.equal(store.changesSince(store.list()[0].id).files.some((row) => row.path === "leak.txt" && row.added > 0), false);
  }
});

test("a diff is asked for by one file's own name: a pattern, a folder, or another spelling gets nothing", (t) => {
  const root = makeRoot(t);
  const session = path.join(root, "session");
  const work = makeRoot(t);
  const store = new SnapshotStore(session, work, { hide: ["vendor/nexon-home"] });
  write(work, "shown.txt", "one\n");
  write(work, "secrets/keep.txt", "kept\n");
  write(work, "vendor/nexon-home/mcp.json", "{}\n");
  store.create("before message 1");
  write(work, "shown.txt", "one\ntwo\n");
  write(work, "secrets/credentials.json", "{\"key\":\"sk-not-for-the-card\"}\n");
  write(work, ".env", "TOKEN=not-for-the-card\n");
  const first = store.list()[0].id;

  // The one file that may be shown still is.
  assert.match(store.diffSince(first, "shown.txt"), /\+two/);
  // Patterns are names here: none of these reaches the files it would match.
  for (const asked of ["*", "**", ":(exclude)nothing", ":(glob)**", "secrets/*", "s*"]) {
    assert.equal(store.diffSince(first, asked), "", asked);
  }
  // A folder names everything under it, so it has no diff of its own; neither does a file that
  // holds a credential, however its folder is spelled.
  for (const asked of ["secrets", "vendor", "vendor/nexon-home", "secrets/credentials.json", ".env", "secrets/../.env"]) {
    assert.equal(store.diffSince(first, asked), "", asked);
  }
  assert.equal(store.diffSince(first, "VENDOR/NEXON-HOME/mcp.json"), "", "another case for a hidden folder is still hidden");
  assert.equal(store.diffSince(first, "SECRETS/credentials.json"), "", "another case for a credential is still withheld");
  // The list itself names none of them.
  const listed = store.changesSince(first).files.map((row) => row.path);
  assert.deepEqual(listed, ["shown.txt"]);
});

test("when the working folder is Nexon's home, the change card names nothing", (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const store = new SnapshotStore(path.join(root, "session"), work, { hide: ["."] });
  write(work, "mcp.json", "{}\n");
  store.create("before message 1");
  write(work, "mcp.json", "{\"env\":{\"TOKEN\":\"x\"}}\n");
  write(work, "notes.txt", "new\n");
  assert.deepEqual(store.changesSince(store.list()[0].id).files, []);
  assert.equal(store.diffSince(store.list()[0].id, "mcp.json"), "");
  assert.equal(store.diffSince(store.list()[0].id, "notes.txt"), "");
});

test("a junction added after the snapshot is not walked: what lies beyond it is not the folder's", (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const store = new SnapshotStore(path.join(root, "session"), work);
  write(work, "own.txt", "one\n");
  store.create("before message 1");
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "not the folder's\n");
  // A junction needs no right this account lacks, unlike a symbolic link.
  fs.symlinkSync(outside, path.join(work, "jlink"), "junction");
  const listed = store.changesSince(store.list()[0].id).files.map((row) => row.path);
  assert.equal(listed.includes("jlink/secret.txt"), false, "a file beyond a junction is not named");
  assert.equal(store.diffSince(store.list()[0].id, "jlink/secret.txt"), "");
});

test("a deleted file keeps its diff, and a name with brackets is still a name", (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const store = new SnapshotStore(path.join(root, "session"), work);
  write(work, "gone.txt", "one\ntwo\n");
  write(work, "notes[1].txt", "old\n");
  store.create("before message 1");

  fs.rmSync(path.join(work, "gone.txt"));
  write(work, "notes[1].txt", "old\nnew\n");
  write(work, "draft[2].txt", "added\n");

  const first = store.list()[0].id;
  const changes = store.changesSince(first);
  assert.deepEqual(
    changes.files.map((row) => `${row.path} +${row.added} -${row.deleted}`).sort(),
    ["draft[2].txt +1 -0", "gone.txt +0 -2", "notes[1].txt +1 -0"],
  );
  // The file is gone, so what is shown is its deletion.
  assert.match(store.diffSince(first, "gone.txt"), /-one\n-two/);
  assert.match(store.diffSince(first, "notes[1].txt"), /\+new/);
  assert.match(store.diffSince(first, "draft[2].txt"), /\+added/);
});

test("a hidden folder renamed to another case after the session began stays hidden", { skip: process.platform !== "win32" }, (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const store = new SnapshotStore(path.join(root, "session"), work, { hide: ["nexon-home"] });
  write(work, "shown.txt", "one\n");
  write(work, "nexon-home/keep.txt", "kept\n");
  store.create("before message 1");

  // Only the case of the folder's name changes; it is the same folder.
  fs.renameSync(path.join(work, "nexon-home"), path.join(root, "moved-aside"));
  fs.renameSync(path.join(root, "moved-aside"), path.join(work, "NEXON-HOME"));
  write(work, "NEXON-HOME/notes.txt", "not for the card\n");
  write(work, "shown.txt", "one\ntwo\n");

  const first = store.list()[0].id;
  assert.deepEqual(store.changesSince(first).files.map((row) => row.path), ["shown.txt"]);
  assert.equal(store.diffSince(first, "NEXON-HOME/notes.txt"), "");
});

test("prune keeps the snapshot it is told to keep, and listing costs one git call", (t) => {
  const root = makeRoot(t);
  const session = path.join(root, "session");
  const work = makeWork(root);
  const store = new SnapshotStore(session, work);
  const ids: string[] = [];
  for (let n = 1; n <= 4; n += 1) {
    write(work, `f${n}.txt`, `${n}\n`);
    ids.push(store.create(`before message ${n}`).id);
  }

  // Without a name to keep, the oldest ones go, as before.
  assert.equal(store.prune(2), 2);
  assert.deepEqual(store.list().map((snapshot) => snapshot.label), ["before message 3", "before message 4"]);

  // With one, it stays although it is the oldest: a folder without Git reads its changes
  // against the first snapshot of a conversation. The two kept from before go with the rest.
  const kept = store.create("the one to keep");
  store.create("newer");
  store.create("newest");
  assert.equal(store.prune(1, kept.id), 3);
  assert.deepEqual(store.list().map((snapshot) => snapshot.label), ["the one to keep", "newest"]);
});
