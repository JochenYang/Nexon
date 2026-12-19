/**
 * The read-before-write ledger: one identity per file the session has read, compared on every
 * write. Size, mtime, inode and ctime are all compared together, so a replacement that keeps the
 * timestamp (`cp -p`, `rsync -t`, an unpacked archive) still changes the inode or ctime and is
 * refused.
 *
 * The ledger is memory-only on purpose: a file on disk could be forged by the model itself in
 * full-access mode, so a restart starts with an empty ledger and the model must read again.
 * The check runs again after an approval card resolves; the remaining milliseconds between that
 * recheck and the locked write are a known TOCTOU limitation (see agent.ts).
 */

import fs from "node:fs";
import path from "node:path";
import { canonicalTargetOf } from "./tools/paths.js";

export type ReadLedgerVerdict = "ok" | "unread" | "changed";

export interface FileIdentity {
  size: string;
  mtime: string;
  inode: string;
  ctime: string;
}

function pathKey(absolute: string): string {
  const resolved = path.resolve(absolute);
  const canonical = canonicalTargetOf(resolved);
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

/** The identity of the file at `absolute`, or null when it is missing or not a file. */
export function fileIdentity(absolute: string): FileIdentity | null {
  try {
    const stat = fs.statSync(absolute, { bigint: true });
    if (!stat.isFile()) return null;
    return {
      size: stat.size.toString(),
      mtime: stat.mtimeNs.toString(),
      inode: stat.ino.toString(),
      ctime: stat.ctimeNs.toString(),
    };
  } catch {
    return null;
  }
}

function sameIdentity(one: FileIdentity, other: FileIdentity): boolean {
  return one.size === other.size && one.mtime === other.mtime
    && one.inode === other.inode && one.ctime === other.ctime;
}

export class FileReadLedger {
  private readonly entries = new Map<string, { path: string; identity: FileIdentity }>();

  /** Remember the current identity of a file that was just read (or just written by us). */
  record(absolute: string): void {
    const identity = fileIdentity(absolute);
    const key = pathKey(absolute);
    if (!identity) {
      this.entries.delete(key);
    } else {
      this.entries.set(key, { path: path.resolve(absolute), identity });
    }
  }

  /** Forget one file; absent is a no-op. */
  forget(absolute: string): void {
    this.entries.delete(pathKey(absolute));
  }

  /**
   * Whether a write to `absolute` is allowed: `unread` when the file exists and the session never
   * read it, `changed` when it was read and no longer has the same identity, `ok` otherwise (a
   * missing file is a new file and needs no prior read).
   */
  check(absolute: string): ReadLedgerVerdict {
    const key = pathKey(absolute);
    const entry = this.entries.get(key);
    if (!entry) {
      let exists = false;
      try { exists = fs.statSync(absolute).isFile(); } catch { exists = false; }
      return exists ? "unread" : "ok";
    }
    const current = fileIdentity(absolute);
    if (!current) return "changed";
    return sameIdentity(entry.identity, current) ? "ok" : "changed";
  }

  clear(): void {
    this.entries.clear();
  }
}
