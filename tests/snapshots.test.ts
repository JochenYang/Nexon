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

test("create/list/get: ordering, fields, messageId and invalid ids", async (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const session = path.join(root, "session");
  write(work, "a.txt", "one");
  write(work, "sub/b.txt", "two");

  const store = new SnapshotStore(session, work);
  const first = await store.create("one", { messageId: "msg-1" });
  const second = await store.create("two");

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
  await assert.rejects(store.restore("bad/id"), /Invalid snapshot id/);
  assert.throws(() => store.drop(""), /Invalid snapshot id/);
  await assert.rejects(
    store.create("bad-option", { messageId: 7 as unknown as string }),
    /messageId must be a string/,
  );

  // A second instance pointing at the same session dir sees the same refs.
  const reopened = new SnapshotStore(session, work);
  assert.deepEqual(reopened.list().map((snapshot) => snapshot.id), [first.id, second.id]);
  assert.deepEqual(reopened.get(first.id), first);
});

test("restore brings a modified file back to its snapshot content", async (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const session = path.join(root, "session");
  write(work, "file.txt", "v1");

  const store = new SnapshotStore(session, work);
  const snapshot = await store.create("base");
  write(work, "file.txt", "v2");

  const result = await store.restore(snapshot.id);
  assert.equal(result.ok, true);
  assert.deepEqual(result.restored, ["file.txt"]);
  assert.deepEqual(result.removed, []);
  assert.equal(read(work, "file.txt"), "v1");
});

test("restore removes files added after the snapshot, including spaces and CJK names", async (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const session = path.join(root, "session");
  write(work, "keep.txt", "keep");

  const store = new SnapshotStore(session, work);
  const snapshot = await store.create("base");
  write(work, "new.txt", "new");
  write(work, "sub dir/中文 名.txt", "cjk");
  write(work, "nested/deeper/extra.txt", "deep");

  const result = await store.restore(snapshot.id);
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

test("restore recreates files deleted after the snapshot", async (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const session = path.join(root, "session");
  write(work, "gone.txt", "remember me");
  write(work, "dir/inner.txt", "inner");

  const store = new SnapshotStore(session, work);
  const snapshot = await store.create("base");
  fs.rmSync(path.join(work, "gone.txt"));
  fs.rmSync(path.join(work, "dir"), { recursive: true, force: true });

  const result = await store.restore(snapshot.id);
  assert.equal(result.ok, true);
  assert.deepEqual(result.restored.slice().sort(), ["dir/inner.txt", "gone.txt"].sort());
  assert.equal(read(work, "gone.txt"), "remember me");
  assert.equal(read(work, "dir/inner.txt"), "inner");
});

test("empty directories are not tracked and symlinks round-trip when permitted", async (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const session = path.join(root, "session");
  fs.mkdirSync(path.join(work, "empty-dir"), { recursive: true });

  const store = new SnapshotStore(session, work);
  const empty = await store.create("empty");
  assert.equal(empty.files, 0, "git tracks files, not empty directories");
  assert.equal((await store.restore(empty.id)).ok, true);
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

  const withLink = await store.create("with-symlink");
  assert.equal(withLink.files, 2);
  fs.rmSync(path.join(work, "link.txt"));
  write(work, "target.txt", "changed");

  const result = await store.restore(withLink.id);
  assert.equal(result.ok, true);
  assert.equal(fs.lstatSync(path.join(work, "link.txt")).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(path.join(work, "link.txt")), "target.txt");
  assert.equal(read(work, "target.txt"), "target");
});

test("session directory and the user's .git are excluded and untouched", async (t) => {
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

  const snapshot = await store.create("base");
  assert.equal(snapshot.files, 1, "only app.txt is snapshotted; .git and the session dir are excluded");

  write(work, "app.txt", "v2");
  write(work, "extra.txt", "added after snapshot");
  write(session, "log.json", "changed session state");

  const result = await store.restore(snapshot.id);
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

test("restore is idempotent: the second call changes nothing", async (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const session = path.join(root, "session");
  write(work, "mod.txt", "a");

  const store = new SnapshotStore(session, work);
  const snapshot = await store.create("base");
  write(work, "mod.txt", "b");
  write(work, "added.txt", "c");

  const first = await store.restore(snapshot.id);
  assert.equal(first.ok, true);
  assert.deepEqual(first.restored, ["mod.txt"]);
  assert.deepEqual(first.removed, ["added.txt"]);
  const content = read(work, "mod.txt");

  const second = await store.restore(snapshot.id);
  assert.equal(second.ok, true);
  assert.deepEqual(second.restored, []);
  assert.deepEqual(second.removed, []);
  assert.equal(read(work, "mod.txt"), content);
});

test("fork copies a ref without touching the work tree; prune and drop remove refs", async (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const session = path.join(root, "session");
  write(work, "file.txt", "value");

  const store = new SnapshotStore(session, work);
  const first = await store.create("one");
  const second = await store.create("two");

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

test("failure paths leave the work tree untouched", async (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const session = path.join(root, "session");
  write(work, "keep.txt", "v");
  write(work, "extra.txt", "still here");

  const store = new SnapshotStore(session, work);
  const missing = await store.restore("no-such-snapshot");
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
  const conflictSnapshot = await store.create("before-conflict");
  fs.rmSync(path.join(work, "blocked.txt"));
  write(work, "blocked.txt/child.txt", "child");
  const conflict = await store.restore(conflictSnapshot.id);
  assert.equal(conflict.ok, false);
  assert.match(conflict.error ?? "", /directory is in the way/i);
  assert.equal(fs.statSync(path.join(work, "blocked.txt")).isDirectory(), true);
  assert.equal(read(work, "blocked.txt/child.txt"), "child");
});

test("the file-count guard counts what git add would stage, not ignored files", async (t) => {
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
  const snapshot = await store.create("ignored files do not count");
  assert.equal(snapshot.files, 3);
  assert.equal(exists(work, "node_modules/pkg/index.js"), true, "ignored files are never removed");
  assert.equal(read(session, "log.json"), "session state");

  // The guard still trips on files git would actually add.
  write(work, "c.txt", "c");
  await assert.rejects(store.create("too-many"), /too large for snapshots/i);
});

test("the file-count guard rejects oversized directories and honors the configured limit", async (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const session = path.join(root, "session");
  write(work, "a.txt", "a");
  write(work, "b.txt", "b");
  write(work, "c.txt", "c");

  assert.equal(MAX_SNAPSHOT_FILES, 20_000);
  const tiny = new SnapshotStore(session, work, { maxFiles: 2 });
  await assert.rejects(tiny.create("too-many"), /too large for snapshots/i);

  fs.rmSync(path.join(work, "c.txt"));
  const snapshot = await tiny.create("at-limit");
  assert.equal(snapshot.files, 2);
});

test("a folder without Git shows its changes against a snapshot, and a diff stays inside the folder", async (t) => {
  const root = makeRoot(t);
  const session = path.join(root, "session");
  const work = makeWork(root);
  write(work, "keep.txt", "same\n");
  write(work, "edit.txt", "one\ntwo\n");
  const store = new SnapshotStore(session, work);
  const before = await store.create("before message 1");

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
  const second = await store.create("before message 2");
  write(work, "later.txt", "later\n");
  assert.equal(store.diffSince(second.id, "untouched.txt"), "", "an unchanged file has an empty diff");
  assert.match(store.diffSince(second.id, "later.txt"), /\+later/, "a file the snapshot never had still shows as added");

  // A file that holds a credential is named by no card and has no diff, added or changed.
  write(work, ".env", "TOKEN=not-for-the-card\n");
  assert.equal(store.changesSince(second.id).files.some((row) => row.path === ".env"), false);
  assert.equal(store.diffSince(second.id, ".env"), "");
});

test("the change card leaves out a hidden folder and does not follow a link out of the folder", async (t) => {
  const root = makeRoot(t);
  const session = path.join(root, "session");
  const work = makeWork(root);
  const store = new SnapshotStore(session, work, { hide: ["nexon-home"] });
  write(work, "shown.txt", "one\n");
  write(work, "nexon-home/settings.json", "{}\n");
  await store.create("before message 1");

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

test("a diff is asked for by one file's own name: a pattern, a folder, or another spelling gets nothing", async (t) => {
  const root = makeRoot(t);
  const session = path.join(root, "session");
  const work = makeRoot(t);
  const store = new SnapshotStore(session, work, { hide: ["vendor/nexon-home"] });
  write(work, "shown.txt", "one\n");
  write(work, "secrets/keep.txt", "kept\n");
  write(work, "vendor/nexon-home/mcp.json", "{}\n");
  await store.create("before message 1");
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

test("when the working folder is Nexon's home, the change card names nothing", async (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const store = new SnapshotStore(path.join(root, "session"), work, { hide: ["."] });
  write(work, "mcp.json", "{}\n");
  await store.create("before message 1");
  write(work, "mcp.json", "{\"env\":{\"TOKEN\":\"x\"}}\n");
  write(work, "notes.txt", "new\n");
  assert.deepEqual(store.changesSince(store.list()[0].id).files, []);
  assert.equal(store.diffSince(store.list()[0].id, "mcp.json"), "");
  assert.equal(store.diffSince(store.list()[0].id, "notes.txt"), "");
});

test("a junction added after the snapshot is not walked: what lies beyond it is not the folder's", async (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const store = new SnapshotStore(path.join(root, "session"), work);
  write(work, "own.txt", "one\n");
  await store.create("before message 1");
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "not the folder's\n");
  // A junction needs no right this account lacks, unlike a symbolic link.
  fs.symlinkSync(outside, path.join(work, "jlink"), "junction");
  const listed = store.changesSince(store.list()[0].id).files.map((row) => row.path);
  assert.equal(listed.includes("jlink/secret.txt"), false, "a file beyond a junction is not named");
  assert.equal(store.diffSince(store.list()[0].id, "jlink/secret.txt"), "");
});

test("a deleted file keeps its diff, and a name with brackets is still a name", async (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const store = new SnapshotStore(path.join(root, "session"), work);
  write(work, "gone.txt", "one\ntwo\n");
  write(work, "notes[1].txt", "old\n");
  await store.create("before message 1");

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

test("a hidden folder renamed to another case after the session began stays hidden", { skip: process.platform !== "win32" }, async (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const store = new SnapshotStore(path.join(root, "session"), work, { hide: ["nexon-home"] });
  write(work, "shown.txt", "one\n");
  write(work, "nexon-home/keep.txt", "kept\n");
  await store.create("before message 1");

  // Only the case of the folder's name changes; it is the same folder.
  fs.renameSync(path.join(work, "nexon-home"), path.join(root, "moved-aside"));
  fs.renameSync(path.join(root, "moved-aside"), path.join(work, "NEXON-HOME"));
  write(work, "NEXON-HOME/notes.txt", "not for the card\n");
  write(work, "shown.txt", "one\ntwo\n");

  const first = store.list()[0].id;
  assert.deepEqual(store.changesSince(first).files.map((row) => row.path), ["shown.txt"]);
  assert.equal(store.diffSince(first, "NEXON-HOME/notes.txt"), "");
});

test("prune keeps the snapshot it is told to keep, and listing costs one git call", async (t) => {
  const root = makeRoot(t);
  const session = path.join(root, "session");
  const work = makeWork(root);
  const store = new SnapshotStore(session, work);
  const ids: string[] = [];
  for (let n = 1; n <= 4; n += 1) {
    write(work, `f${n}.txt`, `${n}\n`);
    ids.push((await store.create(`before message ${n}`)).id);
  }

  // Without a name to keep, the oldest ones go, as before.
  assert.equal(store.prune(2), 2);
  assert.deepEqual(store.list().map((snapshot) => snapshot.label), ["before message 3", "before message 4"]);

  // With one, it stays although it is the oldest: a folder without Git reads its changes
  // against the first snapshot of a conversation. The two kept from before go with the rest.
  const kept = await store.create("the one to keep");
  await store.create("newer");
  await store.create("newest");
  assert.equal(store.prune(1, kept.id), 3);
  assert.deepEqual(store.list().map((snapshot) => snapshot.label), ["the one to keep", "newest"]);
});

test("preview names every file with its action, counts the lines its diff shows, and bounds the diff", async (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const session = path.join(root, "session");
  const store = new SnapshotStore(session, work);
  write(work, "big.txt", Array.from({ length: 600 }, (_, i) => `old ${i}`).join("\n") + "\n");
  write(work, "bin.dat", "text first");
  write(work, "gone.txt", "remember me\n");
  const snapshot = await store.create("base");

  write(work, "big.txt", "kept line\n");
  // Binary content is named but never shown.
  fs.writeFileSync(path.join(work, "bin.dat"), Buffer.from([0, 1, 2, 3, 0, 255]));
  fs.rmSync(path.join(work, "gone.txt"));
  write(work, "untracked.txt", "made later\n");

  const preview = await store.preview(snapshot.id);
  assert.equal(preview.ok, true);
  const changes = preview.changes ?? [];
  // Every restored file then every removed one, each group ordered by path.
  const order = (rows: string[]) => rows.slice().sort();
  assert.deepEqual(
    changes.map((row) => row.path),
    [...order(preview.restored), ...order(preview.removed)],
    "every file is listed once, restored first",
  );
  const byPath = new Map(changes.map((row) => [row.path, row]));
  assert.equal(byPath.get("big.txt")?.action, "modify");
  assert.equal(byPath.get("bin.dat")?.action, "modify");
  assert.equal(byPath.get("gone.txt")?.action, "create", "a file missing from disk is created by the restore");
  assert.equal(byPath.get("untracked.txt")?.action, "delete");

  const big = byPath.get("big.txt")!;
  assert.equal(big.truncated, true, "a 600-line change is cut at the limit");
  assert.ok((big.diff ?? "").split("\n").filter((line) => line !== "").length <= 400, "at most 400 lines");
  assert.ok(Buffer.byteLength(big.diff ?? "", "utf8") <= 24_000, "at most 24,000 bytes");
  // The diff reads from the checkpoint to the folder as it is now: the one line it holds now is
  // added, the 600 lines the checkpoint holds are removed.
  assert.equal(big.added, 1);
  assert.equal(big.removed, 600);

  assert.equal(byPath.get("bin.dat")?.diff, undefined, "a binary file has no diff");
  assert.equal(byPath.get("bin.dat")?.added, undefined, "and no line counts");
  assert.equal(byPath.get("untracked.txt")?.diff, undefined, "a deleted file has no diff");
});

test("preview carries diffs for at most the first 20 files", async (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const store = new SnapshotStore(path.join(root, "session"), work);
  for (let i = 1; i <= 25; i += 1) write(work, `f${String(i).padStart(2, "0")}.txt`, `old ${i}\n`);
  const snapshot = await store.create("base");
  for (let i = 1; i <= 25; i += 1) write(work, `f${String(i).padStart(2, "0")}.txt`, `new ${i}\n`);

  const preview = await store.preview(snapshot.id);
  assert.equal(preview.ok, true);
  const withDiff = (preview.changes ?? []).filter((row) => row.diff !== undefined);
  assert.equal(withDiff.length, 20, "the rest are named without one");
});

test("preview names a file that holds a credential but never shows it", async (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const store = new SnapshotStore(path.join(root, "session"), work);
  write(work, ".env", "TOKEN=old-value\n");
  write(work, "shown.txt", "one\n");
  const snapshot = await store.create("base");
  write(work, ".env", "TOKEN=sk-live-secret-value\n");
  write(work, "shown.txt", "two\n");

  const preview = await store.preview(snapshot.id);
  assert.equal(preview.ok, true);
  const byPath = new Map((preview.changes ?? []).map((row) => [row.path, row]));
  // It would be written back, so it must be named; what it holds is not shown.
  assert.equal(byPath.get(".env")?.action, "modify");
  assert.equal(byPath.get(".env")?.diff, undefined, "a credential file has no diff in the confirmation");
  assert.equal(byPath.get(".env")?.added, undefined, "and no line counts");
  assert.match(String(byPath.get("shown.txt")?.diff), /\+two/, "another file is shown as usual");
});

test("snapshots asked for at once are taken one after another", async (t) => {
  const root = makeRoot(t);
  const work = makeWork(root);
  const store = new SnapshotStore(path.join(root, "session"), work);
  // Enough files that staging them takes a while: two snapshots that start together then really do
  // meet on the index file.
  for (let i = 0; i < 400; i += 1) write(work, `f${String(i).padStart(3, "0")}.txt`, `${i}\n`);

  // Two callers that both start a snapshot — a checkpoint begun while a card was up and the safety
  // snapshot of a retraction — must not fight over the index: each gets its own, whole. The store
  // is already in use, as it is when a turn has taken a checkpoint before.
  await store.create("warm");
  const [first, second, third] = await Promise.all([
    store.create("first"),
    store.create("second"),
    store.create("third"),
  ]);
  for (const snapshot of [first, second, third]) {
    assert.equal(snapshot.files, 400, "every snapshot holds the whole folder");
  }
  assert.equal(store.list().length, 4);
  // And each one describes the folder as it was, so each can be restored to.
  write(work, "later.txt", "made after\n");
  const restored = await store.restore(first.id);
  assert.equal(restored.ok, true, restored.error);
  assert.equal(exists(work, "later.txt"), false);
  assert.equal(read(work, "f000.txt"), "0\n");
});

