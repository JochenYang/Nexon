/**
 * Write ledger for browser actions that change the page or the outside world. A timeout, dropped
 * connection or lost answer leaves the result unknown: the click or text may already have
 * happened. The ledger keeps that certainty so a retry can be refused instead of replayed twice.
 */

/** Browser actions with a side effect; `scroll` is a viewport read and stays out. */
export const BROWSER_WRITE_ACTIONS = ["click", "type", "press", "swipe", "stop"] as const;
export type BrowserWriteAction = typeof BROWSER_WRITE_ACTIONS[number];

export function isBrowserWriteAction(action: string): action is BrowserWriteAction {
  return (BROWSER_WRITE_ACTIONS as readonly string[]).includes(action);
}

/** Transport-level failure with no usable answer. */
export type WriteFailureKind = "timeout" | "network" | "aborted" | "response-lost" | "unknown";

export type WriteOutcome = "not-sent" | "succeeded" | "refused" | "uncertain";
export type WriteCertainty = "certain" | "uncertain";

export interface WriteAttemptOutcome {
  /** False when the call was refused before it reached the browser. */
  sent: boolean;
  /** The backend's answer when one arrived. */
  ok?: boolean;
  /** The backend's note on an ok:false answer. */
  note?: string;
  /** Why no usable answer arrived, when `ok` is absent. */
  failure?: WriteFailureKind;
}

export interface WriteClassification {
  outcome: WriteOutcome;
  certainty: WriteCertainty;
  /** True only when the write is known not to have happened and trying again is safe. */
  retryable: boolean;
  /** Short reason suitable for the model; callers pass notes already cleaned of credentials. */
  reason?: string;
}

/**
 * Notes that mean the backend lost track of the write rather than refusing it: the command may
 * have been delivered before the answer went missing. Kept narrow so an ordinary refusal stays
 * a certain failure.
 */
const LOST_ANSWER_NOTE = /did not answer|timed out|timeout|connection (?:lost|closed|reset|refused)|disconnected|closed while|response (?:was )?lost|not json|may have changed|interrupted after/i;

const FAILURE_REASON: Record<WriteFailureKind, string> = {
  timeout: "the browser did not answer in time, so the write may have happened",
  network: "the connection to the browser failed, so the write may have happened",
  aborted: "the call was cancelled before an answer came back, so the write may have happened",
  "response-lost": "the browser's answer was lost, so the write may have happened",
  unknown: "the browser's answer is unknown, so the write may have happened",
};

/** Classify one write attempt as certain (did happen / did not happen) or uncertain. */
export function classifyWriteOutcome(input: WriteAttemptOutcome): WriteClassification {
  if (!input.sent) {
    return { outcome: "not-sent", certainty: "certain", retryable: true, reason: "the write was not sent" };
  }
  if (input.failure !== undefined) {
    return { outcome: "uncertain", certainty: "uncertain", retryable: false, reason: FAILURE_REASON[input.failure] };
  }
  if (input.ok === true) {
    return { outcome: "succeeded", certainty: "certain", retryable: false };
  }
  if (input.ok === false) {
    const note = typeof input.note === "string" ? input.note.trim() : "";
    if (note !== "" && LOST_ANSWER_NOTE.test(note)) {
      return { outcome: "uncertain", certainty: "uncertain", retryable: false, reason: note };
    }
    return { outcome: "refused", certainty: "certain", retryable: true, reason: note || "the browser refused the write" };
  }
  return {
    outcome: "uncertain",
    certainty: "uncertain",
    retryable: false,
    reason: FAILURE_REASON.unknown,
  };
}

export interface WriteLedgerEntry {
  /** Identity of the intended write; refusals and retries compare this key. */
  key: string;
  action: string;
  outcome: WriteOutcome;
  attempts: number;
  /** Epoch milliseconds when the entry was last updated. */
  at: number;
  reason?: string;
}

export type RetryDecision =
  | { decision: "retry"; reason: string }
  | { decision: "do-not-retry"; reason: string };

export const DEFAULT_WRITE_LEDGER_LIMIT = 200;
const MAX_LEDGER_REASON_CHARS = 300;

export interface WriteLedgerOptions {
  /** Maximum entries kept; the oldest entry is dropped first. */
  limit?: number;
  /** Injectable clock for tests. */
  now?: () => number;
}

/**
 * Bounded record of browser write attempts. It keeps only what is needed to refuse a blind
 * retry after an uncertain result; call `reset()` once the person has decided what to do.
 */
export class BrowserWriteLedger {
  private readonly limit: number;
  private readonly now: () => number;
  private readonly entriesByKey = new Map<string, WriteLedgerEntry>();

  constructor(options: WriteLedgerOptions = {}) {
    const requested = options.limit;
    this.limit = typeof requested === "number" && Number.isFinite(requested)
      ? Math.max(1, Math.trunc(requested))
      : DEFAULT_WRITE_LEDGER_LIMIT;
    this.now = options.now ?? Date.now;
  }

  get size(): number { return this.entriesByKey.size; }
  get capacity(): number { return this.limit; }

  get(key: string): WriteLedgerEntry | undefined {
    const entry = this.entriesByKey.get(key);
    return entry ? { ...entry } : undefined;
  }

  entries(): WriteLedgerEntry[] {
    return [...this.entriesByKey.values()].map((entry) => ({ ...entry }));
  }

  /** Record the classification of one attempt. The oldest entry is evicted beyond the limit. */
  record(key: string, action: string, classification: WriteClassification): WriteLedgerEntry {
    const previous = this.entriesByKey.get(key);
    const reason = classification.reason?.trim().slice(0, MAX_LEDGER_REASON_CHARS);
    const entry: WriteLedgerEntry = {
      key,
      action,
      outcome: classification.outcome,
      attempts: (previous?.attempts ?? 0) + 1,
      at: this.now(),
      ...(reason ? { reason } : {}),
    };
    // Re-insert so Map order is oldest-to-newest and eviction drops the least recently recorded.
    this.entriesByKey.delete(key);
    this.entriesByKey.set(key, entry);
    while (this.entriesByKey.size > this.limit) {
      const oldest = this.entriesByKey.keys().next().value;
      if (oldest === undefined) break;
      this.entriesByKey.delete(oldest);
    }
    return { ...entry };
  }

  /** Forget every recorded attempt, for example after the person confirms the page state. */
  reset(): void {
    this.entriesByKey.clear();
  }
}

/**
 * Whether the next identical write may be sent. A prior uncertain write blocks the retry until
 * the caller resets the ledger; a definite refusal or a write that never went out may be retried.
 */
export function nextRetryDecision(previous: WriteLedgerEntry | null | undefined): RetryDecision {
  if (!previous) {
    return { decision: "retry", reason: "no earlier write is recorded for this action" };
  }
  if (previous.outcome === "uncertain") {
    const why = previous.reason ? ` (${previous.reason})` : "";
    return {
      decision: "do-not-retry",
      reason: `the earlier write may already have happened${why}; check the page and reset the write ledger before trying again`,
    };
  }
  if (previous.outcome === "succeeded") {
    return { decision: "do-not-retry", reason: "the earlier write was confirmed by the browser" };
  }
  return { decision: "retry", reason: `the earlier write did not happen${previous.reason ? ` (${previous.reason})` : ""}` };
}
