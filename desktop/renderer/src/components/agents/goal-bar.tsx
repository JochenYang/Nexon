"use client";

/**
 * The conversation's goal, shown above the composer like the plan strip: what is being worked
 * toward, how much of each cap it has used, and the person's own controls over it. Pausing and
 * resuming sit here because they are the person's call about the goal, not the model's.
 */

import { useState } from "react";
import { Flag, Pause, Play, X } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/motion/tooltip";
import { TooltipButton } from "@/components/tooltip-button";
import { cn } from "@/lib/utils";

export interface GoalBarGoal {
  objective: string;
  status: "active" | "paused" | "complete" | "blocked";
  /** What must be true for the goal to count as done, when the goal states it. */
  rubric?: string;
  /** Usage against each stated cap, already worded for the page. */
  usage: string[];
}

export function GoalBar({
  goal,
  title,
  criteriaLabel,
  statusLabel,
  pauseLabel,
  resumeLabel,
  clearLabel,
  onAction,
}: {
  goal: GoalBarGoal;
  /** The word for the goal itself, above the objective. */
  title: string;
  /** The label before the goal's success criteria when expanded. */
  criteriaLabel: string;
  /** How the goal's status reads, in the page's words. */
  statusLabel: string;
  pauseLabel: string;
  resumeLabel: string;
  clearLabel: string;
  onAction: (action: "pause" | "resume" | "clear") => void;
}) {
  const paused = goal.status === "paused";
  const [expanded, setExpanded] = useState(false);
  return (
    <div
      data-testid="goal-bar"
      className={cn(
        "flex w-full items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 text-sm shadow-sm",
        paused && "opacity-70",
      )}
    >
      <Flag className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={() => setExpanded((open) => !open)}
            aria-expanded={expanded}
            className="min-w-0 flex-1 text-left outline-none"
          >
            <div className={cn("flex gap-2", expanded ? "items-start" : "items-baseline")}>
              <span className="shrink-0 text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</span>
              <span className={cn("font-medium", expanded ? "whitespace-pre-wrap break-words" : "truncate")}>{goal.objective}</span>
            </div>
            <div className="truncate text-xs text-muted-foreground">
              {statusLabel}
              {goal.usage.length > 0 ? ` · ${goal.usage.join(" · ")}` : ""}
            </div>
            {expanded && goal.rubric ? (
              <div className="mt-1 whitespace-pre-wrap break-words text-xs text-muted-foreground">
                <span className="font-medium text-foreground">{criteriaLabel}: </span>
                {goal.rubric}
              </div>
            ) : null}
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" interactive={false}>
          <span className="max-w-xs whitespace-pre-wrap break-words">
            {goal.rubric ? `${goal.objective}\n\n${criteriaLabel}: ${goal.rubric}` : goal.objective}
          </span>
        </TooltipContent>
      </Tooltip>
      {goal.status === "active" ? (
        <TooltipButton label={pauseLabel} onClick={() => onAction("pause")} className="shrink-0">
          <Pause className="size-4" aria-hidden />
        </TooltipButton>
      ) : goal.status === "paused" ? (
        <TooltipButton label={resumeLabel} onClick={() => onAction("resume")} className="shrink-0">
          <Play className="size-4" aria-hidden />
        </TooltipButton>
      ) : null}
      <TooltipButton label={clearLabel} onClick={() => onAction("clear")} className="shrink-0">
        <X className="size-4" aria-hidden />
      </TooltipButton>
    </div>
  );
}
