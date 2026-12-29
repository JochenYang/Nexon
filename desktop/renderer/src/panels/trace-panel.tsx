"use client";

/**
 * The Trace panel: what each turn of the conversation did, step by step — each time the model was
 * asked, with what it used and how long it took; each tool that ran; each answer the person had to
 * give. A second view is the table of the provider calls behind the model's steps.
 *
 * Reads `api.trace` and `api.session`, the same helpers the rest of the page uses, so the requests
 * carry the service's credentials and failures read the same way.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Cpu, Hand, Wrench } from "lucide-react";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
import { Button } from "@/components/motion/button";
import { Table, type TableColumn } from "@/components/motion/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/motion/tooltip";
import { cn, stripAnsi } from "@/lib/utils";
import { stepDurationMs, traceTurns, type TraceStep } from "@/lib/conversation/trace-steps";
import { api } from "../api";
import { PanelEmpty, PanelError, PanelLoading, formatTime, useAsync } from "./shared";
import { usePanelStrings } from "./use-panel-strings";

export interface TraceEntry {
  at: number;
  provider: string;
  model: string;
  url: string;
  status: number | null;
  stream: boolean;
  attempts: number;
  durationMs: number;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
  /** Sanitized and truncated by the server; never the raw provider body. */
  error?: string;
}

const ROW_HEIGHT = 48;
const TABLE_HEIGHT = 420;

type SessionRecord = Awaited<ReturnType<typeof api.session>>;

export function TracePanel({ sessionId }: { sessionId: string }) {
  const { t } = usePanelStrings();
  const trace = useAsync(() => api.trace(sessionId), [sessionId]);
  // The steps are read from the conversation's record, which grows while a turn runs. The record
  // and the requests are read again until the turn is over, and what was read last stays on
  // screen meanwhile, so a step a person opened stays open.
  const record = useAsync(() => api.session(sessionId), [sessionId]);
  const latest = useRef<{ for: string; record: SessionRecord | null; entries: TraceEntry[] }>({ for: sessionId, record: null, entries: [] });
  if (latest.current.for !== sessionId) latest.current = { for: sessionId, record: null, entries: [] };
  if (record.data) latest.current.record = record.data;
  if (trace.data) latest.current.entries = trace.data.entries;
  const shown = latest.current;
  const busy = shown.record?.state.busy === true;
  const reloadRecord = record.reload;
  const reloadTrace = trace.reload;
  useEffect(() => {
    if (!busy) return;
    const poll = () => {
      if (document.hidden) return;
      reloadRecord();
      reloadTrace();
    };
    const onVisible = () => { if (!document.hidden) poll(); };
    const timer = setInterval(poll, 2000);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [busy, reloadRecord, reloadTrace]);
  const [view, setView] = useState<"timeline" | "requests">("timeline");
  const turns = useMemo(() => traceTurns(shown.record?.history ?? []), [shown.record]);
  const requests = useMemo(() => requestsByStep(turns.flatMap((turn) => turn.steps), shown.entries), [turns, shown.entries]);

  const columns = useMemo<TableColumn<TraceEntry>[]>(() => [
    {
      key: "at",
      header: t("traceTime"),
      width: "132px",
      cell: (entry) => <span className="tabular-nums">{formatTime(entry.at)}</span>,
      sortValue: (entry) => entry.at,
    },
    {
      key: "model",
      header: t("traceModel"),
      width: "120px",
      cell: (entry) => (
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="truncate font-mono">{entry.model}</span>
          </TooltipTrigger>
          <TooltipContent side="top">{entry.model}</TooltipContent>
        </Tooltip>
      ),
      sortValue: (entry) => entry.model,
    },
    {
      key: "url",
      header: t("traceUrl"),
      width: "200px",
      cell: (entry) => (
        <span className="flex min-w-0 flex-col">
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="truncate font-mono">{entry.url}</span>
            </TooltipTrigger>
            <TooltipContent side="top">{entry.url}</TooltipContent>
          </Tooltip>
          {entry.error ? (
            <span className="flex min-w-0 items-center gap-1 text-caption text-destructive">
              <AlertTriangle className="size-icon-xs shrink-0" aria-hidden="true" />
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="truncate">{entry.error}</span>
                </TooltipTrigger>
                <TooltipContent side="top">{entry.error}</TooltipContent>
              </Tooltip>
            </span>
          ) : null}
        </span>
      ),
      sortValue: (entry) => entry.url,
    },
    {
      key: "status",
      header: t("traceStatus"),
      align: "right",
      width: "84px",
      cell: (entry) => (
        <span className={entry.error ? "text-destructive" : "text-foreground"}>
          {entry.status === null ? t("traceNoStatus") : entry.status}
        </span>
      ),
      sortValue: (entry) => entry.status ?? -1,
    },
    {
      key: "tokens",
      header: t("traceTokens"),
      align: "right",
      width: "160px",
      cell: (entry) => (
        <span className="tabular-nums">
          {t("traceTokenValue", { prompt: entry.promptTokens, completion: entry.completionTokens })}
        </span>
      ),
      sortValue: (entry) => entry.promptTokens + entry.completionTokens,
    },
    {
      key: "duration",
      header: t("traceDuration"),
      align: "right",
      width: "96px",
      cell: (entry) => <span className="tabular-nums">{t("traceMs", { ms: entry.durationMs })}</span>,
      sortValue: (entry) => entry.durationMs,
    },
    {
      key: "attempts",
      header: t("traceAttempts"),
      align: "right",
      width: "88px",
      cell: (entry) => <span className="tabular-nums">{entry.attempts}</span>,
      sortValue: (entry) => entry.attempts,
    },
  ], [t]);

  // The two ways to look at the trace: what each turn did, and the provider calls behind it.
  const switcher = (
    <div className="flex items-center gap-1 border-b border-border px-2 py-1.5">
      <Button variant="ghost" size="sm" aria-pressed={view === "timeline"} data-testid="trace-view-timeline"
        onClick={() => setView("timeline")}
        className={cn("h-7 px-2 text-caption font-normal", view === "timeline" && "bg-muted text-foreground")}>
        {t("traceTimeline")}
      </Button>
      <Button variant="ghost" size="sm" aria-pressed={view === "requests"} data-testid="trace-view-requests"
        onClick={() => setView("requests")}
        className={cn("h-7 px-2 text-caption font-normal", view === "requests" && "bg-muted text-foreground")}>
        {t("traceRequests")}
      </Button>
    </div>
  );

  if (view === "timeline") {
    // Only a conversation never read yet waits; one read before keeps its steps while it is read again.
    if (shown.record === null) {
      if (record.loading) return <>{switcher}<PanelLoading /></>;
      if (record.error) return <>{switcher}<PanelError message={record.error} onRetry={record.reload} /></>;
    }
    return (
      <>
        {switcher}
        <ol className="flex flex-col gap-3 p-2" data-testid="trace-timeline">
          {turns.length === 0 ? <PanelEmpty>{t("traceNoSteps")}</PanelEmpty> : turns.map((turn, at) => {
            // Where this turn's steps start in the list all steps are numbered by.
            const first = turns.slice(0, at).reduce((sum, earlier) => sum + earlier.steps.length, 0);
            return (
            <li key={`${turn.at}-${at}`} className="overflow-hidden rounded-lg border border-border" data-testid="trace-turn">
              <div className="flex items-baseline gap-2 bg-muted/40 px-2 py-1.5">
                <span className="shrink-0 text-caption font-medium text-foreground">{t("traceTurn", { n: at + 1 })}</span>
                <span className="min-w-0 flex-1 truncate text-caption text-muted-foreground">{turn.text}</span>
                <span className="shrink-0 text-caption tabular-nums text-tertiary">{formatTime(turn.at * 1000)}</span>
                {turn.end ? (
                  <span data-testid="trace-turn-end" className={cn("shrink-0 text-caption", turn.end.status === "done" ? "text-tertiary" : "text-pen-orange")}>
                    {endWord(turn.end.status, t)}
                  </span>
                ) : null}
              </div>
              {turn.steps.length === 0 ? (
                <p className="px-2 py-2 text-caption text-tertiary">{t("traceNoSteps")}</p>
              ) : (
                <ol className="flex flex-col">
                  {turn.steps.map((step, index) => (
                    <StepRow key={index} step={step} requests={step.kind === "model" ? requests[first + index] : []} />
                  ))}
                </ol>
              )}
            </li>
            );
          })}
        </ol>
      </>
    );
  }

  if (shown.entries.length === 0) {
    if (trace.loading) return <>{switcher}<PanelLoading /></>;
    if (trace.error) return <>{switcher}<PanelError message={trace.error} onRetry={trace.reload} /></>;
    return <>{switcher}<PanelEmpty>{t("traceEmpty")}</PanelEmpty></>;
  }

  return (
    <>
      {switcher}
      <Table
        data={shown.entries}
        columns={columns}
        getRowId={(entry, index) => `${entry.at}-${index}`}
        rowHeight={ROW_HEIGHT}
        height={TABLE_HEIGHT}
        minColumnWidth={72}
        emptyState={t("traceEmpty")}
        className="rounded-md"
      />
    </>
  );
}

type Translate = ReturnType<typeof usePanelStrings>["t"];

/** How a turn ended, in the panel's words; a status it has no word for is shown as it is. */
function endWord(status: string, t: Translate): string {
  switch (status) {
    case "done": return t("traceEndDone");
    case "error": return t("traceEndError");
    case "interrupted": return t("traceEndInterrupted");
    case "stalled": return t("traceEndStalled");
    case "stopped_max_turns":
    case "stopped_max_cost":
    case "stopped_token_budget":
    case "max_turns":
    case "max_cost":
    case "token_budget": return t("traceEndMaxTurns");
    default: return status;
  }
}

/**
 * The provider calls behind each step, in the order the steps come. A call belongs to the step
 * of the model that began closest to when the call began, among those it can have been part of,
 * and to one step only; a step whose calls began before the service kept them has none.
 */
function requestsByStep(steps: TraceStep[], entries: TraceEntry[]): TraceEntry[][] {
  const out: TraceEntry[][] = steps.map(() => []);
  const calls = steps.map((step, index) => ({ step, index }))
    .map(({ step, index }) => ({ index, began: step.kind === "model" ? beganOf(step) : null, ms: stepDurationMs(step) }))
    .filter((call) => call.began !== null && call.ms !== null);
  for (const entry of entries) {
    let best: { index: number; distance: number } | null = null;
    for (const call of calls) {
      const began = call.began ?? 0;
      // Within the call's own time, give or take the second a record keeps.
      if (entry.at < began - 1500 || entry.at > began + (call.ms ?? 0) + 1500) continue;
      const distance = Math.abs(entry.at - began);
      if (best === null || distance < best.distance) best = { index: call.index, distance };
    }
    if (best) out[best.index].push(entry);
  }
  // Oldest first, as they happened.
  return out.map((list) => list.sort((a, b) => a.at - b.at));
}

/** When a step's call began, in milliseconds; null for a record that does not say. */
function beganOf(step: TraceStep): number | null {
  const ms = stepDurationMs(step);
  return ms === null ? null : step.at * 1000 - ms;
}

/** One step of a turn: a line that says what it was, and what it came to once it is opened. */
function StepRow({ step, requests }: { step: TraceStep; requests: TraceEntry[] }) {
  const { t } = usePanelStrings();
  const [open, setOpen] = useState(false);
  // An answer asked of the person is said in full on its line; there is nothing behind it to open.
  const expandable = step.kind !== "approval";
  const ms = stepDurationMs(step);
  const took = ms !== null ? t("traceMs", { ms }) : "";
  const icon = step.kind === "model" ? <Cpu className="size-icon-s" /> : step.kind === "tool" ? <Wrench className="size-icon-s" /> : <Hand className="size-icon-s" />;
  const title = step.kind === "model" ? t("traceModelCall") : step.kind === "tool" ? (step.name || "tool") : t("traceApproval");
  const meta = step.kind === "model"
    ? [
        took,
        step.promptTokens > 0 || step.completionTokens > 0
          ? t("traceTokenValue", { prompt: step.promptTokens, completion: step.completionTokens })
          : "",
      ].filter(Boolean).join(" · ") || t("traceNoUsage")
    : step.kind === "tool"
      ? [step.command, took, step.ok ? "" : step.status || t("traceError")].filter(Boolean).join(" · ")
      : [step.command, step.allowed === null ? t("traceApprovalWaiting") : step.allowed ? t("traceApprovalAllowed") : t("traceApprovalDenied")]
        .filter(Boolean).join(" · ");
  return (
    <li className="border-t border-border first:border-t-0">
      <Button
        variant="ghost"
        size="sm"
        aria-expanded={expandable ? open : undefined}
        data-testid={`trace-step-${step.kind}`}
        onClick={expandable ? () => setOpen((value) => !value) : undefined}
        className={cn(
          "h-auto w-full justify-start gap-2 rounded-none px-2 py-1.5 text-left font-normal",
          !expandable && "hover:bg-transparent hover:text-muted-foreground",
        )}
      >
        <span className="shrink-0 text-muted-foreground" aria-hidden="true">{icon}</span>
        <span className="shrink-0 text-caption font-medium text-foreground">{title}</span>
        <span className="min-w-0 flex-1 truncate text-caption text-muted-foreground">{meta}</span>
        <span className={cn("size-1.5 shrink-0 rounded-full", step.kind === "tool" && !step.ok ? "bg-pen-red" : step.kind === "approval" && step.allowed === false ? "bg-pen-orange" : "bg-transparent")} />
      </Button>
      {expandable ? (
      <AgentDisclosure open={open}>
        <div className="px-2 pb-2 pt-1 text-caption text-muted-foreground" data-testid={`trace-step-detail-${step.kind}`}>
          {step.kind === "model" ? (
            <>
              <p>
                {t("traceThought", { chars: step.thoughtChars })} · {t("traceReply", { chars: step.replyChars })} · {t("traceToolRequests", { count: step.toolCalls })}
              </p>
              {requests.length > 0 ? (
                <ul className="mt-1 flex flex-col gap-0.5">
                  {requests.map((entry, index) => (
                    <li key={`${entry.at}-${index}`} className="flex flex-wrap gap-x-2 font-mono">
                      <span>{entry.status === null ? t("traceNoStatus") : entry.status}</span>
                      <span className="tabular-nums">{t("traceMs", { ms: entry.durationMs })}</span>
                      <span className="tabular-nums">{t("traceAttemptsCount", { count: entry.attempts })}</span>
                      <span className="min-w-0 truncate text-tertiary">{entry.url}</span>
                      {entry.error ? <span className="text-pen-red">{entry.error}</span> : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          ) : step.kind === "tool" ? (
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-muted/40 p-2 font-mono text-caption text-foreground">
              {step.output === "" ? "—" : stripAnsi(step.output)}
            </pre>
          ) : null}
        </div>
      </AgentDisclosure>
      ) : null}
    </li>
  );
}
