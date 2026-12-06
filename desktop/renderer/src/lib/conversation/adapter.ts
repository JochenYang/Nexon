/**
 * The step between the service's event stream and the conversation the page shows.
 *
 * Every event the service sends is placed before it is used: which turn it belongs to, whether
 * it has already been applied, whether one before it was missed, and — for a tool — which call
 * it belongs to. The rows of the conversation are then updated from placed events only, so a
 * replayed or late event cannot show the same step twice, and a missed one is noticed instead of
 * leaving the conversation quietly out of step.
 *
 * It is kept apart from the page so that it can be checked on its own.
 */

/** An event as the service sends it. Only what is placed is read here. */
export interface WireEvent {
  type: string;
  /** The service numbers the events it sends; a replayed event carries the number it had. */
  seq?: number;
  [key: string]: unknown;
}

/** What the placing remembers between events. */
export interface Track {
  /** The number of the last event applied; null before the first numbered one. */
  sequence: number | null;
  /** How many turns the person has started; 0 before the first message. */
  turn: number;
  /** The call a running tool belongs to; null when no tool is running. */
  tool: string | null;
  /** How many tool calls the current turn has opened. */
  calls: number;
}

export const newTrack = (): Track => ({ sequence: null, turn: 0, tool: null, calls: 0 });

export interface Placement {
  /** The track after this event. */
  next: Track;
  /** The turn the event belongs to; 0 before the person's first message. */
  turn: number;
  /** The call a tool event belongs to, when it is one. */
  toolCall: string | null;
  /** A tool call began with this event. */
  toolOpened: boolean;
  /** A tool call ended with this event. */
  toolClosed: boolean;
  /** False when the event was applied already. */
  keep: boolean;
  /** True when a numbered event before this one never arrived. */
  gap: boolean;
}

/**
 * Place one event. A numbered event that is not newer than the last one applied is a replay and
 * is dropped. A number that skips past the last one means an event was missed: the conversation
 * is then out of step, and the caller reads it again rather than guess. The person's message
 * starts a turn; a tool call is opened by its start and closed by its end, and everything a tool
 * reports in between belongs to that call. The runtime runs one call at a time, so the call that
 * is open is the one a tool event speaks about.
 */
export function place(event: WireEvent, track: Track): Placement {
  const next: Track = { ...track };
  const placed: Placement = { next, turn: next.turn, toolCall: next.tool, toolOpened: false, toolClosed: false, keep: true, gap: false };

  if (typeof event.seq === "number" && Number.isFinite(event.seq)) {
    if (next.sequence !== null && event.seq <= next.sequence) {
      placed.keep = false;
      return placed;
    }
    placed.gap = next.sequence !== null && event.seq > next.sequence + 1;
    next.sequence = event.seq;
  }

  if (event.type === "user") {
    next.turn += 1;
    next.tool = null;
    next.calls = 0;
    placed.turn = next.turn;
    placed.toolCall = null;
    return placed;
  }

  if (event.type === "tool_start") {
    next.calls += 1;
    next.tool = `${next.turn}:${next.calls}`;
    placed.toolCall = next.tool;
    placed.toolOpened = true;
    return placed;
  }

  if (event.type === "tool_end") {
    placed.toolCall = next.tool;
    placed.toolClosed = next.tool !== null;
    next.tool = null;
    return placed;
  }

  if (event.type === "tool_output") placed.toolCall = next.tool;
  // A turn that ends leaves no call open, whatever became of it.
  if (event.type === "turn_end" || event.type === "interrupt") next.tool = null;
  return placed;
}

/** The events with which the model, the turn or the person moves on from the thought being streamed. */
const THOUGHT_ENDERS: ReadonlySet<string> = new Set([
  "user", "text", "assistant", "reasoning", "tool_start", "tool_output", "tool_end", "tool",
  "model_call", "approval_request", "turn_end", "interrupt", "stopping", "error",
]);

/**
 * Whether an event ends the thought being streamed. Only what the model and the turn produce, and
 * the person's own next message: a message they queue, a file they add or a setting they change
 * while the model thinks arrives between two pieces of the same thought and must not cut it in two.
 */
export function endsThought(type: string): boolean {
  return THOUGHT_ENDERS.has(type);
}
