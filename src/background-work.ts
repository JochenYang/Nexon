/**
 * Unified background work projection: one read-only list across background bash tasks, team
 * Workers and sub-agents. Every input carries its own status vocabulary; this module maps them
 * onto one status/priority order, names why an item is waiting and keeps a tool count where the
 * source has one. Timestamps are normalized to milliseconds.
 */
import type { BackgroundTaskRecord } from "./tasks.js";
import { noticeOwed } from "./tasks.js";
import type { SubagentSummary, SubagentStatus } from "./subagent-runs.js";
import type { TeamReport, TeamStatus, TeamView, TeamWorkerView, TeamWorkerStatus } from "./team.js";

export type BackgroundWorkKind = "task" | "worker" | "subagent";

export type BackgroundWorkStatus =
  | "waiting"
  | "running"
  | "failed"
  | "interrupted"
  | "stopped"
  | "done"
  | "idle";

/**
 * Sort order for the unified list: work that needs the person first, then live work, then
 * failures and endings, then idle Workers. Lower numbers come first.
 */
export const BACKGROUND_STATUS_PRIORITY: Readonly<Record<BackgroundWorkStatus, number>> = {
  waiting: 0,
  running: 1,
  failed: 2,
  interrupted: 3,
  stopped: 4,
  done: 5,
  idle: 6,
};

export interface BackgroundWorkItem {
  id: string;
  kind: BackgroundWorkKind;
  /** The session that owns or spawned the work, when known. */
  session_id: string | null;
  team_id: string | null;
  label: string;
  description: string;
  status: BackgroundWorkStatus;
  status_priority: number;
  raw_status: string;
  wait_reason: string | null;
  tool_count: number | null;
  started_at: number;
  updated_at: number;
  stoppable: boolean;
  /** The result was retained when the person stopped or unread work was marked. */
  unread: boolean;
  /** Whether a completion notice is still owed to the conversation (never for a user stop). */
  notice_owed: boolean;
}

export interface BackgroundWorkSources {
  /** Owner session id for tasks and sub-agents (Workers carry their own session id). */
  sessionId?: string | null;
  tasks?: readonly BackgroundTaskRecord[];
  subagents?: readonly SubagentSummary[];
  teams?: readonly TeamView[];
  reports?: readonly TeamReport[];
  unread?: Iterable<string>;
  /** Optional per-id tool counters for sources that do not carry counts themselves. */
  toolCounts?: Readonly<Record<string, number>>;
}

export interface BackgroundWorkSummary {
  total: number;
  active: number;
  waiting: number;
  running: number;
  failed: number;
  interrupted: number;
  stopped: number;
  done: number;
  idle: number;
  unread: number;
  /** Tasks whose completion notice is still owed to the conversation (unread results excluded). */
  undelivered: number;
  by_status: Record<BackgroundWorkStatus, number>;
  by_kind: Record<BackgroundWorkKind, number>;
}

function validTime(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function taskStatus(status: BackgroundTaskRecord["status"]): BackgroundWorkStatus {
  switch (status) {
    case "running": return "running";
    case "failed": return "failed";
    case "stopped": return "stopped";
    case "interrupted": return "interrupted";
    case "exited":
    default: return "done";
  }
}

function subagentStatus(status: SubagentStatus): BackgroundWorkStatus {
  switch (status) {
    case "running": return "running";
    case "failed": return "failed";
    case "interrupted": return "interrupted";
    case "stopped": return "stopped";
    case "done":
    default: return "done";
  }
}

function workerStatus(
  worker: TeamWorkerView,
  teamStatus: TeamStatus,
  queued: boolean,
  pendingReports: number,
): BackgroundWorkStatus {
  const raw: TeamWorkerStatus = worker.status;
  if (raw === "running") return "running";
  if (queued || pendingReports > 0) return "waiting";
  if (raw === "error") return "failed";
  if (raw === "done") return "done";
  if (teamStatus === "cancelled") return "stopped";
  if (teamStatus === "completed") return "done";
  return "idle";
}

function workerWaitReason(
  worker: TeamWorkerView,
  teamStatus: TeamStatus,
  queued: boolean,
  pendingReports: number,
): string | null {
  if (queued) return "queued-message";
  if (pendingReports > 0) return "pending-report";
  if (worker.status === "idle" && teamStatus === "active") return "idle";
  return null;
}

/**
 * Project all supplied sources into one list, sorted by status priority (waiting, running,
 * failed, interrupted, stopped, done, idle), then newest first, then by id.
 */
export function projectBackgroundWork(sources: BackgroundWorkSources): BackgroundWorkItem[] {
  const unread = new Set<string>();
  if (sources.unread) {
    for (const id of sources.unread) if (typeof id === "string" && id) unread.add(id);
  }
  const items: BackgroundWorkItem[] = [];

  for (const task of sources.tasks ?? []) {
    const status = taskStatus(task.status);
    const waitReason = noticeOwed(task) ? "notice-owed" : null;
    const started = validTime(task.startedAt);
    items.push({
      id: task.id,
      kind: "task",
      session_id: sources.sessionId ?? null,
      team_id: null,
      label: task.description || task.command,
      description: task.command,
      status,
      status_priority: BACKGROUND_STATUS_PRIORITY[status],
      raw_status: task.status,
      wait_reason: waitReason,
      tool_count: null,
      started_at: started,
      updated_at: validTime(task.endedAt ?? started),
      stoppable: task.status === "running",
      unread: unread.has(task.id),
      notice_owed: noticeOwed(task),
    });
  }

  for (const run of sources.subagents ?? []) {
    const status = subagentStatus(run.status);
    const started = Math.round(validTime(run.startedAt) * 1000);
    const ended = run.endedAt !== null ? Math.round(validTime(run.endedAt) * 1000) : null;
    items.push({
      id: run.id,
      kind: "subagent",
      session_id: sources.sessionId ?? null,
      team_id: null,
      label: run.description || run.name,
      description: run.name,
      status,
      status_priority: BACKGROUND_STATUS_PRIORITY[status],
      raw_status: run.status,
      wait_reason: null,
      tool_count: typeof run.toolCalls === "number" && Number.isFinite(run.toolCalls)
        ? Math.max(0, Math.trunc(run.toolCalls))
        : 0,
      started_at: started,
      updated_at: ended ?? started,
      stoppable: run.status === "running",
      unread: unread.has(run.id),
      notice_owed: false,
    });
  }

  const pendingByWorker = new Map<string, number>();
  for (const report of sources.reports ?? []) {
    if (report.status !== "pending") continue;
    pendingByWorker.set(report.worker_id, (pendingByWorker.get(report.worker_id) ?? 0) + 1);
  }
  for (const team of sources.teams ?? []) {
    for (const worker of team.workers ?? []) {
      const queued = worker.queued_count > 0
        || (Array.isArray(worker.queued) && worker.queued.length > 0);
      const pending = pendingByWorker.get(worker.id) ?? 0;
      const status = workerStatus(worker, team.status, queued, pending);
      const started = validTime(worker.created_at);
      items.push({
        id: worker.session_id || worker.id,
        kind: "worker",
        session_id: worker.session_id || null,
        team_id: team.id,
        label: worker.label || worker.role,
        description: worker.role,
        status,
        status_priority: BACKGROUND_STATUS_PRIORITY[status],
        raw_status: worker.status,
        wait_reason: workerWaitReason(worker, team.status, queued, pending),
        tool_count: typeof sources.toolCounts?.[worker.session_id] === "number"
          ? Math.max(0, Math.trunc(sources.toolCounts[worker.session_id]))
          : null,
        started_at: started,
        updated_at: validTime(worker.updated_at || started),
        stoppable: worker.status === "running" || queued,
        unread: unread.has(worker.id) || unread.has(worker.session_id),
        notice_owed: false,
      });
    }
  }

  return items.sort(compareBackgroundWork);
}

/** Deterministic order: status priority, newest update first, then id. */
export function compareBackgroundWork(a: BackgroundWorkItem, b: BackgroundWorkItem): number {
  return a.status_priority - b.status_priority
    || b.updated_at - a.updated_at
    || a.id.localeCompare(b.id);
}

export function summarizeBackgroundWork(items: readonly BackgroundWorkItem[]): BackgroundWorkSummary {
  const by_status: Record<BackgroundWorkStatus, number> = {
    waiting: 0, running: 0, failed: 0, interrupted: 0, stopped: 0, done: 0, idle: 0,
  };
  const by_kind: Record<BackgroundWorkKind, number> = { task: 0, worker: 0, subagent: 0 };
  let unread = 0;
  let undelivered = 0;
  for (const item of items) {
    by_status[item.status] += 1;
    by_kind[item.kind] += 1;
    if (item.unread) unread += 1;
    if (item.notice_owed) undelivered += 1;
  }
  return {
    total: items.length,
    active: by_status.waiting + by_status.running,
    waiting: by_status.waiting,
    running: by_status.running,
    failed: by_status.failed,
    interrupted: by_status.interrupted,
    stopped: by_status.stopped,
    done: by_status.done,
    idle: by_status.idle,
    unread,
    undelivered,
    by_status,
    by_kind,
  };
}
