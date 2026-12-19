/**
 * Which row of a conversation a tool event belongs to.
 *
 * It is kept apart from the page so that it can be checked on its own.
 */

/** What the matcher reads of a row: what it is, which call it is, and whether it is still running. */
export interface ToolRowLike {
  kind: string;
  callId?: string;
  status?: string;
}

/** What the matcher reads of an event. */
export interface ToolEventLike {
  callId?: unknown;
}

/**
 * The index of the row a tool event belongs to, or -1 when there is none.
 *
 * A call keeps one identity from start to end, so an event that carries it finds its own row even
 * when parallel calls finish out of order. A row that carries no id — its start was read while the
 * call ran, or recorded before ids were kept — is the one an id-carrying event may still belong to;
 * a row that carries another call's id never is, and an event whose id matches nothing else draws
 * its own row. An event without an id belongs to the call still running, the last one started.
 */
export function toolRowIndex<T extends ToolRowLike>(items: readonly T[], event: object): number {
  const callId = typeof (event as ToolEventLike).callId === "string" ? (event as ToolEventLike).callId as string : "";
  if (callId) {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index];
      if (item.kind === "tool" && item.callId === callId) return index;
    }
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index];
      if (item.kind === "tool" && item.status === "running" && !item.callId) return index;
    }
    return -1;
  }
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === "tool" && item.status === "running") return index;
  }
  return -1;
}
