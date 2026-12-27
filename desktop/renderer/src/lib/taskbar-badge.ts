/**
 * What the dot on the app's taskbar button says, worked out from what the page already knows about the
 * conversations.
 *
 * The service's overview says which conversations wait on the person and which are running. A
 * conversation that stopped running while it was not the one being looked at has something to read,
 * and that is remembered here until the person opens it. Nothing here reads the service or the
 * window: the page calls in with what it saw.
 */

export type UnseenOutcome = "done" | "error";

/** What the overview says about one conversation that matters to the dot. */
export interface AttentionRow {
  id: string;
  busy: boolean;
  /** The reply is available even while the turn is saving its final snapshot. */
  turn_outcome?: UnseenOutcome;
  pending_approvals?: number;
  status?: string;
}

export interface AttentionCounts {
  waiting: number;
  error: number;
  done: number;
}

export interface AttentionLedger {
  /** The conversations that were running the last time the page looked. */
  running: Readonly<Record<string, true>>;
  /** The conversations that stopped running while they were not being looked at, and how that went. */
  unseen: Readonly<Record<string, UnseenOutcome>>;
}

/** The lists the service's overview keeps its conversations in; each one has the rows the dot reads. */
export interface AttentionOverview {
  no_project?: { sessions?: readonly AttentionRow[] };
  projects?: readonly { sessions?: readonly AttentionRow[] }[];
  /** Tasks the assistant dispatched, kept apart from the projects and listed in the sidebar too. */
  dispatched?: readonly AttentionRow[];
}

/**
 * Every conversation the overview lists, each once. A conversation can be in two lists at the same
 * time, so it is named by its id: a dispatched task is not in the project lists, and left out here it
 * would read as gone on the next look and lose what it left to be read.
 */
export function overviewRows(overview: AttentionOverview | null | undefined): AttentionRow[] {
  if (!overview) return [];
  const seen = new Set<string>();
  const rows: AttentionRow[] = [];
  for (const row of [
    ...(overview.no_project?.sessions ?? []),
    ...(overview.projects ?? []).flatMap((project) => [...(project.sessions ?? [])]),
    ...(overview.dispatched ?? []),
  ]) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    rows.push(row);
  }
  return rows;
}

/**
 * Looks at the overview are started from many places and answer in no order. This hands out a number
 * per look and says whether an answer is still the newest one's: an older answer describes a moment
 * that has passed, and taken late a conversation between two turns reads as finished.
 */
export function createOverviewGate() {
  let newest = 0;
  return {
    begin: () => ++newest,
    isCurrent: (look: number) => look === newest,
  };
}

export function emptyLedger(): AttentionLedger {
  return { running: {}, unseen: {} };
}

/**
 * Fold in what the overview says now. A conversation that was running and is not any more has
 * something to read, unless it is the one being looked at; one that is running again has not. A
 * conversation that is gone from the overview is forgotten with what it left behind.
 */
export function settleLedger(
  ledger: AttentionLedger,
  rows: readonly AttentionRow[],
  viewed: string | null,
): AttentionLedger {
  const running: Record<string, true> = {};
  for (const row of rows) {
    if (row.busy && !row.turn_outcome) running[row.id] = true;
  }
  const unseen: Record<string, UnseenOutcome> = {};
  for (const row of rows) {
    if (running[row.id]) continue;
    const before = ledger.unseen[row.id];
    if (before) {
      unseen[row.id] = before;
    } else if (ledger.running[row.id] && row.id !== viewed) {
      unseen[row.id] = row.turn_outcome ?? (row.status === "error" ? "error" : "done");
    }
  }
  return { running, unseen };
}

/** A conversation the page watched end out of sight of the person has something to read. */
export function markFinished(ledger: AttentionLedger, id: string, outcome: UnseenOutcome): AttentionLedger {
  const running = { ...ledger.running };
  delete running[id];
  return { running, unseen: { ...ledger.unseen, [id]: outcome } };
}

/** The person opened a conversation: what it ended with has been seen. */
export function forget(ledger: AttentionLedger, id: string): AttentionLedger {
  if (!ledger.unseen[id]) return ledger;
  const unseen = { ...ledger.unseen };
  delete unseen[id];
  return { running: ledger.running, unseen };
}

/**
 * How many conversations are in each state. Waiting on the person is what the overview says, plus the
 * conversations named in `waitingElsewhere` (the open one while a question card is up); a conversation
 * is counted once however many approvals it has.
 */
export function attentionCounts(
  ledger: AttentionLedger,
  rows: readonly AttentionRow[],
  waitingElsewhere: readonly string[] = [],
): AttentionCounts {
  const waiting = new Set(rows.filter((row) => (row.pending_approvals ?? 0) > 0).map((row) => row.id));
  for (const id of waitingElsewhere) waiting.add(id);
  let error = 0;
  let done = 0;
  for (const outcome of Object.values(ledger.unseen)) {
    if (outcome === "error") error += 1;
    else done += 1;
  }
  return { waiting: waiting.size, error, done };
}
