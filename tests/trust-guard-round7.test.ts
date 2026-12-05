import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { SessionController } from "../src/controller.js";
import type { Provider } from "../src/provider.js";
import {
  SessionStore,
  canonicalPath,
  isQuarantined,
  isTrusted,
  quarantineFile,
  quarantineFolder,
  quarantinedFolders,
  recordTamper,
  sameFolder,
  trustedFile,
  trustedFolders,
  trustFolder,
  untrustFolder,
} from "../src/session.js";
import { homeInsideWorkdir, pinNexonDir, workdirContainsHome } from "../src/unattended.js";
import type { ChatMessage, Config, ModelReply } from "../src/types.js";

/**
 * Round 7 review findings: the tamper record must not fail open, a broken quarantine table must not
 * read as empty, path identity must survive `\\?\` and 8.3 spellings, and the pin must count bytes
 * once.
 */

function tempDir(prefix = "nexon-guard7-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // A test that made a path unreadable may leave it behind on Windows; the OS temp folder cleans it.
  }
}

function tryDirLink(target: string, link: string): boolean {
  try {
    fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* tamper record: independent writes, quarantine first                         */
/* -------------------------------------------------------------------------- */

test("recordTamper: quarantine is written even when the trust write fails", () => {
  const home = tempDir("nexon-guard7-home-");
  const cwd = tempDir();
  try {
    trustFolder(cwd, home);
    // A directory where `trusted.json` should be makes the untrust write (and the rm fallback) fail.
    fs.rmSync(trustedFile(home), { force: true });
    fs.mkdirSync(trustedFile(home));

    const result = recordTamper(cwd, home, "changed during an unattended run");
    assert.equal(result.quarantined, true, "the quarantine write ran first and succeeded");
    assert.equal(result.failure, null, "one surviving record is enough to refuse the folder");
    assert.equal(isQuarantined(cwd, home), true);
  } finally {
    cleanup(home);
    cleanup(cwd);
  }
});

test("recordTamper: a failed quarantine still clears the trust entry", () => {
  const home = tempDir("nexon-guard7-home-");
  const cwd = tempDir();
  try {
    trustFolder(cwd, home);
    fs.mkdirSync(quarantineFile(home));

    const result = recordTamper(cwd, home, "changed during an unattended run");
    assert.equal(result.quarantined, false);
    assert.equal(result.trustCleared, true, "the trust write is not skipped by the failed quarantine");
    assert.equal(result.failure, null);
    assert.equal(trustedFolders(home).some((row) => row === canonicalPath(cwd)), false);
  } finally {
    cleanup(home);
    cleanup(cwd);
  }
});

test("recordTamper: a fallback that cannot take the trust lock reports failure", { timeout: 40_000 }, () => {
  const home = tempDir("nexon-guard7-home-");
  const cwd = tempDir();
  try {
    trustFolder(cwd, home);
    // A directory at the lock path makes every attempt to take it wait out its timeout.
    fs.mkdirSync(trustedFile(home) + ".lock");
    const started = Date.now();
    const result = recordTamper(cwd, home, "changed during an unattended run");
    assert.equal(result.quarantined, true, "the quarantine write is unaffected by the trust lock");
    assert.equal(result.trustCleared, false);
    assert.ok(result.failure, "a trust list that a lock holder may restore must be reported");
    assert.match(result.failure ?? "", /remove lock/);
    assert.ok(Date.now() - started >= 9_000, "the untrust and the fallback each waited for a lock");
  } finally {
    cleanup(home);
    cleanup(cwd);
  }
});

test("recordTamper: both writes failing reports a manual cleanup instead of failing open", () => {
  const home = tempDir("nexon-guard7-home-");
  const cwd = tempDir();
  try {
    fs.mkdirSync(trustedFile(home));
    fs.mkdirSync(quarantineFile(home));

    const result = recordTamper(cwd, home, "changed during an unattended run");
    assert.equal(result.quarantined, false);
    assert.equal(result.trustCleared, false);
    assert.ok(result.failure);
    assert.match(result.failure ?? "", /could not be written/);
  } finally {
    cleanup(home);
    cleanup(cwd);
  }
});

/* -------------------------------------------------------------------------- */
/* a broken quarantine table is not an empty one                               */
/* -------------------------------------------------------------------------- */

test("quarantine: a corrupt table makes the folder untrusted, and trusting again replaces it", () => {
  const home = tempDir("nexon-guard7-home-");
  const cwd = tempDir();
  try {
    trustFolder(cwd, home);
    fs.writeFileSync(quarantineFile(home), "{ truncated", "utf8");
    assert.equal(isQuarantined(cwd, home), true, "an unreadable table cannot prove the folder clean");
    assert.equal(isTrusted(cwd, home), false);

    // The person explicitly trusting the folder is the way out: the broken file is moved aside,
    // not silently destroyed, so the corruption can still be inspected.
    trustFolder(cwd, home);
    assert.equal(isTrusted(cwd, home), true);
    assert.deepEqual(quarantinedFolders(home), []);
    const backups = fs.readdirSync(home).filter((name) => name.startsWith("quarantine.json.broken-"));
    assert.equal(backups.length, 1, "the unreadable table is kept for inspection");
    assert.equal(fs.readFileSync(path.join(home, backups[0]), "utf8"), "{ truncated");
  } finally {
    cleanup(home);
    cleanup(cwd);
  }
});

test("trustFolder: a failed trust write leaves the table alone, a failed lift leaves the folder isolated", () => {
  const home = tempDir("nexon-guard7-home-");
  const cwd = tempDir();
  try {
    // A broken table and a trust list that cannot be written (its path is taken by a directory):
    // the table must stay where it is, so every folder stays isolated.
    fs.writeFileSync(quarantineFile(home), "{ truncated", "utf8");
    fs.mkdirSync(trustedFile(home));
    assert.throws(() => trustFolder(cwd, home));
    assert.equal(fs.readFileSync(quarantineFile(home), "utf8"), "{ truncated");
    assert.equal(isQuarantined(cwd, home), true);
    assert.equal(isTrusted(cwd, home), false);

    // A readable table whose lift cannot take its lock: the trust entry is written, and the folder
    // is still refused because its quarantine row is still there.
    fs.rmSync(trustedFile(home), { recursive: true, force: true });
    fs.rmSync(quarantineFile(home), { force: true });
    quarantineFolder(cwd, home, "changed");
    fs.mkdirSync(quarantineFile(home) + ".lock");
    assert.throws(() => trustFolder(cwd, home), /timed out waiting for the lock/);
    assert.deepEqual(trustedFolders(home), [canonicalPath(cwd)]);
    assert.equal(isQuarantined(cwd, home), true);
    assert.equal(isTrusted(cwd, home), false);
  } finally {
    cleanup(home);
    cleanup(cwd);
  }
});

test("quarantine: a row stored as typed marks the folder, and trusting lifts it", (t) => {
  if (process.platform !== "win32") {
    t.skip("8.3 short names are a Windows concept");
    return;
  }
  const home = tempDir("nexon-guard7-home-");
  const root = tempDir("nexon-guard7-long-");
  const long = path.join(root, "nexon-long-folder-name-8dot3");
  fs.mkdirSync(long, { recursive: true });
  try {
    const short = shortPathOf(long);
    if (!short) {
      t.skip("this volume does not expose 8.3 short names");
      return;
    }
    // Another writer (or an older build) stored the path as typed, and the folder is opened by that
    // same spelling: its resolved name differs from the stored string.
    fs.writeFileSync(quarantineFile(home), JSON.stringify([{ path: short, reason: "changed", at: Date.now() }]) + "\n", "utf8");
    assert.equal(canonicalPath(short), canonicalPath(long));
    assert.notEqual(short.toLowerCase(), long.toLowerCase());
    assert.equal(isQuarantined(short, home), true, "a typed row must still mark the folder it names");
    assert.equal(isTrusted(short, home), false);
    trustFolder(short, home);
    assert.equal(isQuarantined(short, home), false, "trusting the folder lifts the quarantine");
    assert.deepEqual(quarantinedFolders(home), []);
  } finally {
    cleanup(home);
    cleanup(root);
  }
});

/* -------------------------------------------------------------------------- */
/* path identity                                                               */
/* -------------------------------------------------------------------------- */

test("canonicalPath: the Windows long-path prefix names the same folder", (t) => {
  if (process.platform !== "win32") {
    t.skip("the \\\\?\\ prefix is Windows-only");
    return;
  }
  const home = tempDir("nexon-guard7-home-");
  const cwd = tempDir();
  try {
    const prefixed = `\\\\?\\${cwd}`;
    assert.equal(canonicalPath(prefixed), canonicalPath(cwd));
    trustFolder(cwd, home);
    assert.equal(isTrusted(prefixed, home), true);
    untrustFolder(prefixed, home);
    assert.equal(isTrusted(cwd, home), false);
    quarantineFolder(cwd, home, "changed");
    assert.equal(isQuarantined(prefixed, home), true);
  } finally {
    cleanup(home);
    cleanup(cwd);
  }
});

/** The 8.3 spelling of a folder, or null when the volume does not keep short names. */
function shortPathOf(longPath: string): string | null {
  const script = `(New-Object -ComObject Scripting.FileSystemObject).GetFolder(${JSON.stringify(longPath)}).ShortPath`;
  const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8", windowsHide: true, timeout: 20_000,
  });
  if (run.status !== 0) return null;
  const short = (run.stdout ?? "").trim();
  return short && path.resolve(short) !== path.resolve(longPath) ? short : null;
}

test("canonicalPath: an 8.3 short name names the same folder as the long name", (t) => {
  if (process.platform !== "win32") {
    t.skip("8.3 short names are a Windows concept");
    return;
  }
  const root = tempDir("nexon-guard7-long-");
  const home = tempDir("nexon-guard7-home-");
  const long = path.join(root, "nexon-long-folder-name-8dot3");
  fs.mkdirSync(long, { recursive: true });
  try {
    const short = shortPathOf(long);
    if (!short) {
      t.skip("this volume does not expose 8.3 short names");
      return;
    }
    assert.equal(canonicalPath(short), canonicalPath(long));
    trustFolder(long, home);
    assert.equal(isTrusted(short, home), true, "the short spelling is the same trusted folder");
    untrustFolder(short, home);
    assert.equal(isTrusted(long, home), false);
  } finally {
    cleanup(root);
    cleanup(home);
  }
});

test("homeInsideWorkdir: a workdir that names the home folder through a link is caught", (t) => {
  const root = tempDir("nexon-guard7-root-");
  const outside = tempDir("nexon-guard7-outside-");
  const work = path.join(root, "work");
  fs.mkdirSync(work, { recursive: true });
  try {
    // A plain child is already caught by the literal check.
    const child = path.join(work, "home");
    fs.mkdirSync(child);
    assert.equal(homeInsideWorkdir(child, work), true);
    assert.equal(workdirContainsHome(child, work), true);

    // A junction inside the workdir points at a folder elsewhere: resolving alone loses the fact
    // that the configured home path still sits under the workdir.
    const link = path.join(work, "home-link");
    if (!tryDirLink(outside, link)) {
      t.skip("this environment cannot create directory links");
      return;
    }
    assert.equal(homeInsideWorkdir(link, work), true);
    assert.equal(workdirContainsHome(link, work), true);
  } finally {
    cleanup(root);
    cleanup(outside);
  }
});

/* -------------------------------------------------------------------------- */
/* pin accounting                                                              */
/* -------------------------------------------------------------------------- */

test("pin: the byte limit counts each file once", () => {
  const cwd = tempDir();
  try {
    fs.mkdirSync(path.join(cwd, ".nexon"), { recursive: true });
    // 3 x 3.5 MB = 10.5 MB: under the 16 MB limit once, over it when added twice.
    for (let index = 0; index < 3; index++) {
      fs.writeFileSync(path.join(cwd, ".nexon", `part${index}.bin`), Buffer.alloc(3_670_016));
    }
    const pin = pinNexonDir(cwd);
    assert.equal(Object.keys(pin.entries).length, 3);
  } finally {
    cleanup(cwd);
  }
});

test("pin: entries that differ only in case are kept on a case-sensitive volume", (t) => {
  const cwd = tempDir();
  try {
    const dir = path.join(cwd, ".nexon");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "Hook.json"), "{}");
    fs.writeFileSync(path.join(dir, "hook.json"), "{}");
    const names = fs.readdirSync(dir);
    if (names.length < 2) {
      t.skip("this volume folds case, so both names are the same entry");
      return;
    }
    if (process.platform !== "win32") {
      // A case-sensitive file system has two distinct files; folding their keys would cover only
      // one of them, so the pin must record both.
      const pin = pinNexonDir(cwd);
      assert.deepEqual(Object.keys(pin.entries).sort(), ["Hook.json", "hook.json"]);
      return;
    }
    // Windows folds case at the file-system level, so these two names are one entry; if a volume
    // ever holds both, the pin refuses instead of silently covering one.
    assert.throws(() => pinNexonDir(cwd), /differ only in case/);
  } finally {
    cleanup(cwd);
  }
});

test("sameFolder: the long-path prefix and a different case name the same folder", (t) => {
  if (process.platform !== "win32") {
    t.skip("the \\\\?\\ prefix and case folding are Windows behaviours");
    return;
  }
  const root = tempDir();
  const other = tempDir("nexon-guard7-other-");
  try {
    assert.equal(sameFolder(root, `\\\\?\\${root}`), true);
    assert.equal(sameFolder(root, root.toUpperCase()), true);
    assert.equal(sameFolder(root, path.join(root, "..", path.basename(root))), true);
    assert.equal(sameFolder(root, other), false);
  } finally {
    cleanup(root);
    cleanup(other);
  }
});

/* -------------------------------------------------------------------------- */
/* the state the page reads                                                    */
/* -------------------------------------------------------------------------- */

const usage = { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 };

class QuietProvider implements Provider {
  async chat(_messages: ChatMessage[], _tools: unknown[], _cfg: Config): Promise<ModelReply> {
    return { content: "done", toolCalls: [], usage };
  }
}

test("session state: a quarantined folder is reported, and a state event is pushed", () => {
  const home = tempDir("nexon-guard7-home-");
  const cwd = tempDir();
  const store = new SessionStore(home);
  const record = store.create(cwd);
  const controller = new SessionController({ id: record.id, cwd, store, provider: new QuietProvider() });
  try {
    assert.equal(controller.state().quarantined, false);
    quarantineFolder(cwd, home, "changed during an unattended run");
    assert.equal(controller.state().quarantined, true);

    const events: Array<Record<string, unknown>> = [];
    const off = controller.subscribe((event) => events.push(event as unknown as Record<string, unknown>));
    controller.notifyState("changed during an unattended run");
    off();
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "state");
    assert.equal((events[0].state as Record<string, unknown>).quarantined, true);
  } finally {
    controller.close();
    cleanup(home);
    cleanup(cwd);
  }
});
