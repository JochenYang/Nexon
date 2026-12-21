/**
 * `find`: list files inside the workdir whose path matches a glob.
 *
 * The file list comes from `git ls-files` when possible, so `.gitignore` and
 * nested ignore files apply. Otherwise a bounded walk runs and the result says
 * the ignore rules were not applied. Only files are listed; output is one
 * `/`-separated path relative to the workdir per line, with the total and
 * whether the limit truncated it.
 */

import fs from "node:fs";
import path from "node:path";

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
} from "./paths.js";
import { bfsFiles, resolveBfs } from "./native-search.js";

export const DEFAULT_FIND_LIMIT = 200;
export const MAX_FIND_LIMIT = 2000;
export const MAX_FIND_OFFSET = 1_000_000;
/** Listing and matching are given this long together; a result that stops early says so. */
export const DEFAULT_FIND_TIMEOUT_MS = 30_000;
/** The paths go into the transcript and the next request: a page of very long ones is capped. */
export const MAX_FIND_OUTPUT_BYTES = 60 * 1024;

export const FIND_TOOL = {
  type: "function",
  function: {
    name: "find",
    description:
      "List files inside the working directory whose path matches a glob such as **/*.ts. "
      + "path defaults to the working directory. Only files are listed, never directories. "
      + `limit defaults to ${DEFAULT_FIND_LIMIT} and is capped at ${MAX_FIND_LIMIT}; offset skips that many sorted results. `
      + "The last line gives the total and, when more remain, next_offset with offset_unit \"file\", which is the offset to pass next. "
      + "Files are taken from git when possible, so .gitignore applies; otherwise a bounded walk is used and the result says so. "
      + "Credential files are skipped and counted, including links that resolve to one; links pointing outside are skipped too. "
      + "Output paths use / and are relative to the working directory; "
      + "absolute paths and paths containing .. are refused.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "The glob to match, for example **/*.ts." },
        path: { type: "string", description: "A directory to search, relative to the working directory (default .)." },
        limit: {
          type: "integer",
          description: `Maximum paths to return (default ${DEFAULT_FIND_LIMIT}, at most ${MAX_FIND_LIMIT}).`,
        },
        offset: {
          type: "integer",
          description: "How many sorted results to skip before listing (default 0).",
        },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
};

export interface FindOptions {
  workdir: string;
  /** Extra writable directories: absolute paths inside them are accepted too. */
  extraDirs?: string[];
  /** Use a native file walker when one is available (never on Windows); false keeps the built-in walk. */
  nativeSearch?: boolean;
  /** The turn's abort signal: stops the file walk. */
  signal?: AbortSignal;
}

export interface FindOutcome {
  ok: boolean;
  text: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function integerInRange(raw: unknown, fallback: number, min: number, max: number): number {
  const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(min, Math.floor(value)), max);
}

/** Run `find`; every failure is readable text, never an exception. */
export async function runFind(rawArgs: unknown, options: FindOptions): Promise<FindOutcome> {
  const args = asRecord(rawArgs);
  try {
    if (typeof args.pattern !== "string" || args.pattern === "") {
      return { ok: false, text: '[find] a non-empty string "pattern" is required.' };
    }
    let matches: (relative: string) => boolean;
    try {
      matches = globMatcher(args.pattern);
    } catch {
      return { ok: false, text: `[find] ${JSON.stringify(args.pattern)} is not a valid glob.` };
    }
    const pathValue = typeof args.path === "string" && args.path.trim() ? args.path : ".";
    const limit = integerInRange(args.limit, DEFAULT_FIND_LIMIT, 1, MAX_FIND_LIMIT);
    const offset = integerInRange(args.offset, 0, 0, MAX_FIND_OFFSET);
    const root = resolvePath(options.workdir, pathValue, options.extraDirs);
    const relToWorkdir = path.relative(path.resolve(options.workdir), root.absolute);
    const inWorkdir = relToWorkdir === "" || (!relToWorkdir.startsWith("..") && !path.isAbsolute(relToWorkdir));
    const boundary = inWorkdir ? options.workdir : root.absolute;
    const showFile = (absolutePath: string): string => (inWorkdir
      ? displayPath(options.workdir, absolutePath)
      : `${root.relative.replace(/\/+$/, "")}/${path.relative(root.absolute, absolutePath).split(path.sep).join("/")}`);
    const deadline = Date.now() + DEFAULT_FIND_TIMEOUT_MS;

    let stat: fs.Stats;
    try {
      stat = fs.statSync(root.absolute);
    } catch {
      return { ok: false, text: `[find] ${root.relative}: no such file or directory.` };
    }

    let gitignore = true;
    let listingTruncated = false;
    let skippedCredential = 0;
    let skippedOutside = 0;
    let candidates: string[];
    if (stat.isFile()) {
      const info = linkInfo(root.absolute, boundary);
      if (info.credential) {
        skippedCredential = 1;
        candidates = [];
      } else if (info.outside) {
        skippedOutside = 1;
        candidates = [];
      } else {
        candidates = matches(root.relative) ? [root.relative] : [];
      }
    } else if (stat.isDirectory()) {
      const bfsBinary = options.nativeSearch === true ? resolveBfs(options.workdir) : null;
      const listing = await listFiles(
        root.absolute,
        boundary,
        options.signal,
        deadline,
        bfsBinary
          ? (listedRoot, listedWorkdir, walkSignal, walkDeadline) => bfsFiles(listedRoot, listedWorkdir, bfsBinary, {
            signal: walkSignal,
            deadline: walkDeadline ?? deadline,
            maxFiles: FALLBACK_MAX_FILES,
          })
          : undefined,
      );
      gitignore = listing.gitignore;
      listingTruncated = listing.truncated || listing.deadlineHit;
      skippedCredential = listing.skippedCredentials;
      skippedOutside = listing.skippedOutside;
      // Matching a long pattern against every path is synchronous work on the main thread, so it
      // shares the call's deadline; what it gathered by then is listed and reported as partial.
      const filtered = await filterWithin(listing.files, matches, { signal: options.signal, deadline });
      if (filtered.stopped) {
        if (options.signal?.aborted) return { ok: false, text: "[find] the turn was interrupted." };
        listingTruncated = true;
      }
      candidates = filtered.kept.map((relative) => showFile(path.join(root.absolute, relative)));
    } else {
      return { ok: false, text: `[find] ${root.relative}: not a regular file or directory.` };
    }

    if (options.signal?.aborted) {
      return { ok: false, text: "[find] the turn was interrupted." };
    }
    const shown = [...candidates].sort();
    const total = shown.length;
    const page = shown.slice(offset, offset + limit);

    const lines: string[] = [];
    const notes: string[] = [];
    let outputBytes = 0;
    let outputTruncated = false;
    // The total line and the notes come after the paths; their room is kept back, so the whole
    // result stays inside the limit rather than only its path lines.
    const SUMMARY_RESERVE = 1024;
    for (const row of page) {
      const text = cleanControls(row);
      const bytes = Buffer.byteLength(text, "utf8") + (lines.length ? 1 : 0);
      if (outputBytes + bytes + SUMMARY_RESERVE > MAX_FIND_OUTPUT_BYTES) {
        outputTruncated = true;
        break;
      }
      lines.push(text);
      outputBytes += bytes;
    }
    // The next offset is where the listed lines ended, not where the page was meant to end: when
    // the output was cut short, following the page's own end would skip paths that were never shown.
    const next = offset + lines.length;
    lines.push(`[find] ${total} file(s) matched; showing ${lines.length}${next < total ? `; next_offset ${next}, offset_unit "file"` : ""}.`);
    if (skippedCredential) notes.push(`[find] skipped ${skippedCredential} credential file(s).`);
    if (skippedOutside) notes.push(`[find] skipped ${skippedOutside} link(s) pointing outside the working directory.`);
    if (!gitignore) notes.push("[find] not filtered by .gitignore / 未按 .gitignore 过滤 (git is unavailable or this is not a repository).");
    if (listingTruncated) notes.push(`[find] the listing stopped early (its file limit or the ${DEFAULT_FIND_TIMEOUT_MS / 1000}-second limit); narrow the path or the pattern to see the rest.`);
    if (outputTruncated) notes.push(`[find] output stopped at the ${MAX_FIND_OUTPUT_BYTES / 1024} KB limit; narrow the pattern or path to see more.`);
    return { ok: true, text: [...lines, ...notes].join("\n") };
  } catch (err) {
    if (options.signal?.aborted) {
      return { ok: false, text: "[find] the turn was interrupted." };
    }
    return { ok: false, text: `[find] ${errorText(err)}` };
  }
}
