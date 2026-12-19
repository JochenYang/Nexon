"use client";

/**
 * The sub-agents of a conversation outside the thread: the status in the row under the composer
 * while some are running, and the list the side panel shows.
 *
 * The rows are the thread's own (see `lib/subagents`), so a sub-agent says the same thing wherever
 * it is read. A row of the list opens that sub-agent's work; a running one can be ended from its
 * row, and the turn that started it goes on.
 */

import { useEffect, useState } from "react";
import { Ban, ChevronRight, CircleCheck, CircleX, LoaderCircle, Square, Unplug } from "lucide-react";
import { Button } from "@/components/motion/button";
import { durationText } from "@/lib/duration";
import { useNowSeconds } from "@/lib/clock";
import { cn } from "@/lib/utils";
import { useI18n } from "../i18n";
import {
  subagentSeconds,
  subagentsInListOrder,
  subagentStatusKey,
  useSubagents,
  type SubagentRow,
  type SubagentStatus,
} from "@/lib/subagents";

/** How a sub-agent stands, as one small mark: the marks the thread's own steps use for the same. */
export function SubagentMark({ status }: { status: SubagentStatus }) {
  if (status === "running") return <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />;
  if (status === "done") return <CircleCheck className="size-3" aria-hidden="true" />;
  if (status === "failed") return <CircleX className="size-3 text-pen-pink" aria-hidden="true" />;
  if (status === "stopped") return <Ban className="size-3" aria-hidden="true" />;
  return <Unplug className="size-3" aria-hidden="true" />;
}

/** The one colour of a status word: a failure is the only ending that is something going wrong. */
function statusColour(status: SubagentStatus): string {
  if (status === "failed") return "text-pen-pink";
  if (status === "running") return "text-muted-foreground";
  return "text-tertiary";
}

/**
 * The sub-agents as a list: those still running first. A row leads with what the sub-agent was
 * asked to do — the model's own description of the call that started it — and says underneath
 * which one ran and, while it goes, for how long. A running one is ended by a button with its name
 * on it, at the end of its row.
 */
export function SubagentList({ rows, selectedId, onPick }: {
  rows: SubagentRow[];
  /** The sub-agent whose work is showing, marked in the list. */
  selectedId?: string | null;
  onPick: (agentId: string) => void;
}) {
  const { t, locale } = useI18n();
  const { stop } = useSubagents();
  const now = useNowSeconds(rows.some((row) => row.status === "running"));
  /** When a run ended, in the words the language uses: "3 分钟前", "yesterday". */
  const ago = (at: number | undefined): string => {
    if (at === undefined) return "";
    const seconds = Math.round(at - now);
    const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    if (Math.abs(seconds) < 60) return format.format(seconds, "second");
    if (Math.abs(seconds) < 3600) return format.format(Math.round(seconds / 60), "minute");
    if (Math.abs(seconds) < 86_400) return format.format(Math.round(seconds / 3600), "hour");
    return format.format(Math.round(seconds / 86_400), "day");
  };
  // Track stopping state per row so stopping one sub-agent never locks the others, and clear any
  // refusal note when switching selection or retrying.
  const [endingIds, setEndingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [refused, setRefused] = useState<{ agentId: string; message: string } | null>(null);
  useEffect(() => { setRefused(null); }, [selectedId]);
  const end = async (agentId: string) => {
    setRefused((current) => (current?.agentId === agentId ? null : current));
    setEndingIds((current) => new Set(current).add(agentId));
    try {
      const error = await stop(agentId);
      if (error) setRefused({ agentId, message: error });
    } finally {
      setEndingIds((current) => {
        if (!current.has(agentId)) return current;
        const next = new Set(current);
        next.delete(agentId);
        return next;
      });
    }
  };
  const ordered = subagentsInListOrder(rows);
  const sections = [
    { key: "running", rows: ordered.filter((row) => row.status === "running") },
    { key: "ended", rows: ordered.filter((row) => row.status !== "running") },
  ].filter((section) => section.rows.length > 0);
  const detail = (row: SubagentRow) => row.status === "running"
    ? t("subagentElapsed", { duration: durationText(subagentSeconds(row, now), t) })
    : `${t(subagentStatusKey(row.status))}${row.endedAt !== undefined ? ` · ${ago(row.endedAt)}` : ""}`;
  return (
    <div data-testid="subagent-list" className="flex min-w-0 flex-col gap-2">
      {sections.map((section) => (
        <div key={section.key} data-testid={`subagent-group-${section.key}`} className="flex min-w-0 flex-col gap-0.5">
          <p className="px-2 pt-0.5 text-caption text-tertiary">
            {t(section.key === "running" ? "subagentGroupRunning" : "subagentGroupEnded", { count: section.rows.length })}
          </p>
          <ul className="flex min-w-0 flex-col gap-0.5">
      {section.rows.map((row) => {
        const running = row.status === "running";
        const picked = selectedId === row.agentId;
        return (
          <li
            key={row.agentId}
            data-testid="subagent-item"
            data-agent-id={row.agentId}
            data-status={row.status}
            className={cn("flex min-w-0 items-center rounded-lg pr-1.5 transition-colors", picked ? "bg-muted" : "hover:bg-hover")}
          >
            <button
              type="button"
              aria-current={picked ? "true" : undefined}
              onClick={() => onPick(row.agentId)}
              className="flex min-w-0 flex-1 items-start gap-2.5 py-1.5 pl-2 text-left outline-none  "
            >
              <span className="grid size-4 shrink-0 place-items-center pt-1 text-muted-foreground"><SubagentMark status={row.status} /></span>
              <span className="min-w-0 flex-1">
                <span data-testid="subagent-task" className="block truncate text-caption text-foreground">{row.description || row.name}</span>
                <span data-testid="subagent-who" className="mt-0.5 flex min-w-0 items-center gap-1.5 text-caption text-tertiary">
                  {row.description ? <span className="truncate">{row.name}</span> : null}
                  <span
                    data-testid="subagent-state"
                    className={cn("shrink-0 tabular-nums", statusColour(row.status))}
                  >
                    {detail(row)}
                  </span>
                </span>
              </span>
            </button>
            {running ? (
              <Button
                variant="outline"
                size="sm"
                data-testid="subagent-stop"
                disabled={endingIds.has(row.agentId)}
                onClick={() => void end(row.agentId)}
                className="h-7 shrink-0 px-2.5 text-caption"
              >
                <Square className="size-icon-xs" aria-hidden="true" />
                {t(endingIds.has(row.agentId) ? "stopping" : "stop")}
              </Button>
            ) : null}
          </li>
        );
      })}
          </ul>
        </div>
      ))}
      {refused ? (
        <p data-testid="subagent-stop-refused" className="px-2 py-1 text-caption text-pen-pink">
          {t("subagentStopRefused", { error: refused.message })}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The status in the row under the composer while sub-agents are running: how many, and, when
 * pressed, the side panel on the running one — its list is there, each with a way to end it, and
 * its work below.
 *
 * It is an item of that row, as the key hints are, so it covers nothing. A status that floats
 * above the composer sat over the conversation and over that row's own hints (the user's mark of
 * it, 2026-12-13: 「把本身的状态给挡住了」).
 */
export function SubagentStatusChip() {
  const { t } = useI18n();
  const { rows, open } = useSubagents();
  const running = rows.filter((row) => row.status === "running");
  if (running.length === 0) return null;
  // The panel opens on the one that has been going longest.
  const first = [...running].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))[0];
  return (
    <li>
      <Button
        size="sm"
        variant="ghost"
        data-testid="subagents-chip"
        data-count={running.length}
        onClick={() => open(first.agentId)}
        className="h-6 gap-1.5 rounded-full bg-muted pl-1.5 pr-2 text-caption text-foreground hover:bg-hover"
      >
        <span className="grid size-3.5 place-items-center"><SubagentMark status="running" /></span>
        <span>{t(running.length === 1 ? "subagentRunningOne" : "subagentRunningOther", { count: running.length })}</span>
        <ChevronRight className="size-3 text-tertiary" aria-hidden="true" />
      </Button>
    </li>
  );
}
