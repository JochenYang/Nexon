/**
 * The conversation's rows in the order they are shown. A turn's activity card is the last row of
 * its turn, always: while the turn runs it is the conversation's last row, and once the turn is
 * over it stays at the end of what that turn produced, after its reply and the notes that follow
 * it. Only the person's next message comes below it.
 *
 * The rows themselves are not changed; this only decides where a card is drawn. It is kept apart
 * from the page so that the order can be checked on its own.
 */
export function orderThreadRows<T extends { kind: string }>(items: T[]): T[] {
  // A turn is everything from one message of the person's up to the next one. Within a turn the
  // rows keep their order, except that the cards go last, in the order they came.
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
