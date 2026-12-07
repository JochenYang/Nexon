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
 * `previous` is the cut this replaces. A turn whose message and rows are the same objects as
 * before is handed back as the same turn, so a turn that did not change is not drawn again when
 * the one after it grows.
 */
export function threadTurns<T extends { kind: string }>(items: T[], previous?: ThreadTurn<T>[]): ThreadTurn<T>[] {
  const turns: ThreadTurn<T>[] = [];
  for (const item of items) {
    if (item.kind === "user") {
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
