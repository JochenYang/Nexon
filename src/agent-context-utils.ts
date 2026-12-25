import path from "node:path";
import crypto from "node:crypto";
import { inspectCommand } from "./policy.js";
import { artifactReceiptText, writeArtifact, type ArtifactReceipt } from "./artifacts.js";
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

/** Step size (approximate tokens) between two step-wise tool-result folding passes. */
export const TOOL_RESULT_FOLD_STEP_TOKENS = 32_000;

const FOLDED_TOOL_MARKER = "[nexon:folded-tool]";

/**
 * Pure step-wise fold of oversized OLD tool results, keeping recent items and tool_call pairings intact.
 * Writes each folded result to an artifact file first so nothing is lost, then replaces the message
 * body with a bounded head/tail preview plus the artifact path (and original tool_call_id).
 * Already-folded messages carry a marker and are skipped so repeated calls are idempotent.
 */
export function foldOldToolResults(
  items: readonly ChatMessage[],
  opts: { keepRecentItems: number; minChars: number; sessionDir: string },
): { changed: boolean; items: ChatMessage[]; foldedCount: number; savedChars: number } {
  const keepRecent = Math.max(1, Math.floor(opts.keepRecentItems));
  const minChars = Math.max(500, Math.floor(opts.minChars));
  const cutoff = Math.max(0, items.length - keepRecent);
  let changed = false;
  let foldedCount = 0;
  let savedChars = 0;
  const next = items.map((msg, index) => {
    if (index >= cutoff || msg.role !== "tool" || typeof msg.content !== "string") return msg;
    if (msg.content.includes(FOLDED_TOOL_MARKER)) return msg;
    if (msg.content.length < minChars) return msg;
    // Refuse to fold if it is already an artifact receipt (already small or bounded by cutToolOutput).
    let receipt: ArtifactReceipt | undefined;
    try {
      receipt = writeArtifact(opts.sessionDir, msg.content);
    } catch {
      return msg; // Could not persist full output: never drop information.
    }
    if (!receipt) return msg;
    const sessionId = path.basename(path.resolve(opts.sessionDir));
    const head = msg.content.slice(0, 240);
    const tail = msg.content.slice(-240);
    const replacement = `${FOLDED_TOOL_MARKER} older tool output folded (${msg.content.length} chars; full text saved so you do not need to re-run the command unless the artifact is unreadable):`
      + `\n${artifactReceiptText(receipt, sessionId, receipt.path)}`
      + `\n--- head ---\n${head}\n--- tail ---\n${tail}`;
    changed = true;
    foldedCount += 1;
    savedChars += msg.content.length - replacement.length;
    return { ...msg, content: replacement };
  });
  return { changed, items: changed ? next : [...items], foldedCount, savedChars };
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
