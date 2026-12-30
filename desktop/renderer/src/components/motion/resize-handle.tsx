"use client";

import { useCallback, useEffect, useRef, type KeyboardEvent, type PointerEvent } from "react";
import { cn } from "@/lib/utils";

export interface ResizeHandleProps {
  /** Which edge of its region the handle lies on: the side it is dragged along. */
  side: "top" | "right" | "left";
  /**
   * How far the pointer has moved since the drag began, in pixels. For a vertical edge it is the
   * distance to the right; for the top edge, the distance downwards. The region decides what that
   * means for its size (an edge on the right grows when the pointer moves right; one on the left
   * grows when it moves left).
   */
  onDrag: (delta: number) => void;
  /** Called when the drag begins, so the region can note the size it starts from. */
  onDragStart?: () => void;
  /** Called once the drag is over, for a region that saves its size only then. */
  onDragEnd?: () => void;
  /** Called on double-click, e.g. to reset a custom size back to auto. */
  onDoubleClick?: () => void;
  /**
   * Keyboard resize step, in the same delta convention as `onDrag` (positive = moved right/down).
   * When given, the handle is focusable and Arrow keys adjust the size.
   */
  onStep?: (delta: number) => void;
  /** Accessible name for the handle when it can be focused. */
  label?: string;
  className?: string;
}

/**
 * The edge of a region that a pointer drags to resize it: a thin strip that is easy to find
 * without being in the way. It reports how far the pointer has moved since the press, and the
 * region decides what that means for its size.
 *
 * The pointer is captured for the drag, so moving fast past the edge still follows it, and the
 * page does not select text while the drag lasts. The cursor the drag shows is the edge's own.
 */
export function ResizeHandle({ side, onDrag, onDragStart, onDragEnd, onDoubleClick, onStep, label, className }: ResizeHandleProps) {
  // The pointer's position when the drag began, or null when there is no drag.
  const start = useRef<number | null>(null);
  // The drag handlers read the latest callbacks without re-binding, so a region that re-renders on
  // every frame does not detach and reattach its listeners.
  const latest = useRef({ onDrag, onDragStart, onDragEnd, onStep });
  useEffect(() => { latest.current = { onDrag, onDragStart, onDragEnd, onStep }; }, [onDrag, onDragStart, onDragEnd, onStep]);

  const vertical = side !== "top";
  const axis = vertical ? "clientX" : "clientY";
  const cursor = vertical ? "cursor-col-resize" : "cursor-row-resize";

  const down = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    start.current = event[axis];
    latest.current.onDragStart?.();
    event.currentTarget.setPointerCapture(event.pointerId);
    // The cursor stays the edge's own for the whole drag, even away from the handle, and text is
    // not selected under it.
    document.documentElement.classList.add(cursor, "select-none");
  }, [axis, cursor]);

  const move = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (start.current === null) return;
    latest.current.onDrag(event[axis] - start.current);
  }, [axis]);

  // The drag ends on whichever comes first: the pointer's release, the capture being taken away
  // (the handle moves with the edge it drags, and a pointer that is no longer over it may be
  // released elsewhere), or the window losing the focus. A drag left open would keep the page
  // without text selection and the next press would be measured from a stale start.
  const end = useCallback(() => {
    if (start.current === null) return;
    start.current = null;
    document.documentElement.classList.remove("cursor-col-resize", "cursor-row-resize", "select-none");
    latest.current.onDragEnd?.();
  }, []);

  const up = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (start.current === null) return;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // The pointer may already have been released; the drag is over either way.
    }
    end();
  }, [end]);

  useEffect(() => {
    // A release anywhere ends the drag: the capture may already be gone when the pointer lifts.
    const cancel = () => end();
    window.addEventListener("pointerup", cancel);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("pointerup", cancel);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
      // The handle can leave while a drag is in progress (the dock it belongs to is closed by a
      // shortcut): the page must not be left without text selection or with the drag's cursor.
      document.documentElement.classList.remove("cursor-col-resize", "cursor-row-resize", "select-none");
    };
  }, [end]);

  const keyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    const step = latest.current.onStep;
    if (!step) return;
    const size = 16;
    if (vertical && event.key === "ArrowRight") { event.preventDefault(); step(size); }
    else if (vertical && event.key === "ArrowLeft") { event.preventDefault(); step(-size); }
    else if (!vertical && event.key === "ArrowDown") { event.preventDefault(); step(size); }
    else if (!vertical && event.key === "ArrowUp") { event.preventDefault(); step(-size); }
  }, [vertical]);

  return (
    <div
      role="separator"
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-label={label}
      tabIndex={onStep ? 0 : undefined}
      data-testid={`resize-${side}`}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onDoubleClick={onDoubleClick}
      onKeyDown={keyDown}
      className={cn(
        "group/resize absolute z-10 touch-none outline-none focus-visible:bg-border",
        "group-hover/resize:bg-border",
        side === "top" && "inset-x-0 top-0 h-2 cursor-row-resize",
        side === "right" && "inset-y-0 right-0 w-1.5 cursor-col-resize",
        side === "left" && "inset-y-0 left-0 w-1.5 cursor-col-resize",
        className,
      )}
    >
      {/* The line that shows where the edge is; it appears while the pointer is on it. */}
      <span
        aria-hidden="true"
        className={cn(
          "absolute bg-transparent transition-colors group-hover/resize:bg-border",
          side === "top" && "inset-x-0 top-0 h-px",
          vertical && "inset-y-0 w-px",
          side === "right" && "right-0",
          side === "left" && "left-0",
        )}
      />
    </div>
  );
}
