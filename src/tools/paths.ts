/**
 * Path handling shared by the five file tools.
 *
 * Every path the model gives is resolved against the session workdir and must
 * stay inside it. The check is done twice: lexically on the resolved path (so
 * `..` cannot walk out even before the disk is touched), and on the canonical
 * path (so a symlink, a directory junction, an alternate data stream or a
 * differently cased path cannot point outside). An 8.3 short name is not a
 * link and is expanded by the filesystem; it cannot leave the directory without
 * `..`, which is refused. Absolute paths and `~` are refused outright: the
 * model is told to use a path relative to the working directory.
 *
 * File enumeration for `grep` and `find` delegates to `git ls-files` when the
 * root is inside a work tree, which makes `.gitignore`, nested `.gitignore`
 * and `.git/info/exclude` apply for free. Anywhere else a plain walk is used
 * and the caller says so; there is no hand-written ignore parser here.
 */

import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { isCredentialPath } from "../policy.js";
import { gitEnvironment, resolveTrustedBinary } from "../trusted-bin.js";

export class ToolError extends Error {}

export function toolError(message: string): never {
  throw new ToolError(message);
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Git is given a bounded window and buffer; a huge repository must not hang a turn. */
const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const GIT_CHECK_BUFFER = 1024 * 1024;
/** A fallback walk stops here rather than turning into an unbounded scan. */
// shortcut: the walk lists at most 100k files; a bigger tree is reported as truncated. Revisit if
// a repository without git needs a complete listing.
const FALLBACK_MAX_FILES = 100_000;

export interface ResolvedPath {
  /** The absolute path to hand to the filesystem. */
  absolute: string;
  /** The same path relative to the workdir, with `/` separators. */
  relative: string;
}

function canonical(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

function inside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Reject shapes that cannot be a workdir-relative path. */
function relativeArgument(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    toolError('a non-empty "path" is required');
  }
  const value = raw;
  if (value.includes("\0")) toolError("the path contains a NUL byte");
  if (value.startsWith("~")) {
    toolError('paths starting with "~" are not allowed; use a path relative to the working directory');
  }
  if (path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]/.test(value)) {
    toolError("absolute paths are not allowed; use a path relative to the working directory");
  }
  if (/(^|[\\/])\.\.([\\/]|$)/.test(value)) {
    toolError('paths containing ".." are not allowed; use a path inside the working directory');
  }
  // `credentials.json::$DATA` names an alternate data stream on Windows; the
  // filesystem treats it as the same file, so it must not reach a credential.
  if (process.platform === "win32" && value.includes(":")) {
    toolError('paths containing ":" are not allowed on Windows');
  }
  return value;
}

/**
 * Resolve one model-supplied path against the workdir. The lexical check runs
 * before the disk is touched; the component walk then proves that every
 * existing link on the way stays inside.
 */
export function resolvePath(workdir: string, raw: unknown): ResolvedPath {
  if (typeof workdir !== "string" || workdir.trim() === "") {
    toolError("the working directory is not configured");
  }
  const value = relativeArgument(raw);
  const lexicalRoot = path.resolve(workdir);
  const root = canonical(lexicalRoot) ?? lexicalRoot;
  const absolute = path.resolve(lexicalRoot, value);
  if (!inside(lexicalRoot, absolute)) {
    toolError("the path resolves outside the working directory");
  }

  // Walk the components that exist, following a symlink only after its target
  // has been proven to stay inside. This catches junctions and 8.3 names, and
  // it also catches a broken symlink that a later mkdir would otherwise follow.
  const parts = path.relative(lexicalRoot, absolute).split(path.sep).filter(Boolean);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      break; // The rest does not exist yet; the lexical check above still applies.
    }
    if (stat.isSymbolicLink()) {
      const target = canonical(current);
      if (!target) {
        toolError("the path goes through a symbolic link that cannot be resolved");
      }
      if (!inside(root, target)) {
        toolError("the path goes through a symbolic link that points outside the working directory");
      }
      current = target;
    }
  }
  if (!inside(root, current)) {
    toolError("the path resolves outside the working directory");
  }
  return { absolute, relative: displayPath(lexicalRoot, absolute) };
}

/** A path for a label or a tool result: relative to the workdir, `/` separated. */
export function displayPath(workdir: string, absolute: string): string {
  const rel = path.relative(path.resolve(workdir), absolute);
  return (rel || ".").split(path.sep).join("/");
}

/** Keep control characters out of the interface; tabs, newlines and CR are layout. */
export function cleanControls(text: string): string {
  return text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "\uFFFD");
}

/** Whether a relative path is a credential file, judged by its last segment. */
export function isCredentialFile(value: string): boolean {
  return isCredentialPath(value);
}

/** Nexon's own folders are never listed by default; an explicit subfolder is still allowed. */
const GUARD_DIRS = new Set([".nexon", ".nexon-session"]);

function isGuardName(name: string): boolean {
  return GUARD_DIRS.has(name.toLowerCase());
}

function isGuardRelative(relative: string): boolean {
  return relative.split(/[\\/]+/).some((part) => isGuardName(part));
}

/** A regular file's own name; the root's real path matters when the root is a link. */
function isCredentialRelative(relative: string, realRoot: string): boolean {
  return isCredentialFile(relative) || isCredentialFile(path.join(realRoot, relative));
}

export interface LinkInfo {
  /** The path or, for a symlink, its final real target names a credential file. */
  credential: boolean;
  /** A symlink whose final real target is outside the workdir. */
  outside: boolean;
}

/**
 * Judge one path by the name it is reached through and by its full real path.
 * `realpathSync.native` resolves symlinks, directory junctions, 8.3 short names
 * and alternate data streams, so a harmless-looking name cannot stand for a
 * credential file. A path that cannot be resolved is judged by its literal
 * name; `outside` is only answered when a workdir is supplied.
 */
export function linkInfo(absolute: string, workdir?: string): LinkInfo {
  const named = isCredentialFile(absolute);
  let real: string | null = null;
  try {
    real = fs.realpathSync.native(absolute);
  } catch {
    real = null;
  }
  if (real === null) return { credential: named, outside: false };
  const outside = workdir !== undefined
    ? !inside(canonical(path.resolve(workdir)) ?? path.resolve(workdir), real)
    : false;
  return { credential: isCredentialFile(real) || named, outside };
}

/** Whether the path or the file its links ultimately name is a credential file. */
export function isCredentialTarget(absolute: string): boolean {
  return linkInfo(absolute).credential;
}

/** Whether any component of `absolute` below `root` is a symbolic link or a directory junction. */
function goesThroughLink(root: string, absolute: string): boolean {
  const parts = path.relative(root, absolute).split(path.sep).filter(Boolean);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return false; // The rest does not exist yet, so nothing there is a link.
    }
    if (stat.isSymbolicLink()) return true;
  }
  return false;
}

/**
 * Whether a path reaches a credential file through a link: `notes.txt` pointing at `.env`, a
 * folder link that leads to one, or a credential's own name that is a link to another one. `write`
 * and `edit` may still name a credential file directly — a person edits their own `.env` — but a
 * link would make the approval card show one path while another is read and written.
 */
export function reachesCredentialThroughLink(absolute: string, workdir: string): boolean {
  const real = canonical(absolute);
  if (real === null || !isCredentialFile(real)) return false;
  const root = canonical(path.resolve(workdir)) ?? path.resolve(workdir);
  return goesThroughLink(root, absolute);
}

export interface FileListing {
  /** Paths relative to the listed root, `/` separated. */
  files: string[];
  /** False when the fallback walk ran: `.gitignore` was not applied. */
  gitignore: boolean;
  /** True when the fallback walk hit its own file cap. */
  truncated: boolean;
  /** True when the listing stopped because the caller's deadline passed. */
  deadlineHit: boolean;
  /** Files removed because they name or resolve to a credential file. */
  skippedCredentials: number;
  /** Files removed because a symlink points outside the workdir. */
  skippedOutside: number;
}

/**
 * List files under `root`. `git ls-files` is used when the root is in a work
 * tree; the command is run from the root, so every path it prints is relative
 * to it. A failure (no git, not a repository, a timeout) falls back to a walk
 * that skips `.git` and `node_modules` and does not follow links. Credential
 * files and links that leave the workdir are removed here.
 *
 * What the listing knows about a tracked file is what the index recorded when
 * it was added: a file swapped for a symlink afterwards, or a folder swapped
 * for a junction, still lists as an ordinary file. `grep` therefore checks the
 * real path of every file again before it reads one.
 */
export async function listFiles(root: string, workdir: string, signal?: AbortSignal, deadline?: number): Promise<FileListing> {
  const fromGit = await gitFiles(root, workdir, signal, deadline);
  if (fromGit) return fromGit;
  return walkFiles(root, workdir, signal, deadline);
}

/**
 * The items that pass `keep`, or the ones gathered before the turn was interrupted or the deadline
 * passed. Matching is CPU-bound, so on a large repository with a long pattern it is given a deadline
 * and hands the event loop back between slices: a stop request and the page's other work must not
 * wait for the whole time limit. `stopped` says the list is not the whole one.
 */
export async function filterWithin<T>(items: readonly T[], keep: (item: T) => boolean, options: { signal?: AbortSignal; deadline: number }): Promise<{ kept: T[]; stopped: boolean }> {
  const kept: T[] = [];
  for (let index = 0; index < items.length; index += 1) {
    if ((index & 255) === 0) {
      if (index > 0) await new Promise<void>((resolve) => { setImmediate(resolve); });
      if (options.signal?.aborted || Date.now() > options.deadline) {
        return { kept, stopped: true };
      }
    }
    if (keep(items[index])) kept.push(items[index]);
  }
  return { kept, stopped: false };
}

function runGit(cwd: string, args: string[], maxBuffer: number, workdir: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    let binary: string;
    try {
      binary = resolveTrustedBinary("git", workdir);
    } catch (err) {
      reject(err);
      return;
    }
    execFile(binary, ["-C", path.resolve(cwd), ...args], {
      // The binary is absolute; a cwd inside the workdir cannot influence which
      // program runs. `-C` makes git act on the requested root.
      cwd: process.cwd(),
      env: gitEnvironment(undefined, workdir),
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer,
      windowsHide: true,
      ...(signal ? { signal } : {}),
    }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

async function gitFiles(root: string, workdir: string, signal?: AbortSignal, deadline?: number): Promise<FileListing | null> {
  try {
    const insideWorkTree = await runGit(root, ["rev-parse", "--is-inside-work-tree"], GIT_CHECK_BUFFER, workdir, signal);
    if (insideWorkTree.trim() !== "true") return null;
    // Two listings: `-s` carries the mode for tracked files (120000 is a
    // symlink); `--others` names untracked files without mode metadata, so
    // their dirent type is checked per entry. This avoids a realpath for every
    // ordinary tracked file.
    const tracked = await runGit(root, ["ls-files", "-s", "-z", "--cached"], GIT_MAX_BUFFER, workdir, signal);
    const untracked = await runGit(root, ["ls-files", "-z", "--others", "--exclude-standard"], GIT_MAX_BUFFER, workdir, signal);
    const realRoot = canonical(root) ?? root;
    const files: string[] = [];
    let skippedCredentials = 0;
    let skippedOutside = 0;
    let deadlineHit = false;
    let seen = 0;

    const accept = (relative: string, info: LinkInfo | null): void => {
      if (info?.credential) {
        skippedCredentials += 1;
        return;
      }
      if (info?.outside) {
        skippedOutside += 1;
        return;
      }
      files.push(relative);
    };

    for (const entry of tracked.split("\0")) {
      if (!entry) continue;
      // A repository with a very long index takes time to walk even without touching the disk.
      if (deadline !== undefined && (++seen & 255) === 0 && Date.now() > deadline) {
        deadlineHit = true;
        break;
      }
      const tab = entry.indexOf("\t");
      if (tab < 0) continue;
      const mode = entry.slice(0, tab).split(" ")[0];
      const relative = entry.slice(tab + 1).split(path.sep).join("/");
      if (!relative || isGuardRelative(relative)) continue;
      const absolute = path.join(root, relative);
      if (mode === "120000") {
        accept(relative, linkInfo(absolute, workdir));
      } else if (isCredentialRelative(relative, realRoot)) {
        skippedCredentials += 1;
      } else {
        files.push(relative);
      }
    }

    for (const entry of untracked.split("\0")) {
      if (!entry) continue;
      if (signal?.aborted) throw new Error("the turn was interrupted");
      // One `lstat` per untracked entry is the slow part on a huge repository, so it is given the
      // caller's deadline; what was gathered by then is reported as a truncated listing.
      if (deadline !== undefined && (++seen & 255) === 0 && Date.now() > deadline) {
        deadlineHit = true;
        break;
      }
      const relative = entry.split(path.sep).join("/");
      if (!relative || isGuardRelative(relative)) continue;
      const absolute = path.join(root, relative);
      let stat: fs.Stats;
      try {
        stat = await fs.promises.lstat(absolute);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        accept(relative, linkInfo(absolute, workdir));
      } else if (stat.isFile()) {
        if (isCredentialRelative(relative, realRoot)) skippedCredentials += 1;
        else files.push(relative);
      }
    }
    return { files, gitignore: true, truncated: false, deadlineHit, skippedCredentials, skippedOutside };
  } catch (err) {
    if (signal?.aborted) throw err;
    return null;
  }
}

async function walkFiles(root: string, workdir: string, signal?: AbortSignal, deadline?: number): Promise<FileListing> {
  const files: string[] = [];
  const realRoot = canonical(root) ?? root;
  let truncated = false;
  let deadlineHit = false;
  let skippedCredentials = 0;
  let skippedOutside = 0;
  let seen = 0;
  const walk = async (dir: string, rel: string): Promise<void> => {
    if (signal?.aborted) throw new Error("the turn was interrupted");
    if (files.length >= FALLBACK_MAX_FILES) {
      truncated = true;
      return;
    }
    if (deadline !== undefined && Date.now() > deadline) {
      deadlineHit = true;
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (signal?.aborted) throw new Error("the turn was interrupted");
      // A single huge directory is one long loop; it is given the caller's deadline as well.
      if (deadline !== undefined && (++seen & 255) === 0 && Date.now() > deadline) {
        deadlineHit = true;
        return;
      }
      if (files.length >= FALLBACK_MAX_FILES) {
        truncated = true;
        return;
      }
      // These two are never code the model is searching for, and following them
      // can turn one walk into the whole disk. Nexon's own folders are hidden
      // unless the caller explicitly started inside one.
      if (entry.name === ".git" || entry.name === "node_modules" || isGuardName(entry.name)) continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const childAbs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        // The walk never follows a link; a link to a credential file or to a
        // target outside is still counted so the caller can report it.
        const info = linkInfo(childAbs, workdir);
        if (info.credential) skippedCredentials += 1;
        else if (info.outside) skippedOutside += 1;
        continue;
      }
      if (entry.isDirectory()) {
        await walk(childAbs, childRel);
      } else if (entry.isFile()) {
        if (isCredentialRelative(childRel, realRoot)) {
          skippedCredentials += 1;
          continue;
        }
        files.push(childRel);
      }
    }
  };
  await walk(root, "");
  files.sort();
  return { files, gitignore: false, truncated, deadlineHit, skippedCredentials, skippedOutside };
}

const CASE_INSENSITIVE = process.platform === "win32";
const MAX_GLOB_ALTERNATIVES = 64;
/** The longest glob the file tools accept; see `globMatcher`. */
export const MAX_GLOB_PATTERN_CHARS = 512;

type ClassPart = { from: string; to: string };

type GlobToken =
  | { kind: "literal"; char: string }
  | { kind: "any" }
  | { kind: "star" }
  | { kind: "globstar" }
  | { kind: "globstarDir" }
  | { kind: "class"; negate: boolean; parts: ClassPart[] };

function splitBraceBody(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of body) {
    if (char === "{") depth += 1;
    else if (char === "}") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts;
}

/** Expand `{a,b}` alternatives before matching; a small cap stops a brace bomb. */
function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf("{");
  if (open < 0) return [pattern];
  let depth = 0;
  let close = -1;
  for (let index = open; index < pattern.length; index += 1) {
    if (pattern[index] === "{") depth += 1;
    else if (pattern[index] === "}") {
      depth -= 1;
      if (depth === 0) {
        close = index;
        break;
      }
    }
  }
  if (close < 0) return [pattern];
  const prefix = pattern.slice(0, open);
  const suffix = pattern.slice(close + 1);
  const out: string[] = [];
  for (const option of splitBraceBody(pattern.slice(open + 1, close))) {
    for (const expanded of expandBraces(prefix + option + suffix)) {
      out.push(expanded);
      if (out.length > MAX_GLOB_ALTERNATIVES) {
        throw new Error("glob has too many brace alternatives");
      }
    }
  }
  return out;
}

function classEnd(source: string, start: number): number {
  let index = start;
  if (source[index] === "!" || source[index] === "^") index += 1;
  if (source[index] === "]") index += 1;
  for (; index < source.length; index += 1) {
    if (source[index] === "]") return index;
  }
  return -1;
}

function parseClass(body: string): GlobToken {
  let negate = false;
  let index = 0;
  if (body.startsWith("!") || body.startsWith("^")) {
    negate = true;
    index = 1;
  }
  const parts: ClassPart[] = [];
  for (; index < body.length; index += 1) {
    const from = body[index];
    if (index + 2 < body.length && body[index + 1] === "-") {
      parts.push({ from, to: body[index + 2] });
      index += 2;
    } else {
      parts.push({ from, to: from });
    }
  }
  return { kind: "class", negate, parts };
}

function tokenizeGlob(pattern: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  let index = 0;
  while (index < pattern.length) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        let next = index + 2;
        if (pattern[next] === "/") {
          tokens.push({ kind: "globstarDir" });
          index = next + 1;
        } else {
          tokens.push({ kind: "globstar" });
          index = next;
        }
      } else {
        tokens.push({ kind: "star" });
        index += 1;
      }
      continue;
    }
    if (char === "?") {
      tokens.push({ kind: "any" });
      index += 1;
      continue;
    }
    if (char === "[") {
      const close = classEnd(pattern, index + 1);
      if (close < 0) {
        tokens.push({ kind: "literal", char: "[" });
        index += 1;
      } else {
        tokens.push(parseClass(pattern.slice(index + 1, close)));
        index = close + 1;
      }
      continue;
    }
    tokens.push({ kind: "literal", char });
    index += 1;
  }
  return tokens;
}

function classMatches(token: Extract<GlobToken, { kind: "class" }>, char: string): boolean {
  const inside = token.parts.some((part) => char >= part.from && char <= part.to);
  return token.negate ? !inside : inside;
}

/**
 * A linear glob match. The DP is O(pattern tokens × path length), so a malicious
 * `**a**a…` pattern cannot backtrack exponentially; the characters are only
 * tested once per token. `*` does not cross `/`, while `**` does; a globstar
 * followed by `/` may match no directory, `?` is one non-separator character
 * and `[!abc]` negates.
 */
function globMatchesTokens(tokens: readonly GlobToken[], text: string): boolean {
  let previous = new Array<boolean>(text.length + 1).fill(false);
  previous[0] = true;
  for (const token of tokens) {
    const current = new Array<boolean>(text.length + 1).fill(false);
    if (token.kind === "globstarDir") {
      // Zero directories, or any run of characters that ends at a slash.
      let reachable = false;
      for (let index = 0; index <= text.length; index += 1) {
        if (previous[index]) reachable = true;
        current[index] = previous[index] || (reachable && index > 0 && text[index - 1] === "/");
      }
    } else {
      for (let index = 0; index <= text.length; index += 1) {
        if (token.kind === "star") {
          current[index] = previous[index] || (index > 0 && text[index - 1] !== "/" && current[index - 1]);
        } else if (token.kind === "globstar") {
          current[index] = previous[index] || (index > 0 && current[index - 1]);
        } else if (token.kind === "literal") {
          current[index] = index > 0 && text[index - 1] === token.char && previous[index - 1];
        } else if (token.kind === "any") {
          current[index] = index > 0 && text[index - 1] !== "/" && previous[index - 1];
        } else {
          current[index] = index > 0 && text[index - 1] !== "/"
            && classMatches(token, text[index - 1]) && previous[index - 1];
        }
      }
    }
    previous = current;
  }
  return previous[text.length];
}

/** Whether one `/`-separated relative path matches a glob. */
export function matchesGlob(relative: string, pattern: string): boolean {
  return globMatcher(pattern)(relative);
}

/**
 * Compile one glob once. A pattern without `/` is tested against the file
 * name; every other pattern is tested against the whole `/`-separated path.
 */
export function globMatcher(pattern: string): (relative: string) => boolean {
  // Matching costs pattern tokens × path length for every file, and it runs on the main thread:
  // a pattern long enough to matter is refused rather than allowed to stall every session.
  if (pattern.length > MAX_GLOB_PATTERN_CHARS) {
    throw new Error(`the glob is ${pattern.length} characters, over the ${MAX_GLOB_PATTERN_CHARS}-character limit`);
  }
  const source = pattern.replace(/\\/g, "/");
  const expanded = expandBraces(CASE_INSENSITIVE ? source.toLowerCase() : source);
  const alternatives = expanded.map(tokenizeGlob);
  const basenameOnly = !source.includes("/");
  return (relative: string): boolean => {
    let normalized = relative.split(path.sep).join("/");
    if (basenameOnly) normalized = path.posix.basename(normalized);
    const target = CASE_INSENSITIVE ? normalized.toLowerCase() : normalized;
    return alternatives.some((tokens) => globMatchesTokens(tokens, target));
  };
}

/** Normalize a path for the in-process write queue: the real file, case-folded on Windows. */
export function lockKey(absolute: string): string {
  let resolved = path.resolve(absolute);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    try {
      resolved = path.join(fs.realpathSync.native(path.dirname(resolved)), path.basename(resolved));
    } catch {
      // Keep the resolved spelling; the path may not exist yet.
    }
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const writeQueues = new Map<string, Promise<void>>();

/**
 * Serialize writes to one path inside this process. The service runs several
 * sessions in one process, so two turns can otherwise read-modify-write the
 * same file and lose one change.
 */
export async function withFileLock<T>(absolute: string, run: () => Promise<T>): Promise<T> {
  const key = lockKey(absolute);
  const previous = writeQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  // The tail of the chain never rejects: one failed write must not poison the
  // queue for the next writer.
  const tail = previous.then(() => current);
  writeQueues.set(key, tail);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (writeQueues.get(key) === tail) writeQueues.delete(key);
  }
}
