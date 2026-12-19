"use client";

/**
 * The Tasks panel: the background commands this conversation started, running first, with their
 * log tail and a way to stop one. It polls the service; the conversation and the model share the
 * same task records.
 */

import { useEffect, useState } from "react";
import { api, type BackgroundTaskRow } from "../api";
import { Button } from "@/components/motion/button";
import { PanelEmpty } from "./shared";
import { usePanelStrings } from "./use-panel-strings";

function statusKey(status: BackgroundTaskRow["status"]): string {
  switch (status) {
    case "running": return "taskStatusRunning";
    case "exited": return "taskStatusExited";
    case "stopped": return "taskStatusStopped";
    case "interrupted": return "taskStatusInterrupted";
    default: return "taskStatusFailed";
  }
}

export function TasksPanel({ sessionId, confirming = false }: { sessionId: string; confirming?: boolean }) {
  const { t } = usePanelStrings();
  const [rows, setRows] = useState<BackgroundTaskRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [output, setOutput] = useState("");

  useEffect(() => {
    let alive = true;
    const poll = () => {
      if (document.hidden) return;
      api.tasks(sessionId)
        .then((data) => { if (alive) { setRows(data.tasks); setLoaded(true); } })
        .catch(() => { if (alive) setLoaded(true); });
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
  // A turn that just ended may still be registering what it started, so an empty list is not yet
  // an answer: the barrier says so instead of showing "no task".
  if (rows.length === 0) return <PanelEmpty>{t(confirming ? "tasksConfirming" : "tasksEmpty")}</PanelEmpty>;

  return (
    <div data-testid="tasks-panel" className="flex flex-col gap-1">
      {rows.map((row) => {
        const open = openId === row.id;
        const duration = Math.max(0, Math.round(((row.endedAt ?? Date.now()) - row.startedAt) / 1000));
        const status = t(statusKey(row.status) as never);
        return (
          <div key={row.id} data-testid="task-row" data-status={row.status} className="rounded-md border border-border">
            <div className="flex items-center gap-2 px-2 py-1.5">
              <button
                type="button"
                className="min-w-0 flex-1 text-left"
                aria-expanded={open}
                onClick={() => setOpenId(open ? null : row.id)}
              >
                <span className="block truncate text-body text-foreground">{row.description || row.command}</span>
                <span className="block truncate text-caption text-tertiary">
                  {row.id} · {status}{row.exitCode !== undefined ? ` · ${t("taskExit", { code: row.exitCode })}` : ""} · {duration}s
                </span>
              </button>
              {/* A task that ended without its notice reaching the conversation says so here, so a
                  notice nobody was told about is never mistaken for one that was delivered. */}
              {row.status !== "running" && row.notified === false ? (
                <span data-testid="task-undelivered" className="shrink-0 text-caption text-pen-pink">{t("taskUndelivered")}</span>
              ) : null}
              {row.status === "running" ? (
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="task-stop"
                  onClick={() => { void api.stopTask(sessionId, row.id).then(() => api.tasks(sessionId).then((data) => setRows(data.tasks))).catch(() => {}); }}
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
