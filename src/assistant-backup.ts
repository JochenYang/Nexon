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

/** Copy a directory tree without following symlinks, returning total bytes copied. */
function copyDirNoSymlinks(src: string, dst: string): number {
  let bytes = 0;
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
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

function copyFileNoSymlink(src: string, dst: string): number {
  const stat = fs.lstatSync(src);
  if (stat.isSymbolicLink() || !stat.isFile()) return 0;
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
  const items = row.items.filter((item): item is string => typeof item === "string" && ALLOWED_ITEM_KEYS.has(item));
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
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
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

function pruneBackupsUnlocked(home: string, keepId: string): void {
  const root = backupsRoot(home);
  const all = listBackupsUnlocked(home);
  if (all.length <= ASSISTANT_BACKUP_MAX) return;
  const toRemove = all.filter((row) => row.id !== keepId).slice(Math.max(0, ASSISTANT_BACKUP_MAX - 1));
  for (const row of toRemove) {
    try {
      fs.rmSync(path.join(root, row.id), { recursive: true, force: true });
    } catch {
      // Best effort pruning; the newest backup is already safely written.
    }
  }
}

function createBackupUnlocked(home: string, reason: AssistantBackupReason, now: number): AssistantBackupSummary {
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
      if (!fs.existsSync(src)) continue;
      const dst = path.join(staging, item.rel);
      if (item.kind === "dir") {
        byteSize += copyDirNoSymlinks(src, dst);
        items.push(item.key);
      } else {
        const copied = copyFileNoSymlink(src, dst);
        if (copied > 0) {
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
    pruneBackupsUnlocked(home, id);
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

function replaceDirFromBackup(src: string, dst: string): void {
  const parent = path.dirname(dst);
  fs.mkdirSync(parent, { recursive: true });
  const stage = `${dst}.restore-${process.pid}-${crypto.randomBytes(2).toString("hex")}`;
  const old = `${dst}.old-${process.pid}-${crypto.randomBytes(2).toString("hex")}`;
  copyDirNoSymlinks(src, stage);
  const hadExisting = fs.existsSync(dst);
  try {
    if (hadExisting) fs.renameSync(dst, old);
    fs.renameSync(stage, dst);
    if (hadExisting) fs.rmSync(old, { recursive: true, force: true });
  } catch (err) {
    if (!fs.existsSync(dst) && hadExisting && fs.existsSync(old)) {
      try { fs.renameSync(old, dst); } catch { /* best effort rollback */ }
    }
    try { fs.rmSync(stage, { recursive: true, force: true }); } catch { /* ignore cleanup error */ }
    throw err;
  }
}

function replaceFileFromBackup(src: string, dst: string): void {
  const stat = fs.lstatSync(src);
  if (stat.isSymbolicLink() || !stat.isFile()) return;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.restore-${process.pid}-${crypto.randomBytes(2).toString("hex")}`;
  fs.copyFileSync(src, tmp);
  fs.renameSync(tmp, dst);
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
    // Verify every declared item is present in the snapshot before touching live state.
    for (const item of BACKUP_ITEMS) {
      if (manifest.items.includes(item.key) && !fs.existsSync(path.join(dir, item.rel))) {
        throw new AssistantBackupError(500, `Backup is missing declared item "${item.key}".`, "backup-corrupt");
      }
    }
    // Snapshot current state before touching anything on disk.
    const safety = createBackupUnlocked(home, "pre-restore", now);
    for (const item of BACKUP_ITEMS) {
      const target = path.join(home, item.rel);
      const src = path.join(dir, item.rel);
      if (manifest.items.includes(item.key)) {
        if (item.kind === "dir") {
          replaceDirFromBackup(src, target);
        } else {
          replaceFileFromBackup(src, target);
        }
      } else if (fs.existsSync(target)) {
        // An item absent when the backup was taken is removed so restored state matches the snapshot.
        fs.rmSync(target, { recursive: true, force: true });
      }
    }
    return { restored_id: manifest.id, backup_id: safety.id, items: manifest.items };
  });
}
