"use client";

/** The Context panel: what the session's transcript is made of, and what it costs. */

import { useMemo } from "react";
import { Table, type TableColumn } from "@/components/motion/table";
import { api } from "../api";
import { PanelEmpty, PanelError, PanelLoading, useAsync } from "./shared";
import { usePanelStrings } from "./use-panel-strings";

type ContextItem = { kind: string; chars: number; tokens: number; text: string };

const ROW_HEIGHT = 56;
const TABLE_HEIGHT = 420;

export function ContextPanel({ sessionId, refreshKey = 0 }: { sessionId: string; refreshKey?: number }) {
  const { t } = usePanelStrings();
  const state = useAsync(() => api.context(sessionId), [sessionId, refreshKey]);
  const items = state.data?.items ?? [];

  const columns = useMemo<TableColumn<ContextItem>[]>(() => [
    {
      key: "kind",
      header: t("contextRole"),
      width: "84px",
      cell: (item) => <span className="font-medium text-foreground">{item.kind}</span>,
      sortValue: (item) => item.kind,
    },
    {
      key: "tokens",
      header: t("contextTokens"),
      align: "right",
      width: "72px",
      cell: (item) => <span className="tabular-nums">{item.tokens}</span>,
      sortValue: (item) => item.tokens,
    },
    {
      key: "text",
      header: t("contextSummary"),
      cell: (item) => (
        <span className="line-clamp-2 whitespace-pre-wrap break-words text-muted-foreground">
          {item.text}
        </span>
      ),
      sortValue: (item) => item.text,
    },
  ], [t]);

  if (state.loading) return <PanelLoading />;
  if (state.error) return <PanelError message={state.error} onRetry={state.reload} />;
  if (!state.data) return <PanelEmpty>{t("contextEmpty")}</PanelEmpty>;

  const usedTokens = state.data.shown ?? state.data.tokens;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-caption tabular-nums text-tertiary">
        {state.data.window > 0
          ? t("contextUsage", { used: usedTokens, total: state.data.window })
          : `${usedTokens} ${t("contextTokens").toLowerCase()}`}
      </p>
      {items.length === 0 ? (
        <PanelEmpty>{t("contextEmpty")}</PanelEmpty>
      ) : (
        <Table
          data={items}
          columns={columns}
          getRowId={(item, index) => `${item.kind}-${index}`}
          rowHeight={ROW_HEIGHT}
          height={TABLE_HEIGHT}
          emptyState={t("contextEmpty")}
          className="rounded-md"
        />
      )}
    </div>
  );
}
