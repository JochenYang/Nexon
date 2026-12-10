"use client";
// beui.dev/micro-interactions/delete-button

/**
 * A delete that asks first. The bin opens into a cross and a tick; the tick turns it into a spinner
 * while the delete runs, then a drawn check with the "deleted" words, before the bin comes back.
 * The cross, Escape or moving focus away cancels. One pill springs to fit each step.
 *
 * Differences from the published component: no sound, a smaller size for dense rows, a `testId`
 * for the three buttons, and `onDeleted`, which tells the caller when a confirmed delete has shown
 * its result — a row that waits for that keeps the control on screen for the whole sequence.
 */

import { Check, Trash2, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { EASE_OUT, SPRING_SWAP } from "@/lib/ease";
import { useMessages } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export const deleteButtonMessages = {
  delete: "Delete",
  confirm: "Confirm delete",
  cancel: "Cancel",
  deleting: "Deleting",
  deleted: "Deleted",
};

export type DeleteButtonMessages = typeof deleteButtonMessages;

type Phase = "idle" | "confirm" | "deleting" | "deleted";

export interface DeleteButtonProps {
  /**
   * Runs when the delete is confirmed. Return a promise to keep the spinner up until it settles;
   * if it rejects, the button goes back to the bin.
   */
  onDelete?: () => unknown;
  /** Disable the bin button and dim the control. Default: false */
  disabled?: boolean;
  /** Override any built-in string, e.g. for translation. */
  labels?: Partial<DeleteButtonMessages>;
  /** Classes merged onto the root element. */
  className?: string;
  /** "sm" is as tall as an icon button in a dense row (32px); "md" is the control's own 36px. */
  size?: "sm" | "md";
  /** `data-testid` of the bin; the cross and the tick add `-cancel` and `-confirm`. */
  testId?: string;
  /** Runs once a confirmed delete has shown its result and the bin is back. */
  onDeleted?: () => void;
}

// Without a promise, the spinner still shows long enough to read.
const DELETING_MS = 900;
// Deleted holds before the bin comes back.
const DELETED_MS = 1500;

const EXIT = { duration: 0.12, ease: EASE_OUT } as const;
const FADE_IN = { duration: 0.12, ease: EASE_OUT } as const;
const DRAW = { duration: 0.3, ease: EASE_OUT, delay: 0.08 } as const;
// One turn per 0.8s, evenly: a spinner should never ease.
const SPIN = { duration: 0.8, ease: "linear", repeat: Number.POSITIVE_INFINITY } as const;
// The pair opens out from the centre, where the bin was.
const SPREAD = 10;

export function DeleteButton({
  onDelete,
  disabled = false,
  labels,
  className,
  size = "md",
  testId,
  onDeleted,
}: DeleteButtonProps) {
  const t = useMessages("DeleteButton", deleteButtonMessages, labels);
  const reduce = Boolean(useReducedMotion());
  const [phase, setPhase] = useState<Phase>("idle");
  // "sm" matches the icon buttons beside it, so a row does not grow by four pixels for one control.
  const faceSize = size === "sm" ? "size-8" : "size-9";
  const pillHeight = size === "sm" ? "h-8" : "h-9";

  // The pill springs to the width of the step on show, measured from it. A step on its way out
  // stays mounted while the next one comes in, so each step's element is kept under its own name
  // and only the one showing is measured: the last ref to be attached is not always the step that
  // is there, and measuring the one that is leaving leaves the pill as wide as it was.
  const faces = useRef<Partial<Record<Phase, HTMLElement>>>({});
  const pillRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number>();
  useLayoutEffect(() => {
    const face = faces.current[phase];
    if (!face) return;
    // The face's own width is the pill's content: its border is added, or the face would cover it.
    const frame = pillRef.current ? pillRef.current.offsetWidth - pillRef.current.clientWidth : 0;
    const next = face.offsetWidth + frame;
    if (next) setWidth((current) => (current === next ? current : next));
  });
  const faceRef = (step: Phase) => (node: HTMLElement | null) => {
    if (node) faces.current[step] = node;
    else delete faces.current[step];
  };

  // Focus follows the step a press swapped in, so keyboard users never lose their place: the cross
  // (the safe choice) when asked, the bin after.
  const moveFocus = useRef(false);
  const binRef = useRef<HTMLButtonElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!moveFocus.current) return;
    if (phase === "confirm") cancelRef.current?.focus();
    if (phase === "idle") binRef.current?.focus();
    if (phase === "confirm" || phase === "idle") moveFocus.current = false;
  }, [phase]);

  // Deleted holds a beat, then the bin comes back. The caller's callback is read through a ref, so
  // a new function on every render cannot restart the hold.
  const onDeletedRef = useRef(onDeleted);
  onDeletedRef.current = onDeleted;
  useEffect(() => {
    if (phase !== "deleted") return;
    const id = setTimeout(() => {
      setPhase("idle");
      onDeletedRef.current?.();
    }, DELETED_MS);
    return () => clearTimeout(id);
  }, [phase]);

  const go = (next: Phase) => {
    // Only carry focus along when it is already in the pill, so a click from code (an autoplaying
    // demo, say) never pulls focus across the page.
    moveFocus.current = Boolean(pillRef.current?.contains(document.activeElement));
    setPhase(next);
  };

  // The timer that brings the check in once the spinner has shown long enough; cleared when the
  // control goes away while the delete is still running.
  const deletedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (deletedTimer.current !== null) clearTimeout(deletedTimer.current);
  }, []);

  const confirm = async () => {
    // Keep focus in the pill while the spinner and check show.
    if (pillRef.current?.contains(document.activeElement)) pillRef.current.focus();
    setPhase("deleting");
    const started = Date.now();
    try {
      await onDelete?.();
    } catch {
      go("idle");
      return;
    }
    const wait = Math.max(0, DELETING_MS - (Date.now() - started));
    deletedTimer.current = setTimeout(() => {
      deletedTimer.current = null;
      setPhase("deleted");
    }, wait);
  };

  const blur = reduce ? "blur(0px)" : "blur(3px)";
  const face = {
    initial: { opacity: 0, scale: reduce ? 1 : 0.8, filter: blur },
    animate: { opacity: 1, scale: 1, filter: "blur(0px)" },
    exit: { opacity: 0, scale: reduce ? 1 : 0.8, filter: blur, transition: EXIT },
    transition: { ...SPRING_SWAP, opacity: FADE_IN },
  };
  const side = (offset: number) => ({
    initial: { opacity: 0, x: reduce ? 0 : offset, scale: reduce ? 1 : 0.6 },
    animate: { opacity: 1, x: 0, scale: 1 },
    exit: { opacity: 0, x: reduce ? 0 : offset, scale: reduce ? 1 : 0.6, transition: EXIT },
    transition: { ...SPRING_SWAP, opacity: FADE_IN },
  });
  const round = cn(
    "inline-flex size-7 shrink-0 items-center justify-center rounded-full transition-colors",
    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
  );

  return (
    <motion.div
      ref={pillRef}
      // Focus can rest on the pill itself while the spinner shows.
      tabIndex={-1}
      initial={false}
      animate={width ? { width } : undefined}
      transition={reduce ? { duration: 0 } : SPRING_SWAP}
      onKeyDown={(event) => {
        if (event.key === "Escape" && phase === "confirm") go("idle");
      }}
      onBlur={(event) => {
        // Cancel when focus leaves the pill while it is asking.
        if (phase === "confirm" && !event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setPhase("idle");
        }
      }}
      className={cn(
        "relative inline-flex items-center justify-center overflow-hidden rounded-full border border-border bg-background text-sm font-medium outline-none",
        pillHeight,
        disabled && "pointer-events-none opacity-50",
        className,
      )}
    >
      <AnimatePresence initial={false} mode="popLayout">
        {phase === "idle" ? (
          <motion.button
            key="idle"
            ref={(node) => {
              binRef.current = node;
              faceRef("idle")(node);
            }}
            type="button"
            disabled={disabled}
            aria-label={t("delete")}
            data-testid={testId}
            onClick={() => go("confirm")}
            whileTap={reduce ? undefined : { scale: 0.9 }}
            className={cn(
              "inline-flex shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors",
              "hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
              faceSize,
            )}
            {...face}
          >
            <Trash2 aria-hidden="true" className="size-4" />
          </motion.button>
        ) : phase === "confirm" ? (
          <motion.div
            key="confirm"
            ref={faceRef("confirm")}
            // Pressing either button keeps focus where it is, so the blur that cancels never fires
            // between the press and the click.
            onPointerDown={(event) => event.preventDefault()}
            className="flex shrink-0 items-center gap-1 px-1"
          >
            <motion.button
              ref={cancelRef}
              type="button"
              aria-label={t("cancel")}
              data-testid={testId ? `${testId}-cancel` : undefined}
              onClick={() => go("idle")}
              className={cn(round, "text-muted-foreground hover:bg-muted hover:text-foreground")}
              {...side(SPREAD)}
            >
              <X aria-hidden="true" className="size-4" />
            </motion.button>
            <motion.button
              type="button"
              aria-label={t("confirm")}
              data-testid={testId ? `${testId}-confirm` : undefined}
              onClick={() => void confirm()}
              className={cn(round, "bg-destructive text-white hover:bg-destructive/90")}
              {...side(-SPREAD)}
            >
              <Check aria-hidden="true" className="size-4" strokeWidth={2.5} />
            </motion.button>
          </motion.div>
        ) : phase === "deleting" ? (
          <motion.span
            key="deleting"
            ref={faceRef("deleting")}
            role="status"
            aria-label={t("deleting")}
            className={cn("inline-flex shrink-0 items-center justify-center text-destructive", faceSize)}
            {...face}
          >
            <motion.svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={2.5}
              strokeLinecap="round"
              aria-hidden="true"
              className="size-4"
              animate={reduce ? undefined : { rotate: 360 }}
              transition={SPIN}
            >
              <circle cx="12" cy="12" r="8" className="opacity-25" />
              <path d="M12 4a8 8 0 0 1 8 8" />
            </motion.svg>
          </motion.span>
        ) : (
          <motion.span
            key="deleted"
            ref={faceRef("deleted")}
            role="status"
            className={cn("inline-flex shrink-0 items-center gap-1.5 pr-3.5 pl-3 whitespace-nowrap text-muted-foreground", pillHeight)}
            {...face}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={2.5}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className="size-4 text-foreground"
            >
              <motion.path
                d="M4.5 12.5l5 5L19.5 7"
                initial={{ pathLength: reduce ? 1 : 0 }}
                animate={{ pathLength: 1 }}
                transition={reduce ? { duration: 0 } : DRAW}
              />
            </svg>
            {t("deleted")}
          </motion.span>
        )}
      </AnimatePresence>
    </motion.div>
  );
}
