"use client";

/**
 * The right-hand column the panels live in, with the motion the left sidebar already has: the
 * content slides in from the edge, so both columns open and close the same way.
 *
 * Its width is the person's to set: the edge on the left is dragged, and what it comes to is kept
 * for the next start (see `lib/layout.ts`). It stays mounted while it is closed (width 0, inert) so
 * a panel keeps what it loaded; `PanelShell` inside brings its own border and surface.
 */

import { motion, useReducedMotion } from "motion/react";
import { useRef, type ReactNode } from "react";
import { PANEL_TRANSITION, REDUCED_TRANSITION, SIDEBAR_MORPH_TRANSITION } from "@/components/motion/animated-sidebar/motion";
import { ResizeHandle } from "@/components/motion/resize-handle";
import { useLayoutSize } from "@/lib/layout";
import { cn } from "@/lib/utils";

/** The width when nothing has been set: the width `PanelShell` is drawn at. */
export const DEFAULT_PANEL_WIDTH = 20 * 16;
export const MIN_PANEL_WIDTH = 14 * 16;

export interface RightColumnProps {
  open: boolean;
  children: ReactNode;
  className?: string;
  /** Called once the closing animation has finished, so the app can drop what the column shows. */
  onClosed?: () => void;
}

export function RightColumn({ open, children, className, onClosed }: RightColumnProps) {
  const reduce = useReducedMotion() ?? false;
  const [width, setWidth] = useLayoutSize("panelWidth", DEFAULT_PANEL_WIDTH);
  // The width when the drag began, so every frame is measured from the same starting point.
  const widthAtDragStart = useRef(width);
  // The conversation keeps at least half the window, whatever the panel is dragged to.
  const limit = (next: number) => Math.round(Math.min(Math.max(MIN_PANEL_WIDTH, next), Math.max(MIN_PANEL_WIDTH, window.innerWidth / 2)));
  return (
    <motion.aside
      initial={false}
      animate={{ width: open ? width : 0 }}
      transition={reduce ? { duration: 0 } : SIDEBAR_MORPH_TRANSITION}
      onAnimationComplete={() => { if (!open) onClosed?.(); }}
      data-testid="right-column"
      data-state={open ? "expanded" : "collapsed"}
      inert={!open}
      aria-hidden={!open}
      className={cn("relative shrink-0 overflow-hidden will-change-[width]", className)}
    >
      {/* The edge that sets the width: dragging it left makes the column wider. */}
      {open ? (
        <ResizeHandle
          side="left"
          onDragStart={() => { widthAtDragStart.current = width; }}
          onDrag={(delta) => setWidth(limit(widthAtDragStart.current - delta))}
        />
      ) : null}
      {/* The content is drawn at the column's own width, so a panel fills whatever the column is. */}
      <motion.div
        initial={false}
        animate={{ opacity: open ? 1 : 0, x: open ? "0%" : "100%" }}
        transition={reduce ? REDUCED_TRANSITION : PANEL_TRANSITION}
        style={{ width }}
        className="flex h-full min-w-0 flex-col"
      >
        {children}
      </motion.div>
    </motion.aside>
  );
}
