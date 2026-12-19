"use client";

import { cn } from "@/lib/utils";
import type { ScheduleOutcome } from "../api";

export const CRON_PRESETS: readonly { cron: string; zh: string; en: string }[] = [
  { cron: "0 * * * *", zh: "每小时整点", en: "Hourly" },
  { cron: "0 9 * * *", zh: "每天 09:00", en: "Daily 09:00" },
  { cron: "0 9 * * 1-5", zh: "工作日 09:00", en: "Weekdays 09:00" },
  { cron: "0 9 * * 1", zh: "每周一 09:00", en: "Mondays 09:00" },
];

export function formatTaskTime(value: number | null, never: string): string {
  if (value === null) return never;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? never : at.toLocaleString();
}

export function formatTaskDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const sec = Math.round(ms / 100) / 10;
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`;
}

export function outcomeBadgeClass(outcome: ScheduleOutcome): string {
  if (outcome === "done") return "border-pen-green/40 bg-pen-green/10 text-pen-green";
  if (outcome === "error") return "border-pen-pink/40 bg-pen-pink/10 text-pen-pink";
  if (outcome === "stopped") return "border-pen-orange/40 bg-pen-orange/10 text-pen-orange";
  return "border-border bg-muted text-tertiary";
}

export function outcomeLabel(outcome: ScheduleOutcome, zh: boolean): string {
  if (outcome === "done") return zh ? "完成" : "Done";
  if (outcome === "error") return zh ? "失败" : "Error";
  if (outcome === "stopped") return zh ? "已停止" : "Stopped";
  return zh ? "跳过" : "Skipped";
}

export interface TaskHistoryEntry {
  at: number;
  outcome: ScheduleOutcome;
  ms: number;
  error?: string;
  extra?: string;
}

export function TaskHistoryPanel({
  entries,
  zh,
  testId,
}: {
  entries: TaskHistoryEntry[];
  zh: boolean;
  testId?: string;
}) {
  return (
    <div className="rounded-md border border-border bg-sidebar/50 px-3 py-2 text-caption" data-testid={testId}>
      {entries.length === 0 ? (
        <p className="text-tertiary">{zh ? "暂无运行记录。" : "No run history yet."}</p>
      ) : (
        <ul className="divide-y divide-border/70">
          {entries.map((entry, idx) => (
            <li key={`${entry.at}-${idx}`} className="flex flex-wrap items-center gap-2 py-1.5 tabular-nums">
              <span className={cn("shrink-0 rounded-full border px-2 py-0.5 text-[11px] leading-none", outcomeBadgeClass(entry.outcome))}>
                {outcomeLabel(entry.outcome, zh)}
              </span>
              <span className="text-muted-foreground">{formatTaskTime(entry.at, "—")}</span>
              <span className="text-tertiary">{formatTaskDuration(entry.ms)}</span>
              {entry.extra ? <span className="text-tertiary">{entry.extra}</span> : null}
              {entry.error ? <span className="min-w-0 flex-1 truncate text-pen-pink">{entry.error}</span> : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
