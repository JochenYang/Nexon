import type { Provider } from "./provider.js";
import type { ChatMessage, Config } from "./types.js";
import { chatNoToolsWithTimeout, messageText, recentTextContext } from "./prompt-context.js";

/**
 * "What could I ask next?" suggestions. This is a convenience path: every
 * failure (bad JSON, timeout, provider error) degrades to an empty list so a
 * turn never fails because the suggestion call did.
 */
export interface Suggestion {
  text: string;
}

const DEFAULT_COUNT = 3;
const MAX_COUNT = 10;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_QUESTION_CHARS = 60;
const MAX_CONTEXT_CHARS = 2_000;
const MAX_CONTEXT_MESSAGES = 8;

function validCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_COUNT;
  const n = Math.floor(value);
  if (n < 1) return 1;
  return Math.min(n, MAX_COUNT);
}

function validTimeout(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.floor(value);
}

function lastUserText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role !== "user") continue;
    const text = messageText(message).trim();
    if (text) return text;
  }
  return "";
}

function systemPrompt(count: number, lastUser: string): string {
  const lines = [
    "You suggest what the person could ask next in this coding session.",
    "Write in the same language the person has been using.",
    `Return ONLY a JSON array of up to ${count} short questions, each at most ${MAX_QUESTION_CHARS} characters.`,
    "No prose, no markdown fences, no numbering.",
    "Each question must be directly actionable and useful right now.",
  ];
  if (lastUser) {
    lines.push("Do not repeat or paraphrase the person's last question:");
    lines.push(JSON.stringify(lastUser.slice(0, 300)));
  }
  return lines.join("\n");
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[?!.。？！,，;；:：、]+$/g, "");
}

function cleanSuggestion(raw: string): string {
  let text = raw.replace(/\s+/g, " ").trim();
  text = text.replace(/^(?:[-*•]|\d+[.)、])\s*/, "");
  text = text.replace(/^["'“”‘’]+|["'“”‘’]+$/g, "");
  if (text.length > MAX_QUESTION_CHARS) text = text.slice(0, MAX_QUESTION_CHARS).trimEnd();
  return text;
}

function parseSuggestions(content: ChatMessage["content"]): string[] {
  const text = typeof content === "string" ? content : Array.isArray(content)
    ? content.map((part) => (part.type === "text" ? part.text : "")).join("\n")
    : "";
  if (!text.trim()) return [];
  let raw = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  if (fenced) raw = fenced[1].trim();
  const start = raw.indexOf("[");
  const end = raw.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: string[] = [];
  for (const value of parsed) {
    if (typeof value !== "string") continue;
    const cleaned = cleanSuggestion(value);
    if (cleaned) out.push(cleaned);
  }
  return out;
}

export async function suggestNext(
  provider: Provider,
  cfg: Config,
  messages: ChatMessage[],
  opts: { count?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Suggestion[]> {
  try {
    if (opts.signal?.aborted) return [];
    const count = validCount(opts.count);
    const timeoutMs = validTimeout(opts.timeoutMs);
    const lastUser = lastUserText(messages);
    const context = recentTextContext(messages, {
      maxMessages: MAX_CONTEXT_MESSAGES,
      maxUserChars: MAX_CONTEXT_CHARS,
      maxAssistantChars: MAX_CONTEXT_CHARS,
    });
    const request: ChatMessage[] = [{ role: "system", content: systemPrompt(count, lastUser) }, ...context];
    if (!request.some((message) => message.role === "user")) {
      request.push({ role: "user", content: "Suggest what I could ask next." });
    }

    const reply = await chatNoToolsWithTimeout(provider, cfg, request, {
      timeoutMs,
      signal: opts.signal,
      label: "suggestNext",
    });
    if (!reply || opts.signal?.aborted) return [];
    const parsed = parseSuggestions(reply.content);
    const blocked = lastUser ? normalize(lastUser) : "";
    const seen = new Set<string>();
    const result: Suggestion[] = [];
    for (const text of parsed) {
      const key = normalize(text);
      if (!key || key === blocked || seen.has(key)) continue;
      seen.add(key);
      result.push({ text });
      if (result.length >= count) break;
    }
    return result;
  } catch {
    return [];
  }
}
