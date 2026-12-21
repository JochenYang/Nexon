"use client";

/**
 * The status-line chip for background commands: how many are still running, and, when pressed,
 * the Tasks panel. It polls the same task list the panel reads and hides when nothing is running.
 */

import { useEffect, useState } from "react";
import { ChevronRight, LoaderCircle } from "lucide-react";
import { api, type BackgroundWorkResponse } from "../api";
import { useI18n } from "../i18n";
import { Button } from "@/components/motion/button";

export function BackgroundTasksStatusChip({ sessionId, onOpen }: { sessionId?: string | null; onOpen: () => void }) {
  const { t } = useI18n();
  const [work, setWork] = useState<BackgroundWorkResponse | null>(null);

  useEffect(() => {
    if (!sessionId) { setWork(null); return; }
    let alive = true;
    const poll = () => {
      if (document.hidden) return;
      api.backgroundWork(sessionId)
        .then((data) => { if (alive) setWork(data); })
        .catch(() => {});
    };
    const onVisible = () => { if (!document.hidden) poll(); };
    poll();
    const timer = setInterval(poll, 3000);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [sessionId]);

  // Everything that needs the person first: live work (tasks, Workers, sub-agents, including those
  // waiting on a queued message or a report) and unread results that kept their notice suppressed.
  const running = (work?.counts.running ?? 0) + (work?.counts.waiting ?? 0);
  const undelivered = work?.counts.undelivered
    ?? (work?.items ?? []).filter((item) => item.unread || item.wait_reason === "notice-owed").length;
  if (running === 0 && undelivered === 0) return null;
  return (
    <li>
      <Button
        size="sm"
        variant="ghost"
        data-testid="tasks-chip"
        data-count={running}
        data-undelivered={undelivered}
        onClick={onOpen}
        className="h-6 gap-1.5 rounded-full bg-muted pl-1.5 pr-2 text-caption text-foreground hover:bg-hover"
      >
        {running > 0 ? (
          <LoaderCircle className="size-3.5 animate-spin text-tertiary motion-reduce:animate-none" aria-hidden="true" />
        ) : null}
        <span>
          {running > 0 ? t(running === 1 ? "taskRunningOne" : "taskRunningOther", { count: running }) : null}
          {running > 0 && undelivered > 0 ? " · " : null}
          {undelivered > 0 ? t(undelivered === 1 ? "taskUndeliveredOne" : "taskUndeliveredOther", { count: undelivered }) : null}
        </span>
        <ChevronRight className="size-3 text-tertiary" aria-hidden="true" />
      </Button>
    </li>
  );
}
