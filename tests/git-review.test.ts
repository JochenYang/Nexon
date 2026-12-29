import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import * as git from "../src/git.js";
import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-review-"));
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

function find(listing: git.ReviewListing, rel: string): git.ReviewFile | undefined {
  return listing.files.find((file) => file.path === rel);
}

test("unstaged review lists tracked edits and untracked files with counts", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  write(repo, "base.txt", "changed\n");
  write(repo, "new.txt", "one\ntwo\n");
  write(repo, "新 名.txt", "v\n");

  const listing = git.review(repo, "unstaged");
  assert.ok(samePath(listing.root, repo), `unexpected root: ${listing.root}`);
  assert.equal(listing.base, null);
  assert.equal(listing.files.length, 3);

  const tracked = find(listing, "base.txt");
  assert.ok(tracked);
  assert.equal(tracked.index, " ");
  assert.equal(tracked.worktree, "M");
  assert.equal(tracked.from, "");
  assert.equal(tracked.untracked, false);
  assert.equal(tracked.binary, false);
  // Headers are not counted: exactly the one removed and the one added line.
  assert.equal(tracked.added, 1);
  assert.equal(tracked.removed, 1);
  assert.match(tracked.patch, /^diff --git /);
  assert.match(tracked.patch, /^\+changed$/m);
  assert.match(tracked.patch, /^-base$/m);

  const fresh = find(listing, "new.txt");
  assert.ok(fresh);
  assert.equal(fresh.index, "?");
  assert.equal(fresh.worktree, "?");
  assert.equal(fresh.untracked, true);
  assert.equal(fresh.added, 2);
  assert.equal(fresh.removed, 0);
  assert.match(fresh.patch, /^\+one$/m);
  assert.match(fresh.patch, /^\+two$/m);

  const unicode = find(listing, "新 名.txt");
  assert.ok(unicode);
  assert.equal(unicode.untracked, true);
  assert.equal(unicode.added, 1);
  assert.equal(unicode.removed, 0);
});

test("staged review lists only the staged file", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  write(repo, "base.txt", "staged change\n");
  assert.ok(git.stage(repo, ["base.txt"]).ok);
  write(repo, "new.txt", "untracked\n");

  const listing = git.review(repo, "staged");
  assert.equal(listing.files.length, 1);
  const file = find(listing, "base.txt");
  assert.ok(file);
  assert.equal(file.index, "M");
  assert.equal(file.worktree, " ");
  assert.equal(file.untracked, false);
  assert.equal(file.added, 1);
  assert.equal(file.removed, 1);
  assert.match(file.patch, /\+staged change/);

  // The untracked file has no index column, so it is not part of this view.
  assert.equal(find(listing, "new.txt"), undefined);
});

test("branch review diffs against the upstream and keeps deletions by path", (t) => {
  const repo = createRepo();
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-review-remote-"));
  t.after(() => cleanup(repo, remote));

  raw(remote, ["init", "-q", "--bare", "."]);
  const branch = raw(repo, ["branch", "--show-current"]).trim();
  write(repo, "gone.txt", "gone\n");
  write(repo, "old.txt", "old\n");
  fs.writeFileSync(path.join(repo, "blob.bin"), Buffer.from([0, 1, 2]));
  raw(repo, ["add", "-A"]);
  raw(repo, ["commit", "-q", "-m", "add gone"]);
  raw(repo, ["remote", "add", "origin", remote]);
  raw(repo, ["push", "-q", "-u", "origin", branch]);

  write(repo, "base.txt", "feature change\n");
  fs.rmSync(path.join(repo, "gone.txt"));
  raw(repo, ["mv", "old.txt", "new.txt"]);
  fs.writeFileSync(path.join(repo, "blob.bin"), Buffer.from([0, 3, 4]));
  write(repo, "extra.txt", "x\ny\n");
  raw(repo, ["add", "-A"]);
  raw(repo, ["commit", "-q", "-m", "feature work"]);

  const listing = git.review(repo, "branch");
  assert.equal(listing.base, `origin/${branch}`);
  assert.deepEqual(listing.files.map((file) => file.path).sort(), ["base.txt", "blob.bin", "extra.txt", "gone.txt", "new.txt"]);

  const edited = find(listing, "base.txt");
  assert.ok(edited);
  assert.equal(edited.index, "");
  assert.equal(edited.worktree, "");
  assert.equal(edited.untracked, false);
  assert.equal(edited.added, 1);
  assert.equal(edited.removed, 1);

  const deleted = find(listing, "gone.txt");
  assert.ok(deleted);
  assert.equal(deleted.added, 0);
  assert.equal(deleted.removed, 1);
  assert.match(deleted.patch, /^\+\+\+ \/dev\/null$/m);

  const added = find(listing, "extra.txt");
  assert.ok(added);
  assert.equal(added.added, 2);
  assert.equal(added.removed, 0);

  const renamed = find(listing, "new.txt");
  assert.ok(renamed);
  assert.equal(renamed.from, "old.txt");
  assert.equal(renamed.added, 0);
  assert.equal(renamed.removed, 0);
  assert.match(renamed.patch, /^rename from old\.txt$/m);

  const binary = find(listing, "blob.bin");
  assert.ok(binary, "a binary file's path comes from the diff header");
  assert.equal(binary.binary, true);
  assert.equal(binary.added, 0);
  assert.equal(binary.removed, 0);
});

test("branch review reports no base when no upstream or trunk exists", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  // Rename the starting branch so none of the conventional candidates exists.
  raw(repo, ["branch", "-m", "solo"]);
  const listing = git.review(repo, "branch");
  assert.equal(listing.base, null);
  assert.deepEqual(listing.files, []);

  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-review-plain-"));
  t.after(() => cleanup(plain));
  assert.deepEqual(git.review(plain, "unstaged"), { root: "", branch: "", base: null, files: [], truncated: false });
});

test("applyHunk moves a file through index and work tree, and discard restores it", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  write(repo, "base.txt", "changed\n");
  const patch = find(git.review(repo, "unstaged"), "base.txt")?.patch;
  assert.ok(patch);

  const staged = git.applyHunk(repo, patch, "stage");
  assert.ok(staged.ok, staged.error);
  let state = git.status(repo);
  assert.equal(state.files.find((file) => file.path === "base.txt")?.index, "M");
  assert.equal(state.files.find((file) => file.path === "base.txt")?.worktree, " ");
  assert.match(git.diff(repo, { staged: true }), /\+changed/);

  const stagedPatch = find(git.review(repo, "staged"), "base.txt")?.patch;
  assert.ok(stagedPatch);
  const unstaged = git.applyHunk(repo, stagedPatch, "unstage");
  assert.ok(unstaged.ok, unstaged.error);
  state = git.status(repo);
  assert.equal(state.files.find((file) => file.path === "base.txt")?.index, " ");
  assert.equal(state.files.find((file) => file.path === "base.txt")?.worktree, "M");

  const discarded = git.applyHunk(repo, patch, "discard");
  assert.ok(discarded.ok, discarded.error);
  assert.equal(read(repo, "base.txt"), "base\n");
  assert.equal(git.status(repo).files.length, 0);

  // A removed line whose text starts with "-- " is file content, not a header path: not refused.
  write(repo, "doc.txt", "-- a/../../x\n");
  raw(repo, ["add", "doc.txt"]);
  raw(repo, ["commit", "-q", "-m", "doc"]);
  write(repo, "doc.txt", "changed\n");
  const docPatch = find(git.review(repo, "unstaged"), "doc.txt")?.patch;
  assert.ok(docPatch);
  const docDiscard = git.applyHunk(repo, docPatch, "discard");
  assert.ok(docDiscard.ok, docDiscard.error);
  assert.equal(read(repo, "doc.txt"), "-- a/../../x\n");
});

test("applyHunk returns git's refusal when the context no longer matches", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  write(repo, "base.txt", "first edit\n");
  const patch = find(git.review(repo, "unstaged"), "base.txt")?.patch;
  assert.ok(patch);
  write(repo, "base.txt", "second edit\n");

  const result = git.applyHunk(repo, patch, "discard");
  assert.equal(result.ok, false);
  assert.ok(result.error.length > 0);
  assert.equal(read(repo, "base.txt"), "second edit\n");
});

test("applyHunk refuses bad patches without running git", (t) => {
  const repo = createRepo();
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-review-plain-"));
  t.after(() => cleanup(repo, plain));

  const header = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+x\n";
  const cases: Array<[string, string, git.GitResult]> = [
    ["not a repository", header, git.applyHunk(plain, header, "stage")],
    ["empty", "", git.applyHunk(repo, "", "stage")],
    ["not a patch", "just some text\n+not a patch\n", git.applyHunk(repo, "just some text\n+not a patch\n", "stage")],
    ["nul byte", "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+x\0y\n", git.applyHunk(repo, "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+x\0y\n", "stage")],
    ["over-long", "diff --git a/x b/x\n--- a/x\n+++ b/x\n" + "+x\n".repeat(400_000), git.applyHunk(repo, "diff --git a/x b/x\n--- a/x\n+++ b/x\n" + "+x\n".repeat(400_000), "stage")],
    ["absolute", "diff --git a/x b/x\n--- a/x\n+++ b//etc/passwd\n@@ -0,0 +1 @@\n+x\n", git.applyHunk(repo, "diff --git a/x b/x\n--- a/x\n+++ b//etc/passwd\n@@ -0,0 +1 @@\n+x\n", "stage")],
    ["drive letter", "diff --git a/x b/x\n--- a/x\n+++ b/C:/Windows/x\n@@ -0,0 +1 @@\n+x\n", git.applyHunk(repo, "diff --git a/x b/x\n--- a/x\n+++ b/C:/Windows/x\n@@ -0,0 +1 @@\n+x\n", "stage")],
    ["dot-dot side", "diff --git a/x b/x\n--- a/x\n+++ b/../outside\n@@ -0,0 +1 @@\n+x\n", git.applyHunk(repo, "diff --git a/x b/x\n--- a/x\n+++ b/../outside\n@@ -0,0 +1 @@\n+x\n", "stage")],
    ["dot-dot header", "diff --git a/../x b/../x\n--- /dev/null\n+++ b/../x\n@@ -0,0 +1 @@\n+x\n", git.applyHunk(repo, "diff --git a/../x b/../x\n--- /dev/null\n+++ b/../x\n@@ -0,0 +1 @@\n+x\n", "stage")],
    ["unknown mode", header, git.applyHunk(repo, header, "explode" as never)],
  ];
  for (const [label, , result] of cases) {
    assert.equal(result.ok, false, `expected refusal: ${label}`);
    assert.ok(result.error.length > 0, `expected a message: ${label}`);
  }
  assert.equal(fs.existsSync(path.join(repo, "..", "outside")), false);
  assert.equal(git.status(repo).files.length, 0);
});

test("a refused or failed patch never echoes a credential", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  const secret = "https://x-access-token:s3cr3t-review-token@127.0.0.1/repo.git";
  const patch = [
    "diff --git a/base.txt b/base.txt",
    "--- a/base.txt",
    "+++ b/base.txt",
    "@@ -1 +1 @@",
    "-does not match",
    `+${secret}`,
    "",
  ].join("\n");
  const result = git.applyHunk(repo, patch, "discard");
  assert.equal(result.ok, false);
  assert.doesNotMatch(result.output + result.error, /s3cr3t-review-token/);

  // A patch naming a credential in a path is refused by the path check, also without echoing it.
  const badPath = "diff --git a/https://user:s3cr3t-review-token@host/x b/https://user:s3cr3t-review-token@host/x\n";
  const refused = git.applyHunk(repo, badPath, "stage");
  const text = refused.ok ? refused.output : refused.output + refused.error;
  assert.doesNotMatch(text, /s3cr3t-review-token/);
});

test("routes: git-review returns the listing, and bad sources and modes are 400", async (t) => {
  const repo = createRepo();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-review-home-"));
  const store = new SessionStore(home);
  const running = await startServer({ store, cwd: repo, mcp: false });
  t.after(() => {
    running.hub.close();
    running.http.close();
    cleanup(repo, home);
  });

  const url = new URL(running.url);
  const origin = url.origin;
  const auth = { Authorization: `Bearer ${url.searchParams.get("token")!}` };
  const headers = { ...auth, "Content-Type": "application/json" };
  const reviewUrl = (source: string) =>
    `${origin}/api/workbench/git-review?cwd=${encodeURIComponent(repo)}${source ? `&source=${source}` : ""}`;

  write(repo, "base.txt", "changed\n");
  write(repo, "new.txt", "one\ntwo\n");

  let res = await fetch(reviewUrl("unstaged"), { headers: auth });
  assert.equal(res.status, 200);
  const listing = await res.json() as git.ReviewListing;
  assert.ok(listing.files.some((file) => file.path === "base.txt" && file.added === 1 && file.removed === 1));
  assert.ok(listing.files.some((file) => file.path === "new.txt" && file.untracked && file.added === 2));

  res = await fetch(reviewUrl(""), { headers: auth });
  assert.equal(res.status, 400);
  res = await fetch(reviewUrl("bogus"), { headers: auth });
  assert.equal(res.status, 400);

  const patch = listing.files.find((file) => file.path === "base.txt")!.patch;
  res = await fetch(`${origin}/api/workbench/git?cwd=${encodeURIComponent(repo)}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "apply-hunk", mode: "bogus", patch }),
  });
  assert.equal(res.status, 400);

  res = await fetch(`${origin}/api/workbench/git?cwd=${encodeURIComponent(repo)}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "apply-hunk", mode: "stage", patch }),
  });
  assert.equal(res.status, 200);
  const answer = await res.json() as { ok: boolean; status: { files: Array<{ path: string; index: string }> } };
  assert.equal(answer.ok, true);
  assert.equal(answer.status.files.find((file) => file.path === "base.txt")?.index, "M");

  res = await fetch(reviewUrl("staged"), { headers: auth });
  assert.equal(res.status, 200);
  const staged = await res.json() as git.ReviewListing;
  assert.deepEqual(staged.files.map((file) => file.path), ["base.txt"]);
});

test("a tracked file whose name has a space keeps its own patch", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  write(repo, "My Notes.md", "first\n");
  raw(repo, ["add", "-A"]);
  raw(repo, ["commit", "-q", "-m", "notes"]);
  write(repo, "My Notes.md", "first\nsecond\n");

  const listing = git.review(repo, "unstaged");
  const file = find(listing, "My Notes.md");
  assert.ok(file, `the file is missing from ${JSON.stringify(listing.files.map((row) => row.path))}`);
  // Git puts a TAB and a timestamp after a name with a space on the `---`/`+++` lines; the path
  // used to look the row up has to be the name alone.
  assert.equal(file.added, 1);
  assert.equal(file.removed, 0);
  assert.match(file.patch, /^\+second$/m);
  // Git writes the TAB after the name in the patch itself; what matters is that the row was found
  // under the name alone.
  assert.match(file.patch, /^--- a\/My Notes\.md\t/m);
});

test("a new folder is listed file by file, each with its own patch", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  write(repo, "fresh/one.txt", "one\ntwo\n");
  write(repo, "fresh/nested/two.txt", "three\n");

  const listing = git.review(repo, "unstaged");
  // Git's default names the folder as one entry with no diff of its own; every file must be
  // listed on its own so it can be read, staged and restored by path.
  assert.deepEqual(listing.files.map((file) => file.path).sort(), ["fresh/nested/two.txt", "fresh/one.txt"]);
  for (const file of listing.files) {
    assert.equal(file.untracked, true);
    assert.ok(file.patch.startsWith("diff --git "), `no patch for ${file.path}`);
    assert.ok(file.added > 0, `no counted lines for ${file.path}`);
  }
  const one = find(listing, "fresh/one.txt");
  assert.ok(one);
  assert.match(one.patch, /^\+one$/m);
  assert.equal(one.added, 2);
  assert.equal(one.removed, 0);
});

test("untracked files past the patch cap carry patchOmitted: limit and can be fetched by path", async (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  const count = 201;
  for (let i = 0; i < count; i++) {
    write(repo, `u-${String(i).padStart(3, "0")}.txt`, `content ${i}\n`);
  }

  const listing = await git.reviewAsync(repo, "unstaged");
  assert.equal(listing.files.length, count);
  assert.equal(listing.truncated, false);
  const patched = listing.files.filter((file) => file.patch.startsWith("diff --git "));
  assert.equal(patched.length, 200);
  for (const file of listing.files) {
    if (file.patch.startsWith("diff --git ")) assert.equal(file.patchOmitted, undefined);
  }
  const omitted = listing.files.filter((file) => file.patchOmitted === "limit");
  assert.equal(omitted.length, 1);
  const hidden = omitted[0];
  assert.equal(hidden.patch, "");
  assert.equal(hidden.untracked, true);

  const fetched = await git.reviewFilePatch(repo, "unstaged", hidden.path);
  assert.equal(fetched.ok, true);
  assert.match(fetched.ok ? fetched.patch : "", /^diff --git /);
  assert.match(fetched.ok ? fetched.patch : "", new RegExp(`\\+content ${Number(hidden.path.slice(2, 5))}`));
});

test("a patch over the size limit is marked too-large and refused by reviewFilePatch", async (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  // Over MAX_PATCH_CHARS (1,000,000) once git prefixes each added line.
  write(repo, "huge.txt", `${"x".repeat(100)}\n`.repeat(11_000));

  const listing = await git.reviewAsync(repo, "unstaged");
  const file = find(listing, "huge.txt");
  assert.ok(file);
  assert.equal(file.patch, "");
  assert.equal(file.patchOmitted, "too-large");

  const fetched = await git.reviewFilePatch(repo, "unstaged", "huge.txt");
  assert.equal(fetched.ok, false);
  assert.equal(fetched.ok ? "" : fetched.code, "too-large");
  assert.ok((fetched.ok ? "" : fetched.error).length > 0);
});

test("reviewFilePatch serves tracked staged, unstaged and branch patches and rejects bad paths", async (t) => {
  const repo = createRepo();
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-review-remote-"));
  t.after(() => cleanup(repo, remote));

  raw(remote, ["init", "-q", "--bare", "."]);
  const branchName = raw(repo, ["branch", "--show-current"]).trim();
  raw(repo, ["remote", "add", "origin", remote]);
  raw(repo, ["push", "-q", "-u", "origin", branchName]);

  write(repo, "base.txt", "feature change\n");
  raw(repo, ["add", "-A"]);
  raw(repo, ["commit", "-q", "-m", "feature"]);

  write(repo, "base.txt", "staged change\n");
  raw(repo, ["add", "base.txt"]);

  const staged = await git.reviewFilePatch(repo, "staged", "base.txt");
  assert.equal(staged.ok, true);
  assert.match(staged.ok ? staged.patch : "", /\+staged change/);

  const branch = await git.reviewFilePatch(repo, "branch", "base.txt");
  assert.equal(branch.ok, true);
  assert.match(branch.ok ? branch.patch : "", /\+feature change/);

  write(repo, "base.txt", "worktree change\n");
  const unstaged = await git.reviewFilePatch(repo, "unstaged", "base.txt");
  assert.equal(unstaged.ok, true);
  assert.match(unstaged.ok ? unstaged.patch : "", /\+worktree change/);

  for (const source of ["unstaged", "staged", "branch"] as const) {
    for (const badPath of ["../outside.txt", path.join(repo, "base.txt"), "missing.txt"]) {
      const result = await git.reviewFilePatch(repo, source, badPath);
      assert.equal(result.ok, false, `${source} accepted ${badPath}`);
      const code = result.ok ? "" : result.code;
      assert.ok(code === "outside" || code === "not-found", `unexpected code ${code}`);
      if (badPath === "missing.txt") assert.equal(code, "not-found");
      else assert.equal(code, "outside");
    }
  }
});

test("reviewFilePatch matches a literal file name, not a pathspec pattern", async (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));
  write(repo, "a[1].txt", "bracket\n");
  write(repo, "a1.txt", "plain\n");
  const bracket = await git.reviewFilePatch(repo, "unstaged", "a[1].txt");
  assert.equal(bracket.ok, true, bracket.ok ? "" : bracket.error);
  const patch = bracket.ok ? bracket.patch : "";
  assert.match(patch, /a\[1\]\.txt/, "the literal file is diffed");
  assert.match(patch, /\+bracket/);
  assert.doesNotMatch(patch, /\+plain/, "the pattern's other match is not included");
  const plain = await git.reviewFilePatch(repo, "unstaged", "a1.txt");
  assert.equal(plain.ok, true);
  assert.match(plain.ok ? plain.patch : "", /\+plain/);
});

test("reviewFilePatch reports no-repo outside a repository", async (t) => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-review-plain-"));
  t.after(() => cleanup(plain));
  const result = await git.reviewFilePatch(plain, "unstaged", "base.txt");
  assert.equal(result.ok, false);
  assert.equal(result.ok ? "" : result.code, "no-repo");
});

test("a tracked file keeps its own patch when the whole tree is diffed at once", (t) => {
  const repo = createRepo();
  t.after(() => cleanup(repo));

  write(repo, "base.txt", "changed\n");
  write(repo, "second.txt", "second\n");
  raw(repo, ["add", "second.txt"]);
  raw(repo, ["commit", "-q", "-m", "second"]);
  write(repo, "second.txt", "second changed\n");

  const listing = git.review(repo, "unstaged");
  assert.deepEqual(listing.files.map((file) => file.path).sort(), ["base.txt", "second.txt"]);
  const base = find(listing, "base.txt");
  const second = find(listing, "second.txt");
  assert.ok(base && second);
  // One file's patch never carries the other's lines.
  assert.ok(base.patch.includes("+changed") && !base.patch.includes("second changed"));
  assert.ok(second.patch.includes("+second changed") && !second.patch.includes("+changed"));
  assert.equal(base.added, 1);
  assert.equal(second.added, 1);
});
