import type { Provider } from "./provider.js";
import type { ChatMessage, Config, ModelReply } from "./types.js";

/**
 * Predicts the person's next prompt from the recent conversation so the composer can show it as
 * ghost text and accept it with Tab. Like suggestions, this is a convenience call: every failure
 * degrades to an empty prediction and never affects a turn.
 */

const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_CONTEXT_MESSAGES = 12;
const MAX_MESSAGE_CHARS = 2_000;
const MAX_ASSISTANT_CHARS = 4_000;
const MAX_PREDICTION_CHARS = 180;

function textOf(message: ChatMessage): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : "")).join("\n");
}

function recentContext(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const text = textOf(message).trim();
    if (!text) continue;
    const limit = message.role === "assistant" ? MAX_ASSISTANT_CHARS : MAX_MESSAGE_CHARS;
    out.push({ role: message.role, content: text.length > limit ? `${text.slice(0, limit)}…` : text });
  }
  return out.slice(-MAX_CONTEXT_MESSAGES);
}

function systemPrompt(): string {
  return [
    "You predict the person's next message in this coding conversation.",
    "Read the recent conversation and write ONE prompt the person is most likely to type next.",
    "Write it in the first person as the person would type it, in the same language the person has been using.",
    "Make it concrete and directly actionable, at most 180 characters.",
    "Base it on the assistant's latest reply and the current task: the natural next step, follow-up, verification or clarification.",
    "Do not repeat the person's last message and do not restate the assistant's reply.",
    "Return only the prompt text: no quotes, no markdown, no explanation, no prefix such as 'Next prompt:'.",
    "If no sensible next prompt exists, return an empty response.",
  ].join("\n");
}

function cleanPrediction(raw: string): string {
  let text = String(raw ?? "").trim();
  text = text.replace(/^```[a-zA-Z0-9_-]*\s*/, "").replace(/\s*```$/, "").trim();
  text = text.replace(/^(?:next prompt|next message|prediction|prompt)\s*[:：]\s*/i, "").trim();
  text = text.replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();
  text = text.replace(/\s+/g, " ");
  if (text.length > MAX_PREDICTION_CHARS) text = text.slice(0, MAX_PREDICTION_CHARS).trimEnd();
  return text;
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
 * Ask the model for the person's likely next prompt. Never throws: returns "" on abort, timeout,
 * an empty or malformed reply, or any provider error. `tools` is empty so this cannot act.
 */
export async function predictNextPrompt(
  provider: Provider,
  cfg: Config,
  messages: ChatMessage[],
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  try {
    if (!provider || typeof provider.chat !== "function") return "";
    if (opts.signal?.aborted) return "";
    const timeoutMs = typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.floor(opts.timeoutMs) : DEFAULT_TIMEOUT_MS;
    const context = recentContext(messages);
    if (!context.some((message) => message.role === "assistant")) return "";
    const request: ChatMessage[] = [{ role: "system", content: systemPrompt() }, ...context];
    const last = context[context.length - 1];
    if (last.role !== "user") {
      request.push({ role: "user", content: "Predict my next prompt." });
    }

    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("prediction timed out"));
      }, timeoutMs);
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

    let reply: ModelReply;
    try {
      try {
        reply = await attempt("none");
      } catch (err) {
        if (opts.signal?.aborted || controller.signal.aborted) return "";
        if (!toolUnsupported(err)) return "";
        reply = await attempt(undefined);
      }
    } catch {
      return "";
    } finally {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
    if (opts.signal?.aborted) return "";
    const prediction = cleanPrediction(textOf({ role: "assistant", content: reply.content }));
    const lastUser = [...context].reverse().find((message) => message.role === "user");
    if (lastUser && prediction && prediction.toLowerCase() === String(lastUser.content).trim().toLowerCase()) return "";
    return prediction;
  } catch {
    return "";
  }
}
