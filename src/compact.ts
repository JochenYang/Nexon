import fs from "node:fs";
import path from "node:path";
import { isUtf8 } from "node:buffer";
import { findSecret, redactSecretsWithCount } from "./memory.js";
import { isCredentialTarget, resolvePath } from "./tools/paths.js";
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

/** Find the last safe cut index: never split an assistant tool_call group. */
function safeCut(items: ChatMessage[], keepRecent: number): number {
  let cut = Math.max(1, items.length - keepRecent);
  // If item at `cut` is a tool result whose call is before the cut, move cut back
  // to include the assistant call. If item at `cut-1` is an assistant with
  // tool_calls whose results are at/after cut, move cut back to that assistant.
  const prev = items[cut - 1];
  if (prev?.role === "assistant" && prev.tool_calls?.length) {
    // keep the whole call+result group: move cut back to the assistant
    cut = cut - 1;
  }
  if (items[cut]?.role === "tool") {
    const id = items[cut].tool_call_id;
    const owner = items.findIndex((m) => m.role === "assistant" && m.tool_calls?.some((c) => c.id === id));
    if (owner >= 0 && owner < cut) cut = owner;
  }
  return Math.max(1, cut);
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
    "Use these sections, in this order; when a section has nothing to say, write `(none)`:",
    "1. Primary request and intent",
    "2. Key technical concepts",
    "3. Files and code sections (the paths, and what matters in each)",
    "4. Decisions settled, and questions still open",
    "5. Errors and fixes",
    "6. Pending tasks",
    "7. Current work",
    "8. Next step",
    "9. Commands worth reusing (copyable command shapes only; name the credential source, never its value)",
    "10. Dead ends already ruled out",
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
  options: {
    aggression?: number;
    /** Isolated-shape retry for the same candidate when the shared-prefix shape is refused. */
    isolatedSummarizer?: (older: ChatMessage[], previous: string) => Promise<string>;
  } = {},
): Promise<CompactResult | null> {
  if (items.length <= keepRecent + 2) return Promise.resolve(null);
  const cut = safeCut(items, keepRecent);
  const older = items.slice(1, cut);
  const kept = pruneKeptImages(items.slice(cut));
  if (older.length === 0) return Promise.resolve(null);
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
  let prefixReused = false;
  const build = async (verbatim: boolean): Promise<string> => {
    const base = summarize(clipped, verbatim);
    // The shared-prefix request comes first: it is the one the provider can answer from the cache
    // the main request just left. A refusal, an empty answer or a tool call is not a summary, and
    // the older-message path below still has its chance. The short-form fallback is a second ask
    // with the messages shortened, so it cannot reuse that request's prefix and skips this path.
    // An aggressive fold (overflow recovery) skips it too: the shared prefix is the oversized
    // request that just failed, and the clipped older messages are what must be sent instead.
    if (prefixSummarizer && verbatim && aggression === 0) {
      try {
        const shared = (await prefixSummarizer(foldInstruction(keepRecent), older)).trim();
        if (shared) {
          prefixReused = true;
          return SUM_PREFIX + withSummarySections(shared, commands, deadEnds, images);
        }
      } catch {
        // The shared-prefix shape was refused: retry the same candidate in an isolated shape.
        if (options.isolatedSummarizer) {
          try {
            const isolated = await options.isolatedSummarizer(clipped, previous);
            if (isolated && isolated.trim()) {
              prefixReused = false;
              return SUM_PREFIX + withSummarySections(isolated.trim(), commands, deadEnds, images);
            }
          } catch {
            // Fall through to the stand-alone summary, then to the mechanical one.
          }
        }
      }
    }
    if (!summarizer) return SUM_PREFIX + withSummarySections(base, commands, deadEnds, images);
    try {
      const llm = await summarizer(clipped, previous);
      prefixReused = false;
      return SUM_PREFIX + withSummarySections(llm && llm.trim() ? llm.trim() : base, commands, deadEnds, images);
    } catch {
      return SUM_PREFIX + withSummarySections(base, commands, deadEnds, images); // fall back to mechanical
    }
  };

  // A summary that is not smaller than what it replaced has lost the point of folding: return
  // nothing, so the caller leaves the conversation alone rather than swapping it for something
  // as long. What it replaced is measured as the request would carry it, tool calls included.
  const replaced = JSON.stringify(older).length;
  const finish = (summary: string, reused: boolean): CompactResult | null => {
    if (summary.length >= replaced) return null;
    const parsed = parseSummarySections(summary);
    const allCommands = uniqueLines([...parsed.commands, ...commands], 20, 400);
    const allDeadEnds = uniqueLines([...parsed.deadEnds, ...deadEnds], 20, 300);
    return {
      items: [items[0], { role: "user", content: summary }, ...kept],
      removed: older.length - 1,
      summaryChars: summary.length,
      commands: allCommands,
      deadEnds: allDeadEnds,
      prefixReused: reused,
    };
  };

  return build(true).then(async (summary) => {
    // Keeping the person's words made the summary as long as what it replaced: a fold has to make
    // the conversation smaller, so the short form of their messages is used instead.
    if (summary.length < replaced) return finish(summary, prefixReused);
    prefixReused = false;
    return finish(await build(false), prefixReused);
  });
}
