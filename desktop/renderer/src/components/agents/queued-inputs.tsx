"use client";

/**
 * The messages waiting for the running turn to end, shown above the composer. Each one can be
 * taken back until the turn that follows reads it, sent into the running turn now, or put in
 * another place in the queue.
 *
 * The order is dragged the way the model list is: the row itself lifts and follows the pointer
 * while the rows it passes make room, so the dragged element is never taken out of the document
 * and no browser drag is involved. The grip marks the row and is its keyboard handle.
 */

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { ArrowUp, GripVertical, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/motion/tooltip";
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
  sendNowLabel,
  dragLabel,
  note,
  onRemove,
  onReorder,
  onPromote,
  className,
}: {
  items: QueuedInput[];
  /** The line above the rows; the count is already in it. */
  title: string;
  /** What the button on each row is called, and what it does. */
  removeLabel: string;
  /** The same, for the button that sends one row into the running turn now. */
  sendNowLabel: string;
  /** The grip's name: its tooltip, and its accessible name while a row is being dragged. */
  dragLabel: string;
  /** What the last action on the queue could not do, shown under the rows until the queue changes. */
  note?: string | null;
  onRemove: (id: string) => void;
  /** The queue in the order the person put it; the service refuses a list that is not the queue. */
  onReorder: (ids: string[]) => void;
  onPromote: (id: string) => void;
  className?: string;
}) {
  const reduce = useReducedMotion() ?? false;
  /**
   * The row being dragged: the index it started at, the index it would land at, and how far the
   * pointer has moved it. The queue keeps its saved order while this is set — the rows are moved
   * with transforms, so the dragged element is never taken out of the document mid-drag.
   */
  const [drag, setDrag] = useState<{ from: number; to: number; dy: number } | null>(null);
  /** The same, for the pointer handlers that end the drag and need what the last move left. */
  const dragRef = useRef<{ from: number; to: number; dy: number } | null>(null);
  /** Where each row stood when the drag began: its top and its height, by index. */
  const boxes = useRef<{ top: number; height: number }[]>([]);
  const listRef = useRef<HTMLUListElement | null>(null);
  /** The rows as they are now, for the handlers that end a drag after the queue has changed. */
  const itemsRef = useRef(items);
  itemsRef.current = items;
  /** Ends a drag in progress without committing it; called when the strip goes away mid-drag. */
  const abortDrag = useRef<(() => void) | null>(null);
  const setDragState = (next: { from: number; to: number; dy: number } | null) => {
    dragRef.current = next;
    setDrag(next);
  };
  useEffect(() => () => { abortDrag.current?.(); }, []);

  // While a row is dragged the pointer keeps the grabbing cursor wherever it goes, and nothing
  // can be selected under it. A browser drag is not involved at all: it draws a "no drop" cursor
  // over everything that does not accept a drop, and nothing here should refuse the pointer.
  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    const body = document.body.style;
    const cursor = body.cursor;
    const select = body.userSelect;
    body.cursor = "grabbing";
    body.userSelect = "none";
    return () => {
      body.cursor = cursor;
      body.userSelect = select;
    };
  }, [dragging]);

  if (items.length === 0) return null;

  /**
   * Press on a row and move: the row itself lifts and follows the pointer, and the rows it passes
   * make room. A press on one of the row's own buttons is left to that button, and a press that
   * never moves is a click. The handlers live on the window so the row may be re-rendered, moved
   * by a transform or scrolled without the drag losing the pointer.
   */
  const startRowDrag = (index: number) => (event: ReactPointerEvent<HTMLLIElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement;
    if (target.closest("button, a, input, textarea, select, [data-no-drag]")) return;
    const row = event.currentTarget;
    const startIds = items.map((item) => item.id);
    const startY = event.clientY;
    let started = false;
    const move = (ev: PointerEvent) => {
      const dy = ev.clientY - startY;
      if (!started) {
        if (Math.abs(dy) < 4) return;
        const list = listRef.current;
        if (!list) return;
        boxes.current = Array.from(list.querySelectorAll<HTMLLIElement>(":scope > li")).map((li) => {
          const box = li.getBoundingClientRect();
          return { top: box.top, height: box.height };
        });
        started = true;
        // The row keeps the pointer for the whole drag, so a release outside the window still
        // ends it here instead of leaving the drag and its listeners behind.
        try { row.setPointerCapture(ev.pointerId); } catch { /* the pointer is already gone */ }
        setDragState({ from: index, to: index, dy });
        return;
      }
      const current = dragRef.current;
      if (!current) return;
      // Where the dragged row's middle is decides where it would land: a row is passed once its
      // middle is behind the pointer, so the rows do not trade places under it over and over.
      const rows = boxes.current;
      const middle = rows[current.from].top + rows[current.from].height / 2 + dy;
      let to = 0;
      for (let at = 0; at < rows.length; at += 1) if (middle >= rows[at].top) to = at;
      setDragState({ from: current.from, to, dy });
    };
    // Escape ends the drag and nothing else: whatever is behind the strip must not close on the
    // same key, on the way down or on the way up.
    const swallowEscapeKeyup = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      window.removeEventListener("keyup", swallowEscapeKeyup, true);
    };
    const finish = (commit: boolean) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("keyup", swallowEscapeKeyup, true);
      window.removeEventListener("blur", cancel);
      abortDrag.current = null;
      const current = dragRef.current;
      setDragState(null);
      if (!commit || !current || current.from === current.to) return;
      // The queue is read as it is now, not as it was when the drag began: a running turn that
      // consumed a queued message mid-drag leaves the old positions pointing at rows that are gone,
      // and an order built from them would name a message the service no longer has. A drop on a
      // queue that changed is not applied, and the rows go back to the service's own order.
      const order = itemsRef.current.map((item) => item.id);
      if (order.length !== startIds.length || order.some((id, at) => id !== startIds[at])) return;
      const [moved] = order.splice(current.from, 1);
      if (moved === undefined) return;
      order.splice(current.to, 0, moved);
      onReorder(order);
    };
    const up = () => finish(true);
    const cancel = () => finish(false);
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      finish(false);
      window.addEventListener("keyup", swallowEscapeKeyup, true);
    };
    abortDrag.current = () => finish(false);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key, true);
    // The pointer can leave for another application without a release reaching this window.
    window.addEventListener("blur", cancel);
  };
  /** How far a row is moved out of its place while one is dragged. */
  const rowShift = (index: number): number => {
    if (!drag) return 0;
    if (index === drag.from) return drag.dy;
    const height = boxes.current[drag.from]?.height ?? 0;
    if (drag.from < drag.to && index > drag.from && index <= drag.to) return -height;
    if (drag.to < drag.from && index >= drag.to && index < drag.from) return height;
    return 0;
  };
  /** The arrow keys on a grip move its row one place, the same change a drag makes. */
  const moveBy = (index: number, step: number) => {
    const to = index + step;
    if (to < 0 || to >= items.length) return;
    const order = items.map((item) => item.id);
    const [moved] = order.splice(index, 1);
    order.splice(to, 0, moved);
    onReorder(order);
  };

  return (
    <div
      data-testid="queued-strip"
      className={cn("rounded-2xl border border-border bg-background px-3 py-2", className)}
    >
      <p className="text-caption text-tertiary">{title}</p>
      <ul ref={listRef} className="mt-1 flex flex-col">
        <AnimatePresence initial={false}>
          {items.map((item, index) => {
            const lifted = drag?.from === index;
            const handle = (
              <span
                role="button"
                tabIndex={0}
                // While the tooltip is there it names the handle; during a drag, when it is not,
                // the handle keeps a name of its own.
                aria-label={drag === null ? undefined : dragLabel}
                data-testid="queued-drag"
                className={cn(
                  "grid size-6 shrink-0 cursor-grab place-items-center rounded-full text-tertiary active:cursor-grabbing",
                  drag === null && "hover:bg-muted/60 hover:text-foreground",
                )}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                  event.preventDefault();
                  moveBy(index, event.key === "ArrowUp" ? -1 : 1);
                }}
              >
                <GripVertical className="size-icon-xs" aria-hidden="true" />
              </span>
            );
            return (
              <motion.li
                key={item.id}
                layout={!reduce && drag === null}
                initial={reduce ? { opacity: 0 } : { opacity: 0, y: 6 }}
                // The row being dragged follows the pointer at once; the others slide aside.
                animate={{ opacity: 1, y: drag ? rowShift(index) : 0 }}
                exit={reduce ? { opacity: 0 } : { opacity: 0, y: -4, transition: { duration: 0.12, ease: EASE_OUT } }}
                transition={lifted ? { duration: 0 } : { duration: 0.18, ease: EASE_OUT }}
                data-queued-id={item.id}
                className={cn(
                  // A row is dragged by pressing on it, so its text must not turn into a selection
                  // that follows the pointer instead.
                  "flex min-h-8 select-none items-center gap-2",
                  // The whole row is the drag source; its own buttons keep their clicks.
                  lifted ? "relative z-10 cursor-grabbing rounded-lg bg-background shadow-elevation-high" : "cursor-grab",
                )}
                onPointerDown={startRowDrag(index)}
              >
                {/* The grip is the handle for the keyboard: the arrow keys move the row. The
                    pointer drags the row itself, which the grip only marks. The tooltip's wrapper
                    stays mounted for the whole drag, and only its label is left out while the
                    rows move under the pointer. */}
                <Tooltip asLabel>
                  <TooltipTrigger asChild>{handle}</TooltipTrigger>
                  {drag === null ? <TooltipContent side="bottom" interactive={false}>{dragLabel}</TooltipContent> : null}
                </Tooltip>
                <span className="min-w-0 flex-1 truncate text-caption text-foreground">{item.text}</span>
                <TooltipButton
                  label={sendNowLabel}
                  variant="ghost"
                  size="icon"
                  className="size-7 text-muted-foreground"
                  data-testid="queued-send-now"
                  onClick={() => onPromote(item.id)}
                >
                  <ArrowUp className="size-icon-xs" aria-hidden="true" />
                </TooltipButton>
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
            );
          })}
        </AnimatePresence>
      </ul>
      {note ? (
        <p className="mt-1 text-caption text-destructive" data-testid="queued-note">{note}</p>
      ) : null}
    </div>
  );
}
