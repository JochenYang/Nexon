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

export type WriteOutcome = "not-sent" | "succeeded" | "refused" | "uncertain" | "pending";
export type WriteCertainty = "certain" | "uncertain";
/** Execution phase a backend reports for a write, kept separate from success/failure. */
export type WritePhase = "not-started" | "sent" | "committed";

export interface WriteAttemptOutcome {
  /** False when the call was refused before it reached the browser. */
  sent: boolean;
  /** The backend's answer when one arrived. */
  ok?: boolean;
  /** The backend's note on an ok:false answer. */
  note?: string;
  /** Why no usable answer arrived, when `ok` is absent. */
  failure?: WriteFailureKind;
  /** Explicit backend certainty; a write answer without it is treated as uncertain. */
  uncertain?: boolean;
  /** Backend execution phase; a write answer without a known phase is uncertain. */
  phase?: string;
}

export interface WriteClassification {
  outcome: WriteOutcome;
  certainty: WriteCertainty;
  /** True only when the write is known not to have happened and trying again is safe. */
  retryable: boolean;
  /** Short reason suitable for the model; callers pass notes already cleaned of credentials. */
  reason?: string;
}

const FAILURE_REASON: Record<WriteFailureKind, string> = {
  timeout: "the browser did not answer in time, so the write may have happened",
  network: "the connection to the browser failed, so the write may have happened",
  aborted: "the call was cancelled before an answer came back, so the write may have happened",
  "response-lost": "the browser's answer was lost, so the write may have happened",
  unknown: "the browser's answer is unknown, so the write may have happened",
};

const WRITE_PHASES: readonly WritePhase[] = ["not-started", "sent", "committed"];

function isWritePhase(value: unknown): value is WritePhase {
  return typeof value === "string" && (WRITE_PHASES as readonly string[]).includes(value);
}

function uncertainOutcome(reason: string): WriteClassification {
  return { outcome: "uncertain", certainty: "uncertain", retryable: false, reason };
}

/**
 * Classify one write attempt as certain (did happen / did not happen) or uncertain. The backend
 * must say so explicitly with `phase` and `uncertain`: a successful write needs `committed` and
 * `uncertain: false`, a definite refusal needs `not-started` and `uncertain: false`. Anything
 * missing or contradictory is uncertain, never inferred from the wording of an error note.
 */
export function classifyWriteOutcome(input: WriteAttemptOutcome): WriteClassification {
  if (!input.sent) {
    return { outcome: "not-sent", certainty: "certain", retryable: true, reason: "the write was not sent" };
  }
  if (input.failure !== undefined) {
    return uncertainOutcome(FAILURE_REASON[input.failure]);
  }
  if (input.uncertain === true) {
    return uncertainOutcome(
      input.phase === "sent"
        ? "the browser sent the write but did not confirm whether it finished, so it may have happened"
        : FAILURE_REASON.unknown,
    );
  }
  if (input.uncertain !== false || !isWritePhase(input.phase)) {
    return uncertainOutcome("the browser's answer did not say whether the write happened, so it may have happened");
  }
  if (input.ok === true) {
    if (input.phase === "committed") {
      return { outcome: "succeeded", certainty: "certain", retryable: false };
    }
    return uncertainOutcome(`the browser answered ok but reported phase "${input.phase}", so the write may have happened`);
  }
  if (input.ok === false) {
    if (input.phase === "not-started") {
      const note = typeof input.note === "string" ? input.note.trim() : "";
      return { outcome: "refused", certainty: "certain", retryable: true, reason: note || "the browser refused the write" };
    }
    const note = typeof input.note === "string" ? input.note.trim() : "";
    return uncertainOutcome(note || `the browser reported a failure in phase "${input.phase}", so the write may have happened`);
  }
  return uncertainOutcome(FAILURE_REASON.unknown);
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
  /** Which target, backend and page the attempt belonged to, so a read clears only its own page. */
  scope?: LedgerScope;
}

/** The backend and page an attempt belongs to. */
export interface LedgerScope {
  target: string;
  backend: string;
  page: string;
}

function sameScope(entry: WriteLedgerEntry, scope: LedgerScope): boolean {
  const own = entry.scope;
  return Boolean(own) && own!.target === scope.target && own!.backend === scope.backend && own!.page === scope.page;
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
  /** Identity of the page/document last observed, per target and backend. */
  private readonly pageKeys = new Map<string, string>();

  private static backendKey(target: string, backend: string): string {
    return `${target}\u0000${backend}`;
  }

  constructor(options: WriteLedgerOptions = {}) {
    const requested = options.limit;
    this.limit = typeof requested === "number" && Number.isFinite(requested)
      ? Math.max(1, Math.trunc(requested))
      : DEFAULT_WRITE_LEDGER_LIMIT;
    this.now = options.now ?? Date.now;
  }

  get size(): number { return this.entriesByKey.size; }
  get capacity(): number { return this.limit; }
  /** The shared default page identity (no target named); kept for callers without a target. */
  get pageIdentity(): string { return this.pageKeys.get(BrowserWriteLedger.backendKey("", "")) ?? ""; }

  /** The page identity observed for one target and backend; the shared default before any scoped read. */
  pageFor(target: string, backend: string): string {
    return this.pageKeys.get(BrowserWriteLedger.backendKey(target, backend))
      ?? this.pageKeys.get(BrowserWriteLedger.backendKey("", ""))
      ?? "";
  }

  /**
   * Remember which page/document the browser showed in the last successful answer for one target
   * and backend. A write key carries this identity, so the same click on another page or backend
   * is not blocked and a read on one browser never moves another browser's key.
   */
  observePage(
    identity: { url?: string; documentId?: string } | null | undefined,
    context?: { target?: string; backend?: string },
  ): void {
    if (!identity) return;
    const documentId = typeof identity.documentId === "string" ? identity.documentId.trim() : "";
    const url = typeof identity.url === "string" ? identity.url.trim() : "";
    const page = documentId ? `document=${documentId}` : url ? `url=${url}` : "";
    if (!page) return;
    const key = BrowserWriteLedger.backendKey(context?.target ?? "", context?.backend ?? "");
    this.pageKeys.set(key, page);
  }

  get(key: string): WriteLedgerEntry | undefined {
    const entry = this.entriesByKey.get(key);
    return entry ? { ...entry } : undefined;
  }

  entries(): WriteLedgerEntry[] {
    return [...this.entriesByKey.values()].map((entry) => ({ ...entry }));
  }

  /**
   * Reserve a key from the check until the send finishes, so two concurrent identical writes do
   * not both pass the check. Refuses an in-flight key and an uncertain earlier write.
   */
  reserve(key: string, action: string, scope?: LedgerScope): { ok: true } | { ok: false; reason: string } {
    const previous = this.entriesByKey.get(key);
    if (previous?.outcome === "pending") {
      return { ok: false, reason: "an identical browser write is already in progress; nothing was sent" };
    }
    if (previous?.outcome === "uncertain") {
      const decision = nextRetryDecision(previous);
      if (decision.decision === "do-not-retry") return { ok: false, reason: decision.reason };
    }
    const placeholder: WriteLedgerEntry = {
      key,
      action,
      outcome: "pending",
      attempts: previous?.attempts ?? 0,
      at: this.now(),
      ...(scope ? { scope: { ...scope } } : {}),
    };
    this.entriesByKey.delete(key);
    this.entriesByKey.set(key, placeholder);
    while (this.entriesByKey.size > this.limit) {
      const oldest = this.entriesByKey.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      this.entriesByKey.delete(oldest);
    }
    return { ok: true };
  }

  /** Record the classification of one attempt. The oldest entry is evicted beyond the limit. */
  record(key: string, action: string, classification: WriteClassification, scope?: LedgerScope): WriteLedgerEntry {
    const previous = this.entriesByKey.get(key);
    const reason = classification.reason?.trim().slice(0, MAX_LEDGER_REASON_CHARS);
    const entry: WriteLedgerEntry = {
      key,
      action,
      outcome: classification.outcome,
      attempts: (previous?.attempts ?? 0) + 1,
      at: this.now(),
      ...(reason ? { reason } : {}),
      ...(scope ? { scope: { ...scope } } : previous?.scope ? { scope: { ...previous.scope } } : {}),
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

  /**
   * Forget uncertain writes on the browser a successful read just showed as it stands now. With a
   * scope only entries recorded for that same target and backend are cleared: a read on one
   * browser says nothing about an uncertain write left on another. The page identity is not
   * compared: the write key names the page observed before the write, while the read names the
   * page after it, so a page change caused by the uncertain write would otherwise never match.
   * Without a scope every uncertain entry is cleared.
   */
  clearUncertain(scope?: LedgerScope): void {
    for (const [key, entry] of [...this.entriesByKey.entries()]) {
      if (entry.outcome !== "uncertain") continue;
      if (scope && !(entry.scope && entry.scope.target === scope.target && entry.scope.backend === scope.backend)) continue;
      this.entriesByKey.delete(key);
    }
  }
}

/**
 * Whether the next identical write may be sent. Only an uncertain write blocks the retry: a write
 * the browser refused, one that never went out, or one already confirmed is safe to send again.
 */
export function nextRetryDecision(previous: WriteLedgerEntry | null | undefined): RetryDecision {
  if (!previous) {
    return { decision: "retry", reason: "no earlier write is recorded for this action" };
  }
  if (previous.outcome === "pending") {
    return { decision: "do-not-retry", reason: "an identical browser write is already in progress" };
  }
  if (previous.outcome === "uncertain") {
    const why = previous.reason ? ` (${previous.reason})` : "";
    return {
      decision: "do-not-retry",
      reason: `the earlier write may already have happened${why}; read the page to check its state before trying again`,
    };
  }
  if (previous.outcome === "succeeded") {
    return { decision: "retry", reason: "the earlier write was confirmed by the browser" };
  }
  return { decision: "retry", reason: `the earlier write did not happen${previous.reason ? ` (${previous.reason})` : ""}` };
}
