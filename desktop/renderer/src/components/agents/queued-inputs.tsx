"use client";

/**
 * The messages waiting for the running turn to end, shown above the composer. Each one can be
 * taken back until the turn that follows reads it.
 */

import { X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { TooltipButton } from "@/components/tooltip-button";
import { EASE_OUT } from "@/lib/ease";
import { cn } from "@/lib/utils";

export interface QueuedInput {
  id: string;
  text: string;
}

export function QueuedInputs({
  items,
  title,
  removeLabel,
  onRemove,
  className,
}: {
  items: QueuedInput[];
  /** The line above the rows; the count is already in it. */
  title: string;
  /** What the button on each row is called, and what it does. */
  removeLabel: string;
  onRemove: (id: string) => void;
  className?: string;
}) {
  const reduce = useReducedMotion() ?? false;
  if (items.length === 0) return null;
  return (
    <div
      data-testid="queued-strip"
      className={cn("rounded-2xl border border-border bg-background px-3 py-2", className)}
    >
      <p className="text-caption text-tertiary">{title}</p>
      <ul className="mt-1 flex flex-col">
        <AnimatePresence initial={false}>
          {items.map((item) => (
            <motion.li
              key={item.id}
              initial={reduce ? { opacity: 0 } : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduce ? { opacity: 0 } : { opacity: 0, y: -4, transition: { duration: 0.12, ease: EASE_OUT } }}
              transition={{ duration: 0.18, ease: EASE_OUT }}
              className="flex min-h-8 items-center gap-2"
            >
              <span className="min-w-0 flex-1 truncate text-caption text-foreground">{item.text}</span>
              <TooltipButton
                label={removeLabel}
                variant="ghost"
                size="icon"
                className="size-7 text-muted-foreground"
                data-testid="queued-remove"
                onClick={() => onRemove(item.id)}
              >
                <X className="size-icon-xs" aria-hidden="true" />
              </TooltipButton>
            </motion.li>
          ))}
        </AnimatePresence>
      </ul>
    </div>
  );
}
