import { spawnSync } from "node:child_process";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { filterEnv, runBash } from "../src/bash.js";
import { ensureWindowsJobHost, spawnTaskShell } from "../src/win-job-runner.js";

/**
 * Regressions for running Windows commands through the Job Object host. The host passes the
 * command as a real argument to the selected absolute bash, so a script never travels over stdin
 * or through a second shell, and stdio goes straight to the caller instead of a draining wrapper.
 */

const windows = { skip: process.platform !== "win32" };
const env = () => filterEnv(process.env, { inherit: "core" });
const tempDirs: string[] = [];

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexon-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function shellPath(file: string): string {
  return file.split(path.sep).join("/");
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 120 });
  }
});

test("windows job host builds from a cold cache and is reused", windows, () => {
  const first = ensureWindowsJobHost();
  assert.ok(first, "the job host was compiled");
  assert.ok(fs.existsSync(first), "the compiled host exists");
  assert.ok(fs.statSync(first).size > 0, "the compiled host is not empty");
  assert.equal(ensureWindowsJobHost(), first, "a warm call reuses the cached host");
});

test("the command is an argument: stdin stays EOF and the script is not consumed by read", windows, async () => {
  const dir = tmp("winjob-stdin");
  const result = await runBash(
    "read -r x || true\nprintf 'LINE2\\n'\nprintf 'LINE3\\n'",
    dir, 15, env(), undefined, undefined, { nonLogin: true },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.output.replace(/\r\n/g, "\n"), "LINE2\nLINE3\n");
});

test("a 6200-character comment followed by printf prints MARK rather than base64", windows, async () => {
  const dir = tmp("winjob-long-comment");
  const command = `# ${"x".repeat(6198)}\nprintf 'MARK\\n'`;
  const result = await runBash(command, dir, 15, env(), undefined, undefined, { nonLogin: true });
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.output.replace(/\r\n/g, "\n").trim(), "MARK");
});

test("a background child holding stdout does not make a quick command time out", windows, async () => {
  ensureWindowsJobHost(); // keep compile time out of the command's budget
  const dir = tmp("winjob-drain");
  const away = shellPath(os.tmpdir());
  const result = await runBash(
    `(cd "${away}" && sleep 4) & printf 'started\\n'`,
    dir, 2, env(), undefined, undefined, { nonLogin: true },
  );
  assert.equal(result.timedOut, false, "the host exits with the main shell, not its pipes");
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /started/);
});

test("quotes, backslashes, Unicode and the exit code survive argument passing", windows, async () => {
  const dir = tmp("winjob-args");
  const command = [
    "printf 'double \" quote\\n'",
    "printf \"single ' quote\\n\"",
    "printf '中文 🚀\\n'",
    "printf 'back\\\\slash\\n'",
    "exit 7",
  ].join("\n");
  const result = await runBash(command, dir, 15, env(), undefined, undefined, { nonLogin: true });
  assert.equal(result.exitCode, 7);
  assert.equal(result.timedOut, false);
  assert.equal(
    result.output.replace(/\r\n/g, "\n"),
    "double \" quote\nsingle ' quote\n中文 🚀\nback\\slash\n",
  );
});

test("-lc stays a login shell and -c does not", windows, async () => {
  const dir = tmp("winjob-login");
  const script = "shopt -q login_shell && printf LOGIN_MODE || printf PLAIN_MODE";
  const login = await runBash(script, dir, 15, env());
  assert.match(login.output, /LOGIN_MODE/);
  assert.doesNotMatch(login.output, /PLAIN_MODE/);
  const plain = await runBash(script, dir, 15, env(), undefined, undefined, { nonLogin: true });
  assert.match(plain.output, /PLAIN_MODE/);
  assert.doesNotMatch(plain.output, /LOGIN_MODE/);
});

test("a command over the Windows command-line budget is rejected explicitly, not truncated", windows, async () => {
  const dir = tmp("winjob-too-long");
  const marker = path.join(dir, "leaked.txt");
  const command = `echo leaked > "${shellPath(marker)}"\n# ${"x".repeat(40000)}`;
  const result = await runBash(command, dir, 10, env(), undefined, undefined, { nonLogin: true });
  assert.notEqual(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.match(result.output, /too long|limit|exceed/i);
  assert.equal(fs.existsSync(marker), false, "nothing ran");
  assert.throws(
    () => spawnTaskShell("bash", command, dir, env()),
    /too long|limit|exceed/i,
    "spawnTaskShell rejects synchronously so background tasks report a start failure",
  );
});

test("a NUL in the command is rejected instead of truncating at the native boundary", windows, async () => {
  const dir = tmp("winjob-nul");
  const result = await runBash(
    "printf 'BEFORE" + String.fromCharCode(0) + "printf AFTER'",
    dir, 10, env(), undefined, undefined, { nonLogin: true },
  );
  assert.notEqual(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.match(result.output, /NUL|null/i);
  assert.doesNotMatch(result.output, /BEFORE/);
});

test("a fake MZ stub at the cached digest path is rejected and recompiled", windows, async (t) => {
  const home = tmp("winjob-fake-mz");
  const script = [
    "import fs from 'node:fs';",
    "import crypto from 'node:crypto';",
    "import { spawnSync } from 'node:child_process';",
    "const mod = await import('./src/win-job-runner.ts');",
    "const first = mod.ensureWindowsJobHost();",
    "if (!first) throw new Error('cold build failed');",
    "fs.writeFileSync(first, Buffer.from([0x4d, 0x5a]));",
    "if (fs.readFileSync(first).length !== 2) throw new Error('stub write failed');",
    "const probe = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', " + JSON.stringify(
      "const m = await import('./src/win-job-runner.ts'); const p = m.ensureWindowsJobHost(); console.log(JSON.stringify({ p, size: p ? fs.statSync(p).size : 0 }));",
    ) + "], { cwd: process.cwd(), env: { ...process.env, NEXON_HOME: " + JSON.stringify(home) + " }, encoding: 'utf8' });",
    "console.log(JSON.stringify({ stdout: probe.stdout, status: probe.status }));",
  ].join("\n");
  // Run in an isolated child so its in-memory cache starts empty.
  const outer = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: process.cwd(), env: { ...process.env, NEXON_HOME: home }, encoding: "utf8", timeout: 60_000,
  });
  assert.equal(outer.status, 0, outer.stderr);
  const parsed = JSON.parse(outer.stdout.trim().split("\n").at(-1)!);
  const inner = JSON.parse(parsed.stdout.trim());
  assert.ok(inner.size > 4096, "a two-byte MZ file is not accepted as the cached host");
  t.diagnostic(`recompiled host size=${inner.size}`);
});

test("runBash stops emitting onOutput and growing its buffer after the main shell exits", windows, async t => {
  ensureWindowsJobHost();
  const dir = tmp("winjob-late-output");
  let late = 0;
  let settled = false;
  t.after(() => { settled = true; });
  const pending = runBash(
    `(sleep 1; for i in 1 2 3 4 5; do echo late-$i; sleep 0.2; done) & printf 'main-done\\n'`,
    dir, 10, env(),
    undefined,
    () => { if (settled) late++; },
    { nonLogin: true },
  );
  const result = await pending;
  settled = true;
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, "main-done\n");
  await new Promise(resolve => setTimeout(resolve, 2400));
  assert.equal(late, 0, "a surviving background child must not push output into a settled runBash");
});
