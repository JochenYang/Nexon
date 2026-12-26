/**
 * The conversation's rows cut into turns: one turn after each message of the person's.
 *
 * It is kept apart from the page so that the cut can be checked on its own.
 */

/** A turn: what the person sent, then everything the agent did in answer, in the order it happened. */
export interface ThreadTurn<T> {
  user: T | null;
  rows: T[];
}

/**
 * The conversation cut into turns. Each turn is one message of the person's followed by the rows
 * the agent produced after it, in the order they happened: no row is moved to the end of its turn,
 * whatever kind it is. Rows that come before any message of the person's form a turn of their own,
 * with no message.
 *
 * A message steered into a running turn (`steer: true`) belongs to that turn and does not start
 * another: it stays a row where it was sent, the same way the service records it. Only a message
 * sent outside a running turn opens a new turn.
 *
 * `previous` is the cut this replaces. A turn whose message and rows are the same objects as
 * before is handed back as the same turn, so a turn that did not change is not drawn again when
 * the one after it grows.
 */
export function threadTurns<T extends { kind: string; steer?: boolean }>(items: T[], previous?: ThreadTurn<T>[]): ThreadTurn<T>[] {
  const turns: ThreadTurn<T>[] = [];
  for (const item of items) {
    if (item.kind === "user" && item.steer !== true) {
      turns.push({ user: item, rows: [] });
      continue;
    }
    if (turns.length === 0) turns.push({ user: null, rows: [] });
    turns[turns.length - 1].rows.push(item);
  }
  if (!previous) return turns;
  for (let at = 0; at < turns.length; at += 1) {
    const before = previous[at];
    const now = turns[at];
    if (!before || before.user !== now.user || before.rows.length !== now.rows.length) continue;
    if (before.rows.every((row, index) => row === now.rows[index])) turns[at] = before;
  }
  return turns;
}

/** One stretch of work: the tools a turn ran without an answer between them, and the thoughts they had. */
export interface StepRun<T> {
  /** The index of the run's first row. */
  at: number;
  /** The run's rows, in order; reasoning sits between the calls it belongs to. */
  rows: { item: T; index: number }[];
  /** How many of the rows are calls (or approval questions); a run with one is drawn as that call. */
  tools: number;
}

/**
 * The leading work of a finished turn, folded to one summary line: every row before its final
 * assistant reply (calls, thoughts, intermediate replies, notes and steered messages), excluding
 * the invisible totals row. Null while the turn is running, when no reply exists, or when nothing
 * precedes the reply.
 */
export function turnProcessFold<T extends { kind: string }>(rows: T[], turnOver: boolean): {
  at: number;
  replyAt: number;
  rows: { item: T; index: number }[];
} | null {
  if (!turnOver) return null;
  let replyAt = -1;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rows[index].kind === "assistant") { replyAt = index; break; }
  }
  if (replyAt <= 0) return null;
  const held = rows.slice(0, replyAt)
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.kind !== "stats");
  if (held.length === 0) return null;
  return { at: held[0].index, replyAt, rows: held };
}

/**
 * The rows a finished turn's fold steps around so they stay on the main timeline: a message the
 * person steered in, a sub-agent's card, and the line naming the report or task result that started
 * the turn.
 */
function staysOnTimeline(row: { kind: string; note?: string }): boolean {
  return row.kind === "user" || row.kind === "subagent"
    || (row.kind === "note" && (row.note === "subagent-finished" || row.note === "task-finished"));
}

/**
 * Leading process folds for a finished turn, split around any steered `user` messages so mid-turn
 * user instructions remain visible on the main timeline instead of disappearing inside a fold. A
 * sub-agent's card and the line that says whose report started the turn stay out for the same
 * reason: what ran and how it ended is still to be read once the turn is over.
 * When no such row precedes the final reply, this matches `turnProcessFold` as a single stretch.
 */
export function turnProcessFolds<T extends { kind: string; note?: string }>(rows: T[], turnOver: boolean): Array<{
  at: number;
  end: number;
  rows: { item: T; index: number }[];
}> {
  if (!turnOver) return [];
  let replyAt = -1;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rows[index].kind === "assistant") { replyAt = index; break; }
  }
  if (replyAt <= 0) return [];
  const folds: Array<{ at: number; end: number; rows: { item: T; index: number }[] }> = [];
  let start = 0;
  for (let index = 0; index <= replyAt; index += 1) {
    if (index < replyAt && !staysOnTimeline(rows[index])) continue;
    const held = rows.slice(start, index)
      .map((item, offset) => ({ item, index: start + offset }))
      .filter(({ item }) => item.kind !== "stats");
    if (held.length > 0) folds.push({ at: held[0].index, end: index, rows: held });
    start = index + 1;
  }
  return folds;
}

/**
 * The rows of one turn as stretches of work. A thought between two calls does not end the stretch:
 * it happened while the model was working, and a hidden thought must not cut one run of calls into
 * several summary lines. An answer does end it — what the model said between two calls is read by
 * the person, and belongs between them.
 *
 * A stretch keeps its row indices, so a caller can draw it where it happened.
 */
export function stepRuns<T extends { kind: string }>(rows: T[]): StepRun<T>[] {
  const runs: StepRun<T>[] = [];
  let canContinue = false;
  rows.forEach((item, index) => {
    // `stats` holds turn totals rendered only in the footer; it is invisible in the step stream
    // and must not split a leading thought from the tool calls that follow it.
    if (item.kind === "stats") return;
    if (item.kind !== "tool" && item.kind !== "approval" && item.kind !== "reasoning") {
      canContinue = false;
      return;
    }
    const open = runs[runs.length - 1];
    if (canContinue && open) {
      open.rows.push({ item, index });
      if (item.kind !== "reasoning") open.tools += 1;
      return;
    }
    runs.push({ at: index, rows: [{ item, index }], tools: item.kind === "reasoning" ? 0 : 1 });
    canContinue = true;
  });
  return runs;
}
