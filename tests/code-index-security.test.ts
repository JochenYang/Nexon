import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import { closeCodeIndexManagers, CodeIndexManager, scopeRefusal } from "../src/code-index/manager.js";
import { resolveTrustedBinary } from "../src/trusted-bin.js";
import { trustFolder } from "../src/session.js";

function realTemp(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function hasGit(): boolean {
  try {
    return resolveTrustedBinary("git", os.tmpdir()).length > 0;
  } catch {
    return false;
  }
}

test("a repository's core.fsmonitor is never executed while listing its files", async () => {
  const home = realTemp("nexon-ci-sec-home-");
  const root = realTemp("nexon-ci-sec-repo-");
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "a.ts"), "export function safe() { return 1; }\n");
  trustFolder(root, home);
  if (!hasGit()) {
    await closeCodeIndexManagers();
    return;
  }
  const git = resolveTrustedBinary("git", root);
  execFileSync(git, ["init", "-q", root], { windowsHide: true });
  const marker = path.join(root, "fsmonitor-ran");
  const hook = path.join(root, "hook.sh");
  fs.writeFileSync(hook, `#!/bin/sh\necho ran > "${marker.replace(/\\/g, "/")}"\n`);
  execFileSync(git, ["-C", root, "config", "core.fsmonitor", "./hook.sh"], { windowsHide: true });
  const manager = new CodeIndexManager({ home, config: () => ({ autoIndex: true, minFilesToAutoIndex: 1, maxFiles: 30000, exclude: [], maxIdleDays: 90, maxTotalMB: 0 }) });
  try {
    const view = await manager.ensureFresh(root, { maxWaitMs: 15000 });
    assert.equal(view.status?.state, "ready", JSON.stringify(view.status));
    assert.equal(fs.existsSync(marker), false, "the repository-configured fsmonitor program must not run");
    const result = await manager.runTool("code_index_lookup", { operation: "search", query: "safe" }, root);
    assert.equal(result.ok, true);
    assert.match(result.text, /src\/a\.ts/);
  } finally {
    await manager.close();
    await closeCodeIndexManagers();
  }
});

test("a junction replacing an indexed folder cannot leak property names from outside the root", async () => {
  const home = realTemp("nexon-ci-sec-home-");
  const root = realTemp("nexon-ci-sec-proj-");
  const outside = realTemp("nexon-ci-sec-out-");
  fs.mkdirSync(path.join(root, "src"));
  const outsideText = "export function safe() { const o = {}; return o.leakProp; }\n";
  const insideText = "export function safe() { return 1; }".padEnd(outsideText.length - 1, " ") + "\n";
  fs.writeFileSync(path.join(root, "src", "a.ts"), insideText);
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "a.ts"), outsideText);
  const original = fs.statSync(path.join(root, "src", "a.ts"));
  fs.utimesSync(path.join(outside, "a.ts"), original.atime, original.mtime);
  trustFolder(root, home);
  const manager = new CodeIndexManager({ home, config: () => ({ autoIndex: true, minFilesToAutoIndex: 1, maxFiles: 30000, exclude: [], maxIdleDays: 90, maxTotalMB: 0 }) });
  try {
    const built = await manager.ensureFresh(root, { maxWaitMs: 15000 });
    assert.equal(built.status?.state, "ready");
    // Replace the indexed folder with a junction to a folder outside the project, keeping the
    // same size and mtime so the stat scan sees no change and the index still lists src/a.ts.
    fs.rmSync(path.join(root, "src"), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(root, "src"), "junction");
    const fixed = fs.statSync(path.join(root, "src", "a.ts"));
    fs.utimesSync(path.join(outside, "a.ts"), original.atime, original.mtime);
    assert.equal(fixed.size, original.size);
    const result = await manager.runTool("code_index_lookup", { operation: "search", query: "leakProp" }, root);
    assert.doesNotMatch(result.text, /obj\.leakProp|property leakProp/);
  } finally {
    await manager.close();
    await closeCodeIndexManagers();
  }
});

test("credential-shaped paths (including cloud and shell stores) are recognised", async () => {
  const { isCredentialPath } = await import("../resources/code-index/src/paths.mjs") as { isCredentialPath: (rel: string) => boolean };
  for (const rel of [
    ".env", ".env.local", "keys/id_rsa", "certs/server.pem", ".kube/config", "home/.docker/config.json",
    ".vault-token", ".htpasswd", ".yarnrc.yml", "config/secrets.yaml", "state/prod.tfstate", "cookies.sqlite",
  ]) {
    assert.equal(isCredentialPath(rel), true, `${rel} is credential-shaped`);
  }
  for (const rel of ["src/a.ts", "README.md", "config/settings.json"]) {
    assert.equal(isCredentialPath(rel), false, `${rel} is ordinary source`);
  }
});

test("unresolvable network and device paths are refused before touching the filesystem", () => {
  const home = realTemp("nexon-ci-sec-home-");
  for (const value of ["\\\\192.0.2.1\\share", "\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\x", "relative/path"]) {
    const refusal = scopeRefusal(value, home);
    assert.ok(refusal !== null && refusal.length > 0, `${value} must be refused`);
    assert.doesNotMatch(refusal, /does not exist/);
  }
});
