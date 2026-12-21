"use client";

/** The Context panel: what the session's transcript is made of, and what it costs. */

import { useMemo, useState } from "react";
import { Button } from "@/components/motion/button";
import { Table, type TableColumn } from "@/components/motion/table";
import { cn } from "@/lib/utils";
import { api, type LedgerRow } from "../api";
import { PanelEmpty, PanelError, PanelLoading, useAsync } from "./shared";
import { usePanelStrings } from "./use-panel-strings";

type ContextItem = { kind: string; chars: number; tokens: number; text: string };

/** What this turn's injection surface carried, as the session state reports it. */
export interface InjectionView {
  added: number;
  total: number;
  full: boolean;
  addedEntries: string[];
  entries: string[];
}

const ROW_HEIGHT = 56;
const TABLE_HEIGHT = 420;

export function ContextPanel({
  sessionId,
  refreshKey = 0,
  injection,
  ledger,
}: {
  sessionId: string;
  refreshKey?: number;
  injection?: InjectionView;
  ledger?: LedgerRow[];
}) {
  const { t } = usePanelStrings();
  const [showEntries, setShowEntries] = useState(false);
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
  const snapshot = state.data.snapshot;
  return (
    <div className="flex flex-col gap-2">
      {/* What this turn's injection reported: which entries are new since the last turn. The
          request itself always carries the whole index, so a cleared baseline only means every
          entry counts as new. */}
      {injection ? (
        <div data-testid="context-injection" className="rounded-md border border-border px-2 py-1.5">
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-caption text-tertiary">
              {t("contextInjectionAdded", { count: injection.added })}
              {injection.full ? ` · ${t("contextInjectionFull")}` : ""}
              {` · ${t("contextInjectionTotal", { count: injection.total })}`}
            </span>
            {injection.entries.length > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="context-injection-toggle"
                aria-expanded={showEntries}
                className="h-auto shrink-0 px-1 text-caption underline underline-offset-2"
                onClick={() => setShowEntries((open) => !open)}
              >
                {t(showEntries ? "contextInjectionHide" : "contextInjectionShow")}
              </Button>
            ) : null}
          </div>
          {showEntries ? (
            <ul data-testid="context-injection-entries" className="mt-1 flex flex-col gap-0.5">
              {injection.entries.map((entry, index) => (
                <li
                  key={`${index}-${entry}`}
                  className={cn(
                    "truncate text-caption",
                    injection.addedEntries.includes(entry) ? "text-foreground" : "text-tertiary",
                  )}
                >
                  {entry}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {ledger && ledger.length > 0 ? (
        <div data-testid="context-ledger" className="rounded-md border border-border px-2 py-1.5">
          <p className="text-caption text-tertiary">{t("contextLedgerActive")}</p>
          <ul className="mt-1 flex flex-col gap-0.5">
            {ledger.map((row) => (
              <li key={row.id} className="truncate text-caption text-foreground">
                [{row.kind}] {row.name}{row.description ? ` — ${row.description}` : ""}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <p className="text-caption tabular-nums text-tertiary">
        {state.data.window > 0
          ? t("contextUsage", { used: usedTokens, total: state.data.window })
          : `${usedTokens} ${t("contextTokens").toLowerCase()}`}
      </p>
      {snapshot ? (
        <div data-testid="context-components" className="rounded-md border border-border px-2 py-1.5">
          <div className="flex items-center gap-2">
            <p className="min-w-0 flex-1 truncate text-caption text-tertiary">{t("contextComponents")}</p>
            <span className="shrink-0 text-caption text-tertiary" data-testid="context-source">
              {t("contextSource")}: {t(snapshot.totalCountSource === "provider_usage_anchored" ? "contextSourceAnchored" : "contextSourceLocal")}
            </span>
          </div>
          <ul className="mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5">
            {([
              ["SYSTEM_PROMPT", "contextComponentSystem"],
              ["MEMORY", "contextComponentMemory"],
              ["TOOLS", "contextComponentTools"],
              ["SKILLS", "contextComponentSkills"],
              ["MESSAGES", "contextComponentMessages"],
              ["OTHER", "contextComponentOther"],
            ] as const).map(([kind, label]) => (
              <li key={kind} data-component={kind} className="flex items-center justify-between gap-2 text-caption">
                <span className="truncate text-tertiary">{t(label)}</span>
                <span className="shrink-0 tabular-nums text-foreground">{snapshot.components[kind]}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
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
