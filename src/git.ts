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
import { spawnSync } from "node:child_process";
import path from "node:path";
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

/** The single execution path for git and gh. Never throws: spawn problems become ok:false. */
function execRaw(command: string, cwd: string, args: string[], opts?: RunOptions): RawRun {
  if (typeof cwd !== "string" || cwd.trim() === "" || cwd.includes("\0")) {
    const result = fail("cwd must be a non-empty directory path without NUL bytes");
    return { result, stdout: "", stderr: "" };
  }
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
    const result = fail("command arguments must be strings without NUL bytes");
    return { result, stdout: "", stderr: "" };
  }
  if (opts?.input !== undefined && typeof opts.input !== "string") {
    const result = fail("input must be a string");
    return { result, stdout: "", stderr: "" };
  }
  if (opts?.timeoutMs !== undefined && (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0)) {
    const result = fail("timeoutMs must be a positive number");
    return { result, stdout: "", stderr: "" };
  }
  if (opts?.env) {
    for (const [key, value] of Object.entries(opts.env)) {
      if (typeof value !== "string" || key.includes("\0") || key.includes("=")) {
        const result = fail("env must be a record of string values with valid names");
        return { result, stdout: "", stderr: "" };
      }
    }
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
 * Unified entry point: fixed default timeout (20s), stdout and stderr merged,
 * failure text taken from the end of stderr (truncated to 4000 chars). Never throws.
 */
export function gitRun(cwd: string, args: string[], opts?: RunOptions): GitResult {
  return execRaw("git", cwd, args, opts).result;
}

/** stdout of a successful git command, or "" — used by parsers so warnings on stderr cannot corrupt them. */
function gitText(cwd: string, args: string[]): string {
  const run = execRaw("git", cwd, args);
  return run.result.ok ? run.stdout : "";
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
    if (rel === null) return "";
    args.push("--", rel);
  }
  return execRaw("git", root, args).result.output;
}

export function fileDiff(cwd: string, filePath: string, opts?: { staged?: boolean }): string {
  const root = repoRoot(cwd);
  if (!root) return "";
  const rel = relativeRepoPath(root, filePath);
  if (rel === null) return "";
  const args = ["diff"];
  if (opts?.staged) args.push("--cached");
  args.push("--", rel);
  return execRaw("git", root, args).result.output;
}

export function stage(cwd: string, paths: string[]): GitResult {
  if (!Array.isArray(paths) || paths.some((entry) => typeof entry !== "string")) {
    return fail("paths must be an array of strings");
  }
  const root = repoRoot(cwd);
  if (!root) return fail(`not a git repository: ${cwd}`);
  const bad = invalidPath(root, paths);
  if (bad !== null) return fail(`path escapes repository root: ${bad}`);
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

export function worktrees(cwd: string): GitWorktree[] {
  const text = gitText(cwd, ["worktree", "list", "--porcelain"]);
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
