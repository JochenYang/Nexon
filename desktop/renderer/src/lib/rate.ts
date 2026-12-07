/**
 * How fast a model wrote, from what one call reports: how long it took and when its first output
 * arrived. A speed is output tokens over the time from that first output to the end of the call —
 * the wait before the model says anything is not time it spent writing, and counting it makes a
 * fast model look slow. A call whose first output is not known has no such window, and the total
 * time of the call is not a stand-in for it.
 */

/** The time a call spent writing: from its first output to its end; 0 when there is no such window. */
export function generationMs(durationMs: number, firstOutputMs: number | null | undefined): number {
  if (typeof firstOutputMs !== "number" || !Number.isFinite(firstOutputMs) || !Number.isFinite(durationMs)) return 0;
  const window = durationMs - firstOutputMs;
  return window > 0 ? window : 0;
}

/** Output tokens per second over the window they were written in; null when there is no window. */
export function tokensPerSecond(tokens: number, windowMs: number): number | null {
  if (!Number.isFinite(tokens) || tokens <= 0 || !Number.isFinite(windowMs) || windowMs <= 0) return null;
  return Math.round((tokens * 1000) / windowMs);
}
