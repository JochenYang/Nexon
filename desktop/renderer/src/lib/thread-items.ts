/**
 * The thread a conversation is drawn from: the rows it is made of, and the fold that turns the
 * service's events into them.
 *
 * It is kept apart from the page so that it can be checked on its own: nothing here reads the
 * page, the window or the service.
 */

import type { FileDiffLine } from "@/components/agents/file-diff";
import type { TodoItem as TodoRow } from "@/components/agents/todo-list";
import type { AskCardAnswer, AskCardQuestion } from "@/components/agents/ask-card";
import type { UiEvent } from "../api";
import { endsThought, liveAssistantIndex, openReasoningIndex, settleLiveAssistant, streamReasoningIndex } from "./conversation/adapter";
import { toolRowIndex } from "./conversation/tool-rows";
import { foldSubagentStart, subagentEnded, type SubagentRow } from "./subagents";
import { sourcesOf, type TurnSource } from "./turn-sources";
import { opensNoticeTurn } from "./thread-rows";
import { generationRate } from "./rate";

export type ToolStatus = "running" | "success" | "concerns" | "error" | "denied" | "stopped";

/** Compact summary of one inner call made inside a `code` program. */
export interface CodeSubcallSummary {
  id?: string;
  name: string;
  target?: string;
  ok: boolean;
  status?: string;
  diffPath?: string;
  readBeforeWrite?: "unread" | "changed" | "partial";
}

/** The fixed proactive-advisor hit categories and failure causes a suggestion row may carry. */
export const REVIEW_HIT_KEYS = [
  "ignored_constraint",
  "going_in_circles",
  "candidate_as_fact",
  "ignored_advice",
  "misled_by_tool_result",
  "answer_mismatch",
] as const;
export const REVIEW_FAILURE_KEYS = ["timeout", "context_overflow", "model_unavailable", "inconclusive"] as const;

export type Item =
  | { id: string; kind: "user"; text: string; at?: number; fresh?: boolean;
      /** The number the service gave this message: what taking it back is asked by. */
      n?: number;
      /** The names of the files that went with the message, as the service kept them. */
      attachments?: string[];
      /** Drawn the moment it was sent, before the service echoed it back. */
      optimistic?: boolean;
      /** Sent while a turn was running, to be read on the model's next call. */
      steer?: boolean;
      /** Said by the service once that call has it; until then the row says it is waiting. */
      steerPending?: boolean;
      /** Team or coordinator messages come from another session, not the person: drawn as an attributed note. */
      from?: "lead" | "worker" | "task" | "coordinator";
      sender?: { workerId?: string; sessionId?: string; role?: string; label?: string } }
  // `streamStart` / `streamEnd` are when the first and the last piece of this block arrived.
  | { id: string; kind: "assistant"; text: string; live?: boolean; at?: number; fresh?: boolean;
      streamStart?: number; streamEnd?: number }
  // What the model thought before an answer: as it arrived (`at` is when it began) or as the
  // journal kept it whole. `endedAt` is when the model moved on.
  | { id: string; kind: "reasoning"; text: string; at?: number; endedAt?: number;
      streamStart?: number; streamEnd?: number }
  | { id: string; kind: "tool"; command: string; description?: string; output: string;
      status: ToolStatus;
      /** External pages this call read, for the turn's source list. */
      sources?: TurnSource[];
      /** Which tool ran, from the event; a built-in file tool is not a shell command. */
      name?: string;
      /** What it worked on (a path, a pattern, a query), for rows whose tool takes no `command`. */
      target?: string;
      /** Which call this row is, from the event adapter; a call keeps one identity from start to end. */
      callId?: string;
      /** A screenshot a computer batch came back with, or images inner reads returned via code. */
      image?: string;
      /** More than one picture from one call; the first is also kept in `image`. */
      images?: string[];
      /** A review step's own facts: the model that answered, its tokens and verdict. */
      review?: {
        model?: string; provider?: string; durationMs?: number;
        inputTokens?: number; cachedTokens?: number; outputTokens?: number;
        verdict?: string;
      };
      /** A write/edit step's bounded diff: the hunks and line counts shown inside its panel. */
      diff?: {
        path?: string; additions: number; deletions: number; truncated: boolean;
        hunks: Array<{ oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }>;
      };
      /** Bounded diffs collected from inner write/edit calls inside a `code` program. */
      diffs?: Array<{
        path?: string; additions: number; deletions: number; truncated: boolean;
        hunks: Array<{ oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }>;
      }>;
      diffsTruncated?: boolean;
      /** Compact summaries of inner calls made inside a `code` program. */
      subcallList?: CodeSubcallSummary[];
      subcallListTruncated?: boolean;
      /** File path associated with a `readBeforeWrite` refusal (especially from inside `code`). */
      readBeforeWritePath?: string;
      /** True when a `code` call truncated its captured output, logs, or inspections. */
      outputTruncated?: boolean;
      /** When the command began and ended, for how long it took. */
      startedAt?: number;
      endedAt?: number;
      /** A write refused because the file was never read here, only partly read, or changed since it was. */
      readBeforeWrite?: "unread" | "changed" | "partial";
      /** The result was too large for the history and was written out as an artifact. */
      artifact?: { id: string; bytes: number; digest: string; path: string };
      /** Of a batch tool, how many sub-calls already finished before a failure: they need no redo. */
      completed?: number }
  // `source` says where the list came from: a snapshot when the folder has no Git, and then each
  // file's diff is this conversation's to give.
  | {
      id: string;
      kind: "changes";
      files: { path: string; added: number; deleted: number }[];
      source?: "snapshot";
      from?: string;
      to?: string;
      message?: number;
    }
  // What one turn's model calls used and how long they took, for the line under its reply. It is
  // the turn's own total: every call since the person's last message belongs to it. `modelMs` is
  // what the calls took altogether; `streamMs` is the part of that in which the model was writing
  // its answer, which is what a speed is measured against.
  | { id: string; kind: "stats"; outputTokens: number; inputTokens: number; cachedTokens: number;
      modelMs: number; streamMs: number; /** The answer's tokens in the calls that have a writing window. */
      rateTokens: number; calls: number; /** Calls whose request no longer started with the previous one's prefix. */
      diverged: number; /** Some of the speed came from whole-call throughput, not a writing window. */
      rateApprox?: boolean; endedAt?: number }
  // A line the page adds between the messages, saying what happened around them. Which kind it is
  // decides its words: the page translates them, so they are not the service's own English.
  | { id: string; kind: "note"; text: string; at?: number; note?: "stall-warning" | "stall-stop" | "compacting" | "compacted" | "auto-compacted" | "context-edited" | "context-folded" | "compact-failed" | "retracted" | "retract-failed" | "retract-no-files" | "retract-kept-files" | "subagent-finished" | "goal-continuation-limit" | "goal-continuation-held" | "loop-detected" | "output-limit" | "retry" | "tool-window" | "media-degraded" | "review-suggestion" | "hook-message" | "mode-notice" | "advisor-checking" | "task-finished"; tokens?: number; summary?: string; usage?: number; window?: number;
      /** A media degradation note: its enumerated reason and where it came from. */
      reason?: string; source?: string;
      /** A hook display message: the hook event that produced it. */
      hookEvent?: string;
      /** A proactive advisor's fixed category, failure cause and expandable advice. */
      hit?: string; failure?: string; advice?: string; reviewKind?: "periodic" | "final";
      /** A retry's wait: how long, and where the wait was asked for. */
      waitMs?: number; waitSource?: string;
      /** How many things the note names; the line counts them without the page parsing its text. */
      count?: number;
      /** What a fold kept for reuse, and what it already ruled out. */
      commands?: string[]; deadEnds?: string[];
      /** Whether the summary request started with the main request's prefix. */
      prefixReused?: boolean }
  // A line the harness adds when a turn ends some way other than with a reply. `stopped` marks the
  // ones the person ended; `detail` is the harness's own reason, for anyone who wants it.
  | { id: string; kind: "receipt"; text: string; error?: boolean; stopped?: boolean; detail?: string }
  | { id: string; kind: "approval"; approvalId: string; command: string; description?: string;
      reason?: string; status: "pending" | "approved" | "denied"; preview?: ApprovalPreview;
      /** How many values the service hid from this card; the command it runs is the whole one. */
      redacted?: number;
      /** The person had allowed this operation before, but what it covered has changed since. */
      stale?: true;
      /** A category that is refused in every mode: the card offers no way to allow it for good. */
      terminal?: true;
      /** The desktop app a computer batch targets, when the helper identified it. */
      app?: { name: string; path: string };
      /** The card offers a session-scoped grant for this app. */
      sessionScope?: true;
      /** The structured action the service described, rendered through the page's translations. */
      action?: string;
      target?: { kind: string; label: string };
      capabilities?: string[];
      allowSession?: true;
      allowAlways?: true }
  | { id: string; kind: "ask"; askId: string; questions: AskCardQuestion[];
      status: "pending" | "answered" | "dismissed"; answers?: AskCardAnswer[] }
  | { id: string; kind: "widget"; title: string; html: string; height?: number }
  | { id: string; kind: "plan"; planId: string; title: string; summary?: string; body: string; steps?: string[]; requestApproval: boolean }
  // What a scheduled task left in the assistant's conversation when it ran: the prompt it was
  // given, and the reply it came back with. Nothing here was said by the person in this turn.
  | { id: string; kind: "scheduled"; scheduleId: string; prompt: string; reply: string;
      ok: boolean; error?: string; at?: number }
  // A sub-agent the turn started, kept as one row that says how it stands from the event that
  // started it to the event that says how it ended.
  | SubagentRow;

/** What a `write`, an `edit` or a mail send is about to do: shown on the approval card, never stored. */
export interface ApprovalPreview {
  kind: "write" | "edit" | "mail";
  path: string;
  blocks: { before?: string; after: string }[];
  truncated: boolean;
}

/** The service's preview, taken only when it has the shape the card knows how to draw. */
export function approvalPreview(value: unknown): ApprovalPreview | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  if (row.kind !== "write" && row.kind !== "edit" && row.kind !== "mail") return undefined;
  const blocks = Array.isArray(row.blocks)
    ? row.blocks.flatMap((block) => {
      if (!block || typeof block !== "object") return [];
      const item = block as Record<string, unknown>;
      if (typeof item.after !== "string") return [];
      return [{ ...(typeof item.before === "string" ? { before: item.before } : {}), after: item.after }];
    })
    : [];
  if (!blocks.length) return undefined;
  return {
    kind: row.kind, path: typeof row.path === "string" ? row.path : "", blocks, truncated: row.truncated === true,
  };
}

export let counter = 0;
export const nextId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${counter++}`;

/** The events that only add text to the block that is open; a run of them is folded into one. */
export const APPENDS: ReadonlySet<string> = new Set(["text", "reasoning_delta", "tool_output"]);

/** Closes the thought being streamed, if the turn still has one open, at `at`. */
export function endThought(items: Item[], at: number): Item[] {
  // A steered message can sit after the thought while its call is still streaming; the open
  // thought behind those rows is still the one to close.
  const atIndex = openReasoningIndex(items);
  if (atIndex < 0) return items;
  const last = items[atIndex];
  if (last.kind !== "reasoning") return items;
  // A wait the model never filled with a thought leaves nothing to read, so it leaves no block.
  if (!last.text.trim()) return [...items.slice(0, atIndex), ...items.slice(atIndex + 1)];
  const copy = items.slice();
  copy[atIndex] = { ...last, endedAt: at };
  return copy;
}

/** Seconds since the epoch, the unit the event stream stamps its events with. */
export const nowSeconds = () => Date.now() / 1000;

/** What a search looked for, or what address a fetch read: the built-in tools name it in their arguments. */
export function toolTarget(args: { query?: string; url?: string; path?: string; pattern?: string }): string | undefined {
  const pick = (value: string | undefined) => (typeof value === "string" && value.trim() ? value.trim() : "");
  const path = pick(args.path);
  const pattern = pick(args.pattern);
  // A search names both what it looks for and where; showing one of them loses half the row.
  if (path && pattern) return `${pattern} · ${path}`;
  const named = path || pattern || pick(args.query) || pick(args.url);
  return named || undefined;
}

export function askQuestionsOf(raw: unknown): AskCardQuestion[] {
  if (!Array.isArray(raw)) return [];
  const out: AskCardQuestion[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    const question = typeof row.question === "string" ? row.question.trim() : "";
    const optionsRaw = Array.isArray(row.options) ? row.options : [];
    const options = optionsRaw.flatMap((opt) => {
      if (!opt || typeof opt !== "object" || Array.isArray(opt)) return [];
      const o = opt as Record<string, unknown>;
      const label = typeof o.label === "string" ? o.label.trim() : "";
      if (!label) return [];
      const description = typeof o.description === "string" && o.description.trim() ? o.description.trim() : undefined;
      return [{ label, ...(description ? { description } : {}) }];
    });
    if (!question || options.length === 0) continue;
    const id = typeof row.id === "string" && row.id.trim() ? row.id.trim() : undefined;
    out.push({
      ...(id ? { id } : {}),
      question,
      options,
      ...(typeof row.multiSelect === "boolean" ? { multiSelect: row.multiSelect } : {}),
      ...(typeof row.allowOther === "boolean" ? { allowOther: row.allowOther } : {}),
    });
  }
  return out;
}

export function askAnswersOf(raw: unknown): AskCardAnswer[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const row = entry as Record<string, unknown>;
    const question = typeof row.question === "string" ? row.question : "";
    const selected = Array.isArray(row.selected)
      ? row.selected.filter((item): item is string => typeof item === "string")
      : [];
    const other = typeof row.other === "string" && row.other.trim() ? row.other.trim() : undefined;
    const id = typeof row.id === "string" && row.id.trim() ? row.id.trim() : undefined;
    return [{ ...(id ? { id } : {}), question, selected, ...(other ? { other } : {}) }];
  });
}

export function widgetOf(raw: unknown): { title: string; html: string; height?: number } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const title = typeof row.title === "string" ? row.title.trim() : "";
  const html = typeof row.html === "string" ? row.html.trim() : "";
  if (!title || !html) return null;
  const height = typeof row.height === "number" && Number.isFinite(row.height) ? row.height : undefined;
  return { title, html, ...(height !== undefined ? { height } : {}) };
}

export function planOf(raw: unknown): { planId: string; title: string; summary?: string; body: string; steps?: string[]; requestApproval: boolean } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const title = typeof row.title === "string" ? row.title.trim() : "";
  const body = typeof row.body === "string" ? row.body.trim() : "";
  if (!title || !body) return null;
  const planId = typeof row.id === "string" && row.id.trim() ? row.id.trim() : nextId("p");
  const summary = typeof row.summary === "string" && row.summary.trim() ? row.summary.trim() : undefined;
  const steps = Array.isArray(row.steps)
    ? row.steps.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map((s) => s.trim())
    : undefined;
  const requestApproval = row.requestApproval !== false;
  return {
    planId,
    title,
    ...(summary ? { summary } : {}),
    body,
    ...(steps && steps.length > 0 ? { steps } : {}),
    requestApproval,
  };
}

/**
 * The line that opened the current turn, or -1. A message steered into a running turn is a row
 * inside it, so it does not move the turn's start. A task or sub-agent notice opens a turn too,
 * so its usage stays with that notice's reply rather than growing the previous turn's stats.
 */
export function lastTurnStart(items: Item[]): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if ((item.kind === "user" && item.steer !== true) || opensNoticeTurn(item)) return index;
  }
  return -1;
}

/** Marks the turn's totals as finished; the line under its reply shows only once the turn is over. */
export function closeStats(items: Item[], endedAt: number): Item[] {
  const since = lastTurnStart(items);
  // The turn is over, so nothing it wrote is still arriving. A reply that came after the last
  // model call was recorded would otherwise stay marked as streaming for good, and what only
  // shows once a reply has ended — the tail of a plan fence the model left open — would stay
  // hidden until the conversation was opened again.
  let settled = false;
  const list = items.map((item, position) => {
    if (position <= since || item.kind !== "assistant" || item.live !== true) return item;
    settled = true;
    return { ...item, live: false };
  });
  const source = settled ? list : items;
  const index = source.findIndex((item, position) => item.kind === "stats" && position > since);
  const stats = index < 0 ? null : source[index];
  if (!stats || stats.kind !== "stats" || stats.endedAt !== undefined) return source;
  return [...source.slice(0, index), { ...stats, endedAt }, ...source.slice(index + 1)];
}

/**
 * What the thread looks like once message `n` has been taken back: that message and everything
 * after it are gone. The lines that say what happened are added when the service has answered.
 */
export function cutAt(items: Item[], n: number): Item[] {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === "user" && item.n === n) return items.slice(0, index);
  }
  return items;
}

/** Pictures a tool event carries, from the single legacy field and the ordered list. */
function eventToolImages(ev: Record<string, unknown>): string[] {
  const list: string[] = [];
  if (Array.isArray(ev.images)) {
    for (const row of ev.images) if (typeof row === "string" && row && !list.includes(row)) list.push(row);
  }
  if (typeof ev.image === "string" && ev.image && !list.includes(ev.image)) list.unshift(ev.image);
  return list;
}

/**
 * Folds one event into the thread. `live` marks the rows it creates as new arrivals, which is what
 * plays the entrance: history replayed on open passes `false`, so opening a conversation does not
 * animate every row it already has.
 */
export function reduceEvent(items: Item[], ev: UiEvent, live = true): Item[] {
  const at = typeof ev.at === "number" ? ev.at : nowSeconds();
  // What the model or the turn does next ends the thought being streamed: its time is kept for its
  // title. A message queued or a setting changed meanwhile does not.
  if (endsThought(ev.type, ev.steer === true)) items = endThought(items, at);
  switch (ev.type) {
    case "user": {
      const names = Array.isArray(ev.attachments) ? ev.attachments.map((name) => String(name)) : undefined;
      const text = String(ev.text ?? "");
      const from = ev.source === "lead" || ev.source === "worker" || ev.source === "task" || ev.source === "coordinator"
        ? ev.source : undefined;
      const rawSender = ev.sender && typeof ev.sender === "object" && !Array.isArray(ev.sender)
        ? ev.sender as Record<string, unknown>
        : null;
      const sender = rawSender ? {
        ...(typeof rawSender.workerId === "string" ? { workerId: rawSender.workerId } : {}),
        ...(typeof rawSender.sessionId === "string" ? { sessionId: rawSender.sessionId } : {}),
        ...(typeof rawSender.role === "string" ? { role: rawSender.role } : {}),
        ...(typeof rawSender.label === "string" ? { label: rawSender.label } : {}),
      } : undefined;
      if (from) {
        return [...items, {
          id: nextId("tm"), kind: "user", text, at: ev.at, fresh: live, from,
          ...(sender ? { sender } : {}),
        }];
      }
      // A message steered into a turn that ended without reading it comes back as the message that
      // starts the next turn. Its earlier row goes, and the message is drawn where that turn is:
      // the turn may not be the next one — messages queued before it ran first.
      const kept = typeof ev.replaces === "number"
        ? items.filter((item) => !(item.kind === "user" && item.n === ev.replaces))
        : items;
      // The message the person just sent is on screen from the moment it was sent; the event says
      // the same thing, so it takes that row's place instead of drawing it a second time.
      let waiting = -1;
      let waitingRow: Extract<Item, { kind: "user" }> | null = null;
      for (let index = kept.length - 1; index >= 0; index -= 1) {
        const item = kept[index];
        if (item.kind === "user" && item.optimistic && item.text === text) {
          waiting = index;
          waitingRow = item;
          break;
        }
      }
      if (waiting >= 0 && waitingRow) {
        const copy = kept.slice();
        copy[waiting] = {
          ...waitingRow,
          text,
          at: typeof ev.at === "number" ? ev.at : waitingRow.at,
          optimistic: false,
          // The pop has already played on the row that was there.
          fresh: false,
          ...(typeof ev.n === "number" ? { n: ev.n } : {}),
          ...(names && names.length ? { attachments: names } : {}),
          // What the service says it is, not what the page guessed when the message was sent.
          steer: ev.steer === true,
          steerPending: ev.steer === true,
          ...(from ? { from, ...(sender ? { sender } : {}) } : {}),
        };
        return copy;
      }
      return [...kept, {
        id: nextId("u"), kind: "user", text, at: ev.at, fresh: live,
        ...(typeof ev.n === "number" ? { n: ev.n } : {}),
        ...(names && names.length ? { attachments: names } : {}),
        ...(ev.steer === true ? { steer: true, steerPending: true } : {}),
      }];
    }
    case "unqueued":
    case "steer_withdrawn": {
      // A queued message that had been steered into a turn is taken back: the row drawn for that
      // steer goes with it. `steer_withdrawn` is the same thing said in the record, for a
      // conversation opened again.
      const n = typeof ev.n === "number" ? ev.n : null;
      if (n === null) return items;
      const rest = items.filter((item) => !(item.kind === "user" && item.n === n));
      return rest.length === items.length ? items : rest;
    }
    case "steer_read": {
      // The service put a steered message into the conversation for the next call: its row stops
      // saying that it is waiting.
      const n = typeof ev.n === "number" ? ev.n : null;
      if (n === null) return items;
      for (let index = items.length - 1; index >= 0; index -= 1) {
        const item = items[index];
        if (item.kind !== "user" || item.n !== n) continue;
        if (item.steerPending !== true) return items;
        const copy = items.slice();
        copy[index] = { ...item, steerPending: false };
        return copy;
      }
      return items;
    }
    case "assistant":
      return [...items, { id: nextId("a"), kind: "assistant", text: String(ev.text ?? ""), at: ev.at, fresh: live }];
    case "thinking": {
      // The model has been asked and has not said anything yet. The wait is shown where the answer
      // will be, so the conversation says what the status line says; what the model thinks then
      // streams into this block. A thought from the call before is over once the model is asked
      // again, so it ends here and a new one starts.
      const open = openReasoningIndex(items);
      if (open >= 0) {
        const row = items[open];
        if (row.kind !== "reasoning" || !row.text) return items;
        const copy = items.slice();
        copy[open] = { ...row, endedAt: at };
        copy.push({ id: nextId("th"), kind: "reasoning", text: "", at, streamStart: at, streamEnd: at });
        return copy;
      }
      return [...items, { id: nextId("th"), kind: "reasoning", text: "", at, streamStart: at, streamEnd: at }];
    }
    case "reasoning_delta": {
      // The thought arrives in pieces; they make one block where the thought happened. A steered
      // message drawn after the block does not take its pieces: the call in flight finishes first.
      // A provider may also send a thought piece after some answer text; it joins the same call's
      // thought block instead of opening a block that would split the answer around it.
      const delta = String(ev.delta ?? "");
      const open = streamReasoningIndex(items);
      if (open >= 0) {
        const row = items[open];
        if (row.kind === "reasoning") {
          const copy = items.slice();
          copy[open] = { ...row, text: row.text + delta, streamEnd: at };
          return copy;
        }
      }
      const row = { id: nextId("th"), kind: "reasoning" as const, text: delta, at, streamStart: at, streamEnd: at };
      const answer = liveAssistantIndex(items);
      if (answer >= 0) return [...items.slice(0, answer), row, ...items.slice(answer)];
      return [...items, row];
    }
    case "reasoning":
      // A reload brings the thought whole, before the reply it preceded; the journal says when it
      // began and ended, so the block can still say how long it took.
      return [...items, { id: nextId("th"), kind: "reasoning", text: String(ev.text ?? ""), at: typeof ev.startedAt === "number" ? ev.startedAt : ev.at, endedAt: ev.at }];
    case "text": {
      const delta = String(ev.delta ?? "");
      const open = liveAssistantIndex(items);
      if (open >= 0) {
        const row = items[open];
        if (row.kind === "assistant") {
          const copy = items.slice();
          copy[open] = { ...row, text: row.text + delta, streamEnd: at };
          return copy;
        }
      }
      // A new block of prose is one more thing the turn did, in the place it happened.
      return [...items, { id: nextId("a"), kind: "assistant", text: delta, live: true, fresh: live, streamStart: at, streamEnd: at }];
    }
    case "model_call": {
      const settled = settleLiveAssistant(items);
      // What the call used belongs to the turn the person's last message started.
      const usage = (ev.usage ?? {}) as { promptTokens?: unknown; completionTokens?: unknown; cachedPromptTokens?: unknown };
      const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
      // The reference client's figure: all output tokens over first-content-to-end. An old journal
      // has no `firstContentMs`; the first answer piece stands in for it.
      const rate = generationRate(
        count(usage.completionTokens),
        count(ev.durationMs),
        count(ev.firstContentMs) || count(ev.answerStartMs),
      );
      const added = {
        outputTokens: count(usage.completionTokens),
        inputTokens: count(usage.promptTokens),
        cachedTokens: count(usage.cachedPromptTokens),
        modelMs: count(ev.durationMs),
        streamMs: rate?.ms ?? 0,
        rateTokens: rate?.tokens ?? 0,
        // The figure is the reference client's own definition, not a fallback: no caveat marker.
        rateApprox: false,
        calls: 1,
        // A call whose prefix changed cannot read what the previous one wrote into the cache.
        diverged: ev.prefix === "diverged" ? 1 : 0,
      };
      const since = lastTurnStart(settled);
      const index = settled.findIndex((item, position) => item.kind === "stats" && position > since);
      const stats = index < 0 ? null : settled[index];
      if (!stats || stats.kind !== "stats") return [...settled, { id: nextId("s"), kind: "stats", ...added }];
      return [...settled.slice(0, index), {
        ...stats,
        outputTokens: stats.outputTokens + added.outputTokens,
        inputTokens: stats.inputTokens + added.inputTokens,
        cachedTokens: stats.cachedTokens + added.cachedTokens,
        modelMs: stats.modelMs + added.modelMs,
        streamMs: stats.streamMs + added.streamMs,
        rateTokens: stats.rateTokens + added.rateTokens,
        rateApprox: (stats.rateApprox ?? false) || added.rateApprox,
        calls: stats.calls + 1,
        diverged: stats.diverged + added.diverged,
      }, ...settled.slice(index + 1)];
    }
    case "tool_start": {
      // The sub-agent tool is the card the conversation draws for the run itself; a row for the
      // call as well would say the same thing twice.
      if (ev.name === "agent") return items;
      const args = (ev.args ?? {}) as { command?: string; description?: string; query?: string; url?: string; path?: string; pattern?: string };
      const command = String(args.command ?? "");
      return [...items, {
        id: nextId("t"), kind: "tool", command, callId: ev.callId as string | undefined, startedAt: at,
        name: String(ev.name ?? "bash"), target: toolTarget(args),
        description: args.description, output: "", status: "running",
      }];
    }
    case "tool_output": {
      const row = toolRowIndex(items, ev);
      const last = row < 0 ? undefined : items[row];
      if (last && last.kind === "tool") {
        return [...items.slice(0, row), { ...last, output: last.output + String(ev.delta ?? "") }, ...items.slice(row + 1)];
      }
      return items;
    }
    case "tool_end": {
      if (ev.name === "agent") return items;
      const args = (ev.args ?? {}) as { command?: string; description?: string; query?: string; url?: string; path?: string; pattern?: string };
      const command = String(args.command ?? "");
      const row = toolRowIndex(items, ev);
      const last = row < 0 ? undefined : items[row];
      const review = reviewMetaOf(ev.review);
      const diff = diffMetaOf(ev.diff);
      const diffs = diffsMetaOf(ev.diffs);
      const diffsTruncated = ev.diffsTruncated === true;
      const subcallList = subcallListOf(ev.subcallList);
      const subcallListTruncated = ev.subcallListTruncated === true;
      const widget = String(ev.name ?? "") === "render_widget" ? widgetOf(ev.widget) : null;
      const plan = String(ev.name ?? "") === "present_plan" ? planOf(ev.plan) : null;
      const callSources = sourcesOf(ev.sources);
      const readBeforeWrite = readBeforeWriteOf(ev);
      const readBeforeWritePath = typeof ev.readBeforeWritePath === "string" && ev.readBeforeWritePath
        ? ev.readBeforeWritePath : undefined;
      const outputTruncated = ev.outputTruncated === true;
      const artifact = artifactOf(ev.artifact);
      const completed = Number(ev.completed) > 0 ? Number(ev.completed) : undefined;
      const toolImages = eventToolImages(ev);
      const status: ToolStatus = ev.status === "denied" ? "denied"
        : ev.status === "stopped" ? "stopped"
          : ev.ok === false ? "error"
            : (ev.status === "concerns" || review?.verdict === "concerns") ? "concerns" : "success";
      let nextItems: Item[];
      if (last && last.kind === "tool") {
        nextItems = [...items.slice(0, row), {
          ...last,
          name: last.name ?? String(ev.name ?? "bash"),
          target: last.target ?? toolTarget(args),
          output: String(ev.output ?? last.output),
          status,
          ...(callSources ? { sources: callSources } : {}),
          ...(toolImages.length ? { image: toolImages[0], ...(toolImages.length > 1 ? { images: toolImages } : {}) } : {}),
          ...(review ? { review } : {}),
          ...(diff ? { diff } : {}),
          ...(diffs.length ? { diffs } : {}),
          ...(diffsTruncated ? { diffsTruncated: true } : {}),
          ...(subcallList.length ? { subcallList } : {}),
          ...(subcallListTruncated ? { subcallListTruncated: true } : {}),
          ...(readBeforeWrite ? { readBeforeWrite } : {}),
          ...(readBeforeWritePath ? { readBeforeWritePath } : {}),
          ...(outputTruncated ? { outputTruncated: true } : {}),
          ...(artifact ? { artifact } : {}),
          ...(completed ? { completed } : {}),
          endedAt: at,
        }, ...items.slice(row + 1)];
      } else {
        nextItems = [...items, {
          id: nextId("t"), kind: "tool", command,
          name: String(ev.name ?? "bash"), target: toolTarget(args),
          output: String(ev.output ?? ""), status, callId: ev.callId as string | undefined, endedAt: at,
          ...(callSources ? { sources: callSources } : {}),
          ...(toolImages.length ? { image: toolImages[0], ...(toolImages.length > 1 ? { images: toolImages } : {}) } : {}),
          ...(review ? { review } : {}),
          ...(diff ? { diff } : {}),
          ...(diffs.length ? { diffs } : {}),
          ...(diffsTruncated ? { diffsTruncated: true } : {}),
          ...(subcallList.length ? { subcallList } : {}),
          ...(subcallListTruncated ? { subcallListTruncated: true } : {}),
          ...(readBeforeWrite ? { readBeforeWrite } : {}),
          ...(readBeforeWritePath ? { readBeforeWritePath } : {}),
          ...(outputTruncated ? { outputTruncated: true } : {}),
          ...(artifact ? { artifact } : {}),
          ...(completed ? { completed } : {}),
        }];
      }
      if (widget) return [...nextItems, { id: nextId("w"), kind: "widget", ...widget }];
      if (plan) return [...nextItems, { id: nextId("pl"), kind: "plan", ...plan }];
      return nextItems;
    }
    case "tool": {
      if (ev.name === "agent") return items;
      const args = (ev.args ?? {}) as { command?: string; description?: string; query?: string; url?: string; path?: string; pattern?: string };
      const command = String(args.command ?? "");
      const review = reviewMetaOf(ev.review);
      const diff = diffMetaOf(ev.diff);
      const diffs = diffsMetaOf(ev.diffs);
      const diffsTruncated = ev.diffsTruncated === true;
      const subcallList = subcallListOf(ev.subcallList);
      const subcallListTruncated = ev.subcallListTruncated === true;
      const widget = String(ev.name ?? "") === "render_widget" ? widgetOf(ev.widget) : null;
      const plan = String(ev.name ?? "") === "present_plan" ? planOf(ev.plan) : null;
      const callSources = sourcesOf(ev.sources);
      const readBeforeWrite = readBeforeWriteOf(ev);
      const readBeforeWritePath = typeof ev.readBeforeWritePath === "string" && ev.readBeforeWritePath
        ? ev.readBeforeWritePath : undefined;
      const outputTruncated = ev.outputTruncated === true;
      const toolImages = eventToolImages(ev);
      const status: ToolStatus = ev.status === "denied" ? "denied"
        : ev.status === "stopped" ? "stopped"
          : ev.ok === false ? "error"
            : (ev.status === "concerns" || review?.verdict === "concerns") ? "concerns" : "success";
      const nextItems: Item[] = [...items, {
        id: nextId("t"), kind: "tool",
        command,
        name: String(ev.name ?? "bash"),
        target: toolTarget(args),
        description: args.description,
        output: String(ev.output ?? ""),
        status,
        ...(typeof ev.callId === "string" ? { callId: ev.callId } : {}),
        ...(callSources ? { sources: callSources } : {}),
        ...(toolImages.length ? { image: toolImages[0], ...(toolImages.length > 1 ? { images: toolImages } : {}) } : {}),
        ...(review ? { review } : {}),
        ...(diff ? { diff } : {}),
        ...(diffs.length ? { diffs } : {}),
        ...(diffsTruncated ? { diffsTruncated: true } : {}),
        ...(subcallList.length ? { subcallList } : {}),
        ...(subcallListTruncated ? { subcallListTruncated: true } : {}),
        ...(readBeforeWrite ? { readBeforeWrite } : {}),
        ...(readBeforeWritePath ? { readBeforeWritePath } : {}),
        ...(outputTruncated ? { outputTruncated: true } : {}),
        // The journal keeps when the call began and ended, so a row read back from it can still
        // say how long it took.
        ...(typeof ev.startedAt === "number" ? { startedAt: ev.startedAt } : {}),
        ...(typeof ev.at === "number" ? { endedAt: ev.at } : {}),
      }];
      if (widget) return [...nextItems, { id: nextId("w"), kind: "widget", ...widget }];
      if (plan) return [...nextItems, { id: nextId("pl"), kind: "plan", ...plan }];
      return nextItems;
    }
    case "changes":
      return [...items, {
        id: nextId("c"), kind: "changes",
        files: (ev.files as { path: string; added: number; deleted: number }[]) ?? [],
        ...(ev.label === "snapshot" ? { source: "snapshot" as const } : {}),
        ...(typeof ev.from === "string" && ev.from ? { from: ev.from } : {}),
        ...(typeof ev.to === "string" && ev.to ? { to: ev.to } : {}),
        ...(typeof ev.n === "number" && Number.isInteger(ev.n) && ev.n > 0 ? { message: ev.n } : {}),
      }];
    case "context_edit": {
      // An automatic step fold and the model trimming its own context share one event; the page
      // must word them apart or the fold reads as something the model did.
      const stepFold = ev.source === "tool_result_fold";
      return [...items, {
        id: nextId("n"),
        kind: "note",
        text: "",
        note: stepFold ? "context-folded" : "context-edited",
        tokens: Number(ev.tokens ?? 0),
        ...(stepFold ? { count: Number(ev.foldedCount ?? 0) } : {}),
      }];
    }
    case "stall_warning":
    case "stall_stop":
      // The harness stepped in because the model was repeating itself. The person watching could
      // not otherwise tell: the turn looked like it repeated itself and then ended.
      return [...items, {
        id: nextId("n"), kind: "note", text: "", note: ev.type === "stall_warning" ? "stall-warning" : "stall-stop",
      }];
    case "retry": {
      // A retry is waiting: the line says how long and who asked for the wait, so a long pause
      // during a rate limit is not mistaken for a stalled turn.
      const waitSource = typeof ev.waitSource === "string" ? ev.waitSource : "";
      const waitMs = typeof ev.waitMs === "number" && Number.isFinite(ev.waitMs) ? ev.waitMs : 0;
      return [...items, {
        id: nextId("n"),
        kind: "note",
        text: "",
        note: "retry",
        ...(waitMs > 0 ? { waitMs } : {}),
        ...(waitSource ? { waitSource } : {}),
      }];
    }
    case "media_degraded": {
      // A media item could not travel inline (unsupported mode/type, too large, or dropped from
      // the request copy to stay within limits). The note carries the enumerated reason so the
      // conversation says what happened without parsing the model's own tool output. Request-side
      // image trimming keeps one rolling note instead of one per model round (old journals carry
      // one for every call), so a long screenshot-heavy turn stays readable.
      const reason = typeof ev.reason === "string" ? ev.reason : "";
      const source = typeof ev.source === "string" ? ev.source : "";
      const name = typeof ev.name === "string" ? ev.name : "";
      const omitted = typeof ev.omitted === "number" && Number.isFinite(ev.omitted)
        ? Math.max(0, Math.floor(ev.omitted)) : 0;
      const note: Extract<Item, { kind: "note" }> = {
        id: nextId("n"), kind: "note", text: name, note: "media-degraded", reason,
        ...(source ? { source } : {}),
        ...(omitted > 0 ? { count: omitted } : {}),
      };
      if (source === "request" && reason === "images_per_request_exceeded") {
        const previous = items.findIndex((item) => item.kind === "note"
          && item.note === "media-degraded" && item.source === source && item.reason === reason);
        if (previous >= 0) {
          const current = items[previous] as Extract<Item, { kind: "note" }>;
          const merged: Extract<Item, { kind: "note" }> = {
            ...current,
            ...(name ? { text: name } : {}),
            ...(omitted > 0 ? { count: omitted } : {}),
          };
          return [...items.slice(0, previous), ...items.slice(previous + 1), merged];
        }
      }
      return [...items, note];
    }
    case "output_limit_recovery":
      // The model hit its output limit: either a thought was cut and the turn asks it to go on,
      // or call arguments were half-written, those calls were dropped and are sent again in full.
      return [...items, {
        id: nextId("n"),
        kind: "note",
        text: "",
        note: "output-limit",
        count: Number(ev.toolCalls ?? 0),
      }];
    case "loop_detected":
      // The reply itself was going round in circles, so the stream was cut. The note says so, with
      // the units that repeated, rather than leaving a reply that simply stops making sense.
      return [...items, {
        id: nextId("n"), kind: "note", text: Array.isArray(ev.sample) ? ev.sample.map(String).join(" / ") : "", note: "loop-detected",
      }];
    case "review_suggestion": {
      // A proactive advisor spoke about one fixed category, or stayed quiet and gave a fixed
      // failure cause. Unknown shapes are ignored so the row cannot invent its own category.
      const hit = typeof ev.hit === "string" && (REVIEW_HIT_KEYS as readonly string[]).includes(ev.hit) ? ev.hit : undefined;
      const failure = typeof ev.failure === "string" && (REVIEW_FAILURE_KEYS as readonly string[]).includes(ev.failure)
        ? ev.failure
        : undefined;
      if (!hit && !failure) return items;
      const advice = hit
        ? (typeof ev.advice === "string" ? ev.advice : typeof ev.text === "string" ? ev.text : "")
        : "";
      return [...items, {
        id: nextId("n"),
        kind: "note",
        text: typeof ev.text === "string" ? ev.text : "",
        note: "review-suggestion",
        ...(hit ? { hit } : {}),
        ...(failure ? { failure } : {}),
        ...(advice ? { advice } : {}),
        ...(ev.kind === "periodic" || ev.kind === "final" ? { reviewKind: ev.kind } : {}),
      }];
    }
    case "tool_window_changed": {
      // A tool arrived, so the request declares a new tool window: the conversation says which
      // tools that added, rather than leaving the change invisible.
      const names = Array.isArray(ev.available)
        ? ev.available.filter((name): name is string => typeof name === "string" && name.trim() !== "")
        : [];
      if (names.length === 0) return items;
      return [...items, { id: nextId("n"), kind: "note", text: names.join(", "), note: "tool-window", count: names.length }];
    }
    case "compaction_start":
      // The fold is running: the model may be writing the summary, which takes a while.
      return [...items, { id: nextId("n"), kind: "note", text: "", note: "compacting", at: typeof ev.at === "number" ? ev.at : undefined }];
    case "compaction_skipped":
      // Nothing was old enough to fold; the pending line goes without leaving a trace.
      return items.filter((item) => !(item.kind === "note" && item.note === "compacting"));
    case "compaction_failed":
      return [...items.filter((item) => !(item.kind === "note" && item.note === "compacting")), {
        id: nextId("n"), kind: "note", note: "compact-failed", text: String(ev.error ?? ""),
      }];
    case "compaction": {
      const commands = stringList(ev.commands);
      const deadEnds = stringList(ev.deadEnds);
      return [...items.filter((item) => !(item.kind === "note" && item.note === "compacting")), {
        id: nextId("n"), kind: "note", text: "",
        // The kernel folds the conversation for two reasons: the provider said the context was too
        // large, or the usage reached the limit it compacts at beforehand. The line says which.
        note: ev.automatic === true ? "auto-compacted" : "compacted",
        summary: String(ev.summary ?? ""),
        // An automatic fold only happens when the window is known, so these two are always there.
        ...(ev.automatic === true ? { usage: Number(ev.usage ?? 0), window: Number(ev.window ?? 0) } : {}),
        // What the fold kept for reuse and what it already ruled out, so the line can open.
        ...(commands ? { commands } : {}),
        ...(deadEnds ? { deadEnds } : {}),
        ...(typeof ev.prefixReused === "boolean" ? { prefixReused: ev.prefixReused } : {}),
      }];
    }
    case "retract": {
      // The service has already cut the conversation and the page reads what is left, so these
      // lines are drawn only when the record is replayed: after a reload, or after the re-read a
      // live retraction triggers. A retraction that changed nothing leaves nothing to say.
      if (live || ev.ok === false) return items;
      const rows: Item[] = [...items, { id: nextId("n"), kind: "note", text: "", note: "retracted" }];
      // The conversation went back, but the files did not: say so where the messages are. A turn
      // that never reached for the folder has no files to put back, so there is nothing to say.
      if (ev.files !== "restored" && ev.wrote !== false) rows.push({ id: nextId("n"), kind: "note", text: "", note: "retract-no-files" });
      // The folder was kept on purpose: what the message changed is still there.
      if (ev.keptFiles === true) rows.push({ id: nextId("n"), kind: "note", text: "", note: "retract-kept-files" });
      return rows;
    }
    case "turn_end": {
      const status = String(ev.status ?? "");
      // A question that was never answered cannot be answered now that the turn is over, so it does
      // not stay on the screen either (or settles as dismissed for interactive ask cards).
      const settledPending = items
        .filter((item) => !(item.kind === "approval" && item.status === "pending"))
        .map((item) => (item.kind === "ask" && item.status === "pending" ? { ...item, status: "dismissed" as const } : item));
      const closed = closeStats(settledPending, at);
      if (status === "interrupted") {
        return [...closed, { id: nextId("r"), kind: "receipt", text: "", stopped: true }];
      }
      if (status === "done" || status === "replied") return closed;
      // The harness words its reasons for the model, which reads them as part of its status line, so
      // they start with a marker it recognises. That marker means nothing to a person and is taken
      // off here; the reason itself is kept as the detail.
      const detail = String(ev.summary ?? status).replace(/^\[nexon[^\]]*\]\s*/, "");
      return [...closed, {
        id: nextId("r"), kind: "receipt", text: "", error: true, detail: detail || status,
      }];
    }
    case "idle":
      return items;
    case "approval_request":
      return [...items, {
        id: nextId("p"), kind: "approval", approvalId: String(ev.id ?? ""),
        command: String(ev.command ?? ""), description: String(ev.description ?? ""),
        reason: String(ev.reason ?? "confirm"), status: "pending", preview: approvalPreview(ev.preview),
        ...(typeof ev.redacted === "number" && ev.redacted > 0 ? { redacted: ev.redacted } : {}),
        ...(ev.stale === true ? { stale: true as const } : {}),
        ...(ev.terminal === true ? { terminal: true as const } : {}),
        ...(ev.app && typeof ev.app === "object" && !Array.isArray(ev.app)
          && typeof (ev.app as { name?: unknown }).name === "string"
          && typeof (ev.app as { path?: unknown }).path === "string"
          ? { app: { name: (ev.app as { name: string }).name, path: (ev.app as { path: string }).path } }
          : {}),
        ...(ev.session_scope === true ? { sessionScope: true as const } : {}),
        ...(typeof ev.action === "string" ? { action: ev.action } : {}),
        ...(ev.target && typeof ev.target === "object" && !Array.isArray(ev.target)
          && typeof (ev.target as { kind?: unknown }).kind === "string"
          && typeof (ev.target as { label?: unknown }).label === "string"
          ? { target: { kind: (ev.target as { kind: string }).kind, label: (ev.target as { label: string }).label } }
          : {}),
        ...(Array.isArray(ev.capabilities)
          ? { capabilities: ev.capabilities.filter((value): value is string => typeof value === "string") }
          : {}),
        ...(ev.allowSession === true ? { allowSession: true as const } : {}),
        ...(ev.allowAlways === true ? { allowAlways: true as const } : {}),
      }];
    case "scheduled_run":
      // A task that ran on its own: it is drawn where it happened, with the prompt it was given
      // and whatever came back, so the assistant's conversation reads as the record of what it did.
      return [...items, {
        id: nextId("sc"), kind: "scheduled", scheduleId: String(ev.scheduleId ?? ""),
        prompt: String(ev.prompt ?? ""), reply: String(ev.reply ?? ""), ok: ev.ok !== false,
        ...(typeof ev.error === "string" && ev.error ? { error: ev.error } : {}), at,
      }];
    case "subagent_start":
      // The card stands where the sub-agent began; a resumed run (`send_message`) reopens that same
      // row in place rather than appending a second card for the same agentId.
      return foldSubagentStart(items, nextId("sa"), ev, at);
    case "subagent_end":
      return subagentEnded(items, ev, at);
    case "subagent_notice":
      // A background sub-agent finished and its report is being carried into the conversation as
      // a turn of the model's own: a line says so where the turn it belongs to begins.
      return [...items, { id: nextId("n"), kind: "note", text: "", note: "subagent-finished", at }];
    case "task_notice":
      // A background command's result is carried in the same way. It is not a sub-agent, so it
      // says what it is: the turn that follows reads as the task's result, not an agent's report.
      return [...items, { id: nextId("n"), kind: "note", text: "", note: "task-finished", at }];
    case "goal_notice":
      // The goal's own continuation is the harness picking the work back up. Nothing new arrived,
      // so the turn that follows needs no line of its own.
      return items;
    case "advisor_check_start":
      // The advisor is reading the conversation. One line stands for the check in progress, and a
      // start while one is open replaces it: a periodic check gives way to the final one.
      return [...items.filter((item) => !(item.kind === "note" && item.note === "advisor-checking")), {
        id: nextId("n"), kind: "note", text: "", note: "advisor-checking",
        reviewKind: ev.kind === "final" ? "final" : "periodic",
        ...(typeof ev.at === "number" ? { at: ev.at } : {}),
      }];
    case "advisor_check_end":
      // A check that stayed silent leaves nothing behind. A spoken hit or a failure is its own
      // event and stays; the working line goes either way.
      return items.filter((item) => !(item.kind === "note" && item.note === "advisor-checking"));
    case "goal_continuation_limit":
      // The goal is still active but its chain reached its length: the person's next message
      // picks it up again. Saying so keeps the stop from looking like a stall.
      return [...items, { id: nextId("n"), kind: "note", text: "", note: "goal-continuation-limit" }];
    case "goal_continuation_held":
      return [...items, { id: nextId("n"), kind: "note", text: "", note: "goal-continuation-held" }];
    case "mode_notice":
      // The requested mode could not take effect; the session stays on the effective one.
      return [...items, {
        id: nextId("n"), kind: "note", text: String(ev.reason ?? ""), note: "mode-notice",
      }];
    case "hook_message":
      // A hook's display-only systemMessage: a line for the person, never model context.
      return [...items, {
        id: nextId("n"), kind: "note", note: "hook-message",
        text: String(ev.message ?? ""),
        ...(typeof ev.event === "string" ? { hookEvent: ev.event } : {}),
        ...(typeof ev.at === "number" ? { at: ev.at } : {}),
      }];
    case "approval_result": {
      const id = String(ev.id ?? "");
      // The answer ends the question. What the command then did is the tool row's own story, so
      // the card does not stay in the conversation for good — except a terminal category, whose
      // card is never answered by the person: it stays as the record of why it was refused.
      return items.flatMap((item) => {
        if (item.kind !== "approval" || item.approvalId !== id) return [item];
        return item.terminal ? [{ ...item, status: "denied" as const }] : [];
      });
    }
    case "ask_request": {
      const askId = String(ev.id ?? "");
      const questions = askQuestionsOf(ev.questions);
      if (!askId || questions.length === 0) return items;
      return [...items, {
        id: nextId("q"), kind: "ask", askId, questions, status: "pending",
      }];
    }
    case "ask_result": {
      const id = String(ev.id ?? "");
      const cancelled = ev.cancelled === true;
      const answers = askAnswersOf(ev.answers);
      return items.map((item) => (
        item.kind === "ask" && item.askId === id
          ? { ...item, status: cancelled ? "dismissed" : "answered", answers }
          : item
      ));
    }
    default:
      return items;
  }
}

/**
 * The plan the model keeps, from a session state or a `todo` event. `null` means the field is not
 * there at all, which is not the same as an empty plan.
 */
export function readTodos(state: unknown): TodoRow[] | null {
  const rows = (state as { todos?: unknown } | null | undefined)?.todos;
  if (!Array.isArray(rows)) return null;
  return rows.map((row, index) => {
    const entry = (row ?? {}) as { id?: unknown; title?: unknown; status?: unknown };
    const status = entry.status;
    return {
      id: String(entry.id ?? index),
      title: String(entry.title ?? ""),
      status: status === "in-progress" || status === "completed" || status === "cancelled" ? status : "pending",
    };
  });
}

export type ToolRow = Extract<Item, { kind: "tool" }>;
export type ReasoningRow = Extract<Item, { kind: "reasoning" }>;

/** The totals of one turn's model calls, as the reducer keeps them. */
export type StatsRow = Extract<Item, { kind: "stats" }>;

/** The review facts of a tool event, if it carries any: only the known shapes travel to a row. */
export function reviewMetaOf(value: unknown): ToolRow["review"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const count = (key: string): number => (typeof record[key] === "number" && Number.isFinite(record[key]) ? record[key] as number : 0);
  return {
    ...(typeof record.model === "string" && record.model ? { model: record.model } : {}),
    ...(typeof record.provider === "string" && record.provider ? { provider: record.provider } : {}),
    durationMs: count("durationMs"),
    inputTokens: count("inputTokens"),
    cachedTokens: count("cachedTokens"),
    outputTokens: count("outputTokens"),
    ...(typeof record.verdict === "string" ? { verdict: record.verdict } : {}),
  };
}

/** Why a write was refused for what had not been read; absent when the call was not such a refusal. */
export function readBeforeWriteOf(value: unknown): ToolRow["readBeforeWrite"] | undefined {
  const raw = (value as { readBeforeWrite?: unknown } | null)?.readBeforeWrite;
  return raw === "unread" || raw === "changed" || raw === "partial" ? raw : undefined;
}

/** The receipt of a result that was written out as an artifact; absent when nothing was. */
export function artifactOf(value: unknown): ToolRow["artifact"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (typeof row.id !== "string" || !row.id) return undefined;
  return {
    id: row.id,
    bytes: typeof row.bytes === "number" && Number.isFinite(row.bytes) ? row.bytes : 0,
    digest: typeof row.digest === "string" ? row.digest : "",
    path: typeof row.path === "string" ? row.path : "",
  };
}

/** A list of strings an event carries; anything else is nothing to show. */
function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
  return list.length > 0 ? list : undefined;
}

/**
 * The path a refused write names, made safe to put into a message the person is about to send. The
 * name comes from the model, so it is flattened to one line of printable text and cut short: a path
 * cannot carry anything else into the prompt that way.
 */
export function promptPath(target: string | undefined): string {
  return (target ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200);
}

/** The diff facts of a write/edit tool event, if it carries any: only known shapes reach the row. */
export function diffMetaOf(value: unknown): ToolRow["diff"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.hunks)) return undefined;
  const count = (key: string): number => (typeof record[key] === "number" && Number.isFinite(record[key]) && record[key] as number > 0 ? Math.floor(record[key] as number) : 0);
  const hunks: NonNullable<ToolRow["diff"]>["hunks"] = [];
  for (const raw of record.hunks) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const hunk = raw as Record<string, unknown>;
    const lines = Array.isArray(hunk.lines) ? hunk.lines.filter((line): line is string => typeof line === "string") : [];
    if (!lines.length) continue;
    hunks.push({
      oldStart: count("oldStart"), oldLines: count("oldLines"),
      newStart: count("newStart"), newLines: count("newLines"),
      lines,
    });
  }
  if (!hunks.length) return undefined;
  return {
    ...(typeof record.path === "string" && record.path ? { path: record.path } : {}),
    additions: count("additions"), deletions: count("deletions"),
    truncated: record.truncated === true, hunks,
  };
}

/** Bounded diff list from inner write/edit calls executed inside a `code` program. */
export function diffsMetaOf(value: unknown): NonNullable<ToolRow["diff"]>[] {
  if (!Array.isArray(value)) return [];
  const out: NonNullable<ToolRow["diff"]>[] = [];
  for (const entry of value) {
    if (out.length >= 20) break;
    const parsed = diffMetaOf(entry);
    if (parsed) out.push(parsed);
  }
  return out;
}

/** Compact summary list of inner tool calls executed inside a `code` program. */
export function subcallListOf(value: unknown): CodeSubcallSummary[] {
  if (!Array.isArray(value)) return [];
  const out: CodeSubcallSummary[] = [];
  for (const entry of value) {
    if (out.length >= 40) break;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    if (typeof row.name !== "string" || !row.name) continue;
    const rbw = row.readBeforeWrite === "unread" || row.readBeforeWrite === "changed" || row.readBeforeWrite === "partial"
      ? row.readBeforeWrite
      : undefined;
    out.push({
      ...(typeof row.id === "string" && row.id ? { id: row.id } : {}),
      name: row.name,
      ...(typeof row.target === "string" && row.target ? { target: row.target } : {}),
      ok: row.ok === true,
      ...(typeof row.status === "string" && row.status ? { status: row.status } : {}),
      ...(typeof row.diffPath === "string" && row.diffPath ? { diffPath: row.diffPath } : {}),
      ...(rbw ? { readBeforeWrite: rbw } : {}),
    });
  }
  return out;
}

/** A bounded tool diff flattened into the lines `FileDiff` draws, with old/new line numbers. */
export function diffLinesOf(diff: NonNullable<ToolRow["diff"]>): FileDiffLine[] {
  const lines: FileDiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  diff.hunks.forEach((hunk, hunkIndex) => {
    oldLine = hunk.oldStart;
    newLine = hunk.newStart;
    hunk.lines.forEach((raw, lineIndex) => {
      const marker = raw[0];
      const content = raw.slice(1);
      const id = `${hunkIndex}:${lineIndex}`;
      if (marker === "+") {
        lines.push({ id, type: "added", newLine, content });
        newLine += 1;
      } else if (marker === "-") {
        lines.push({ id, type: "removed", oldLine, content });
        oldLine += 1;
      } else {
        lines.push({ id, type: "context", oldLine, newLine, content });
        oldLine += 1;
        newLine += 1;
      }
    });
  });
  return lines;
}

/** The line an approval card gives as its reason, as a key of the app's strings. */
export type ApprovalReasonKey =
  | "approvalTerminal"
  | "approvalReasonPlan"
  | "approvalReasonOutside"
  | "approvalReasonNetwork"
  | "approvalReasonBroad"
  | "approvalReasonOpaque"
  | "approvalReasonRisky"
  | "approvalReasonDangerous"
  | "approvalReasonConfirm";

/**
 * Which reason an approval row carries. Every place that draws an approval card reads it from
 * here, so the conversation and the side question cannot word the same request differently.
 */
export function approvalReasonKey(row: Extract<Item, { kind: "approval" }>): ApprovalReasonKey {
  if (row.terminal) return "approvalTerminal";
  switch (row.reason) {
    case "plan": return "approvalReasonPlan";
    case "outside": return "approvalReasonOutside";
    case "network": return "approvalReasonNetwork";
    case "broad": return "approvalReasonBroad";
    case "opaque": return "approvalReasonOpaque";
    case "risky": return "approvalReasonRisky";
    case "dangerous": return "approvalReasonDangerous";
    default: return "approvalReasonConfirm";
  }
}
