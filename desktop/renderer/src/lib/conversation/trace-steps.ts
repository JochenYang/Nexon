/**
 * The steps of each turn of a conversation, for the call trace: each time the model was asked and
 * what came of it, each tool that ran, and each answer the person had to give. They are read from
 * the record the service keeps for a conversation, so the same steps are shown while the turn runs
 * and after the page is opened again.
 *
 * It is kept apart from the page so that it can be checked on its own.
 */

/** One event of the record, as the service sends it. Only what is read here is named. */
export interface TraceEvent {
  type: string;
  /** Seconds, as the record keeps them. */
  at?: number;
  [key: string]: unknown;
}

/** One time the model was asked: what it used, how long it took, and what it produced. */
export interface ModelStep {
  kind: "model";
  /** When the answer was over, in seconds. */
  at: number;
  /** How long the call took; null for a record made before that was kept. */
  durationMs: number | null;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
  /** What the model thought and what it wrote in this call, in characters. */
  thoughtChars: number;
  replyChars: number;
  /** How many tool calls the model asked for in this one. */
  toolCalls: number;
}

/** One tool that ran. */
export interface ToolStep {
  kind: "tool";
  at: number;
  name: string;
  /** What it was asked to do: the command, the path, the query or the address. */
  command: string;
  ok: boolean;
  status: string;
  /** When it began; null for a record made before that was kept. */
  startedAt: number | null;
  output: string;
}

/** One answer the person was asked for before a tool could run. */
export interface ApprovalStep {
  kind: "approval";
  at: number;
  command: string;
  /** Null while the answer has not been given. */
  allowed: boolean | null;
}

export type TraceStep = ModelStep | ToolStep | ApprovalStep;

export interface TraceTurn {
  at: number;
  /** The person's message that started the turn. */
  text: string;
  steps: TraceStep[];
  /** How the turn ended; null while it runs, or for a record that does not say. */
  end: { status: string; at: number } | null;
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * The turns of a conversation from its record, oldest first. A turn starts with the person's
 * message, unless the turn before it is still running: a message that arrives then steers it.
 * What the model thought and wrote is held until the record says the call is over, and then makes
 * one step with what that call used; a tool the record keeps whole is a step of its own; an answer
 * asked of the person is a step that is completed when the answer comes. A record from before
 * calls were kept has its thought and reply held until the next step, and is then a step without
 * what it used.
 */
export function traceTurns(history: TraceEvent[]): TraceTurn[] {
  const turns: TraceTurn[] = [];
  let turn: TraceTurn | null = null;
  // Set by `hold` as the model's first piece arrives; read when the call is over.
  let held = null as { at: number | null; thoughtChars: number; replyChars: number } | null;
  const hold = (at: number, startedAt: unknown): void => {
    if (held === null) held = { at: typeof startedAt === "number" ? startedAt : at, thoughtChars: 0, replyChars: 0 };
  };
  const release = (): void => {
    if (turn === null || held === null) return;
    turn.steps.push({
      kind: "model", at: held.at ?? turn.at, durationMs: null,
      promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0,
      thoughtChars: held.thoughtChars, replyChars: held.replyChars, toolCalls: 0,
    });
    held = null;
  };
  for (const event of history) {
    const at = number(event.at);
    switch (event.type) {
      case "user":
        // A message that steers the turn still running belongs to that turn; it does not start
        // another. A turn starts only with a message sent while no turn is running.
        if (event.steer === true) break;
        release();
        turn = { at, text: String(event.text ?? ""), steps: [], end: null };
        turns.push(turn);
        break;
      case "reasoning":
        if (turn === null) break;
        hold(at, event.startedAt);
        held!.thoughtChars += String(event.text ?? "").length;
        break;
      case "assistant":
        if (turn === null) break;
        hold(at, undefined);
        held!.replyChars += String(event.text ?? "").length;
        break;
      case "model_call": {
        if (turn === null) break;
        const usage = (event.usage ?? {}) as Record<string, unknown>;
        turn.steps.push({
          kind: "model", at,
          durationMs: typeof event.durationMs === "number" ? event.durationMs : null,
          promptTokens: number(usage.promptTokens),
          completionTokens: number(usage.completionTokens),
          cachedPromptTokens: number(usage.cachedPromptTokens),
          thoughtChars: held?.thoughtChars ?? 0,
          replyChars: held?.replyChars ?? 0,
          toolCalls: number(event.toolCalls),
        });
        held = null;
        break;
      }
      case "tool": {
        if (turn === null) break;
        release();
        const args = (event.args ?? {}) as Record<string, unknown>;
        turn.steps.push({
          kind: "tool", at, name: String(event.name ?? ""),
          command: String(args.command ?? args.path ?? args.query ?? args.url ?? ""),
          ok: event.ok !== false, status: String(event.status ?? ""),
          startedAt: typeof event.startedAt === "number" ? event.startedAt : null,
          output: String(event.output ?? ""),
        });
        break;
      }
      case "approval_request":
        if (turn !== null) turn.steps.push({ kind: "approval", at, command: String(event.command ?? ""), allowed: null });
        break;
      case "approval_result": {
        if (turn === null) break;
        // The answer belongs to the question still waiting; there is never more than one.
        const waiting = [...turn.steps].reverse().find((step) => step.kind === "approval" && step.allowed === null);
        if (waiting && waiting.kind === "approval") waiting.allowed = event.allow === true;
        break;
      }
      case "turn_end":
        if (turn !== null) turn.end = { status: String(event.status ?? ""), at };
        break;
      default:
        break;
    }
  }
  release();
  return turns;
}

/** How long a step took, in milliseconds; null when the record does not say. */
export function stepDurationMs(step: TraceStep): number | null {
  if (step.kind === "model") return step.durationMs;
  if (step.kind === "tool" && step.startedAt !== null) return Math.max(0, Math.round((step.at - step.startedAt) * 1000));
  return null;
}
