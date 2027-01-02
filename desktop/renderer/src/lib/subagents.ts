/**
 * The sub-agents a conversation started, as the page keeps them.
 *
 * A sub-agent is a run the model started from the shell tool to do a piece of the work on its own.
 * The service says when one begins (`subagent_start`) and how it ended (`subagent_end`). The thread
 * keeps one row for each, so the conversation's card, the capsule above the composer and the side
 * panel all read the same rows: what the three places say cannot disagree.
 *
 * What is decided here is kept apart from the page so that it can be checked on its own.
 */

import { createContext, useContext, type ReactNode } from "react";
import type { SubagentOverviewRow, UiEvent } from "../api";

/** How a sub-agent's run stands: still going, or how it ended. */
export type SubagentStatus = "running" | "done" | "failed" | "interrupted" | "stopped";

/** One sub-agent of the conversation. `id` is the thread row's own; `agentId` is the service's. */
export interface SubagentRow {
  id: string;
  kind: "subagent";
  agentId: string;
  /** The execution this row shows; a continuation gets a new runId and reopens the same row. */
  runId?: string;
  /** The sub-agent that ran: `explore`, an installed one, or `general-purpose`. */
  name: string;
  /** What it was asked to do: the start of its task, on one line. */
  description: string;
  status: SubagentStatus;
  /** Seconds since the epoch. */
  startedAt?: number;
  /** Seconds since the epoch; set once the run has ended. */
  endedAt?: number;
  /** The tools it actually holds, as the service assembled them for its role. */
  tools?: string[];
}

/** What the page does with the rows, for the places that show them. */
export interface SubagentsApi {
  rows: SubagentRow[];
  /** The sub-agent the side panel shows; null until one is picked. */
  selected: string | null;
  /** Shows one sub-agent's work in the side panel. */
  open: (agentId: string) => void;
  /**
   * Ends a running sub-agent. It resolves to the service's refusal when it would not end it, and
   * to null once it has: how the run then ended arrives as its own event.
   */
  stop: (agentId: string, runId?: string) => Promise<string | null>;
  /** The work of one sub-agent, drawn the way the conversation draws a turn. */
  trace: (agentId: string) => ReactNode;
  /** Live overview rows (message receipts, acceptance, queued counts); optional for older callers. */
  overview?: SubagentOverviewRow[];
}

export const SubagentsContext = createContext<SubagentsApi | null>(null);

export function useSubagents(): SubagentsApi {
  const value = useContext(SubagentsContext);
  if (!value) throw new Error("useSubagents must be used inside the sub-agents context");
  return value;
}

/** The identifier the service gives a sub-agent: twelve hex characters, and the only thing a route takes. */
const AGENT_ID = /^[0-9a-f]{12}$/;

/** What the service sends of a task is a line already; this is what a card keeps of it. */
const MAX_TEXT = 200;

function line(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT) : "";
}

const ENDED: ReadonlySet<string> = new Set(["done", "failed", "interrupted", "stopped"]);

/** The thread row a `subagent_start` event adds, or null when the event names no sub-agent. */
export function subagentStarted(id: string, ev: UiEvent, at: number): SubagentRow | null {
  const agentId = typeof ev.id === "string" ? ev.id : "";
  if (ev.type !== "subagent_start" || !AGENT_ID.test(agentId)) return null;
  const tools = Array.isArray(ev.tools)
    ? ev.tools.filter((name): name is string => typeof name === "string" && name.trim() !== "")
    : [];
  return {
    id,
    kind: "subagent",
    agentId,
    ...(typeof ev.runId === "string" && /^run_[0-9a-f]{8,32}$/.test(ev.runId) ? { runId: ev.runId } : {}),
    // A delegation that names no sub-agent runs the built-in general one.
    name: line(ev.name) || "general-purpose",
    description: line(ev.description),
    status: "running",
    startedAt: typeof ev.startedAt === "number" && Number.isFinite(ev.startedAt) ? ev.startedAt : at,
    ...(tools.length > 0 ? { tools } : {}),
  };
}

/**
 * Fold a `subagent_start` event into the thread items. When the same `agentId` is resumed (for
 * example by `send_message`), reopen the existing card in place instead of appending a duplicate.
 */
export function foldSubagentStart<T extends { kind: string; agentId?: string }>(
  items: T[],
  id: string,
  ev: UiEvent,
  at: number,
): T[] {
  const row = subagentStarted(id, ev, at);
  if (!row) return items;
  const existing = items.findIndex((item) => item.kind === "subagent" && item.agentId === row.agentId);
  if (existing < 0) return [...items, row as unknown as T];
  return items.map((item, index) => {
    if (index !== existing) return item;
    const prev = item as unknown as SubagentRow;
    return {
      ...prev,
      name: line(ev.name) || prev.name,
      description: line(ev.description) || prev.description,
      status: "running" as const,
      // A new run (a resumed continuation or a later runId) times its own duration from its start.
      startedAt: row.runId && prev.runId !== row.runId ? row.startedAt : prev.startedAt ?? row.startedAt,
      endedAt: undefined,
      ...(row.runId ? { runId: row.runId } : prev.runId ? { runId: prev.runId } : {}),
      ...(row.tools ? { tools: row.tools } : {}),
    } as unknown as T;
  });
}

/**
 * The rows once a `subagent_end` event is folded in: the sub-agent it names says how it ended and
 * when. One that was never started, and an ending the page has no word for, change nothing, so
 * neither can leave a row saying something the service did not say.
 */
export function subagentEnded<T extends { kind: string; agentId?: string }>(items: T[], ev: UiEvent, at: number): T[] {
  const agentId = typeof ev.id === "string" ? ev.id : "";
  const status = typeof ev.status === "string" && ENDED.has(ev.status) ? ev.status as SubagentStatus : null;
  if (ev.type !== "subagent_end" || !AGENT_ID.test(agentId) || status === null) return items;
  const evRunId = typeof ev.runId === "string" && /^run_[0-9a-f]{8,32}$/.test(ev.runId) ? ev.runId : undefined;
  let changed = false;
  const next = items.map((item) => {
    if (item.kind !== "subagent" || item.agentId !== agentId) return item;
    const row = item as unknown as SubagentRow;
    // A late ending of an earlier run must not relabel a newer run on the same context.
    if (evRunId !== undefined && row.runId !== undefined && row.runId !== evRunId) return item;
    changed = true;
    return { ...item, status, endedAt: at };
  });
  return changed ? next : items;
}

/**
 * The sub-agents of a conversation as a list shows them: those still running first, in the order
 * they began, then those that have ended, the latest first. A list read from top to bottom then
 * names what is happening now before what happened.
 */
export function subagentsInListOrder(rows: SubagentRow[]): SubagentRow[] {
  const rank = (row: SubagentRow): number => (row.status === "running" ? 0 : 1);
  return [...rows].sort((a, b) => {
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    // Those still running are met in the order they began; those that have ended are news, the
    // latest first.
    const later = (b.startedAt ?? 0) - (a.startedAt ?? 0);
    return a.status === "running" ? -later : later;
  });
}

/** How long a sub-agent has run, or did run, in whole seconds. */
export function subagentSeconds(row: SubagentRow, now: number): number {
  if (row.startedAt === undefined) return 0;
  return Math.max(0, Math.round((row.endedAt ?? now) - row.startedAt));
}

/**
 * The mascot flavour (0..count-1) of each sub-agent run in a conversation, keyed by the run's
 * `agentId`. A newly started run starts at its id's hash so two runs of the same role usually
 * differ; a colour already taken in this conversation is skipped, so runs that appear together
 * never share one. A resumed run (`send_message`) keeps its `agentId`, so it keeps its colour.
 * When every flavour is in use the hash is reused.
 */
export function subagentFlavours(rows: readonly SubagentRow[], count: number): Map<string, number> {
  const assigned = new Map<string, number>();
  const used = new Set<number>();
  for (const row of rows) {
    if (assigned.has(row.agentId)) continue;
    let hash = 0;
    for (let index = 0; index < row.agentId.length; index += 1) hash = (hash * 31 + row.agentId.charCodeAt(index)) >>> 0;
    const start = hash % count;
    let pick = start;
    for (let step = 0; step < count; step += 1) {
      const candidate = (start + step) % count;
      if (!used.has(candidate)) { pick = candidate; break; }
    }
    used.add(pick);
    assigned.set(row.agentId, pick);
  }
  return assigned;
}

/** One run's flavour for those callers that only hold the rows and the agent id. */
export function subagentFlavour(rows: readonly SubagentRow[], agentId: string, count: number): number {
  return subagentFlavours(rows, count).get(agentId) ?? 0;
}

/** The key of the word for how a sub-agent stands, in the page's strings. */
export function subagentStatusKey(status: SubagentStatus): string {
  switch (status) {
    case "done": return "subagentDone";
    case "failed": return "subagentFailed";
    case "interrupted": return "subagentInterrupted";
    case "stopped": return "subagentStopped";
    default: return "subagentRunning";
  }
}
