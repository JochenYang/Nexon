import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { resolveTrustedBinary } from "./trusted-bin.js";
import { isCredentialPath } from "./policy.js";

/**
 * Rollback snapshots for a session.
 *
 * Design constraints, and why each part looks the way it does:
 *  - The user's repository must never be touched. All git commands run against
 *    an independent "shadow" repository (`<dir>/snapshots.git`) with
 *    `GIT_DIR`/`GIT_WORK_TREE` overridden, so a real `git init` in the work
 *    directory is just another ignored folder.
 *  - Snapshots are commits whose message carries a small JSON metadata line.
 *    That keeps the store self-contained: refs under `refs/nexon-snapshots/`
 *    are the index, and no side database can drift from the refs.
 *  - `restore()` may only mutate the work tree after every read-only check has
 *    passed. It stages the target tree in a throw-away index, computes what
 *    would change, validates path conflicts, and only then writes files.
 *  - Files ignored by the user's `.gitignore` are never added to snapshots and
 *    are therefore never deleted by a restore. That is deliberate: rewinding
 *    must not destroy scratch/build output the user asked git to ignore.
 */

export interface Snapshot {
  /** Short name of the snapshot ref (stable and sortable). */
  id: string;
  /** Full ref, `refs/nexon-snapshots/<id>`. */
  ref: string;
  /** Epoch milliseconds when the snapshot was created. */
  at: number;
  /** Human label, e.g. "before message 3". */
  label: string;
  /** Number of files stored in the snapshot. */
  files: number;
  /** Caller-supplied correlation id, stored verbatim. */
  messageId?: string;
  /** Whether the snapshot was taken before a turn wrote or right after it ended. */
  phase?: "before" | "after";
}

export interface RestoreResult {
  ok: boolean;
  restored: string[];
  removed: string[];
  error?: string;
  /** What the restore (or a preview of it) would do to each file, when it was asked for. */
  changes?: RetractChange[];
}

/** What taking a checkpoint back does to one file, and the diff that would be undone. */
export interface RetractChange {
  /** Workspace-relative path as git reports it (forward slashes). */
  path: string;
  /** What the retraction does to the file. */
  action: "create" | "modify" | "delete";
  /** Lines the diff shows as added / removed, the same way round as `diff`; only with a diff. */
  added?: number;
  removed?: number;
  /** Unified diff of the checkpoint against the folder as it is now, i.e. what would be undone. */
  diff?: string;
  /** The diff was cut at the limit. */
  truncated?: boolean;
}

/** Refuse to snapshot directories above this file count by default. */
export const MAX_SNAPSHOT_FILES = 20_000;

/** How much of a folder's changes the change card carries, in files. */
const MAX_CHANGE_FILES = 200;
/** A file added since a snapshot is read to count its lines; past this it is only named. */
const ADDED_FILE_READ_LIMIT = 2_000_000;
/** All the added files a change card reads put together: a folder without a .gitignore can hold
 *  thousands of them, and the card is made at the end of every turn. */
const ADDED_READ_BUDGET = 4_000_000;

/** Default per-git-invocation timeout. */
const DEFAULT_TIMEOUT_MS = 60_000;

/** Large enough for `ls-files -z` / `ls-tree` on a max-size snapshot. */
const MAX_GIT_BUFFER = 64 * 1024 * 1024;

/** A preview carries at most this many file diffs; the rest are named without one. */
const MAX_PREVIEW_DIFFS = 20;
/** A single file's preview diff is cut to this many lines or bytes, whichever comes first. */
const MAX_PREVIEW_DIFF_LINES = 400;
const MAX_PREVIEW_DIFF_BYTES = 24_000;

/** Inline diff bounds returned alongside a change listing so Review opens without extra round-trips. */
const INLINE_PATCH_MAX_FILES = 30;
const INLINE_PATCH_FILE_BYTES = 64_000;
const INLINE_PATCH_TOTAL_BYTES = 384_000;

const ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const REF_PREFIX = "refs/nexon-snapshots/";
const META_PREFIX = "Nexon-Snapshot: ";
const MAX_ERROR_TAIL = 2_000;

interface SnapshotMeta {
  at: number;
  label: string;
  files: number;
  messageId?: string;
  phase?: "before" | "after";
}

interface SnapshotStoreOptions {
  /** Override the file-count guard (used by tests). */
  maxFiles?: number;
  /** Override the per-git-command timeout. */
  timeoutMs?: number;
  /**
   * Paths of the working folder, relative to it, that the change card never names or shows —
   * Nexon's own home, when it lies inside the folder. They are still snapshotted, so a rewind
   * puts them back as it does any other file.
   */
  hide?: string[];
}

interface GitRun {
  status: number;
  stdout: string;
  stderr: string;
}

interface GitFailure {
  status?: number | null;
  signal?: string | null;
  code?: string | number;
  stdout?: unknown;
  stderr?: unknown;
  message?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return "";
}

function truncateTail(text: string, limit: number): string {
  return text.length <= limit ? text : `…${text.slice(text.length - limit)}`;
}

/** Normalize an absolute path for set membership; Windows paths are case-insensitive. */
function pathKey(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInsideOrEqual(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function toPosix(target: string): string {
  return target.split(path.sep).join("/");
}

/**
 * `id` and `name` become ref path components, so they must be safe for git as
 * well as satisfying the public character set. Git rejects `.`, `..`, names
 * starting with `.`, names ending in `.`, and `.lock` suffixes; reject those up
 * front with an actionable message instead of surfacing a cryptic git error.
 */
function validateRefName(value: string, what: string): string {
  const valid =
    typeof value === "string" &&
    ID_RE.test(value) &&
    value !== "." &&
    value !== ".." &&
    !value.startsWith(".") &&
    !value.endsWith(".") &&
    !value.includes("..") &&
    !value.toLowerCase().endsWith(".lock");
  if (!valid) {
    throw new Error(
      `Invalid ${what} ${JSON.stringify(value)}: expected 1-64 characters matching ${ID_RE.source} and a valid git ref name.`,
    );
  }
  return value;
}

/** Escape a relative path for a gitignore pattern (balanced-safe, no glob surprises). */
function escapeIgnorePattern(rel: string): string {
  let out = "";
  for (const ch of rel) {
    out += "\\*?[]".includes(ch) ? `\\${ch}` : ch;
  }
  if (out.startsWith("#") || out.startsWith("!")) out = `\\${out}`;
  return out;
}

/** Split NUL-delimited git output into non-empty entries. */
function parseNul(output: string): string[] {
  return output.split("\0").filter((entry) => entry.length > 0);
}

/** Count NUL-delimited entries, stopping as soon as `limit` is exceeded. */
function countNul(output: string, limit: number): number {
  let count = 0;
  let start = 0;
  while (start < output.length) {
    const end = output.indexOf("\0", start);
    const next = end === -1 ? output.length : end;
    if (next > start) {
      count += 1;
      if (count > limit) break;
    }
    start = next + 1;
  }
  return count;
}

/**
 * Cut one file's diff to the preview's bounds. Whole lines are kept, so the byte limit is never
 * exceeded and a cut never lands in the middle of a multi-byte character.
 */
function clipDiff(diff: string): { diff: string; truncated: boolean } {
  if (diff === "") return { diff, truncated: false };
  const source = diff.endsWith("\n") ? diff.slice(0, -1) : diff;
  const lines = source.split("\n");
  if (lines.length <= MAX_PREVIEW_DIFF_LINES && Buffer.byteLength(diff, "utf8") <= MAX_PREVIEW_DIFF_BYTES) {
    return { diff, truncated: false };
  }
  const kept: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    if (kept.length >= MAX_PREVIEW_DIFF_LINES) break;
    const piece = kept.length === 0 ? line : `\n${line}`;
    const size = Buffer.byteLength(piece, "utf8");
    if (bytes + size > MAX_PREVIEW_DIFF_BYTES) break;
    kept.push(line);
    bytes += size;
  }
  return { diff: kept.length ? `${kept.join("\n")}\n` : "", truncated: true };
}

function parseMeta(message: string): SnapshotMeta | null {
  const lines = message.split(/\r?\n/);
  // Read backwards so a label that happens to contain the trailer cannot spoof it.
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.startsWith(META_PREFIX)) continue;
    try {
      const parsed: unknown = JSON.parse(line.slice(META_PREFIX.length));
      if (!parsed || typeof parsed !== "object") return null;
      const record = parsed as Record<string, unknown>;
      if (typeof record.at !== "number" || !Number.isFinite(record.at)) return null;
      if (typeof record.label !== "string") return null;
      if (typeof record.files !== "number" || !Number.isInteger(record.files)) return null;
      if (record.messageId !== undefined && typeof record.messageId !== "string") return null;
      if (record.phase !== undefined && record.phase !== "before" && record.phase !== "after") return null;
      const meta: SnapshotMeta = { at: record.at, label: record.label, files: record.files };
      if (typeof record.messageId === "string") meta.messageId = record.messageId;
      if (record.phase === "before" || record.phase === "after") meta.phase = record.phase;
      return meta;
    } catch {
      return null;
    }
  }
  return null;
}

export class SnapshotStore {
  /** Session directory; the shadow repository lives at `<dir>/snapshots.git`. */
  readonly dir: string;
  /** Working directory that is snapshotted. */
  readonly cwd: string;
  readonly gitDir: string;

  private readonly indexPath: string;
  private readonly emptyConfig: string;
  private readonly emptyExcludes: string;
  private readonly hooksDir: string;
  private readonly maxFiles: number;
  private readonly timeoutMs: number;
  /** Folder paths the change card leaves out, relative to the working folder and in git's spelling. */
  private readonly hidden: string[];
  private readonly sessionRel: string | null;
  private lastAt = 0;
  private initialized = false;
  /** The snapshots still being taken, one after another; see `create`. */
  private creating: Promise<void> = Promise.resolve();

  constructor(dir: string, cwd: string, opts: SnapshotStoreOptions = {}) {
    let workStat: fs.Stats;
    try {
      workStat = fs.statSync(path.resolve(cwd));
    } catch {
      throw new Error(`Snapshot working directory does not exist: ${path.resolve(cwd)}`);
    }
    if (!workStat.isDirectory()) {
      throw new Error(`Snapshot working directory is not a directory: ${path.resolve(cwd)}`);
    }
    this.cwd = fs.realpathSync(path.resolve(cwd));

    const requestedDir = path.resolve(dir);
    try {
      fs.mkdirSync(requestedDir, { recursive: true });
    } catch (error) {
      throw new Error(`Cannot create snapshot directory ${requestedDir}: ${errorMessage(error)}`);
    }
    this.dir = fs.realpathSync(requestedDir);

    if (pathKey(this.dir) === pathKey(this.cwd)) {
      throw new Error("Snapshot directory must not be the working directory itself.");
    }

    const maxFiles = opts.maxFiles ?? MAX_SNAPSHOT_FILES;
    if (!Number.isInteger(maxFiles) || maxFiles < 1) {
      throw new Error(`maxFiles must be a positive integer, got ${String(opts.maxFiles)}`);
    }
    this.maxFiles = maxFiles;

    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error(`timeoutMs must be a positive number, got ${String(opts.timeoutMs)}`);
    }
    this.timeoutMs = timeoutMs;
    this.hidden = (opts.hide ?? []).map((entry) => entry.replace(/^[\\/]+|[\\/]+$/g, "")).filter((entry) => entry !== "");

    this.gitDir = path.join(this.dir, "snapshots.git");
    this.indexPath = path.join(this.dir, "snapshots.index");
    this.emptyConfig = path.join(this.dir, "empty.gitconfig");
    this.emptyExcludes = path.join(this.dir, "empty.gitignore");
    this.hooksDir = path.join(this.dir, "empty-hooks");

    // Read-only methods (list/get) do not call ensureInit, so this must exist
    // before any git invocation on a fresh store instance.
    fs.writeFileSync(this.emptyConfig, "");

    // Anything under the session directory (shadow repo, index, logs) must never
    // enter a snapshot. If it is outside the work tree it is simply not walked;
    // inside it, info/exclude keeps it out of both the count and `git add`.
    const rel = path.relative(this.cwd, this.dir);
    this.sessionRel = rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) ? toPosix(rel) : null;
  }

  /**
   * Create a snapshot; an unchanged or empty work tree is allowed. Throws readable errors.
   *
   * Snapshots are taken one at a time. Two at once would fight over the shadow repository's index
   * file, and the second would fail with a lock error — or, worse, stage a folder nobody asked
   * about. A caller that starts one while another is under way simply waits for it.
   */
  create(label: string, opts: { messageId?: string; phase?: "before" | "after" } = {}): Promise<Snapshot> {
    const next = this.creating.then(
      () => this.createNow(label, opts),
      () => this.createNow(label, opts),
    );
    this.creating = next.then(() => undefined, () => undefined);
    return next;
  }

  private async createNow(label: string, opts: { messageId?: string; phase?: "before" | "after" } = {}): Promise<Snapshot> {
    if (typeof label !== "string") throw new Error("Snapshot label must be a string.");
    const messageId = opts.messageId;
    if (messageId !== undefined && typeof messageId !== "string") {
      throw new Error("Snapshot messageId must be a string when provided.");
    }
    const phase = opts.phase;

    // The guard counts through git, so it needs the shadow repository and its
    // info/exclude to exist. ensureInit() only writes scaffolding under the
    // session directory: no index, no work-tree writes, so nothing is staged
    // before the guard has passed.
    await this.ensureInit();
    await this.assertFileCount();

    // Build into a private temp index and publish it atomically. Deleting the shared index up
    // front left an empty window where concurrent live `git diff <ref>` ran against an empty
    // index and reported every tracked file as deleted.
    const tmpIndex = `${this.indexPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      await this.gitAsync(["add", "-A", "--", "."], tmpIndex);

      const tree = (await this.gitAsync(["write-tree"], tmpIndex)).trim();
      if (!/^[0-9a-f]{40,64}$/.test(tree)) {
        throw new Error(`git write-tree returned an unexpected tree id: ${JSON.stringify(tree)}`);
      }
      const files = parseNul(await this.gitAsync(["ls-files", "-z"], tmpIndex)).length;
      fs.renameSync(tmpIndex, this.indexPath);

      // Keep `at` strictly increasing within this store instance so list() order
      // matches creation order even when two snapshots share a millisecond.
      const at = Math.max(Date.now(), this.lastAt + 1);
      this.lastAt = at;
      const id = `${at.toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
      validateRefName(id, "snapshot id");

      const meta: SnapshotMeta = { at, label, files };
      if (messageId !== undefined) meta.messageId = messageId;
      if (phase !== undefined) meta.phase = phase;
      const commit = (await this.gitAsync([
        "commit-tree",
        tree,
        "-m",
        `${label}\n\n${META_PREFIX}${JSON.stringify(meta)}\n`,
      ], tmpIndex)).trim();
      if (!/^[0-9a-f]{40,64}$/.test(commit)) {
        throw new Error(`git commit-tree returned an unexpected commit id: ${JSON.stringify(commit)}`);
      }

      const ref = REF_PREFIX + id;
      await this.gitAsync(["update-ref", ref, commit], tmpIndex);

      return {
        id,
        ref,
        at,
        label,
        files,
        ...(messageId !== undefined ? { messageId } : {}),
        ...(phase !== undefined ? { phase } : {}),
      };
    } finally {
      fs.rmSync(tmpIndex, { force: true });
    }
  }

  /** All snapshot refs, ascending by creation time. */
  list(): Snapshot[] {
    if (!this.repoExists()) return [];
    // One call for every snapshot: each message is asked for here, not ref by ref, so listing
    // forty snapshots starts one process instead of forty-one.
    const parts = this.git(["for-each-ref", `--format=%(refname)%00%(contents)%00`, REF_PREFIX]).split("\0");
    const snapshots: Snapshot[] = [];
    for (let at = 0; at + 1 < parts.length; at += 2) {
      const ref = parts[at].trim();
      if (!ref.startsWith(REF_PREFIX)) continue;
      const snapshot = this.parseRef(ref, ref.slice(REF_PREFIX.length), parts[at + 1]);
      if (snapshot) snapshots.push(snapshot);
    }
    snapshots.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    return snapshots;
  }

  get(id: string): Snapshot | null {
    validateRefName(id, "snapshot id");
    const ref = REF_PREFIX + id;
    if (!this.repoExists() || !this.refExists(ref)) return null;
    return this.readRef(ref, id);
  }

  /**
   * What differs between a snapshot and the working folder, in the shape the page's change card
   * reads. For a folder that is not a Git repository this is the only "before" there is: a file
   * added since the snapshot counts as added, one that is gone as deleted.
   */
  changesSince(id: string): { files: { path: string; added: number; deleted: number }[]; patch: string } {
    const snapshot = this.get(id);
    if (!snapshot) return { files: [], patch: "" };
    const files: { path: string; added: number; deleted: number }[] = [];
    for (const line of this.git(["diff", "--numstat", snapshot.ref, "--"]).split(/\r?\n/)) {
      const [added, deleted, file] = line.split("\t");
      // A file with no line endings (an image) has a dash instead of a count.
      if (!file || !/^\d+$/.test(added ?? "") || !/^\d+$/.test(deleted ?? "") || this.withheld(file)) continue;
      // A folder that was already a link when the snapshot was taken let git store what lies
      // beyond it. Those files are not the folder's, so they are not named either.
      if (!this.reachesOnlyFolder(path.dirname(path.join(this.cwd, ...file.split("/"))))) continue;
      files.push({ path: file, added: Number(added), deleted: Number(deleted) });
    }
    // A file the snapshot never had is not in that diff; it is listed apart, as a repository's
    // untracked files are, with its lines counted from the file itself. What the added files hold
    // is not carried here: the card names them, and a file's diff is asked for when it is opened.
    // The reading stops at a budget, because the card is made at the end of every turn and a
    // folder without a .gitignore can hold thousands of files.
    let budget = ADDED_READ_BUDGET;
    for (const file of this.untracked()) {
      if (files.length >= MAX_CHANGE_FILES) break;
      // A junction or a link in the folder is walked by git as if it were a directory of the
      // folder; what lies beyond it is not the folder's.
      if (this.withheld(file) || files.some((row) => row.path === file)
        || !this.reachesOnlyFolder(path.join(this.cwd, ...file.split("/")))) continue;
      const added = this.addedFile(file, budget);
      budget -= added.read;
      files.push({ path: file, added: added.lines, deleted: 0 });
    }
    return { files: files.slice(0, MAX_CHANGE_FILES), patch: "" };
  }

  /** Validate a relative workspace path passed from callers before handing it to git. */
  private isSafeRelativeFile(file: string): string | null {
    const parts = file.split(/[\\/]+/);
    // Git is told to take the path literally, so pattern characters are just characters in a name.
    // A colon is kept out all the same: it opens a pathspec, and on Windows it names a file stream.
    const inside = file !== "" && !path.isAbsolute(file) && !/^[A-Za-z]:/.test(file)
      && parts.every((part) => part !== "" && part !== ".." && part !== "." && !part.includes(":") && !/[\u0000-\u001f]/.test(part));
    return inside ? parts.join("/") : null;
  }

  /** Parse `git diff --numstat -z --no-renames` output into file count rows. */
  private parseNumstatZ(output: string): { path: string; added: number; deleted: number }[] {
    const files: { path: string; added: number; deleted: number }[] = [];
    for (const entry of parseNul(output)) {
      const first = entry.indexOf("\t");
      const second = first === -1 ? -1 : entry.indexOf("\t", first + 1);
      if (first < 0 || second < 0) continue;
      const added = entry.slice(0, first);
      const deleted = entry.slice(first + 1, second);
      const file = entry.slice(second + 1);
      if (!file || !/^\d+$/.test(added) || !/^\d+$/.test(deleted) || this.withheld(file)) continue;
      if (!this.isSafeRelativeFile(file)) continue;
      files.push({ path: file, added: Number(added), deleted: Number(deleted) });
    }
    return files;
  }

  /**
   * Split a `--no-renames` unified diff into bounded per-file patches keyed by path.
   * Only paths in `allowed` are kept, so withheld or credential files never enter the result.
   */
  private splitDiffByPath(raw: string, allowed: Set<string>): Record<string, string> {
    const patches: Record<string, string> = {};
    if (!raw || allowed.size === 0) return patches;
    const lines = raw.split(/\r?\n/);
    let currentPath: string | null = null;
    let buffer: string[] = [];
    let totalBytes = 0;

    const flush = () => {
      if (!currentPath || buffer.length === 0) return;
      const text = `${buffer.join("\n")}\n`;
      const size = Buffer.byteLength(text, "utf8");
      if (size <= INLINE_PATCH_FILE_BYTES && totalBytes + size <= INLINE_PATCH_TOTAL_BYTES) {
        patches[currentPath] = text;
        totalBytes += size;
      }
      currentPath = null;
      buffer = [];
    };

    for (const line of lines) {
      if (line.startsWith("diff --git a/")) {
        flush();
        const body = line.slice("diff --git a/".length);
        const mid = (body.length - 3) / 2;
        const candidate = Number.isInteger(mid) && mid > 0 && body.slice(mid, mid + 3) === " b/" && body.slice(0, mid) === body.slice(mid + 3)
          ? body.slice(0, mid)
          : null;
        if (candidate && allowed.has(candidate)) {
          currentPath = candidate;
          buffer = [line];
        } else {
          currentPath = null;
          buffer = [];
        }
      } else if (currentPath !== null) {
        buffer.push(line);
      }
    }
    flush();
    return patches;
  }

  /**
   * What changed between two snapshots (`fromId` -> `toId`). Because both sides are immutable
   * commits inside the shadow repo, historical turn cards stay reviewable after later turns or
   * git commits.
   */
  changesBetween(fromId: string, toId: string): { files: { path: string; added: number; deleted: number }[]; patch: string; missing?: boolean } {
    const from = this.get(fromId);
    const to = this.get(toId);
    if (!from || !to) return { files: [], patch: "", missing: true };
    const out = this.git(["-c", "core.quotePath=false", "diff", "--numstat", "-z", "--no-renames", from.ref, to.ref, "--"]);
    const files = this.parseNumstatZ(out);
    return { files: files.slice(0, MAX_CHANGE_FILES), patch: "" };
  }

  /** One file's diff between two immutable snapshots (`fromId` -> `toId`). */
  diffBetween(fromId: string, toId: string, file: string): string {
    const from = this.get(fromId);
    const to = this.get(toId);
    if (!from || !to) return "";
    const relative = this.isSafeRelativeFile(file);
    if (!relative || this.withheld(relative)) return "";
    return this.git(["-c", "core.quotePath=false", "diff", "--no-color", "--no-renames", from.ref, to.ref, "--", relative], this.indexPath, { literal: true });
  }

  /**
   * Async change listing for either a closed historical range (`fromId` -> `toId`) or a live
   * comparison against the working folder (`fromId` -> working tree). Optionally bundles bounded
   * per-file patches so opening Review renders diffs immediately without per-file waterfalls.
   */
  async changesRangeAsync(
    fromId: string,
    toId?: string | null,
    opts: { includePatches?: boolean } = {},
  ): Promise<{ files: { path: string; added: number; deleted: number }[]; patch: string; patches?: Record<string, string>; missing?: boolean }> {
    const from = this.get(fromId);
    if (!from) return { files: [], patch: "", missing: true };
    const to = toId ? this.get(toId) : null;
    if (toId && !to) return { files: [], patch: "", missing: true };

    if (to) {
      const out = await this.gitAsync(["-c", "core.quotePath=false", "diff", "--numstat", "-z", "--no-renames", from.ref, to.ref, "--"]);
      const files = this.parseNumstatZ(out).slice(0, MAX_CHANGE_FILES);
      let patches: Record<string, string> | undefined;
      if (opts.includePatches && files.length > 0 && files.length <= INLINE_PATCH_MAX_FILES) {
        const raw = await this.gitAsync(["-c", "core.quotePath=false", "diff", "--no-color", "--no-renames", from.ref, to.ref, "--"]);
        patches = this.splitDiffByPath(raw, new Set(files.map((row) => row.path)));
      }
      return { files, patch: "", ...(patches ? { patches } : {}) };
    }

    const trackedOut = await this.gitAsync(["-c", "core.quotePath=false", "diff", "--numstat", "-z", "--no-renames", from.ref, "--"]);
    const tracked = this.parseNumstatZ(trackedOut).filter((row) =>
      this.reachesOnlyFolder(path.dirname(path.join(this.cwd, ...row.path.split("/")))),
    );
    const files = [...tracked];
    const untrackedPatches: Record<string, string> = {};
    let budget = ADDED_READ_BUDGET;
    let inlineBytes = 0;
    const untrackedOut = await this.gitAsync(["ls-files", "--others", "--exclude-standard", "-z"], this.indexPath, { literal: true });
    for (const file of untrackedOut.split("\0").filter((entry) => entry !== "")) {
      if (files.length >= MAX_CHANGE_FILES) break;
      if (this.withheld(file) || files.some((row) => row.path === file)
        || !this.reachesOnlyFolder(path.join(this.cwd, ...file.split("/")))) continue;
      const added = this.addedFile(file, budget);
      budget -= added.read;
      files.push({ path: file, added: added.lines, deleted: 0 });
      if (opts.includePatches && added.patch) {
        const size = Buffer.byteLength(added.patch, "utf8");
        if (size <= INLINE_PATCH_FILE_BYTES && inlineBytes + size <= INLINE_PATCH_TOTAL_BYTES) {
          untrackedPatches[file] = added.patch;
          inlineBytes += size;
        }
      }
    }
    const capped = files.slice(0, MAX_CHANGE_FILES);
    let patches: Record<string, string> | undefined;
    if (opts.includePatches && capped.length > 0 && capped.length <= INLINE_PATCH_MAX_FILES) {
      const trackedAllowed = new Set(tracked.map((row) => row.path));
      const raw = trackedAllowed.size > 0
        ? await this.gitAsync(["-c", "core.quotePath=false", "diff", "--no-color", "--no-renames", from.ref, "--"])
        : "";
      patches = this.splitDiffByPath(raw, trackedAllowed);
      let totalBytes = Object.values(patches).reduce((sum, text) => sum + Buffer.byteLength(text, "utf8"), 0);
      for (const [filePath, patchText] of Object.entries(untrackedPatches)) {
        if (!capped.some((row) => row.path === filePath)) continue;
        const size = Buffer.byteLength(patchText, "utf8");
        if (totalBytes + size <= INLINE_PATCH_TOTAL_BYTES) {
          patches[filePath] = patchText;
          totalBytes += size;
        }
      }
    }
    return { files: capped, patch: "", ...(patches ? { patches } : {}) };
  }

  /** Async single-file diff for either a snapshot pair (`fromId` -> `toId`) or live working folder. */
  async diffRangeAsync(fromId: string, toId: string | null | undefined, file: string): Promise<string> {
    const from = this.get(fromId);
    if (!from) return "";
    const relative = this.isSafeRelativeFile(file);
    if (!relative) return "";
    if (toId) {
      const to = this.get(toId);
      if (!to || this.withheld(relative)) return "";
      return this.gitAsync(["-c", "core.quotePath=false", "diff", "--no-color", "--no-renames", from.ref, to.ref, "--", relative], this.indexPath, { literal: true });
    }
    const parts = relative.split("/");
    const target = path.join(this.cwd, ...parts);
    const present = this.isPresent(target);
    if (present ? !this.isFile(target) || !this.reachesOnlyFolder(target) : !this.reachesOnlyFolder(path.dirname(target))) return "";
    const real = present ? this.canonical(target) : this.canonicalIn(path.dirname(target), path.basename(target));
    if (real === null || this.withheld(real)) return "";
    const diff = await this.gitAsync(["-c", "core.quotePath=false", "diff", "--no-color", "--no-renames", from.ref, "--", relative], this.indexPath, { literal: true });
    if (diff !== "") return diff;
    if (!present) return "";
    const untracked = await this.gitAsync(["ls-files", "--others", "--exclude-standard", "-z", "--", relative], this.indexPath, { literal: true });
    return untracked.split("\0").some((entry) => entry !== "") ? this.addedFile(relative, ADDED_FILE_READ_LIMIT).patch : "";
  }

  /**
   * Whether the change card leaves a path out. A file that holds a credential is named by no card
   * and never shown; so is a folder the session asked to have hidden, such as Nexon's own home.
   * `file` is the path as it is on disk (see `canonical`), so a short name for the same folder
   * does not get past the comparison. Windows and macOS match names without their case, so a
   * folder renamed to another case after the session began is compared without it as well.
   */
  private withheld(file: string): boolean {
    if (isCredentialPath(file)) return true;
    // "." stands for the working folder itself: when it is asked to be hidden, nothing is shown.
    if (this.hidden.includes(".")) return true;
    const fold = (value: string) => (process.platform === "win32" || process.platform === "darwin" ? value.toLowerCase() : value);
    const asked = fold(file);
    return this.hidden.some((prefix) => asked === fold(prefix) || asked.startsWith(`${fold(prefix)}/`));
  }

  /**
   * A path of the working folder as it is on disk, relative to the folder and in git's spelling:
   * the long name for a short one, and the case the folder really uses. Null when the path is
   * not inside the folder.
   */
  private canonical(target: string): string | null {
    try {
      return this.relativeReal(fs.realpathSync.native(target));
    } catch {
      return null;
    }
  }

  /**
   * The same for a file that is no longer there: its folder is looked at as it is on disk, and
   * the file's own name is kept as it was asked for.
   */
  private canonicalIn(folder: string, name: string): string | null {
    const parent = this.canonical(folder);
    return parent === null ? null : (parent === "" ? name : `${parent}/${name}`);
  }

  /** A real path made relative to the working folder, or null when it lies outside it. */
  private relativeReal(target: string): string | null {
    const relative = path.relative(fs.realpathSync.native(this.cwd), target);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
    return relative.split(path.sep).join("/");
  }

  /**
   * Whether a path inside the working folder gets there through the folder's own directories
   * only. A link or a junction anywhere in the path could lead out of it, so one refuses; so
   * does a path that cannot be looked at.
   */
  private reachesOnlyFolder(target: string): boolean {
    let at = this.cwd;
    for (const part of path.relative(this.cwd, target).split(path.sep)) {
      if (part === "" || part === ".") continue;
      if (part === "..") return false;
      at = path.join(at, part);
      try {
        if (fs.lstatSync(at).isSymbolicLink()) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  /** Whether the path is a file of the folder itself: not a folder, which would name all it holds. */
  private isFile(target: string): boolean {
    try {
      return fs.lstatSync(target).isFile();
    } catch {
      return false;
    }
  }

  /** Whether anything is at the path now. A file deleted since the snapshot has none. */
  private isPresent(target: string): boolean {
    try {
      fs.lstatSync(target);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The files of the folder that the snapshot's tree does not have, as git names them: one entry
   * per line, and nothing for a nested repository but its folder.
   */
  private untracked(path?: string): string[] {
    const args = ["ls-files", "--others", "--exclude-standard", "-z"];
    if (path !== undefined) args.push("--", path);
    return this.git(args, this.indexPath, { literal: true }).split("\0").filter((file) => file !== "");
  }

  /**
   * One file's diff since a snapshot. Only a file of the working folder itself has one: the path
   * is taken as a name and reaches git as one (no pattern, no pathspec magic), it gets there
   * through the folder's own directories, and what it holds is looked at as the disk spells it.
   * A file that is still there must be a file and not a folder; one that is gone was deleted
   * since the snapshot, and its diff is that deletion. A file that holds a credential has no diff.
   */
  diffSince(id: string, file: string): string {
    const snapshot = this.get(id);
    if (!snapshot) return "";
    const parts = file.split(/[\\/]+/);
    // Git is told to take the path literally, so the characters a pattern is made of are just
    // characters in a name here. A colon is kept out all the same: it opens a pathspec, and on
    // Windows it names a stream of a file.
    const inside = file !== "" && !path.isAbsolute(file) && !/^[A-Za-z]:/.test(file)
      && parts.every((part) => part !== "" && part !== ".." && part !== "." && !part.includes(":") && !/[\u0000-\u001f]/.test(part));
    if (!inside) return "";
    const target = path.join(this.cwd, ...parts);
    const present = this.isPresent(target);
    if (present ? !this.isFile(target) || !this.reachesOnlyFolder(target) : !this.reachesOnlyFolder(path.dirname(target))) return "";
    const real = present ? this.canonical(target) : this.canonicalIn(path.dirname(target), path.basename(target));
    if (real === null || this.withheld(real)) return "";
    const relative = parts.join("/");
    // `--` keeps a path that begins with a dash from being read as an option.
    const diff = this.git(["diff", snapshot.ref, "--", relative], this.indexPath, { literal: true });
    if (diff !== "") return diff;
    if (!present) return "";
    // No diff means the file is as the snapshot left it, or that the snapshot never had it. Only
    // the second is shown, as a file added.
    return this.untracked(relative).length > 0 ? this.addedFile(relative, ADDED_FILE_READ_LIMIT).patch : "";
  }

  /**
   * A file that was added since the snapshot: how many lines, its diff from nothing, and how much
   * of it was read to find out. A link is not followed, a file larger than `budget` is named but
   * not read.
   */
  private addedFile(file: string, budget: number): { lines: number; patch: string; read: number } {
    let body: Buffer;
    try {
      const target = path.join(this.cwd, ...file.split("/"));
      // Looked at, not followed: a link in the folder could point out of it. The size is read
      // before the file is, so a large one is named and not loaded.
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.size > ADDED_FILE_READ_LIMIT || stat.size > budget) return { lines: 0, patch: "", read: 0 };
      body = fs.readFileSync(target);
    } catch {
      return { lines: 0, patch: "", read: 0 };
    }
    if (body.subarray(0, 8000).includes(0)) {
      return { lines: 0, patch: `Binary file ${file} added\n`, read: body.length };
    }
    const lines = body.toString("utf8").split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    const patch = ["--- /dev/null", `+++ b/${file}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`)].join("\n");
    return { lines: lines.length, patch: `${patch}\n`, read: body.length };
  }

  /**
   * Restore the work tree to exactly the snapshot contents. On `ok:false`, all
   * read-only validation happens before any write, so a missing snapshot or a
   * path conflict leaves the work tree untouched.
   */
  async restore(id: string): Promise<RestoreResult> {
    validateRefName(id, "snapshot id");
    const ref = REF_PREFIX + id;
    if (!this.repoExists() || !this.refExists(ref)) {
      return { ok: false, restored: [], removed: [], error: `Snapshot not found: ${id}` };
    }

    const tempIndex = path.join(this.dir, `restore-${crypto.randomBytes(6).toString("hex")}.index`);
    const restored: string[] = [];
    const removed: string[] = [];
    let phase = "prepare";
    try {
      // Stage the snapshot in a scratch index. Nothing in the work tree changes yet.
      await this.gitAsync(["read-tree", ref], tempIndex);

      const targets = parseNul(await this.gitAsync(["ls-tree", "-r", "-z", "--name-only", ref]));
      this.validateCheckoutTargets(targets);

      // A fresh index has no stat cache, so diff-files would report every entry.
      // Refresh the scratch index (hashes only what stat cannot prove clean) so
      // the diff below reflects real content changes.
      await this.refreshIndex(tempIndex);

      // Deleted/modified files will be written by checkout-index; list them first
      // because after the checkout there is no longer any difference to observe.
      restored.push(...parseNul(await this.gitAsync(["diff-files", "-z", "--name-only"], tempIndex)));

      // Untracked files that are not ignored are the ones a rewind removes.
      // `--exclude-standard` honors the work tree's .gitignore plus our
      // info/exclude (.git and the session directory), so ignored/scratch files
      // and harness state survive.
      removed.push(
        ...parseNul(
          await this.gitAsync(
            ["ls-files", "--others", "--exclude-standard", "-z", "--", "."],
            tempIndex,
          ),
        ),
      );

      phase = "apply";
      await this.gitAsync(["checkout-index", "-a", "-f"], tempIndex);

      for (const rel of removed) {
        fs.rmSync(this.resolveInside(rel), { force: true });
      }

      // If checkout semantics (attributes/line-ending filters) prevent a byte
      // exact restore, report it instead of silently claiming success.
      await this.refreshIndex(tempIndex);
      const dirty = parseNul(await this.gitAsync(["diff-files", "-z", "--name-only"], tempIndex));
      if (dirty.length > 0) {
        return {
          ok: false,
          restored,
          removed,
          error: `Restore did not reproduce the snapshot for: ${dirty.slice(0, 5).join(", ")} (check .gitattributes filters/line endings).`,
        };
      }

      return { ok: true, restored, removed };
    } catch (error) {
      return {
        ok: false,
        restored,
        removed,
        error: `Failed to restore snapshot ${id} during ${phase}: ${errorMessage(error)}`,
      };
    } finally {
      fs.rmSync(tempIndex, { force: true });
    }
  }

  /**
   * What `restore(id)` would do, without doing it: the files it would write back, the untracked
   * files it would delete, and a per-file diff of what would be undone. The work tree is not
   * touched, so a person can be shown the list first.
   */
  async preview(id: string): Promise<RestoreResult> {
    validateRefName(id, "snapshot id");
    const ref = REF_PREFIX + id;
    if (!this.repoExists() || !this.refExists(ref)) {
      return { ok: false, restored: [], removed: [], error: `Snapshot not found: ${id}` };
    }
    const tempIndex = path.join(this.dir, `preview-${crypto.randomBytes(6).toString("hex")}.index`);
    try {
      // The same read-only steps `restore` takes before it writes anything.
      await this.gitAsync(["read-tree", ref], tempIndex);
      const targets = parseNul(await this.gitAsync(["ls-tree", "-r", "-z", "--name-only", ref]));
      this.validateCheckoutTargets(targets);
      await this.refreshIndex(tempIndex);
      const restored = parseNul(await this.gitAsync(["diff-files", "-z", "--name-only"], tempIndex));
      const removed = parseNul(
        await this.gitAsync(["ls-files", "--others", "--exclude-standard", "-z", "--", "."], tempIndex),
      );
      const changes = await this.previewChanges(tempIndex, restored, removed);
      return { ok: true, restored, removed, changes };
    } catch (error) {
      return { ok: false, restored: [], removed: [], error: `Failed to preview snapshot ${id}: ${errorMessage(error)}` };
    } finally {
      fs.rmSync(tempIndex, { force: true });
    }
  }

  /**
   * The per-file part of a preview, read from the scratch index that already holds the checkpoint:
   * every restored file (created or changed) then every removed one, each with the diff that a
   * restore would undo. The diffs are bounded because a preview is shown before a person decides.
   */
  private async previewChanges(index: string, restored: string[], removed: string[]): Promise<RetractChange[]> {
    const restoredPaths = [...restored].sort();
    const removedPaths = [...removed].sort();
    // One numstat call counts every text file; a binary file reports dashes instead of counts.
    const stats = new Map<string, { added: number; removed: number } | "binary">();
    if (restoredPaths.length > 0) {
      const out = await this.gitAsync(["diff", "--numstat", "-z", "--no-color", "--no-renames"], index);
      for (const entry of parseNul(out)) {
        const first = entry.indexOf("\t");
        const second = first === -1 ? -1 : entry.indexOf("\t", first + 1);
        if (first < 0 || second < 0) continue;
        const added = entry.slice(0, first);
        const deleted = entry.slice(first + 1, second);
        const file = entry.slice(second + 1);
        if (!file) continue;
        // The counts read the same way round as the diff below: what it shows as added, and what
        // it shows as removed.
        stats.set(
          file,
          /^\d+$/.test(added) && /^\d+$/.test(deleted)
            ? { added: Number(added), removed: Number(deleted) }
            : "binary",
        );
      }
    }

    const changes: RetractChange[] = [];
    let diffs = 0;
    for (const file of restoredPaths) {
      const present = this.isPresent(path.join(this.cwd, ...file.split("/")));
      const change: RetractChange = { path: file, action: present ? "modify" : "create" };
      // A file that holds a credential is named — it must be, since it would be written back — but
      // never shown: no diff, no counts, as on the change card.
      const stat = this.withheld(file) ? "binary" : stats.get(file);
      if (stat !== "binary" && diffs < MAX_PREVIEW_DIFFS) {
        const raw = await this.gitAsync(["diff", "--no-color", "--", file], index, { literal: true });
        if (raw !== "") {
          const clip = clipDiff(raw);
          change.diff = clip.diff;
          if (clip.truncated) change.truncated = true;
          if (stat) {
            change.added = stat.added;
            change.removed = stat.removed;
          }
          diffs += 1;
        }
      }
      changes.push(change);
    }
    for (const file of removedPaths) changes.push({ path: file, action: "delete" });
    return changes;
  }

  /** Delete a snapshot ref. Returns false when it does not exist. */
  drop(id: string): boolean {
    validateRefName(id, "snapshot id");
    const ref = REF_PREFIX + id;
    if (!this.repoExists() || !this.refExists(ref)) return false;
    this.git(["update-ref", "-d", ref]);
    return true;
  }

  /**
   * Keep only the newest `keep` snapshots, and always the one(s) named by `always`; returns the
   * number removed. The first snapshot of a conversation is what its change card compares a
   * folder without Git against, so it outlives the rest.
   */
  prune(keep: number, always?: string | string[]): number {
    if (!Number.isInteger(keep) || keep < 0) {
      throw new Error(`keep must be a non-negative integer, got ${String(keep)}`);
    }
    const pinned = new Set(Array.isArray(always) ? always : always ? [always] : []);
    const snapshots = this.list();
    const excess = Math.max(0, snapshots.length - keep);
    let removed = 0;
    for (const snapshot of snapshots.slice(0, excess)) {
      if (pinned.has(snapshot.id)) continue;
      if (this.drop(snapshot.id)) removed++;
    }
    return removed;
  }

  /**
   * Copy a snapshot commit to a new ref (for session branching). The work tree
   * is never touched.
   */
  fork(id: string, name: string): string {
    validateRefName(id, "snapshot id");
    validateRefName(name, "snapshot name");
    const sourceRef = REF_PREFIX + id;
    if (!this.repoExists() || !this.refExists(sourceRef)) {
      throw new Error(`Snapshot not found: ${id}`);
    }
    const commit = this.git(["rev-parse", `${sourceRef}^{commit}`]).trim();
    const targetRef = REF_PREFIX + name;

    if (this.refExists(targetRef)) {
      const existing = this.git(["rev-parse", `${targetRef}^{commit}`]).trim();
      if (existing === commit) return targetRef;
      throw new Error(`Snapshot ref already exists with different contents: ${name}`);
    }

    this.git(["update-ref", targetRef, commit]);
    return targetRef;
  }

  private repoExists(): boolean {
    return fs.existsSync(path.join(this.gitDir, "config"));
  }

  private refExists(ref: string): boolean {
    const run = this.run(["show-ref", "--verify", "--quiet", ref]);
    return run.status === 0;
  }

  private readRef(ref: string, id: string): Snapshot | null {
    let message: string;
    try {
      message = this.git(["log", "-1", "--format=%B", ref]);
    } catch {
      // A ref we cannot read (corrupt or concurrently deleted) is not a snapshot.
      return null;
    }
    return this.parseRef(ref, id, message);
  }

  /** The snapshot a ref's message describes, or null when the message is not one of ours. */
  private parseRef(ref: string, id: string, message: string): Snapshot | null {
    const meta = parseMeta(message);
    if (!meta) return null;
    return {
      id,
      ref,
      at: meta.at,
      label: meta.label,
      files: meta.files,
      ...(meta.messageId !== undefined ? { messageId: meta.messageId } : {}),
      ...(meta.phase !== undefined ? { phase: meta.phase } : {}),
    };
  }

  private async ensureInit(): Promise<void> {
    if (this.initialized) return;

    fs.writeFileSync(this.emptyConfig, "");
    if (!this.repoExists()) {
      const run = await this.runAsync(["init", "--bare", "-q", this.gitDir], { init: true });
      if (run.status !== 0) throw this.gitFailure(["init", "--bare", this.gitDir], run);
    }

    fs.mkdirSync(path.join(this.gitDir, "info"), { recursive: true });
    fs.mkdirSync(this.hooksDir, { recursive: true });
    fs.writeFileSync(this.emptyExcludes, "");
    this.writeInfoExclude();

    const config: Array<[string, string]> = [
      // A bare layout with an explicit work tree; keep it usable as a work tree repo.
      ["core.bare", "false"],
      // Snapshots must be byte-exact and must not depend on the user's git config.
      ["core.autocrlf", "false"],
      ["core.fileMode", "false"],
      ["core.symlinks", "true"],
      ["core.quotePath", "false"],
      ["core.longpaths", "true"],
      ["core.excludesFile", toPosix(this.emptyExcludes)],
      ["core.hooksPath", toPosix(this.hooksDir)],
      ["user.email", "nexon@localhost"],
      ["user.name", "Nexon"],
      ["commit.gpgsign", "false"],
      ["gc.auto", "0"],
    ];
    for (const [key, value] of config) {
      const run = await this.runAsync(["config", "--local", key, value]);
      if (run.status !== 0) throw this.gitFailure(["config", "--local", key, value], run);
    }

    this.initialized = true;
  }

  private writeInfoExclude(): void {
    const patterns = [".git"];
    if (this.sessionRel) {
      const escaped = escapeIgnorePattern(this.sessionRel);
      patterns.push(`/${escaped}/`, `/${escaped}`);
    }
    fs.writeFileSync(path.join(this.gitDir, "info", "exclude"), `${patterns.join("\n")}\n`);
  }

  /**
   * Refresh a scratch index's stat cache. `update-index --refresh` exits 1 when
   * some entries still need updating (the real modifications), which is fine:
   * callers run diff-files afterwards and interpret the result themselves.
   */
  private async refreshIndex(index: string): Promise<void> {
    await this.runAsync(["update-index", "--refresh", "-q"], { index });
  }

  private async assertFileCount(): Promise<void> {
    // Count exactly what `git add -A` would stage: the entries already in the
    // shadow index plus untracked files that the work tree's .gitignore and the
    // shadow repo's info/exclude do not hide. A plain fs walk counted
    // node_modules and build output, which made snapshots impossible in an
    // ordinary repository.
    //
    // Tracked entries are cheap to list, so they are counted first: an oversized
    // index bails out before the untracked walk runs. `--others` only reports
    // files that are not in the index, so the two counts never overlap.
    let count = countNul(await this.gitAsync(["ls-files", "-z", "--cached", "--", "."]), this.maxFiles);
    if (count <= this.maxFiles) {
      const room = this.maxFiles - count;
      count += countNul(
        await this.gitAsync(["ls-files", "-z", "--others", "--exclude-standard", "--", "."]),
        room,
      );
    }
    if (count > this.maxFiles) {
      throw new Error(
        `Working directory is too large for snapshots: more than ${this.maxFiles} files under ${this.cwd}. ` +
          `Increase the limit or snapshot a smaller directory.`,
      );
    }
  }

  /**
   * Reject conflicts before checkout-index writes anything: a directory where
   * the snapshot has a file (or a file where it has a directory) would otherwise
   * fail mid-write, and symlinked parents could redirect writes outside the work
   * tree.
   */
  private validateCheckoutTargets(targets: string[]): void {
    for (const rel of targets) {
      const parts = this.splitSafe(rel);
      let current = this.cwd;
      for (let i = 0; i < parts.length; i++) {
        current = path.join(current, parts[i]);
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(current);
        } catch {
          break; // Missing path; the rest is creatable.
        }
        const isLast = i === parts.length - 1;
        if (isLast) {
          if (stat.isDirectory() && !stat.isSymbolicLink()) {
            throw new Error(`Cannot restore "${rel}": a directory is in the way.`);
          }
        } else if (!stat.isDirectory()) {
          throw new Error(
            `Cannot restore "${rel}": "${parts.slice(0, i + 1).join("/")}" is not a directory.`,
          );
        }
      }
    }
  }

  /** Split and validate a relative git path so restore can never escape the work tree. */
  private splitSafe(rel: string): string[] {
    const parts = rel.split("/");
    if (
      rel.length === 0 ||
      path.isAbsolute(rel) ||
      parts.some((part) => part === "" || part === "." || part === "..")
    ) {
      throw new Error(`Refusing unsafe path from git: ${JSON.stringify(rel)}`);
    }
    return parts;
  }

  private resolveInside(rel: string): string {
    const parts = this.splitSafe(rel);
    const full = path.resolve(this.cwd, ...parts);
    if (!isInsideOrEqual(this.cwd, full)) {
      throw new Error(`Refusing path outside the working directory: ${JSON.stringify(rel)}`);
    }
    return full;
  }

  private git(args: string[], index = this.indexPath, opts: { literal?: boolean } = {}): string {
    const run = this.run(args, { index, literal: opts.literal });
    if (run.status !== 0) throw this.gitFailure(args, run);
    return run.stdout;
  }

  private run(
    args: string[],
    opts: { index?: string; init?: boolean; cwd?: string; literal?: boolean } = {},
  ): GitRun {
    const env = this.runEnv(opts);

    // The folder being snapshotted may be a repository someone cloned: a `git.exe` inside it must
    // never be the program that runs. A git that cannot be found outside the folder is a failed
    // run, reported like any other.
    let binary: string;
    try {
      binary = resolveTrustedBinary("git", opts.cwd ?? this.cwd);
    } catch (error) {
      return { status: -1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
    }

    try {
      const stdout = execFileSync(binary, args, {
        cwd: opts.cwd ?? this.cwd,
        env,
        timeout: this.timeoutMs,
        maxBuffer: MAX_GIT_BUFFER,
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { status: 0, stdout, stderr: "" };
    } catch (error) {
      return this.failureOf(error);
    }
  }

  /** The same run as `run()`, without holding the event loop while git works. */
  private runAsync(
    args: string[],
    opts: { index?: string; init?: boolean; cwd?: string; literal?: boolean } = {},
  ): Promise<GitRun> {
    const env = this.runEnv(opts);

    let binary: string;
    try {
      binary = resolveTrustedBinary("git", opts.cwd ?? this.cwd);
    } catch (error) {
      return Promise.resolve({ status: -1, stdout: "", stderr: error instanceof Error ? error.message : String(error) });
    }

    return new Promise((resolve) => {
      execFile(
        binary,
        args,
        {
          cwd: opts.cwd ?? this.cwd,
          env,
          timeout: this.timeoutMs,
          maxBuffer: MAX_GIT_BUFFER,
          encoding: "utf8",
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ status: 0, stdout: String(stdout ?? ""), stderr: "" });
            return;
          }
          const failure = error as GitFailure & { stdout?: unknown; stderr?: unknown };
          // execFile reports the child's own stderr on the error; the wrapping text is only used
          // when the child wrote none, exactly as the synchronous path does.
          resolve(this.failureOf(error, textOf(stdout) || textOf(failure.stdout), textOf(stderr) || textOf(failure.stderr)));
        },
      );
    });
  }

  /** The failure shape shared by `run()` and `runAsync()`. */
  private failureOf(error: unknown, stdout?: string, stderr?: string): GitRun {
    const failure = error as GitFailure;
    const timedOut =
      failure.code === "ETIMEDOUT" || failure.signal === "SIGTERM" || failure.signal === "SIGKILL";
    const detail = (stderr ?? textOf(failure.stderr)).trim();
    // The async runner reports the child's exit code as `code`; the synchronous one as `status`.
    const status = typeof failure.status === "number"
      ? failure.status
      : typeof failure.code === "number" ? failure.code : -1;
    return {
      status,
      stdout: stdout ?? textOf(failure.stdout),
      stderr:
        detail ||
        (timedOut
          ? `timed out after ${this.timeoutMs}ms`
          : failure.message ?? `git exited with status ${status}`),
    };
  }

  /**
   * Isolate from the user's/system git config. Without this, aliases, commit templates, signing,
   * hooks and line-ending defaults could change the result. Also drop inherited GIT_* location
   * overrides: a Nexus process launched from a git hook must not accidentally snapshot through the
   * caller's repository.
   */
  private runEnv(opts: { index?: string; init?: boolean; literal?: boolean }): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "GIT_COMMON_DIR",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_NAMESPACE",
      "GIT_CEILING_DIRECTORIES",
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_PARAMETERS",
      "GIT_CONFIG_SYSTEM",
      "GIT_LITERAL_PATHSPECS",
      "GIT_GLOB_PATHSPECS",
      "GIT_NOGLOB_PATHSPECS",
      "GIT_ICASE_PATHSPECS",
      // Programs and helpers git may run on its own; an inherited one could be made to run a
      // command of the caller's choosing.
      "GIT_EXEC_PATH",
      "GIT_SSH_COMMAND",
      "GIT_ASKPASS",
      "GIT_EXTERNAL_DIFF",
      "GIT_PAGER",
    ]) {
      delete env[key];
    }
    env.GIT_CONFIG_NOSYSTEM = "1";
    env.GIT_CONFIG_GLOBAL = toPosix(this.emptyConfig);
    env.GIT_TERMINAL_PROMPT = "0";
    if (!opts.init) {
      env.GIT_DIR = this.gitDir;
      env.GIT_WORK_TREE = this.cwd;
      env.GIT_INDEX_FILE = opts.index ?? this.indexPath;
      // A path that came from outside is a name, never a pattern: `*` and `:(exclude)…` would
      // otherwise name every file the folder holds.
      if (opts.literal) env.GIT_LITERAL_PATHSPECS = "1";
    }
    return env;
  }

  private async gitAsync(
    args: string[],
    index = this.indexPath,
    opts: { literal?: boolean } = {},
  ): Promise<string> {
    const run = await this.runAsync(args, { index, literal: opts.literal });
    if (run.status !== 0) throw this.gitFailure(args, run);
    return run.stdout;
  }

  private gitFailure(args: string[], run: GitRun): Error {
    const detail = run.stderr.trim() || run.stdout.trim() || "no output";
    return new Error(`git ${args.join(" ")} failed (exit ${run.status}): ${truncateTail(detail, MAX_ERROR_TAIL)}`);
  }
}
