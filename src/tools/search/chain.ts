/**
 * The fallback chain: one total budget, one attempt per source, first source with results wins.
 *
 * A source may itself rotate through several keys (see `keyring.ts`), so an attempt here is one
 * source; the key-level attempts are reported by the source and collected in `attempts`. When the
 * total budget runs out, every remaining source is recorded as skipped rather than started: a
 * hanging first source must not cost the turn another twenty seconds per engine.
 */

import { describeError } from "./http.js";
import { quotaStatusOf } from "./keyring.js";
import { noteQuotaFailure, noteQuotaSuccess } from "./quota.js";
import type { SearchAttempt, SearchHit, SearchSource } from "./types.js";

/** One call's total budget across every source. */
export const DEFAULT_BUDGET_MS = 20_000;

/**
 * How long one source may take when the caller sets no cap. A hanging first source must not spend
 * the whole budget: the remaining sources would otherwise all be skipped without a chance to
 * answer. Only a timeout that consumed the entire remaining budget counts as budget exhaustion.
 */
export const DEFAULT_SOURCE_TIMEOUT_MS = 8_000;

export interface ChainOptions {
  /** Total budget for this call; defaults to 20 s. */
  budgetMs?: number;
  /** Test seam: cap one source below the remaining budget. */
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
}

export interface ChainResult {
  hits: SearchHit[];
  attempts: SearchAttempt[];
  /** The source that produced the hits, or null. */
  sourceId: string | null;
  ms: number;
  /** True when the caller's signal ended the chain before a source answered. */
  cancelled: boolean;
}

export async function runSearchChain(
  sources: readonly SearchSource[],
  query: string,
  limit: number,
  opts: ChainOptions = {},
): Promise<ChainResult> {
  const now = opts.now ?? Date.now;
  const started = now();
  const budgetMs = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  const deadline = started + budgetMs;
  const attempts: SearchAttempt[] = [];
  let exhausted = false;

  const record = (attempt: SearchAttempt): void => {
    attempts.push(attempt);
    if (attempt.quota !== undefined) noteQuotaFailure(attempt.id, now());
    else if (attempt.ok) noteQuotaSuccess(attempt.id);
  };

  for (const source of sources) {
    if (opts.signal?.aborted) {
      return { hits: [], attempts, sourceId: null, ms: Math.max(0, now() - started), cancelled: true };
    }
    if (exhausted) {
      attempts.push({ id: source.id, ms: 0, ok: false, error: "skipped: the search budget ran out" });
      continue;
    }
    const remaining = deadline - now();
    if (remaining <= 0) {
      exhausted = true;
      attempts.push({ id: source.id, ms: 0, ok: false, error: "skipped: the search budget ran out" });
      continue;
    }
    const perSource = Math.min(remaining, opts.timeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, perSource);
    const onOuterAbort = (): void => controller.abort();
    if (opts.signal) {
      if (opts.signal.aborted) controller.abort();
      else opts.signal.addEventListener("abort", onOuterAbort, { once: true });
    }

    let recorded = 0;
    const sourceRecord = (attempt: SearchAttempt): void => {
      recorded += 1;
      record(attempt);
    };
    const attemptStart = now();
    try {
      const hits = await source.run(query, limit, controller.signal, sourceRecord);
      if (hits.length > 0) {
        return { hits, attempts, sourceId: source.id, ms: Math.max(0, now() - started), cancelled: false };
      }
    } catch (error) {
      if (opts.signal?.aborted) {
        return { hits: [], attempts, sourceId: null, ms: Math.max(0, now() - started), cancelled: true };
      }
      const quota = quotaStatusOf(error);
      const message = timedOut ? `timed out after ${perSource} ms` : describeError(error, source.keys.map((key) => key.key));
      // A source that reported its own key attempts already said what failed; adding a
      // source-level row would count the same failure twice.
      if (recorded === 0) {
        record({
          id: source.id,
          ms: Math.max(0, now() - attemptStart),
          ok: false,
          error: message,
          ...(quota !== null ? { quota } : {}),
        });
      } else if (timedOut) {
        // The source recorded the abort; name the deadline that caused it.
        const last = attempts[attempts.length - 1];
        if (last !== undefined && last.id === source.id) last.error = message;
      }
      if (timedOut && perSource >= remaining) exhausted = true;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onOuterAbort);
    }
  }

  return { hits: [], attempts, sourceId: null, ms: Math.max(0, now() - started), cancelled: false };
}
