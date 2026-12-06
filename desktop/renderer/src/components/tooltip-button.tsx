"use client";

/**
 * An icon-only control whose label is both its accessible name and its tooltip, so a pointer user
 * and a screen reader get the same words.
 *
 * Native `title` attributes are never used: they are slow to appear, unstyled, and unreachable
 * from the keyboard. `TooltipTrigger asChild` clones the button, so the button keeps its own
 * handlers and no wrapper element sits between the control and its layout.
 */

import type { ReactNode } from "react";
import { Button, type ButtonProps } from "@/components/motion/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  type TooltipSide,
} from "@/components/motion/tooltip";

export interface TooltipButtonProps extends Omit<ButtonProps, "aria-label"> {
  /** The accessible name and the tooltip's words. */
  label: string;
  /** Where the tooltip sits. Default: "bottom" */
  side?: TooltipSide;
  children: ReactNode;
}

export function TooltipButton({ label, side = "bottom", children, ...props }: TooltipButtonProps) {
  return (
    // `asLabel` makes the tooltip's words the button's accessible name, so a screen reader reads
    // them once; an `aria-label` on the button would be read again as its description.
    <Tooltip asLabel>
      <TooltipTrigger asChild>
        <Button {...props}>
          {children}
        </Button>
      </TooltipTrigger>
      {/* The label is words, not a control: it must never take a press meant for what lies under it. */}
      <TooltipContent side={side} interactive={false}>{label}</TooltipContent>
    </Tooltip>
  );
}
