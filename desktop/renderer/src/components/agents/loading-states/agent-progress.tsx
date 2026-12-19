"use client";
// beui.dev/components/agents/loading-states/agent-progress

import { useEffect, useState } from "react";
import { useLocale, useMessages } from "@/lib/i18n";
import {
  TEXT_SHIMMER_CLASS_NAME,
  TEXT_SHIMMER_KEYFRAMES,
  textShimmerStyle,
} from "@/lib/text-shimmer";
import { cn } from "@/lib/utils";
import { type LoadingStatesMessages, loadingStatesMessages } from "./messages";

const GRID_CELLS = [
  { id: "top-left", delay: 0 },
  { id: "top-center", delay: 0.14 },
  { id: "top-right", delay: 0.28 },
  { id: "middle-left", delay: 0.42 },
  { id: "middle-center", delay: 0.56 },
  { id: "middle-right", delay: 0.7 },
  { id: "bottom-left", delay: 0.84 },
  { id: "bottom-center", delay: 0.98 },
  { id: "bottom-right", delay: 1.12 },
];

// Nexon: nine CSS-keyframe cells instead of nine JS-driven motion loops. Only opacity and transform
// animate, so the grid runs on the compositor and never wakes the main thread while a turn waits
// for the model. The reduced-motion rule travels with the component, like text-shimmer's, because
// a consumer may import these styles without the app's global reset.
const PROGRESS_KEYFRAMES =
  "@keyframes beui-agent-progress{0%,100%{opacity:.28;transform:scale(.72)}50%{opacity:1;transform:scale(1)}}"
  + "@media (prefers-reduced-motion: reduce){.beui-agent-progress-cell{animation:none !important;opacity:.55}}";

export interface AgentProgressProps {
  /** Verb describing the agent's current activity. */
  label?: string;
  /** Controlled elapsed time in seconds. */
  elapsedSeconds?: number;
  /** Starting time for the internal timer, in seconds. */
  initialSeconds?: number;
  /** Whether the internal timer should advance. Ignored when elapsedSeconds is provided. */
  running?: boolean;
  /**
   * Nexon: the elapsed time as the app words it. Every length of time in a conversation is
   * written by the same function, so the line beside a thought reads the same as the thought.
   */
  elapsedText?: string;
  /** Override any built-in string. `{label}` fills `inProgress`. */
  labels?: Partial<LoadingStatesMessages>;
  /** Classes merged onto the root element. */
  className?: string;
}

function formatElapsed(totalSeconds: number, locale?: string) {
  const safeSeconds = Math.max(0, totalSeconds);
  const minutes = Math.floor(safeSeconds / 60);
  const remainder = safeSeconds % 60;

  // Without a locale keep the exact English text so server and client match.
  if (!locale) {
    const seconds = remainder.toFixed(1);
    return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
  }

  const seconds = new Intl.NumberFormat(locale, {
    style: "unit",
    unit: "second",
    unitDisplay: "narrow",
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(remainder);
  if (minutes === 0) return seconds;
  const minuteText = new Intl.NumberFormat(locale, {
    style: "unit",
    unit: "minute",
    unitDisplay: "narrow",
  }).format(minutes);
  return `${minuteText} ${seconds}`;
}

export function AgentProgress({
  label: labelProp,
  elapsedSeconds,
  elapsedText,
  initialSeconds = 0,
  running = true,
  labels,
  className,
}: AgentProgressProps) {
  const t = useMessages("loadingStates", loadingStatesMessages, labels);
  const { locale } = useLocale();
  const label = labelProp ?? t("churning");
  const [internalSeconds, setInternalSeconds] = useState(initialSeconds);

  useEffect(() => {
    if (elapsedSeconds !== undefined || !running) return;

    const startedAt = performance.now() - initialSeconds * 1000;
    const timer = window.setInterval(() => {
      setInternalSeconds((performance.now() - startedAt) / 1000);
    }, 100);

    return () => window.clearInterval(timer);
  }, [elapsedSeconds, initialSeconds, running]);

  const elapsed = elapsedSeconds ?? internalSeconds;

  return (
    <>
      <style>{PROGRESS_KEYFRAMES}{TEXT_SHIMMER_KEYFRAMES}</style>
      <span
        role="status"
        aria-label={t("inProgress", { label })}
        className={cn(
          "inline-flex items-center gap-3 font-mono text-sm text-muted-foreground",
          className,
        )}
      >
        <span
          aria-hidden="true"
          className="grid size-5 shrink-0 grid-cols-3 gap-[2px]"
        >
          {GRID_CELLS.map(({ id, delay }) => (
            <span
              key={id}
              className="beui-agent-progress-cell rounded-[1px] bg-current"
              style={{ animation: `beui-agent-progress 1.55s cubic-bezier(0.77, 0, 0.175, 1) ${delay}s infinite both` }}
            />
          ))}
        </span>
        <span
          className={cn("font-sans font-medium", TEXT_SHIMMER_CLASS_NAME)}
          style={textShimmerStyle(2, label.length * 2)}
        >
          {label}
        </span>
        <span
          aria-hidden="true"
          className="tabular-nums text-muted-foreground/70"
        >
          {elapsedText ?? formatElapsed(elapsed, locale)}
        </span>
      </span>
    </>
  );
}
