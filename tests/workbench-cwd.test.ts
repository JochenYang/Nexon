import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startServer } from "../src/server.js";
import { SessionStore } from "../src/session.js";

/** Run git directly for test setup, so assertions only exercise the service under test. */
function raw(cwd: string, args: string[]): string {
  const run = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env }, windowsHide: true });
  assert.equal(run.status, 0, `git ${args.join(" ")} failed: ${run.stderr}`);
  return run.stdout ?? "";
}

function createRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-cwd-"));
  raw(dir, ["init", "-q", "."]);
  raw(dir, ["config", "user.email", "test@example.com"]);
  raw(dir, ["config", "user.name", "Test User"]);
  raw(dir, ["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(dir, "base.txt"), "base\n");
  raw(dir, ["add", "-A"]);
  raw(dir, ["commit", "-q", "-m", "init"]);
  // An unstaged change in both repositories, so a stage is visible in either.
  fs.writeFileSync(path.join(dir, "base.txt"), "changed\n");
  return dir;
}

/** Whether the index holds a change for `rel`, as `git diff --cached` reports it. */
function staged(repo: string, rel: string): boolean {
  return raw(repo, ["diff", "--cached", "--name-only", "--", rel]).trim() !== "";
}

test("a workbench write acts on the folder in the query, not on the service's own folder", async (t) => {
  const service = createRepo();
  const other = createRepo();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexon-cwd-home-"));
  const store = new SessionStore(home);
  const running = await startServer({ store, cwd: service, mcp: false });
  t.after(() => {
    running.hub.close();
    running.http.close();
    for (const dir of [service, other, home]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const url = new URL(running.url);
  const origin = url.origin;
  const headers = {
    Authorization: `Bearer ${url.searchParams.get("token")!}`,
    "Content-Type": "application/json",
  };
  const post = (target: string, body: unknown) =>
    fetch(`${origin}/api/workbench/git${target}`, { method: "POST", headers, body: JSON.stringify(body) });

  // The folder in the query is the one that changes.
  const withQuery = await post(`?cwd=${encodeURIComponent(other)}`, { action: "stage", paths: ["base.txt"] });
  assert.equal(withQuery.status, 200);
  assert.equal(staged(other, "base.txt"), true, "the folder in the query was staged");
  assert.equal(staged(service, "base.txt"), false, "the service's own folder was left alone");

  // A folder sent only in the body is not read: the write falls back to the service's folder.
  // This is the trap the panel's client used to fall into, so the contract is pinned here.
  const bodyOnly = await post("", { action: "stage", paths: ["base.txt"], cwd: other });
  assert.equal(bodyOnly.status, 200);
  assert.equal(staged(service, "base.txt"), true, "the body-only folder was ignored");
});
