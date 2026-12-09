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
 * The part of a call's output tokens that the answer is. The provider reports one figure for the
 * thought and the answer together, so it is divided by the characters each took: an estimate, and
 * the only division there is when the gateway reports no figure for the thought on its own.
 */
export function answerTokens(tokens: number, answerChars: number, thinkingChars: number): number {
  if (!Number.isFinite(tokens) || tokens <= 0) return 0;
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
