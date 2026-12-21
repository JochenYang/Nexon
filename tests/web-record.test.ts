import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { assertFileRestricted, fileRestrictedWithin } from "../src/providers/store.js";
import { readWebRecord, writeWebRecord } from "../src/web.js";

/**
 * `web.json` carries the local service token. It must be written with its final ACL before the
 * token exists, and a record whose permissions cannot be proven must not be reused.
 */

function tempDir(prefix = "nexon-web-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Make a file readable by other accounts, so the ACL check has something to refuse. */
function loosen(file: string): void {
  if (process.platform !== "win32") {
    fs.chmodSync(file, 0o644);
    return;
  }
  const run = spawnSync("icacls.exe", [file, "/grant", "*S-1-1-0:(R)"], {
    encoding: "utf8", windowsHide: true, timeout: 20_000,
  });
  assert.equal(run.status, 0, `could not loosen the test file: ${run.stderr}`);
}

test("writeWebRecord: the record is protected and readable back", async () => {
  const home = tempDir();
  try {
    writeWebRecord(home, "http://127.0.0.1:1234/?token=secret");
    const file = path.join(home, "web.json");
    assert.equal(fs.existsSync(file), true);
    // A file with a token must pass the same check the reader applies.
    assertFileRestricted(file);
    const read = readWebRecord(home);
    assert.equal(read.warning, null);
    assert.equal(read.record?.url, "http://127.0.0.1:1234/?token=secret");
    // The writer protected it in this process, so the bounded check needs no inspection at all.
    assert.equal(await fileRestrictedWithin(file, 0), true);
    assert.deepEqual(
      fs.readdirSync(home).filter((name) => name.endsWith(".tmp")),
      [],
      "no temp file is left behind",
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("writeWebRecord: does not tighten or rewrite the home directory's own permissions", () => {
  const home = tempDir();
  try {
    const file = path.join(home, "web.json");
    if (process.platform === "win32") {
      // A shared home folder must keep its ACL: only the token file is restricted. Before the fix
      // the write reset and re-granted the home directory, which on a large home triggers ACL
      // propagation over every session file and stalls startup for seconds.
      const grant = spawnSync("icacls.exe", [home, "/grant", "*S-1-1-0:(R)"], {
        encoding: "utf8", windowsHide: true, timeout: 20_000,
      });
      assert.equal(grant.status, 0, `could not loosen the test folder: ${grant.stderr}`);
      const before = spawnSync("icacls.exe", [home], { encoding: "utf8", windowsHide: true, timeout: 20_000 }).stdout;
      writeWebRecord(home, "http://127.0.0.1:1234/?token=secret");
      const after = spawnSync("icacls.exe", [home], { encoding: "utf8", windowsHide: true, timeout: 20_000 }).stdout;
      assert.equal(after, before, "the home directory ACL is untouched by the write");
      assertFileRestricted(file);
    } else {
      // On POSIX a home directory with group/world bits is normal; the write must not reject it
      // (it did while the directory was treated as a credentials folder) and the file stays 0600.
      fs.chmodSync(home, 0o755);
      writeWebRecord(home, "http://127.0.0.1:1234/?token=secret");
      assert.equal(fs.statSync(home).mode & 0o777, 0o755, "the home directory mode is unchanged");
      assert.equal(fs.statSync(file).mode & 0o777, 0o600, "the record itself stays private");
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("writeWebRecord: the write path no longer treats the home folder as a private directory", () => {
  const source = fs.readFileSync(path.join(process.cwd(), "src", "web.ts"), "utf8");
  const body = source.match(/export function writeWebRecord[\s\S]*?\n\}/)?.[0] ?? "";
  assert.ok(body.length > 0, "writeWebRecord exists");
  assert.equal(/privateDirectory\s*:\s*true|withPrivateFileLock/.test(body), false, "the record write does not run directory ACL provisioning");
  assert.match(body, /withFileLock\(file,/, "the record write still serializes on the record lock");
});

test("readWebRecord: a record other accounts can read is not reused", () => {
  const home = tempDir();
  try {
    const file = path.join(home, "web.json");
    fs.writeFileSync(file, JSON.stringify({ url: "http://127.0.0.1:1/?token=secret", pid: 1, started: 1 }), "utf8");
    loosen(file);

    assert.throws(() => assertFileRestricted(file), /readable by other accounts|Refusing to read/);
    const read = readWebRecord(home);
    assert.equal(read.record, null, "an unprotected token is not trusted");
    assert.ok(read.warning);
    assert.match(read.warning ?? "", /not reusing/);
    assert.match(read.warning ?? "", /web\.json/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("readWebRecord: a missing or malformed file is simply not a record", () => {
  const home = tempDir();
  try {
    assert.deepEqual(readWebRecord(home), { record: null, warning: null });
    fs.writeFileSync(path.join(home, "web.json"), "{ truncated", "utf8");
    assert.deepEqual(readWebRecord(home), { record: null, warning: null });
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/** Restrict a file the way the service does, without going through the code under test. */
function tighten(file: string): void {
  if (process.platform !== "win32") {
    fs.chmodSync(file, 0o600);
    return;
  }
  // Named by full path: a Git Bash PATH puts an MSYS `whoami` first, and it prints no SID.
  const system32 = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const whoami = spawnSync(path.join(system32, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
    encoding: "utf8", windowsHide: true,
  });
  const sid = /S-1-\d+(?:-\d+)+/.exec(whoami.stdout ?? "")?.[0];
  assert.ok(sid, "could not read the current account's SID");
  const run = spawnSync(path.join(system32, "icacls.exe"), [
    file, "/inheritance:r", "/grant:r", `*${sid}:(F)`, "*S-1-5-18:(F)", "*S-1-5-32-544:(F)",
  ], { encoding: "utf8", windowsHide: true, timeout: 20_000 });
  assert.equal(run.status, 0, `could not tighten the test file: ${run.stderr}`);
}

test("fileRestrictedWithin: proven within the budget, refused once loose, and never waited for", async () => {
  const home = tempDir();
  try {
    const file = path.join(home, "web.json");
    fs.writeFileSync(file, "{}", "utf8");
    tighten(file);
    // The desktop's startup handshake calls this with a deadline: a budget that is already spent
    // answers "not proven" at once instead of blocking on the inspection.
    const started = Date.now();
    assert.equal(await fileRestrictedWithin(file, 0), false);
    assert.ok(Date.now() - started < 2_000, "an expired budget must not wait for PowerShell");
    assert.equal(await fileRestrictedWithin(file, 60_000), true, "a protected file is proven by inspection");
    assert.equal(await fileRestrictedWithin(file, 0), true, "a proven file version is remembered");

    loosen(file);
    assert.equal(await fileRestrictedWithin(file, 60_000), false, "a loosened file is not proven");
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("writeWebRecord: a home path that cannot be created fails without a target file", () => {
  const root = tempDir();
  try {
    const home = path.join(root, "not-a-folder");
    fs.writeFileSync(home, "occupied", "utf8");
    assert.throws(
      () => writeWebRecord(home, "http://127.0.0.1:1/?token=secret"),
      /cannot protect .*web\.json/,
    );
    assert.equal(fs.readFileSync(home, "utf8"), "occupied", "the existing path was not replaced");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
