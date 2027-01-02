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
import { ChevronRight, Square } from "lucide-react";
import { Button } from "@/components/motion/button";
import { durationText } from "@/lib/duration";
import { useNowSeconds } from "@/lib/clock";
import { cn } from "@/lib/utils";
import { useI18n } from "../i18n";
import {
  subagentFlavour,
  subagentSeconds,
  subagentStatusKey,
  useSubagents,
  type SubagentRow,
  type SubagentStatus,
} from "@/lib/subagents";

/** The five block colours, one per sub-agent run, picked by the conversation so runs shown
 * together never share one (see `subagentFlavours`). They are mid-tones in every theme, so the
 * ink eyes read on both the warm paper and the dark background. */
const TONES = ["fill-agent-coral", "fill-agent-amber", "fill-agent-teal", "fill-agent-iris", "fill-agent-slate"] as const;

/** How many colours the mark has; the conversation assigns them with `subagentFlavours`. */
export const SUBAGENT_FLAVOURS = TONES.length;

function toneOf(seed: string, tone?: number): string {
  if (tone !== undefined) return TONES[Math.abs(Math.trunc(tone)) % TONES.length]!;
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) hash = (hash * 31 + seed.charCodeAt(index)) >>> 0;
  return TONES[hash % TONES.length]!;
}

/** A sheet of paper with its upper-right corner folded: the mark's own silhouette. */
const SHEET = "M4.5 0H11L16 5V11.5A4.5 4.5 0 0 1 11.5 16H4.5A4.5 4.5 0 0 1 0 11.5V4.5A4.5 4.5 0 0 1 4.5 0Z";
/** The same sheet with a round socket cut out of its lower-right corner, where the badge sits. */
const SHEET_SOCKETED = "M4.5 0H11L16 5V10.37A4 4 0 1 0 10.37 16H4.5A4.5 4.5 0 0 1 0 11.5V4.5A4.5 4.5 0 0 1 4.5 0Z";
const FOLD = "M11 0L16 5H12.4A1.4 1.4 0 0 1 11 3.6Z";

/** How a run ended, as a badge: the glyph and the colour both say it, so neither carries it alone. */
function Badge({ status }: { status: Exclude<SubagentStatus, "running"> }) {
  const fill = status === "done" ? "fill-success"
    : status === "failed" ? "fill-pen-pink"
    : status === "interrupted" ? "fill-warning"
    : "fill-muted-foreground";
  const ink = "fill-primary-foreground";
  const line = "stroke-primary-foreground";
  return (
    <g className="agent-badge">
      <circle cx="12.9" cy="12.9" r="3.1" className={fill} />
      {status === "done" ? (
        <path d="M11.2 13.05L12.3 14.15L14.65 11.75" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" className={line} />
      ) : status === "failed" ? (
        <path d="M11.55 11.55L14.25 14.25M14.25 11.55L11.55 14.25" strokeWidth="1.1" strokeLinecap="round" className={line} />
      ) : status === "stopped" ? (
        <rect x="11.5" y="11.5" width="2.8" height="2.8" rx="0.7" className={ink} />
      ) : (
        <>
          <rect x="11.35" y="11.25" width="1.1" height="3.3" rx="0.55" className={ink} />
          <rect x="13.35" y="11.25" width="1.1" height="3.3" rx="0.55" className={ink} />
        </>
      )}
    </g>
  );
}

/**
 * The sub-agent mark: a sheet of paper with its upper-right corner folded, in the run's own
 * colour, with two ink dot eyes. While the run goes the eyes look left, look right, come back to
 * the middle, then blink once and rest (CSS transform on the eye group only; the sheet never
 * moves; reduced motion rests). When the run has ended, a status badge sits in a round socket cut
 * out of the lower-right corner, and the eyes rest forward.
 *
 * Geometry (16-unit grid): sheet 0–16, radius 4.5, corner cut (11,0)→(16,5), fold flap
 * (11,0)-(16,5)-(11,5); eyes r 1.35 at (5.3,7.6) and (10.7,7.6); socket r 4.0 and badge r 3.1 at
 * (12.9, 12.9). Keyframes are `agent-scan` in `index.css`.
 */
export function SubagentMark({ status, seed = "subagent", tone }: { status: SubagentStatus; seed?: string; tone?: number }) {
  const body = toneOf(seed, tone);
  const running = status === "running";
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" className={cn("size-full shrink-0", running && "agent-running")}>
      <path d={running ? SHEET : SHEET_SOCKETED} className={body} />
      <path d={FOLD} className="fill-agent-shade" />
      <g className="agent-eyes fill-agent-eye">
        <circle cx="5.3" cy="7.6" r="1.35" />
        <circle cx="10.7" cy="7.6" r="1.35" />
      </g>
      {running ? null : <Badge status={status} />}
    </svg>
  );
}

/** The one colour of a status word: a failure is the only ending that is something going wrong. */
function statusColour(status: SubagentStatus): string {
  if (status === "failed") return "text-pen-pink";
  if (status === "running") return "text-muted-foreground";
  return "text-tertiary";
}

/** One sub-agent's compact header above its trace: what ran, how it stands and how to end it. */
export function SubagentDetailHeader({ row }: { row: SubagentRow }) {
  const { t, locale } = useI18n();
  const { stop, overview } = useSubagents();
  const now = useNowSeconds(row.status === "running");
  const live = overview?.find((item) => item.agentId === row.agentId);
  const status = live && (live.status === "queued" || live.status === "stopping") ? "running" : row.status;
  const running = status === "running" || row.status === "running";
  const lastMessage = live?.messages?.[live.messages.length - 1];
  const acceptance = live?.acceptance_status ?? null;
  const receiptWord = (state: string): string => {
    switch (state) {
      case "queued": return t("subagentReceiptQueued");
      case "delivered": return t("subagentReceiptDelivered");
      case "undelivered": return t("subagentReceiptUndelivered");
      case "superseded": return t("subagentReceiptSuperseded");
      default: return t("subagentReceiptRejected");
    }
  };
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
  const [ending, setEnding] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  useEffect(() => { setRefused(null); }, [row.agentId]);
  const end = async () => {
    setRefused(null);
    setEnding(true);
    try {
      const error = await stop(row.agentId, (row.runId ?? live?.runId) ?? undefined);
      if (error) setRefused(error);
    } finally {
      setEnding(false);
    }
  };
  const detail = row.status === "running"
    ? t("subagentElapsed", { duration: durationText(subagentSeconds(row, now), t) })
    : `${t(subagentStatusKey(row.status))}${row.endedAt !== undefined ? ` · ${ago(row.endedAt)}` : ""}`;
  return (
    <div data-testid="subagent-detail" className="flex min-w-0 shrink-0 flex-col gap-1 border-b border-border px-2.5 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <span className="grid size-icon-l shrink-0 place-items-center"><SubagentMark status={row.status} seed={row.agentId} /></span>
        <span className="min-w-0 flex-1">
          <span data-testid="subagent-task" className="block truncate text-caption text-foreground">{row.description || row.name}</span>
          <span data-testid="subagent-who" className="mt-0.5 flex min-w-0 items-center gap-1.5 text-caption text-tertiary">
            {row.description ? <span className="truncate">{row.name}</span> : null}
            <span data-testid="subagent-state" className={cn("shrink-0 tabular-nums", statusColour(status))}>
              {live?.status === "queued" ? t("subagentReceiptQueued") : detail}
            </span>
          </span>
        </span>
        {running ? (
          <Button
            variant="outline"
            size="sm"
            data-testid="subagent-stop"
            disabled={ending}
            onClick={() => void end()}
            className="h-7 shrink-0 px-2.5 text-caption"
          >
            <Square className="size-icon-xs text-pen-pink" aria-hidden="true" />
            {t(ending ? "stopping" : "stop")}
          </Button>
        ) : null}
      </div>
      {lastMessage || acceptance || (live?.queued ?? 0) > 0 ? (
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-caption text-tertiary" data-testid="subagent-meta">
          {lastMessage ? (
            <span data-testid="subagent-last-receipt" data-status={lastMessage.status}>
              {t("subagentLatestReceipt")}: {receiptWord(lastMessage.status)}
            </span>
          ) : null}
          {acceptance ? (
            <span data-testid="subagent-acceptance" data-acceptance={acceptance}>
              {t("subagentAcceptanceLabel")}: {acceptance === "accepted" ? t("subagentAcceptanceAccepted")
                : acceptance === "needs_work" ? t("subagentAcceptanceNeedsWork")
                  : acceptance === "stale" ? t("subagentAcceptanceStale") : t("subagentAcceptancePending")}
            </span>
          ) : null}
          {(live?.queued ?? 0) > 0 ? <span>{t("subagentQueuedCount", { count: live?.queued ?? 0 })}</span> : null}
        </span>
      ) : null}
      {refused ? (
        <p data-testid="subagent-stop-refused" className="text-caption text-pen-pink">
          {t("subagentStopRefused", { error: refused })}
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
        <span className="grid size-icon-s place-items-center"><SubagentMark status="running" seed={first.agentId} tone={subagentFlavour(rows, first.agentId, SUBAGENT_FLAVOURS)} /></span>
        <span>{t(running.length === 1 ? "subagentRunningOne" : "subagentRunningOther", { count: running.length })}</span>
        <ChevronRight className="size-3 text-tertiary" aria-hidden="true" />
      </Button>
    </li>
  );
}
