import type { Provider } from "./provider.js";
import type { ChatMessage, Config, ModelReply } from "./types.js";

/** Plain text from a string or multipart message content. */
export function messageText(message: ChatMessage): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const pieces: string[] = [];
  for (const part of content) {
    if (part.type === "text" && typeof part.text === "string") pieces.push(part.text);
  }
  return pieces.join("\n");
}

/** Recent user/assistant turns, text-only and bounded, for cheap auxiliary calls. */
export function recentTextContext(
  messages: ChatMessage[],
  opts: { maxMessages: number; maxUserChars: number; maxAssistantChars: number },
): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const text = messageText(message).trim();
    if (!text) continue;
    const limit = message.role === "assistant" ? opts.maxAssistantChars : opts.maxUserChars;
    out.push({
      role: message.role,
      content: text.length > limit ? `${text.slice(0, limit)}…` : text,
    });
  }
  return out.slice(-opts.maxMessages);
}

function toolUnsupported(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  let body = "";
  if (typeof err === "object" && err !== null && "body" in err) {
    try { body = JSON.stringify((err as { body: unknown }).body); } catch { body = ""; }
  }
  return /tool_choice|tools?[^.]{0,40}(not supported|unsupported|unknown|invalid)|invalid[^.]{0,20}tool/i.test(`${message} ${body}`);
}

/**
 * Run a single tool-free chat completion with a bounded timeout and `tool_choice: "none"`
 * fallback. Returns `null` on abort, timeout, or any provider error.
 */
export async function chatNoToolsWithTimeout(
  provider: Provider,
  cfg: Config,
  request: ChatMessage[],
  opts: { timeoutMs: number; signal?: AbortSignal; label?: string },
): Promise<ModelReply | null> {
  if (!provider || typeof provider.chat !== "function") return null;
  if (opts.signal?.aborted) return null;

  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`${opts.label ?? "request"} timed out after ${opts.timeoutMs}ms.`));
    }, opts.timeoutMs);
  });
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

  try {
    try {
      return await attempt("none");
    } catch (err) {
      if (opts.signal?.aborted || controller.signal.aborted) return null;
      if (!toolUnsupported(err)) return null;
      return await attempt(undefined);
    }
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}
