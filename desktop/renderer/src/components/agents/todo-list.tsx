"use client";
// beui.dev/components/agents/chat-app

import { ChevronRight, ListTodo, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { type ReactNode, useEffect, useId, useLayoutEffect, useRef } from "react";
import { ClipResizeFrame } from "@/components/agents/clip-resize-frame";
import { TooltipButton } from "@/components/tooltip-button";
import { ActionSwapRollText } from "@/components/motion/action-swap-roll";
import {
  EASE_OUT,
  SPRING_LAYOUT,
  SPRING_SWAP,
} from "@/lib/ease";
import { useStatusOpen } from "@/lib/hooks/use-status-open";
import { formatNumber, useLocale, useMessages } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export type TodoItemStatus =
  | "pending"
  | "in-progress"
  | "completed"
  | "cancelled";

export interface TodoItem {
  /** Unique key for the row. */
  id: string;
  /** Task text; struck through when completed. */
  title: ReactNode;
  /** Task state; sets the icon and text tone. Default: "pending" */
  status?: TodoItemStatus;
  /** Ring fill from 0 to 100 while in progress; unset spins a partial ring. */
  progress?: number;
  /** Muted text at the end of the row, such as a time or count. */
  detail?: ReactNode;
}

/** English defaults. Override per instance with `labels`, or app-wide with `LocaleProvider`. */
export const todoListMessages = {
  title: "To-dos",
  label: "Agent task list",
  progress: "{completed} of {total} tasks completed",
  empty: "No tasks yet",
  pending: "Pending",
  inProgress: "In progress",
  completed: "Completed",
  cancelled: "Cancelled",
  dismiss: "Dismiss list",
  markComplete: "Mark complete",
  markPending: "Mark as not done",
};

export type TodoListMessages = typeof todoListMessages;

const STATUS_MESSAGE = {
  pending: "pending",
  "in-progress": "inProgress",
  completed: "completed",
  cancelled: "cancelled",
} as const satisfies Record<TodoItemStatus, keyof TodoListMessages>;

export interface TodoListProps {
  /** The tasks, each with a status. */
  items: TodoItem[];
  /** Header text. Default: "To-dos" */
  title?: ReactNode;
  /** Secondary header text, such as the step in progress; clipped with the title. */
  summary?: ReactNode;
  /** Whether the list is expanded, for controlled use. */
  open?: boolean;
  /** Whether the list starts expanded when uncontrolled. Default: true */
  defaultOpen?: boolean;
  /** Called with the new state when the list expands or collapses. */
  onOpenChange?: (open: boolean) => void;
  /** Clears the list for the person; omitted hides the dismiss control. */
  onDismiss?: () => void;
  /** Toggles one item between completed and pending; omitted leaves rows read-only. */
  onToggleItem?: (item: TodoItem) => void;
  /** Collapses the list once every task is completed. Default: true */
  collapseOnComplete?: boolean;
  /** Reopens the list when finished work gets a new item. Default: true */
  autoOpenOnNewWork?: boolean;
  /**
   * Which way the list opens: "down" under the header (default), or "up" above it, for a card
   * anchored at its bottom such as one sitting on the composer. Opening upward keeps the header
   * where it is and lets the list grow into the space above it.
   */
  direction?: "down" | "up";
  /** Height cap before the task list scrolls: pixels or any CSS length. Default: 248 */
  maxHeight?: number | string;
  /**
   * With direction "up", expanding opens the list upward from the header over the surrounding
   * content instead of changing the header's layout box; the header remains the status bar in
   * place, and the list joins it above it as one card while the conversation keeps its height.
   */
  expandOverlay?: boolean;
  /** Override any built-in string. `{completed}` and `{total}` fill `progress`. */
  labels?: Partial<TodoListMessages>;
  /** Classes merged onto the root element. */
  className?: string;
}

function TodoHeaderIcon({ complete }: { complete: boolean }) {
  const reduce = useReducedMotion() ?? false;

  return (
    <span
      aria-hidden="true"
      className="relative grid size-6 shrink-0 place-items-center"
    >
      <AnimatePresence initial={false} mode="popLayout">
        {complete ? (
          <motion.svg
            key="complete"
            viewBox="0 0 24 24"
            initial={reduce ? { opacity: 1 } : { opacity: 0, scale: 0.72 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0 }}
            transition={reduce ? { duration: 0 } : SPRING_SWAP}
            className="absolute size-5.5 overflow-visible text-emerald-500"
          >
            <circle cx="12" cy="12" r="9" fill="currentColor" />
            <motion.path
              d="M7.5 12.25 10.5 15.25 16.75 8.75"
              fill="none"
              stroke="white"
              strokeWidth="2.25"
              strokeLinecap="round"
              strokeLinejoin="round"
              initial={reduce ? { pathLength: 1 } : { pathLength: 0 }}
              animate={{ pathLength: 1 }}
              transition={
                reduce ? { duration: 0 } : { duration: 0.24, ease: EASE_OUT }
              }
            />
          </motion.svg>
        ) : (
          <motion.span
            key="todo"
            initial={reduce ? { opacity: 1 } : { opacity: 0, scale: 0.8 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.72 }}
            transition={reduce ? { duration: 0 } : SPRING_SWAP}
            className="absolute grid place-items-center text-muted-foreground"
          >
            <ListTodo className="size-4" />
          </motion.span>
        )}
      </AnimatePresence>
    </span>
  );
}

function TodoStatusIcon({
  status,
  progress,
}: {
  status: TodoItemStatus;
  progress?: number;
}) {
  const reduce = useReducedMotion() ?? false;
  const normalizedProgress =
    progress === undefined ? 0.68 : Math.min(100, Math.max(0, progress)) / 100;
  // The ring turns while a task is in progress and no measured progress exists to show.
  const spinning = status === "in-progress" && progress === undefined && !reduce;

  return (
    <motion.svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      initial={false}
      className={cn(
        "mx-0.5 size-5 shrink-0 overflow-visible text-muted-foreground",
        status === "in-progress" && "text-foreground",
        status === "cancelled" && "text-rose-600 dark:text-rose-400",
      )}
    >
      <motion.circle
        cx="12"
        cy="12"
        r="9"
        fill="currentColor"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeDasharray={status === "pending" ? "2 3" : undefined}
        strokeLinecap="round"
        initial={false}
        animate={{ fillOpacity: status === "completed" ? 0.06 : 0 }}
        transition={reduce ? { duration: 0 } : { duration: 0.18, ease: EASE_OUT }}
        className={cn(status === "in-progress" && "opacity-20")}
      />
      <motion.circle
        cx="12"
        cy="12"
        r="9"
        pathLength="1"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        initial={false}
        animate={{
          pathLength: status === "in-progress" ? normalizedProgress : 0,
          opacity: status === "in-progress" ? 1 : 0,
          // The ring rests at 0° while it spins so the CSS loop closes without a jump.
          rotate: spinning ? 0 : -90,
        }}
        transition={reduce ? { duration: 0 } : SPRING_LAYOUT}
        className={cn(spinning && "animate-spin")}
        style={{ transformOrigin: "12px 12px", ...(spinning ? { animationDuration: "1.1s" } : {}) }}
      />
      <motion.path
        d="M7.5 12.25 10.5 15.25 16.75 8.75"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        initial={false}
        animate={{
          pathLength: status === "completed" ? 1 : 0,
          opacity: status === "completed" ? 1 : 0,
        }}
        transition={reduce ? { duration: 0 } : { duration: 0.24, ease: EASE_OUT }}
      />
      <motion.path
        d="M8.5 8.5 15.5 15.5M15.5 8.5 8.5 15.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        initial={false}
        animate={{
          pathLength: status === "cancelled" ? 1 : 0,
          opacity: status === "cancelled" ? 1 : 0,
        }}
        transition={reduce ? { duration: 0 } : { duration: 0.2, ease: EASE_OUT }}
      />
    </motion.svg>
  );
}

export function TodoList({
  items,
  title,
  summary,
  open,
  defaultOpen = true,
  onOpenChange,
  onDismiss,
  onToggleItem,
  collapseOnComplete = true,
  autoOpenOnNewWork = true,
  maxHeight = 248,
  expandOverlay = false,
  labels,
  className,
  direction = "down",
}: TodoListProps) {
  const reduce = useReducedMotion() ?? false;
  const upward = direction === "up";
  const t = useMessages("todoList", todoListMessages, labels);
  const { locale } = useLocale();
  const baseId = useId();
  const triggerId = `${baseId}-trigger`;
  const contentId = `${baseId}-content`;
  const viewportRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const completed = items.filter((item) => item.status === "completed").length;
  const allComplete = items.length > 0 && completed === items.length;
  const itemCount = items.length;
  const activeIndex = items.findIndex((item) => item.status === "in-progress");
  const activeKey = activeIndex >= 0 ? items[activeIndex].id : "";
  // Reopens when finished work gets a new item (when asked to); folds once everything is done,
  // if asked to, including a list that mounts already complete.
  const [currentOpen, setOpen] = useStatusOpen({
    status: allComplete,
    initialStatus: false,
    open,
    defaultOpen,
    onOpenChange,
    decide: (wasComplete, isComplete) => {
      if (autoOpenOnNewWork && wasComplete && !isComplete) return true;
      if (!wasComplete && isComplete && collapseOnComplete) return false;
      return undefined;
    },
  });
  // Rows keep their animation and focus with the same step when the list is reordered or a step
  // is inserted: the key follows the title (duplicates by occurrence), not the position.
  const seenTitles = new Map<string, number>();
  const rowKeys = items.map((item, index) => {
    const title = typeof item.title === "string" ? item.title : "";
    if (!title) return `row-${index}`;
    const nth = (seenTitles.get(title) ?? 0) + 1;
    seenTitles.set(title, nth);
    return `${title}\u0000${nth}`;
  });
  const closeAndReturnFocus = (next: boolean) => {
    if (!next && contentRef.current?.contains(document.activeElement)) triggerRef.current?.focus();
    setOpen(next);
  };
  useEffect(() => {
    if (currentOpen) return;
    const active = document.activeElement;
    if (active && contentRef.current?.contains(active)) triggerRef.current?.focus();
  }, [currentOpen]);

  // Keep the step being worked on in view: an opened or updated list scrolls to the active row
  // when it is outside the visible slice, and otherwise leaves the reader's own scroll alone.
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !currentOpen || itemCount === 0) return;

    const frame = requestAnimationFrame(() => {
      const active = viewport.querySelector<HTMLElement>('[data-active="true"]');
      if (!active) return;
      const view = viewport.getBoundingClientRect();
      const row = active.getBoundingClientRect();
      if (row.top >= view.top && row.bottom <= view.bottom) return;
      const target = viewport.scrollTop + (row.top - view.top) - (view.height - row.height) / 2;
      if (typeof viewport.scrollTo === "function") {
        viewport.scrollTo({ top: Math.max(0, target), behavior: reduce ? "auto" : "smooth" });
      } else {
        viewport.scrollTop = Math.max(0, target);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [itemCount, activeKey, currentOpen, reduce]);

  const header = (
    <div className="flex items-center gap-1 pr-1.5">
      <button
        id={triggerId}
        ref={triggerRef}
        type="button"
        aria-expanded={currentOpen}
        aria-controls={contentId}
        onClick={() => closeAndReturnFocus(!currentOpen)}
        className="group flex h-11 min-w-0 flex-1 items-center gap-2.5 rounded-2xl px-3.5 text-start outline-none  "
      >
        <TodoHeaderIcon complete={allComplete} />
        <h3 className="min-w-0 flex-1 truncate text-sm font-medium text-foreground/90">
          {title ?? t("title")}
          {summary ? <span className="ml-1.5 text-xs font-normal text-muted-foreground">· {summary}</span> : null}
        </h3>
        <span
          className={cn(
            "shrink-0 text-xs font-medium tabular-nums text-muted-foreground",
            allComplete && "text-emerald-600 dark:text-emerald-400",
          )}
        >
          <span className="sr-only">
            {t("progress", { completed, total: items.length })}
          </span>
          <span aria-hidden="true" className="inline-flex">
            <ActionSwapRollText value={String(completed)}>
              {formatNumber(completed, locale)}
            </ActionSwapRollText>
            <span>/</span>
            <span>{formatNumber(items.length, locale)}</span>
          </span>
        </span>
        {/* Local patch: every disclosure in Nexon points along its row when closed and down when
            open. The library turns a closed one down and an open one up. */}
        <motion.span
          aria-hidden="true"
          animate={{ rotate: currentOpen ? 90 : 0 }}
          transition={reduce ? { duration: 0 } : SPRING_SWAP}
          className="text-muted-foreground/50 transition-colors group-hover:text-muted-foreground"
        >
          <ChevronRight className="size-3.5" />
        </motion.span>
      </button>
      {onDismiss ? (
        <TooltipButton
          label={t("dismiss")}
          data-testid="todo-dismiss"
          variant="ghost"
          size="sm"
          onClick={onDismiss}
          className="size-7 shrink-0 rounded-xl px-0"
        >
          <X className="size-icon-s" aria-hidden="true" />
        </TooltipButton>
      ) : null}
    </div>
  );

  const listBody = (
    <div
      ref={viewportRef}
      className={cn("scrollbar-visible overflow-y-auto px-2", upward ? "pt-2" : "pb-2")}
      style={{ maxHeight }}
    >
      {items.length ? (
        <ol aria-live="polite" className="space-y-0">
        <AnimatePresence initial={false} mode="popLayout">
          {items.map((item, index) => {
            const status = item.status ?? "pending";
            const statusLabel = t(STATUS_MESSAGE[status]);
            const titleText = typeof item.title === "string" ? item.title : "";
            const row = (
              <>
                <TodoStatusIcon status={status} progress={item.progress} />
                <span className="sr-only">{t(STATUS_MESSAGE[status])}: </span>
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate text-sm leading-5",
                    status === "pending" && "text-muted-foreground/65",
                    status === "in-progress" && "text-foreground",
                    status === "completed" && "text-muted-foreground/60",
                    status === "cancelled" && "text-muted-foreground/55",
                  )}
                >
                  <span className="relative inline-block max-w-full">
                    {item.title}
                    <motion.span
                      aria-hidden="true"
                      initial={false}
                      animate={{
                        scaleX: status === "completed" ? 1 : 0,
                        opacity: status === "completed" ? 1 : 0,
                      }}
                      transition={
                        reduce
                          ? { duration: 0 }
                          : { duration: 0.28, ease: EASE_OUT, delay: 0.06 }
                      }
                      className="absolute inset-x-0 top-1/2 h-px origin-left bg-current rtl:origin-right"
                    />
                  </span>
                </span>
                {item.detail ? (
                  <span className="shrink-0 text-sm text-muted-foreground/55">
                    {item.detail}
                  </span>
                ) : null}
              </>
            );
            return (
              <motion.li
                layout="position"
                key={rowKeys[index]}
                initial={reduce ? { opacity: 1 } : { opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduce ? { opacity: 0 } : { opacity: 0, y: -3 }}
                transition={
                  reduce
                    ? { duration: 0 }
                    : {
                        opacity: { duration: 0.18, ease: EASE_OUT },
                        y: SPRING_LAYOUT,
                        layout: SPRING_LAYOUT,
                      }
                }
                data-active={status === "in-progress" ? "true" : undefined}
                className="flex min-h-9 items-center gap-2.5 rounded-xl px-1.5 py-1"
              >
                {onToggleItem ? (
                  <button
                    type="button"
                    onClick={() => onToggleItem(item)}
                    aria-label={titleText
                      ? `${statusLabel}: ${titleText} — ${status === "completed" ? t("markPending") : t("markComplete")}`
                      : status === "completed" ? t("markPending") : t("markComplete")}
                    data-testid={`todo-item-${item.id}`}
                    className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {row}
                  </button>
                ) : row}
              </motion.li>
            );
          })}
        </AnimatePresence>
        </ol>
      ) : (
        <p className="px-1.5 py-2 text-sm text-muted-foreground">
          {t("empty")}
        </p>
      )}
    </div>
  );

  const list = (
    /* The list leaves the layout at once when folding (popLayout) and
       fades under the rising edge; opening, it fades in as the edge drops. */
    <AnimatePresence initial={false} mode="popLayout">
    {currentOpen ? (
    <motion.div
      key="list"
      id={contentId}
      ref={contentRef}
      role="region"
      aria-labelledby={triggerId}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1, transition: { duration: 0.2, ease: EASE_OUT } }}
      exit={{ opacity: 0, transition: { duration: 0.14, ease: EASE_OUT } }}
      className="w-full"
    >
      {listBody}
    </motion.div>
    ) : null}
    </AnimatePresence>
  );

  const card = (
    // The card's moving edge glides as the list folds or opens, instead of the old fold that
    // snapped the edge once it finished: the bottom edge by default, the top edge for a card
    // anchored at its bottom, where the list opens above the header and the header stays put.
    <ClipResizeFrame
      role="region"
      aria-label={t("label")}
      edge={upward ? "top" : "bottom"}
      contentClassName={cn(upward && "flex flex-col-reverse")}
      className={cn("w-full", className)}
    >
      {header}
      {list}
    </ClipResizeFrame>
  );

  if (expandOverlay && upward) {
    // The whole card stays anchored to the status bar's bottom edge; the 46px placeholder keeps
    // the strip's own layout box unchanged. The list is always mounted and its grid row glides
    // between 0fr and 1fr, so the card's top edge grows straight up out of the status bar with
    // no fade or clip jump that could flash the text, and no separate surface or shadow.
    return (
      <div className={cn("relative w-full", className)}>
        <div
          role="region"
          aria-label={t("label")}
          data-testid="todo-overlay"
          // Below the composer's transient menus (z-20): when a slash or plus menu opens while
          // the list is expanded, the menu draws above the card instead of being covered by it.
          className="absolute inset-x-0 bottom-0 z-10 overflow-hidden rounded-2xl border border-border bg-background"
        >
          <div
            id={contentId}
            ref={contentRef}
            aria-hidden={!currentOpen}
            inert={!currentOpen}
            className="grid overflow-hidden"
            style={{
              gridTemplateRows: currentOpen ? "1fr" : "0fr",
              transition: reduce ? "none" : "grid-template-rows 0.3s cubic-bezier(0.22, 1, 0.36, 1)",
            }}
          >
            <div className="min-h-0 overflow-hidden">{listBody}</div>
          </div>
          {header}
        </div>
        <div aria-hidden="true" className="h-[46px] w-full" />
      </div>
    );
  }

  return card;
}
