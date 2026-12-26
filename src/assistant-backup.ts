/**
 * Assistant state backup and restore: snapshots the coordinator's persistent, session-independent
 * state (`spaces/`, `tasks.json`, `tasks-events.jsonl`, and `memory/global/`) under
 * `<NEXON_HOME>/assistant-backups/<id>/`.
 *
 * Every restore creates a `pre-restore` backup first so rolling back a restore stays possible.
 * Symlinks are never followed or copied, backup IDs are validated strictly against traversal and
 * reserved names, and writes run under a shared file lock.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteJson, withFileLock } from "./session.js";

export type AssistantBackupReason = "new-segment" | "manual" | "pre-restore";

export interface AssistantBackupManifest {
  version: 1;
  id: string;
  reason: AssistantBackupReason;
  created_at: number;
  items: string[];
  byte_size: number;
}

export interface AssistantBackupSummary {
  id: string;
  reason: AssistantBackupReason;
  created_at: number;
  items: string[];
  byte_size: number;
}

export class AssistantBackupError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, message: string, code = "backup-invalid") {
    super(message);
    this.name = "AssistantBackupError";
    this.status = status;
    this.code = code;
  }
}

const BACKUP_ID = /^ab-[a-z0-9]+-[a-f0-9]{6}$/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const ASSISTANT_BACKUP_MAX = 20;
const VALID_REASONS = new Set<string>(["new-segment", "manual", "pre-restore"]);
const BACKUP_ITEMS = [
  { key: "spaces", rel: "spaces", kind: "dir" },
  { key: "tasks.json", rel: "tasks.json", kind: "file" },
  { key: "tasks-events.jsonl", rel: "tasks-events.jsonl", kind: "file" },
  { key: "memory/global", rel: path.join("memory", "global"), kind: "dir" },
] as const;

type BackupItemKey = (typeof BACKUP_ITEMS)[number]["key"];
const ALLOWED_ITEM_KEYS = new Set<string>(BACKUP_ITEMS.map((item) => item.key));

function backupsRoot(home: string): string {
  return path.join(home, "assistant-backups");
}

function lockPath(home: string): string {
  return path.join(backupsRoot(home), "backups.lock");
}

export function isAssistantBackupId(value: unknown): value is string {
  return typeof value === "string" && BACKUP_ID.test(value) && !WINDOWS_RESERVED.test(value);
}

function backupDir(home: string, id: unknown): string {
  if (!isAssistantBackupId(id)) {
    throw new AssistantBackupError(400, "Invalid assistant backup id.", "backup-invalid");
  }
  const root = path.resolve(backupsRoot(home));
  const dir = path.resolve(root, id);
  if (!dir.startsWith(root + path.sep)) {
    throw new AssistantBackupError(400, "Assistant backup id escapes backup root.", "backup-invalid");
  }
  return dir;
}

function newBackupId(now = Date.now()): string {
  return `ab-${now.toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
}

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Copy a directory tree without following symlinks (nor copying transient `.lock` files). */
function copyDirNoSymlinks(src: string, dst: string): number {
  let bytes = 0;
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name.endsWith(".lock")) continue;
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    const stat = fs.lstatSync(srcPath);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      bytes += copyDirNoSymlinks(srcPath, dstPath);
    } else if (stat.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
      bytes += stat.size;
    }
  }
  return bytes;
}

/** Copy a single regular non-symlink file. Returns null when skipped, or copied bytes (incl. 0). */
function copyFileNoSymlink(src: string, dst: string): number | null {
  const stat = fs.lstatSync(src);
  if (stat.isSymbolicLink() || !stat.isFile()) return null;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  return stat.size;
}

function parseManifest(raw: unknown, expectedId: string): AssistantBackupManifest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (row.version !== 1 || row.id !== expectedId || !isAssistantBackupId(row.id)) return null;
  if (typeof row.reason !== "string" || !VALID_REASONS.has(row.reason)) return null;
  if (typeof row.created_at !== "number" || !Number.isFinite(row.created_at)) return null;
  if (!Array.isArray(row.items)) return null;
  const seen = new Set<string>();
  const items: string[] = [];
  for (const item of row.items) {
    if (typeof item !== "string" || !ALLOWED_ITEM_KEYS.has(item)) return null;
    if (!seen.has(item)) {
      seen.add(item);
      items.push(item);
    }
  }
  const byteSize = typeof row.byte_size === "number" && Number.isFinite(row.byte_size) && row.byte_size >= 0
    ? row.byte_size
    : 0;
  return {
    version: 1,
    id: row.id,
    reason: row.reason as AssistantBackupReason,
    created_at: row.created_at,
    items,
    byte_size: byteSize,
  };
}

function readBackupManifest(dir: string, id: string): AssistantBackupManifest {
  const dirStat = lstatOrNull(dir);
  if (!dirStat) {
    throw new AssistantBackupError(404, "No such assistant backup.", "backup-not-found");
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new AssistantBackupError(500, "The backup directory is not valid.", "backup-corrupt");
  }
  const manifestPath = path.join(dir, "manifest.json");
  const manifestStat = lstatOrNull(manifestPath);
  if (!manifestStat) {
    throw new AssistantBackupError(404, "No such assistant backup.", "backup-not-found");
  }
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    throw new AssistantBackupError(500, "The backup manifest is not readable.", "backup-corrupt");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new AssistantBackupError(404, "No such assistant backup.", "backup-not-found");
    }
    throw new AssistantBackupError(500, "The backup manifest is not readable.", "backup-corrupt");
  }
  const manifest = parseManifest(raw, id);
  if (!manifest) {
    throw new AssistantBackupError(500, "The backup manifest is not valid.", "backup-corrupt");
  }
  return manifest;
}

function listBackupsUnlocked(home: string): AssistantBackupSummary[] {
  const root = backupsRoot(home);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: AssistantBackupSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isAssistantBackupId(entry.name)) continue;
    try {
      const manifest = readBackupManifest(path.join(root, entry.name), entry.name);
      out.push({
        id: manifest.id,
        reason: manifest.reason,
        created_at: manifest.created_at,
        items: manifest.items,
        byte_size: manifest.byte_size,
      });
    } catch {
      // Skip corrupt backups rather than failing the listing.
    }
  }
  return out.sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id));
}

function pruneBackupsUnlocked(home: string, keepIds: string | readonly string[]): void {
  const keep = new Set(Array.isArray(keepIds) ? keepIds : [keepIds]);
  const root = backupsRoot(home);
  const all = listBackupsUnlocked(home);
  const validIds = new Set(all.map((row) => row.id));
  if (all.length > ASSISTANT_BACKUP_MAX) {
    const keepOthers = Math.max(0, ASSISTANT_BACKUP_MAX - keep.size);
    const toRemove = all.filter((row) => !keep.has(row.id)).slice(keepOthers);
    for (const row of toRemove) {
      try {
        fs.rmSync(path.join(root, row.id), { recursive: true, force: true });
      } catch {
        // Best effort pruning; the newest backup is already safely written.
      }
    }
  }
  // Best-effort cleanup of corrupt backup directories when total folders exceed the cap so they
  // cannot accumulate unboundedly.
  try {
    const entries = fs.readdirSync(root, { withFileTypes: true });
    const corrupt: Array<{ name: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !isAssistantBackupId(entry.name)) continue;
      if (keep.has(entry.name) || validIds.has(entry.name)) continue;
      try {
        corrupt.push({ name: entry.name, mtimeMs: fs.lstatSync(path.join(root, entry.name)).mtimeMs });
      } catch {
        // Ignore entries disappearing concurrently.
      }
    }
    const maxCorrupt = Math.max(0, ASSISTANT_BACKUP_MAX - Math.min(all.length, ASSISTANT_BACKUP_MAX));
    corrupt.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    for (const stale of corrupt.slice(maxCorrupt)) {
      try {
        fs.rmSync(path.join(root, stale.name), { recursive: true, force: true });
      } catch {
        // Best effort cleanup.
      }
    }
  } catch {
    // Best effort pruning.
  }
}

function createBackupUnlocked(
  home: string,
  reason: AssistantBackupReason,
  now: number,
  options: { skipPrune?: boolean; keepIds?: readonly string[] } = {},
): AssistantBackupSummary {
  const root = backupsRoot(home);
  fs.mkdirSync(root, { recursive: true });
  let id = newBackupId(now);
  while (fs.existsSync(path.join(root, id))) id = newBackupId(now);
  const dir = path.join(root, id);
  const staging = `${dir}.tmp-${process.pid}-${crypto.randomBytes(2).toString("hex")}`;
  const items: BackupItemKey[] = [];
  let byteSize = 0;
  try {
    fs.mkdirSync(staging, { recursive: true });
    for (const item of BACKUP_ITEMS) {
      const src = path.join(home, item.rel);
      const stat = lstatOrNull(src);
      if (!stat || stat.isSymbolicLink()) continue;
      const dst = path.join(staging, item.rel);
      if (item.kind === "dir") {
        if (!stat.isDirectory()) continue;
        byteSize += copyDirNoSymlinks(src, dst);
        items.push(item.key);
      } else {
        if (!stat.isFile()) continue;
        const copied = copyFileNoSymlink(src, dst);
        if (copied !== null) {
          byteSize += copied;
          items.push(item.key);
        }
      }
    }
    const manifest: AssistantBackupManifest = {
      version: 1,
      id,
      reason,
      created_at: now,
      items,
      byte_size: byteSize,
    };
    atomicWriteJson(path.join(staging, "manifest.json"), manifest);
    fs.renameSync(staging, dir);
    if (!options.skipPrune) {
      pruneBackupsUnlocked(home, [id, ...(options.keepIds ?? [])]);
    }
    return { id, reason, created_at: now, items, byte_size: byteSize };
  } catch (err) {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* ignore cleanup error */ }
    throw err;
  }
}

/** Create a snapshot of assistant persistent state (`spaces/`, tasks, global memory). */
export function createAssistantBackup(
  home: string,
  reason: AssistantBackupReason = "manual",
  now = Date.now(),
): AssistantBackupSummary {
  return withFileLock(lockPath(home), () => createBackupUnlocked(home, reason, now));
}

/** List all readable assistant backups, newest first. */
export function listAssistantBackups(home: string): AssistantBackupSummary[] {
  return listBackupsUnlocked(home);
}

interface SwapHandle {
  rollback: () => void;
  cleanup: () => void;
}

function uniqueTempPath(target: string, tag: string): string {
  return `${target}.${tag}-${process.pid}-${crypto.randomBytes(2).toString("hex")}`;
}

function removeEntryBestEffort(target: string): void {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    // Best effort cleanup; live state is already swapped.
  }
}

/**
 * Swap contents of a directory in place while preserving a sibling `.lock` file (used for
 * `spaces/` so `spaces/spaces.json.lock` is never unlinked while held).
 */
function swapDirContentsPreservingLock(
  target: string,
  stage: string | null,
  preserveNames: ReadonlySet<string>,
): SwapHandle {
  fs.mkdirSync(target, { recursive: true });
  const oldDir = uniqueTempPath(target, "old");
  fs.mkdirSync(oldDir, { recursive: true });
  const movedOut: string[] = [];
  const movedIn: string[] = [];
  try {
    for (const entry of fs.readdirSync(target)) {
      if (preserveNames.has(entry)) continue;
      fs.renameSync(path.join(target, entry), path.join(oldDir, entry));
      movedOut.push(entry);
    }
    if (stage !== null) {
      for (const entry of fs.readdirSync(stage)) {
        if (preserveNames.has(entry)) continue;
        fs.renameSync(path.join(stage, entry), path.join(target, entry));
        movedIn.push(entry);
      }
      removeEntryBestEffort(stage);
    }
  } catch (err) {
    for (const entry of movedIn.slice().reverse()) {
      try { fs.rmSync(path.join(target, entry), { recursive: true, force: true }); } catch { /* best effort */ }
    }
    for (const entry of movedOut.slice().reverse()) {
      try { fs.renameSync(path.join(oldDir, entry), path.join(target, entry)); } catch { /* best effort */ }
    }
    removeEntryBestEffort(oldDir);
    throw err;
  }
  return {
    rollback: () => {
      for (const entry of movedIn.slice().reverse()) {
        try { fs.rmSync(path.join(target, entry), { recursive: true, force: true }); } catch { /* best effort */ }
      }
      for (const entry of movedOut.slice().reverse()) {
        fs.renameSync(path.join(oldDir, entry), path.join(target, entry));
      }
      removeEntryBestEffort(oldDir);
    },
    cleanup: () => {
      removeEntryBestEffort(oldDir);
    },
  };
}

function swapDirWhole(target: string, stage: string | null): SwapHandle {
  const existing = lstatOrNull(target);
  const old = uniqueTempPath(target, "old");
  if (existing) fs.renameSync(target, old);
  try {
    if (stage !== null) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(stage, target);
    }
  } catch (err) {
    if (existing && lstatOrNull(old) && !lstatOrNull(target)) {
      try { fs.renameSync(old, target); } catch { /* best effort rollback */ }
    }
    throw err;
  }
  return {
    rollback: () => {
      if (stage !== null && lstatOrNull(target)) {
        fs.rmSync(target, { recursive: true, force: true });
      }
      if (existing && lstatOrNull(old)) {
        fs.renameSync(old, target);
      }
    },
    cleanup: () => {
      if (existing) removeEntryBestEffort(old);
    },
  };
}

function swapFile(target: string, stage: string | null): SwapHandle {
  const existing = lstatOrNull(target);
  const old = uniqueTempPath(target, "old");
  if (existing) {
    fs.renameSync(target, old);
  }
  try {
    if (stage !== null) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(stage, target);
    }
  } catch (err) {
    if (existing && lstatOrNull(old) && !lstatOrNull(target)) {
      try { fs.renameSync(old, target); } catch { /* best effort rollback */ }
    }
    throw err;
  }
  return {
    rollback: () => {
      if (stage !== null && lstatOrNull(target)) {
        fs.rmSync(target, { recursive: true, force: true });
      }
      if (existing && lstatOrNull(old)) {
        fs.renameSync(old, target);
      }
    },
    cleanup: () => {
      if (existing) removeEntryBestEffort(old);
    },
  };
}

/**
 * Restore assistant persistent state from a saved backup. Always creates a `pre-restore` backup
 * of the current state first so the restore itself can be undone.
 */
export function restoreAssistantBackup(
  home: string,
  backupId: unknown,
  now = Date.now(),
): { restored_id: string; backup_id: string; items: string[] } {
  return withFileLock(lockPath(home), () => {
    const dir = backupDir(home, backupId);
    const manifest = readBackupManifest(dir, backupId as string);
    // Verify every declared item exists, is not a symlink, and matches its expected kind before
    // taking the pre-restore snapshot or touching live state.
    for (const item of BACKUP_ITEMS) {
      if (!manifest.items.includes(item.key)) continue;
      const src = path.join(dir, item.rel);
      const stat = lstatOrNull(src);
      if (!stat) {
        throw new AssistantBackupError(500, `Backup is missing declared item "${item.key}".`, "backup-corrupt");
      }
      if (stat.isSymbolicLink()) {
        throw new AssistantBackupError(500, `Backup item "${item.key}" must not be a symlink.`, "backup-corrupt");
      }
      if (item.kind === "dir" && !stat.isDirectory()) {
        throw new AssistantBackupError(500, `Backup item "${item.key}" is not a directory.`, "backup-corrupt");
      }
      if (item.kind === "file" && !stat.isFile()) {
        throw new AssistantBackupError(500, `Backup item "${item.key}" is not a regular file.`, "backup-corrupt");
      }
    }
    const tasksLockTarget = path.join(home, "tasks.json");
    const spacesRoot = path.join(home, "spaces");
    const spacesLockTarget = path.join(spacesRoot, "spaces.json");
    const spacesExistedBefore = lstatOrNull(spacesRoot) !== null;
    const outcome = withFileLock(tasksLockTarget, () => withFileLock(spacesLockTarget, () => {
      // Snapshot current state without pruning so restoring the oldest backup at the retention cap
      // cannot delete the backup we are about to read.
      const safety = createBackupUnlocked(home, "pre-restore", now, { skipPrune: true });
      const staged = new Map<BackupItemKey, string>();
      try {
        for (const item of BACKUP_ITEMS) {
          if (!manifest.items.includes(item.key)) continue;
          const src = path.join(dir, item.rel);
          const target = path.join(home, item.rel);
          const stage = uniqueTempPath(target, "restore");
          staged.set(item.key, stage);
          if (item.kind === "dir") {
            fs.mkdirSync(path.dirname(stage), { recursive: true });
            copyDirNoSymlinks(src, stage);
          } else {
            const copied = copyFileNoSymlink(src, stage);
            if (copied === null) {
              throw new AssistantBackupError(500, `Backup item "${item.key}" is not a regular file.`, "backup-corrupt");
            }
          }
        }
      } catch (err) {
        for (const stage of staged.values()) removeEntryBestEffort(stage);
        throw err;
      }

      const swapped: SwapHandle[] = [];
      try {
        for (const item of BACKUP_ITEMS) {
          const target = path.join(home, item.rel);
          const stage = staged.get(item.key) ?? null;
          if (stage === null && !lstatOrNull(target)) continue;
          if (item.key === "spaces") {
            swapped.push(swapDirContentsPreservingLock(target, stage, new Set(["spaces.json.lock"])));
          } else if (item.kind === "dir") {
            swapped.push(swapDirWhole(target, stage));
          } else {
            swapped.push(swapFile(target, stage));
          }
          staged.delete(item.key);
        }
      } catch (err) {
        let rollbackFailed = false;
        for (const handle of swapped.slice().reverse()) {
          try {
            handle.rollback();
          } catch {
            rollbackFailed = true;
          }
        }
        for (const stage of staged.values()) removeEntryBestEffort(stage);
        const detail = err instanceof Error ? err.message : String(err);
        const suffix = rollbackFailed ? " Rollback was incomplete;" : " Changes were rolled back;";
        throw new AssistantBackupError(
          500,
          `Restore failed (${detail}).${suffix} pre-restore backup saved as ${safety.id}.`,
          "backup-restore-failed",
        );
      }

      for (const handle of swapped) handle.cleanup();
      pruneBackupsUnlocked(home, [safety.id]);
      return { restored_id: manifest.id, backup_id: safety.id, items: manifest.items };
    }));
    if (!spacesExistedBefore && !manifest.items.includes("spaces")) {
      try {
        fs.rmdirSync(spacesRoot);
      } catch {
        // Keep if a concurrent operation added entries.
      }
    }
    return outcome;
  });
}
