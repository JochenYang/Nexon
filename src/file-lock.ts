import fs from "node:fs";
import path from "node:path";

const LOCK_RETRY_MS = 15;
const LOCK_TIMEOUT_MS = 5_000;
/** A lock older than this cannot belong to a live writer: its owner crashed before unlinking it. */
const LOCK_STALE_MS = 15_000;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

/**
 * Run `fn` while holding a cross-process lock next to `file`. The read-modify-write cycles on
 * `trusted.json`, `quarantine.json`, `settings.json` and versioned storage must not interleave:
 * without the lock two processes each read the old value and the later write silently drops the
 * other's entry. A lock that cannot be taken throws, so a caller on the tamper path fails closed
 * instead of writing an incomplete record.
 */
export function withFileLock<T>(file: string, fn: () => T): T {
  const lock = file + ".lock";
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lock, "wx");
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    // The lock exists. A stale one is removed; one that cannot be removed (a directory, or a file
    // this account may not delete) is waited out until the timeout, never spun on forever.
    let age: number | null = null;
    try {
      age = Date.now() - fs.statSync(lock).mtimeMs;
    } catch {
      // It may have disappeared between the failed open and the stat; retry below.
    }
    if (age !== null && age > LOCK_STALE_MS) {
      try {
        fs.rmSync(lock, { force: true });
      } catch {
        // Keep waiting: the deadline below turns this into a fail-closed error.
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for the lock on ${file}; another Nexon process is writing it`);
    }
    Atomics.wait(sleepCell, 0, 0, LOCK_RETRY_MS);
  }
  try {
    fs.writeSync(fd, String(process.pid));
  } finally {
    fs.closeSync(fd);
  }
  try {
    return fn();
  } finally {
    try {
      fs.rmSync(lock, { force: true });
    } catch {
      // The lock is advisory; a leftover one is removed once it is stale.
    }
  }
}
