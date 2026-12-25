/**
 * `grep`: search file contents inside the workdir.
 *
 * Files come from `git ls-files` when the search root is in a work tree, so
 * `.gitignore` applies; otherwise a bounded walk runs and the result says the
 * ignore rules were not applied. Binary files, files over 2 MB and credential
 * files are skipped, and the skipped credential count is reported. Output is
 * `path:line: text` for a match and `path-line- text` for a context line, and
 * the whole result is capped at 60 KB.
 *
 * When the session has native search enabled and a native engine is available,
 * ripgrep finds the matching line numbers and the same bounded rendering and
 * security checks run here; when it is missing or cannot express the call the
 * built-in matcher below runs instead.
 */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { Worker } from "node:worker_threads";

import {
  cleanControls,
  displayPath,
  errorText,
  FALLBACK_MAX_FILES,
  filterWithin,
  globMatcher,
  linkInfo,
  listFiles,
  resolvePath,
  type FileListing,
  type ResolvedPath,
} from "./paths.js";
import { bfsFiles, resolveBfs, resolveRipgrep } from "./native-search.js";

export const DEFAULT_GREP_LIMIT = 100;
export const MAX_GREP_LIMIT = 1000;
export const MAX_GREP_CONTEXT = 10;
export const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_GREP_OUTPUT_BYTES = 60 * 1024;
export const DEFAULT_GREP_REGEX_TIMEOUT_MS = 10_000;
export const DEFAULT_GREP_TOTAL_TIMEOUT_MS = 60_000;
/** At most this many grep calls may have a live regex worker; the rest queue. */
const MAX_ACTIVE_REGEX_WORKERS = 4;
/** How much native search output may be buffered before falling back to the built-in scan. */
const MAX_NATIVE_OUTPUT_BYTES = 64 * 1024 * 1024;
const NATIVE_BATCH_CHARS = process.platform === "win32" ? 20_000 : 120_000;

/**
 * Regex matching runs in a worker thread. A model-supplied pattern can backtrack
 * catastrophically, and a blocked main thread would take every session in the
 * process with it. The worker is terminated when the main thread's timer fires;
 * `literal` searches never use it.
 */
const REGEX_WORKER_SOURCE = `
(async () => {
  const { parentPort } = await import("node:worker_threads");
  let compiled = null;
  let compiledFor = "";
  parentPort.on("message", (message) => {
    try {
      const key = (message.ignoreCase ? "i:" : "s:") + message.pattern;
      if (compiledFor !== key) {
        compiled = new RegExp(message.pattern, message.ignoreCase ? "i" : "");
        compiledFor = key;
      }
      const rows = Array.isArray(message.lines) ? message.lines : [];
      const matches = [];
      for (let index = 0; index < rows.length; index += 1) {
        if (compiled.test(rows[index])) matches.push(index);
      }
      parentPort.postMessage({ id: message.id, matches });
    } catch (err) {
      parentPort.postMessage({ id: message.id, error: err && err.message ? err.message : String(err) });
    }
  });
})();
`;

class GrepTimeoutError extends Error {}
class GrepAbortError extends Error {}

let activeRegexWorkers = 0;
const regexWaiters: Array<() => void> = [];

function releaseRegexSlot(): void {
  activeRegexWorkers -= 1;
  const next = regexWaiters.shift();
  if (next) {
    activeRegexWorkers += 1;
    next();
  }
}

async function acquireRegexSlot(signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) throw new GrepAbortError();
  if (activeRegexWorkers < MAX_ACTIVE_REGEX_WORKERS) {
    activeRegexWorkers += 1;
    return releaseRegexSlot;
  }
  return await new Promise<() => void>((resolve, reject) => {
    const waiter = (): void => {
      signal?.removeEventListener("abort", onAbort);
      resolve(releaseRegexSlot);
    };
    const onAbort = (): void => {
      signal?.removeEventListener("abort", onAbort);
      const at = regexWaiters.indexOf(waiter);
      if (at >= 0) regexWaiters.splice(at, 1);
      reject(new GrepAbortError());
    };
    regexWaiters.push(waiter);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface WorkerReply {
  id?: number;
  matches?: unknown;
  error?: unknown;
}

/** One regex worker per grep call; each file's lines are matched inside it. */
class RegexWorker {
  private worker: Worker | null = null;
  private nextId = 0;

  constructor(
    private readonly pattern: string,
    private readonly ignoreCase: boolean,
    private readonly timeoutMs: number,
  ) {}

  private ensure(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(REGEX_WORKER_SOURCE, { eval: true });
    this.worker = worker;
    return worker;
  }

  async match(lines: string[], signal?: AbortSignal): Promise<number[]> {
    const worker = this.ensure();
    const id = this.nextId++;
    return await new Promise<number[]>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | null = null;

      function cleanup(): void {
        if (timer) clearTimeout(timer);
        worker.off("message", onMessage);
        worker.off("error", onError);
        worker.off("exit", onExit);
        if (onAbort) signal?.removeEventListener("abort", onAbort);
      }

      function settle(fn: () => void): void {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      }

      function onMessage(message: WorkerReply): void {
        if (!message || message.id !== id) return;
        if (typeof message.error === "string") {
          settle(() => reject(new Error(message.error as string)));
          return;
        }
        const matches = Array.isArray(message.matches)
          ? message.matches.filter((value): value is number => typeof value === "number")
          : [];
        settle(() => resolve(matches));
      }

      function onError(err: Error): void {
        settle(() => reject(err));
      }

      function onExit(code: number): void {
        settle(() => reject(new Error(`the regex worker exited with code ${code}`)));
      }

      onAbort = () => {
        settle(() => reject(new GrepAbortError()));
        this.close();
      };

      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        this.close();
        reject(new GrepTimeoutError(`search timed out after ${this.timeoutMs / 1000}s`));
      }, this.timeoutMs);

      worker.on("message", onMessage);
      worker.once("error", onError);
      worker.once("exit", onExit);
      const abortHandler = onAbort;
      if (signal) {
        if (signal.aborted) {
          abortHandler();
          return;
        }
        signal.addEventListener("abort", abortHandler, { once: true });
      }
      try {
        worker.postMessage({ id, pattern: this.pattern, ignoreCase: this.ignoreCase, lines });
      } catch (err) {
        settle(() => reject(err instanceof Error ? err : new Error(String(err))));
      }
    });
  }

  close(): void {
    const worker = this.worker;
    this.worker = null;
    if (worker) void worker.terminate().catch(() => undefined);
  }
}

export const GREP_TOOL = {
  type: "function",
  function: {
    name: "grep",
    description:
      "Search file contents inside the working directory and return matching lines as path:line: text. "
      + "pattern is a JavaScript regular expression by default (an invalid pattern is an error); set literal=true to search a plain substring. "
      + "path defaults to the working directory and may be a file or a directory. glob filters files (for example *.ts or src/**/*.ts). "
      + `context adds up to ${MAX_GREP_CONTEXT} lines around each match (marked with -). limit defaults to ${DEFAULT_GREP_LIMIT} matches and is capped at ${MAX_GREP_LIMIT}. `
      + "When a result stops at a limit the note says how to continue; there is no offset parameter to resume matches. "
      + "Files are taken from git when possible, so .gitignore applies; otherwise a bounded walk is used and the result says so. "
      + "Regex matching runs in a worker: one match is stopped after 10 seconds and the whole search after 60 seconds; use literal: true or a simpler pattern if it times out. "
      + "Binary files, files over 2 MB and credential files are skipped, including links that resolve to one; links pointing outside are skipped too, and the counts are reported. "
      + `Output is capped at ${MAX_GREP_OUTPUT_BYTES / 1024} KB. Paths are relative to the working directory; an absolute path is accepted only inside an added directory or for a saved tool output, and paths containing .. are refused.`,
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "The regular expression (or literal substring) to search for." },
        path: { type: "string", description: "A file or directory to search, relative to the working directory (default .)." },
        glob: { type: "string", description: "Only search files whose path matches this glob (for example *.ts)." },
        ignoreCase: { type: "boolean", description: "Match case-insensitively (default false)." },
        literal: { type: "boolean", description: "Treat pattern as a plain substring instead of a regular expression (default false)." },
        context: {
          type: "integer",
          description: `Lines of context around each match, 0 to ${MAX_GREP_CONTEXT} (default 0).`,
        },
        limit: {
          type: "integer",
          description: `Maximum matching lines to return (default ${DEFAULT_GREP_LIMIT}, at most ${MAX_GREP_LIMIT}).`,
        },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
};

export interface GrepOptions {
  workdir: string;
  /** Extra writable directories: absolute paths inside them are accepted too. */
  extraDirs?: string[];
  /** Read-only roots (the session's saved tool outputs): absolute paths inside them are accepted. */
  readonlyDirs?: string[];
  /** Use a native search engine when one is available; false keeps the built-in implementation. */
  nativeSearch?: boolean;
  /** Test seam: runs after the native engine returns and before matched files are read here. */
  nativeAfterScan?: () => void | Promise<void>;
  /** Test seam: how long one regex match may run before its worker is terminated (default 10s). */
  regexTimeoutMs?: number;
  /** Test seam: how long the whole search may run before partial results are returned (default 60s). */
  overallTimeoutMs?: number;
  /** The turn's abort signal: stops the file walk and terminates a running worker. */
  signal?: AbortSignal;
}

export interface GrepOutcome {
  ok: boolean;
  text: string;
}

interface GrepArgs {
  pattern: string;
  path: string;
  glob: string;
  ignoreCase: boolean;
  literal: boolean;
  context: number;
  limit: number;
}

interface SearchFile {
  absolute: string;
  display: string;
}

interface Group {
  start: number;
  end: number;
  matches: Set<number>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function integerInRange(raw: unknown, fallback: number, min: number, max: number): number {
  const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(min, Math.floor(value)), max);
}

function parseArgs(raw: unknown): GrepArgs | string {
  const args = asRecord(raw);
  if (typeof args.pattern !== "string" || args.pattern === "") {
    return 'a non-empty string "pattern" is required.';
  }
  const pathValue = typeof args.path === "string" && args.path.trim() ? args.path : ".";
  const glob = typeof args.glob === "string" ? args.glob.trim() : "";
  if (glob) {
    try {
      globMatcher(glob);
    } catch {
      return `the glob ${JSON.stringify(glob)} is not a valid pattern.`;
    }
  }
  return {
    pattern: args.pattern,
    path: pathValue,
    glob,
    ignoreCase: args.ignoreCase === true,
    literal: args.literal === true,
    context: integerInRange(args.context, 0, 0, MAX_GREP_CONTEXT),
    limit: integerInRange(args.limit, DEFAULT_GREP_LIMIT, 1, MAX_GREP_LIMIT),
  };
}

function literalMatches(line: string, pattern: string, ignoreCase: boolean): boolean {
  return ignoreCase
    ? line.toLowerCase().includes(pattern.toLowerCase())
    : line.includes(pattern);
}

function clipToBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let out = "";
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > maxBytes) break;
    out += char;
    bytes += size;
  }
  return out;
}

function clipLine(line: string, maxBytes: number): string {
  return clipToBytes(line, maxBytes);
}

interface GrepListing {
  files: SearchFile[];
  /** The directory a file's real path must stay inside. */
  boundary: string;
  gitignore: boolean;
  listingTruncated: boolean;
  skippedCredential: number;
  skippedOutside: number;
  overallHit: boolean;
}

type GrepSetupResult =
  | { ok: true; setup: GrepListing }
  | { ok: false; text: string; aborted?: boolean };

/**
 * Resolve the search root and list the candidate files with every policy filter applied. Both the
 * native and built-in engines start from this list, so they see the same files in the same order.
 */
async function collectSearchFiles(
  args: GrepArgs,
  options: GrepOptions,
  deadline: number,
  bfsBinary: string | null,
): Promise<GrepSetupResult> {
  const signal = options.signal;
  const root: ResolvedPath = resolvePath(options.workdir, args.path, options.extraDirs, options.readonlyDirs);
  const relToWorkdir = path.relative(path.resolve(options.workdir), root.absolute);
  const inWorkdir = relToWorkdir === "" || (!relToWorkdir.startsWith("..") && !path.isAbsolute(relToWorkdir));
  const boundary = inWorkdir ? options.workdir : root.absolute;
  const showFile = (absolutePath: string): string => (inWorkdir
    ? displayPath(options.workdir, absolutePath)
    : `${root.relative.replace(/\/+$/, "")}/${path.relative(root.absolute, absolutePath).split(path.sep).join("/")}`);
  let files: SearchFile[];
  let gitignore = true;
  let listingTruncated = false;
  let skippedCredential = 0;
  let skippedOutside = 0;
  let overallHit = false;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(root.absolute);
  } catch {
    return { ok: false, text: `[grep] ${root.relative}: no such file or directory.` };
  }

  if (stat.isFile()) {
    const info = linkInfo(root.absolute, boundary);
    if (info.credential) {
      skippedCredential = 1;
      files = [];
    } else if (info.outside) {
      skippedOutside = 1;
      files = [];
    } else if (args.glob && !globMatcher(args.glob)(root.relative)) {
      files = [];
    } else {
      files = [{ absolute: root.absolute, display: root.relative }];
    }
  } else if (stat.isDirectory()) {
    const nativeWalk = bfsBinary
      ? (listedRoot: string, listedWorkdir: string, walkSignal: AbortSignal | undefined, walkDeadline: number | undefined): Promise<FileListing | null> =>
        bfsFiles(listedRoot, listedWorkdir, bfsBinary, {
          signal: walkSignal,
          deadline: walkDeadline ?? deadline,
          maxFiles: FALLBACK_MAX_FILES,
        })
      : undefined;
    const listing = await listFiles(root.absolute, boundary, signal, deadline, nativeWalk);
    if (signal?.aborted) return { ok: false, text: "[grep] the turn was interrupted.", aborted: true };
    gitignore = listing.gitignore;
    listingTruncated = listing.truncated;
    // A listing that stopped because the overall limit passed is a partial result for that reason.
    if (listing.deadlineHit) overallHit = true;
    skippedCredential = listing.skippedCredentials;
    skippedOutside = listing.skippedOutside;
    const matchesGlob = args.glob ? globMatcher(args.glob) : null;
    // Matching a long pattern against every path is synchronous work on the main thread, so it
    // shares the overall limit; what it gathered by then is searched and reported as partial.
    const filtered = await filterWithin(listing.files, (relative) => !matchesGlob || matchesGlob(relative), { signal, deadline });
    if (signal?.aborted) return { ok: false, text: "[grep] the turn was interrupted.", aborted: true };
    if (filtered.stopped) {
      overallHit = true;
    }
    files = filtered.kept.map((relative) => ({
      absolute: path.join(root.absolute, relative),
      display: showFile(path.join(root.absolute, relative)),
    }));
  } else {
    return { ok: false, text: `[grep] ${root.relative}: not a regular file or directory.` };
  }
  return {
    ok: true,
    setup: { files, boundary, gitignore, listingTruncated, skippedCredential, skippedOutside, overallHit },
  };
}

interface GrepState {
  lines: string[];
  outputBytes: number;
  outputTruncated: boolean;
  matches: number;
  limitHit: boolean;
  skippedBinary: number;
  skippedLarge: number;
  overallHit: boolean;
}

function newGrepState(overallHit: boolean): GrepState {
  return {
    lines: [],
    outputBytes: 0,
    outputTruncated: false,
    matches: 0,
    limitHit: false,
    skippedBinary: 0,
    skippedLarge: 0,
    overallHit,
  };
}

function pushGrepLine(state: GrepState, line: string): boolean {
  const bytes = Buffer.byteLength(line, "utf8") + (state.lines.length ? 1 : 0);
  if (state.outputBytes + bytes > MAX_GREP_OUTPUT_BYTES) {
    if (state.lines.length === 0) {
      state.lines.push(clipLine(line, MAX_GREP_OUTPUT_BYTES));
      state.outputBytes = MAX_GREP_OUTPUT_BYTES;
    }
    state.outputTruncated = true;
    return false;
  }
  state.lines.push(line);
  state.outputBytes += bytes;
  return true;
}

/** Render the matched line indexes of one file as grouped ranges into the shared result state. */
function appendMatches(
  state: GrepState,
  args: GrepArgs,
  displayName: string,
  rows: string[],
  matched: number[],
  deadline: number,
): void {
  const groups: Group[] = [];
  for (const index of matched) {
    if (state.matches >= args.limit) {
      state.limitHit = true;
      break;
    }
    if (Date.now() > deadline) {
      state.overallHit = true;
      break;
    }
    state.matches += 1;
    const start = Math.max(0, index - args.context);
    const end = Math.min(rows.length - 1, index + args.context);
    const last = groups[groups.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
      last.matches.add(index);
    } else {
      groups.push({ start, end, matches: new Set([index]) });
    }
  }

  const display = cleanControls(displayName);
  for (const group of groups) {
    if (state.lines.length) pushGrepLine(state, "");
    for (let index = group.start; index <= group.end; index += 1) {
      const row = cleanControls(rows[index]);
      const text = group.matches.has(index)
        ? `${display}:${index + 1}: ${row}`
        : `${display}-${index + 1}- ${row}`;
      if (!pushGrepLine(state, text)) break;
    }
    if (state.outputTruncated) break;
  }
}

function finishGrep(
  args: GrepArgs,
  setup: GrepListing,
  state: GrepState,
  options: GrepOptions,
  overallTimeoutMs: number,
): GrepOutcome {
  const notes: string[] = [];
  if (state.limitHit) notes.push(`[grep] stopped at the ${args.limit}-match limit; this tool has no offset to resume matches, so narrow the pattern or path, or raise limit (max ${MAX_GREP_LIMIT}).`);
  if (state.overallHit) notes.push(`[grep] stopped at the ${overallTimeoutMs / 1000}-second overall limit; the results above are partial. Narrow the pattern or path to see the rest.`);
  if (state.outputTruncated) notes.push(`[grep] output stopped at the ${MAX_GREP_OUTPUT_BYTES / 1024} KB limit; this tool has no offset to resume matches, so narrow the pattern or path, or use context: 0 to see more.`);
  if (setup.skippedCredential) notes.push(`[grep] skipped ${setup.skippedCredential} credential file(s).`);
  if (setup.skippedOutside) notes.push(`[grep] skipped ${setup.skippedOutside} link(s) pointing outside the working directory.`);
  if (state.skippedBinary) notes.push(`[grep] skipped ${state.skippedBinary} binary file(s).`);
  if (state.skippedLarge) notes.push(`[grep] skipped ${state.skippedLarge} file(s) over 2 MB.`);
  if (!setup.gitignore) notes.push("[grep] not filtered by .gitignore / 未按 .gitignore 过滤 (git is unavailable or this is not a repository).");
  if (setup.listingTruncated) notes.push("[grep] the file walk stopped at its file limit.");

  if (state.lines.length === 0) {
    const head = `[grep] no matches for ${JSON.stringify(args.pattern)}.`;
    return { ok: true, text: [head, ...notes].join("\n") };
  }
  let text = [...state.lines, ...notes].join("\n");
  // The line budget leaves room for notes, but a pathological line can still
  // put the joined text over the total. Reserve the note and cut on a
  // character boundary, never through a UTF-8 sequence.
  if (Buffer.byteLength(text, "utf8") > MAX_GREP_OUTPUT_BYTES) {
    const note = `\n[grep] output stopped at the ${MAX_GREP_OUTPUT_BYTES / 1024} KB limit; this tool has no offset to resume matches, so narrow the pattern or path to see more.`;
    text = clipToBytes(text, MAX_GREP_OUTPUT_BYTES - Buffer.byteLength(note, "utf8")) + note;
  }
  return { ok: true, text };
}

function pathKey(absolute: string): string {
  const resolved = path.resolve(absolute);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Whether a regular expression has the same meaning in JavaScript and ripgrep's Rust regex.
 * Escaped ASCII letters/digits differ (`\d`/`\w`/`\b` are Unicode in Rust, `\A`/`\z`/`\p` do not
 * exist in JS, `\u`/`\1` are JS-only), POSIX classes `[[:digit:]]` and set operators inside a
 * class are Rust-only, and group flags such as `(?:` are left to the matcher. Anything else falls
 * back to the built-in engine instead of silently changing the result.
 */
function nativeRegexCompatible(pattern: string): boolean {
  if (/\\[A-Za-z0-9]/.test(pattern)) return false;
  if (pattern.includes("(?") || pattern.includes("[:") || pattern.includes("[[")) return false;
  if (/\[[^\]]*(?:&&|~~|--)/.test(pattern)) return false;
  return true;
}

interface NativeScanResult {
  matches: Map<string, number[]>;
  skippedBinary: number;
  overallHit: boolean;
  aborted: boolean;
  fallback: boolean;
}

/**
 * Run ripgrep over the already-vetted files in order and collect matching line numbers. The
 * engine only answers which lines match; reading, security checks, grouping and the output cap
 * stay in this module, so both engines produce the same result shape.
 */
function scanWithRipgrep(
  binary: string,
  args: GrepArgs,
  files: SearchFile[],
  deadline: number,
  signal: AbortSignal | undefined,
): Promise<NativeScanResult> {
  return new Promise((resolve) => {
    const matches = new Map<string, number[]>();
    const binaryKeys = new Set<string>();
    let skippedBinary = 0;
    let committed = 0;
    let overallHit = false;
    let aborted = false;
    let fallback = false;
    let killedForLimit = false;
    let outputBytes = 0;

    const paths: Array<{ key: string; absolute: string }> = files.map((file) => ({
      key: pathKey(file.absolute),
      absolute: path.resolve(file.absolute),
    }));
    const batches: string[][] = [];
    let batch: string[] = [];
    let batchChars = 0;
    for (const entry of paths) {
      const cost = entry.absolute.length + 3;
      if (batch.length > 0 && batchChars + cost > NATIVE_BATCH_CHARS) {
        batches.push(batch);
        batch = [];
        batchChars = 0;
      }
      batch.push(entry.absolute);
      batchChars += cost;
    }
    if (batch.length > 0) batches.push(batch);

    let batchIndex = 0;
    let child: ReturnType<typeof spawn> | null = null;
    let abortedListener: (() => void) | null = null;

    const cleanupListener = (): void => {
      if (signal && abortedListener) signal.removeEventListener("abort", abortedListener);
      abortedListener = null;
    };

    const runBatch = (): void => {
      if (batchIndex >= batches.length || fallback || aborted || killedForLimit) {
        cleanupListener();
        resolve({ matches, skippedBinary, overallHit, aborted, fallback });
        return;
      }
      if (signal?.aborted) {
        aborted = true;
        cleanupListener();
        resolve({ matches, skippedBinary, overallHit, aborted, fallback });
        return;
      }
      if (Date.now() > deadline) {
        overallHit = true;
        cleanupListener();
        resolve({ matches, skippedBinary, overallHit, aborted, fallback });
        return;
      }
      const batchPaths = batches[batchIndex];
      batchIndex += 1;
      const rgArgs = [
        "--json", "--no-config", "--no-ignore", "--hidden", "--line-number", "--with-filename",
        "--color", "never", "--no-messages", "--crlf", "-j", "1",
        "--max-count", String(args.limit + 1),
        ...(args.ignoreCase ? ["-i"] : []),
        ...(args.literal ? ["-F"] : []),
        "-e", args.pattern, "--", ...batchPaths,
      ];
      let pendingKey: string | null = null;
      let pendingLines: number[] = [];
      let pendingBuffer: Buffer = Buffer.alloc(0);
      let stderr = "";
      let killedByUs = false;
      let timedOut = false;
      let exited = false;

      const flushPending = (): void => {
        if (pendingKey === null) return;
        if (!binaryKeys.has(pendingKey) && pendingLines.length > 0) {
          matches.set(pendingKey, pendingLines);
          committed += pendingLines.length;
          if (committed > args.limit) killedForLimit = true;
        }
        pendingKey = null;
        pendingLines = [];
      };

      const kill = (): void => {
        killedByUs = true;
        try {
          child?.kill();
        } catch {
          // Already gone.
        }
        // A process that ignores SIGTERM on a slow filesystem is still ended; the timer does not
        // hold the turn open.
        const force = setTimeout(() => {
          try {
            child?.kill("SIGKILL");
          } catch {
            // Already gone.
          }
        }, 500);
        force.unref?.();
      };

      const handleLine = (line: string): void => {
        if (!line) return;
        let record: { type?: unknown; data?: Record<string, unknown> };
        try {
          record = JSON.parse(line) as { type?: unknown; data?: Record<string, unknown> };
        } catch {
          return;
        }
        const data = record.data ?? {};
        const type = record.type;
        if (type === "summary") return;
        const pathValue = data.path && typeof data.path === "object"
          ? (data.path as { text?: unknown }).text
          : undefined;
        if (typeof pathValue !== "string") return;
        const key = pathKey(pathValue);
        if (type === "begin") {
          if (pendingKey !== null && pendingKey !== key) flushPending();
          pendingKey = key;
          pendingLines = [];
          return;
        }
        if (type === "match") {
          if (pendingKey !== key) {
            if (pendingKey !== null) flushPending();
            pendingKey = key;
            pendingLines = [];
          }
          if (typeof data.line_number === "number" && Number.isFinite(data.line_number)) {
            pendingLines.push(Math.max(0, Math.floor(data.line_number) - 1));
          }
          return;
        }
        if (type === "end") {
          const binaryOffset = data.binary_offset;
          if (binaryOffset !== null && binaryOffset !== undefined) {
            if (!binaryKeys.has(key)) {
              binaryKeys.add(key);
              skippedBinary += 1;
            }
            if (pendingKey === key) {
              pendingKey = null;
              pendingLines = [];
            }
          } else if (pendingKey === key) {
            flushPending();
          }
          if (killedForLimit) kill();
        }
      };

      const onData = (chunk: Buffer): void => {
        outputBytes += chunk.length;
        if (outputBytes > MAX_NATIVE_OUTPUT_BYTES) {
          fallback = true;
          kill();
          return;
        }
        pendingBuffer = pendingBuffer.length === 0 ? chunk : Buffer.concat([pendingBuffer, chunk]);
        let at: number;
        while ((at = pendingBuffer.indexOf(10)) >= 0 && !fallback && !killedForLimit) {
          handleLine(pendingBuffer.subarray(0, at).toString("utf8"));
          pendingBuffer = pendingBuffer.subarray(at + 1);
        }
        if (pendingBuffer.length > MAX_NATIVE_OUTPUT_BYTES) {
          fallback = true;
          kill();
        }
      };

      let timer: NodeJS.Timeout | null = null;
      try {
        child = spawn(binary, rgArgs, {
          cwd: process.cwd(),
          env: { ...process.env, RIPGREP_CONFIG_PATH: "" },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch {
        fallback = true;
        cleanupListener();
        resolve({ matches, skippedBinary, overallHit, aborted, fallback });
        return;
      }
      child.stdout?.on("data", onData);
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length < 16_000) stderr += chunk.toString("utf8");
      });
      abortedListener = (): void => {
        aborted = true;
        kill();
      };
      if (signal) {
        if (signal.aborted) abortedListener();
        else signal.addEventListener("abort", abortedListener, { once: true });
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        overallHit = true;
        timedOut = true;
        kill();
      } else {
        timer = setTimeout(() => {
          overallHit = true;
          timedOut = true;
          kill();
        }, Math.max(1, Math.min(remaining, 2_000_000_000)));
      }
      const checkChild = child;
      const onError = (): void => {
        if (exited) return;
        exited = true;
        if (timer) clearTimeout(timer);
        fallback = true;
        cleanupListener();
        resolve({ matches, skippedBinary, overallHit, aborted, fallback });
      };
      child.once("error", onError);
      child.once("close", (code) => {
        if (exited) return;
        exited = true;
        if (timer) clearTimeout(timer);
        cleanupListener();
        // A complete trailing line is still usable (rg always ends with a newline).
        if (pendingBuffer.length > 0 && !fallback) handleLine(pendingBuffer.toString("utf8"));
        if (!killedByUs && !timedOut && !aborted) {
          if (code !== 0 && code !== 1 && committed === 0) {
            // A pattern the engine cannot compile (or another startup failure): run the built-in
            // matcher instead of returning nothing. A killed child is not a fallback trigger.
            fallback = true;
            cleanupListener();
            resolve({ matches, skippedBinary, overallHit, aborted, fallback });
            return;
          }
        }
        // Strip the trailing newline of a killed-but-complete line; JSON.parse ignores whitespace.
        flushPending();
        if (aborted) {
          cleanupListener();
          resolve({ matches, skippedBinary, overallHit, aborted, fallback });
          return;
        }
        if (killedForLimit || fallback || timedOut) {
          cleanupListener();
          resolve({ matches, skippedBinary, overallHit, aborted, fallback });
          return;
        }
        void checkChild;
        void stderr;
        runBatch();
      });
    };

    runBatch();
  });
}

/** Try the native engine; null means the caller should run the built-in implementation. */
async function tryNativeGrep(
  binary: string,
  args: GrepArgs,
  options: GrepOptions,
  deadline: number,
  overallTimeoutMs: number,
): Promise<GrepOutcome | null> {
  const signal = options.signal;
  const bfsBinary = resolveBfs(options.workdir);
  let setupResult: GrepSetupResult;
  try {
    setupResult = await collectSearchFiles(args, options, deadline, bfsBinary);
  } catch (err) {
    if (err instanceof GrepAbortError || signal?.aborted) return { ok: false, text: "[grep] the turn was interrupted." };
    throw err;
  }
  if (!setupResult.ok) {
    return { ok: false, text: setupResult.text };
  }
  const setup = setupResult.setup;
  const state = newGrepState(setup.overallHit);
  const safe: SearchFile[] = [];
  for (const file of setup.files) {
    if (signal?.aborted) return { ok: false, text: "[grep] the turn was interrupted." };
    if (Date.now() > deadline) {
      state.overallHit = true;
      break;
    }
    // The same re-check the built-in loop makes: a tracked file swapped for a link since the
    // listing must not be searched through it.
    const info = linkInfo(file.absolute, setup.boundary);
    if (info.credential || info.outside) {
      if (info.credential) setup.skippedCredential += 1;
      else setup.skippedOutside += 1;
      continue;
    }
    let fileStat: fs.Stats;
    try {
      fileStat = await fs.promises.stat(file.absolute);
    } catch {
      continue;
    }
    if (!fileStat.isFile()) continue;
    if (fileStat.size > MAX_GREP_FILE_BYTES) {
      state.skippedLarge += 1;
      continue;
    }
    safe.push(file);
  }
  if (signal?.aborted) return { ok: false, text: "[grep] the turn was interrupted." };

  let scan: NativeScanResult = { matches: new Map(), skippedBinary: 0, overallHit: false, aborted: false, fallback: false };
  if (!state.overallHit && safe.length > 0) {
    scan = await scanWithRipgrep(binary, args, safe, deadline, signal);
  }
  if (scan.aborted || signal?.aborted) return { ok: false, text: "[grep] the turn was interrupted." };
  if (scan.fallback) return null;
  state.skippedBinary += scan.skippedBinary;
  if (scan.overallHit) state.overallHit = true;
  if (options.nativeAfterScan) await options.nativeAfterScan();

  for (const file of safe) {
    if (signal?.aborted) return { ok: false, text: "[grep] the turn was interrupted." };
    if (Date.now() > deadline) {
      state.overallHit = true;
      break;
    }
    const matched = scan.matches.get(pathKey(file.absolute));
    if (!matched || matched.length === 0) continue;
    // The engine only returned line numbers; the file is opened here, so a path swapped for a
    // credential or outside link since the listing is refused at this read, as in the built-in path.
    const info = linkInfo(file.absolute, setup.boundary);
    if (info.credential || info.outside) {
      if (info.credential) setup.skippedCredential += 1;
      else setup.skippedOutside += 1;
      continue;
    }
    let buffer: Buffer;
    try {
      buffer = await fs.promises.readFile(file.absolute);
    } catch {
      continue;
    }
    if (buffer.includes(0) || !isUtf8(buffer)) {
      // The engine may have counted this file's matches toward its limit before the built-in
      // UTF-8/binary check sees it, so a native result is untrustworthy: rerun the whole search
      // with the built-in matcher instead of dropping a file later results depend on.
      return null;
    }
    const content = buffer.toString("utf8");
    const rows = content.split("\n").map((row) => (row.endsWith("\r") ? row.slice(0, -1) : row));
    const seen = new Set<number>();
    const indexes: number[] = [];
    for (const index of matched) {
      if (index < 0 || index >= rows.length || seen.has(index)) continue;
      seen.add(index);
      indexes.push(index);
    }
    indexes.sort((a, b) => a - b);
    appendMatches(state, args, file.display, rows, indexes, deadline);
    if (state.outputTruncated || state.limitHit || state.overallHit) break;
  }
  return finishGrep(args, setup, state, options, overallTimeoutMs);
}

async function runGrepNode(
  args: GrepArgs,
  options: GrepOptions,
  regexTimeoutMs: number,
  overallTimeoutMs: number,
  deadline: number,
): Promise<GrepOutcome> {
  const signal = options.signal;
  let releaseSlot: (() => void) | null = null;
  let regexWorker: RegexWorker | null = null;
  if (!args.literal) {
    try {
      releaseSlot = await acquireRegexSlot(signal);
    } catch (err) {
      if (err instanceof GrepAbortError) {
        return { ok: false, text: "[grep] the turn was interrupted." };
      }
      return { ok: false, text: `[grep] ${errorText(err)}` };
    }
    regexWorker = new RegexWorker(args.pattern, args.ignoreCase, regexTimeoutMs);
  }

  try {
    if (signal?.aborted) {
      return { ok: false, text: "[grep] the turn was interrupted." };
    }
    const bfsBinary = options.nativeSearch === true ? resolveBfs(options.workdir) : null;
    const setupResult = await collectSearchFiles(args, options, deadline, bfsBinary);
    if (!setupResult.ok) {
      return { ok: false, text: setupResult.text };
    }
    const setup = setupResult.setup;
    const state = newGrepState(setup.overallHit);

    for (const file of setup.files) {
      if (signal?.aborted) {
        return { ok: false, text: "[grep] the turn was interrupted." };
      }
      if (Date.now() > deadline) {
        state.overallHit = true;
        break;
      }
      // What the listing says about a tracked file is the index's mode from when it was added:
      // one swapped for a symlink since, or a folder swapped for a junction, still lists as an
      // ordinary file. The real path is what gets read, so it is checked again here.
      const info = linkInfo(file.absolute, setup.boundary);
      if (info.credential || info.outside) {
        if (info.credential) setup.skippedCredential += 1;
        else setup.skippedOutside += 1;
        continue;
      }
      let fileStat: fs.Stats;
      try {
        fileStat = await fs.promises.stat(file.absolute);
      } catch {
        continue;
      }
      if (!fileStat.isFile()) continue;
      if (fileStat.size > MAX_GREP_FILE_BYTES) {
        state.skippedLarge += 1;
        continue;
      }
      let buffer: Buffer;
      try {
        buffer = await fs.promises.readFile(file.absolute);
      } catch {
        continue;
      }
      if (buffer.includes(0) || !isUtf8(buffer)) {
        state.skippedBinary += 1;
        continue;
      }
      const content = buffer.toString("utf8");
      const rows = content.split("\n").map((row) => (row.endsWith("\r") ? row.slice(0, -1) : row));
      let matched: number[];
      if (args.literal) {
        matched = [];
        for (let index = 0; index < rows.length; index += 1) {
          if (signal?.aborted) return { ok: false, text: "[grep] the turn was interrupted." };
          if (Date.now() > deadline) {
            state.overallHit = true;
            break;
          }
          if (literalMatches(rows[index], args.pattern, args.ignoreCase)) matched.push(index);
        }
      } else {
        matched = await regexWorker!.match(rows, signal);
      }
      if (signal?.aborted) return { ok: false, text: "[grep] the turn was interrupted." };
      if (Date.now() > deadline) state.overallHit = true;
      appendMatches(state, args, file.display, rows, matched, deadline);
      if (state.outputTruncated || state.limitHit || state.overallHit) break;
    }
    return finishGrep(args, setup, state, options, overallTimeoutMs);
  } catch (err) {
    if (err instanceof GrepAbortError || signal?.aborted) {
      return { ok: false, text: "[grep] the turn was interrupted." };
    }
    if (err instanceof GrepTimeoutError) {
      return {
        ok: false,
        text: `[grep] 搜索超时 / search timed out after ${regexTimeoutMs / 1000}s; `
          + "the pattern may backtrack catastrophically. Use literal: true or a simpler pattern.",
      };
    }
    return { ok: false, text: `[grep] ${errorText(err)}` };
  } finally {
    regexWorker?.close();
    releaseSlot?.();
  }
}

/** Run `grep`; every failure is readable text, never an exception. */
export async function runGrep(rawArgs: unknown, options: GrepOptions): Promise<GrepOutcome> {
  const parsed = parseArgs(rawArgs);
  if (typeof parsed === "string") return { ok: false, text: `[grep] ${parsed}` };
  const args = parsed;

  // Compile once on the main thread only to report an invalid pattern before a
  // worker is started; the matching itself happens in the worker.
  if (!args.literal) {
    try {
      void new RegExp(args.pattern, args.ignoreCase ? "i" : "");
    } catch (err) {
      return { ok: false, text: `[grep] invalid regular expression: ${errorText(err)}` };
    }
  }
  const regexTimeoutMs = options.regexTimeoutMs ?? DEFAULT_GREP_REGEX_TIMEOUT_MS;
  const overallTimeoutMs = options.overallTimeoutMs ?? DEFAULT_GREP_TOTAL_TIMEOUT_MS;
  const signal = options.signal;
  const deadline = Date.now() + overallTimeoutMs;

  if (options.nativeSearch === true && (args.literal || nativeRegexCompatible(args.pattern))) {
    if (signal?.aborted) return { ok: false, text: "[grep] the turn was interrupted." };
    const binary = resolveRipgrep(options.workdir);
    if (binary) {
      try {
        const outcome = await tryNativeGrep(binary, args, options, deadline, overallTimeoutMs);
        if (outcome) return outcome;
      } catch (err) {
        // A native engine failure must not take the call down: the built-in search below reruns.
        if (err instanceof GrepAbortError || signal?.aborted) return { ok: false, text: "[grep] the turn was interrupted." };
      }
    }
  }
  try {
    return await runGrepNode(args, options, regexTimeoutMs, overallTimeoutMs, deadline);
  } catch (err) {
    if (err instanceof GrepAbortError || signal?.aborted) {
      return { ok: false, text: "[grep] the turn was interrupted." };
    }
    return { ok: false, text: `[grep] ${errorText(err)}` };
  }
}
