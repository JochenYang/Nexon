import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  isSameDaemonInstance,
  newStartToken,
  readWebRecord,
  removeWebRecord,
  writeWebRecord,
  type WebRecord,
} from "../src/web.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const POSIX = process.platform !== "win32";

function tempHome(prefix = "nexon-service-lock-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function windowsSystemPath(...parts: string[]): string {
  return path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", ...parts);
}

function tightenFile(file: string): void {
  if (POSIX) {
    fs.chmodSync(file, 0o600);
    return;
  }
  const whoami = spawnSync(windowsSystemPath("whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
    encoding: "utf8",
    windowsHide: true,
  });
  const sid = /S-1-\d+(?:-\d+)+/.exec(whoami.stdout ?? "")?.[0];
  assert.ok(sid, "could not read the current account's SID");
  const run = spawnSync(windowsSystemPath("icacls.exe"), [
    file,
    "/inheritance:r",
    "/grant:r",
    `*${sid}:(F)`,
    "*S-1-5-18:(F)",
    "*S-1-5-32-544:(F)",
  ], { encoding: "utf8", windowsHide: true, timeout: 20_000 });
  assert.equal(run.status, 0, `could not tighten the test file: ${run.stderr}`);
}

function writeRawRecord(home: string, value: unknown): void {
  const file = path.join(home, "web.json");
  fs.writeFileSync(file, JSON.stringify(value), "utf8");
  tightenFile(file);
}

test("writeWebRecord records a per-start token and readWebRecord reads it back", () => {
  const home = tempHome();
  try {
    const url = "http://127.0.0.1:4321/?token=secret";
    const written = writeWebRecord(home, url);
    assert.equal(typeof written.startToken, "string");
    assert.match(written.startToken ?? "", /^[0-9a-f]{32}$/);
    assert.equal(written.pid, process.pid);
    assert.equal(written.started > 0, true);

    const read = readWebRecord(home);
    assert.equal(read.warning, null);
    assert.equal(read.record?.url, url);
    assert.equal(read.record?.pid, process.pid);
    assert.equal(read.record?.startToken, written.startToken);

    // An explicit token is kept as-is.
    writeWebRecord(home, url, "fixed-token");
    assert.equal(readWebRecord(home).record?.startToken, "fixed-token");
    assert.deepEqual(
      fs.readdirSync(home).filter((name) => /\.(?:tmp|lock)$/.test(name)),
      [],
      "no temp or lock file is left behind",
    );
  } finally {
    cleanup(home);
  }
});

test("an old web.json without startToken is still recognised by pid", () => {
  const home = tempHome();
  try {
    writeRawRecord(home, { url: "http://127.0.0.1:5555/?token=legacy", pid: 1234, started: 1000 });
    const read = readWebRecord(home);
    assert.equal(read.warning, null);
    assert.equal(read.record?.url, "http://127.0.0.1:5555/?token=legacy");
    assert.equal(read.record?.pid, 1234);
    assert.equal(read.record?.started, 1000);
    assert.equal(read.record?.startToken, undefined, "old format compatibility: no token is invented");

    assert.equal(isSameDaemonInstance(read.record, { pid: 1234 }), true);
    assert.equal(isSameDaemonInstance(read.record, { pid: 1234, startToken: "anything" }), true);
    assert.equal(isSameDaemonInstance(read.record, { pid: 1235 }), false);
  } finally {
    cleanup(home);
  }
});

test("the same pid with a different startToken is a different instance", () => {
  const record: WebRecord = {
    url: "http://127.0.0.1:6000/?token=secret",
    pid: 4242,
    started: 100,
    startToken: "token-a",
  };
  assert.equal(isSameDaemonInstance(record, { pid: 4242, startToken: "token-a" }), true);
  assert.equal(isSameDaemonInstance(record, { pid: 4242, startToken: "token-b" }), false, "PID reuse is not the same daemon");
  assert.equal(isSameDaemonInstance(record, { pid: 4242 }), false, "a record with a token requires the token");
  assert.equal(isSameDaemonInstance(record, { pid: 4243, startToken: "token-a" }), false);
  assert.equal(isSameDaemonInstance(null, { pid: 4242, startToken: "token-a" }), false);

  // Tokens are fresh per call.
  assert.notEqual(newStartToken(), newStartToken());
});

test("removeWebRecord only removes the matching instance, never a reused pid with another token", () => {
  const home = tempHome();
  try {
    const file = path.join(home, "web.json");
    writeWebRecord(home, "http://127.0.0.1:7000/?token=secret", "token-a");
    assert.equal(fs.existsSync(file), true);

    removeWebRecord(home, process.pid, "token-b");
    assert.equal(fs.existsSync(file), true, "a different instance with the same pid is left alone");

    removeWebRecord(home, process.pid + 1, "token-a");
    assert.equal(fs.existsSync(file), true, "a different pid is left alone");

    removeWebRecord(home, process.pid, "token-a");
    assert.equal(fs.existsSync(file), false, "the owning instance removes its record");
    assert.deepEqual(
      fs.readdirSync(home).filter((name) => /\.(?:tmp|lock)$/.test(name)),
      [],
      "no temp or lock file is left behind",
    );

    // Old format: no token, so the pid is the only identity and removal still works.
    writeRawRecord(home, { url: "http://127.0.0.1:7001/?token=legacy", pid: 9876, started: 1 });
    removeWebRecord(home, 9877);
    assert.equal(fs.existsSync(file), true, "old record with another pid is left alone");
    removeWebRecord(home, 9876);
    assert.equal(fs.existsSync(file), false, "old record with the same pid is removed");
  } finally {
    cleanup(home);
  }
});

test("the desktop stops only the daemon it started, checking the recorded start token", () => {
  // The desktop main process is plain CommonJS and not importable in tests; assert the wiring that
  // ties stopService to the token ownership check is present.
  const source = fs.readFileSync(path.join(repoRoot, "desktop", "app-main.js"), "utf8");
  assert.match(source, /serviceStartToken/);
  assert.match(source, /function sameServiceInstance\(record, pid, startToken\)/);
  assert.match(source, /function serviceProcessOwned\(pid, startToken\)/);
  assert.match(source, /if \(!serviceProcessOwned\(pid, startToken\)\)/);
  assert.match(source, /not stopping pid \$\{pid\}: it is no longer the service this app started/);
});
