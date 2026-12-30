/** Git write operations for the workbench Git panel and the agent.
 *
 * Every command runs through `spawnSync` with an argument array — never a shell
 * string — so refs, messages and paths cannot inject options. Path-based
 * mutations run from the repository root with repository-relative paths and a
 * `--` separator, with `GIT_LITERAL_PATHSPECS=1` so a path is always one file
 * and never a pattern. Inherited `GIT_*` location overrides are dropped, and
 * credentials in remote URLs are redacted from every result. Callers (the UI)
 * own confirmation for destructive actions; this module only validates and
 * executes them.
 */
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { insideRoot } from "./boundary.js";
import { gitEnvironment, resolveTrustedBinary } from "./trusted-bin.js";

export interface GitResult {
  ok: boolean;
  code: number;
  output: string;
  error: string;
}

export interface GitFileStatus {
  index: string;
  worktree: string;
  path: string;
  from: string;
}

export interface GitStatus {
  root: string;
  branch: string;
  branches: string[];
  files: GitFileStatus[];
  log: string;
  upstream: string;
  ahead: number;
  behind: number;
}

export interface GitWorktree {
  path: string;
  branch: string;
  head: string;
}

export type ReviewSource = "unstaged" | "staged" | "branch";

export interface ReviewFile {
  /** Repository-relative, forward slashes as git prints them. */
  path: string;
  /** Rename source, "" when not a rename. */
  from: string;
  /** git status index column, "" when the source does not have one. */
  index: string;
  /** git status worktree column, "" when the source does not have one. */
  worktree: string;
  /** The file's own patch text (may be "" for a binary file). */
  patch: string;
  /** Added lines, counted inside hunks only. */
  added: number;
  /** Removed lines, counted inside hunks only. */
  removed: number;
  /** True when git reports a binary change. */
  binary: boolean;
  /** True for a file git lists as untracked (unstaged source only). */
  untracked: boolean;
  /**
   * Why `patch` is empty although the file has changes: `too-large` when the
   * patch exceeds the size limit, `limit` when untracked files passed the batch
   * patch cap. Absent for binary files and files with no diff.
   */
  patchOmitted?: "too-large" | "limit";
}

export interface ReviewListing {
  root: string;
  branch: string;
  /** The base ref used for source "branch", null when none exists. */
  base: string | null;
  files: ReviewFile[];
  /** The folder holds more changed files than the listing carries. */
  truncated: boolean;
}

interface RunOptions {
  input?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
}

interface RawRun {
  result: GitResult;
  /** Unredacted stdout, for parsers only. Never returned to callers. */
  stdout: string;
  stderr: string;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_ERROR_CHARS = 4_000;
const MAX_MESSAGE_CHARS = 5_000;
const MAX_PATCH_CHARS = 1_000_000;
/** How many files one review listing carries; a folder with more changes than this is cut, not hung on. */
const MAX_REVIEW_FILES = 500;
/** Untracked files get one git spawn each; past this many the rows stay but their patches are left empty. */
const MAX_UNTRACKED_PATCHES = 200;
const UNTRACKED_PATCH_CONCURRENCY = 6;
const EXTRAS_TTL_MS = 10_000;
const MAX_BUFFER = 32 * 1024 * 1024;

/** Credentials embedded in remote URLs must never reach logs or the UI. */
function redact(text: string): string {
  return text
    // userinfo in any scheme git understands (https, http, ssh, git, …)
    .replace(/\b([a-z][a-z0-9+.-]*):\/\/[^@\s/]+@/gi, "$1://***@")
    .replace(/x-access-token(?::[^@\s]*)?/gi, "***");
}

function tail(text: string, max: number): string {
  return text.length <= max ? text : text.slice(text.length - max);
}

function fail(message: string): GitResult {
  return { ok: false, code: -1, output: "", error: message };
}

/** Shared input validation for the sync and async execution paths. */
function runInputProblem(cwd: string, args: string[], opts?: RunOptions): string | null {
  if (typeof cwd !== "string" || cwd.trim() === "" || cwd.includes("\0")) {
    return "cwd must be a non-empty directory path without NUL bytes";
  }
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
    return "command arguments must be strings without NUL bytes";
  }
  if (opts?.input !== undefined && typeof opts.input !== "string") return "input must be a string";
  if (opts?.timeoutMs !== undefined && (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0)) {
    return "timeoutMs must be a positive number";
  }
  if (opts?.env) {
    for (const [key, value] of Object.entries(opts.env)) {
      if (typeof value !== "string" || key.includes("\0") || key.includes("=")) {
        return "env must be a record of string values with valid names";
      }
    }
  }
  return null;
}

/** The single execution path for git and gh. Never throws: spawn problems become ok:false. */
function execRaw(command: string, cwd: string, args: string[], opts?: RunOptions): RawRun {
  const problem = runInputProblem(cwd, args, opts);
  if (problem) {
    const result = fail(problem);
    return { result, stdout: "", stderr: "" };
  }

  // The program is resolved to an absolute path outside the workdir, so a
  // `git.exe` or `gh.exe` dropped in the folder is never run. Git is given
  // `-C` and a trusted cwd; gh keeps the folder's context.
  let binary: string;
  try {
    binary = resolveTrustedBinary(command, cwd);
  } catch (err) {
    const result = fail(err instanceof Error ? err.message : String(err));
    return { result, stdout: "", stderr: "" };
  }
  // Applied after the caller's env so nothing can undo them: a process started
  // from a git hook must not act on the caller's repository, and a path from
  // the UI is one file, never a pattern (`*`, `?`, `[`, `:(top)` magic).
  const env = gitEnvironment(opts?.env, cwd);
  const runArgs = command === "git" ? ["-C", path.resolve(cwd), ...args] : args;
  const runCwd = command === "git" ? process.cwd() : cwd;

  const spawned = spawnSync(binary, runArgs, {
    cwd: runCwd,
    encoding: "utf8",
    timeout: opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    input: opts?.input,
    env,
    windowsHide: true,
    maxBuffer: MAX_BUFFER,
  });

  const stdout = spawned.stdout ?? "";
  const stderr = spawned.stderr ?? "";
  const status = typeof spawned.status === "number" ? spawned.status : -1;
  const ok = status === 0 && !spawned.error;

  let output = stdout;
  if (stderr) output += (output && !output.endsWith("\n") ? "\n" : "") + stderr;

  let error = "";
  if (!ok) {
    const detail = [spawned.error?.message ?? "", (stderr || stdout).trim()].filter(Boolean).join("\n");
    error = tail(detail, MAX_ERROR_CHARS) || `${command} exited with code ${status}`;
  }

  return {
    result: { ok, code: status, output: redact(output), error: redact(error) },
    stdout,
    stderr,
  };
}

/**
 * Async twin of `execRaw`: same trusted binary, environment, timeout and
 * maxBuffer rules, but the child runs off the event loop. `opts.input` is
 * written to stdin; a non-zero exit code is a normal result, not a spawn error.
 */
async function execRawAsync(command: string, cwd: string, args: string[], opts?: RunOptions): Promise<RawRun> {
  const problem = runInputProblem(cwd, args, opts);
  if (problem) {
    const result = fail(problem);
    return { result, stdout: "", stderr: "" };
  }
  let binary: string;
  try {
    binary = resolveTrustedBinary(command, cwd);
  } catch (err) {
    const result = fail(err instanceof Error ? err.message : String(err));
    return { result, stdout: "", stderr: "" };
  }
  const env = gitEnvironment(opts?.env, cwd);
  const runArgs = command === "git" ? ["-C", path.resolve(cwd), ...args] : args;
  const runCwd = command === "git" ? process.cwd() : cwd;

  return new Promise<RawRun>((resolveRun) => {
    const finish = (raw: RawRun): void => resolveRun(raw);
    let child;
    try {
      child = execFile(
        binary,
        runArgs,
        {
          cwd: runCwd,
          encoding: "utf8",
          timeout: opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          env,
          windowsHide: true,
          maxBuffer: MAX_BUFFER,
        },
        (err, stdoutRaw, stderrRaw) => {
          const stdout = typeof stdoutRaw === "string" ? stdoutRaw : "";
          const stderr = typeof stderrRaw === "string" ? stderrRaw : "";
          let status = 0;
          let spawnError = "";
          if (err) {
            const code = (err as { code?: unknown }).code;
            // execFile reports a non-zero exit as an error with a numeric code; only a
            // missing binary, signal kill or buffer overflow is a spawn-level failure.
            if (typeof code === "number") status = code;
            else {
              status = -1;
              spawnError = err.message;
            }
          }
          const ok = status === 0 && spawnError === "";
          let output = stdout;
          if (stderr) output += (output && !output.endsWith("\n") ? "\n" : "") + stderr;
          let error = "";
          if (!ok) {
            const detail = [spawnError, (stderr || stdout).trim()].filter(Boolean).join("\n");
            error = tail(detail, MAX_ERROR_CHARS) || `${command} exited with code ${status}`;
          }
          finish({
            result: { ok, code: status, output: redact(output), error: redact(error) },
            stdout,
            stderr,
          });
        },
      );
    } catch (err) {
      const result = fail(err instanceof Error ? err.message : String(err));
      finish({ result, stdout: "", stderr: "" });
      return;
    }
    // Close stdin when nothing is fed so a command that reads it cannot wait forever.
    if (child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(opts?.input ?? "");
    }
  });
}

/**
 * Unified entry point: fixed default timeout (20s), stdout and stderr merged,
 * failure text taken from the end of stderr (truncated to 4000 chars). Never throws.
 */
export function gitRun(cwd: string, args: string[], opts?: RunOptions): GitResult {
  return execRaw("git", cwd, args, opts).result;
}

/** Async `gitRun`; same result shape and failure semantics. */
export async function gitRunAsync(cwd: string, args: string[], opts?: RunOptions): Promise<GitResult> {
  return (await execRawAsync("git", cwd, args, opts)).result;
}

/** stdout of a successful git command, or "" — used by parsers so warnings on stderr cannot corrupt them. */
function gitText(cwd: string, args: string[]): string {
  const run = execRaw("git", cwd, args);
  return run.result.ok ? run.stdout : "";
}

async function gitTextAsync(cwd: string, args: string[]): Promise<string> {
  const run = await execRawAsync("git", cwd, args);
  return run.result.ok ? run.stdout : "";
}

/** Run async jobs with a fixed concurrency ceiling, preserving input order in the result. */
async function mapLimit<T, R>(items: T[], limit: number, run: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await run(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

export function isRepo(cwd: string): boolean {
  // A bare repository has no work tree, and every panel action here needs one.
  const run = execRaw("git", cwd, ["rev-parse", "--is-inside-work-tree"]);
  return run.result.ok && run.stdout.trim() === "true";
}

export function repoRoot(cwd: string): string | null {
  const run = execRaw("git", cwd, ["rev-parse", "--show-toplevel"]);
  if (!run.result.ok) return null;
  const root = run.stdout.trim();
  return root ? path.resolve(root) : null;
}

async function repoRootAsync(cwd: string): Promise<string | null> {
  const run = await execRawAsync("git", cwd, ["rev-parse", "--show-toplevel"]);
  if (!run.result.ok) return null;
  const root = run.stdout.trim();
  return root ? path.resolve(root) : null;
}

function emptyStatus(): GitStatus {
  return { root: "", branch: "", branches: [], files: [], log: "", upstream: "", ahead: 0, behind: 0 };
}

/** Parse the `-z` status stream: `## branch` header, then `XY path`, with the old path following a rename/copy record. */
function parseStatusFiles(raw: string): GitFileStatus[] {
  const fields = raw.split("\0");
  const files: GitFileStatus[] = [];
  for (let i = 0; i < fields.length; i++) {
    const row = fields[i];
    if (!row || row.startsWith("## ")) continue;
    const index = row[0] ?? " ";
    const worktree = row[1] ?? " ";
    let from = "";
    if ("RC".includes(index) || "RC".includes(worktree)) from = fields[++i] ?? "";
    files.push({ index, worktree, path: row.slice(3), from });
  }
  return files;
}

function parseBranchHeader(raw: string): string {
  const header = raw.split("\0")[0] ?? "";
  if (!header.startsWith("## ")) return "";
  const rest = header.slice(3);
  if (rest.startsWith("No commits yet on ")) return rest.slice("No commits yet on ".length).trim();
  if (rest.startsWith("HEAD (no branch)")) return "";
  const withoutCounts = rest.split(" [")[0];
  return withoutCounts.split("...")[0].trim();
}

export function status(cwd: string): GitStatus {
  const root = repoRoot(cwd);
  if (!root) return emptyStatus();

  const raw = gitText(root, ["status", "--porcelain=v1", "-b", "-z", "--untracked-files=normal"]);
  const files = parseStatusFiles(raw);
  const branch = parseBranchHeader(raw) || gitText(root, ["branch", "--show-current"]).trim();
  const branches = gitText(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const log = gitText(root, ["log", "--oneline", "-20"]).trimEnd();

  let upstream = "";
  let ahead = 0;
  let behind = 0;
  const up = execRaw("git", root, ["rev-parse", "--abbrev-ref", "@{upstream}"]);
  if (up.result.ok) {
    upstream = up.stdout.trim();
    if (upstream) {
      const counts = gitText(root, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]).trim().split(/\s+/);
      ahead = Number.parseInt(counts[0] ?? "", 10) || 0;
      behind = Number.parseInt(counts[1] ?? "", 10) || 0;
    }
  }

  return { root, branch, branches, files, log, upstream, ahead, behind };
}

/** Async `status`; the independent reads after the status header run together. */
export async function statusAsync(cwd: string): Promise<GitStatus> {
  const root = await repoRootAsync(cwd);
  if (!root) return emptyStatus();

  const raw = await gitTextAsync(root, ["status", "--porcelain=v1", "-b", "-z", "--untracked-files=normal"]);
  const files = parseStatusFiles(raw);
  const headerBranch = parseBranchHeader(raw);
  // The status header already names the branch; only an unborn/detached header needs the fallback.
  const [branchesText, logText, up, branchFallback] = await Promise.all([
    gitTextAsync(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]),
    gitTextAsync(root, ["log", "--oneline", "-20"]),
    execRawAsync("git", root, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
    headerBranch ? Promise.resolve("") : gitTextAsync(root, ["branch", "--show-current"]),
    // Warm the extras cache in the same batch so a following worktreeExtrasAsync needs no spawn.
    worktreeExtrasAsync(cwd),
  ]);
  const branch = headerBranch || branchFallback.trim();
  const branches = branchesText
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const log = logText.trimEnd();

  let upstream = "";
  let ahead = 0;
  let behind = 0;
  if (up.result.ok) {
    upstream = up.stdout.trim();
    if (upstream) {
      const counts = (await gitTextAsync(root, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]))
        .trim()
        .split(/\s+/);
      ahead = Number.parseInt(counts[0] ?? "", 10) || 0;
      behind = Number.parseInt(counts[1] ?? "", 10) || 0;
    }
  }

  return { root, branch, branches, files, log, upstream, ahead, behind };
}

export interface WorktreeExtras {
  worktrees: string[];
  remotes: string[];
  stashes: string[];
}

const extrasCache = new Map<string, { at: number; value: WorktreeExtras }>();

/** Drop cached worktree/remotes/stash lists after a mutating git operation or explicit refresh. */
export function invalidateWorktreeExtrasCache(cwd?: string): void {
  if (cwd === undefined) {
    extrasCache.clear();
    return;
  }
  const key = path.resolve(cwd);
  for (const existing of extrasCache.keys()) {
    if (existing === key) extrasCache.delete(existing);
  }
}

function cloneExtras(value: WorktreeExtras): WorktreeExtras {
  return { worktrees: [...value.worktrees], remotes: [...value.remotes], stashes: [...value.stashes] };
}

/**
 * Worktrees, remotes and stashes for the Git panel, read together and cached
 * briefly per folder. Failures become empty lists instead of throwing.
 */
export async function worktreeExtrasAsync(cwd: string): Promise<WorktreeExtras> {
  const key = path.resolve(cwd);
  const hit = extrasCache.get(key);
  if (hit && Date.now() - hit.at < EXTRAS_TTL_MS) return cloneExtras(hit.value);

  let value: WorktreeExtras = { worktrees: [], remotes: [], stashes: [] };
  try {
    const [worktreeText, remoteText, stashText] = await Promise.all([
      gitTextAsync(cwd, ["worktree", "list", "--porcelain"]),
      gitTextAsync(cwd, ["remote"]),
      gitTextAsync(cwd, ["stash", "list"]),
    ]);
    value = {
      worktrees: parseWorktreesText(worktreeText).map((row) => row.path),
      remotes: remoteText.split("\n").filter(Boolean),
      stashes: stashText.split("\n").filter(Boolean),
    };
  } catch {
    value = { worktrees: [], remotes: [], stashes: [] };
  }
  const storedAt = Date.now();
  extrasCache.set(key, { at: storedAt, value });
  if (extrasCache.size > 64) {
    for (const [entryKey, entry] of extrasCache) {
      if (extrasCache.size <= 64) break;
      if (storedAt - entry.at >= EXTRAS_TTL_MS) extrasCache.delete(entryKey);
    }
    while (extrasCache.size > 64) {
      const oldest = extrasCache.keys().next().value;
      if (oldest === undefined) break;
      extrasCache.delete(oldest);
    }
  }
  return cloneExtras(value);
}

/** Resolve a caller-supplied path against the repository root, rejecting absolute paths and escapes. */
function relativeRepoPath(root: string, candidate: unknown): string | null {
  if (typeof candidate !== "string" || candidate === "" || candidate.includes("\0")) return null;
  if (path.isAbsolute(candidate) || /^[A-Za-z]:/.test(candidate)) return null;
  const absolute = path.resolve(root, candidate);
  const relative = path.relative(root, absolute);
  if (relative !== "" && (path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep))) {
    return null;
  }
  return candidate;
}

function invalidPath(root: string, paths: string[]): string | null {
  for (const candidate of paths) {
    if (relativeRepoPath(root, candidate) === null) return candidate;
    // A path can stay inside on paper and still lead out through a link or a Windows junction.
    if (!insideRoot(root, candidate)) return candidate;
  }
  return null;
}

export function diff(cwd: string, opts?: { path?: string; staged?: boolean; stat?: boolean }): string {
  const root = repoRoot(cwd);
  if (!root) return "";
  const args = ["diff"];
  if (opts?.staged) args.push("--cached");
  if (opts?.stat) args.push("--stat");
  if (opts?.path !== undefined) {
    const rel = relativeRepoPath(root, opts.path);
    // A path that leads out through a link or a junction is not this folder's diff.
    if (rel === null || !insideRoot(root, rel)) return "";
    args.push("--", rel);
  }
  return execRaw("git", root, args).result.output;
}

/** Async `diff`; same path containment checks and output. */
export async function diffAsync(
  cwd: string,
  opts?: { path?: string; staged?: boolean; stat?: boolean },
): Promise<string> {
  const root = await repoRootAsync(cwd);
  if (!root) return "";
  const args = ["diff"];
  if (opts?.staged) args.push("--cached");
  if (opts?.stat) args.push("--stat");
  if (opts?.path !== undefined) {
    const rel = relativeRepoPath(root, opts.path);
    if (rel === null || !insideRoot(root, rel)) return "";
    args.push("--", rel);
  }
  return (await execRawAsync("git", root, args)).result.output;
}

export function fileDiff(cwd: string, filePath: string, opts?: { staged?: boolean }): string {
  const root = repoRoot(cwd);
  if (!root) return "";
  const rel = relativeRepoPath(root, filePath);
  if (rel === null || !insideRoot(root, rel)) return "";
  const args = ["diff"];
  if (opts?.staged) args.push("--cached");
  args.push("--", rel);
  return execRaw("git", root, args).result.output;
}

/* -------------------------------------------------------------------------- */
/* review: per-file listing and single-hunk application                        */
/* -------------------------------------------------------------------------- */

/** C-style escapes git uses when it quotes a path; octal byte runs carry UTF-8. */
const PATCH_ESCAPES: Record<string, string> = {
  a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "\"": "\"",
};

/**
 * Decode a path as git wrote it in a patch header. A quoted name is unquoted so
 * the result names a real file; nothing is resolved against the filesystem and
 * forward slashes stay as git printed them.
 */
function unquoteGitPath(raw: string): string {
  if (!raw.startsWith("\"")) return raw;
  const bytes: number[] = [];
  for (let i = 1; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\"") return Buffer.from(bytes).toString("utf8");
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    const next = raw[i + 1] ?? "";
    if (/[0-7]/.test(next)) {
      let digits = "";
      let at = i + 1;
      while (at < raw.length && digits.length < 3 && /[0-7]/.test(raw[at])) digits += raw[at++];
      bytes.push(Number.parseInt(digits, 8));
      i = at - 1;
      continue;
    }
    bytes.push(...Buffer.from(PATCH_ESCAPES[next] ?? next, "utf8"));
    i++;
  }
  return Buffer.from(bytes).toString("utf8");
}

/** The path after `a/` or `b/` on a `---`/`+++` line; null when the side is `/dev/null`. */
function diffSidePath(raw: string, prefix: "a/" | "b/"): string | null {
  // A name with a space is followed by a TAB and a timestamp; a CRLF patch ends the line with \r.
  const value = unquoteGitPath(raw.replace(/[\r\t]+$/, ""));
  return value.startsWith(prefix) ? value.slice(prefix.length) : null;
}

/** The end index of a quoted token that starts at `start`. */
function quotedEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") {
      i++;
      continue;
    }
    if (text[i] === "\"") return i + 1;
  }
  return text.length;
}

/** The two sides of a `diff --git a/<a> b/<b>` line, still carrying their prefixes. */
function headerSides(line: string): [string, string] | null {
  const rest = line.slice("diff --git ".length);
  const sides: string[] = [];
  let index = 0;
  while (sides.length < 2 && index < rest.length) {
    if (rest[index] === "\"") {
      const end = quotedEnd(rest, index);
      sides.push(rest.slice(index, end));
      index = end;
    } else if (sides.length === 0) {
      // Unquoted names cannot contain a space followed by "b/" without git quoting, so the
      // first " b/" is the separator between the two sides.
      const split = rest.indexOf(" b/");
      if (split < 0) return null;
      sides.push(rest.slice(0, split));
      index = split + 1;
    } else {
      sides.push(rest.slice(index));
      index = rest.length;
    }
    while (rest[index] === " ") index++;
  }
  return sides.length === 2 ? [sides[0], sides[1]] : null;
}

/** Split a multi-file patch on its `diff --git ` lines. Text before the first one is dropped. */
function splitPatch(patch: string): string[] {
  const sections: string[] = [];
  let lines: string[] | null = null;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      if (lines) sections.push(lines.join("\n"));
      lines = [line];
    } else if (lines) {
      lines.push(line);
    }
  }
  if (lines) sections.push(lines.join("\n"));
  return sections;
}

interface ParsedPatch {
  path: string;
  from: string;
  patch: string;
  added: number;
  removed: number;
  binary: boolean;
}

/** One file's patch section: its paths, its own text, and line counts from its hunks. */
function parsePatchSection(section: string): ParsedPatch | null {
  let oldPath: string | null = null;
  let newPath: string | null = null;
  let renameFrom = "";
  let renameTo = "";
  let header: [string, string] | null = null;
  let added = 0;
  let removed = 0;
  let binary = false;
  let inHunk = false;

  for (const raw of section.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (inHunk) {
      // Hunk content is prefixed with exactly one space, "+" or "-"; header lines are behind us.
      if (line.startsWith("+")) added++;
      else if (line.startsWith("-")) removed++;
      continue;
    }
    if (line.startsWith("diff --git ")) header = headerSides(line);
    else if (line.startsWith("--- ")) oldPath = diffSidePath(line.slice(4), "a/");
    else if (line.startsWith("+++ ")) newPath = diffSidePath(line.slice(4), "b/");
    else if (line.startsWith("rename from ")) renameFrom = unquoteGitPath(line.slice("rename from ".length));
    else if (line.startsWith("rename to ")) renameTo = unquoteGitPath(line.slice("rename to ".length));
    else if (line.startsWith("GIT binary patch") || (line.startsWith("Binary files ") && line.endsWith(" differ"))) binary = true;
  }

  let filePath = "";
  if (renameTo) filePath = renameTo;
  else if (newPath) filePath = newPath;
  else if (oldPath) filePath = oldPath;
  else if (header) filePath = diffSidePath(header[1], "b/") ?? diffSidePath(header[0], "a/") ?? "";
  if (!filePath) return null;

  return {
    path: filePath,
    from: renameTo ? renameFrom : "",
    patch: section,
    added,
    removed,
    binary,
  };
}

function patchFiles(sections: string[]): ReviewFile[] {
  const files: ReviewFile[] = [];
  for (const section of sections) {
    if (files.length >= MAX_REVIEW_FILES) break;
    const parsed = parsePatchSection(section);
    if (!parsed) continue;
    const omitted = parsed.patch.length > MAX_PATCH_CHARS;
    files.push({
      ...parsed,
      patch: omitted ? "" : parsed.patch,
      ...(omitted ? { patchOmitted: "too-large" as const } : {}),
      index: "",
      worktree: "",
      untracked: false,
    });
  }
  return files;
}

/** An untracked file has no index entry, so it is diffed against `/dev/null`. */
function untrackedFilePatch(root: string, rel: string): string {
  // --no-index exits 1 when the inputs differ, which is the normal case here.
  const run = execRaw("git", root, ["--literal-pathspecs", "diff", "--no-index", "--", "/dev/null", rel]);
  return run.stdout.includes("diff --git ") ? run.stdout : "";
}

async function untrackedFilePatchAsync(root: string, rel: string): Promise<string> {
  const run = await execRawAsync("git", root, ["--literal-pathspecs", "diff", "--no-index", "--", "/dev/null", rel]);
  return run.stdout.includes("diff --git ") ? run.stdout : "";
}

function patchDetails(patch: string): { patch: string; from: string; added: number; removed: number; binary: boolean } {
  const section = splitPatch(patch)[0];
  const parsed = section ? parsePatchSection(section) : null;
  if (!parsed) return { patch: "", from: "", added: 0, removed: 0, binary: false };
  return { patch: parsed.patch, from: parsed.from, added: parsed.added, removed: parsed.removed, binary: parsed.binary };
}

/** The upstream, or the first conventional remote/local trunk that exists. */
function reviewBase(root: string): string | null {
  const upstream = execRaw("git", root, ["rev-parse", "--abbrev-ref", "@{upstream}"]);
  if (upstream.result.ok) {
    const value = upstream.stdout.trim();
    if (value) return value;
  }
  for (const candidate of ["origin/main", "origin/master", "main", "master"]) {
    if (execRaw("git", root, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`]).result.ok) return candidate;
  }
  return null;
}

async function reviewBaseAsync(root: string): Promise<string | null> {
  const upstream = await execRawAsync("git", root, ["rev-parse", "--abbrev-ref", "@{upstream}"]);
  if (upstream.result.ok) {
    const value = upstream.stdout.trim();
    if (value) return value;
  }
  const candidates = ["origin/main", "origin/master", "main", "master"];
  const checks = await Promise.all(
    candidates.map((candidate) => execRawAsync("git", root, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`])),
  );
  const index = checks.findIndex((run) => run.result.ok);
  return index < 0 ? null : candidates[index];
}

/** One commit in the graph, with its parents and refs; enough to lay out lanes without git again. */
export interface GitGraphCommit {
  hash: string;
  parents: string[];
  refs: string[];
  subject: string;
  author: string;
  time: number;
}

export interface GitGraph {
  ok: boolean;
  commits: GitGraphCommit[];
  truncated: boolean;
  error: string;
}

const GRAPH_FORMAT = "%H%x1f%P%x1f%D%x1f%an%x1f%at%x1f%s%x1e";

function graphPage(maxCount: number, skip: number): { count: number; offset: number } {
  const count = Number.isFinite(maxCount) ? Math.max(1, Math.min(Math.trunc(maxCount), 200)) : 50;
  const offset = Number.isFinite(skip) ? Math.max(0, Math.trunc(skip)) : 0;
  return { count, offset };
}

function graphArgs(count: number, offset: number): string[] {
  return ["log", "--all", "--topo-order", "--date-order", `--max-count=${count}`, `--skip=${offset}`, `--pretty=format:${GRAPH_FORMAT}`];
}

function parseCommitGraph(run: GitResult, count: number): GitGraph {
  if (!run.ok) return { ok: false, commits: [], truncated: false, error: run.error };
  const commits: GitGraphCommit[] = [];
  for (const record of run.output.split("\x1e")) {
    const line = record.replace(/^\n+/, "").trim();
    if (!line) continue;
    const [hash, parents, refs, author, time, subject] = line.split("\x1f");
    if (!hash) continue;
    commits.push({
      hash,
      parents: (parents ?? "").split(" ").filter(Boolean),
      refs: (refs ?? "").split(", ").map((ref) => ref.replace(/^HEAD -> /, "")).filter(Boolean),
      subject: subject ?? "",
      author: author ?? "",
      time: Number(time) || 0,
    });
  }
  return { ok: true, commits, truncated: commits.length >= count, error: "" };
}

/** A page of commits in topological/date order, for the panel's lane graph. */
export function commitGraph(cwd: string, maxCount = 50, skip = 0): GitGraph {
  const root = repoRoot(cwd);
  if (!root) return { ok: false, commits: [], truncated: false, error: "not a git repository" };
  const { count, offset } = graphPage(maxCount, skip);
  return parseCommitGraph(gitRun(root, graphArgs(count, offset)), count);
}

export async function commitGraphAsync(cwd: string, maxCount = 50, skip = 0): Promise<GitGraph> {
  const root = await repoRootAsync(cwd);
  if (!root) return { ok: false, commits: [], truncated: false, error: "not a git repository" };
  const { count, offset } = graphPage(maxCount, skip);
  return parseCommitGraph(await gitRunAsync(root, graphArgs(count, offset)), count);
}

/** Per-file review of one of the three sources the panel shows. Never throws. */
export function review(cwd: string, source: ReviewSource): ReviewListing {
  const empty: ReviewListing = { root: "", branch: "", base: null, files: [], truncated: false };
  if (source !== "unstaged" && source !== "staged" && source !== "branch") return empty;
  const root = repoRoot(cwd);
  if (!root) return empty;

  const branch = gitText(root, ["branch", "--show-current"]).trim();
  if (source === "branch") {
    const base = reviewBase(root);
    if (!base) return { root, branch, base: null, files: [], truncated: false };
    const sections = splitPatch(gitText(root, ["diff", `${base}...HEAD`]));
    return { root, branch, base, files: patchFiles(sections), truncated: sections.length > MAX_REVIEW_FILES };
  }

  const staged = source === "staged";
  // Every untracked file is listed on its own: with the default, git names a whole new folder as
  // one entry, which has no diff of its own and cannot be staged or restored by path.
  const rows = parseStatusFiles(gitText(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
  const wanted = rows.filter((row) => (staged
    ? !(row.index === "" || row.index === " " || row.index === "?")
    : !(row.worktree === "" || row.worktree === " ")));
  // One diff for every tracked file, split here: a diff per file would spawn git once per row and
  // hold the whole service while it runs.
  const tracked = new Map<string, ParsedPatch>();
  for (const section of splitPatch(execRaw("git", root, staged ? ["diff", "--cached", "--"] : ["diff", "--"]).stdout)) {
    const parsed = parsePatchSection(section);
    if (parsed) tracked.set(parsed.path, parsed);
  }
  // A diff that came back empty while tracked files changed — output past git's buffer, or a
  // command that failed — would leave every row without a patch; ask for those files one by one.
  if (tracked.size === 0 && wanted.some((row) => !(row.index === "?" && row.worktree === "?"))) {
    for (const row of wanted) {
      if (row.index === "?" && row.worktree === "?") continue;
      const args = ["diff"];
      if (staged) args.push("--cached");
      args.push("--", row.path);
      const parsed = parsePatchSection(splitPatch(execRaw("git", root, args).stdout)[0] ?? "");
      if (parsed) tracked.set(row.path, parsed);
    }
  }

  const files: ReviewFile[] = [];
  let truncated = false;
  let untrackedPatched = 0;
  for (const row of wanted) {
    if (files.length >= MAX_REVIEW_FILES) {
      truncated = true;
      break;
    }
    const untracked = row.index === "?" && row.worktree === "?";
    // A path that leads out through a link or a Windows junction is not this folder's file: its
    // patch would carry what lies beyond, and acting on it would write there.
    if (!insideRoot(root, row.path)) continue;
    // An untracked file has no entry in the diff of the tracked ones, so it is diffed on its own,
    // up to the same batch cap the async listing uses.
    let details: { patch: string; from: string; added: number; removed: number; binary: boolean };
    let omitted: "too-large" | "limit" | undefined;
    if (untracked) {
      if (untrackedPatched >= MAX_UNTRACKED_PATCHES) {
        details = { patch: "", from: "", added: 0, removed: 0, binary: false };
        omitted = "limit";
      } else {
        untrackedPatched += 1;
        details = patchDetails(untrackedFilePatch(root, row.path));
        if (details.patch.length > MAX_PATCH_CHARS) omitted = "too-large";
      }
    } else {
      details = tracked.get(row.path) ?? { patch: "", from: "", added: 0, removed: 0, binary: false };
      if (details.patch.length > MAX_PATCH_CHARS) omitted = "too-large";
    }
    files.push({
      path: row.path,
      from: row.from || details.from,
      index: row.index,
      worktree: row.worktree,
      patch: omitted ? "" : details.patch,
      added: details.added,
      removed: details.removed,
      binary: details.binary,
      untracked,
      ...(omitted ? { patchOmitted: omitted } : {}),
    });
  }
  return { root, branch, base: null, files, truncated };
}

/** Async `review`; independent git calls run together, untracked patches are capped and bounded. */
export async function reviewAsync(cwd: string, source: ReviewSource): Promise<ReviewListing> {
  const empty: ReviewListing = { root: "", branch: "", base: null, files: [], truncated: false };
  if (source !== "unstaged" && source !== "staged" && source !== "branch") return empty;
  const root = await repoRootAsync(cwd);
  if (!root) return empty;

  if (source === "branch") {
    const [branchText, base] = await Promise.all([
      gitTextAsync(root, ["branch", "--show-current"]),
      reviewBaseAsync(root),
    ]);
    const branch = branchText.trim();
    if (!base) return { root, branch, base: null, files: [], truncated: false };
    const sections = splitPatch(await gitTextAsync(root, ["diff", `${base}...HEAD`]));
    return { root, branch, base, files: patchFiles(sections), truncated: sections.length > MAX_REVIEW_FILES };
  }

  const staged = source === "staged";
  const [branchText, statusText] = await Promise.all([
    gitTextAsync(root, ["branch", "--show-current"]),
    gitTextAsync(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
  ]);
  const branch = branchText.trim();
  const rows = parseStatusFiles(statusText);
  const wanted = rows.filter((row) => (staged
    ? !(row.index === "" || row.index === " " || row.index === "?")
    : !(row.worktree === "" || row.worktree === " ")));

  const tracked = new Map<string, ParsedPatch>();
  const diffRun = await execRawAsync("git", root, staged ? ["diff", "--cached", "--"] : ["diff", "--"]);
  for (const section of splitPatch(diffRun.stdout)) {
    const parsed = parsePatchSection(section);
    if (parsed) tracked.set(parsed.path, parsed);
  }
  // Same fallback as `review`: a single diff that came back empty while tracked
  // files changed asks for those files one by one, bounded so a large repo cannot
  // start hundreds of processes at once.
  if (tracked.size === 0 && wanted.some((row) => !(row.index === "?" && row.worktree === "?"))) {
    const fallbackRows = wanted.filter((row) => !(row.index === "?" && row.worktree === "?"));
    const fetched = await mapLimit(fallbackRows, UNTRACKED_PATCH_CONCURRENCY, async (row) => {
      const args = ["diff"];
      if (staged) args.push("--cached");
      args.push("--", row.path);
      const run = await execRawAsync("git", root, args);
      return { path: row.path, parsed: parsePatchSection(splitPatch(run.stdout)[0] ?? "") };
    });
    for (const entry of fetched) {
      if (entry.parsed) tracked.set(entry.path, entry.parsed);
    }
  }

  // Select the rows the listing carries first, so the untracked patch cap counts
  // only entries that actually appear and the listing order matches `review`.
  const entries: Array<{ row: GitFileStatus; untracked: boolean; patchIndex: number }> = [];
  const untrackedPaths: string[] = [];
  let truncated = false;
  for (const row of wanted) {
    if (entries.length >= MAX_REVIEW_FILES) {
      truncated = true;
      break;
    }
    const untracked = row.index === "?" && row.worktree === "?";
    // A path that leads out through a link or a Windows junction is not this folder's file.
    if (!insideRoot(root, row.path)) continue;
    let patchIndex = -1;
    if (untracked && untrackedPaths.length < MAX_UNTRACKED_PATCHES) {
      patchIndex = untrackedPaths.length;
      untrackedPaths.push(row.path);
    }
    entries.push({ row, untracked, patchIndex });
  }
  // Past the cap the rows stay in the listing with an empty patch; `truncated` keeps
  // its documented meaning (more changed files than the listing carries) and stays false.
  const untrackedPatches = await mapLimit(untrackedPaths, UNTRACKED_PATCH_CONCURRENCY, (rel) =>
    untrackedFilePatchAsync(root, rel));

  const files: ReviewFile[] = entries.map(({ row, untracked, patchIndex }) => {
    const details = untracked
      ? patchDetails(patchIndex >= 0 ? untrackedPatches[patchIndex] : "")
      : tracked.get(row.path) ?? { patch: "", from: "", added: 0, removed: 0, binary: false };
    // Past MAX_UNTRACKED_PATCHES the row keeps its place but was never diffed.
    const omitted: "too-large" | "limit" | undefined = untracked && patchIndex < 0
      ? "limit"
      : details.patch.length > MAX_PATCH_CHARS
        ? "too-large"
        : undefined;
    return {
      path: row.path,
      from: row.from || details.from,
      index: row.index,
      worktree: row.worktree,
      patch: omitted ? "" : details.patch,
      added: details.added,
      removed: details.removed,
      binary: details.binary,
      untracked,
      ...(omitted ? { patchOmitted: omitted } : {}),
    };
  });
  return { root, branch, base: null, files, truncated };
}

export type ReviewFilePatchResult =
  | { ok: true; patch: string }
  | { ok: false; code: "too-large" | "not-found" | "outside" | "no-repo"; error: string };

/**
 * One file's full patch for a review source, for loading a patch the listing
 * omitted. Read-only: paths get the same containment checks as the listing and
 * a patch over MAX_PATCH_CHARS is refused instead of returned.
 */
export async function reviewFilePatch(
  cwd: string,
  source: ReviewSource,
  filePath: string,
): Promise<ReviewFilePatchResult> {
  if (source !== "unstaged" && source !== "staged" && source !== "branch") {
    return { ok: false, code: "not-found", error: "unknown review source" };
  }
  const root = await repoRootAsync(cwd);
  if (!root) return { ok: false, code: "no-repo", error: "not a git repository" };
  const rel = relativeRepoPath(root, filePath);
  if (rel === null || !insideRoot(root, rel)) {
    return { ok: false, code: "outside", error: "path is outside the repository" };
  }

  let raw = "";
  if (source === "branch") {
    const base = await reviewBaseAsync(root);
    if (!base) return { ok: false, code: "not-found", error: "no review base found" };
    raw = (await execRawAsync("git", root, ["--literal-pathspecs", "diff", `${base}...HEAD`, "--", rel])).stdout;
  } else if (source === "staged") {
    raw = (await execRawAsync("git", root, ["--literal-pathspecs", "diff", "--cached", "--", rel])).stdout;
  } else {
    raw = (await execRawAsync("git", root, ["--literal-pathspecs", "diff", "--", rel])).stdout;
    if (!raw.includes("diff --git ")) {
      // No tracked worktree diff: an untracked file has no index entry and is
      // diffed against /dev/null, exactly as the listing does. Ignored files are not listed and
      // are not served here either.
      const inIndex = (await execRawAsync("git", root, ["--literal-pathspecs", "ls-files", "--", rel])).stdout.trim() !== "";
      let isFile = false;
      try {
        isFile = fs.statSync(path.join(root, rel)).isFile();
      } catch {
        isFile = false;
      }
      if (inIndex || !isFile) return { ok: false, code: "not-found", error: "no patch found for path" };
      const untracked = (await execRawAsync("git", root, [
        "--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "--", rel,
      ])).stdout.trim() !== "";
      if (!untracked) return { ok: false, code: "not-found", error: "no patch found for path" };
      raw = await untrackedFilePatchAsync(root, rel);
    }
  }

  const details = patchDetails(raw);
  if (!details.patch) return { ok: false, code: "not-found", error: "no patch found for path" };
  if (details.patch.length > MAX_PATCH_CHARS) {
    return { ok: false, code: "too-large", error: "patch exceeds size limit" };
  }
  return { ok: true, patch: details.patch };
}

/** A patch path that is absolute, drive-rooted or climbs out with a `..` segment. */
function unsafePatchPath(value: string): boolean {
  if (value === "") return true;
  if (value.startsWith("/") || value.startsWith("\\")) return true;
  if (/^[A-Za-z]:/.test(value)) return true;
  return value.split(/[\\/]/).includes("..");
}

/**
 * Refuse the whole patch when any path it names could land outside the repository: a path that is
 * absolute, drive-rooted or climbs out with `..`, and a path that stays inside on paper but leads
 * through a link or a Windows junction to somewhere else.
 *
 * A hunk is read as far as its header says it goes — old lines plus new lines — and a path line
 * after that is a header again. Without the count, a file header placed behind a hunk would be
 * taken for hunk text and never checked, while git reads it as the next file of the patch.
 */
function patchPathProblem(root: string, patch: string): string | null {
  const outside = "patch touches a path outside the repository";
  /** Hunk body lines still to come: one per old line, one per new line. */
  let remaining = 0;
  const named = (value: string | null): string | null => {
    if (value === null) return null;
    if (unsafePatchPath(value) || !insideRoot(root, value)) return outside;
    return null;
  };
  for (const raw of patch.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("diff --git ")) {
      remaining = 0;
      const sides = headerSides(line);
      if (!sides) continue;
      for (const [side, prefix] of [[sides[0], "a/"], [sides[1], "b/"]] as const) {
        const problem = named(diffSidePath(side, prefix));
        if (problem) return problem;
      }
      continue;
    }
    if (line.startsWith("@@")) {
      const counts = /@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      // A header this build cannot read leaves the hunk's end unknown, so the patch is refused.
      if (!counts) return "patch has a hunk header this build cannot read";
      const oldLines = counts[1] !== undefined ? Number(counts[1]) : 1;
      const newLines = counts[2] !== undefined ? Number(counts[2]) : 1;
      remaining = oldLines + newLines;
      continue;
    }
    if (remaining > 0) {
      // A hunk body line: a context line is one old and one new line, the others are one of either.
      // A removed line whose content starts with "-- " looks like a header and is not one.
      if (line.startsWith("\\")) continue;
      if (line.startsWith("+") || line.startsWith("-")) remaining -= 1;
      else remaining -= 2;
      if (remaining < 0) remaining = 0;
      continue;
    }
    // A rename or a copy names its source and its target in the header, without the a/ b/ prefixes.
    const metadata = /^(?:rename|copy) (?:from|to) (.*)$/.exec(line);
    if (metadata) {
      const problem = named(unquoteGitPath(metadata[1].trim()));
      if (problem) return problem;
      continue;
    }
    const prefix = line.startsWith("+++ ") ? "b/" : line.startsWith("--- ") ? "a/" : null;
    if (!prefix) continue;
    const problem = named(diffSidePath(line.slice(4), prefix));
    if (problem) return problem;
  }
  return null;
}

/**
 * Apply one file's patch to the index or the work tree. The patch is read from
 * stdin and never touches a shell; a patch git refuses comes back as ok:false
 * with git's own (redacted) message. Refusals run no command at all.
 */
export function applyHunk(cwd: string, patch: string, mode: "stage" | "unstage" | "discard"): GitResult {
  if (mode !== "stage" && mode !== "unstage" && mode !== "discard") {
    return fail(`unknown apply mode: ${String(mode)}`);
  }
  const root = repoRoot(cwd);
  if (!root) return fail(`not a git repository: ${cwd}`);
  if (typeof patch !== "string" || patch === "") return fail("patch must be a non-empty string");
  if (patch.length > MAX_PATCH_CHARS) return fail(`patch must be at most ${MAX_PATCH_CHARS} characters`);
  if (patch.includes("\0")) return fail("patch must not contain NUL bytes");
  if (!/^(?:diff --git |--- )/m.test(patch)) return fail("patch must be a git diff");
  const problem = patchPathProblem(root, patch);
  if (problem) return fail(problem);

  const args = mode === "stage"
    ? ["apply", "--cached", "--whitespace=nowarn", "-"]
    : mode === "unstage"
      ? ["apply", "--cached", "-R", "--whitespace=nowarn", "-"]
      : ["apply", "-R", "--whitespace=nowarn", "-"];
  return execRaw("git", root, args, { input: patch }).result;
}

/**
 * The first changed path in the folder that leads out through a link or a junction, or null.
 * A whole-folder write (`git add -A`, `git clean -fd`) walks such a link like an ordinary
 * directory, so it is refused while one exists; the files themselves can still be acted on by
 * name.
 */
function pathLeadingOutside(root: string): string | null {
  const rows = parseStatusFiles(gitText(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
  for (const row of rows) {
    if (!insideRoot(root, row.path)) return row.path;
  }
  return null;
}

export function stage(cwd: string, paths: string[]): GitResult {
  if (!Array.isArray(paths) || paths.some((entry) => typeof entry !== "string")) {
    return fail("paths must be an array of strings");
  }
  const root = repoRoot(cwd);
  if (!root) return fail(`not a git repository: ${cwd}`);
  const bad = invalidPath(root, paths);
  if (bad !== null) return fail(`path escapes repository root: ${bad}`);
  if (paths.length === 0) {
    const outside = pathLeadingOutside(root);
    if (outside !== null) return fail(`path escapes repository root: ${outside}`);
  }
  const args = paths.length === 0 ? ["add", "-A"] : ["add", "--", ...paths];
  return execRaw("git", root, args).result;
}

export function unstage(cwd: string, paths: string[]): GitResult {
  if (!Array.isArray(paths) || paths.some((entry) => typeof entry !== "string")) {
    return fail("paths must be an array of strings");
  }
  const root = repoRoot(cwd);
  if (!root) return fail(`not a git repository: ${cwd}`);
  const bad = invalidPath(root, paths);
  if (bad !== null) return fail(`path escapes repository root: ${bad}`);
  const args = paths.length === 0 ? ["reset"] : ["reset", "--", ...paths];
  return execRaw("git", root, args).result;
}

/**
 * Restore the worktree (and index) for the given paths, removing untracked files
 * under them. Destructive by design: the UI asks the user first; this module
 * deliberately performs no confirmation.
 */
export function discard(cwd: string, paths: string[]): GitResult {
  if (!Array.isArray(paths) || paths.some((entry) => typeof entry !== "string")) {
    return fail("paths must be an array of strings");
  }
  const root = repoRoot(cwd);
  if (!root) return fail(`not a git repository: ${cwd}`);
  const bad = invalidPath(root, paths);
  if (bad !== null) return fail(`path escapes repository root: ${bad}`);

  if (paths.length === 0) {
    // A whole-folder restore walks a link or a junction like an ordinary directory; while one
    // leads outside, the folder-wide form is refused and the files can be restored by name.
    const outside = pathLeadingOutside(root);
    if (outside !== null) return fail(`path escapes repository root: ${outside}`);
    const reset = execRaw("git", root, ["reset"]);
    if (!reset.result.ok) return reset.result;
    const checkout = execRaw("git", root, ["checkout", "--", "."]);
    if (!checkout.result.ok) return checkout.result;
    return execRaw("git", root, ["clean", "-fd"]).result;
  }

  // Unstage first: a file that was added but never committed is untracked
  // afterwards, so `checkout` must not be asked for it and `clean` removes it.
  const reset = execRaw("git", root, ["reset", "--", ...paths]);
  if (!reset.result.ok) return reset.result;
  // `git checkout -- <path>` fails when a path is untracked, so restore only the
  // paths the index knows now; `clean` removes the untracked ones afterwards.
  const tracked = paths.filter((entry) => execRaw("git", root, ["ls-files", "--", entry]).stdout.trim() !== "");
  if (tracked.length > 0) {
    const checkout = execRaw("git", root, ["checkout", "--", ...tracked]);
    if (!checkout.result.ok) return checkout.result;
  }
  return execRaw("git", root, ["clean", "-fd", "--", ...paths]).result;
}

function messageProblem(value: unknown, label: string): string | null {
  if (typeof value !== "string") return `${label} must be a string`;
  if (value.trim() === "") return `${label} must not be empty`;
  if (value.length > MAX_MESSAGE_CHARS) return `${label} must be at most ${MAX_MESSAGE_CHARS} characters`;
  if (value.includes("\0")) return `${label} must not contain NUL bytes`;
  return null;
}

export function commit(
  cwd: string,
  message: string,
  opts?: { amend?: boolean; signoff?: boolean; allowEmpty?: boolean },
): GitResult {
  const problem = messageProblem(message, "commit message");
  if (problem) return fail(problem);
  const args = ["commit", "-m", message];
  if (opts?.amend) args.push("--amend");
  if (opts?.signoff) args.push("--signoff");
  if (opts?.allowEmpty) args.push("--allow-empty");
  return execRaw("git", cwd, args).result;
}

/** Reject names git could read as options, plus characters that break ref syntax or enable path traversal. */
function refProblem(value: unknown, label = "ref name"): string | null {
  if (typeof value !== "string" || value === "") return `${label} must be a non-empty string`;
  if (value.startsWith("-")) return `${label} must not start with "-": ${value}`;
  if (/[\s\x00-\x1f\x7f]/.test(value)) return `${label} must not contain whitespace or control characters: ${value}`;
  if (/\.\.|[~^:?*[\\]/.test(value)) return `${label} contains a forbidden character: ${value}`;
  if (value.startsWith("/") || value.endsWith("/") || value.endsWith(".")) return `${label} has an invalid form: ${value}`;
  if (value.includes("//") || value.includes("@{") || value === "@") return `${label} has an invalid form: ${value}`;
  if (value.split("/").some((part) => part === "" || part.startsWith(".") || part.endsWith(".lock"))) {
    return `${label} has an invalid form: ${value}`;
  }
  return null;
}

/** Remotes may be names, paths or URLs; only option injection and control characters are rejected. */
function remoteProblem(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return "remote must be a non-empty string";
  if (value.startsWith("-")) return `remote must not start with "-": ${value}`;
  if (/[\s\x00-\x1f\x7f]/.test(value)) return `remote must not contain whitespace or control characters: ${value}`;
  return null;
}

export function branches(cwd: string): { current: string; list: string[] } {
  const current = gitText(cwd, ["branch", "--show-current"]).trim();
  const list = gitText(cwd, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return { current, list };
}

export function createBranch(cwd: string, name: string, opts?: { from?: string; checkout?: boolean }): GitResult {
  const problem = refProblem(name, "branch name");
  if (problem) return fail(problem);
  if (opts?.from !== undefined) {
    const fromProblem = refProblem(opts.from, "base ref");
    if (fromProblem) return fail(fromProblem);
  }
  const args = opts?.checkout ? ["checkout", "-b", name] : ["branch", name];
  if (opts?.from !== undefined) args.push(opts.from);
  return execRaw("git", cwd, args).result;
}

export function deleteBranch(cwd: string, name: string, opts?: { force?: boolean }): GitResult {
  const problem = refProblem(name, "branch name");
  if (problem) return fail(problem);
  return execRaw("git", cwd, ["branch", opts?.force ? "-D" : "-d", "--", name]).result;
}

export function checkout(cwd: string, ref: string, opts?: { create?: boolean }): GitResult {
  const problem = refProblem(ref);
  if (problem) return fail(problem);
  const args = opts?.create ? ["checkout", "-b", ref] : ["checkout", ref];
  return execRaw("git", cwd, args).result;
}

export function stash(
  cwd: string,
  action: "push" | "pop" | "list" | "drop",
  opts?: { message?: string; index?: number },
): GitResult {
  if (action !== "push" && action !== "pop" && action !== "list" && action !== "drop") {
    return fail(`invalid stash action: ${String(action)}`);
  }
  const index = opts?.index;
  if (index !== undefined && (!Number.isInteger(index) || index < 0)) {
    return fail("stash index must be a non-negative integer");
  }
  if (action === "push") {
    if (opts?.message !== undefined) {
      const problem = messageProblem(opts.message, "stash message");
      if (problem) return fail(problem);
    }
    const args = ["stash", "push"];
    if (opts?.message !== undefined) args.push("-m", opts.message);
    return execRaw("git", cwd, args).result;
  }
  if (action === "list") return execRaw("git", cwd, ["stash", "list"]).result;
  const args = ["stash", action];
  if (index !== undefined) args.push(`stash@{${index}}`);
  return execRaw("git", cwd, args).result;
}

export function pull(cwd: string, opts?: { rebase?: boolean; remote?: string; branch?: string }): GitResult {
  const args = ["pull"];
  if (opts?.rebase) args.push("--rebase");
  if (opts?.remote !== undefined) {
    const problem = remoteProblem(opts.remote);
    if (problem) return fail(problem);
  }
  if (opts?.branch !== undefined) {
    const problem = refProblem(opts.branch, "branch name");
    if (problem) return fail(problem);
  }
  if (opts?.remote !== undefined) args.push(opts.remote);
  // `git pull <branch>` would read the branch as a remote, so a branch-only
  // request targets the conventional origin remote explicitly.
  else if (opts?.branch !== undefined) args.push("origin");
  if (opts?.branch !== undefined) args.push(opts.branch);
  return execRaw("git", cwd, args).result;
}

export function push(
  cwd: string,
  opts?: { remote?: string; branch?: string; setUpstream?: boolean; force?: boolean },
): GitResult {
  const args = ["push"];
  if (opts?.force) args.push("--force");
  if (opts?.setUpstream) args.push("--set-upstream");
  if (opts?.remote !== undefined) {
    const problem = remoteProblem(opts.remote);
    if (problem) return fail(problem);
  }
  if (opts?.branch !== undefined) {
    const problem = refProblem(opts.branch, "branch name");
    if (problem) return fail(problem);
  }
  if (opts?.remote !== undefined) args.push(opts.remote);
  // Same as pull: a branch without a remote must not be mistaken for a remote name.
  else if (opts?.branch !== undefined) args.push("origin");
  if (opts?.branch !== undefined) args.push(opts.branch);
  return execRaw("git", cwd, args).result;
}

/**
 * Merge a branch into the current branch of `cwd`, optionally forcing a merge commit. `prefix`
 * lets callers pass safety options (for example a neutral hooks path) placed before `merge`.
 */
export function mergeBranch(
  cwd: string,
  branch: string,
  opts?: { message?: string; noFf?: boolean; prefix?: string[]; env?: Record<string, string>; timeoutMs?: number },
): GitResult {
  const problem = refProblem(branch, "branch name");
  if (problem) return fail(problem);
  const args = [...(opts?.prefix ?? []), "merge", "--no-overwrite-ignore"];
  if (opts?.noFf) args.push("--no-ff");
  if (opts?.message !== undefined) {
    const messageErr = messageProblem(opts.message, "merge message");
    if (messageErr) return fail(messageErr);
    args.push("-m", opts.message);
  }
  args.push(branch);
  return execRaw("git", cwd, args, { ...(opts?.env ? { env: opts.env } : {}), ...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) }).result;
}

/** The current branch name, or "" when HEAD is detached or unreadable. */
export function currentBranch(cwd: string, opts?: { env?: Record<string, string>; prefix?: string[] }): string {
  const run = execRaw("git", cwd, [...(opts?.prefix ?? []), "rev-parse", "--abbrev-ref", "HEAD"], {
    ...(opts?.env ? { env: opts.env } : {}),
  });
  return run.result.ok ? run.stdout.trim() : "";
}

/** True when the working tree and index have no changes. */
export function isClean(cwd: string, opts?: { env?: Record<string, string>; prefix?: string[] }): boolean {
  const run = execRaw("git", cwd, [...(opts?.prefix ?? []), "status", "--porcelain"], {
    ...(opts?.env ? { env: opts.env } : {}),
  });
  return run.result.ok && run.stdout.trim() === "";
}

/**
 * Whether `cwd` is a linked git worktree (not the main working tree), and the branch it has
 * checked out. Used to verify a session's worktree before merging anything out of it.
 */
export function worktreeState(cwd: string, opts?: { env?: Record<string, string>; prefix?: string[] }): {
  linked: boolean;
  branch: string;
  top: string;
  common: string;
} {
  const prefix = opts?.prefix ?? [];
  const env = opts?.env ? { env: opts.env } : {};
  const topRun = execRaw("git", cwd, [...prefix, "rev-parse", "--show-toplevel"], env);
  const commonRun = execRaw("git", cwd, [...prefix, "rev-parse", "--path-format=absolute", "--git-common-dir"], env);
  const branchRun = execRaw("git", cwd, [...prefix, "branch", "--show-current"], env);
  const top = topRun.result.ok ? topRun.stdout.trim() : "";
  const common = commonRun.result.ok ? commonRun.stdout.trim() : "";
  const branch = branchRun.result.ok ? branchRun.stdout.trim() : "";
  // In a linked worktree the common git dir is the main repository's `.git`, not `<top>/.git`.
  let linked = false;
  if (top !== "" && common !== "") {
    const mainGit = path.join(top, ".git");
    const norm = (value: string): string => {
      try { return path.resolve(value).replace(/[\\/]+$/, "").toLowerCase(); }
      catch { return value.toLowerCase(); }
    };
    linked = norm(common) !== norm(mainGit);
  }
  return { linked, branch, top, common };
}

export function worktrees(cwd: string): GitWorktree[] {
  return parseWorktreesText(gitText(cwd, ["worktree", "list", "--porcelain"]));
}

function parseWorktreesText(text: string): GitWorktree[] {
  const rows: GitWorktree[] = [];
  let current: GitWorktree | null = null;
  const flush = (): void => {
    if (current) rows.push(current);
    current = null;
  };
  for (const line of text.split(/\r?\n/)) {
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      flush();
      current = { path: line.slice("worktree ".length), branch: "", head: "" };
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (current && line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    }
  }
  flush();
  return rows;
}

/** Worktree locations legitimately live outside the repository, so they are resolved, not containment-checked. */
function worktreePath(cwd: string, value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) return null;
  return path.resolve(cwd, value);
}

export function addWorktree(
  cwd: string,
  worktree: string,
  branch: string,
  opts?: { create?: boolean },
): GitResult {
  const target = worktreePath(cwd, worktree);
  if (target === null) return fail("worktree path must be a non-empty path without NUL bytes");
  const problem = refProblem(branch, "branch name");
  if (problem) return fail(problem);
  const args = ["worktree", "add"];
  if (opts?.create) args.push("-b", branch);
  args.push(target);
  if (!opts?.create) args.push(branch);
  return execRaw("git", cwd, args).result;
}

export function removeWorktree(cwd: string, worktree: string, opts?: { force?: boolean }): GitResult {
  const target = worktreePath(cwd, worktree);
  if (target === null) return fail("worktree path must be a non-empty path without NUL bytes");
  const args = ["worktree", "remove"];
  if (opts?.force) args.push("--force");
  args.push(target);
  return execRaw("git", cwd, args).result;
}

/**
 * Create a pull request with the GitHub CLI. The UI cannot ask the user for
 * credentials, so a missing or unauthenticated `gh` is reported as an actionable
 * error while gh's original output is preserved.
 */
export function createPullRequest(
  cwd: string,
  opts: { title: string; body?: string; base?: string; draft?: boolean },
): GitResult {
  const titleProblem = messageProblem(opts?.title, "pull request title");
  if (titleProblem) return fail(titleProblem);
  if (opts.body !== undefined) {
    if (typeof opts.body !== "string" || opts.body.includes("\0")) {
      return fail("pull request body must be a string without NUL bytes");
    }
    if (opts.body.length > 100_000) return fail("pull request body must be at most 100000 characters");
  }
  if (opts.base !== undefined) {
    const baseProblem = refProblem(opts.base, "base ref");
    if (baseProblem) return fail(baseProblem);
  }

  const args = ["pr", "create", "--title", opts.title];
  if (opts.body !== undefined) args.push("--body", opts.body);
  if (opts.base !== undefined) args.push("--base", opts.base);
  if (opts.draft) args.push("--draft");

  const run = execRaw("gh", cwd, args);
  if (run.result.ok) return run.result;
  return {
    ok: false,
    code: run.result.code,
    output: run.result.output,
    error: `需要 GitHub CLI 且已登录（gh pr create 失败）：${run.result.error}`,
  };
}
