/**
 * `grep`: search file contents inside the workdir.
 *
 * Files come from `git ls-files` when the search root is in a work tree, so
 * `.gitignore` applies; otherwise a bounded walk runs and the result says the
 * ignore rules were not applied. Binary files, files over 2 MB and credential
 * files are skipped, and the skipped credential count is reported. Output is
 * `path:line: text` for a match and `path-line- text` for a context line, and
 * the whole result is capped at 60 KB.
 */

import fs from "node:fs";
import path from "node:path";
import { isUtf8 } from "node:buffer";
import { Worker } from "node:worker_threads";

import {
  cleanControls,
  displayPath,
  errorText,
  filterWithin,
  globMatcher,
  linkInfo,
  listFiles,
  resolvePath,
} from "./paths.js";

export const DEFAULT_GREP_LIMIT = 100;
export const MAX_GREP_LIMIT = 1000;
export const MAX_GREP_CONTEXT = 10;
export const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_GREP_OUTPUT_BYTES = 60 * 1024;
export const DEFAULT_GREP_REGEX_TIMEOUT_MS = 10_000;
export const DEFAULT_GREP_TOTAL_TIMEOUT_MS = 60_000;
/** At most this many grep calls may have a live regex worker; the rest queue. */
const MAX_ACTIVE_REGEX_WORKERS = 4;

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
      + `Output is capped at ${MAX_GREP_OUTPUT_BYTES / 1024} KB. Paths are relative to the working directory; absolute paths and paths containing .. are refused.`,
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
    const root = resolvePath(options.workdir, args.path, options.extraDirs);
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
      const listing = await listFiles(root.absolute, boundary, signal, deadline);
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
      if (filtered.stopped) {
        if (signal?.aborted) return { ok: false, text: "[grep] the turn was interrupted." };
        overallHit = true;
      }
      files = filtered.kept.map((relative) => ({
        absolute: path.join(root.absolute, relative),
        display: showFile(path.join(root.absolute, relative)),
      }));
    } else {
      return { ok: false, text: `[grep] ${root.relative}: not a regular file or directory.` };
    }

    const lines: string[] = [];
    let outputBytes = 0;
    let outputTruncated = false;
    let matches = 0;
    let limitHit = false;
    let skippedBinary = 0;
    let skippedLarge = 0;

    const pushLine = (line: string): boolean => {
      const bytes = Buffer.byteLength(line, "utf8") + (lines.length ? 1 : 0);
      if (outputBytes + bytes > MAX_GREP_OUTPUT_BYTES) {
        if (lines.length === 0) {
          lines.push(clipLine(line, MAX_GREP_OUTPUT_BYTES));
          outputBytes = MAX_GREP_OUTPUT_BYTES;
        }
        outputTruncated = true;
        return false;
      }
      lines.push(line);
      outputBytes += bytes;
      return true;
    };

    for (const file of files) {
      if (signal?.aborted) {
        return { ok: false, text: "[grep] the turn was interrupted." };
      }
      if (Date.now() > deadline) {
        overallHit = true;
        break;
      }
      // What the listing says about a tracked file is the index's mode from when it was added:
      // one swapped for a symlink since, or a folder swapped for a junction, still lists as an
      // ordinary file. The real path is what gets read, so it is checked again here.
      const info = linkInfo(file.absolute, boundary);
      if (info.credential || info.outside) {
        if (info.credential) skippedCredential += 1;
        else skippedOutside += 1;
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
        skippedLarge += 1;
        continue;
      }
      let buffer: Buffer;
      try {
        buffer = await fs.promises.readFile(file.absolute);
      } catch {
        continue;
      }
      if (buffer.includes(0) || !isUtf8(buffer)) {
        skippedBinary += 1;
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
            overallHit = true;
            break;
          }
          if (literalMatches(rows[index], args.pattern, args.ignoreCase)) matched.push(index);
        }
      } else {
        matched = await regexWorker!.match(rows, signal);
      }
      if (signal?.aborted) return { ok: false, text: "[grep] the turn was interrupted." };
      if (Date.now() > deadline) overallHit = true;
      const groups: Group[] = [];
      for (const index of matched) {
        if (matches >= args.limit) {
          limitHit = true;
          break;
        }
        if (Date.now() > deadline) {
          overallHit = true;
          break;
        }
        matches += 1;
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

      const display = cleanControls(file.display);
      for (const group of groups) {
        if (lines.length) pushLine("");
        for (let index = group.start; index <= group.end; index += 1) {
          const row = cleanControls(rows[index]);
          const text = group.matches.has(index)
            ? `${display}:${index + 1}: ${row}`
            : `${display}-${index + 1}- ${row}`;
          if (!pushLine(text)) break;
        }
        if (outputTruncated) break;
      }
      if (outputTruncated || limitHit || overallHit) break;
    }

    const notes: string[] = [];
    if (limitHit) notes.push(`[grep] stopped at the ${args.limit}-match limit; this tool has no offset to resume matches, so narrow the pattern or path, or raise limit (max ${MAX_GREP_LIMIT}).`);
    if (overallHit) notes.push(`[grep] stopped at the ${overallTimeoutMs / 1000}-second overall limit; the results above are partial. Narrow the pattern or path to see the rest.`);
    if (outputTruncated) notes.push(`[grep] output stopped at the ${MAX_GREP_OUTPUT_BYTES / 1024} KB limit; this tool has no offset to resume matches, so narrow the pattern or path, or use context: 0 to see more.`);
    if (skippedCredential) notes.push(`[grep] skipped ${skippedCredential} credential file(s).`);
    if (skippedOutside) notes.push(`[grep] skipped ${skippedOutside} link(s) pointing outside the working directory.`);
    if (skippedBinary) notes.push(`[grep] skipped ${skippedBinary} binary file(s).`);
    if (skippedLarge) notes.push(`[grep] skipped ${skippedLarge} file(s) over 2 MB.`);
    if (!gitignore) notes.push("[grep] not filtered by .gitignore / 未按 .gitignore 过滤 (git is unavailable or this is not a repository).");
    if (listingTruncated) notes.push("[grep] the file walk stopped at its file limit.");

    if (lines.length === 0) {
      const head = `[grep] no matches for ${JSON.stringify(args.pattern)}.`;
      return { ok: true, text: [head, ...notes].join("\n") };
    }
    let text = [...lines, ...notes].join("\n");
    // The line budget leaves room for notes, but a pathological line can still
    // put the joined text over the total. Reserve the note and cut on a
    // character boundary, never through a UTF-8 sequence.
    if (Buffer.byteLength(text, "utf8") > MAX_GREP_OUTPUT_BYTES) {
      const note = `\n[grep] output stopped at the ${MAX_GREP_OUTPUT_BYTES / 1024} KB limit; this tool has no offset to resume matches, so narrow the pattern or path to see more.`;
      text = clipToBytes(text, MAX_GREP_OUTPUT_BYTES - Buffer.byteLength(note, "utf8")) + note;
    }
    return { ok: true, text };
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
