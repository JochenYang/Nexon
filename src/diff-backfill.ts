/**
 * Inline diffs rebuilt for file tool steps written to the journal before it carried them.
 *
 * An older journal holds only a `write`/`edit` step's name, argument label and result text; the
 * transcript still has the exact call arguments. From those the same bounded diff a new step
 * carries can be rebuilt: a write is compared with what the session's own earlier calls left in
 * that path (or with an empty file when nothing is known), and an edit replays its exact
 * replacements on that content. When the earlier content is unknown, the replacements alone still
 * show the lines that changed. The rebuilt diffs are kept in a small cache beside the journal so
 * reopening a conversation does not rebuild them every time.
 */

import fs from "node:fs";
import path from "node:path";

import { lineDiff, type DiffHunk, type ToolDiff } from "./diff.js";
import { isCredentialFile } from "./tools/paths.js";
import type { ChatMessage } from "./types.js";

interface EditPair {
  oldText: string;
  newText: string;
}

interface WriteCall {
  kind: "write";
  path: string;
  content: string;
  output: string;
}

interface EditCall {
  kind: "edit";
  path: string;
  edits: EditPair[];
  output: string;
}

/** One file-writing tool call of a transcript, with its result text. */
export type FileCall = WriteCall | EditCall;

/** Version of the cache file's shape; a different version is ignored and rebuilt. */
const CACHE_VERSION = 1;
const CACHE_FILE = "tool-diffs.json";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function contentText(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function parseWriteArgs(args: unknown): { path: string; content: string } | null {
  const record = asRecord(args);
  if (!record || typeof record.path !== "string" || record.path === "" || typeof record.content !== "string") return null;
  return { path: record.path, content: record.content };
}

function parseEditArgs(args: unknown): { path: string; edits: EditPair[] } | null {
  const record = asRecord(args);
  if (!record || typeof record.path !== "string" || record.path === "" || !Array.isArray(record.edits) || record.edits.length === 0) return null;
  const edits: EditPair[] = [];
  for (const raw of record.edits) {
    const pair = asRecord(raw);
    if (!pair || typeof pair.oldText !== "string" || typeof pair.newText !== "string") return null;
    edits.push({ oldText: pair.oldText, newText: pair.newText });
  }
  return { path: record.path, edits };
}

/** The transcript's `write` and `edit` calls in call order, each paired with its result text. */
export function transcriptFileCalls(messages: ChatMessage[]): FileCall[] {
  const results = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "tool" && typeof message.tool_call_id === "string") {
      results.set(message.tool_call_id, contentText(message.content));
    }
  }
  const calls: FileCall[] = [];
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls) {
      if (call.name === "write") {
        const parsed = parseWriteArgs(call.arguments);
        if (parsed) calls.push({ kind: "write", ...parsed, output: results.get(call.id) ?? "" });
      } else if (call.name === "edit") {
        const parsed = parseEditArgs(call.arguments);
        if (parsed) calls.push({ kind: "edit", ...parsed, output: results.get(call.id) ?? "" });
      }
    }
  }
  return calls;
}

/** Whether the tool result text is the success line of a write or edit call. */
function succeeded(call: FileCall): boolean {
  const output = call.output.trim();
  if (call.kind === "write") return /^\[write\] [\s\S]+: wrote \d+ bytes\.$/.test(output);
  return /^\[edit\] [\s\S]+: \d+ replacement\(s\), \d+ bytes\.$/.test(output);
}

/** The byte count the success line reports after the change, or null when it has none. */
function reportedBytes(call: FileCall): number | null {
  const match = call.kind === "write"
    ? /: wrote (\d+) bytes\.$/.exec(call.output.trim())
    : /: \d+ replacement\(s\), (\d+) bytes\.$/.exec(call.output.trim());
  return match ? Number(match[1]) : null;
}

function normalizeNewlines(text: string, crlf: boolean): string {
  return crlf ? text.replace(/\r?\n/g, "\r\n") : text.replace(/\r\n/g, "\n");
}

/** Apply exact replacements the way the edit tool does, or null when they do not apply cleanly. */
function applyEdits(content: string, edits: EditPair[]): string | null {
  const crlf = content.includes("\r\n");
  const ranges: Array<{ start: number; end: number; replacement: string }> = [];
  for (const edit of edits) {
    const oldText = normalizeNewlines(edit.oldText, crlf);
    const newText = normalizeNewlines(edit.newText, crlf);
    if (oldText === "" || oldText === newText) return null;
    const start = content.indexOf(oldText);
    if (start < 0) return null;
    // Another copy, overlapping or not, would have made the tool refuse the call.
    if (content.indexOf(oldText, start + 1) >= 0) return null;
    ranges.push({ start, end: start + oldText.length, replacement: newText });
  }
  const ordered = [...ranges].sort((a, b) => a.start - b.start);
  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index]!.start < ordered[index - 1]!.end) return null;
  }
  let updated = content;
  for (const range of ordered.reverse()) {
    updated = updated.slice(0, range.start) + range.replacement + updated.slice(range.end);
  }
  return updated;
}

/**
 * The diff each call changed, aligned with `calls`. Failed calls change nothing and carry none.
 * Content is tracked in call order, so an edit after a create shows its real lines and line
 * numbers; a call whose earlier content is unknown falls back to its replacement text alone.
 */
export function replayFileDiffs(calls: FileCall[]): Array<ToolDiff | undefined> {
  const known = new Map<string, string>();
  return calls.map((call) => {
    if (!succeeded(call)) return undefined;
    const before = known.get(call.path);
    if (call.kind === "write") {
      const diff = lineDiff(call.path, before ?? "", call.content) ?? undefined;
      known.set(call.path, call.content);
      return diff;
    }
    if (before !== undefined) {
      const after = applyEdits(before, call.edits);
      if (after !== null) {
        const reported = reportedBytes(call);
        if (reported === null || reported === Buffer.byteLength(after, "utf8")) {
          known.set(call.path, after);
          return lineDiff(call.path, before, after) ?? undefined;
        }
        // What this session tracked no longer matches the bytes the call reports: an outside
        // change slipped between calls, so fall back to the replacements and stop tracking.
        known.delete(call.path);
      } else {
        known.delete(call.path);
      }
    }
    const oldText = call.edits.map((edit) => edit.oldText).join("\n");
    const newText = call.edits.map((edit) => edit.newText).join("\n");
    return lineDiff(call.path, oldText, newText) ?? undefined;
  });
}

export interface LegacyCandidate {
  key: string;
  kind: "edit" | "write";
  path: string;
}

/**
 * A journal row that needs a rebuilt diff: a successful `write`/`edit` tool step without one.
 * Credential files never get a diff — the step row and the change card do not show them either.
 */
export function legacyDiffCandidate(event: Record<string, unknown>): LegacyCandidate | null {
  if (event.type !== "tool") return null;
  const name = event.name;
  if (name !== "edit" && name !== "write") return null;
  if (event.diff !== undefined || event.ok === false) return null;
  const args = asRecord(event.args);
  const path = args?.path;
  if (!args || typeof path !== "string" || path === "" || isCredentialFile(path)) return null;
  if (typeof event.at !== "number" && typeof event.at !== "string") return null;
  return { key: `${name}|${String(event.at)}|${path}`, kind: name, path };
}

function findCall(calls: FileCall[], used: Set<number>, kind: "edit" | "write", path: string, output: string): number {
  // Exact result text first: two edits of one path can sit in the same transcript, and the
  // success line names the replacement count and resulting size.
  const wanted = output.trim();
  for (let index = 0; index < calls.length; index += 1) {
    const call = calls[index]!;
    if (used.has(index) || call.kind !== kind || call.path !== path) continue;
    if (call.output.trim() === wanted) return index;
  }
  // A row whose result text differs (an older wording, say) still takes the earliest unused call
  // to that path: the transcript keeps calls in order, and the journal kept them in that order too.
  for (let index = 0; index < calls.length; index += 1) {
    const call = calls[index]!;
    if (used.has(index) || call.kind !== kind || call.path !== path) continue;
    return index;
  }
  return -1;
}

/**
 * Put rebuilt diffs on old journal rows in place, taking what is already in `cache` and adding
 * new entries to it. Returns true when the cache gained an entry that should be saved.
 */
export function backfillFileDiffs(
  events: Array<Record<string, unknown>>,
  transcript: ChatMessage[],
  cache: Map<string, ToolDiff>,
): boolean {
  const pending: Array<{ event: Record<string, unknown>; candidate: LegacyCandidate }> = [];
  for (const event of events) {
    const candidate = legacyDiffCandidate(event);
    if (!candidate) continue;
    const cached = cache.get(candidate.key);
    if (cached) {
      event.diff = cached;
      continue;
    }
    pending.push({ event, candidate });
  }
  if (pending.length === 0) return false;

  const calls = transcriptFileCalls(transcript);
  const diffs = replayFileDiffs(calls);
  const used = new Set<number>();
  let added = false;
  for (const { event, candidate } of pending) {
    const index = findCall(calls, used, candidate.kind, candidate.path, String(event.output ?? ""));
    if (index < 0) continue;
    used.add(index);
    const diff = diffs[index];
    if (!diff) continue;
    event.diff = diff;
    cache.set(candidate.key, diff);
    added = true;
  }
  return added;
}

function validDiff(value: unknown): ToolDiff | null {
  const record = asRecord(value);
  if (!record || typeof record.path !== "string" || !Array.isArray(record.hunks)) return null;
  const count = (raw: unknown): number | null => (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : null);
  const additions = count(record.additions);
  const deletions = count(record.deletions);
  if (additions === null || deletions === null) return null;
  const hunks: DiffHunk[] = [];
  for (const raw of record.hunks) {
    const hunk = asRecord(raw);
    if (!hunk) return null;
    const oldStart = count(hunk.oldStart);
    const oldLines = count(hunk.oldLines);
    const newStart = count(hunk.newStart);
    const newLines = count(hunk.newLines);
    if (oldStart === null || oldLines === null || newStart === null || newLines === null) return null;
    const lines = Array.isArray(hunk.lines) ? hunk.lines.filter((line): line is string => typeof line === "string") : [];
    if (lines.length === 0) continue;
    hunks.push({ oldStart, oldLines, newStart, newLines, lines });
  }
  if (hunks.length === 0) return null;
  return { path: record.path, additions, deletions, hunks, truncated: record.truncated === true };
}

/** The cache file's path beside a journal: `<journal folder>/tool-diffs.json`. */
export function diffCachePath(journalPath: string): string {
  return path.join(path.dirname(journalPath), CACHE_FILE);
}

/** Read the cached diffs; an absent, unreadable or older-version file is an empty cache. */
export function loadDiffCache(file: string): Map<string, ToolDiff> {
  const cache = new Map<string, ToolDiff>();
  try {
    const raw = asRecord(JSON.parse(fs.readFileSync(file, "utf8")));
    if (!raw || raw.version !== CACHE_VERSION) return cache;
    const entries = asRecord(raw.entries);
    if (!entries) return cache;
    for (const [key, value] of Object.entries(entries)) {
      const diff = validDiff(value);
      if (diff) cache.set(key, diff);
    }
  } catch {
    // No cache yet, or one that did not survive a crash: rebuild from the transcript.
  }
  return cache;
}

/** Write the cache beside the journal; a failure only means it will be rebuilt next time. */
export function saveDiffCache(file: string, cache: Map<string, ToolDiff>): void {
  try {
    fs.writeFileSync(file, JSON.stringify({ version: CACHE_VERSION, entries: Object.fromEntries(cache) }), "utf8");
  } catch {
    // The cache is optional; the transcript still has what a rebuild needs.
  }
}
