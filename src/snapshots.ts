import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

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
}

export interface RestoreResult {
  ok: boolean;
  restored: string[];
  removed: string[];
  error?: string;
}

/** Refuse to snapshot directories above this file count by default. */
export const MAX_SNAPSHOT_FILES = 20_000;

/** Default per-git-invocation timeout. */
const DEFAULT_TIMEOUT_MS = 60_000;

/** Large enough for `ls-files -z` / `ls-tree` on a max-size snapshot. */
const MAX_GIT_BUFFER = 64 * 1024 * 1024;

const ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const REF_PREFIX = "refs/nexon-snapshots/";
const META_PREFIX = "Nexon-Snapshot: ";
const MAX_ERROR_TAIL = 2_000;

interface SnapshotMeta {
  at: number;
  label: string;
  files: number;
  messageId?: string;
}

interface SnapshotStoreOptions {
  /** Override the file-count guard (used by tests). */
  maxFiles?: number;
  /** Override the per-git-command timeout. */
  timeoutMs?: number;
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
      const meta: SnapshotMeta = { at: record.at, label: record.label, files: record.files };
      if (typeof record.messageId === "string") meta.messageId = record.messageId;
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
  private readonly sessionRel: string | null;
  private lastAt = 0;
  private initialized = false;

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

  /** Create a snapshot; an unchanged or empty work tree is allowed. Throws readable errors. */
  create(label: string, opts: { messageId?: string } = {}): Snapshot {
    if (typeof label !== "string") throw new Error("Snapshot label must be a string.");
    const messageId = opts.messageId;
    if (messageId !== undefined && typeof messageId !== "string") {
      throw new Error("Snapshot messageId must be a string when provided.");
    }

    // The guard counts through git, so it needs the shadow repository and its
    // info/exclude to exist. ensureInit() only writes scaffolding under the
    // session directory: no index, no work-tree writes, so nothing is staged
    // before the guard has passed.
    this.ensureInit();
    this.assertFileCount();

    // Always start from an empty index so deleted files cannot linger as stale
    // entries from a previous snapshot.
    fs.rmSync(this.indexPath, { force: true });
    // The shadow repo's info/exclude (written by ensureInit) keeps `.git` and the
    // session directory out. Do not pass them as explicit pathspecs: git add then
    // treats the named ignored path as an error instead of silently skipping it.
    this.git(["add", "-A", "--", "."]);

    const tree = this.git(["write-tree"]).trim();
    if (!/^[0-9a-f]{40,64}$/.test(tree)) {
      throw new Error(`git write-tree returned an unexpected tree id: ${JSON.stringify(tree)}`);
    }
    const files = parseNul(this.git(["ls-files", "-z"])).length;

    // Keep `at` strictly increasing within this store instance so list() order
    // matches creation order even when two snapshots share a millisecond.
    const at = Math.max(Date.now(), this.lastAt + 1);
    this.lastAt = at;
    const id = `${at.toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    validateRefName(id, "snapshot id");

    const meta: SnapshotMeta = { at, label, files };
    if (messageId !== undefined) meta.messageId = messageId;
    const commit = this.git([
      "commit-tree",
      tree,
      "-m",
      `${label}\n\n${META_PREFIX}${JSON.stringify(meta)}\n`,
    ]).trim();
    if (!/^[0-9a-f]{40,64}$/.test(commit)) {
      throw new Error(`git commit-tree returned an unexpected commit id: ${JSON.stringify(commit)}`);
    }

    const ref = REF_PREFIX + id;
    this.git(["update-ref", ref, commit]);

    return { id, ref, at, label, files, ...(messageId !== undefined ? { messageId } : {}) };
  }

  /** All snapshot refs, ascending by creation time. */
  list(): Snapshot[] {
    if (!this.repoExists()) return [];
    const output = this.git(["for-each-ref", "--format=%(refname)", REF_PREFIX]);
    const snapshots: Snapshot[] = [];
    for (const line of output.split(/\r?\n/)) {
      const ref = line.trim();
      if (!ref.startsWith(REF_PREFIX)) continue;
      const snapshot = this.readRef(ref, ref.slice(REF_PREFIX.length));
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
   * Restore the work tree to exactly the snapshot contents. On `ok:false`, all
   * read-only validation happens before any write, so a missing snapshot or a
   * path conflict leaves the work tree untouched.
   */
  restore(id: string): RestoreResult {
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
      this.git(["read-tree", ref], tempIndex);

      const targets = parseNul(this.git(["ls-tree", "-r", "-z", "--name-only", ref]));
      this.validateCheckoutTargets(targets);

      // A fresh index has no stat cache, so diff-files would report every entry.
      // Refresh the scratch index (hashes only what stat cannot prove clean) so
      // the diff below reflects real content changes.
      this.refreshIndex(tempIndex);

      // Deleted/modified files will be written by checkout-index; list them first
      // because after the checkout there is no longer any difference to observe.
      restored.push(...parseNul(this.git(["diff-files", "-z", "--name-only"], tempIndex)));

      // Untracked files that are not ignored are the ones a rewind removes.
      // `--exclude-standard` honors the work tree's .gitignore plus our
      // info/exclude (.git and the session directory), so ignored/scratch files
      // and harness state survive.
      removed.push(
        ...parseNul(
          this.git(["ls-files", "--others", "--exclude-standard", "-z", "--", "."], tempIndex),
        ),
      );

      phase = "apply";
      this.git(["checkout-index", "-a", "-f"], tempIndex);

      for (const rel of removed) {
        fs.rmSync(this.resolveInside(rel), { force: true });
      }

      // If checkout semantics (attributes/line-ending filters) prevent a byte
      // exact restore, report it instead of silently claiming success.
      this.refreshIndex(tempIndex);
      const dirty = parseNul(this.git(["diff-files", "-z", "--name-only"], tempIndex));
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

  /** Delete a snapshot ref. Returns false when it does not exist. */
  drop(id: string): boolean {
    validateRefName(id, "snapshot id");
    const ref = REF_PREFIX + id;
    if (!this.repoExists() || !this.refExists(ref)) return false;
    this.git(["update-ref", "-d", ref]);
    return true;
  }

  /** Keep only the newest `keep` snapshots; returns the number removed. */
  prune(keep: number): number {
    if (!Number.isInteger(keep) || keep < 0) {
      throw new Error(`keep must be a non-negative integer, got ${String(keep)}`);
    }
    const snapshots = this.list();
    const excess = Math.max(0, snapshots.length - keep);
    let removed = 0;
    for (const snapshot of snapshots.slice(0, excess)) {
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
    const meta = parseMeta(message);
    if (!meta) return null;
    return {
      id,
      ref,
      at: meta.at,
      label: meta.label,
      files: meta.files,
      ...(meta.messageId !== undefined ? { messageId: meta.messageId } : {}),
    };
  }

  private ensureInit(): void {
    if (this.initialized) return;

    fs.writeFileSync(this.emptyConfig, "");
    if (!this.repoExists()) {
      const run = this.run(["init", "--bare", "-q", this.gitDir], { init: true });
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
      const run = this.run(["config", "--local", key, value]);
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
  private refreshIndex(index: string): void {
    this.run(["update-index", "--refresh", "-q"], { index });
  }

  private assertFileCount(): void {
    // Count exactly what `git add -A` would stage: the entries already in the
    // shadow index plus untracked files that the work tree's .gitignore and the
    // shadow repo's info/exclude do not hide. A plain fs walk counted
    // node_modules and build output, which made snapshots impossible in an
    // ordinary repository.
    //
    // Tracked entries are cheap to list, so they are counted first: an oversized
    // index bails out before the untracked walk runs. `--others` only reports
    // files that are not in the index, so the two counts never overlap.
    let count = countNul(this.git(["ls-files", "-z", "--cached", "--", "."]), this.maxFiles);
    if (count <= this.maxFiles) {
      const room = this.maxFiles - count;
      count += countNul(
        this.git(["ls-files", "-z", "--others", "--exclude-standard", "--", "."]),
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

  private git(args: string[], index = this.indexPath): string {
    const run = this.run(args, { index });
    if (run.status !== 0) throw this.gitFailure(args, run);
    return run.stdout;
  }

  private run(
    args: string[],
    opts: { index?: string; init?: boolean; cwd?: string } = {},
  ): GitRun {
    // Isolate from the user's/system git config. Without this, aliases, commit
    // templates, signing, hooks and line-ending defaults could change the result.
    // Also drop inherited GIT_* location overrides: a Nexus process launched from
    // a git hook must not accidentally snapshot through the caller's repository.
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
    }

    try {
      const stdout = execFileSync("git", args, {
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
      const failure = error as GitFailure;
      const timedOut =
        failure.code === "ETIMEDOUT" || failure.signal === "SIGTERM" || failure.signal === "SIGKILL";
      const stderr = textOf(failure.stderr).trim();
      const status = typeof failure.status === "number" ? failure.status : -1;
      return {
        status,
        stdout: textOf(failure.stdout),
        stderr:
          stderr ||
          (timedOut
            ? `timed out after ${this.timeoutMs}ms`
            : failure.message ?? `git exited with status ${status}`),
      };
    }
  }

  private gitFailure(args: string[], run: GitRun): Error {
    const detail = run.stderr.trim() || run.stdout.trim() || "no output";
    return new Error(`git ${args.join(" ")} failed (exit ${run.status}): ${truncateTail(detail, MAX_ERROR_TAIL)}`);
  }
}
