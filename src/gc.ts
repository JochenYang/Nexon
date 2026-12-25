import fs from "node:fs";
import path from "node:path";
import { resolveNexonHome } from "./profile.js";

/**
 * Garbage-collect session folders and trash entries under a unified retention policy.
 *
 * Safety rules, in order:
 * - A folder is only considered when it is a direct child of `<home>/sessions`
 *   or `<home>/trash`; symlinks/junctions are never followed (a link could
 *   point outside the home folder, and removing its target would be a data
 *   loss bug).
 * - A session is kept unless its `info.json` is readable, it is not pinned
 *   (when `keepPinned`), it carries no busy marker, and it is eligible under the
 *   configured retention rules. Unreadable metadata means we cannot prove it is
 *   safe to delete, so it is kept.
 * - Trash entries follow the same retention rules, measured by the entry's own
 *   mtime; an entry whose age cannot be read is kept.
 * - `dryRun` is the default: only `dryRun: false` actually deletes.
 *
 * Retention policy:
 * - `DEFAULT_RETENTION_POLICY` keeps the historical behavior: entries older than
 *   30 days are removed; pinned sessions and trash entries are included unless
 *   disabled with the existing options. All limits are overridable per category
 *   (`sessions`, `trash`) with `maxAgeDays`, `maxCount` and `maxBytes`.
 * - Pinned, busy and unreadable sessions are never removed and do not consume
 *   the `maxCount`/`maxBytes` budget of removable sessions.
 * - Newest entries are kept first. For `maxBytes`, the newest removable entry is
 *   always kept even when it alone exceeds the budget, so one large recent
 *   session cannot wipe the whole history; `maxBytes: 0` removes all removable
 *   entries.
 * - Snapshot repositories and artifacts live inside session folders and are
 *   owned by their stores; `gc` only removes whole session folders, so there is
 *   no separate snapshot/artifact category here.
 *
 * Busy detection is best-effort because a running session lives in another
 * process: the controller's in-memory `busy` flag is not on disk. A session
 * marks itself with `busy.lock` (or has an in-flight `info.json.<pid>.<hex>.tmp`) to be
 * skipped. The age cutoff covers the ordinary case, since every turn patches
 * `updated`.
 */
export type RetentionCategory = "sessions" | "trash";

export interface RetentionLimits {
  /** Remove entries whose timestamp is older than this many days; null disables the age limit. */
  maxAgeDays: number | null;
  /** Keep at most this many newest removable entries; null disables the count limit. */
  maxCount: number | null;
  /** Keep newest removable entries up to this many bytes; null disables the size limit. */
  maxBytes: number | null;
}

export interface RetentionPolicy {
  sessions: RetentionLimits;
  trash: RetentionLimits;
}

export type RetentionPolicyInput = Partial<Record<RetentionCategory, Partial<RetentionLimits>>>;

export const DEFAULT_RETENTION_POLICY: RetentionPolicy = {
  sessions: { maxAgeDays: 30, maxCount: null, maxBytes: null },
  trash: { maxAgeDays: 30, maxCount: null, maxBytes: null },
};

export interface GcCategorySummary {
  keep: number;
  remove: number;
  bytes: number;
  limits: RetentionLimits;
}

export interface GcPlan {
  remove: { path: string; reason: string; bytes: number; category?: RetentionCategory }[];
  keep: number;
  bytes: number;
  dryRun: boolean;
  /** Effective policy and per-category outcome (also present on dry runs). */
  policy?: RetentionPolicy;
  categories?: Record<RetentionCategory, GcCategorySummary>;
}

interface GcOptions {
  home?: string;
  olderThanDays?: number;
  includeTrash?: boolean;
  keepPinned?: boolean;
  /** Per-category age/count/size limits; omitted fields use the defaults. */
  retention?: RetentionPolicyInput;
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
  return home ?? resolveNexonHome();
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

function cloneLimits(limits: RetentionLimits): RetentionLimits {
  return { maxAgeDays: limits.maxAgeDays, maxCount: limits.maxCount, maxBytes: limits.maxBytes };
}

function validateLimitNumber(category: RetentionCategory, field: keyof RetentionLimits, value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`retention.${category}.${field} must be a non-negative finite number or null.`);
  }
  if (field !== "maxAgeDays" && !Number.isInteger(value)) {
    throw new RangeError(`retention.${category}.${field} must be a non-negative integer or null.`);
  }
  return value;
}

function applyPolicyInput(policy: RetentionPolicy, input: RetentionPolicyInput | undefined): void {
  if (!input) return;
  for (const category of ["sessions", "trash"] as const) {
    const rule = input[category];
    if (!rule) continue;
    if (rule.maxAgeDays !== undefined) {
      policy[category].maxAgeDays = validateLimitNumber(category, "maxAgeDays", rule.maxAgeDays);
    }
    if (rule.maxCount !== undefined) {
      policy[category].maxCount = validateLimitNumber(category, "maxCount", rule.maxCount);
    }
    if (rule.maxBytes !== undefined) {
      policy[category].maxBytes = validateLimitNumber(category, "maxBytes", rule.maxBytes);
    }
  }
}

/** Resolve the effective policy for one gc run without mutating the exported defaults. */
export function resolveRetentionPolicy(
  olderThanDays?: number,
  retention?: RetentionPolicyInput,
): RetentionPolicy {
  const policy: RetentionPolicy = {
    sessions: cloneLimits(DEFAULT_RETENTION_POLICY.sessions),
    trash: cloneLimits(DEFAULT_RETENTION_POLICY.trash),
  };
  if (olderThanDays !== undefined) {
    const days = normalizeDays(olderThanDays);
    policy.sessions.maxAgeDays = days;
    policy.trash.maxAgeDays = days;
  }
  applyPolicyInput(policy, retention);
  return policy;
}

function limitsActive(limits: RetentionLimits): boolean {
  return limits.maxAgeDays !== null || limits.maxCount !== null || limits.maxBytes !== null;
}

interface EligibleEntry {
  path: string;
  timestamp: number;
  bytes?: number;
  bytesOf: () => number;
  ageReason: (days: number) => string;
}

function bytesOf(entry: EligibleEntry): number {
  if (entry.bytes === undefined) entry.bytes = entry.bytesOf();
  return entry.bytes;
}

/**
 * Apply age, count and size rules to already safety-filtered entries. Returns the entries kept
 * and the removal candidates (with bytes calculated only for entries that leave).
 */
function selectByRetention(
  category: RetentionCategory,
  entries: EligibleEntry[],
  limits: RetentionLimits,
  now: number,
): { kept: EligibleEntry[]; removed: Candidate[]; keptBytes: number } {
  if (!limitsActive(limits)) {
    let total = 0;
    for (const entry of entries) total += bytesOf(entry);
    return { kept: entries, removed: [], keptBytes: total };
  }
  const ordered = [...entries].sort((a, b) => b.timestamp - a.timestamp || a.path.localeCompare(b.path));
  const removed: Candidate[] = [];
  let survivors = ordered;
  if (limits.maxAgeDays !== null) {
    const cutoff = now - limits.maxAgeDays * DAY_MS;
    const next: EligibleEntry[] = [];
    for (const entry of ordered) {
      if (entry.timestamp < cutoff) {
        removed.push({
          path: entry.path,
          reason: entry.ageReason(limits.maxAgeDays),
          bytes: bytesOf(entry),
          category,
        });
      } else {
        next.push(entry);
      }
    }
    survivors = next;
  }
  if (limits.maxCount !== null && survivors.length > limits.maxCount) {
    const keepCount = Math.max(0, Math.floor(limits.maxCount));
    const next: EligibleEntry[] = [];
    for (const [index, entry] of survivors.entries()) {
      if (index < keepCount) {
        next.push(entry);
      } else {
        removed.push({
          path: entry.path,
          reason: `exceeds ${category} retention count of ${keepCount} (${keepCount} newer kept)`,
          bytes: bytesOf(entry),
          category,
        });
      }
    }
    survivors = next;
  }
  if (limits.maxBytes !== null && survivors.length > 0) {
    const budget = limits.maxBytes;
    const next: EligibleEntry[] = [];
    let used = 0;
    let exceeded = false;
    for (const [index, entry] of survivors.entries()) {
      const size = bytesOf(entry);
      // Keep the newest entry even if it alone exceeds the budget unless the budget is zero.
      const fits = !exceeded && (budget === 0 ? false : index === 0 || used + size <= budget);
      if (fits) {
        next.push(entry);
        used += size;
      } else {
        // Oldest-first retention: once an entry does not fit, every older entry leaves too.
        exceeded = true;
        removed.push({
          path: entry.path,
          reason: `exceeds ${category} retention size of ${budget} bytes`,
          bytes: size,
          category,
        });
      }
    }
    survivors = next;
  }
  const keptBytes = survivors.reduce((total, entry) => total + bytesOf(entry), 0);
  return { kept: survivors, removed, keptBytes };
}

interface SessionScanResult {
  keep: number;
  removed: Candidate[];
  keptBytes: number;
}

/** Collect session folders eligible for removal; returns how many sessions stay. */
function scanSessions(
  home: string,
  limits: RetentionLimits,
  keepPinned: boolean,
  now: number,
): SessionScanResult {
  const sessionsDir = path.join(home, "sessions");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return { keep: 0, removed: [], keptBytes: 0 };
  }
  let keep = 0;
  const eligible: EligibleEntry[] = [];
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
    if (updated === null) {
      keep++;
      continue;
    }
    eligible.push({
      path: dir,
      timestamp: updated,
      bytesOf: () => dirBytes(dir),
      ageReason: (days) => `last updated ${new Date(updated).toISOString().slice(0, 10)}, older than ${days} day${days === 1 ? "" : "s"}`,
    });
  }
  const selected = selectByRetention("sessions", eligible, limits, now);
  return {
    keep: keep + selected.kept.length,
    removed: selected.removed,
    keptBytes: selected.keptBytes,
  };
}

interface TrashScanResult {
  keep: number;
  removed: Candidate[];
  keptBytes: number;
}

/** Trash entries are already-deleted sessions; when included, they follow the same policy. */
function scanTrash(home: string, limits: RetentionLimits, now: number): TrashScanResult {
  const trashDir = path.join(home, "trash");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(trashDir, { withFileTypes: true });
  } catch {
    return { keep: 0, removed: [], keptBytes: 0 };
  }
  let keep = 0;
  const eligible: EligibleEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(trashDir, entry.name);
    if (!inside(home, dir) || !isDirectChild(trashDir, dir)) continue;
    const trashed = mtimeOf(dir);
    // An entry whose age cannot be read is not provably old, so it stays.
    if (trashed === null) {
      keep++;
      continue;
    }
    eligible.push({
      path: dir,
      timestamp: trashed,
      bytesOf: () => dirBytes(dir),
      ageReason: (days) => `in trash since ${new Date(trashed).toISOString().slice(0, 10)}, older than ${days} day${days === 1 ? "" : "s"}`,
    });
  }
  const selected = selectByRetention("trash", eligible, limits, now);
  return {
    keep: keep + selected.kept.length,
    removed: selected.removed,
    keptBytes: selected.keptBytes,
  };
}

export function planGc(opts: GcOptions = {}): GcPlan {
  const home = nexonHome(opts.home);
  const policy = resolveRetentionPolicy(opts.olderThanDays, opts.retention);
  const now = Date.now();
  const keepPinned = opts.keepPinned !== false;
  const includeTrash = opts.includeTrash !== false;
  const sessions = scanSessions(home, policy.sessions, keepPinned, now);
  const trash = includeTrash
    ? scanTrash(home, policy.trash, now)
    : { keep: 0, removed: [] as Candidate[], keptBytes: 0 };
  const remove = [...sessions.removed, ...trash.removed];
  return {
    remove,
    keep: sessions.keep,
    bytes: remove.reduce((total, item) => total + item.bytes, 0),
    dryRun: true,
    policy,
    categories: {
      sessions: {
        keep: sessions.keep,
        remove: sessions.removed.length,
        bytes: sessions.removed.reduce((total, item) => total + item.bytes, 0),
        limits: cloneLimits(policy.sessions),
      },
      trash: {
        keep: trash.keep,
        remove: trash.removed.length,
        bytes: trash.removed.reduce((total, item) => total + item.bytes, 0),
        limits: cloneLimits(policy.trash),
      },
    },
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
    retention: opts.retention,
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
  const categories: Record<RetentionCategory, GcCategorySummary> = {
    sessions: {
      keep: plan.categories?.sessions.keep ?? plan.keep,
      remove: removed.filter((item) => item.category === "sessions").length,
      bytes: removed.filter((item) => item.category === "sessions").reduce((total, item) => total + item.bytes, 0),
      limits: cloneLimits(plan.policy?.sessions ?? DEFAULT_RETENTION_POLICY.sessions),
    },
    trash: {
      keep: plan.categories?.trash.keep ?? 0,
      remove: removed.filter((item) => item.category === "trash").length,
      bytes: removed.filter((item) => item.category === "trash").reduce((total, item) => total + item.bytes, 0),
      limits: cloneLimits(plan.policy?.trash ?? DEFAULT_RETENTION_POLICY.trash),
    },
  };
  return {
    remove: removed,
    keep: plan.keep,
    bytes: removed.reduce((total, item) => total + item.bytes, 0),
    dryRun: false,
    policy: plan.policy,
    categories,
  };
}

/**
 * If `trash_auto_clean` is enabled in `<home>/settings.json`, permanently remove trash entries
 * whose folder mtime is older than `trash_retention_days` (default 30, range 1–365).
 * Active sessions under `<home>/sessions/` are never candidates here, and disabled is the default.
 */
export function maybeAutoCleanTrash(homeInput?: string): { removed: number; bytes: number } {
  const home = nexonHome(homeInput);
  let settings: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(home, "settings.json"), "utf8")) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) settings = raw as Record<string, unknown>;
  } catch {
    return { removed: 0, bytes: 0 };
  }
  if (settings.trash_auto_clean !== true) return { removed: 0, bytes: 0 };
  const rawDays = settings.trash_retention_days;
  const days = typeof rawDays === "number" && Number.isInteger(rawDays) && rawDays >= 1 && rawDays <= 365 ? rawDays : 30;
  let plan: GcPlan;
  try {
    plan = runGc({
      home,
      dryRun: false,
      retention: {
        sessions: { maxAgeDays: null, maxCount: null, maxBytes: null },
        trash: { maxAgeDays: days, maxCount: null, maxBytes: null },
      },
    });
  } catch (err) {
    // runGc throws AggregateError after partially removing; report partial progress without throwing out of a timer.
    process.stderr.write(`[nexon] trash auto-clean had failures: ${err instanceof Error ? err.message : String(err)}\n`);
    return { removed: 0, bytes: 0 };
  }
  const trashItems = plan.remove.filter((item) => item.category === "trash");
  return {
    removed: trashItems.length,
    bytes: trashItems.reduce((sum, item) => sum + item.bytes, 0),
  };
}
