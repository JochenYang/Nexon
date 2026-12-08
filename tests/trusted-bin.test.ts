import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { test } from "node:test";

import { filterEnv, runBash } from "../src/bash.js";
import { gitRoot } from "../src/controller.js";
import { runDoctor } from "../src/doctor.js";
import { runHooks } from "../src/hooks.js";
import { SnapshotStore } from "../src/snapshots.js";
import { gitEnvironment, resolveTrustedBinary } from "../src/trusted-bin.js";
import { runGrep } from "../src/tools/grep.js";

function tempDir(prefix = "nexon-bin-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

test("a git.exe or bash.exe in the workdir is never the binary that runs", async () => {
  const root = tempDir();
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  const originalPath = process.env.PATH;
  try {
    // Build the repository first, with the real git and the original PATH.
    fs.writeFileSync(path.join(work, "kept.txt"), "needle\n", "utf8");
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: work, stdio: "ignore" });
    } catch {
      // A machine without git still exercises the binary resolution and bash.
    }

    fs.writeFileSync(path.join(work, "git.exe"), "", "utf8");
    fs.writeFileSync(path.join(work, "bash.exe"), "", "utf8");
    process.env.PATH = work + path.delimiter + (originalPath ?? "");

    const git = resolveTrustedBinary("git", work);
    const gitRelative = path.relative(work, git);
    assert.ok(gitRelative.startsWith("..") || path.isAbsolute(gitRelative), `git resolved inside the workdir: ${git}`);

    const bash = resolveTrustedBinary("bash", work);
    const bashRelative = path.relative(work, bash);
    assert.ok(bashRelative.startsWith("..") || path.isAbsolute(bashRelative), `bash resolved inside the workdir: ${bash}`);

    const result = await runBash("printf trusted-bash", work, 5, filterEnv(process.env, { inherit: "all" }));
    assert.equal(result.exitCode, 0, result.output);
    assert.match(result.output, /trusted-bash/);

    const grep = await runGrep({ pattern: "needle" }, { workdir: work });
    assert.equal(grep.ok, true, grep.text);
    assert.match(grep.text, /kept\.txt:1: needle/);
    assert.ok(!grep.text.includes("未按 .gitignore 过滤"), "a real git listing ran, not the fallback walk");
  } finally {
    process.env.PATH = originalPath;
    cleanup(root);
  }
});

test("gitRoot, snapshots, hooks and doctor never run a git.exe or bash.exe from the folder", async (t) => {
  if (process.platform !== "win32") {
    // The lookup order that makes this dangerous is Windows': elsewhere a bare name is not taken
    // from the current directory, and the test above already covers the resolution rule itself.
    t.skip("a bare name is not taken from the current directory on this platform");
    return;
  }
  const root = tempDir();
  const work = path.join(root, "work");
  const session = path.join(root, "session");
  const home = path.join(root, "home");
  fs.mkdirSync(work);
  fs.mkdirSync(session);
  fs.mkdirSync(home);
  const originalPath = process.env.PATH;
  const originalCwd = process.cwd();
  try {
    // Real programs, so that "it did not run" cannot be confused with "it could not run".
    fs.copyFileSync(process.execPath, path.join(work, "git.exe"));
    fs.copyFileSync(process.execPath, path.join(work, "bash.exe"));

    // The control: with the folder on PATH, a bare name really does run the folder's copy.
    process.env.PATH = work + path.delimiter + (originalPath ?? "");
    const control = spawnSync("git", ["--version"], { cwd: work, encoding: "utf8" });
    assert.equal(control.status, 0, String(control.stderr));
    assert.match(String(control.stdout), /^v\d+\./);

    // With only the folder on PATH there is no git or shell outside it, and nothing inside it runs.
    process.env.PATH = work;
    assert.equal(gitRoot(work), null);

    const store = new SnapshotStore(session, work);
    await assert.rejects(store.create("first"), /was not found in PATH outside the working directory/);

    const hooks = await runHooks("PreToolUse", { tool: "bash" }, {
      cwd: work,
      specs: [{ event: "PreToolUse", command: "echo hi", source: "test", scope: "user" }],
    });
    assert.equal(hooks.length, 1);
    assert.equal(hooks[0].ok, false);
    assert.match(`${hooks[0].stderr} ${hooks[0].reason ?? ""}`, /was not found in PATH outside the working directory/);

    // The doctor resolves against the directory it is run from, so it is run from the folder.
    process.chdir(work);
    const checks = await runDoctor({ home });
    const git = checks.find((check) => check.name === "git");
    assert.equal(git?.ok, false);
    // The folder's copy was not run: had it been, node's version would have answered and the check
    // would have passed. It says instead which of the two problems it is.
    assert.match(String(git?.detail), /inside this folder/);
  } finally {
    process.chdir(originalCwd);
    process.env.PATH = originalPath;
    cleanup(root);
  }
});

test("git runs without the caller's location overrides, and keeps a global config outside the workdir", () => {
  const root = tempDir();
  const work = path.join(root, "work");
  const elsewhere = path.join(root, "elsewhere");
  fs.mkdirSync(work);
  fs.mkdirSync(elsewhere);
  const saved = {
    GIT_DIR: process.env.GIT_DIR,
    GIT_EXEC_PATH: process.env.GIT_EXEC_PATH,
    GIT_PAGER: process.env.GIT_PAGER,
    GIT_ASKPASS: process.env.GIT_ASKPASS,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  };
  try {
    process.env.GIT_DIR = path.join(work, "repo.git");
    process.env.GIT_EXEC_PATH = path.join(work, "exec");
    process.env.GIT_PAGER = path.join(work, "pager");
    process.env.GIT_ASKPASS = path.join(work, "askpass");
    // A config inside the folder the model can write is dropped; the person's own, outside it, stays.
    process.env.GIT_CONFIG_GLOBAL = path.join(work, "gitconfig");
    const inside = gitEnvironment(undefined, work);
    assert.equal(inside.GIT_DIR, undefined);
    assert.equal(inside.GIT_EXEC_PATH, undefined);
    assert.equal(inside.GIT_PAGER, undefined);
    assert.equal(inside.GIT_ASKPASS, undefined);
    assert.equal(inside.GIT_CONFIG_GLOBAL, undefined);
    assert.equal(inside.GIT_LITERAL_PATHSPECS, "1");

    process.env.GIT_CONFIG_GLOBAL = path.join(elsewhere, "gitconfig");
    assert.equal(gitEnvironment(undefined, work).GIT_CONFIG_GLOBAL, path.join(elsewhere, "gitconfig"));

    // A relative value is read by git against the directory it runs in: one that lands in the
    // workdir from there, or from the process's own directory, is dropped as well.
    process.env.GIT_CONFIG_GLOBAL = "gitconfig";
    assert.equal(gitEnvironment(undefined, work).GIT_CONFIG_GLOBAL, undefined);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    cleanup(root);
  }
});
