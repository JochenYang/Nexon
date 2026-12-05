import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Garbage-collect session folders and trash entries.
 *
 * Safety rules, in order:
 * - A folder is only considered when it is a direct child of `<home>/sessions`
 *   or `<home>/trash`; symlinks/junctions are never followed (a link could
 *   point outside the home folder, and removing its target would be a data
 *   loss bug).
 * - A session is kept unless its `info.json` is readable, it is not pinned
 *   (when `keepPinned`), it carries no busy marker, and `updated` is older
 *   than the cutoff. Unreadable metadata means we cannot prove it is safe to
 *   delete, so it is kept.
 * - Trash entries follow the same cutoff, measured by the entry's own mtime;
 *   an entry whose age cannot be read is kept.
 * - `dryRun` is the default: only `dryRun: false` actually deletes.
 *
 * Busy detection is best-effort because a running session lives in another
 * process: the controller's in-memory `busy` flag is not on disk. A session
 * marks itself with `busy.lock` (or has an in-flight `info.json.<pid>.<hex>.tmp`) to be
 * skipped. The age cutoff covers the ordinary case, since every turn patches
 * `updated`.
 */
export interface GcPlan {
  remove: { path: string; reason: string; bytes: number }[];
  keep: number;
  bytes: number;
  dryRun: boolean;
}

interface GcOptions {
  home?: string;
  olderThanDays?: number;
  includeTrash?: boolean;
  keepPinned?: boolean;
}

const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 30;
/** Files whose presence means a writer may be using the folder right now. */
const BUSY_MARKERS = ["busy.lock"];

/** A session being written right now: `busy.lock`, or any in-flight `info.json.<pid>.<hex>.tmp`. */
function hasBusyMarker(dir: string): boolean {
  if (BUSY_MARKERS.some((marker) => fs.existsSync(path.join(dir, marker)))) return true;
  try {
    return fs.readdirSync(dir).some((name) => name.startsWith("info.json.") && name.endsWith(".tmp"));
  } catch {
    return false;
  }
}

type Candidate = GcPlan["remove"][number];

function nexonHome(home?: string): string {
  return home ?? process.env.NEXON_HOME ?? path.join(os.homedir(), ".nexon");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asTime(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function readSessionInfo(file: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function mtimeOf(target: string): number | null {
  try {
    return asTime(fs.lstatSync(target).mtimeMs);
  } catch {
    return null;
  }
}

function realOr(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

/** True when `target` resolves to `root` or a path inside it. */
function inside(root: string, target: string): boolean {
  const relative = path.relative(realOr(root), realOr(target));
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

/** Direct child only: `sessions/<id>` or `trash/<id>`, never the folder itself. */
function isDirectChild(root: string, target: string): boolean {
  return path.dirname(path.resolve(target)) === path.resolve(root);
}

/**
 * Recursive size, without following links: a symlink contributes its own
 * entry size and its target's tree is never walked.
 */
function dirBytes(root: string): number {
  let total = 0;
  const stack = [root];
  while (stack.length) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      try {
        total += fs.lstatSync(full).size;
      } catch {
        continue;
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) stack.push(full);
    }
  }
  return total;
}

function normalizeDays(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : DEFAULT_DAYS;
}

/** Collect session folders eligible for removal; returns how many sessions stay. */
function scanSessions(home: string, cutoff: number, days: number, keepPinned: boolean, out: Candidate[]): number {
  const sessionsDir = path.join(home, "sessions");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let keep = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(sessionsDir, entry.name);
    if (!inside(home, dir) || !isDirectChild(sessionsDir, dir)) {
      keep++;
      continue;
    }
    const info = readSessionInfo(path.join(dir, "info.json"));
    if (!info) {
      // No usable metadata: pinned state is unknown, so the folder stays.
      keep++;
      continue;
    }
    if (hasBusyMarker(dir)) {
      keep++;
      continue;
    }
    if (info.pinned === true && keepPinned) {
      keep++;
      continue;
    }
    const updated = asTime(info.updated) ?? mtimeOf(dir);
    if (updated === null || updated >= cutoff) {
      keep++;
      continue;
    }
    out.push({
      path: dir,
      reason: `last updated ${new Date(updated).toISOString().slice(0, 10)}, older than ${days} day${days === 1 ? "" : "s"}`,
      bytes: dirBytes(dir),
    });
  }
  return keep;
}

/** Trash entries are already-deleted sessions; when included, only the old ones are planned. */
function scanTrash(home: string, cutoff: number, days: number, out: Candidate[]): void {
  const trashDir = path.join(home, "trash");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(trashDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(trashDir, entry.name);
    if (!inside(home, dir) || !isDirectChild(trashDir, dir)) continue;
    const trashed = mtimeOf(dir);
    // An entry whose age cannot be read is not provably old, so it stays.
    if (trashed === null || trashed >= cutoff) continue;
    out.push({
      path: dir,
      reason: `in trash since ${new Date(trashed).toISOString().slice(0, 10)}, older than ${days} day${days === 1 ? "" : "s"}`,
      bytes: dirBytes(dir),
    });
  }
}

export function planGc(opts: GcOptions = {}): GcPlan {
  const home = nexonHome(opts.home);
  const days = normalizeDays(opts.olderThanDays);
  const cutoff = Date.now() - days * DAY_MS;
  const keepPinned = opts.keepPinned !== false;
  const includeTrash = opts.includeTrash !== false;
  const remove: Candidate[] = [];
  const keep = scanSessions(home, cutoff, days, keepPinned, remove);
  if (includeTrash) scanTrash(home, cutoff, days, remove);
  return {
    remove,
    keep,
    bytes: remove.reduce((total, item) => total + item.bytes, 0),
    dryRun: true,
  };
}

export function runGc(opts: GcOptions & { dryRun?: boolean } = {}): GcPlan {
  const home = nexonHome(opts.home);
  const dryRun = opts.dryRun !== false;
  const plan = planGc({
    home,
    olderThanDays: opts.olderThanDays,
    includeTrash: opts.includeTrash,
    keepPinned: opts.keepPinned,
  });
  if (dryRun) return plan;

  const removed: Candidate[] = [];
  const failures: Error[] = [];
  const sessionsDir = path.join(home, "sessions");
  const trashDir = path.join(home, "trash");
  for (const item of plan.remove) {
    // Re-check at delete time: the plan is not a capability to remove anything
    // else, and a link swapped in after planning must not be followed.
    if (!inside(home, item.path) || (!isDirectChild(sessionsDir, item.path) && !isDirectChild(trashDir, item.path))) {
      failures.push(new Error(`refusing to remove ${item.path}: outside the sessions and trash folders`));
      continue;
    }
    try {
      if (fs.lstatSync(item.path).isSymbolicLink()) continue;
      fs.rmSync(item.path, { recursive: true, force: false });
      removed.push(item);
    } catch (err) {
      failures.push(new Error(`could not remove ${item.path}: ${messageOf(err)}`));
    }
  }
  if (failures.length) {
    throw new AggregateError(failures, `gc removed ${removed.length} of ${plan.remove.length} planned paths`);
  }
  return {
    remove: removed,
    keep: plan.keep,
    bytes: removed.reduce((total, item) => total + item.bytes, 0),
    dryRun: false,
  };
}
