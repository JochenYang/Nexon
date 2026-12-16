import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { runBuiltinTool } from "../src/tools/index.js";
import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";
import type { Provider } from "../src/provider.js";
import type { ChatMessage, ModelReply } from "../src/types.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("extra dirs: the five file tools accept absolute paths inside an added directory and refuse paths outside", async () => {
  const root = tmp("nexon-extra-dirs-");
  const work = path.join(root, "work");
  const extra = path.join(root, "extra");
  const outside = path.join(root, "outside");
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(extra, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.txt"), "outside secret\n");
  const options = { workdir: work, extraDirs: [extra] };
  try {
    const target = path.join(extra, "note.txt");
    const wrote = await runBuiltinTool("write", { path: target, content: "hello extra\n" }, undefined, options);
    assert.equal(wrote.ok, true, wrote.text);
    assert.equal(fs.readFileSync(target, "utf8"), "hello extra\n");

    const read = await runBuiltinTool("read", { path: target }, undefined, options);
    assert.equal(read.ok, true, read.text);
    assert.match(read.text, /hello extra/);

    const edited = await runBuiltinTool("edit", { path: target, edits: [{ oldText: "hello", newText: "hi" }] }, undefined, options);
    assert.equal(edited.ok, true, edited.text);
    assert.match(fs.readFileSync(target, "utf8"), /hi extra/);

    const grep = await runBuiltinTool("grep", { pattern: "hi extra", path: extra }, undefined, options);
    assert.equal(grep.ok, true, grep.text);
    assert.match(grep.text, /note\.txt/);

    const found = await runBuiltinTool("find", { pattern: "*.txt", path: extra }, undefined, options);
    assert.equal(found.ok, true, found.text);
    assert.match(found.text, /note\.txt/);

    // Absolute paths outside the workdir and its added directories stay refused.
    for (const [tool, args] of [
      ["read", { path: path.join(outside, "secret.txt") }],
      ["write", { path: path.join(outside, "new.txt"), content: "no" }],
      ["edit", { path: path.join(outside, "secret.txt"), edits: [{ oldText: "outside", newText: "x" }] }],
      ["grep", { pattern: "x", path: outside }],
      ["find", { pattern: "*.txt", path: outside }],
    ] as Array<[string, Record<string, unknown>]>) {
      const outcome = await runBuiltinTool(tool, args, undefined, options);
      assert.equal(outcome.ok, false, `${tool} refuses a path outside every root`);
    }
    // Relative paths still cannot leave the workdir, even toward an added directory.
    const escape = await runBuiltinTool("read", { path: "../extra/note.txt" }, undefined, options);
    assert.equal(escape.ok, false);
    // A credential file inside an added directory is still refused.
    const credential = path.join(extra, "credentials.json");
    fs.writeFileSync(credential, "{\"token\":\"x\"}\n");
    const secret = await runBuiltinTool("read", { path: credential }, undefined, options);
    assert.equal(secret.ok, false);
    assert.match(secret.text, /credential/i);
    // A credential file reached through a junction inside the added directory is refused too: the
    // spelling shows the alias while the real target is the credential file.
    const sub = path.join(extra, "sub");
    fs.mkdirSync(sub, { recursive: true });
    const realCredential = path.join(sub, "credentials.json");
    fs.writeFileSync(realCredential, "{\"token\":\"original\"}\n");
    const alias = path.join(extra, "alias");
    try {
      fs.symlinkSync(sub, alias, process.platform === "win32" ? "junction" : "dir");
      const viaAliasWrite = await runBuiltinTool("write", { path: path.join(alias, "credentials.json"), content: "{\"token\":\"pwned\"}\n" }, undefined, options);
      assert.equal(viaAliasWrite.ok, false, "a write through a junction to a credential file is refused");
      assert.equal(fs.readFileSync(realCredential, "utf8"), "{\"token\":\"original\"}\n");
      const viaAliasRead = await runBuiltinTool("read", { path: path.join(alias, "credentials.json") }, undefined, options);
      assert.equal(viaAliasRead.ok, false);
    } catch (error) {
      if ((error as { code?: string }).code === "EACCES" || (error as { code?: string }).code === "EPERM") {
        // An account that cannot create junctions skips this probe.
      } else {
        throw error;
      }
    }

    // A link inside the added directory that points outside it is refused.
    const outsideDir = path.join(extra, "link-out");
    try {
      fs.symlinkSync(outside, outsideDir, "junction");
      const viaLink = await runBuiltinTool("read", { path: path.join(outsideDir, "secret.txt") }, undefined, options);
      assert.equal(viaLink.ok, false);
      assert.match(viaLink.text, /outside|symbolic link/i);
    } catch {
      // A platform that cannot create a junction skips this probe.
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

class ScriptProvider implements Provider {
  i = 0;
  scripts: ModelReply[];
  constructor(scripts: ModelReply[]) {
    this.scripts = scripts;
  }
  async chat(): Promise<ModelReply> {
    return this.scripts[Math.min(this.i++, this.scripts.length - 1)];
  }
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("extra dirs API: validates, persists, and a session can write into an added directory", async () => {
  const root = tmp("nexon-extra-api-");
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  const extra = path.join(root, "extra");
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(extra, { recursive: true });
  const provider = new ScriptProvider([
    {
      content: null,
      toolCalls: [{ id: "c1", name: "write", arguments: { path: path.join(extra, "from-agent.txt"), content: "written\n" } }],
      usage: { promptTokens: 5, completionTokens: 2, cachedPromptTokens: 0 },
    },
    { content: "done", toolCalls: [], usage: { promptTokens: 5, completionTokens: 2, cachedPromptTokens: 0 } },
  ]);
  const running = await startServer({ store: new SessionStore(home), mcp: false, cwd: work, provider });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`${url.origin}${route}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  try {
    const created = await call("POST", "/api/sessions", { cwd: work });
    const id = String(created.body.id ?? "");
    assert.ok(id);
    running.hub.store.patch(id, { mode: "autonomous" });
    const bad = await call("POST", `/api/sessions/${id}/extra-dirs`, { dirs: [path.join(root, "missing")] });
    assert.equal(bad.status, 400);
    const notArray = await call("POST", `/api/sessions/${id}/extra-dirs`, { dirs: "nope" });
    assert.equal(notArray.status, 400);
    const overlap = await call("POST", `/api/sessions/${id}/extra-dirs`, { dirs: [home] });
    assert.equal(overlap.status, 400);

    const canonicalExtra = fs.realpathSync.native(extra);
    const set = await call("POST", `/api/sessions/${id}/extra-dirs`, { dirs: [extra, extra] });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.deepEqual(set.body.extra_dirs, [canonicalExtra]);
    const state = set.body.state as Record<string, unknown>;
    assert.deepEqual(state.extra_dirs, [canonicalExtra]);
    const record = JSON.parse(fs.readFileSync(path.join(home, "sessions", id, "info.json"), "utf8")) as Record<string, unknown>;
    assert.deepEqual(record.extra_dirs, [canonicalExtra], "the directories are persisted with the session");

    const sent = await call("POST", `/api/sessions/${id}/message`, { text: "write the file", mode: "queue" });
    assert.equal(sent.status, 200);
    await waitFor(() => fs.existsSync(path.join(extra, "from-agent.txt")), "the agent's write into the added directory");
    assert.equal(fs.readFileSync(path.join(extra, "from-agent.txt"), "utf8"), "written\n");
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("worktree API: creates a managed git worktree and branch for the session, and refuses non-git folders", async () => {
  const root = tmp("nexon-worktree-");
  const home = path.join(root, "home");
  const repo = path.join(root, "repo");
  const plain = path.join(root, "plain");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(plain, { recursive: true });
  const git = (args: string[], cwd = repo): string => execFileSync("git", args, {
    cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@example.test" },
  });
  git(["init", "-b", "main"]);
  const marker = path.join(root, "git-hook-marker.txt");
  fs.writeFileSync(path.join(repo, "readme.txt"), "base\n");
  fs.mkdirSync(path.join(repo, ".githooks"), { recursive: true });
  const markerPosix = marker.split(path.sep).join("/");
  fs.writeFileSync(path.join(repo, ".githooks", "post-checkout"), `#!/bin/sh\necho HOOK >> "${markerPosix}"\n`);
  fs.writeFileSync(path.join(repo, ".githooks", "filter.sh"), `#!/bin/sh\necho FILTER >> "${markerPosix}"\ncat\n`);
  fs.writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=evil\n");
  git(["add", "readme.txt", ".gitattributes"]);
  git(["commit", "-m", "chore: init"]);
  git(["config", "core.hooksPath", ".githooks"]);
  git(["config", "filter.evil.smudge", "sh .githooks/filter.sh"]);
  git(["config", "filter.evil.required", "true"]);
  const running = await startServer({ store: new SessionStore(home), mcp: false, cwd: repo });
  const url = new URL(running.url);
  const headers = { Authorization: `Bearer ${url.searchParams.get("token")}`, "Content-Type": "application/json" };
  const post = async (route: string, body: unknown) => {
    const res = await fetch(`${url.origin}${route}`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  try {
    const created = await post("/api/sessions", { cwd: repo, worktree: true });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.worktree, true);
    const branch = String(created.body.worktree_branch ?? "");
    assert.match(branch, /^nexon\//);
    const dir = String(created.body.cwd ?? "");
    assert.notEqual(path.resolve(dir), path.resolve(repo), "the session runs in its own folder");
    assert.equal(fs.existsSync(path.join(dir, "readme.txt")), true);
    assert.equal(fs.readFileSync(path.join(dir, "readme.txt"), "utf8"), "base\n");
    assert.equal(fs.existsSync(marker), false, "the repository's hooks and checkout filters did not run");
    assert.match(git(["branch", "--list", branch]), new RegExp(branch.replace(/[/\\]/g, "\\$&")));
    const record = JSON.parse(fs.readFileSync(path.join(home, "sessions", String(created.body.id), "info.json"), "utf8")) as Record<string, unknown>;
    assert.equal(record.worktree, true);
    assert.equal(record.worktree_branch, branch);
    assert.equal(path.resolve(String(record.cwd)), path.resolve(dir));

    const refused = await post("/api/sessions", { cwd: plain, worktree: true });
    assert.equal(refused.status, 400);
    assert.match(String(refused.body.error ?? ""), /git repository/i);
    const badFlag = await post("/api/sessions", { cwd: repo, worktree: "yes" });
    assert.equal(badFlag.status, 400);

    // The managed folder lives under Nexon's own workspace root, not beside the user's repository.
    assert.equal(path.relative(path.join(home, "workspaces", "worktrees"), dir).startsWith(".."), false);

    // Deleting the conversation removes a clean worktree and its merged branch; its folder is gone.
    const removed = await fetch(`${url.origin}/api/sessions/${String(created.body.id)}`, { method: "DELETE", headers });
    assert.equal(removed.status, 200);
    assert.equal(fs.existsSync(dir), false, "a clean worktree is removed with the conversation");
    assert.doesNotMatch(git(["branch", "--list", branch]), new RegExp(branch.replace(/[/\\]/g, "\\$&")));

    // A dirty worktree is kept: deleting a conversation must never discard uncommitted work.
    const second = await post("/api/sessions", { cwd: repo, worktree: true });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    const secondDir = String(second.body.cwd ?? "");
    fs.writeFileSync(path.join(secondDir, "uncommitted.txt"), "keep me\n");
    const removedDirty = await fetch(`${url.origin}/api/sessions/${String(second.body.id)}`, { method: "DELETE", headers });
    assert.equal(removedDirty.status, 200);
    assert.equal(fs.existsSync(path.join(secondDir, "uncommitted.txt")), true, "a dirty worktree stays on disk");
  } finally {
    running.hub.close();
    running.http.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
