/**
 * The conversation's rows in the order they are shown, and grouped the way they are drawn: one
 * turn after each message of the person's.
 *
 * It is kept apart from the page so that the order can be checked on its own.
 */

/** A turn: what the person sent, then everything the agent did in answer, in the order it happened. */
export interface ThreadTurn<T> {
  user: T | null;
  rows: T[];
}

/**
 * The rows of a turn in the order they are shown. A turn's activity card is the last row of its
 * turn, always: while the turn runs it is the conversation's last row, and once the turn is over
 * it stays at the end of what that turn produced, after its reply and the notes that follow it.
 * Only the person's next message comes below it.
 *
 * The rows themselves are not changed; this only decides where a card is drawn.
 */
export function orderThreadRows<T extends { kind: string }>(items: T[]): T[] {
  const shown: T[] = [];
  let turn: T[] = [];
  const closeTurn = () => {
    shown.push(...turn.filter((item) => item.kind !== "activity"), ...turn.filter((item) => item.kind === "activity"));
    turn = [];
  };
  for (const item of items) {
    if (item.kind === "user") closeTurn();
    turn.push(item);
  }
  closeTurn();
  return shown;
}

/**
 * The conversation cut into turns. Each turn is one message of the person's followed by the rows
 * the agent produced after it, in the order they are shown (see `orderThreadRows`). Rows that
 * come before any message of the person's form a turn of their own, with no message.
 */
export function threadTurns<T extends { kind: string }>(items: T[]): ThreadTurn<T>[] {
  const turns: ThreadTurn<T>[] = [];
  for (const item of orderThreadRows(items)) {
    if (item.kind === "user") {
      turns.push({ user: item, rows: [] });
      continue;
    }
    if (turns.length === 0) turns.push({ user: null, rows: [] });
    turns[turns.length - 1].rows.push(item);
  }
  return turns;
}
