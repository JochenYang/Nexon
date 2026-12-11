/**
 * How fast a model wrote its answer, from what one call reports: when the answer began, when it
 * ended, and how much of the call's output was answer and how much was thought.
 *
 * A speed is the answer's tokens over the time the answer was being written. Neither the wait before
 * the model says anything nor what the call does after its last word is time it spent writing, and
 * counting either makes a fast model look slow. The thought is left out of both sides: a gateway
 * that hands the whole thought over in one piece would otherwise have the thought's tokens counted
 * against a window that starts after they were written, which reads about three times too fast.
 */

/** The time an answer took to write: from its first piece to its last; 0 when there is no such window. */
export function generationMs(startMs: number | null | undefined, endMs: number | null | undefined): number {
  if (typeof startMs !== "number" || !Number.isFinite(startMs) || typeof endMs !== "number" || !Number.isFinite(endMs)) return 0;
  const window = endMs - startMs;
  return window > 0 ? window : 0;
}

/**
 * The part of a call's output tokens that the answer is. A provider that reports the thought apart
 * (`reasoning_tokens` / `thinking_tokens` / `thoughtsTokenCount`) is exact: the answer is the rest.
 * Without that figure the output is divided by the characters each took — an estimate, and the
 * only division there is when the gateway reports no figure for the thought on its own.
 */
export function answerTokens(tokens: number, answerChars: number, thinkingChars: number, reasoningTokens?: number): number {
  if (!Number.isFinite(tokens) || tokens <= 0) return 0;
  if (typeof reasoningTokens === "number" && Number.isFinite(reasoningTokens) && reasoningTokens >= 0 && reasoningTokens <= tokens) {
    return tokens - reasoningTokens;
  }
  if (!Number.isFinite(answerChars) || !Number.isFinite(thinkingChars)) return 0;
  const all = answerChars + thinkingChars;
  if (answerChars <= 0 || all <= 0) return 0;
  return tokens * (answerChars / all);
}

/** Tokens per second over the window they were written in; null when there is no window. */
export function tokensPerSecond(tokens: number, windowMs: number): number | null {
  if (!Number.isFinite(tokens) || tokens <= 0 || !Number.isFinite(windowMs) || windowMs <= 0) return null;
  return Math.round((tokens * 1000) / windowMs);
}

/**
 * The fastest a model writes, in tokens a second, that a streamed window can be believed at. A
 * window that implies more than this is not the model writing: the answer arrived in a burst,
 * which is what a gateway that holds the reply and sends it whole produces. The figure is well
 * above the fastest models measured, so a genuinely fast stream is not mistaken for a burst.
 */
export const PLAUSIBLE_MAX_RATE = 350;

/**
 * The model's writing speed, as the reference client reports it: every output token over the time
 * from the first piece of content (a thought or an answer) to the end of the call. It counts the
 * thought and needs no character split; a call with no content or no measurable span has no speed.
 */
export function generationRate(outputTokens: number, durationMs: number, firstContentMs: number): { tokens: number; ms: number } | null {
  const tokens = Number.isFinite(outputTokens) && outputTokens > 0 ? outputTokens : 0;
  const call = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  const first = Number.isFinite(firstContentMs) && firstContentMs > 0 ? firstContentMs : 0;
  if (tokens === 0 || call === 0) return null;
  const ms = call - first;
  return ms > 0 ? { tokens, ms } : null;
}

/**
 * The tokens and the time a call's speed is computed from, as a pair that belongs together.
 *
 * A live stream gives an answer window: the answer's tokens over the time between its first and
 * last piece. A gateway that holds the reply and sends it whole gives one or two pieces whose span
 * is the transfer, not the writing; there the whole output (the thought and the answer together)
 * is divided by the whole call's time. A call with no window at all is treated the same way.
 *
 * `null` means there is no pair at all: nothing to divide.
 */
export function rateBasis(
  outputTokens: number,
  answerTokens: number,
  windowMs: number,
  callMs: number,
  pieces = 0,
): { tokens: number; ms: number; kind: "stream" | "call" } | null {
  const output = Number.isFinite(outputTokens) && outputTokens > 0 ? outputTokens : 0;
  const answer = Number.isFinite(answerTokens) && answerTokens > 0 ? answerTokens : 0;
  const window = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : 0;
  const call = Number.isFinite(callMs) && callMs > 0 ? callMs : 0;
  const streamed = Number.isFinite(pieces) && pieces >= MIN_STREAM_PIECES;
  if (streamed && window > 0 && answer > 0 && (answer * 1000) / window <= PLAUSIBLE_MAX_RATE) {
    return { tokens: answer, ms: window, kind: "stream" };
  }
  if (call > 0 && output > 0) return { tokens: output, ms: call, kind: "call" };
  return null;
}

/**
 * Pieces an answer needs before its first-to-last span is taken as the time it was written in. A
 * gateway that buffers a reply sends it in one or two; a live stream arrives in dozens.
 */
export const MIN_STREAM_PIECES = 4;
