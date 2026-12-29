"use client";

/**
 * The Tasks panel: the background commands this conversation started, running first, with their
 * log tail and a way to stop one. It polls the service; the conversation and the model share the
 * same task records.
 */

import { useEffect, useState } from "react";
import { api, type BackgroundTaskRow, type BackgroundWorkResponse, type CoordinatorTaskRow } from "../api";
import { taskNoticePending } from "@/lib/task-notices";
import { Button } from "@/components/motion/button";
import { PanelEmpty } from "./shared";
import { usePanelStrings } from "./use-panel-strings";

/** The label key for one kind of unified background work. */
function workKindKey(kind: "task" | "worker" | "subagent"): string {
  if (kind === "worker") return "taskKindWorker";
  if (kind === "subagent") return "taskKindSubagent";
  return "taskKindTask";
}

/** The status label key for one unified background status. */
function workStatusKey(status: string): string {
  if (status === "waiting") return "taskWaiting";
  if (status === "idle") return "taskIdle";
  if (status === "running") return "taskStatusRunning";
  if (status === "failed") return "taskStatusFailed";
  if (status === "interrupted") return "taskStatusInterrupted";
  if (status === "stopped") return "taskStatusStopped";
  if (status === "done") return "taskStatusExited";
  return "taskWaiting";
}

function statusKey(status: BackgroundTaskRow["status"]): string {
  switch (status) {
    case "running": return "taskStatusRunning";
    case "exited": return "taskStatusExited";
    case "stopped": return "taskStatusStopped";
    case "interrupted": return "taskStatusInterrupted";
    default: return "taskStatusFailed";
  }
}

function delegatedStatusKey(status: CoordinatorTaskRow["status"]): string {
  switch (status) {
    case "queued": return "delegatedStatusQueued";
    case "running": return "delegatedStatusRunning";
    case "waiting_approval": return "delegatedStatusWaitingApproval";
    case "waiting_answer": return "delegatedStatusWaitingAnswer";
    case "done": return "delegatedStatusDone";
    case "failed": return "delegatedStatusFailed";
    case "stopped": return "delegatedStatusStopped";
    default: return "delegatedStatusCancelled";
  }
}

export function TasksPanel({ sessionId, confirming = false }: { sessionId: string; confirming?: boolean }) {
  const { t } = usePanelStrings();
  const [rows, setRows] = useState<BackgroundTaskRow[]>([]);
  const [work, setWork] = useState<BackgroundWorkResponse | null>(null);
  const [delegated, setDelegated] = useState<CoordinatorTaskRow[]>([]);
  const [openConclusion, setOpenConclusion] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [output, setOutput] = useState("");
  const [stopping, setStopping] = useState(false);

  useEffect(() => {
    let alive = true;
    const poll = () => {
      if (document.hidden) return;
      api.tasks(sessionId)
        .then((data) => { if (alive) { setRows(data.tasks); setLoaded(true); } })
        .catch(() => { if (alive) setLoaded(true); });
      api.backgroundWork(sessionId)
        .then((data) => { if (alive) setWork(data); })
        .catch(() => undefined);
      api.coordinatorTasks()
        .then((data) => { if (alive) setDelegated(data.tasks); })
        .catch(() => undefined);
    };
    const onVisible = () => { if (!document.hidden) poll(); };
    poll();
    const timer = setInterval(poll, 2000);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [sessionId]);

  const refresh = () => {
    void api.tasks(sessionId).then((data) => setRows(data.tasks)).catch(() => undefined);
    void api.backgroundWork(sessionId).then((data) => setWork(data)).catch(() => undefined);
    void api.coordinatorTasks().then((data) => setDelegated(data.tasks)).catch(() => undefined);
  };
  const stopAll = async () => {
    setStopping(true);
    try {
      await api.stopBackgroundWork(sessionId);
      refresh();
    } catch {
      // The list keeps what it shows until the next poll.
    } finally {
      setStopping(false);
    }
  };
  const markRead = (id: string) => {
    void api.readBackgroundWork(sessionId, [id]).then(refresh).catch(() => undefined);
  };

  const openTaskRunning = openId ? rows.some((row) => row.id === openId && row.status === "running") : false;
  useEffect(() => {
    if (!openId) { setOutput(""); return; }
    let alive = true;
    const load = () => {
      api.taskOutput(sessionId, openId)
        .then((data) => { if (alive) setOutput(data.output); })
        .catch(() => {});
    };
    load();
    if (!openTaskRunning) return () => { alive = false; };
    const onVisible = () => { if (!document.hidden) load(); };
    const timer = setInterval(() => { if (!document.hidden) load(); }, 1500);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [sessionId, openId, openTaskRunning]);

  if (!loaded) return null;
  const workItems = work?.items ?? [];
  // The unified work list covers workers and sub-agents; the conversation's own background
  // commands are drawn as their own cards below, so leave them out here instead of listing every
  // task twice.
  const taskIds = new Set(rows.map((row) => row.id));
  const otherWork = workItems.filter((item) => !(item.kind === "task" && taskIds.has(item.id)));
  const showStopAll = rows.some((row) => row.status === "running") || otherWork.some((item) => item.stoppable);
  // A turn that just ended may still be registering what it started, so an empty list is not yet
  // an answer: the barrier says so instead of showing "no task".
  if (rows.length === 0 && workItems.length === 0 && delegated.length === 0) {
    return <PanelEmpty>{t(confirming ? "tasksConfirming" : "tasksEmpty")}</PanelEmpty>;
  }

  return (
    <div data-testid="tasks-panel" className="flex flex-col gap-1">
      {delegated.length > 0 ? (
        <div data-testid="delegated-tasks" className="mb-1 rounded-md border border-border bg-muted/20 p-1.5">
          <div className="flex items-center justify-between gap-2 px-1 pb-1">
            <span className="text-caption font-medium text-foreground">
              {t("delegatedTitle")} · {delegated.length}
            </span>
          </div>
          <ul className="flex flex-col gap-1">
            {delegated.map((task) => {
              const active = task.status === "running" || task.status === "waiting_approval" || task.status === "waiting_answer";
              const resumable = !task.closed && (task.status === "done" || task.status === "failed" || task.status === "stopped");
              const open = openConclusion === task.id;
              return (
                <li
                  key={task.id}
                  data-testid="delegated-task-row"
                  data-status={task.status}
                  className="rounded border border-border/60 bg-background px-2 py-1 text-caption"
                >
                  <div className="flex items-center gap-1.5">
                    <span className="min-w-0 flex-1 truncate text-foreground">{task.title}</span>
                    <span className="shrink-0 text-tertiary">
                      {t(delegatedStatusKey(task.status) as never)}
                      {task.space_id ? ` · ${t("delegatedSpace", { name: task.space_name || task.space_id })}` : ""}
                      {task.model ? ` · ${task.model}` : ""}
                      {task.round > 0 ? ` · ${t("delegatedRound", { round: task.round })}` : ""}
                    </span>
                    {task.session_id ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-5 px-1.5 text-caption"
                        data-testid="delegated-open"
                        onClick={() => window.dispatchEvent(new CustomEvent("nexon:open-session", { detail: { id: task.session_id } }))}
                      >
                        {t("delegatedOpen")}
                      </Button>
                    ) : null}
                    {active || task.status === "queued" ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        className="h-5 px-1.5 text-caption"
                        data-testid="delegated-stop"
                        onClick={() => { void api.stopCoordinatorTask(task.id).then(refresh).catch(() => undefined); }}
                      >
                        {t("delegatedStop")}
                      </Button>
                    ) : null}
                    {resumable ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        className="h-5 px-1.5 text-caption"
                        data-testid="delegated-continue"
                        onClick={() => {
                          void api.sendCoordinatorTask(task.id, "Continue working toward the completion criteria.")
                            .then(refresh).catch(() => undefined);
                        }}
                      >
                        {t("delegatedContinue")}
                      </Button>
                    ) : null}
                    {!task.closed && task.status !== "cancelled" ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-5 px-1.5 text-caption"
                        data-testid="delegated-cancel"
                        onClick={() => { void api.cancelCoordinatorTask(task.id).then(refresh).catch(() => undefined); }}
                      >
                        {t("delegatedCancel")}
                      </Button>
                    ) : null}
                    {task.summary ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-5 px-1.5 text-caption"
                        data-testid="delegated-conclusion"
                        onClick={() => setOpenConclusion(open ? null : task.id)}
                      >
                        {t("delegatedConclusion")}
                      </Button>
                    ) : null}
                  </div>
                  {open && task.summary ? (
                    <div data-testid="delegated-conclusion-body" className="mt-1 flex flex-col gap-0.5 border-t border-border/60 pt-1 text-tertiary">
                      <p className="whitespace-pre-wrap break-words text-foreground">{task.summary.conclusion}</p>
                      {task.summary.deliverables.length > 0 ? (
                        <p className="break-words">
                          {t("delegatedDeliverables")}: {task.summary.deliverables.map((row) => row.path).join(" · ")}
                        </p>
                      ) : null}
                      {task.summary.evidence.length > 0 ? (
                        <p className="break-words">
                          {t("delegatedEvidence")}: {task.summary.evidence.map((row) => row.path).join(" · ")}
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      {otherWork.length > 0 ? (
        <div data-testid="background-work" className="mb-1 rounded-md border border-border bg-muted/20 p-1.5">
          <div className="flex items-center justify-between gap-2 px-1 pb-1">
            <span className="text-caption font-medium text-foreground">
              {t("taskUnifiedTitle")} · {otherWork.length}
            </span>
            {rows.length === 0 && showStopAll ? (
              <Button
                variant="secondary"
                size="sm"
                data-testid="background-stop-all"
                disabled={stopping}
                onClick={() => void stopAll()}
              >
                {t("taskStopAll")}
              </Button>
            ) : null}
          </div>
          <ul className="flex flex-col gap-1">
            {otherWork.map((item) => (
              <li
                key={`${item.kind}:${item.id}`}
                data-testid="background-work-row"
                data-kind={item.kind}
                data-status={item.status}
                className="flex items-center gap-2 rounded border border-border/60 bg-background px-2 py-1 text-caption"
              >
                <span className="shrink-0 text-tertiary">{t(workKindKey(item.kind) as never)}</span>
                <span className="min-w-0 flex-1 truncate text-foreground">{item.label || item.description || item.id}</span>
                <span className="shrink-0 text-tertiary">
                  {t(workStatusKey(item.status) as never)}
                  {item.wait_reason ? ` · ${item.wait_reason}` : ""}
                  {typeof item.tool_count === "number" ? ` · ${item.tool_count}` : ""}
                </span>
                {item.unread ? (
                  <span data-testid="background-unread" className="flex shrink-0 items-center gap-1 text-pen-pink">
                    {t("taskUnread")}
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-5 px-1.5 text-caption"
                      onClick={() => markRead(item.id)}
                    >
                      {t("taskMarkRead")}
                    </Button>
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {rows.length > 0 ? (
        <div className="flex items-center justify-between gap-2 px-1 pb-1 pt-0.5">
          <span className="text-caption font-medium text-foreground">
            {t("tasks")} · {rows.length}
          </span>
          {showStopAll ? (
            <Button
              variant="secondary"
              size="sm"
              data-testid="background-stop-all"
              disabled={stopping}
              onClick={() => void stopAll()}
            >
              {t("taskStopAll")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {rows.map((row) => {
        const open = openId === row.id;
        const duration = Math.max(0, Math.round(((row.endedAt ?? Date.now()) - row.startedAt) / 1000));
        const status = t(statusKey(row.status) as never);
        // A notice is only owed when the model neither read the output itself nor took it in a
        // foreground wait; a task the person stopped is never announced. Owed notices are pending
        // until the current turn frees the conversation, not lost.
        const noticePending = taskNoticePending(row);
        return (
          <div key={row.id} data-testid="task-row" data-status={row.status} className="rounded-md border border-border">
            <div className="flex items-center gap-2 px-2 py-1.5">
              <Button
                variant="ghost"
                size="sm"
                className="h-auto min-w-0 flex-1 flex-col items-start justify-center gap-0 rounded-none px-0 py-0 text-left font-normal hover:bg-transparent"
                aria-expanded={open}
                onClick={() => setOpenId(open ? null : row.id)}
              >
                <span className="block truncate text-body text-foreground">{row.description || row.command}</span>
                <span className="block truncate text-caption text-tertiary">
                  {row.id} · {status}{row.exitCode !== undefined && row.exitCode !== 0 ? ` · ${t("taskExit", { code: row.exitCode })}` : ""} · {duration}s
                </span>
              </Button>
              {noticePending ? (
                <span data-testid="task-undelivered" className="shrink-0 text-caption text-tertiary">{t("taskUndelivered")}</span>
              ) : null}
              {row.status === "running" ? (
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="task-stop"
                  onClick={() => { void api.stopTask(sessionId, row.id).then(refresh).catch(() => {}); }}
                >
                  {t("taskStop")}
                </Button>
              ) : null}
            </div>
            {open ? (
              <div data-testid="task-output" className="max-h-72 overflow-auto border-t border-border bg-muted/40 px-2 py-1.5">
                <pre className="whitespace-pre-wrap break-words font-mono text-caption text-foreground">{output || t("taskNoOutput")}</pre>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
