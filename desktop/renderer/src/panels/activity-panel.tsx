"use client";

/**
 * The Activity panel: the sessions that are busy or pinned, so the one that
 * needs attention is one click away. Every row says in words whether it is
 * running — the dot is only a second cue.
 */

import { CircleDot, LoaderCircle, Pin } from "lucide-react";
import { useReducedMotion } from "motion/react";
import { Button } from "@/components/motion/button";
import { cn } from "@/lib/utils";
import type { Overview } from "../api";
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
  // The assistant has its own entry in the sidebar; it is not one of the conversations this panel
  // lists, however busy it is.
  const rows = (overview?.sessions ?? []).filter((row) => (row.busy || row.pinned) && row.kind !== "assistant");

  if (rows.length === 0) return <PanelEmpty>{t("activityEmpty")}</PanelEmpty>;

  return (
    <ul className="flex flex-col gap-1">
      {rows.map((row) => (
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
            {row.busy ? (
              <LoaderCircle
                className={cn("size-icon-s shrink-0 text-pen-blue", !reduce && "animate-spin")}
                aria-hidden="true"
              />
            ) : (
              <CircleDot className="size-icon-s shrink-0 text-tertiary" aria-hidden="true" />
            )}
            <span className="min-w-0 flex-1 truncate text-left">{row.title || t("noData")}</span>
            {row.pinned ? <Pin className="size-icon-xs shrink-0 text-tertiary" aria-hidden="true" /> : null}
            <span className={cn("shrink-0 text-caption", row.busy ? "text-pen-blue" : "text-tertiary")}>
              {row.busy ? t("working") : t("idle")}
            </span>
          </Button>
        </li>
      ))}
    </ul>
  );
}
