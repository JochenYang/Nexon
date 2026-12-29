import crypto from "node:crypto";
import { inspectCommand } from "./policy.js";
import { MAX_ARTIFACT_BYTES, artifactReceiptText, writeArtifact, type ArtifactReceipt } from "./artifacts.js";
import type { ChatMessage, RequestPrefix } from "./types.js";

/**
 * Pure context-management helpers extracted from `agent.ts` so the ReAct loop class stays focused.
 * They have no Agent instance state; `agent.ts` re-exports the public names so existing importers
 * of `./agent.js` are unchanged.
 */

/**
 * Strict read-only shell check built on policy.ts's own command classifier (`inspectCommand`),
 * so command wrappers, redirections, substitutions, `uniq` two-arg writes, `sort --output`,
 * `git branch -f`, bare `git stash`, `./grep` and `find -exec` are all refused by the same
 * rules that govern autonomous permissions. Extra exclusions cover git external diff/pager
 * hooks and `shopt -s` state changes that policy treats as non-mutating.
 */
export function isReadOnlyShellCommand(command: string): boolean {
  const text = String(command ?? "").trim();
  if (!text || text.length > 4000) return false;
  // Reject single '&' backgrounding (policy segments treat it as separator without flagging mutating).
  if (/(?:^|[^&])&(?!&)/.test(text)) return false;
  // Match flag spellings after stripping quotes/backslash escapes so `"--ext-"diff` or `--ext\-diff`
  // cannot slip past the check and expand to an external diff/pager hook inside bash.
  const unquoted = text.replace(/["'\\]/g, "");
  if (/\bshopt\s+-\w*[su]\w*/i.test(unquoted)) return false;
  if (/git\b[^\n;|]*--(?:ext-diff|textconv)\b/.test(unquoted) || /git\s+grep\b[^\n;|]*\s-O\S*/.test(unquoted)) return false;
  // Every command leader must be a bare PATH name, never `./grep` or `bin/cat` (which could name a
  // malicious executable planted inside the repository with a familiar basename).
  for (const rawPart of text.split(/\|\||&&|\||;|\n/)) {
    const words = rawPart.trim().match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g);
    if (!words || words.length === 0) continue;
    const first = words[0]!.replace(/^["']|["']$/g, "");
    if (first === "command") {
      const flag = (words[1] ?? "").replace(/^["']|["']$/g, "");
      if (flag !== "-v" && flag !== "-V") return false;
      const target = (words[2] ?? "").replace(/^["']|["']$/g, "");
      if (/[\\/]/.test(target)) return false;
      continue;
    }
    if (/[\\/]/.test(first)) return false;
  }
  try {
    const facts = inspectCommand(text);
    return facts.mutating === false && facts.opaqueWrite !== true && facts.destructive !== true;
  } catch {
    return false;
  }
}

/** Whether a bash command line names git subcommands that can move HEAD, refs or the index. */
export function bashTouchesGitRefs(command: string): boolean {
  if (!/\bgit\b/.test(command)) return false;
  return /\bgit\s+(?:-C\s+\S+\s+)?(?:commit|checkout|switch|branch|reset|rebase|merge|cherry-pick|revert|tag|add|stage|restore|stash|fetch|pull|push|worktree|update-ref|gc|prune)\b/.test(command);
}

/**
 * Step size (approximate tokens) between two step-wise tool-result folding passes while the model's
 * context window is unknown. With a window the passes are placed by how full the context is
 * instead (`toolResultFoldDue`); this step only keeps an unknown window in check.
 */
export const TOOL_RESULT_FOLD_STEP_TOKENS = 64_000;

/**
 * Where the step fold starts with a known window: this share of the compaction threshold, so 68%
 * of the window at the default 85%. A pass rewrites old messages, and a provider's prefix cache
 * ends at the first message that changed, so the request after a pass is billed whole again. That
 * price is worth paying only to keep a nearly full conversation away from a summarizing
 * compaction; lower down, nothing is rewritten and the cache keeps hitting.
 */
export const TOOL_RESULT_FOLD_START_RATIO = 0.8;

/**
 * The least a pass may take out of the conversation, in the meter's tokens. A smaller saving is
 * charged once as a whole-context cache miss and earned back a few hundred tokens per request.
 */
export const TOOL_RESULT_FOLD_MIN_SAVED_TOKENS = 16_000;

/**
 * With a known window the minimum grows with the conversation: this share of the compaction
 * threshold, since the cache rebuild a pass costs grows with it too.
 */
export const TOOL_RESULT_FOLD_MIN_SAVED_RATIO = 0.1;

/** Whether a step fold pass is due before the next call. */
export function toolResultFoldDue(input: {
  /** The context as the meter shows it. */
  contextTokens: number;
  /** Where summarizing compaction starts; 0 when the window is unknown. */
  compactThreshold: number;
  /** The transcript's local estimate at this pass. */
  estimatedTokens: number;
  /** The local estimate after the last due pass; 0 before the first. */
  anchorTokens: number;
}): boolean {
  if (input.compactThreshold > 0) return input.contextTokens >= Math.floor(input.compactThreshold * TOOL_RESULT_FOLD_START_RATIO);
  return input.anchorTokens > 0 && input.estimatedTokens - input.anchorTokens >= TOOL_RESULT_FOLD_STEP_TOKENS;
}

function foldBudget(input: { contextTokens: number; compactThreshold: number; estimatedTokens: number }) {
  // Whole-request overhead (tools, media, prompt) cannot be recovered by folding plain text.
  const scale = input.contextTokens > 0 && input.estimatedTokens > 0 ? Math.min(1, input.contextTokens / input.estimatedTokens) : 1;
  const minSavedTokens = Math.max(TOOL_RESULT_FOLD_MIN_SAVED_TOKENS, Math.round(input.compactThreshold * TOOL_RESULT_FOLD_MIN_SAVED_RATIO));
  return { scale, minSavedTokens };
}

export function toolResultFoldTarget(input: Parameters<typeof foldBudget>[0]): number {
  const { scale, minSavedTokens } = foldBudget(input);
  return Math.ceil(minSavedTokens / scale);
}

/**
 * Whether a due pass is worth what it costs: one whole-context cache miss. The saving a plan
 * promises is in the transcript's local estimate and is read in the meter's units here.
 */
export function decideToolResultFold(input: {
  contextTokens: number;
  compactThreshold: number;
  estimatedTokens: number;
  anchorTokens: number;
  /** What the planned pass takes out, in the transcript's local estimate. */
  savableTokens: number;
}): { fold: boolean; due: boolean; savedTokens: number; minSavedTokens: number } {
  const due = toolResultFoldDue(input);
  const { scale, minSavedTokens } = foldBudget(input);
  const savedTokens = input.savableTokens * scale;
  return { fold: due && savedTokens >= minSavedTokens, due, savedTokens, minSavedTokens };
}

const FOLDED_TOOL_MARKER = "[nexon:folded-tool]";
/** An upper bound for what one folded message keeps: its receipt, a head and a tail. */
const FOLDED_RECEIPT_CHARS = 1600;
const FOLDED_RECEIPT_TOKENS = 500;

/** What one pass of the step fold would rewrite, found without touching the disk. */
export interface ToolResultFoldPlan {
  /** Indexes of the tool messages the pass would fold, in order. */
  indexes: number[];
  /** The characters the pass takes out of the transcript. */
  savedChars: number;
  /** The same saving in the transcript's own token estimate. */
  savedTokens: number;
}

/**
 * List the oversized OLD tool results a pass would fold: outside the recent tail, over the line and
 * not folded before. Only lengths are read, so a pass can be judged before anything is written. A
 * result too large for an artifact is left out: the pass could not store it, so it promises nothing.
 */
export function planToolResultFold(
  items: readonly ChatMessage[],
  opts: { keepRecentItems: number; minChars: number; targetTokens?: number },
): ToolResultFoldPlan {
  const keepRecent = Math.max(1, Math.floor(opts.keepRecentItems));
  const minChars = Math.max(500, Math.floor(opts.minChars));
  const cutoff = Math.max(0, items.length - keepRecent);
  const indexes: number[] = [];
  let savedChars = 0;
  let savedTokens = 0;
  // Stop at the newest suffix that pays for the pass, leaving the longest cached prefix intact.
  for (let index = cutoff - 1; index >= 0; index--) {
    const msg = items[index];
    if (msg.role !== "tool" || typeof msg.content !== "string") continue;
    if (msg.content.length < minChars || msg.content.length > MAX_ARTIFACT_BYTES) continue;
    if (msg.content.includes(FOLDED_TOOL_MARKER) || Buffer.byteLength(msg.content) > MAX_ARTIFACT_BYTES) continue;
    indexes.push(index);
    savedChars += Math.max(0, msg.content.length - FOLDED_RECEIPT_CHARS);
    savedTokens += Math.max(0, textTokens(msg.content) - FOLDED_RECEIPT_TOKENS);
    if (opts.targetTokens !== undefined && savedTokens >= opts.targetTokens) break;
  }
  return { indexes: indexes.reverse(), savedChars, savedTokens };
}

/**
 * Run a planned pass: each listed result is written to an artifact file first so nothing is lost,
 * then its body is replaced by a bounded head/tail preview plus the receipt that says how to read
 * the file back. A result whose write fails stays whole.
 */
export function applyToolResultFold(
  items: readonly ChatMessage[],
  plan: ToolResultFoldPlan,
  opts: { sessionDir: string },
): { changed: boolean; items: ChatMessage[]; foldedCount: number; savedChars: number } {
  const wanted = new Set(plan.indexes);
  let changed = false;
  let foldedCount = 0;
  let savedChars = 0;
  const next = items.map((msg, index) => {
    if (!wanted.has(index) || msg.role !== "tool" || typeof msg.content !== "string") return msg;
    // The plan may have been made against an older transcript: a folded message is never folded twice.
    if (msg.content.includes(FOLDED_TOOL_MARKER)) return msg;
    let receipt: ArtifactReceipt | undefined;
    try {
      receipt = writeArtifact(opts.sessionDir, msg.content);
    } catch {
      return msg; // Could not persist full output: never drop information.
    }
    if (!receipt) return msg;
    const head = msg.content.slice(0, 240);
    const tail = msg.content.slice(-240);
    const replacement = `${FOLDED_TOOL_MARKER} older tool output folded (${msg.content.length} chars; full text saved so you do not need to re-run the command unless the artifact is unreadable):`
      + `\n${artifactReceiptText(receipt, receipt.path)}`
      + `\n--- head ---\n${head}\n--- tail ---\n${tail}`;
    changed = true;
    foldedCount += 1;
    savedChars += Math.max(0, msg.content.length - replacement.length);
    return { ...msg, content: replacement };
  });
  return { changed, items: changed ? next : [...items], foldedCount, savedChars };
}

/**
 * Pure step-wise fold of oversized OLD tool results, keeping recent items and tool_call pairings
 * intact: the plan and the pass in one call, for a caller that has already decided to fold.
 * Already-folded messages carry a marker and are skipped so repeated calls are idempotent.
 */
export function foldOldToolResults(
  items: readonly ChatMessage[],
  opts: { keepRecentItems: number; minChars: number; sessionDir: string },
): { changed: boolean; items: ChatMessage[]; foldedCount: number; savedChars: number } {
  return applyToolResultFold(items, planToolResultFold(items, opts), { sessionDir: opts.sessionDir });
}

/**
 * A token count by the transcript's own rule: an ASCII character is a quarter of a token, every
 * other code point one. The result report uses it so "too long" means the same thing here as it
 * does everywhere else the session measures a conversation.
 */
export function textTokens(text: string): number {
  let tokens = 0;
  for (const character of text) tokens += (character.codePointAt(0) ?? 0) < 0x80 ? 0.25 : 1;
  return Math.round(tokens);
}

/** The first `maxTokens` tokens of a text. */
export function headTokens(text: string, maxTokens: number): string {
  let used = 0;
  let at = 0;
  for (const character of text) {
    const cost = (character.codePointAt(0) ?? 0) < 0x80 ? 0.25 : 1;
    if (used + cost > maxTokens) break;
    used += cost;
    at += character.length;
  }
  return text.slice(0, at);
}

/** The last `maxTokens` tokens of a text. */
export function tailTokens(text: string, maxTokens: number): string {
  let used = 0;
  const kept: string[] = [];
  const characters = Array.from(text);
  for (let i = characters.length - 1; i >= 0; i -= 1) {
    const character = characters[i];
    const cost = (character.codePointAt(0) ?? 0) < 0x80 ? 0.25 : 1;
    if (used + cost > maxTokens) break;
    used += cost;
    kept.push(character);
  }
  return kept.reverse().join("");
}

/** The hashes one request's prefix is compared by: its system prompt, its tools, its messages. */
export interface RequestFingerprint {
  system: string;
  tools: string;
  messages: string[];
}

export function shortHash(value: string): string {
  return crypto.createHash("sha1").update(value).digest("hex").slice(0, 12);
}

/** How long a tool call id may make the name of the file that holds its whole output. */
const OUTPUT_FILE_NAME_MAX = 80;
/** Windows treats these as devices, with or without an extension; such a file is not a normal file. */
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * The file name one tool call's whole output is written under. The provider chooses the call id,
 * so it is data, not a path: every character outside the safe set becomes `_` and a name with
 * nothing usable left is a short hash. A truncated id could collide with another one, so the full
 * id's hash always ends the stem, and a Windows device name falls back to the hash alone. A report
 * folder must not be reachable from it.
 */
export function outputFileName(callId: string): string {
  const raw = String(callId ?? "");
  const hash = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 8);
  const safe = raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, OUTPUT_FILE_NAME_MAX);
  const usable = safe.replace(/_/g, "") ? safe : "";
  const stem = usable && !WINDOWS_RESERVED_NAME.test(usable) ? `${usable}-${hash}` : hash;
  return `${stem}.txt`;
}

/** One message's fingerprint: its short hash, and its JSON only when it is a system message. */
interface MessageFingerprint {
  hash: string;
  json?: string;
}
const messageFingerprints = new WeakMap<ChatMessage, MessageFingerprint>();
const toolsFingerprints = new WeakMap<object, string>();

function messageFingerprint(message: ChatMessage): MessageFingerprint {
  let seen = messageFingerprints.get(message);
  if (seen === undefined) {
    const json = JSON.stringify(message);
    seen = message.role === "system" ? { hash: shortHash(json), json } : { hash: shortHash(json) };
    messageFingerprints.set(message, seen);
  }
  return seen;
}

/** Fingerprint a request without keeping its text: only the short hashes survive the call. */
export function fingerprintRequest(messages: ChatMessage[], tools: unknown[]): RequestFingerprint {
  // A message is hashed once and kept by its object; the transcript reuses unchanged messages
  // between calls, so a long conversation only hashes what this turn added.
  const system: string[] = [];
  const hashes: string[] = [];
  for (const message of messages) {
    const seen = messageFingerprint(message);
    if (message.role === "system" && seen.json !== undefined) system.push(seen.json);
    hashes.push(seen.hash);
  }
  let toolsHash = toolsFingerprints.get(tools);
  if (toolsHash === undefined) {
    toolsHash = shortHash(JSON.stringify(tools));
    toolsFingerprints.set(tools, toolsHash);
  }
  return {
    system: shortHash(system.join("\n")),
    tools: toolsHash,
    messages: hashes,
  };
}

/**
 * How this request relates to the previous one. The first difference is named in the order a
 * provider walks the request: the system prompt, then the tool list, then the messages.
 */
export function classifyRequestPrefix(
  previous: RequestFingerprint | null,
  current: RequestFingerprint,
): { prefix: RequestPrefix; prefixDiff: string | null } {
  if (!previous) return { prefix: "first", prefixDiff: null };
  if (previous.system !== current.system) return { prefix: "diverged", prefixDiff: "system" };
  if (previous.tools !== current.tools) return { prefix: "diverged", prefixDiff: "tools" };
  const shared = Math.min(previous.messages.length, current.messages.length);
  for (let index = 0; index < shared; index += 1) {
    if (previous.messages[index] !== current.messages[index]) {
      return { prefix: "diverged", prefixDiff: `message ${index}` };
    }
  }
  if (current.messages.length === previous.messages.length) return { prefix: "identical", prefixDiff: null };
  if (current.messages.length > previous.messages.length) return { prefix: "append-only", prefixDiff: null };
  // Same shared part but shorter: the message the previous request ended with is gone.
  return { prefix: "diverged", prefixDiff: `message ${shared}` };
}
