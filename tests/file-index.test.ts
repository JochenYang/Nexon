import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { FileIndex, FILE_INDEX_CACHE_LIMIT, clearFileIndexes, fileIndexFor, gitListingArgs } from "../src/file-index.js";
import { resolveTrustedBinary } from "../src/trusted-bin.js";

const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // A leftover temp folder must not fail the run.
    }
  }
});

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-file-index-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function write(root: string, relative: string, text: string): void {
  const file = path.join(root, ...relative.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

function gitInit(root: string): void {
  execFileSync("git", ["init", "-q"], { cwd: root, windowsHide: true });
}

function hasRipgrep(): boolean {
  try {
    resolveTrustedBinary("rg", process.cwd());
    return true;
  } catch {
    return false;
  }
}

test("the listing comes from git ls-files and leaves ignored files out", async () => {
  const root = tmp("git");
  gitInit(root);
  write(root, "tracked.txt", "one\n");
  write(root, "src/deep.ts", "two\n");
  write(root, ".gitignore", "ignored.txt\n");
  write(root, "untracked.txt", "three\n");
  write(root, "ignored.txt", "four\n");
  write(root, "secrets.json", "{\"token\":\"x\"}\n");
  write(root, "sub/my.cnf", "[client]\npassword=x\n");
  execFileSync("git", ["add", "tracked.txt", "src/deep.ts", ".gitignore"], { cwd: root, windowsHide: true });

  const listing = await new FileIndex({ cwd: root }).list();
  assert.equal(listing.source, "git", "a work tree is listed by git");
  assert.equal(listing.degraded, false, "a full git listing is not a degraded one");
  assert.equal(listing.indexed, false, "a handful of files needs no lookup index");
  assert.ok(listing.files.includes("tracked.txt"));
  assert.ok(listing.files.includes("src/deep.ts"));
  assert.ok(listing.files.includes("untracked.txt"), "untracked files are candidates too");
  assert.equal(listing.files.includes("ignored.txt"), false, "the repository's own ignore rules apply");
  assert.equal(listing.files.includes("secrets.json"), false, "a secrets store is not a candidate");
  assert.equal(listing.files.includes("sub/my.cnf"), false, "a database client config is not a candidate");
});

test("the git call is pinned: fsmonitor and hooks are off, the safe directory is one folder, one thread", () => {
  const cwd = path.resolve(process.cwd());
  const args = gitListingArgs(cwd);
  assert.ok(args.includes("--no-optional-locks"), "git may not rewrite the index on a read");
  assert.ok(args.some((arg) => arg.startsWith("core.hooksPath=")), "no hook may be configured to run");
  assert.ok(args.includes("core.fsmonitor=false"), "a configured fsmonitor program must not run");
  assert.ok(args.includes("core.untrackedCache=false"), "the listing may not write the repository cache");
  assert.ok(args.includes(`safe.directory=${cwd}`), "only the listed folder is made safe");
  assert.equal(args.includes("safe.directory=*"), false, "no other repository borrows the exception");
  assert.ok(args.includes("index.threads=1"), "the index is read with one thread");
  assert.ok(args.includes("ls-files"), "the list is git ls-files");
});

test("a repository whose .git/config names an fsmonitor program does not run it", async () => {
  const root = tmp("fsmonitor");
  gitInit(root);
  write(root, "a.txt", "one\n");
  const marker = path.join(root, "marker.txt");
  const program = path.join(root, process.platform === "win32" ? "fsmonitor.cmd" : "fsmonitor.sh");
  // The program is started from the service's folder, not from the repository, so the marker is
  // named by absolute path: a relative one would land somewhere else and hide a real run.
  fs.writeFileSync(
    program,
    process.platform === "win32"
      ? `@echo off\r\necho ran > "${marker}"\r\n`
      : `#!/bin/sh\necho ran > "${marker}"\n`,
    "utf8",
  );
  if (process.platform !== "win32") fs.chmodSync(program, 0o755);
  // Git's config syntax treats `\` as an escape, so the program is named with `/` separators;
  // written the Windows way, git would mangle the path and never run anything.
  execFileSync("git", ["config", "core.fsmonitor", program.split(path.sep).join("/")], { cwd: root, windowsHide: true });
  assert.equal(fs.existsSync(marker), false, "the program has not run yet");

  await new FileIndex({ cwd: root }).list();
  assert.equal(fs.existsSync(marker), false, "the listing did not run a program found in the repository's config");
});

test("a folder that is not a repository falls back to a shallow walk and says so", async () => {
  const root = tmp("walk");
  write(root, "note.md", "text\n");
  write(root, "sub/deep.js", "text\n");

  const listing = await new FileIndex({ cwd: root }).list();
  assert.equal(listing.source, "walk", "without git the bounded walk lists the folder");
  assert.equal(listing.degraded, true, "the page must know this is a shallow list");
  assert.match(String(listing.note), /git could not list/i, "the answer says what happened");
  assert.doesNotMatch(String(listing.note), /not a git repository/i,
    "git being unable to list is not the same as the folder not being a repository");
  assert.ok(listing.files.includes("note.md"));
  assert.ok(listing.files.includes("sub/deep.js"));
});

test("the lookup index is built only at the threshold", async () => {
  const root = tmp("threshold");
  gitInit(root);
  write(root, "a.txt", "a\n");
  write(root, "b.txt", "b\n");
  write(root, "c.txt", "c\n");

  const built = await new FileIndex({ cwd: root, entryThreshold: 3 }).list();
  assert.equal(built.indexed, true, "three entries reach a threshold of three");
  const plain = await new FileIndex({ cwd: root, entryThreshold: 4 }).list();
  assert.equal(plain.indexed, false, "three entries do not reach a threshold of four");
});

test("an oversized repository degrades to a shallow list with a reason", async () => {
  const root = tmp("oversized");
  gitInit(root);
  write(root, "a.txt", "a\n");
  write(root, "b.txt", "b\n");
  write(root, "c.txt", "c\n");

  const listing = await new FileIndex({ cwd: root, maxEntries: 2, shallowLimit: 1 }).list();
  assert.equal(listing.degraded, true);
  assert.equal(listing.truncated, true, "the list is shorter than the folder");
  assert.equal(listing.files.length, 1, "a shallow list carries its own limit");
  assert.equal(listing.total, 3, "the real entry count is still reported");
  assert.match(String(listing.note), /showing the first 1/i, "the note says how much of the folder is shown");
});

test("a mention matches a case-insensitive substring and reports the full match count", async () => {
  const root = tmp("mention");
  gitInit(root);
  write(root, "src/alpha.ts", "x\n");
  write(root, "src/beta.ts", "x\n");
  write(root, "src/AlphaUtil.ts", "x\n");

  const found = await new FileIndex({ cwd: root }).mention("ALPHA", 1);
  assert.equal(found.matched, 2, "both matches are counted before the limit");
  assert.equal(found.files.length, 1, "the answer is cut at the limit");
  assert.ok(found.files[0].toLowerCase().includes("alpha"));
});

test("content search is ripgrep JSON, literal, and never names a credential file", async (t) => {
  if (!hasRipgrep()) {
    t.skip("ripgrep is not installed here");
    return;
  }
  const root = tmp("search");
  write(root, "notes/a.txt", "first line\nthe target word\n");
  write(root, "secret.pem", "the target word\n");
  write(root, "secrets.json", "the target word\n");
  write(root, "sub/my.cnf", "the target word\n");
  write(root, "literal.txt", "a+b\n");
  write(root, "other.txt", "aab\n");

  const index = new FileIndex({ cwd: root });
  const found = await index.search("target");
  assert.equal(found.engine, "ripgrep");
  assert.equal(found.degraded, false);
  assert.ok(found.matches.some((match) => match.path === "notes/a.txt" && match.line === 2));
  for (const hidden of ["secret.pem", "secrets.json", "sub/my.cnf"]) {
    assert.equal(found.matches.some((match) => match.path === hidden), false,
      `${hidden} is not offered as a candidate, even locally`);
  }

  const literal = await index.search("a+b");
  assert.deepEqual(literal.matches.map((match) => match.path), ["literal.txt"],
    "the query is matched as text, not as a regular expression");

  const none = await index.search("a word that is not there");
  assert.deepEqual(none.matches, []);
  assert.equal(none.degraded, false, "a clean zero is a healthy answer");
});

test("the shared index map is bounded and drops the folder used longest ago", () => {
  clearFileIndexes();
  const dirs = Array.from({ length: FILE_INDEX_CACHE_LIMIT + 2 }, () => tmp("lru"));
  const first = fileIndexFor(dirs[0]);
  for (const dir of dirs.slice(1)) fileIndexFor(dir);
  assert.notEqual(fileIndexFor(dirs[0]), first, "the oldest folder was evicted instead of kept forever");
  const last = fileIndexFor(dirs[dirs.length - 1]);
  assert.equal(fileIndexFor(dirs[dirs.length - 1]), last, "a recent folder keeps its index");
  clearFileIndexes();
});

test("a repository that points its worktree elsewhere does not list that folder", async () => {
  const root = tmp("worktree");
  const outside = tmp("worktree-outside");
  gitInit(root);
  write(root, "inside.txt", "in\n");
  write(outside, "outside.txt", "secret\n");
  // Git's config syntax treats `\` as an escape; the worktree is named with `/` separators.
  execFileSync("git", ["config", "core.worktree", outside.split(path.sep).join("/")], { cwd: root, windowsHide: true });

  const listing = await new FileIndex({ cwd: root }).list();
  assert.equal(listing.source, "walk", "a redirected worktree is not trusted as a git listing");
  assert.match(String(listing.note), /worktree/i, "the note names the redirection, not a missing repository");
  assert.equal(listing.files.includes("outside.txt"), false, "a file the person never opened is not named");
  assert.equal(listing.files.includes("inside.txt"), true, "the folder itself is still listed");
});

test("credential stores are neither listed nor searched in a folder git does not know", async (t) => {
  if (!hasRipgrep()) {
    t.skip("ripgrep is not installed here");
    return;
  }
  const root = tmp("walk-credentials");
  const hidden = [
    "application_default_credentials.json",
    "terraform.tfstate",
    "vault.kdbx",
    "Login Data",
    "Cookies",
    "Local State",
    ".yarnrc.yml",
    "session.har",
    "deploy.publishsettings",
    "sub/my.cnf",
    "credentials.tfrc.json",
    "prod.tfstate.backup",
    "logins.json",
    "key4.db",
    "id_ed25519_sk",
  ];
  for (const name of hidden) write(root, name, "the target word\n");
  write(root, "keep.txt", "the target word\n");

  const index = new FileIndex({ cwd: root });
  const listed = new Set((await index.mention("")).files);
  assert.ok(listed.has("keep.txt"), "an ordinary file is still a candidate");
  for (const name of hidden) {
    assert.equal(listed.has(name), false, `${name} is not listed by the walk`);
  }
  const found = await index.search("target");
  for (const name of hidden) {
    assert.equal(found.matches.some((match) => match.path === name), false, `${name} is not searched`);
  }
});

test("the shared index map drops folders when the paths held together exceed the total", async () => {
  clearFileIndexes();
  const dirs = [tmp("total-a"), tmp("total-b"), tmp("total-c")];
  for (const dir of dirs) {
    write(dir, "one.txt", "1\n");
    write(dir, "two.txt", "2\n");
    write(dir, "three.txt", "3\n");
  }
  const first = fileIndexFor(dirs[0], { totalEntriesLimit: 4 });
  await first.list();
  const second = fileIndexFor(dirs[1], { totalEntriesLimit: 4 });
  await second.list();
  const third = fileIndexFor(dirs[2], { totalEntriesLimit: 4 });
  await third.list();

  assert.notEqual(fileIndexFor(dirs[0]), first,
    "the oldest listing was dropped once the held paths went over the total");
  assert.equal(fileIndexFor(dirs[2]), third, "the folder that just listed is kept");
  clearFileIndexes();
});

test("a subdirectory of a repository is listed by git and keeps the ignore rules", async () => {
  const root = tmp("subdir");
  gitInit(root);
  write(root, ".gitignore", "ignored.txt\n");
  write(root, "root.txt", "r\n");
  write(root, "packages/app/a.txt", "a\n");
  write(root, "packages/app/ignored.txt", "i\n");
  write(root, "packages/app/sub/b.txt", "s\n");

  const listing = await new FileIndex({ cwd: path.join(root, "packages", "app") }).list();
  assert.equal(listing.source, "git", "a folder below the worktree root is still a git folder");
  assert.equal(listing.degraded, false, "nothing is degraded for a subdirectory");
  assert.deepEqual([...listing.files].sort(), ["a.txt", "sub/b.txt"],
    "the listing is limited to the folder and keeps the repository's ignore rules");
});

test("a subdirectory whose root redirects the worktree again lists only its own files", async () => {
  const root = tmp("double");
  const a = path.join(root, "A");
  const b = path.join(root, "B");
  const cwd = path.join(a, "project");
  fs.mkdirSync(cwd, { recursive: true });
  write(a, "inside-root.txt", "a\n");
  write(cwd, "inside.txt", "mine\n");
  write(b, "project/s1.txt", "not mine\n");

  // The folder's own repository points its worktree at A; A's repository points its worktree at B.
  gitInit(cwd);
  execFileSync("git", ["config", "core.worktree", a.split(path.sep).join("/")], { cwd, windowsHide: true });
  gitInit(a);
  execFileSync("git", ["config", "core.worktree", b.split(path.sep).join("/")], { cwd: a, windowsHide: true });

  const listing = await new FileIndex({ cwd }).list();
  assert.equal(listing.source, "walk", "a worktree that moves twice is not trusted as a git listing");
  assert.match(String(listing.note), /worktree/i);
  assert.ok(listing.files.includes("inside.txt"), "the folder's own file is listed");
  assert.equal(listing.files.includes("s1.txt"), false, "a file of the redirected folder is not named");
});

test("a case-only rename in the index does not drop the folder's files", async (t) => {
  if (process.platform !== "win32") {
    t.skip("case-only names are distinct on this platform");
    return;
  }
  const root = tmp("case");
  gitInit(root);
  write(root, "SubDir/a.txt", "x\n");
  execFileSync("git", ["add", "SubDir/a.txt"], { cwd: root, windowsHide: true });
  const middle = path.join(root, ".case-middle");
  fs.renameSync(path.join(root, "SubDir"), middle);
  fs.renameSync(middle, path.join(root, "subdir"));

  const listing = await new FileIndex({ cwd: path.join(root, "subdir") }).list();
  assert.equal(listing.source, "git", "a renamed folder is still a git folder");
  assert.deepEqual(listing.files, ["a.txt"], "the listing is not dropped because the index spells the name differently");
});

test("a large listing checks the paths it returns, not every entry it holds", async () => {
  const root = tmp("shallow-cost");
  gitInit(root);
  for (let index = 0; index < 40; index += 1) write(root, `file-${index}.txt`, "x\n");

  // Every check the listing or an answer makes on the disk: a directory look and a realpath.
  const originalLstat = fs.promises.lstat;
  const originalRealpath = fs.promises.realpath;
  let checks = 0;
  fs.promises.lstat = (async (...args: Parameters<typeof originalLstat>) => {
    checks += 1;
    return originalLstat(...args);
  }) as typeof fs.promises.lstat;
  fs.promises.realpath = (async (...args: Parameters<typeof originalRealpath>) => {
    checks += 1;
    return originalRealpath(...args);
  }) as typeof fs.promises.realpath;
  try {
    const index = new FileIndex({ cwd: root, maxEntries: 5, shallowLimit: 2 });
    const listing = await index.list();
    assert.equal(listing.files.length, 2, "the oversized repository is cut to its shallow list");
    assert.ok(checks <= 2, `listing checked ${checks} paths for the 2 it returned`);

    checks = 0;
    const mentioned = await index.mention("", 2);
    assert.equal(mentioned.files.length, 2);
    assert.ok(checks <= 2, `mention checked ${checks} paths for the 2 it returned`);

    fs.rmSync(path.join(root, "file-0.txt"));
    const gone = await index.mention("file-0", 2);
    assert.deepEqual(gone.files, [], "a path the folder no longer holds is not offered");
  } finally {
    fs.promises.lstat = originalLstat;
    fs.promises.realpath = originalRealpath;
  }
});

test("a junction inside the folder does not add the names it points at", async (t) => {
  if (process.platform !== "win32") {
    t.skip("junctions are a Windows feature");
    return;
  }
  const root = tmp("junction");
  const outside = tmp("junction-outside");
  gitInit(root);
  write(root, "inside.txt", "mine\n");
  write(outside, "public.html", "elsewhere\n");
  const link = path.join(root, "link");
  try {
    fs.symlinkSync(outside, link, "junction");
  } catch {
    t.skip("creating a junction is not permitted here");
    return;
  }

  const listing = await new FileIndex({ cwd: root }).list();
  assert.equal(listing.source, "git");
  assert.ok(listing.files.includes("inside.txt"), "the folder's own file is listed");
  assert.equal(listing.files.some((file) => file.startsWith("link/")), false,
    "a file reached through a junction belongs to the folder it points at, not this one");
});
