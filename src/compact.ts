import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { isUtf8 } from "node:buffer";
import { findSecret, redactSecretsWithCount } from "./memory.js";
import { isCredentialTarget, resolvePath } from "./tools/paths.js";
import { estimateMessagesTokens, estimateTextTokens } from "./context-usage.js";
import type { ChatMessage } from "./types.js";

/**
 * Mechanical context compaction for overflow recovery: the older messages are
 * serialized into one compact user message and the most recent `keepRecent`
 * items are kept intact, deterministically and without another model call. A
 * `summarizer` hook is available so callers can have a model write the summary
 * instead, without changing the harness.
 */

/**
 * How a fold's summary begins. It is written as the model's own working notes rather than as
 * something that happened to it: what it says is done must not be done again.
 */
export const SUM_PREFIX = "[nexon] your own working summary so far. Continue from it: "
  + "do not redo what it says is done; check what it marks unverified.\n";

/** The marker sessions on disk already carry; a resumed session's older summary is still recognized. */
const LEGACY_SUM_PREFIX = "[nexon] earlier conversation (compacted):\n";

/** Whether an item is the summary a fold left at index 1. */
export function isSummaryMessage(item: ChatMessage): boolean {
  if (typeof item.content !== "string") return false;
  return item.content.startsWith(SUM_PREFIX) || item.content.startsWith(LEGACY_SUM_PREFIX);
}

/**
 * Where a fold says the whole record of the conversation is. It belongs to the newest summary
 * only; an older copy inside a summary being folded in must not stack up.
 */
export const JOURNAL_POINTER_PREFIX = "[nexon] the full record of this conversation is on disk:";

/** The text before a journal pointer a summary may already carry. */
export function stripJournalPointer(text: string): string {
  const at = text.indexOf(JOURNAL_POINTER_PREFIX);
  return at < 0 ? text : text.slice(0, at).trimEnd();
}

/** How much of one of the person's messages a mechanical summary keeps word for word: its start and its end. */
export const USER_WORDS_HEAD = 2_000;
export const USER_WORDS_TAIL = 1_000;
/** The same, across all of the person's messages in one summary. */
export const USER_WORDS_TOTAL = 12_000;
/** Below this many characters a message is kept whole rather than cut with a note. */
const ELISION_MIN = 120;

/**
 * A person's message as a summary carries it: their own words, not a paraphrase, with the middle
 * left out and the amount named. A constraint phrased one way must not come back phrased another.
 */
function userWords(text: string, budget: number): { text: string; spent: number } {
  const room = Math.min(budget, USER_WORDS_HEAD + USER_WORDS_TAIL);
  if (text.length <= room + ELISION_MIN) return { text, spent: text.length };
  const head = Math.min(USER_WORDS_HEAD, Math.floor(room / 2));
  const tail = Math.min(USER_WORDS_TAIL, room - head);
  const omitted = text.length - head - tail;
  return {
    text: `${text.slice(0, head)}\n…[${omitted} characters of this message are not repeated here]…\n${text.slice(-tail)}`,
    spent: head + tail,
  };
}

/** How many touched files the agent remembers; the oldest falls off first. */
export const RECENT_FILES_MAX = 20;
/** How many of those files a fold re-reads into the conversation. */
export const RESTORE_MAX_FILES = 5;
/** Characters per restored file: about 4,000 tokens at 4 characters per token. */
export const RESTORE_FILE_CHARS = 16_000;
/** Characters across all restored files: about 20,000 tokens. */
export const RESTORE_TOTAL_CHARS = 80_000;

/** How a restored-files message begins; an older one in the conversation is stale and is replaced. */
export const RESTORE_PREFIX = "[nexon] the current contents of the files this session read or changed most recently,";

/** What a restored message costs besides the files themselves: its own words, their names, the cuts. */
export const RESTORE_OVERHEAD_CHARS = 1_000;

/** Whether an item is a message a fold put back for the files it re-read. */
export function isRestoredMessage(item: ChatMessage): boolean {
  return typeof item.content === "string" && item.content.startsWith(RESTORE_PREFIX);
}

/** A file the session successfully read or changed, with the time of the newest touch. */
export interface RecentFile {
  /** The absolute path, after the workdir-relative argument was resolved. */
  path: string;
  at: number;
}

function samePath(one: string, other: string): boolean {
  return process.platform === "win32" ? one.toLowerCase() === other.toLowerCase() : one === other;
}

/**
 * Remember one touched file: newest first, one entry per path, at most `RECENT_FILES_MAX`.
 * A path touched again moves to the front rather than being added twice.
 */
export function recordRecentFile(
  files: readonly RecentFile[],
  absolute: string,
  at = Date.now(),
): RecentFile[] {
  const rest = files.filter((file) => !samePath(file.path, absolute));
  return [{ path: absolute, at }, ...rest].slice(0, RECENT_FILES_MAX);
}

interface HeadText {
  text: string;
  /** The file is longer than what was read. */
  truncated: boolean;
}

/**
 * Read the head of one text file, at most `maxChars` characters. A binary file, a directory and
 * a file that cannot be read are refused (null) rather than injected as gibberish. Only the head
 * is read, so a very large file does not cost a full read on every fold.
 */
function readCurrentText(absolute: string, maxChars: number): HeadText | null {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(absolute);
    if (!stat.isFile()) return null;
    fd = fs.openSync(absolute, "r");
    // UTF-8 uses at most 4 bytes per character; a few spare bytes keep the last one whole.
    const room = maxChars * 4 + 4;
    const buffer = Buffer.allocUnsafe(room);
    const read = fs.readSync(fd, buffer, 0, room, 0);
    let bytes = buffer.subarray(0, read);
    // The cut can land inside a multi-byte character; drop the incomplete tail until it decodes.
    let valid = isUtf8(bytes);
    let trimmed = 0;
    while (!valid && trimmed < 4 && bytes.length > 0) {
      bytes = bytes.subarray(0, bytes.length - 1);
      trimmed += 1;
      valid = isUtf8(bytes);
    }
    if (!valid || bytes.includes(0)) return null;
    let text = bytes.toString("utf8");
    let truncated = read < stat.size;
    if (text.length > maxChars) {
      text = text.slice(0, maxChars);
      truncated = true;
    }
    return { text, truncated };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* the open failed; nothing to close */ }
    }
  }
}

/** The files a fold put back, and how many they are. */
export interface RestoredFiles {
  text: string;
  restored: number;
}

/**
 * The current contents of the most recently touched files, freshly read from disk, as one user
 * message. The message says these replace the earlier versions — including any the summary kept.
 * Files that are gone, unreadable, binary, credential targets, that a link now takes outside the
 * working folder, or that hold something shaped like a credential are skipped; null when none is
 * left. Each file is cut to about 4,000 tokens and all of them together to `totalChars`.
 */
export function recentFilesMessage(
  files: readonly RecentFile[],
  workdir: string,
  totalChars = RESTORE_TOTAL_CHARS,
): RestoredFiles | null {
  const sections: string[] = [];
  let restored = 0;
  let used = 0;
  for (const file of files) {
    if (restored >= RESTORE_MAX_FILES || used >= totalChars) break;
    // The path was inside the folder when the tool read it. A link may stand there now, so the
    // path is resolved again the way a tool would: a fold must not carry anything from outside
    // the working folder into the model's context.
    let absolute: string;
    try {
      absolute = resolvePath(workdir, path.relative(workdir, file.path)).absolute;
    } catch {
      continue;
    }
    if (isCredentialTarget(absolute)) continue;
    const allowed = Math.min(RESTORE_FILE_CHARS, totalChars - used);
    if (allowed <= 0) break;
    const head = readCurrentText(absolute, allowed);
    if (!head) continue;
    // A file that was ordinary when it was read can hold a key by now; such a file is left out
    // rather than put into a message the model will send to its provider.
    if (findSecret(head.text)) continue;
    let body = head.text;
    if (head.truncated) {
      body += `\n[nexon] truncated: only the first ${body.length} characters are shown.`;
    }
    const relative = workdir.trim() ? path.relative(workdir, absolute) : "";
    const shown = relative && !relative.startsWith("..") ? relative.split(path.sep).join("/") : absolute;
    sections.push(`[nexon] file: ${shown}\n${body}`);
    used += body.length;
    restored += 1;
  }
  if (!sections.length) return null;
  return {
    text: [
      `${RESTORE_PREFIX} re-read from disk after compacting the conversation. They replace earlier `
        + "versions, including any the summary above kept.",
      "",
      sections.join("\n\n"),
    ].join("\n"),
    restored,
  };
}

/**
 * Insert the restored-files message right after the summary, before the kept tail of the folded
 * conversation. The summary is at index 1 and the tail starts at index 2, so this cannot split a
 * tool call from its result.
 */
export function insertRestoredMessage(items: ChatMessage[], text: string): ChatMessage[] {
  const at = Math.min(2, items.length);
  return [...items.slice(0, at), { role: "user", content: text }, ...items.slice(at)];
}

function imageName(m: ChatMessage, part: { image_url?: { url?: string } }): string {
  const text = Array.isArray(m.content)
    ? m.content.map((p) => (p.type === "text" ? p.text : "")).join("\n")
    : (typeof m.content === "string" ? m.content : "");
  const named = /\[(?:read|image|file)\]\s+([^\s(]+)|file:\s*([^\s\n]+)/i.exec(text);
  const fromText = (named?.[1] ?? named?.[2] ?? "").trim();
  if (fromText && !fromText.includes("data:")) return fromText.split(/[\\/]/).pop() || fromText;
  const url = typeof part.image_url?.url === "string" ? part.image_url.url : "";
  if (url && !url.startsWith("data:")) return url.split(/[\\/]/).pop() || url;
  return "image";
}

function textOf(m: ChatMessage): string {
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content.map((p) => (p.type === "text" ? p.text : `[image: ${imageName(m, p)}]`)).join("");
  }
  return "";
}

/** Clip text to a bounded head and tail, naming what was left out. */
function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars / 2);
  const tail = Math.max(0, maxChars - head);
  return `${text.slice(0, head)}\n…[${text.length - head - tail} characters omitted to fit the summary]…\n${text.slice(text.length - tail)}`;
}

/**
 * The older messages as a summary request may carry them at an aggression level: 0 whole;
 * 1 long tool outputs and messages clipped; 2 tool outputs omitted and call arguments cleared;
 * 3 only the person's own words; 4 one placeholder. Higher levels never make a fold larger.
 */
export function clipMessagesForSummary(items: ChatMessage[], aggression = 0): ChatMessage[] {
  const level = Math.max(0, Math.min(4, Math.floor(aggression)));
  if (level === 0) return items;
  if (level >= 4) return [{ role: "user", content: "(earlier conversation omitted to fit the available context)" }];
  if (level === 3) {
    return items
      .filter((m) => m.role === "user" && !textOf(m).startsWith("[nexon]"))
      .map((m) => ({ role: "user", content: clipText(textOf(m), 2_000) }));
  }
  return items.map((m) => {
    if (m.role === "tool") {
      if (level >= 2) return { role: "tool", tool_call_id: m.tool_call_id, content: "[tool output omitted to fit the summary]" };
      return { role: "tool", tool_call_id: m.tool_call_id, content: clipText(textOf(m), 2_000) };
    }
    if (m.role === "assistant" && m.tool_calls?.length) {
      return {
        role: "assistant",
        content: clipText(textOf(m), level >= 2 ? 500 : 2_000),
        tool_calls: m.tool_calls.map((call) => ({
          ...call,
          arguments: level >= 2 ? {} : call.arguments,
        })),
      };
    }
    // A reply the server ran a tool for also has no client tool call, so this branch covers it too:
    // the summary asks for clipped text, and keeping `native` would replay the unclipped original
    // blocks instead. The round itself is not needed to summarise it.
    if (m.role === "assistant") {
      const clipped = { ...m, content: clipText(textOf(m), level >= 2 ? 1_000 : 2_000) };
      delete clipped.native;
      delete clipped.nativeModel;
      return clipped;
    }
    return { ...m, content: clipText(textOf(m), level >= 2 ? 1_000 : 2_000) };
  });
}

function summarize(items: ChatMessage[], verbatim = true): string {
  const lines: string[] = [];
  let userBudget = verbatim ? USER_WORDS_TOTAL : 0;
  for (const m of items) {
    // What an earlier fold put back for the files it re-read is not history: the files are read
    // again, and the summary would otherwise carry a copy of them.
    if (isRestoredMessage(m)) continue;
    const t = textOf(m).replace(/\s+/g, " ").slice(0, 500);
    if (m.role === "assistant" && m.tool_calls?.length) {
      lines.push(`[assistant called ${m.tool_calls.map((c) => c.name).join(",")}]: ${t}`.trim());
      for (const c of m.tool_calls) {
        const r = items.find((x) => x.role === "tool" && x.tool_call_id === c.id);
        if (r) lines.push(`[tool ${c.name}]: ${textOf(r).replace(/\s+/g, " ").slice(0, 300)}`);
      }
    } else if (m.role === "tool") {
      continue; // already emitted with its call, or orphan
    } else if (m.role === "user" && userBudget > 0 && !textOf(m).startsWith("[nexon]")) {
      // The person's own words, kept as they were said while the budget lasts. A pointer to the
      // journal belongs to the newest summary alone, so an older one is not carried along.
      const kept = userWords(stripJournalPointer(textOf(m)), userBudget);
      userBudget -= kept.spent;
      lines.push(`[user]: ${kept.text}`);
    } else {
      lines.push(`[${m.role}]: ${t}`);
    }
  }
  return lines.join("\n");
}

/** Images kept verbatim in the kept tail of a fold; older ones become a text placeholder. */
const COMPACT_IMAGE_BUDGET = 2;
const IMAGE_OMITTED_TEXT = "[image omitted during compaction]";

/**
 * Keep only the newest `COMPACT_IMAGE_BUDGET` image parts across the kept messages; older image
 * parts in array content are replaced by a text placeholder. Scans from the end and copies any
 * message/content array it changes, so the input items are never mutated.
 */
function pruneKeptImages(items: ChatMessage[]): ChatMessage[] {
  let seen = 0;
  const out = new Array<ChatMessage>(items.length);
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (!Array.isArray(item.content)) {
      out[i] = item;
      continue;
    }
    const replaced = new Set<number>();
    for (let j = item.content.length - 1; j >= 0; j -= 1) {
      if (item.content[j].type !== "image_url") continue;
      seen += 1;
      if (seen > COMPACT_IMAGE_BUDGET) replaced.add(j);
    }
    if (replaced.size === 0) {
      out[i] = item;
      continue;
    }
    out[i] = {
      ...item,
      content: item.content.map((part, j) => (replaced.has(j) ? { type: "text" as const, text: IMAGE_OMITTED_TEXT } : part)),
    };
  }
  return out;
}

/** Move a cut back until it no longer splits an assistant tool_call group from its results. */
function adjustSafeCut(items: ChatMessage[], start: number): number {
  let cut = Math.max(1, Math.min(items.length, start));
  // Moving the cut back can expose an earlier tool result whose owner sits before it, so repeat
  // until the cut no longer lands inside a call/result group.
  for (let guard = 0; guard < items.length; guard += 1) {
    const at = items[cut];
    const prev = items[cut - 1];
    if (at?.role === "tool") {
      const id = at.tool_call_id;
      const owner = items.findIndex((m, index) =>
        index < cut && m.role === "assistant" && m.tool_calls?.some((call) => call.id === id));
      if (owner >= 1 && owner < cut) {
        cut = owner;
        continue;
      }
    }
    if (prev?.role === "assistant" && prev.tool_calls?.length) {
      // Keep the whole call+result group: move the cut back to the assistant.
      cut = cut - 1;
      continue;
    }
    break;
  }
  return Math.max(1, cut);
}

/** Find the last safe cut index for a count-based window. */
function safeCut(items: ChatMessage[], keepRecent: number): number {
  return adjustSafeCut(items, Math.max(1, items.length - keepRecent));
}

/**
 * Where a token budget starts keeping messages, scanning from the newest backwards. The newest
 * message is always kept so a fold never removes the request being answered.
 */
function tokenBudgetCut(
  items: ChatMessage[],
  budget: number,
  estimate: (items: ChatMessage[]) => number,
): number {
  let used = 0;
  let cut = items.length;
  for (let index = items.length - 1; index >= 1; index -= 1) {
    const cost = Math.max(0, Math.round(estimate([items[index]!])));
    if (cut < items.length && used + cost > budget) break;
    used += cost;
    cut = index;
  }
  if (cut >= items.length) return Math.max(1, items.length - 1);
  return Math.max(1, cut);
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** The index of the last person-role message before a cut, for detecting a folded turn prefix. */
function lastUserTurnStart(items: ChatMessage[], cut: number): number {
  for (let index = cut - 1; index >= 1; index -= 1) {
    const item = items[index]!;
    if (item.role !== "user") continue;
    if (isSummaryMessage(item) || isRestoredMessage(item) || item.contextSnapshot) continue;
    if (typeof item.content === "string" && item.content.startsWith("[nexon]")) continue;
    return index;
  }
  return -1;
}

function clipLine(value: string, max: number): string {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function uniqueLines(values: string[], max: number, length: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const line = clipLine(value, length);
    if (!line || seen.has(line)) continue;
    seen.add(line);
    out.push(line);
    if (out.length >= max) break;
  }
  return out;
}

/** Copyable commands from the folded part: shape only, credential values redacted. */
export function extractSummaryCommands(items: ChatMessage[]): string[] {
  const found: string[] = [];
  for (const m of items) {
    if (m.role !== "assistant" || !m.tool_calls?.length) continue;
    for (const call of m.tool_calls) {
      if (call.name !== "bash" && call.name !== "code") continue;
      const raw = call.name === "bash" ? call.arguments?.command : call.arguments?.code;
      if (typeof raw !== "string" || !raw.trim()) continue;
      found.push(redactSecretsWithCount(raw).text);
    }
  }
  return uniqueLines(found, 20, 400);
}

/** Dead ends already ruled out: failed results and explicit failure notes from the folded part. */
export function extractSummaryDeadEnds(items: ChatMessage[]): string[] {
  const found: string[] = [];
  const failure = /\b(?:error|failed|failure|not found|ENOENT|EACCES|refused|denied|exception|traceback)\b|exit code:?\s*[1-9]/i;
  const prose = /(?:dead end|didn['’]?t work|did not work|ruled out|no longer works|failed because)/i;
  for (const m of items) {
    const text = textOf(m);
    if (m.role === "tool") {
      if (failure.test(text)) found.push(redactSecretsWithCount(text).text);
    } else if (m.role === "assistant") {
      for (const line of text.split(/\r?\n/)) {
        if (prose.test(line)) found.push(redactSecretsWithCount(line).text);
      }
    }
  }
  return uniqueLines(found, 20, 300);
}

const SECTION_COMMANDS = /^\s*(?:#{1,4}\s*)?(?:\d+[.)]\s*)?(?:commands?(?:\s+kept(?:\s+for\s+reuse)?|\s+worth\s+reusing)?|可复制命令)\s*:?\s*$/i;
const SECTION_DEAD_ENDS = /^\s*(?:#{1,4}\s*)?(?:\d+[.)]\s*)?(?:dead ends?(?:\s+already\s+ruled\s+out)?|已排除的死路)\s*:?\s*$/i;
const ANY_HEADING = /^\s*(?:#{1,4}\s*)?(?:\d+[.)]\s*)?[^\s].{0,80}$/;

function bulletLines(lines: string[]): string[] {
  return lines
    .map((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, "").trim())
    .filter((line) => line && !/^\(none\)$/i.test(line));
}

/** Read the command and dead-end sections a model-written summary already carries. */
export function parseSummarySections(text: string): {
  commands: string[]; deadEnds: string[]; hasCommands: boolean; hasDeadEnds: boolean;
} {
  const lines = text.split(/\r?\n/);
  const read = (match: RegExp): { values: string[]; found: boolean } => {
    const values: string[] = [];
    let found = false;
    let inside = false;
    for (const line of lines) {
      if (match.test(line)) { found = true; inside = true; continue; }
      if (inside && ANY_HEADING.test(line) && /^(?:#{1,4}\s+|\d+[.)]\s+)/.test(line)) break;
      if (inside) values.push(line);
    }
    return { values: bulletLines(values), found };
  };
  const commands = read(SECTION_COMMANDS);
  const deadEnds = read(SECTION_DEAD_ENDS);
  return {
    commands: commands.values,
    deadEnds: deadEnds.values,
    hasCommands: commands.found,
    hasDeadEnds: deadEnds.found,
  };
}

/** Add the structured command and dead-end sections to a summary when it does not carry them. */
function addSectionBullets(text: string, heading: RegExp, title: string, lines: string[]): string {
  if (lines.length === 0) return text;
  const rows = text.split(/\r?\n/);
  const at = rows.findIndex((line) => heading.test(line));
  const bullets = lines.map((line) => `- ${line}`);
  if (at < 0) return `${text.trimEnd()}\n\n## ${title}\n${bullets.join("\n")}`;
  // Insert after the existing section's bullets, before the next heading.
  let end = rows.length;
  for (let i = at + 1; i < rows.length; i += 1) {
    if (/^(?:#{1,4}\s+|\d+[.)]\s+)[^\s]/.test(rows[i])) { end = i; break; }
  }
  while (end > at + 1 && rows[end - 1].trim() === "") end -= 1;
  rows.splice(end, 0, ...bullets);
  return rows.join("\n");
}

/** Image filenames referenced by the folded part; image bytes never enter the summary. */
export function extractSummaryImages(items: ChatMessage[]): string[] {
  const names: string[] = [];
  for (const m of items) {
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (part.type !== "image_url") continue;
      names.push(imageName(m, part));
    }
  }
  return uniqueLines(names, 20, 200);
}

export function withSummarySections(summary: string, commands: string[], deadEnds: string[], images: string[] = []): string {
  let out = summary.trimEnd();
  const missingCommands = commands.filter((line) => !out.includes(line));
  if (missingCommands.length > 0) out = addSectionBullets(out, SECTION_COMMANDS, "Commands", missingCommands);
  const missingDeadEnds = deadEnds.filter((line) => !out.includes(line));
  if (missingDeadEnds.length > 0) out = addSectionBullets(out, SECTION_DEAD_ENDS, "Dead ends", missingDeadEnds);
  const missingImages = images.filter((name) => !out.includes(name));
  if (missingImages.length > 0) out = addSectionBullets(out, /^\s*(?:#{1,4}\s*)?(?:\d+[.)]\s*)?(?:images?|图片)\s*:?\s*$/i, "Images", missingImages);
  return out;
}

/** The fixed section schema of a compaction checkpoint. */
export const CHECKPOINT_SECTIONS = [
  "Goal",
  "Constraints & Preferences",
  "Completed Work",
  "Current State",
  "Blockers",
  "Key Decisions",
  "Pending User Asks",
  "Critical Context & Relevant Files",
] as const;

export type CheckpointSection = (typeof CHECKPOINT_SECTIONS)[number];
export type CheckpointStatus = "exact" | "soft_fallback";

export interface CheckpointValidation {
  status: CheckpointStatus;
  /** Sections found, in the order they appeared. */
  found: string[];
  missing: string[];
  extra: string[];
  duplicate: string[];
  orderOk: boolean;
  /** Human-readable reasons a summary fell back, or why it passed. */
  diagnostics: string[];
}

function checkpointKey(value: string): string {
  return value.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, " ").trim();
}

const CHECKPOINT_BY_KEY = new Map<string, CheckpointSection>(
  CHECKPOINT_SECTIONS.map((section) => [checkpointKey(section), section]),
);

function checkpointHeading(line: string): { title: string; section: CheckpointSection | null } | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let text = trimmed;
  let headingLike = false;
  if (/^#{1,6}\s+/.test(text)) {
    text = text.replace(/^#{1,6}\s+/, "");
    headingLike = true;
  }
  if (/^\*\*[^*]+\*\*\s*(?:[:：]|$)/.test(text)) {
    const bold = /^\*\*([^*]+)\*\*/.exec(text);
    if (bold) {
      text = bold[1]! + text.slice(bold[0].length);
      headingLike = true;
    }
  }
  if (/^\d+[.)]\s+/.test(text)) {
    text = text.replace(/^\d+[.)]\s+/, "");
    headingLike = true;
  }
  const match = /^([^:：\n]{1,80}?)(?:\s*[:：]|\s+—\s+|\s+-\s+|\s*$)/.exec(text);
  if (!match) return null;
  const title = match[1]!.replace(/^\*\*|\*\*$/g, "").trim();
  if (!title) return null;
  const section = CHECKPOINT_BY_KEY.get(checkpointKey(title)) ?? null;
  if (!section && !headingLike) return null;
  return { title, section };
}

/**
 * Validate a model-written summary against the eight-section checkpoint protocol. `exact` needs
 * all eight titles, once each, in order, with no other heading-shaped sections; anything else is
 * `soft_fallback` with diagnostics. The summary text itself is never rewritten here, so an older
 * summary shape still reaches the conversation.
 */
export function parseCheckpointSummary(text: string): CheckpointValidation {
  const found: string[] = [];
  const seen = new Set<CheckpointSection>();
  const extra: string[] = [];
  const duplicate: string[] = [];
  const indices: number[] = [];
  for (const line of text.split(/\r?\n/)) {
    const heading = checkpointHeading(line);
    if (!heading) continue;
    if (!heading.section) {
      const label = heading.title.trim();
      if (label && !extra.includes(label)) extra.push(label);
      continue;
    }
    if (seen.has(heading.section)) {
      if (!duplicate.includes(heading.section)) duplicate.push(heading.section);
      continue;
    }
    seen.add(heading.section);
    found.push(heading.section);
    indices.push(CHECKPOINT_SECTIONS.indexOf(heading.section));
  }
  const missing = CHECKPOINT_SECTIONS.filter((section) => !seen.has(section));
  let orderOk = true;
  for (let index = 1; index < indices.length; index += 1) {
    if (indices[index]! < indices[index - 1]!) {
      orderOk = false;
      break;
    }
  }
  const diagnostics: string[] = [];
  if (missing.length) diagnostics.push(`missing checkpoint sections: ${missing.join(", ")}`);
  if (extra.length) diagnostics.push(`extra sections: ${extra.slice(0, 10).join(", ")}`);
  if (duplicate.length) diagnostics.push(`duplicate checkpoint sections: ${duplicate.join(", ")}`);
  if (!orderOk) diagnostics.push(`checkpoint sections out of order: ${found.join(", ")}`);
  const exact = missing.length === 0 && extra.length === 0 && duplicate.length === 0 && orderOk;
  if (exact) diagnostics.push("checkpoint sections complete and ordered");
  return {
    status: exact ? "exact" : "soft_fallback",
    found,
    missing,
    extra,
    duplicate,
    orderOk,
    diagnostics,
  };
}

/** Host-owned state projected into a checkpoint; it never depends on what the model wrote. */
export interface CheckpointTodo {
  title: string;
  status: string;
}

export interface CheckpointTask {
  id: string;
  status: string;
  description?: string;
  command?: string;
}

export interface CheckpointSubagent {
  id: string;
  name: string;
  status: string;
  description?: string;
}

export interface CheckpointHostState {
  todos?: readonly CheckpointTodo[];
  runningWork?: readonly string[];
  backgroundTasks?: readonly CheckpointTask[];
  subagents?: readonly CheckpointSubagent[];
  recentFiles?: readonly (string | { path: string })[];
}

export interface CheckpointHostProjection {
  state: CheckpointHostState;
  text: string;
  counts: { todos: number; runningWork: number; backgroundTasks: number; subagents: number; recentFiles: number };
}

function hostLine(value: string, max = 300): string {
  // Cut the raw text first so an escape sequence is never split by the length cap.
  return value.replace(/[\r\n\t]+/g, " ").trim().slice(0, max)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function todoMark(status: string): string {
  if (status === "completed") return "x";
  if (status === "in-progress") return "~";
  if (status === "cancelled") return "-";
  return " ";
}

/**
 * Render the host-owned state as a deterministic checkpoint section. It is appended to the
 * summary after the model's own text and kept in the result metadata, so Todo, background tasks,
 * sub-agents and recent files survive a fold even when the model never mentioned them.
 */
export function renderHostProjection(input: CheckpointHostState | null | undefined): CheckpointHostProjection | null {
  if (!input) return null;
  const todos = (input.todos ?? [])
    .filter((todo) => todo && typeof todo.title === "string" && todo.title.trim() !== "")
    // As many steps as one `update_steps` call may carry, so a folded plan is never cut short.
    .slice(0, 24)
    .map((todo) => ({ title: hostLine(todo.title, 200), status: hostLine(String(todo.status ?? "pending"), 40) }));
  const runningWork = (input.runningWork ?? [])
    .filter((value): value is string => typeof value === "string" && value.trim() !== "")
    .slice(0, 20)
    .map((value) => hostLine(value, 300));
  const backgroundTasks = (input.backgroundTasks ?? [])
    .filter((task) => task && typeof task.id === "string" && task.id.trim() !== "")
    .slice(0, 20)
    .map((task) => ({
      id: hostLine(task.id, 80),
      status: hostLine(String(task.status ?? ""), 40),
      ...(typeof task.description === "string" && task.description.trim() ? { description: hostLine(task.description, 200) } : {}),
      ...(typeof task.command === "string" && task.command.trim() ? { command: hostLine(task.command, 200) } : {}),
    }));
  const subagents = (input.subagents ?? [])
    .filter((agent) => agent && typeof agent.id === "string" && agent.id.trim() !== "")
    .slice(0, 20)
    .map((agent) => ({
      id: hostLine(agent.id, 80),
      name: hostLine(String(agent.name ?? ""), 120),
      status: hostLine(String(agent.status ?? ""), 40),
      ...(typeof agent.description === "string" && agent.description.trim() ? { description: hostLine(agent.description, 200) } : {}),
    }));
  const seenFiles = new Set<string>();
  const recentFiles: string[] = [];
  for (const entry of input.recentFiles ?? []) {
    const raw = typeof entry === "string" ? entry : entry?.path;
    if (typeof raw !== "string" || !raw.trim()) continue;
    const line = hostLine(raw, 400);
    if (!line || seenFiles.has(line)) continue;
    seenFiles.add(line);
    recentFiles.push(line);
    if (recentFiles.length >= 20) break;
  }
  const counts = {
    todos: todos.length,
    runningWork: runningWork.length,
    backgroundTasks: backgroundTasks.length,
    subagents: subagents.length,
    recentFiles: recentFiles.length,
  };
  if (Object.values(counts).every((count) => count === 0)) return null;
  const lines: string[] = ["## Host Checkpoint", "<nexon:checkpoint_host>"];
  if (todos.length) {
    lines.push("Todos:");
    for (const todo of todos) lines.push(`- [${todoMark(todo.status)}] ${todo.title}`);
  }
  if (runningWork.length) {
    lines.push("Running work:");
    for (const item of runningWork) lines.push(`- ${item}`);
  }
  if (backgroundTasks.length) {
    lines.push("Background tasks:");
    for (const task of backgroundTasks) {
      const detail = task.description || task.command || "";
      lines.push(`- ${task.id} · ${task.status}${detail ? ` · ${detail}` : ""}`);
    }
  }
  if (subagents.length) {
    lines.push("Sub-agents:");
    for (const agent of subagents) {
      lines.push(`- ${agent.id} (${agent.name || "agent"}) · ${agent.status}${agent.description ? ` · ${agent.description}` : ""}`);
    }
  }
  if (recentFiles.length) {
    lines.push("Recent files:");
    for (const file of recentFiles) lines.push(`- ${file}`);
  }
  lines.push("</nexon:checkpoint_host>");
  return {
    state: {
      ...(todos.length ? { todos } : {}),
      ...(runningWork.length ? { runningWork } : {}),
      ...(backgroundTasks.length ? { backgroundTasks } : {}),
      ...(subagents.length ? { subagents } : {}),
      ...(recentFiles.length ? { recentFiles } : {}),
    },
    text: lines.join("\n"),
    counts,
  };
}

const CHECKPOINT_TODO_MARK: Record<string, string> = {
  " ": "pending",
  x: "completed",
  "~": "in-progress",
  "-": "cancelled",
};

/**
 * The step list a folded summary recorded in its Host Checkpoint, or null when the summary has
 * none. This is how the model's plan survives a fold: the update_steps calls that set it were
 * folded away, but the checkpoint kept the list the fold started from.
 */
export function hostCheckpointTodos(summary: string): { title: string; status: string }[] | null {
  // The host block is appended at the end of the summary; an earlier mention of the tag inside
  // model-written text must not be taken for it, so the last complete block wins.
  const open = "<nexon:checkpoint_host>";
  const close = "</nexon:checkpoint_host>";
  const end = summary.lastIndexOf(close);
  const start = end >= 0 ? summary.lastIndexOf(open, end) : -1;
  if (start < 0 || end < start) return null;
  const rows: { title: string; status: string }[] = [];
  let inTodos = false;
  for (const raw of summary.slice(start + open.length, end).split(/\r?\n/)) {
    const line = raw.trim();
    if (!inTodos) {
      if (line === "Todos:") inTodos = true;
      continue;
    }
    const match = /^- \[( |x|~|-)\] (.*)$/.exec(line);
    if (!match) {
      // Another section or the section's end closes the list.
      if (line !== "") break;
      continue;
    }
    const title = match[2].replace(/&(lt|gt|amp);/g, (whole, name: string) => (
      name === "lt" ? "<" : name === "gt" ? ">" : "&"
    )).trim().slice(0, 200);
    const status = CHECKPOINT_TODO_MARK[match[1]!] ?? "pending";
    if (title) rows.push({ title, status });
  }
  return rows.length > 0 ? rows : null;
}

const CANDIDATE_MEDIA_PLACEHOLDER = "[image omitted during compaction]";
const CANDIDATE_TOOL_PLACEHOLDER = "[tool output omitted during compaction]";

function stripMedia(items: ChatMessage[]): ChatMessage[] {
  return items.map((item) => {
    if (!Array.isArray(item.content)) return item;
    let changed = false;
    const content = item.content.map((part) => {
      if (part.type !== "image_url") return part;
      changed = true;
      return { type: "text" as const, text: CANDIDATE_MEDIA_PLACEHOLDER };
    });
    return changed ? { ...item, content } : item;
  });
}

function stripToolResults(items: ChatMessage[]): ChatMessage[] {
  return items.map((item) => {
    if (item.role !== "tool") return item;
    return { ...item, content: CANDIDATE_TOOL_PLACEHOLDER };
  });
}

function recentUserKept(items: ChatMessage[]): ChatMessage[] {
  return items.filter((item) => item.role === "user" && item.contextSnapshot === undefined && !isSummaryMessage(item)).slice(-2);
}

export type CompactionCandidate = "primary" | "strip_media" | "strip_old_tool_results" | "skeleton_recent_user";
export type CompactSource = "prefix" | "summarizer" | "isolated" | "precomputed" | "mechanical";

/**
 * How many messages a fold may keep beyond `keepRecent` when it swaps in a summary written in the
 * background: the response and tool rounds that arrived after the summary was written stay whole
 * in the tail, which is the point of a held summary. Beyond this the held text is stale and the
 * fold summarizes again.
 */
export const PRECOMPUTED_MAX_TAIL_EXTRA = 6;

export interface CompactionAdmissionDecision {
  candidate: CompactionCandidate;
  admitted: boolean;
  beforeTokens: number;
  afterTokens: number;
  budget: number | null;
  budgetKnown: boolean;
  measured: boolean;
  skipped: boolean;
  reason?: string;
}

export interface CompactionAdmissionOptions {
  /** Maximum tokens the compacted request may weigh. */
  budget?: number;
  /** Known context window; used with `reserveTokens` when `budget` is absent. */
  window?: number;
  /** Tokens kept free inside the window (the reply's allowance). */
  reserveTokens?: number;
  /** Local estimator for a candidate request; defaults to the transcript's own rule. */
  estimate?: (items: ChatMessage[]) => number;
  /** Injectable final-request measurement; overrides `estimate` when provided. */
  measure?: (items: ChatMessage[]) => number | Promise<number>;
  /** Called once per evaluated candidate with its admission decision. */
  onDecision?: (decision: CompactionAdmissionDecision) => void;
}

export interface CompactionUsage {
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens?: number;
}

/** How the retention window was decided for a fold. */
export interface RetentionDecision {
  /** `tokens` when a token budget was supplied; `messages` for the legacy count rule. */
  strategy: "messages" | "tokens";
  keepRecent: number;
  keepRecentTokens: number | null;
  /** Number of messages and estimated tokens left in the kept tail (system/summary excluded). */
  keptMessages: number;
  keptTokens: number;
  /** Index in the original transcript where the kept tail starts. */
  cutIndex: number;
  /** True when the token budget, rather than the message count, picked the earlier cut. */
  budgetConstrained: boolean;
}

/** How an over-long single turn was split into a history summary and a turn-prefix summary. */
export interface SplitTurnSummary {
  /** Index of the user message that starts the last turn. */
  spanStart: number;
  historyMessages: number;
  turnPrefixMessages: number;
  /** Both parts were rendered and merged into the summary message. */
  merged: boolean;
}

export interface CompactOptions {
  aggression?: number;
  /**
   * A summary written ahead of time (in the background, before the fold was due) for the prefix
   * ending at `cut`: `prefixKey` fingerprints `items.slice(0, cut)`. When that prefix still
   * matches, the fold keeps everything from `cut` on as its tail and swaps the text straight in
   * without another model call; a changed prefix or a tail that outgrew `tailLimitTokens` makes
   * the held text stale and the fold asks again.
   */
  precomputed?: { prefixKey: string; cut: number; text: string; tailLimitTokens?: number; prefixReused?: boolean } | null;
  /** Isolated-shape retry for the same candidate when the shared-prefix shape is refused. */
  isolatedSummarizer?: (older: ChatMessage[], previous: string) => Promise<string>;
  /** Host-owned state projected into the checkpoint without asking the model to repeat it. */
  hostProjection?: CheckpointHostState | (() => CheckpointHostState | null | undefined);
  /** Paired before/after measurement and final-request admission. */
  admission?: CompactionAdmissionOptions;
  /** Usage of the summary call, recorded in the result when the caller knows it. */
  usage?: CompactionUsage | null;
  /**
   * Token budget for the kept tail. When set, the kept tail must fit both this budget and
   * `keepRecent` messages (the more conservative of the two). Without it the legacy count rule
   * applies unchanged.
   */
  keepRecentTokens?: number;
  /** Token estimator for the retention window; defaults to the transcript's message estimate. */
  estimateTokens?: (items: ChatMessage[]) => number;
  /** Called with a readable reason when no candidate is admitted. */
  onRejected?: (reason: string) => void;
}

function resolveAdmissionBudget(admission?: CompactionAdmissionOptions): number | null {
  if (!admission) return null;
  if (typeof admission.budget === "number" && Number.isFinite(admission.budget) && admission.budget > 0) {
    return Math.floor(admission.budget);
  }
  if (typeof admission.window === "number" && Number.isFinite(admission.window) && admission.window > 0) {
    const reserve = typeof admission.reserveTokens === "number" && Number.isFinite(admission.reserveTokens) && admission.reserveTokens > 0
      ? admission.reserveTokens
      : 0;
    const budget = Math.floor(admission.window - reserve);
    return budget > 0 ? budget : null;
  }
  return null;
}

export interface CompactResult {
  items: ChatMessage[];
  removed: number;
  summaryChars: number;
  /** Copyable commands kept from the folded part (redacted). */
  commands: string[];
  /** Dead ends already ruled out in the folded part. */
  deadEnds: string[];
  /** Whether the summary request reused the main request's prefix. */
  prefixReused: boolean;
  /** Checkpoint protocol validation of the model-written summary. */
  checkpoint: CheckpointValidation;
  /** Which deterministic candidate produced this fold. */
  candidate: CompactionCandidate;
  /** Where the summary text came from. */
  source: CompactSource;
  /** Paired before/after footprint and the admission decision. */
  footprint: CompactionAdmissionDecision;
  tokensBefore: number;
  tokensAfter: number;
  /** Which retention rule chose the kept tail, and how large it was. */
  retention: RetentionDecision;
  /** Candidates evaluated in order before this fold was admitted. */
  candidatesEvaluated: CompactionCandidate[];
  /** Present when the last user turn was too long and its folded prefix got its own summary. */
  splitTurn?: SplitTurnSummary;
  /** Host projection included in the summary and metadata, when state was available. */
  host?: CheckpointHostProjection;
  /** Usage of the summary call, when the caller supplied it. */
  usage?: CompactionUsage;
}

/**
 * What a fold's shared-prefix request asks, appended after the conversation as its last user
 * message. It repeats what a stand-alone summary prompt asks for, so the reply has the same shape
 * whichever path wrote it — and it lives in the user message only: the system prompt and the tool
 * list must stay byte-for-byte what the main request sent, or the provider cannot reuse their
 * prefix. The last `keepRecent` messages are not summarized: they stay in the conversation as they
 * are, so naming them keeps the summary from repeating what the fold keeps anyway.
 */
export function foldInstruction(keepRecent: number): string {
  return [
    "The conversation above is being folded: its older part will be replaced by a summary. Write that summary now.",
    `The last ${keepRecent} messages are kept exactly as they are; summarize only what came before them.`,
    "Keep the task, the decisions, the files and commands that matter, the state of the work, and anything that must not be forgotten.",
    "Write the summary only: plain text, do not call tools, no preamble, no questions, no offer to help.",
    "Use these eight checkpoint sections, in this exact order and with these exact titles; when a section has nothing to say, write `(none)`:",
    ...CHECKPOINT_SECTIONS.map((section, index) => `${index + 1}. ${section}`),
    "Keep every constraint the person stated, and every command, path and decision the work depends on; carry a constraint in the words the person used.",
    "Keep a decision and an open question apart: an open question is not a decision, and must not be written as one.",
    "Anything the conversation says is finished but that was never run or checked goes under an explicit `unverified` mark, not among the things that are done.",
    "If the conversation already contains an earlier summary, merge it: keep what is still true, drop what is stale, and do not copy it as it is.",
    "Stay under 700 words.",
  ].join("\n");
}

/**
 * Writes a summary with the conversation already in hand: the caller sends the whole current
 * conversation as the main request does, adds `instruction` after it, and returns the model's
 * text. A failure, an empty answer or a tool call returns `""`, which lets the caller fall back.
 */
export type FoldPrefixSummarizer = (instruction: string, older?: ChatMessage[]) => Promise<string>;

/**
 * Fingerprint of the transcript a fold would summarize: everything before the cut. A background
 * summary is bound to this key so it is only swapped in for the exact conversation it describes;
 * appended messages after the cut do not change it, an edited or folded prefix does.
 */
export function foldPrefixKey(items: readonly ChatMessage[], cut: number): string {
  return createHash("sha1").update(JSON.stringify(items.slice(0, Math.max(0, cut)))).digest("hex");
}

/** Where a fold of `items` would cut, using the same rules as `compactTranscript`. */
export function foldCutIndex(
  items: readonly ChatMessage[],
  keepRecent: number,
  keepRecentTokens: number | undefined,
  estimate: (items: ChatMessage[]) => number = (list) => estimateMessagesTokens(list),
): number {
  if (items.length <= 2) return 0;
  let cut = safeCut(items as ChatMessage[], keepRecent);
  if (keepRecentTokens !== undefined) {
    const tokenCut = adjustSafeCut(items as ChatMessage[], tokenBudgetCut(items as ChatMessage[], keepRecentTokens, estimate));
    cut = adjustSafeCut(items as ChatMessage[], Math.max(cut, tokenCut));
    cut = Math.min(cut, Math.max(1, items.length - 1));
  }
  return cut;
}

/**
 * The last person-turn start a fold at `cut` would have to split off, or -1 when the fold keeps
 * that turn whole. Used to tell whether a precomputed summary can cover the fold at all.
 */
export function foldSplitStart(
  items: readonly ChatMessage[],
  cut: number,
  keepRecentTokens: number,
  estimate: (items: ChatMessage[]) => number = (list) => estimateMessagesTokens(list),
): number {
  if (!(keepRecentTokens > 0)) return -1;
  const spanStart = lastUserTurnStart(items as ChatMessage[], cut);
  if (spanStart < 1 || spanStart >= cut || spanStart - 1 <= 0 || cut - spanStart <= 0) return -1;
  return Math.round(estimate(items.slice(spanStart))) > keepRecentTokens ? spanStart : -1;
}

/**
 * Compact `items`: keep item 0 (system) + the last `keepRecent` items, and
 * replace the middle with a single user message. Returns null when there is
 * nothing worth compacting.
 *
 * `prefixSummarizer` is tried first: it asks for the summary on the main request's own prefix, so
 * the provider can reuse the cache that request left. When it cannot answer, `summarizer` writes
 * the summary from the older messages alone, and the mechanical serializer is the last resort.
 */
export function compactTranscript(
  items: ChatMessage[],
  keepRecent = 12,
  summarizer?: (older: ChatMessage[], previous: string) => Promise<string>,
  prefixSummarizer?: FoldPrefixSummarizer,
  options: CompactOptions = {},
): Promise<CompactResult | null> {
  const keepRecentTokens = positiveNumber(options.keepRecentTokens);
  if (items.length <= 2) return Promise.resolve(null);
  if (keepRecentTokens === undefined && items.length <= keepRecent + 2) return Promise.resolve(null);
  const retentionEstimate = options.estimateTokens ?? options.admission?.estimate ?? estimateMessagesTokens;
  const countCut = safeCut(items, keepRecent);
  let cut = countCut;
  let budgetConstrained = false;
  if (keepRecentTokens !== undefined) {
    const tokenCut = adjustSafeCut(items, tokenBudgetCut(items, keepRecentTokens, retentionEstimate));
    // Both rules are kept: the tail must fit the token budget and stay within keepRecent messages.
    budgetConstrained = tokenCut > countCut;
    cut = adjustSafeCut(items, Math.max(countCut, tokenCut));
  }
  if (keepRecentTokens !== undefined) cut = Math.min(cut, Math.max(1, items.length - 1));
  // A background summary anchors the cut it was written for. When the prefix up to that cut is
  // unchanged (messages after it may have grown), the fold keeps that tail as is, so the held
  // summary remains complete and valid — provided the tail still fits what this fold keeps.
  const pre = options.precomputed;
  const preText = typeof pre?.text === "string" ? pre.text.trim() : "";
  let preCut = -1;
  if (preText.length > 0 && typeof pre?.prefixKey === "string" && Number.isInteger(pre?.cut) && pre.cut > 2 && pre.cut < items.length) {
    const anchored = adjustSafeCut(items, pre.cut);
    // A cut that would split the last person turn needs two summaries, which a held text cannot
    // stand in for; it must not move the fold's cut either.
    const splitAtAnchor = keepRecentTokens !== undefined
      ? foldSplitStart(items, anchored, keepRecentTokens, retentionEstimate)
      : -1;
    if (anchored === pre.cut && splitAtAnchor < 0 && pre.prefixKey === foldPrefixKey(items, anchored)) {
      // The held summary describes everything before `anchored`. Keep that tail only while it:
      //  - holds no more than the kept count plus the response rounds that arrived since (a cut
      //    must not grow into keeping the whole conversation after many tool rounds);
      //  - fits the current tail token budget and any explicit limit the caller gave the summary.
      const tailMessages = items.length - anchored;
      const tailTokens = Math.round(retentionEstimate(items.slice(anchored)));
      const explicitLimit = typeof pre.tailLimitTokens === "number" && pre.tailLimitTokens > 0 ? pre.tailLimitTokens : Number.POSITIVE_INFINITY;
      const currentLimit = keepRecentTokens !== undefined ? keepRecentTokens : Number.POSITIVE_INFINITY;
      if (tailMessages <= keepRecent + PRECOMPUTED_MAX_TAIL_EXTRA && tailTokens <= Math.min(explicitLimit, currentLimit)) {
        cut = anchored;
        preCut = anchored;
      }
    }
  }
  const older = items.slice(1, cut);
  const baseKept = pruneKeptImages(items.slice(cut));
  if (older.length === 0) return Promise.resolve(null);
  const retention: RetentionDecision = {
    strategy: keepRecentTokens === undefined ? "messages" : "tokens",
    keepRecent,
    keepRecentTokens: keepRecentTokens ?? null,
    keptMessages: baseKept.length,
    keptTokens: Math.max(0, Math.round(retentionEstimate(baseKept))),
    cutIndex: cut,
    budgetConstrained,
  };
  // When the token budget cuts inside the last user turn, split the folded part into a history
  // summary and a summary of that turn's prefix, then merge them into one summary message.
  const spanStart = keepRecentTokens !== undefined ? foldSplitStart(items, cut, keepRecentTokens, retentionEstimate) : -1;
  const split = spanStart >= 1 && spanStart < cut
    && spanStart - 1 > 0 && cut - spanStart > 0
    && Math.round(retentionEstimate(items.slice(spanStart))) > keepRecentTokens!
    ? { spanStart, historyCount: spanStart - 1, turnPrefixCount: cut - spanStart }
    : null;
  const splitTurn: SplitTurnSummary | undefined = split
    ? {
      spanStart: split.spanStart,
      historyMessages: split.historyCount,
      turnPrefixMessages: split.turnPrefixCount,
      merged: true,
    }
    : undefined;
  const TURN_PREFIX_LABEL = "Current turn prefix (folded into the tail summary):";
  const aggression = Math.max(0, Math.min(4, Math.floor(options.aggression ?? 0)));
  const clipped = clipMessagesForSummary(older, aggression);
  const commands = extractSummaryCommands(older);
  const deadEnds = extractSummaryDeadEnds(older);
  const images = extractSummaryImages(older);

  // What an earlier fold left behind, for a model-written summary to fold in. It sits at index 1,
  // right after the system prompt, and it is part of `older` as well: the mechanical summary
  // already carries it, so it is passed on rather than prepended. A pointer to the journal belongs
  // to the newest summary alone, so it is not carried into the next one.
  const previousText = typeof items[1]?.content === "string" ? items[1].content : "";
  const previous = !isSummaryMessage(items[1]) ? ""
    : stripJournalPointer(previousText.startsWith(SUM_PREFIX)
      ? previousText.slice(SUM_PREFIX.length)
      : previousText.slice(LEGACY_SUM_PREFIX.length));
  const replaced = JSON.stringify(older).length;
  // A background summary describes the transcript as of the cut it was written for. Kept messages
  // that later changed (or the cut moving) make its prefix fingerprint differ: then it is ignored.
  const precomputedText = preText;
  const precomputedMatches = preCut >= 0;
  const hostState = typeof options.hostProjection === "function" ? options.hostProjection() : options.hostProjection;
  const host = renderHostProjection(hostState);
  const admission = options.admission;
  const budget = resolveAdmissionBudget(admission);
  const estimate = admission?.estimate ?? ((list: ChatMessage[]) => estimateMessagesTokens(list));
  const measure = async (list: ChatMessage[]): Promise<{ tokens: number; measured: boolean }> => {
    if (admission?.measure) {
      try {
        const value = await admission.measure(list);
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
          return { tokens: Math.round(value), measured: true };
        }
      } catch {
        // A failed measurement falls back to the local estimate and says it was not measured.
      }
    }
    return { tokens: Math.max(0, Math.round(estimate(list))), measured: false };
  };

  const buildPrimary = async (verbatim: boolean): Promise<{ raw: string; source: CompactSource }> => {
    if (split) {
      const historyClipped = clipMessagesForSummary(older.slice(0, split.historyCount), aggression);
      const turnClipped = clipMessagesForSummary(older.slice(split.historyCount), aggression);
      const mechanicalParts = (): { raw: string; source: CompactSource } => ({
        raw: `${summarize(historyClipped, verbatim)}\n\n${TURN_PREFIX_LABEL}\n${summarize(turnClipped, verbatim)}`,
        source: "mechanical",
      });
      if (!summarizer) return mechanicalParts();
      try {
        const historyRaw = (await summarizer(historyClipped, previous)).trim();
        const turnRaw = (await summarizer(turnClipped, "")).trim();
        if (historyRaw || turnRaw) {
          const history = historyRaw || summarize(historyClipped, verbatim);
          const turn = turnRaw || summarize(turnClipped, verbatim);
          return { raw: `${history}\n\n${TURN_PREFIX_LABEL}\n${turn}`, source: "summarizer" };
        }
      } catch {
        // Fall back to the mechanical two-part summary.
      }
      return mechanicalParts();
    }
    const base = summarize(clipped, verbatim);
    // A summary already written for this exact cut is the cheapest of all: no model call now.
    if (precomputedMatches && verbatim && aggression === 0) {
      return { raw: precomputedText, source: "precomputed" };
    }
    // The shared-prefix request comes first: it is the one the provider can answer from the cache
    // the main request just left. A refusal, an empty answer or a tool call is not a summary, and
    // the older-message path below still has its chance. The short-form fallback is a second ask
    // with the messages shortened, so it cannot reuse that request's prefix and skips this path.
    // An aggressive fold (overflow recovery) skips it too: the shared prefix is the oversized
    // request that just failed, and the clipped older messages are what must be sent instead.
    if (prefixSummarizer && verbatim && aggression === 0) {
      try {
        const shared = (await prefixSummarizer(foldInstruction(keepRecent), older)).trim();
        if (shared) return { raw: shared, source: "prefix" };
      } catch {
        // The shared-prefix shape was refused: retry the same candidate in an isolated shape.
        if (options.isolatedSummarizer) {
          try {
            const isolated = await options.isolatedSummarizer(clipped, previous);
            if (isolated && isolated.trim()) return { raw: isolated.trim(), source: "isolated" };
          } catch {
            // Fall through to the stand-alone summary, then to the mechanical one.
          }
        }
      }
    }
    if (!summarizer) return { raw: base, source: "mechanical" };
    try {
      const llm = await summarizer(clipped, previous);
      if (llm && llm.trim()) return { raw: llm.trim(), source: "summarizer" };
      return { raw: base, source: "mechanical" };
    } catch {
      return { raw: base, source: "mechanical" }; // fall back to mechanical
    }
  };

  const decide = (
    candidate: CompactionCandidate,
    beforeTokens: number,
    after: { tokens: number; measured: boolean },
  ): CompactionAdmissionDecision => {
    if (budget === null) {
      const decision: CompactionAdmissionDecision = {
        candidate, admitted: true, beforeTokens, afterTokens: after.tokens,
        budget: null, budgetKnown: false, measured: after.measured, skipped: true, reason: "budget_unknown",
      };
      admission?.onDecision?.(decision);
      return decision;
    }
    if (after.tokens <= budget) {
      const decision: CompactionAdmissionDecision = {
        candidate, admitted: true, beforeTokens, afterTokens: after.tokens,
        budget, budgetKnown: true, measured: after.measured, skipped: false,
      };
      admission?.onDecision?.(decision);
      return decision;
    }
    const decision: CompactionAdmissionDecision = {
      candidate, admitted: false, beforeTokens, afterTokens: after.tokens,
      budget, budgetKnown: true, measured: after.measured, skipped: false,
      reason: `${candidate} needs ${after.tokens} tokens, over budget ${budget}`,
    };
    admission?.onDecision?.(decision);
    return decision;
  };

  const candidatesEvaluated: CompactionCandidate[] = [];

  const finishWithAdmission = async (
    candidate: CompactionCandidate,
    raw: string,
    source: CompactSource,
    kept: ChatMessage[],
    candidateCommands: string[],
    candidateDeadEnds: string[],
    candidateImages: string[],
    beforeTokens: number,
  ): Promise<{ result: CompactResult } | { rejected: CompactionAdmissionDecision } | null> => {
    if (!candidatesEvaluated.includes(candidate)) candidatesEvaluated.push(candidate);
    const validation = parseCheckpointSummary(raw);
    const body = withSummarySections(raw, candidateCommands, candidateDeadEnds, candidateImages);
    const full = SUM_PREFIX + body + (host ? `\n\n${host.text}` : "");
    // A summary that is not smaller than what it replaced has lost the point of folding: return
    // nothing, so the caller leaves the conversation alone rather than swapping it for something
    // as long. What it replaced is measured as the request would carry it, tool calls included.
    if (full.length >= replaced) return null;
    const nextItems: ChatMessage[] = [items[0], { role: "user", content: full }, ...kept];
    const after = await measure(nextItems);
    const decision = decide(candidate, beforeTokens, after);
    if (!decision.admitted) return { rejected: decision };
    const parsed = parseSummarySections(full);
    const allCommands = uniqueLines([...parsed.commands, ...candidateCommands], 20, 400);
    const allDeadEnds = uniqueLines([...parsed.deadEnds, ...candidateDeadEnds], 20, 300);
    return {
      result: {
        items: nextItems,
        removed: items.length - nextItems.length,
        summaryChars: full.length,
        commands: allCommands,
        deadEnds: allDeadEnds,
        prefixReused: source === "prefix" || (source === "precomputed" && options.precomputed?.prefixReused === true),
        checkpoint: validation,
        candidate,
        source,
        footprint: decision,
        tokensBefore: beforeTokens,
        tokensAfter: after.tokens,
        retention,
        candidatesEvaluated: [...candidatesEvaluated],
        ...(candidate === "primary" && splitTurn ? { splitTurn } : {}),
        ...(host ? { host } : {}),
        ...(options.usage ? { usage: options.usage } : {}),
      },
    };
  };

  return (async () => {
    const before = await measure(items);
    const beforeTokens = before.tokens;
    const primaryBuild = await buildPrimary(true);
    let primary = await finishWithAdmission(
      "primary", primaryBuild.raw, primaryBuild.source, baseKept, commands, deadEnds, images, beforeTokens,
    );
    if (!primary) {
      const shortBuild = await buildPrimary(false);
      primary = await finishWithAdmission(
        "primary", shortBuild.raw, shortBuild.source, baseKept, commands, deadEnds, images, beforeTokens,
      );
    }
    if (primary && "result" in primary) return primary.result;
    let lastDecision: CompactionAdmissionDecision | null = primary && "rejected" in primary ? primary.rejected : null;
    if (budget === null) {
      // Without a budget there is no admission to satisfy; keep the old behavior of leaving an
      // oversized summary alone rather than silently degrading the candidate chain.
      return null;
    }
    const candidates: Array<{ name: CompactionCandidate; older: ChatMessage[]; kept: ChatMessage[] }> = [
      { name: "strip_media", older: stripMedia(older), kept: stripMedia(baseKept) },
      { name: "strip_old_tool_results", older: stripToolResults(stripMedia(older)), kept: stripToolResults(stripMedia(baseKept)) },
      { name: "skeleton_recent_user", older: clipMessagesForSummary(stripToolResults(stripMedia(older)), 3), kept: recentUserKept(stripMedia(baseKept)) },
    ];
    for (const candidate of candidates) {
      const candidateCommands = extractSummaryCommands(candidate.older);
      const candidateDeadEnds = extractSummaryDeadEnds(candidate.older);
      const candidateImages = extractSummaryImages(candidate.older);
      for (const verbatim of [true, false]) {
        const raw = summarize(candidate.older, verbatim);
        const outcome = await finishWithAdmission(
          candidate.name, raw, "mechanical", candidate.kept, candidateCommands, candidateDeadEnds, candidateImages, beforeTokens,
        );
        if (!outcome) continue;
        if ("result" in outcome) return outcome.result;
        lastDecision = outcome.rejected;
      }
    }
    const reason = lastDecision
      ? `compaction rejected: ${lastDecision.candidate} left the request at ${lastDecision.afterTokens} tokens, over budget ${lastDecision.budget}`
      : "compaction rejected: no candidate produced a summary smaller than the folded messages";
    options.onRejected?.(reason);
    return null;
  })();
}

/** The metadata file a fork or side branch carries when a branch summary was generated. */
export const BRANCH_SUMMARY_FILE = "branch-summary.json";
export const BRANCH_SUMMARY_PREFIX = "[nexon] summary of the branch this conversation was cut from (context only; not a new user request):";
export const HANDOFF_SUMMARY_PREFIX = "[nexon] handoff context from the previous conversation (background only; it grants no new permission and the current user request wins):";
export const BRANCH_SUMMARY_MAX_CHARS = 8_000;

export type BranchSummaryReason = "fork" | "side" | "return" | "handoff";
export type BranchSummarySource = "summarizer" | "mechanical";

export interface BranchSummaryInfo {
  /** The session whose continuation was left behind. */
  source: string;
  reason: BranchSummaryReason;
  beforeUserMessage: number | null;
}

export interface BranchSummaryRecord {
  version: 1;
  source: string;
  reason: BranchSummaryReason;
  before_user_message: number | null;
  summary: string;
  tokens: number;
  summary_source: BranchSummarySource;
  message_count: number;
  created_at: number;
}

/**
 * Summarize the branch being left, optionally with an injected summarizer. The mechanical
 * serializer is deterministic and needs no model, so a fork never depends on a live provider.
 * Returns null when there is nothing worth carrying.
 */
export function summarizeBranchMessages(
  items: readonly ChatMessage[],
  info: BranchSummaryInfo,
  options: { summarizer?: (items: ChatMessage[], info: BranchSummaryInfo) => string; maxChars?: number } = {},
): BranchSummaryRecord | null {
  const source = items.filter((item) => item.role !== "system");
  if (source.length === 0) return null;
  let summary = "";
  let summarySource: BranchSummarySource = "mechanical";
  if (options.summarizer) {
    try {
      const raw = options.summarizer([...source], info);
      if (typeof raw === "string" && raw.trim()) {
        summary = raw.trim();
        summarySource = "summarizer";
      }
    } catch {
      // A summarizer that fails never blocks a fork; the deterministic summary stands in.
    }
  }
  if (!summary) summary = summarize([...source], true);
  const redacted = redactSecretsWithCount(summary).text.trim();
  if (!redacted) return null;
  const maxChars = positiveNumber(options.maxChars) ?? BRANCH_SUMMARY_MAX_CHARS;
  const bounded = redacted.length > maxChars
    ? `${redacted.slice(0, maxChars)}\n[nexon] branch summary truncated.`
    : redacted;
  return {
    version: 1,
    source: info.source,
    reason: info.reason,
    before_user_message: info.beforeUserMessage,
    summary: bounded,
    tokens: estimateTextTokens(bounded),
    summary_source: summarySource,
    message_count: source.length,
    created_at: Date.now(),
  };
}

/** What the new branch's request carries in its trailing context for the branch it left. */
export function branchSummaryContextText(record: BranchSummaryRecord): string {
  const prefix = record.reason === "handoff" ? HANDOFF_SUMMARY_PREFIX : BRANCH_SUMMARY_PREFIX;
  return `${prefix}\n${record.summary}`;
}

/** Read and validate a persisted branch summary, or null when the session has none. */
export function readBranchSummaryMetadata(sessionDir: string): BranchSummaryRecord | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(sessionDir, BRANCH_SUMMARY_FILE), "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const row = raw as Record<string, unknown>;
    if (row.version !== 1 || typeof row.summary !== "string" || !row.summary.trim()) return null;
    if (typeof row.source !== "string" || !row.source) return null;
    if (row.reason !== "fork" && row.reason !== "side" && row.reason !== "return" && row.reason !== "handoff") return null;
    if (row.summary_source !== "summarizer" && row.summary_source !== "mechanical") return null;
    return {
      version: 1,
      source: row.source,
      reason: row.reason,
      before_user_message: typeof row.before_user_message === "number" ? row.before_user_message : null,
      summary: row.summary,
      tokens: typeof row.tokens === "number" && Number.isFinite(row.tokens) ? row.tokens : 0,
      summary_source: row.summary_source,
      message_count: typeof row.message_count === "number" && Number.isFinite(row.message_count) ? row.message_count : 0,
      created_at: typeof row.created_at === "number" && Number.isFinite(row.created_at) ? row.created_at : 0,
    };
  } catch {
    return null;
  }
}
