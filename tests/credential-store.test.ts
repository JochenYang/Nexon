import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  assertCredentialsMode,
  assertPrivateDirectory,
  atomicWriteJson,
  credentialsPath,
  preparePrivateDirectory,
  putStoredSecret,
  readKey,
  renameWithRetry,
  saveProvider,
  setKey,
  withPrivateFileLock,
} from "../src/providers/store.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const POSIX = process.platform !== "win32";
const WINDOWS = process.platform === "win32";

function tmpHome(prefix = "nexon-credential-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function assertNoTempOrLockFiles(home: string): void {
  const leftovers = fs.readdirSync(home).filter((name) => /\.(?:tmp|lock)$/.test(name));
  assert.deepEqual(leftovers, [], "no temp or lock file is left behind");
}

function windowsSystemPath(...parts: string[]): string {
  return path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", ...parts);
}

function windowsUserSid(): string {
  const result = spawnSync(windowsSystemPath("whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
    encoding: "utf8",
    windowsHide: true,
  });
  const match = /S-1-\d+(?:-\d+)+/.exec(result.stdout ?? "");
  assert.ok(match, `could not read the current SID: ${result.stderr}`);
  return match[0];
}

function tightenFile(file: string): void {
  if (POSIX) {
    fs.chmodSync(file, 0o600);
    return;
  }
  const result = spawnSync(windowsSystemPath("icacls.exe"), [
    file,
    "/inheritance:r",
    "/grant:r",
    `*${windowsUserSid()}:(F)`,
    "*S-1-5-18:(F)",
    "*S-1-5-32-544:(F)",
  ], { encoding: "utf8", windowsHide: true, timeout: 20_000 });
  assert.equal(result.status, 0, `could not tighten the test file: ${result.stderr}`);
}

function grantEveryoneRead(target: string): void {
  const result = spawnSync(windowsSystemPath("icacls.exe"), [target, "/grant", "*S-1-1-0:(R)"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 20_000,
  });
  assert.equal(result.status, 0, `could not loosen the test target: ${result.stderr}`);
}

function withRenameFailure<T>(target: string, run: () => T): T {
  const mutable = fs as unknown as { renameSync: typeof fs.renameSync };
  const original = mutable.renameSync;
  mutable.renameSync = ((
    from: Parameters<typeof fs.renameSync>[0],
    to: Parameters<typeof fs.renameSync>[1],
  ) => {
    if (path.resolve(String(to)) === path.resolve(target)) {
      throw Object.assign(new Error("EPERM: simulated rename failure"), { code: "EPERM" });
    }
    return original(from, to);
  }) as typeof fs.renameSync;
  try {
    return run();
  } finally {
    mutable.renameSync = original;
  }
}

function runStoreChild(
  home: string,
  operation: "setKey" | "putStoredSecret",
  id: string,
  key: string,
): Promise<{ status: number | null; stderr: string }> {
  const storeUrl = pathToFileURL(path.join(repoRoot, "src", "providers", "store.ts")).href;
  const script = `import(${JSON.stringify(storeUrl)}).then((m) => {
    const home = process.env.NEXON_TEST_HOME;
    if (process.env.NEXON_TEST_OP === "setKey") {
      m.setKey(home, process.env.NEXON_TEST_ID, process.env.NEXON_TEST_KEY);
    } else {
      m.putStoredSecret(home, process.env.NEXON_TEST_ID, process.env.NEXON_TEST_KEY);
    }
  }).catch((error) => {
    console.error(error && error.message ? error.message : String(error));
    process.exitCode = 1;
  });`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--eval", script], {
      cwd: repoRoot,
      env: {
        ...process.env,
        NEXON_TEST_HOME: home,
        NEXON_TEST_OP: operation,
        NEXON_TEST_ID: id,
        NEXON_TEST_KEY: key,
      },
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("exit", (status) => resolve({ status, stderr }));
  });
}

/* -------------------------------------------------------------------------- */
/* permission checks                                                           */
/* -------------------------------------------------------------------------- */

test("POSIX: a non-private directory is refused with the fix command, and accepted once fixed", { skip: !POSIX }, () => {
  const root = tmpHome();
  try {
    const shared = path.join(root, "shared");
    fs.mkdirSync(shared, { mode: 0o755 });
    fs.chmodSync(shared, 0o755);
    let message = "";
    assert.throws(
      () => assertPrivateDirectory(shared),
      (err: unknown) => {
        message = err instanceof Error ? err.message : String(err);
        return /0700/.test(message) && /chmod 700/.test(message) && message.includes(shared);
      },
    );
    assert.equal(message.includes("sk-"), false, "no key appears in a permission error");

    fs.chmodSync(shared, 0o700);
    assert.doesNotThrow(() => assertPrivateDirectory(shared));

    // preparePrivateDirectory creates a missing directory 0700.
    const fresh = path.join(root, "fresh");
    preparePrivateDirectory(fresh);
    assert.equal(fs.statSync(fresh).mode & 0o777, 0o700);

    // An existing 0755 directory is refused by the write path, not silently chmodded.
    const loose = path.join(root, "loose");
    fs.mkdirSync(loose, { mode: 0o755 });
    fs.chmodSync(loose, 0o755);
    assert.throws(() => preparePrivateDirectory(loose), /0700/);
    assert.equal(fs.statSync(loose).mode & 0o777, 0o755, "the refused directory was not silently changed");
  } finally {
    cleanup(root);
  }
});

test("POSIX: credentials under a loosened directory or file are refused without echoing the key", { skip: !POSIX }, () => {
  const home = tmpHome();
  try {
    const provider = saveProvider(home, {
      name: "Perm Dir",
      protocol: "openai-chat",
      apiBase: "https://perm-dir.example.test/v1",
    });
    const secret = "sk-dir-permission-secret-123456";
    setKey(home, provider.id, secret);
    assert.equal(readKey(home, provider.id), secret);

    // Loosen the directory: the read refuses, naming the directory and the fix.
    fs.chmodSync(home, 0o755);
    try {
      let message = "";
      assert.throws(
        () => readKey(home, provider.id),
        (err: unknown) => {
          message = err instanceof Error ? err.message : String(err);
          return /0700/.test(message) && /chmod 700/.test(message) && message.includes(home);
        },
      );
      assert.equal(message.includes(secret), false, "no key appears in a directory refusal");

      // A write refuses too and leaves the existing credential untouched.
      const before = fs.readFileSync(credentialsPath(home), "utf8");
      assert.throws(() => setKey(home, provider.id, "sk-new-secret-123456789"), /0700/);
      assert.equal(fs.readFileSync(credentialsPath(home), "utf8"), before);
    } finally {
      fs.chmodSync(home, 0o700);
    }
    assert.equal(readKey(home, provider.id), secret);

    // Loosen the file: the existing 0600 refusal still applies.
    fs.chmodSync(credentialsPath(home), 0o644);
    try {
      let message = "";
      assert.throws(
        () => readKey(home, provider.id),
        (err: unknown) => {
          message = err instanceof Error ? err.message : String(err);
          return /0600/.test(message) && message.includes(credentialsPath(home));
        },
      );
      assert.equal(message.includes(secret), false, "no key appears in a file refusal");
    } finally {
      fs.chmodSync(credentialsPath(home), 0o600);
    }
    assert.equal(readKey(home, provider.id), secret);
    assertCredentialsMode(credentialsPath(home), fs.statSync(credentialsPath(home)).mode);
  } finally {
    cleanup(home);
  }
});

test("Windows: an insecure directory ACL is refused by assertPrivateDirectory and repaired by prepare", { skip: !WINDOWS }, () => {
  const home = tmpHome();
  try {
    grantEveryoneRead(home);
    let message = "";
    assert.throws(
      () => assertPrivateDirectory(home),
      (err: unknown) => {
        message = err instanceof Error ? err.message : String(err);
        return /read access|icacls|permissions/i.test(message) && message.includes(home);
      },
    );

    preparePrivateDirectory(home);
    assert.doesNotThrow(() => assertPrivateDirectory(home), "prepare leaves a directory only the allowed principals can read");

    // A write under the repaired directory succeeds and the credentials carry their own ACL.
    const provider = saveProvider(home, {
      name: "Win Dir",
      protocol: "openai-chat",
      apiBase: "https://win-dir.example.test/v1",
    });
    const secret = "sk-windows-dir-secret-123456";
    setKey(home, provider.id, secret);
    assert.equal(readKey(home, provider.id), secret);
  } finally {
    cleanup(home);
  }
});

/* -------------------------------------------------------------------------- */
/* atomic writes                                                               */
/* -------------------------------------------------------------------------- */

test("atomic write keeps the old target intact on failure, removes its temp file and never opens the target", () => {
  const home = tmpHome();
  try {
    const target = path.join(home, "data.json");
    atomicWriteJson(target, { version: 1 }, 0o600, { privateDirectory: true });
    assert.equal(JSON.parse(fs.readFileSync(target, "utf8")).version, 1);

    let failure: unknown;
    try {
      withRenameFailure(target, () => {
        atomicWriteJson(target, { version: 2 }, 0o600, { privateDirectory: true });
      });
    } catch (err) {
      failure = err;
    }
    assert.ok(failure instanceof Error, "the simulated rename failure must be reported");
    assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), { version: 1 }, "the old target is unchanged");
    assertNoTempOrLockFiles(home);

    // The target itself is never opened for writing; only a same-directory temp file is.
    const mutable = fs as unknown as { openSync: typeof fs.openSync };
    const originalOpen = mutable.openSync;
    const opened: string[] = [];
    mutable.openSync = ((file: fs.PathLike, ...rest: unknown[]) => {
      opened.push(String(file));
      return (originalOpen as (...args: unknown[]) => number)(file, ...rest);
    }) as unknown as typeof fs.openSync;
    try {
      atomicWriteJson(target, { version: 3 }, 0o600, { privateDirectory: true });
    } finally {
      mutable.openSync = originalOpen;
    }
    assert.equal(
      opened.some((file) => path.resolve(file) === path.resolve(target)),
      false,
      "the target was never opened before the rename",
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), { version: 3 });

    // A serialization error also leaves the old file alone and writes no temp file.
    assert.throws(() => atomicWriteJson(target, { bad: 1n } as unknown as object, 0o600, { privateDirectory: true }));
    assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), { version: 3 });
    assertNoTempOrLockFiles(home);
  } finally {
    cleanup(home);
  }
});

test("Windows rename retry backs off on EPERM/EACCES/EBUSY and is not used on other platforms", () => {
  const home = tmpHome();
  try {
    const from = path.join(home, "from");
    const to = path.join(home, "to");
    fs.writeFileSync(from, "payload", "utf8");
    const mutable = fs as unknown as { renameSync: typeof fs.renameSync };
    const original = mutable.renameSync;

    const codes = ["EPERM", "EACCES", "EBUSY"];
    let calls = 0;
    const sleeps: number[] = [];
    mutable.renameSync = ((a: fs.PathLike, b: fs.PathLike) => {
      calls += 1;
      if (calls <= codes.length) {
        throw Object.assign(new Error(codes[calls - 1]), { code: codes[calls - 1] });
      }
      return original(a, b);
    }) as typeof fs.renameSync;
    try {
      renameWithRetry(from, to, {
        platform: "win32",
        delaysMs: [1, 2, 3, 4],
        sleep: (ms) => sleeps.push(ms),
      });
      assert.equal(calls, 4);
      assert.deepEqual(sleeps, [1, 2, 3]);
      assert.equal(fs.readFileSync(to, "utf8"), "payload");

      // A non-retryable Windows error fails at once.
      fs.writeFileSync(from, "payload", "utf8");
      calls = 0;
      mutable.renameSync = (() => {
        calls += 1;
        throw Object.assign(new Error("ENOENT: no such dir"), { code: "ENOENT" });
      }) as typeof fs.renameSync;
      assert.throws(
        () => renameWithRetry(from, to, { platform: "win32", delaysMs: [1, 2], sleep: () => {} }),
        /ENOENT/,
      );
      assert.equal(calls, 1, "non-retryable codes are not retried");

      // POSIX calls rename once and propagates EPERM immediately.
      calls = 0;
      mutable.renameSync = (() => {
        calls += 1;
        throw Object.assign(new Error("EPERM: posix"), { code: "EPERM" });
      }) as typeof fs.renameSync;
      assert.throws(
        () => renameWithRetry(from, to, { platform: "linux", delaysMs: [1, 2], sleep: () => {} }),
        /EPERM/,
      );
      assert.equal(calls, 1, "the Windows retry policy does not apply elsewhere");
    } finally {
      mutable.renameSync = original;
    }
  } finally {
    cleanup(home);
  }
});

test("a failed credential write keeps the previous credentials and releases the lock", () => {
  const home = tmpHome();
  try {
    const provider = saveProvider(home, {
      name: "Atomic Fail",
      protocol: "openai-chat",
      apiBase: "https://atomic-fail.example.test/v1",
    });
    const oldSecret = "sk-old-atomic-secret-123456";
    const newSecret = "sk-new-atomic-secret-123456";
    setKey(home, provider.id, oldSecret);

    assert.throws(
      () => withRenameFailure(credentialsPath(home), () => setKey(home, provider.id, newSecret)),
      /simulated rename failure/,
    );

    assert.equal(readKey(home, provider.id), oldSecret, "the old key is still readable");
    const raw = JSON.parse(fs.readFileSync(credentialsPath(home), "utf8"));
    assert.equal(raw[provider.id].key, oldSecret, "the target file was not truncated or partially replaced");
    assertNoTempOrLockFiles(home);
  } finally {
    cleanup(home);
  }
});

/* -------------------------------------------------------------------------- */
/* cross-process lock                                                          */
/* -------------------------------------------------------------------------- */

test("concurrent processes writing keys serialize behind the credential lock", { skip: !POSIX, timeout: 120_000 }, async () => {
  const home = tmpHome("nexon-credential-concurrent-");
  try {
    const count = 8;
    const providers = [];
    for (let index = 0; index < count; index += 1) {
      providers.push(saveProvider(home, {
        id: `parallel-${index}`,
        name: `Parallel ${index}`,
        protocol: "openai-chat",
        apiBase: `https://parallel-${index}.example.test/v1`,
      }));
    }
    const keys = providers.map((_, index) => `sk-parallel-key-${index}-0123456789abcdef`);
    const results = await Promise.all(
      providers.map((provider, index) => runStoreChild(home, "setKey", provider.id, keys[index])),
    );
    for (const [index, result] of results.entries()) {
      assert.equal(result.status, 0, `child ${index} failed: ${result.stderr}`);
    }
    const stored = JSON.parse(fs.readFileSync(credentialsPath(home), "utf8")) as Record<string, { key: string }>;
    for (const [index, provider] of providers.entries()) {
      assert.equal(stored[provider.id]?.key, keys[index], `key ${index} was kept by the serialized writes`);
      assert.equal(readKey(home, provider.id), keys[index]);
    }
    assertNoTempOrLockFiles(home);
  } finally {
    cleanup(home);
  }
});

test("concurrent processes under withPrivateFileLock serialize a read-modify-write", { timeout: 120_000 }, async () => {
  // On Windows a credential read may run the (slow) ACL inspection; this exercises the lock itself
  // without that unrelated inspection so lock contention is deterministic on every platform.
  const home = tmpHome("nexon-lock-concurrent-");
  try {
    const file = path.join(home, "counter.json");
    atomicWriteJson(file, {}, 0o600);
    const storeUrl = pathToFileURL(path.join(repoRoot, "src", "providers", "store.ts")).href;
    const script = `Promise.all([
      import("node:fs"),
      import(${JSON.stringify(storeUrl)}),
    ]).then(([fs, store]) => {
      const file = process.env.NEXON_TEST_FILE;
      store.withPrivateFileLock(file, () => {
        const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
        current[process.env.NEXON_TEST_ID] = process.env.NEXON_TEST_KEY;
        store.atomicWriteJson(file, current, 0o600, { privateDirectory: true });
      });
    }).catch((error) => {
      console.error(error && error.message ? error.message : String(error));
      process.exitCode = 1;
    });`;
    const count = 8;
    const results = await Promise.all(Array.from({ length: count }, (_, index) => new Promise<{ status: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", "--eval", script], {
        cwd: repoRoot,
        env: {
          ...process.env,
          NEXON_TEST_FILE: file,
          NEXON_TEST_ID: `entry-${index}`,
          NEXON_TEST_KEY: `value-${index}`,
        },
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on("error", reject);
      child.on("exit", (status) => resolve({ status, stderr }));
    })));
    for (const [index, result] of results.entries()) {
      assert.equal(result.status, 0, `child ${index} failed: ${result.stderr}`);
    }
    const stored = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string>;
    for (let index = 0; index < count; index += 1) {
      assert.equal(stored[`entry-${index}`], `value-${index}`, `entry ${index} was kept by the serialized writes`);
    }
    assertNoTempOrLockFiles(home);
  } finally {
    cleanup(home);
  }
});

test("an active lock contention fails closed; a stale lock is cleaned and the write succeeds", { timeout: 60_000 }, async () => {
  const home = tmpHome("nexon-credential-lock-");
  try {
    const file = credentialsPath(home);
    const lock = `${file}.lock`;

    // A fresh lock owned "by another process" holds this write until the timeout.
    fs.writeFileSync(lock, "999999", "utf8");
    const blocked = await runStoreChild(home, "putStoredSecret", "held", "sk-held-secret-123456789");
    assert.notEqual(blocked.status, 0, "the write must fail closed while another writer holds the lock");
    assert.match(blocked.stderr, /timed out waiting for the lock/);
    assert.equal(fs.existsSync(file), false, "nothing was written while the lock was held");

    // An old lock cannot belong to a live writer and is removed.
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    const stale = await runStoreChild(home, "putStoredSecret", "after-stale", "sk-stale-secret-123456789");
    assert.equal(stale.status, 0, stale.stderr);
    assert.equal(fs.existsSync(lock), false, "the stale lock was removed");
    assert.equal(fs.existsSync(file), true);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8"))["after-stale"].key, "sk-stale-secret-123456789");
    assertNoTempOrLockFiles(home);
  } finally {
    cleanup(home);
  }
});

test("withPrivateFileLock releases its lock when the callback throws", () => {
  const home = tmpHome();
  try {
    const file = path.join(home, "guarded.json");
    assert.throws(
      () => withPrivateFileLock(file, () => {
        assert.equal(fs.existsSync(`${file}.lock`), true, "the lock exists while the callback runs");
        throw new Error("callback failed");
      }),
      /callback failed/,
    );
    assert.equal(fs.existsSync(`${file}.lock`), false, "the lock is released on failure");
  } finally {
    cleanup(home);
  }
});
