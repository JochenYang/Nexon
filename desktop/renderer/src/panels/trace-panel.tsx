"use client";

/**
 * The Trace panel: every provider call the session made, newest first.
 *
 * Reads `api.trace`, the same helper the rest of the page uses, so the request
 * carries the service's credentials and failures read the same way.
 */

import { useMemo } from "react";
import { AlertTriangle } from "lucide-react";
import { Table, type TableColumn } from "@/components/motion/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/motion/tooltip";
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

export function TracePanel({ sessionId }: { sessionId: string }) {
  const { t } = usePanelStrings();
  const state = useAsync(() => api.trace(sessionId), [sessionId]);
  const entries: TraceEntry[] = state.data?.entries ?? [];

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

  if (state.loading) return <PanelLoading />;
  if (state.error) return <PanelError message={state.error} onRetry={state.reload} />;
  if (entries.length === 0) return <PanelEmpty>{t("traceEmpty")}</PanelEmpty>;

  return (
    <Table
      data={entries}
      columns={columns}
      getRowId={(entry, index) => `${entry.at}-${index}`}
      rowHeight={ROW_HEIGHT}
      height={TABLE_HEIGHT}
      minColumnWidth={72}
      emptyState={t("traceEmpty")}
      className="rounded-md"
    />
  );
}
