"use client";

/**
 * The conversation's goal, shown above the composer like the plan strip: what is being worked
 * toward, how much of each cap it has used, and the person's own controls over it. Pausing and
 * resuming sit here because they are the person's call about the goal, not the model's.
 */

import { useState } from "react";
import { Flag, Pause, Play, SlidersHorizontal, X } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/motion/tooltip";
import { TooltipButton } from "@/components/tooltip-button";
import { Button } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import { cn } from "@/lib/utils";

export interface GoalBarGoal {
  objective: string;
  status: "active" | "paused" | "complete" | "blocked";
  /** What must be true for the objective to count as done, when the goal states it. */
  rubric?: string;
  /** Usage against each stated cap, already worded for the page. */
  usage: string[];
  /** The caps as text, for the editor; an empty string means the cap is not set. */
  limits?: { seconds: string; tokens: string; requests: string };
}

export interface GoalBarBudgetLabels {
  /** The button that opens the caps. */
  adjust: string;
  seconds: string;
  tokens: string;
  requests: string;
  save: string;
  /** Why the caps are here at all: only the person may change them. */
  hint: string;
}

/** One cap field: a positive whole number, or empty for no cap. */
function parseCap(text: string): number | null | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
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
  stoppedLabel,
  budgetLabels,
  onBudget,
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
  /** Why the last turn stopped for the budget, when it did. */
  stoppedLabel?: string;
  /** The caps' editor; absent when the page offers no way to change them. */
  budgetLabels?: GoalBarBudgetLabels;
  onBudget?: (limits: { seconds: number | null; tokens: number | null; requests: number | null }) => void;
}) {
  const paused = goal.status === "paused";
  const [expanded, setExpanded] = useState(false);
  const [budgetOpen, setBudgetOpen] = useState(false);
  const [caps, setCaps] = useState({ seconds: "", tokens: "", requests: "" });
  const openBudget = () => {
    setCaps(goal.limits ?? { seconds: "", tokens: "", requests: "" });
    setBudgetOpen((open) => !open);
  };
  const parsed = { seconds: parseCap(caps.seconds), tokens: parseCap(caps.tokens), requests: parseCap(caps.requests) };
  const capsValid = parsed.seconds !== undefined && parsed.tokens !== undefined && parsed.requests !== undefined;
  return (
    <div className="w-full">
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
            {stoppedLabel ? (
              <div data-testid="goal-stopped" className="truncate text-xs text-pen-pink">{stoppedLabel}</div>
            ) : null}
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
      {budgetLabels && onBudget ? (
        <TooltipButton label={budgetLabels.adjust} onClick={openBudget} className="shrink-0">
          <SlidersHorizontal className="size-4" aria-hidden />
        </TooltipButton>
      ) : null}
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
    {budgetLabels && onBudget && budgetOpen ? (
      <div
        data-testid="goal-budget"
        className="mt-1 flex w-full flex-wrap items-end gap-2 rounded-xl border border-border bg-card px-3 py-2 text-xs"
      >
        {(["seconds", "tokens", "requests"] as const).map((key) => (
          <label key={key} className="flex flex-col gap-1">
            <span className="text-muted-foreground">{budgetLabels[key]}</span>
            <Input
              value={caps[key]}
              inputMode="numeric"
              aria-label={budgetLabels[key]}
              data-testid={`goal-budget-${key}`}
              className="w-28"
              onChange={(value) => setCaps((current) => ({ ...current, [key]: value }))}
            />
          </label>
        ))}
        <Button
          size="sm"
          disabled={!capsValid}
          data-testid="goal-budget-save"
          onClick={() => {
            if (!capsValid) return;
            onBudget({ seconds: parsed.seconds ?? null, tokens: parsed.tokens ?? null, requests: parsed.requests ?? null });
            setBudgetOpen(false);
          }}
        >
          {budgetLabels.save}
        </Button>
        <span className="flex-1 text-muted-foreground">{budgetLabels.hint}</span>
      </div>
    ) : null}
    </div>
  );
}
