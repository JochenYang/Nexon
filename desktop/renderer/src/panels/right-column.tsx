"use client";

/**
 * The right-hand column the panels live in, drawn as a card set into the window: a margin all
 * round, its own border and a soft shadow, so it reads as a panel beside the conversation rather
 * than as another column of the same page.
 *
 * Its width is the person's to set: the card's left edge is dragged, and what it comes to is kept
 * for the next start (see `lib/layout.ts`); a double click puts it back to the default. It stays
 * mounted while it is closed (width 0, inert) so a panel keeps what it loaded. Closing narrows the
 * outer box while the card inside keeps its width and is clipped, so nothing reflows on the way
 * out; the card fades as it goes.
 */

import { motion, useReducedMotion } from "motion/react";
import { useRef, type ReactNode } from "react";
import { PANEL_TRANSITION, REDUCED_TRANSITION, SIDEBAR_MORPH_TRANSITION } from "@/components/motion/animated-sidebar/motion";
import { ResizeHandle } from "@/components/motion/resize-handle";
import { useLayoutSize } from "@/lib/layout";
import { cn } from "@/lib/utils";

/** The width when nothing has been set: the width the card is drawn at. */
export const DEFAULT_PANEL_WIDTH = 22 * 16;
export const MIN_PANEL_WIDTH = 15 * 16;
/** The margin the card keeps from the window's edge and from the conversation. */
const CARD_MARGIN = 8;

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
      animate={{ width: open ? width + CARD_MARGIN : 0 }}
      transition={reduce ? { duration: 0 } : SIDEBAR_MORPH_TRANSITION}
      onAnimationComplete={() => { if (!open) onClosed?.(); }}
      data-testid="right-column"
      data-state={open ? "expanded" : "collapsed"}
      inert={!open}
      aria-hidden={!open}
      className={cn("relative shrink-0 overflow-hidden will-change-[width]", className)}
    >
      {/* The card's left edge sets the width: dragging it left makes the column wider, a double
          click puts it back. The handle is the 4px around the edge; its line shows on hover. */}
      {open ? (
        <div className="contents" onDoubleClick={() => setWidth(DEFAULT_PANEL_WIDTH)}>
          <ResizeHandle
            side="left"
            className="left-[6px] w-1"
            onDragStart={() => { widthAtDragStart.current = width; }}
            onDrag={(delta) => setWidth(limit(widthAtDragStart.current - delta))}
          />
        </div>
      ) : null}
      {/* The card is drawn at the column's own width, so a panel fills whatever the column is. */}
      <motion.div
        initial={false}
        animate={{ opacity: open ? 1 : 0, x: open ? 0 : 12 }}
        transition={reduce ? REDUCED_TRANSITION : PANEL_TRANSITION}
        style={{ width: width + CARD_MARGIN }}
        className="flex h-full min-w-0 flex-col p-2"
      >
        <div
          data-testid="right-card"
          className="flex h-full min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-background shadow-sm"
        >
          {children}
        </div>
      </motion.div>
    </motion.aside>
  );
}
