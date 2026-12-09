/**
 * The process's last quota-class failure, kept only in memory.
 *
 * The anonymous quota lives on the engine's own server, so counting it locally would be wrong.
 * What the settings page can honestly show is the last time a source answered 401/402/429 (or
 * Exa's in-band equivalent) in this process: which source, and when. A later successful call to
 * that same source clears its record. Nothing here is written to disk, logged, or returned in a
 * tool result.
 */

export interface QuotaFailure {
  engine: string;
  at: number;
}

/**
 * How long a recorded quota failure stays worth showing. An old record is not evidence about the
 * current call: a source that failed once and has not been tried since must not keep the settings
 * page reporting a failure that may have cleared long ago.
 */
export const QUOTA_TTL_MS = 30 * 60_000;

/** Engine id -> the time of its last quota failure that has not been cleared by a success. */
const failures = new Map<string, number>();

/** Record a quota-class failure for one source. */
export function noteQuotaFailure(engine: string, at = Date.now()): void {
  failures.set(engine, at);
}

/** A source answered: whatever quota record it had is no longer current. */
export function noteQuotaSuccess(engine: string): void {
  failures.delete(engine);
}

/** The most recent quota failure still standing, or null when there is none. */
export function lastQuotaFailure(now: () => number = Date.now): QuotaFailure | null {
  const cutoff = now() - QUOTA_TTL_MS;
  let latest: QuotaFailure | null = null;
  for (const [engine, at] of failures) {
    if (at < cutoff) continue;
    if (latest === null || at >= latest.at) latest = { engine, at };
  }
  return latest;
}

/** Test seam: forget every recorded failure. */
export function resetQuotaState(): void {
  failures.clear();
}
