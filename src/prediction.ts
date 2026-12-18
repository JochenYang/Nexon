import type { Provider } from "./provider.js";
import type { ChatMessage, Config } from "./types.js";
import { chatNoToolsWithTimeout, messageText, recentTextContext } from "./prompt-context.js";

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

export async function predictNextPrompt(
  provider: Provider,
  cfg: Config,
  messages: ChatMessage[],
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  try {
    if (opts.signal?.aborted) return "";
    const timeoutMs = typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.floor(opts.timeoutMs) : DEFAULT_TIMEOUT_MS;
    const context = recentTextContext(messages, {
      maxMessages: MAX_CONTEXT_MESSAGES,
      maxUserChars: MAX_MESSAGE_CHARS,
      maxAssistantChars: MAX_ASSISTANT_CHARS,
    });
    if (!context.some((message) => message.role === "assistant")) return "";
    const request: ChatMessage[] = [{ role: "system", content: systemPrompt() }, ...context];
    const last = context[context.length - 1];
    if (last.role !== "user") {
      request.push({ role: "user", content: "Predict my next prompt." });
    }
    const reply = await chatNoToolsWithTimeout(provider, cfg, request, {
      timeoutMs,
      signal: opts.signal,
      label: "prediction",
    });
    if (!reply || opts.signal?.aborted) return "";
    const prediction = cleanPrediction(messageText({ role: "assistant", content: reply.content }));
    const lastUser = [...context].reverse().find((message) => message.role === "user");
    if (lastUser && prediction && prediction.toLowerCase() === String(lastUser.content).trim().toLowerCase()) return "";
    return prediction;
  } catch {
    return "";
  }
}
