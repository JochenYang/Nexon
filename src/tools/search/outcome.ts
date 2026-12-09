/**
 * The last search that ended with every source failing, kept only in memory.
 *
 * The settings page shows why the most recent search produced nothing and what to try next. Only
 * the failure from the latest call is current: a successful search (including a clean zero) clears
 * the record. The reason is a short, key-free sentence already redacted by the attempt itself; it
 * is capped here as one more bound. Nothing is written to disk, logged, or returned in a tool
 * result.
 */

import { MAX_ERROR_CHARS } from "./http.js";

export interface SearchFailure {
  /** The source that failed last, e.g. `endpoint` or one of the built-in engine ids. */
  source: string;
  /** Why it failed, already key-free and capped. */
  reason: string;
  /** When the failure was recorded, from `Date.now()` unless a caller passes its clock. */
  at: number;
}

let lastFailure: SearchFailure | null = null;

/** Record that a search ended with every source failing. */
export function noteSearchFailure(source: string, reason: string, at = Date.now()): void {
  lastFailure = { source, reason: reason.slice(0, MAX_ERROR_CHARS), at };
}

/** A search produced an answer (hits or a clean zero) or was cancelled: clear the record. */
export function noteSearchSuccess(): void {
  lastFailure = null;
}

/** The last all-sources failure, or null when the latest search did not fail that way. */
export function lastSearchFailure(): SearchFailure | null {
  return lastFailure === null ? null : { ...lastFailure };
}
