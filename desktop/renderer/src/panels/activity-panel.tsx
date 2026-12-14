"use client";

/**
 * The Activity panel: the sessions that are busy or pinned, so the one that
 * needs attention is one click away. Every row says in words whether it is
 * running — the dot is only a second cue.
 */

import { CircleAlert, CircleDot, LoaderCircle, Pin, ShieldAlert } from "lucide-react";
import { useReducedMotion } from "motion/react";
import { Button } from "@/components/motion/button";
import { cn } from "@/lib/utils";
import type { Overview, SessionRow } from "../api";
import { PanelEmpty } from "./shared";
import { usePanelStrings } from "./use-panel-strings";

export function ActivityPanel({ overview, currentId, onOpenSession }: {
  overview: Overview | null;
  currentId?: string;
  onOpenSession: (id: string) => void;
}) {
  const { t } = usePanelStrings();
  // A spinning icon is the one motion here; with reduced motion it stands still
  // and the word beside it carries the state.
  const reduce = useReducedMotion() ?? false;
  // Collect across all project groups and standalone tasks, deduplicated by id; the assistant has
  // its own fixed entry in the sidebar and stays out of this list.
  const all = new Map<string, SessionRow>();
  for (const project of overview?.projects ?? []) {
    for (const row of project.sessions) all.set(row.id, row);
  }
  for (const row of overview?.no_project.sessions ?? []) all.set(row.id, row);
  const rows = [...all.values()].filter(
    (row) => row.kind !== "assistant"
      && (row.busy || row.pinned || row.status === "approval" || row.status === "error"),
  );

  if (rows.length === 0) return <PanelEmpty>{t("activityEmpty")}</PanelEmpty>;

  return (
    <ul className="flex flex-col gap-1">
      {rows.map((row) => {
        const isApproval = row.status === "approval" || (row.pending_approvals ?? 0) > 0;
        const isRunning = !isApproval && (row.status === "running" || row.busy);
        const isError = !isApproval && !isRunning && row.status === "error";
        return (
          <li key={row.id}>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onOpenSession(row.id)}
              aria-current={row.id === currentId ? "true" : undefined}
              aria-label={`${t("openSession")}: ${row.title || t("noData")}`}
              className={cn(
                "h-8 w-full justify-start gap-2 rounded-md px-2 text-body",
                row.id === currentId && "bg-surface-active",
              )}
            >
              {isApproval ? (
                <ShieldAlert className="size-icon-s shrink-0 text-pen-orange" aria-hidden="true" />
              ) : isRunning ? (
                <LoaderCircle
                  className={cn("size-icon-s shrink-0 text-pen-blue", !reduce && "animate-spin")}
                  aria-hidden="true"
                />
              ) : isError ? (
                <CircleAlert className="size-icon-s shrink-0 text-pen-pink" aria-hidden="true" />
              ) : (
                <CircleDot className="size-icon-s shrink-0 text-tertiary" aria-hidden="true" />
              )}
              <span className="min-w-0 flex-1 truncate text-left">{row.title || t("noData")}</span>
              {row.pinned ? <Pin className="size-icon-xs shrink-0 text-tertiary" aria-hidden="true" /> : null}
              <span
                className={cn(
                  "shrink-0 text-caption",
                  isApproval ? "text-pen-orange" : isRunning ? "text-pen-blue" : isError ? "text-pen-pink" : "text-tertiary",
                )}
              >
                {isRunning ? t("working") : t("idle")}
              </span>
            </Button>
          </li>
        );
      })}
    </ul>
  );
}
