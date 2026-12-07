"use client";

/**
 * The MCP panel: which servers the session reached, what state each is in, and
 * the tools they expose. A server that failed says why, in the server's own
 * words, next to an icon — the state is never colour alone.
 */

import { useMemo } from "react";
import { AlertTriangle, CircleCheck } from "lucide-react";
import { Table, type TableColumn } from "@/components/motion/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/motion/tooltip";
import { api } from "../api";
import { PanelEmpty, PanelError, PanelLoading, SectionTitle, useAsync } from "./shared";
import { usePanelStrings } from "./use-panel-strings";

type McpServer = { name: string; type: string; scope?: string; state: string; error?: string; blocked?: string; tools: number };
type McpTool = { server: string; name: string; description: string; qualified: string };

const ROW_HEIGHT = 48;
const TABLE_HEIGHT = 320;

export function McpPanel({ sessionId }: { sessionId: string }) {
  const { t } = usePanelStrings();
  const state = useAsync(() => api.mcp(sessionId), [sessionId]);
  const servers = state.data?.servers ?? [];
  const tools = state.data?.tools ?? [];

  const columns = useMemo<TableColumn<McpTool>[]>(() => [
    {
      key: "tool",
      header: t("mcpTool"),
      width: "140px",
      cell: (tool) => (
        <span className="flex min-w-0 flex-col">
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="truncate font-mono text-foreground">{tool.qualified}</span>
            </TooltipTrigger>
            <TooltipContent side="top">{tool.qualified}</TooltipContent>
          </Tooltip>
          <span className="truncate text-caption text-tertiary">{tool.server}</span>
        </span>
      ),
      sortValue: (tool) => tool.qualified,
    },
    {
      key: "description",
      header: t("mcpDescription"),
      cell: (tool) => (
        <span className="line-clamp-2 break-words text-muted-foreground">{tool.description}</span>
      ),
      sortValue: (tool) => tool.description,
    },
  ], [t]);

  if (state.loading) return <PanelLoading />;
  if (state.error) return <PanelError message={state.error} onRetry={state.reload} />;

  if (servers.length === 0) {
    return (
      <div className="flex flex-col gap-2">
        {/* A configuration that could not be read is not a folder without servers: the reason is
            shown in place of the empty list. */}
        {state.data?.error ? (
          <p className="break-words rounded-md border border-border bg-card px-2 py-1 text-caption text-destructive">
            {t("mcpError")}: {state.data.error}
          </p>
        ) : (
          <PanelEmpty>{t("mcpEmpty")}</PanelEmpty>
        )}
        <p className="rounded-md border border-border bg-card px-2 py-1 font-mono text-caption text-muted-foreground">
          ~/.nexon/mcp.json
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <SectionTitle>{t("mcpServers")}</SectionTitle>
      <ul className="flex flex-col gap-1">
        {servers.map((server: McpServer) => {
          const ready = server.state === "ready";
          return (
            <li key={server.name} className="rounded-md border border-border bg-card px-2 py-1">
              <div className="flex items-center gap-2">
                {ready ? (
                  <CircleCheck className="size-icon-s shrink-0 text-success" aria-hidden="true" />
                ) : (
                  <AlertTriangle className="size-icon-s shrink-0 text-warning" aria-hidden="true" />
                )}
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="min-w-0 flex-1 truncate font-mono text-caption">
                      {server.name}
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="top">{server.name}</TooltipContent>
                </Tooltip>
                <span className="shrink-0 text-caption text-tertiary">{server.type}</span>
              </div>
              <div className="mt-1 flex items-center gap-2 text-caption">
                <span className={ready ? "text-success" : "text-warning"}>
                  {server.blocked ? t("mcpBlocked") : ready ? t("mcpReady") : server.state}
                </span>
                <span className="text-tertiary">{t("mcpToolCount", { count: server.tools })}</span>
                {/* Whose server it is: the person's own, or this folder's. */}
                <span className="text-tertiary">
                  {server.scope === "project" ? t("mcpScopeProject") : t("mcpScopeUser")}
                </span>
              </div>
              {server.blocked || server.error ? (
                <p className="mt-1 break-words text-caption text-destructive">
                  {t("mcpError")}: {server.blocked || server.error}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>

      <SectionTitle>{t("mcpTools")}</SectionTitle>
      {tools.length === 0 ? (
        <PanelEmpty>{t("mcpNoTools")}</PanelEmpty>
      ) : (
        <Table
          data={tools}
          columns={columns}
          getRowId={(tool) => tool.qualified}
          rowHeight={ROW_HEIGHT}
          height={TABLE_HEIGHT}
          emptyState={t("mcpNoTools")}
          className="rounded-md"
        />
      )}
    </div>
  );
}
