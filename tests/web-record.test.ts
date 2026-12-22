import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { assertFileRestricted } from "../src/providers/store.js";
import { readWebRecord, writeWebRecord } from "../src/web.js";

/**
 * `web.json` carries the local service token. It must be written with its final permissions
 * before the token exists, and POSIX refuses a record other users can read. Windows applies the
 * DACL at write time and reuses the record without starting a shell to inspect its ACL.
 */

function tempDir(prefix = "nexon-web-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Make a file readable by other POSIX users. */
function loosen(file: string): void {
  if (process.platform === "win32") return;
  fs.chmodSync(file, 0o644);
}

test("writeWebRecord: the record is protected and readable back", () => {
  const home = tempDir();
  try {
    writeWebRecord(home, "http://127.0.0.1:1234/?token=secret");
    const file = path.join(home, "web.json");
    assert.equal(fs.existsSync(file), true);
    assertFileRestricted(file);
    const read = readWebRecord(home);
    assert.equal(read.warning, null);
    assert.equal(read.record?.url, "http://127.0.0.1:1234/?token=secret");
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
      assertFileRestricted(file);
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

test("readWebRecord: on POSIX a record other users can read is not reused", { skip: process.platform === "win32" }, () => {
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

test("readWebRecord: on Windows a loosened ACL does not block a record and starts no shell", { skip: process.platform !== "win32" }, () => {
  const home = tempDir();
  try {
    const file = path.join(home, "web.json");
    writeWebRecord(home, "http://127.0.0.1:1234/?token=secret");
    const loosened = spawnSync("icacls.exe", [file, "/grant", "*S-1-1-0:(R)"], {
      encoding: "utf8", windowsHide: true, timeout: 20_000,
    });
    assert.equal(loosened.status, 0, `could not loosen the test file: ${loosened.stderr}`);

    const started = Date.now();
    const read = readWebRecord(home);
    assert.ok(Date.now() - started < 1000, "reading the record does not start PowerShell");
    assert.equal(read.warning, null);
    assert.equal(read.record?.url, "http://127.0.0.1:1234/?token=secret");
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
