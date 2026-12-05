import type { Provider } from "./provider.js";
import type { ChatMessage, Config, ModelReply } from "./types.js";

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

function messageText(message: ChatMessage): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const pieces: string[] = [];
  for (const part of content) {
    if (part.type === "text" && typeof part.text === "string") pieces.push(part.text);
  }
  return pieces.join("\n");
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

/** Recent conversation, text-only and bounded, so the call stays cheap. */
function recentContext(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const text = messageText(message).trim();
    if (!text) continue;
    out.push({
      role: message.role,
      content: text.length > MAX_CONTEXT_CHARS ? `${text.slice(0, MAX_CONTEXT_CHARS)}…` : text,
    });
  }
  return out.slice(-MAX_CONTEXT_MESSAGES);
}

function systemPrompt(count: number, lastUser: string): string {
  const lines = [
    "You suggest what the person could ask next in this coding session.",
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

function toolUnsupported(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  let body = "";
  if (typeof err === "object" && err !== null && "body" in err) {
    try { body = JSON.stringify((err as { body: unknown }).body); } catch { body = ""; }
  }
  return /tool_choice|tools?[^.]{0,40}(not supported|unsupported|unknown|invalid)|invalid[^.]{0,20}tool/i.test(`${message} ${body}`);
}

function abortReason(): never {
  const err = new Error("suggestNext aborted.");
  err.name = "AbortError";
  throw err;
}

/**
 * Ask the model for a few follow-up questions. Never throws: returns [] on
 * abort, timeout, a malformed reply, or any provider error. `tools` is empty
 * and `tool_choice` is "none" so the model cannot start side effects here.
 */
export async function suggestNext(
  provider: Provider,
  cfg: Config,
  messages: ChatMessage[],
  opts: { count?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Suggestion[]> {
  try {
    if (!provider || typeof provider.chat !== "function") return [];
    if (opts.signal?.aborted) return [];
    const count = validCount(opts.count);
    const timeoutMs = validTimeout(opts.timeoutMs);
    const lastUser = lastUserText(messages);
    const request: ChatMessage[] = [{ role: "system", content: systemPrompt(count, lastUser) }, ...recentContext(messages)];
    if (!request.some((message) => message.role === "user")) {
      request.push({ role: "user", content: "Suggest what I could ask next." });
    }

    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`suggestNext timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
    });
    // A race loser must not surface as an unhandled rejection.
    timeout.catch(() => undefined);

    const attempt = async (toolChoice: "none" | undefined): Promise<ModelReply> => {
      const chat = provider.chat(
        request,
        [],
        cfg,
        undefined,
        toolChoice ? { toolChoice, signal: controller.signal } : { signal: controller.signal },
      );
      chat.catch(() => undefined);
      return Promise.race([chat, timeout]);
    };

    let reply: ModelReply;
    try {
      try {
        reply = await attempt("none");
      } catch (err) {
        if (opts.signal?.aborted || controller.signal.aborted) return [];
        if (!toolUnsupported(err)) return [];
        // Some relays reject tool_choice on a tools=[] request; retry plainly.
        reply = await attempt(undefined);
      }
    } catch {
      return [];
    } finally {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }

    if (opts.signal?.aborted) return [];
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
