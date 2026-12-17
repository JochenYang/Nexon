"use client";

/**
 * Where the terminal lives: a dock at the bottom of the session page, opened and closed with the
 * same spring the sidebars use. It stays mounted while it is closed, because a terminal that
 * unmounts closes every pty it owns.
 *
 * Its height is the person's to set: the edge on top is dragged, and what it comes to is kept for
 * the next start (see `lib/layout.ts`). The dock is open while it is dragged, so the height it is
 * animated to is simply the new one; the spring follows the pointer closely enough that the edge
 * stays under it.
 */

import { motion, useReducedMotion } from "motion/react";
import { useRef } from "react";
import { SIDEBAR_MORPH_TRANSITION } from "@/components/motion/animated-sidebar/motion";
import { ResizeHandle } from "@/components/motion/resize-handle";
import { useLayoutSize } from "@/lib/layout";
import { TerminalPanel } from "./terminal-panel";
import { usePanelStrings } from "./use-panel-strings";

/** The dock's height when nothing has been set: the same as before the edge became draggable. */
export const DEFAULT_DOCK_HEIGHT = 18 * 16;
/** The smallest dock that still shows a shell: its header and two rows. */
export const MIN_DOCK_HEIGHT = 96;

export interface TerminalDockProps {
  open: boolean;
  sessionId: string;
  cwd: string;
  /** The terminal face chosen in Appearance. */
  font?: string;
  /** Hides the dock; the shells keep running. */
  onClose: () => void;
}

/** The height a drag asks for, kept within what the window can show. */
export function clampDock(height: number, viewport: number): number {
  // The thread above keeps at least 240 px, so there is always a conversation to read.
  const max = Math.max(MIN_DOCK_HEIGHT, viewport - 240);
  return Math.round(Math.min(max, Math.max(MIN_DOCK_HEIGHT, height)));
}

export function TerminalDock({ open, sessionId, cwd, font, onClose }: TerminalDockProps) {
  const { t } = usePanelStrings();
  const reduce = useReducedMotion() ?? false;
  const [height, setHeight] = useLayoutSize("terminalHeight", DEFAULT_DOCK_HEIGHT);
  // The height when the drag began: every frame is measured from it, not from the previous frame,
  // so rounding never drifts and a drag that returns to its start restores the exact height.
  const heightAtDragStart = useRef(height);
  return (
    <motion.section
      initial={false}
      animate={{ height: open ? height : 0 }}
      transition={reduce ? { duration: 0 } : SIDEBAR_MORPH_TRANSITION}
      data-testid="terminal-dock"
      data-state={open ? "expanded" : "collapsed"}
      aria-label={t("terminal")}
      inert={!open}
      aria-hidden={!open}
      // The terminal is a place to copy from too: its selection is the shell's own.
      className="relative shrink-0 select-text overflow-hidden border-t border-border bg-sidebar"
    >
      {/* The edge that sets the height: dragging it up makes the dock taller. */}
      {open ? (
        <ResizeHandle
          side="top"
          onDragStart={() => { heightAtDragStart.current = height; }}
          onDrag={(delta) => setHeight(clampDock(heightAtDragStart.current - delta, window.innerHeight))}
        />
      ) : null}
      <div className="flex h-full min-h-0 flex-col">
        <TerminalPanel sessionId={sessionId} cwd={cwd} open={open} onClose={onClose} font={font} />
      </div>
    </motion.section>
  );
}
