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
    // A message steered into a running turn (`steer: true`) is a row inside that turn, not the
    // start of a new one: it does not bump the turn and does not close a tool call still running.
    if (event.steer === true) return placed;
    next.turn += 1;
    next.tool = null;
    next.calls = 0;
    placed.turn = next.turn;
    placed.toolCall = null;
    return placed;
  }

  if (event.type === "tool_start") {
    next.calls += 1;
    const id = typeof event.callId === "string" && event.callId ? event.callId : `${next.turn}:${next.calls}`;
    next.tool = id;
    placed.toolCall = id;
    placed.toolOpened = true;
    return placed;
  }

  if (event.type === "tool_end") {
    const id = typeof event.callId === "string" && event.callId ? event.callId : next.tool;
    placed.toolCall = id;
    placed.toolClosed = id !== null;
    if (next.tool === id) next.tool = null;
    return placed;
  }

  if (event.type === "tool_output") {
    placed.toolCall = typeof event.callId === "string" && event.callId ? event.callId : next.tool;
  }
  // A turn that ends leaves no call open, whatever became of it.
  if (event.type === "turn_end" || event.type === "interrupt") next.tool = null;
  return placed;
}

/** The events with which the model, the turn or the person moves on from the thought being streamed. */
const THOUGHT_ENDERS: ReadonlySet<string> = new Set([
  "user", "text", "assistant", "reasoning", "tool_start", "tool_output", "tool_end", "tool",
  "model_call", "approval_request", "ask_request", "turn_end", "interrupt", "stopping", "error",
]);

/**
 * Whether an event ends the thought being streamed. Only what the model and the turn produce, and
 * the person's own next message: a message they queue, a file they add or a setting they change
 * while the model thinks arrives between two pieces of the same thought and must not cut it in two.
 * A message steered into the running turn is read on the model's next call; the thought in flight
 * finishes first, so it does not end the thought either.
 */
export function endsThought(type: string, steer = false): boolean {
  if (type === "user" && steer) return false;
  return THOUGHT_ENDERS.has(type);
}

/** The least a thread row needs to decide which block a streamed piece belongs to. */
export interface StreamRow {
  kind: string;
  live?: boolean;
  steer?: boolean;
  endedAt?: number;
}

/**
 * A streamed model call can put thought and answer pieces in any order (a provider may emit a
 * reasoning chunk after some answer text), and a steered message can sit inside the same stretch.
 * The assistant and reasoning rows after the last other row form the current call's live block.
 */
export function streamSegmentStart<T extends StreamRow>(items: readonly T[]): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === "assistant" || item.kind === "reasoning") continue;
    // A retry or media note can arrive while one call is still streaming; it does not end the
    // call's answer or thought block.
    if (item.kind === "note") continue;
    if (item.kind === "user" && item.steer === true) continue;
    return index + 1;
  }
  return 0;
}

/**
 * Index of the live assistant block a streamed piece belongs to, or -1. A steered message the
 * person sent while the block was still being written is drawn after it, and a thought that
 * arrives between two answer pieces does not end the answer: both stay in the same block until
 * the model call ends.
 */
export function liveAssistantIndex<T extends StreamRow>(items: readonly T[]): number {
  const start = streamSegmentStart(items);
  for (let index = items.length - 1; index >= start; index -= 1) {
    const item = items[index];
    if (item.kind === "assistant" && item.live === true) return index;
  }
  return -1;
}

/** Index of the thought still being streamed in the current call, or -1. */
export function openReasoningIndex<T extends StreamRow>(items: readonly T[]): number {
  const start = streamSegmentStart(items);
  for (let index = items.length - 1; index >= start; index -= 1) {
    const item = items[index];
    if (item.kind === "reasoning" && item.endedAt === undefined) return index;
  }
  return -1;
}

/**
 * Index of the current call's reasoning row, open or already ended, so a late piece of thought
 * joins the thought already shown instead of opening a second block between answer pieces.
 */
export function streamReasoningIndex<T extends StreamRow>(items: readonly T[]): number {
  const start = streamSegmentStart(items);
  for (let index = items.length - 1; index >= start; index -= 1) {
    if (items[index].kind === "reasoning") return index;
  }
  return -1;
}

/** The model call that just ended settles the assistant block it was writing, before any steer row. */
export function settleLiveAssistant<T extends StreamRow>(items: readonly T[]): T[] {
  const at = liveAssistantIndex(items);
  if (at < 0) return items as T[];
  const row = items[at];
  if (row.kind !== "assistant") return items as T[];
  const copy = items.slice();
  copy[at] = { ...row, live: false };
  return copy;
}
