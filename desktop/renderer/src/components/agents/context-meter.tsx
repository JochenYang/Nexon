"use client";
// beui.dev/components/agents/context-meter

import { ChevronDown, LoaderCircle, Shrink, TriangleAlert } from "lucide-react";
import {
  AnimatePresence,
  animate,
  motion,
  type MotionValue,
  useMotionValue,
  useReducedMotion,
  useTransform,
  type Transition,
  type Variants,
} from "motion/react";
import { type ComponentProps, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { AnimatedNumber } from "@/components/motion/animated-number";
import { Tooltip } from "@/components/motion/tooltip";
import { EASE_OUT } from "@/lib/ease";
import { useDismiss, type DismissReason } from "@/lib/hooks/use-dismiss";
import { useMessages } from "@/lib/i18n";
import { PresenceGate } from "@/lib/presence-gate";
import { cn } from "@/lib/utils";

/** English defaults. Override per instance with `labels`, or app-wide with `LocaleProvider`. */
export const contextMeterMessages = {
  trigger: "Context window: {percent}% used, {used}/{limit} Tokens",
  /** Nexon: the same, for a model whose window size is not known. */
  triggerUnknown: "Context: {used} Tokens used, window size unknown",
  collapse: "Hide context breakdown",
  /** What the panel's first line is about, in front of the numbers. */
  label: "Context",
  tokens: "/{limit} Tokens",
  /** Nexon: the unit alone, when there is no window to put after the slash. */
  tokensUnknown: "Tokens",
  /** Nexon: said where the free row would be, when there is no window to take a share of. */
  unknownWindow: "This model's context window size is not known, so no share is shown.",
  free: "Free",
  warning: "Nearing the limit. Compact to free up space.",
  danger: "Almost full. Older messages may be dropped.",
  compact: "Compact",
  compacting: "Compacting",
  cacheHit: "Cache hits",
  warningReached: "Context window {percent}% full",
};

export type ContextMeterMessages = typeof contextMeterMessages;

export interface ContextSegment {
  /** Stable id for the segment, used as its React key. */
  key: string;
  /** Name shown in the breakdown, e.g. "System prompt" or "Messages". */
  label: string;
  /** Tokens this segment takes up. */
  tokens: number;
}

export interface ContextMeterProps
  extends Omit<ComponentProps<"div">, "children" | "onChange"> {
  /** What fills the context window, in display order. The meter shows their sum. */
  segments: ContextSegment[];
  /** Size of the context window in tokens. */
  limit: number;
  /** Nexon: what this conversation has sent and how much the provider read from its cache. */
  cacheHit?: { cached: number; input: number };
  /** Share of the window (0 to 1) where the meter turns to the warning color. Default: 0.8 */
  warnAt?: number;
  /** Share of the window (0 to 1) where the meter turns to the danger color. Default: 0.95 */
  dangerAt?: number;
  /** Shows a Compact button in the panel and calls this when it is pressed. Shrink the segments yourself. */
  onCompact?: () => void;
  /** Shows the Compact button as busy and disables it while your compaction runs. Default: false */
  compacting?: boolean;
  /**
   * Disables the Compact button without the busy spinner, for when a turn is already running.
   * Nexon adds this: the button stays in place between turns instead of disappearing, and a turn
   * that is not a compaction must not look like one.
   */
  compactDisabled?: boolean;
  /** Formats a token count for display. Default: compact notation, e.g. 42.1k */
  formatTokens?: (tokens: number) => string;
  /** Which way the pill grows into the panel. Default: "top" */
  side?: "top" | "bottom";
  /** The pill's edge the panel stays lined up with as it grows. Default: "start" */
  align?: "start" | "end";
  /** Override any built-in string, e.g. for translation. */
  labels?: Partial<ContextMeterMessages>;
}

type Level = "normal" | "warning" | "danger";

// The panel opens on its own: a short fade with no travel and no overshoot.
// The pill underneath never moves, so the percentage a person is reading stays
// put through open and close alike. Any vertical travel would drag the panel's
// header row — the ring and percent over the pill — with it, which is exactly
// the drift this avoids.
const PANEL_IN = { duration: 0.18, ease: EASE_OUT } as const;
const PANEL_OUT = { duration: 0.12, ease: EASE_OUT } as const;
// From the keyboard, or with reduced motion: no panel motion at all.
const INSTANT = { duration: 0 } as const;
// The ring and bar spring to new values with a slight settle. The bar's
// track clips at 100%, so an overshoot near full never draws past the end.
const FILL = { type: "spring", duration: 0.55, bounce: 0.18 } as const;
// On open the bar's segments spring out from zero one after another,
// starting once the panel has mostly settled.
const BAR_DELAY = 0.12;
const BAR_STAGGER = 0.05;
// The closed pill is fully round (half its h-8); the panel is rounded-2xl.
const PILL_RADIUS = 16;
const PANEL_RADIUS = 16;
// The pill row and the panel's header row share this shape: the header sits
// exactly over the pill while the panel is open, which is what keeps the ring
// and percentage in one place.
const ROW = "flex h-8 items-center gap-1.5 pr-3 pl-2 text-xs font-medium";

// Ring geometry, in px: a 16px icon with a 2px stroke.
const RING = 16;
const STROKE = 2;
const R = (RING - STROKE) / 2;

// Segment shades, darkest first: one hue, so the meter matches any theme.
const SHADES = ["bg-primary", "bg-primary/65", "bg-primary/40", "bg-primary/25"];

const LEVEL_TEXT: Record<Level, string> = {
  normal: "text-primary",
  warning: "text-warning",
  danger: "text-destructive",
};

const LIST: Variants = {
  hidden: {},
  show: { transition: { staggerChildren: 0.03, delayChildren: 0.06 } },
};
const ITEM: Variants = {
  // Nexon: no blur on the way in. A filter is re-rasterised on every frame of the entrance, and the
  // first opening paid for eight new filter layers inside the frames of the morph (measured: three
  // frames over 34 ms against none on every later opening). Opacity and a small rise read the same.
  hidden: { opacity: 0, y: 4 },
  show: { opacity: 1, y: 0, transition: { duration: 0.22, ease: EASE_OUT } },
};

const compactFormat = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 1,
});

function defaultFormat(tokens: number) {
  return compactFormat.format(tokens).toLowerCase();
}

/** The meter's token format, shared with other rows that show token counts (a review step). */
export function formatTokenCount(tokens: number): string {
  return defaultFormat(tokens);
}

function shade(index: number) {
  return SHADES[Math.min(index, SHADES.length - 1)];
}

function Ring({ progress, level }: { progress: MotionValue<number>; level: Level }) {
  // A round cap draws a dot at 0, so the arc hides until there is something to show.
  const arcOpacity = useTransform(progress, (value) => (value > 0.001 ? 1 : 0));
  return (
    <svg
      width={RING}
      height={RING}
      viewBox={`0 0 ${RING} ${RING}`}
      aria-hidden="true"
      className={cn("shrink-0 -rotate-90 transition-colors duration-200", LEVEL_TEXT[level])}
    >
      <circle
        cx={RING / 2}
        cy={RING / 2}
        r={R}
        fill="none"
        stroke="currentColor"
        strokeWidth={STROKE}
        className="opacity-20"
      />
      <motion.circle
        cx={RING / 2}
        cy={RING / 2}
        r={R}
        fill="none"
        stroke="currentColor"
        strokeWidth={STROKE}
        strokeLinecap="round"
        style={{ pathLength: progress, opacity: arcOpacity }}
      />
    </svg>
  );
}

interface MeterBarProps {
  segments: ContextSegment[];
  /** Where each segment ends along the bar, 0 to 1. */
  ends: number[];
  fill: Transition;
  /** Spring each segment out from zero, one after another, as the bar mounts. */
  springIn: boolean;
}

/**
 * Each segment is a full-width layer scaled to where it ends, earlier ones on
 * top, and the gaps between them ride on translateX, so the bar animates on
 * transform alone. It mounts with each open, so the staggered spring out from
 * zero plays once per open and later changes spring without a delay.
 */
function MeterBar({ segments, ends, fill, springIn }: MeterBarProps) {
  const [entered, setEntered] = useState(!springIn);
  const delay = (index: number) => (entered ? 0 : BAR_DELAY + index * BAR_STAGGER);
  const last = segments.length - 1;
  return (
    <div aria-hidden="true" className="relative h-2 overflow-hidden rounded-full bg-muted">
      {segments
        .map((segment, index) => ({ segment, index }))
        .reverse()
        .map(({ segment, index }) => (
          <motion.div
            key={segment.key}
            className={cn("absolute inset-0 origin-left", shade(index))}
            initial={springIn ? { scaleX: 0 } : false}
            animate={{ scaleX: ends[index] }}
            transition={{ ...fill, delay: delay(index) }}
            onAnimationComplete={index === last ? () => setEntered(true) : undefined}
          />
        ))}
      {segments.map((segment, index) => (
        <motion.div
          key={segment.key}
          className="absolute inset-0"
          initial={springIn ? { x: "0%" } : false}
          animate={{ x: `${ends[index] * 100}%` }}
          transition={{ ...fill, delay: delay(index) }}
        >
          <span className="absolute inset-y-0 -left-px w-0.5 bg-background" />
        </motion.div>
      ))}
    </div>
  );
}

/**
 * A pill with a ring that shows how much of a model's context window a chat
 * uses. Pressing it opens a breakdown by segment with what is left and, near
 * the limit, a Compact action. The pill and its percentage stay exactly where
 * they are while the panel opens and closes: the panel only fades, so the
 * number a person is reading is never chased across the screen or bounced
 * into place. The app owns the counting: pass the segments in and shrink them
 * when it compacts.
 */
export function ContextMeter({
  segments,
  limit,
  cacheHit,
  warnAt = 0.8,
  dangerAt = 0.95,
  onCompact,
  compacting = false,
  compactDisabled = false,
  formatTokens = defaultFormat,
  side = "top",
  align = "start",
  labels,
  className,
  ...props
}: ContextMeterProps) {
  const t = useMessages("contextMeter", contextMeterMessages, labels);
  const reduce = useReducedMotion() ?? false;
  const baseId = useId();
  const panelId = `${baseId}-panel`;
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const headerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpenState] = useState(false);
  // Opened or closed from the keyboard: skip the panel motion and move focus.
  const [instant, setInstant] = useState(false);
  // Set when the panel closes holding focus: focus goes back to the trigger
  // once the panel has left, so it never lands on a node mid-exit.
  const restoreFocus = useRef(false);

  const used = segments.reduce((sum, segment) => sum + Math.max(0, segment.tokens), 0);
  // Nexon: a model whose window is not known still has a context to manage, so the meter is drawn
  // without a share: what it has used, and the compaction it can be given. A meter that vanished
  // took the only way to compact the conversation with it.
  const known = limit > 0;
  const share = known ? Math.min(1, used / limit) : 0;
  const percent = Math.round(share * 100);
  // From the rounded percent, so the color always agrees with the number shown.
  const level: Level = !known ? "normal"
    : percent >= dangerAt * 100 ? "danger" : percent >= warnAt * 100 ? "warning" : "normal";
  const usedText = formatTokens(used);
  const limitText = formatTokens(limit);

  const setOpen = useCallback((next: boolean, now: boolean) => {
    if (!next && rootRef.current?.contains(document.activeElement)) restoreFocus.current = true;
    setInstant(now);
    setOpenState(next);
  }, []);

  const dismiss = useCallback(
    (reason: DismissReason) => setOpen(false, reason === "escape"),
    [setOpen],
  );
  useDismiss(open, dismiss, rootRef);

  useEffect(() => {
    if (open) {
      if (instant) headerRef.current?.focus();
      return;
    }
    if (!restoreFocus.current) return;
    restoreFocus.current = false;
    triggerRef.current?.focus();
  }, [open, instant]);

  // The ring's arc follows the share on one tween; reduced motion jumps.
  const progress = useMotionValue(share);
  useEffect(() => {
    if (reduce) {
      progress.set(share);
      return;
    }
    const controls = animate(progress, share, FILL);
    return () => controls.stop();
  }, [share, reduce, progress]);

  // Announce crossing into warning or danger, not every change in between.
  const [announcement, setAnnouncement] = useState("");
  const lastLevel = useRef(level);
  useEffect(() => {
    if (level === lastLevel.current) return;
    const rising = level !== "normal" && (lastLevel.current === "normal" || level === "danger");
    lastLevel.current = level;
    setAnnouncement(rising ? t("warningReached", { percent }) : "");
  }, [level, percent, t]);

  // Where each segment ends along the bar, 0 to 1.
  let running = 0;
  const ends = segments.map((segment) => {
    running += Math.max(0, segment.tokens);
    return limit > 0 ? Math.min(1, running / limit) : 0;
  });

  const fill = reduce ? INSTANT : FILL;
  // The pill is always mounted on this corner, and the panel's header row sits
  // exactly over it, so the ring and percentage never move. The panel body
  // stacks away from that corner; side "top" puts the body above the header
  // (flex-col-reverse), side "bottom" below it.
  const anchor = cn(
    "absolute",
    side === "top" ? "bottom-0" : "top-0",
    align === "start" ? "left-0" : "right-0",
  );

  // Nexon: the panel's first opening used to pay for everything it draws — its own mount, the first
  // layout and paint of text at sizes nothing else on the page uses, the layers its motion needs —
  // beside the panel's own entrance, and it dropped them (measured: a 61 ms frame against 25 ms on
  // every later opening). The content is therefore drawn once, unseen, beside the pill as soon as
  // the meter mounts, and dropped the moment the panel really opens. (beUI draws it only when it
  // opens.) A registry sync would drop this; it is why the line is written out.
  const [warmed, setWarmed] = useState(false);
  useLayoutEffect(() => {
    if (open) setWarmed(true);
  }, [open]);

  // What the panel shows under its header: the numbers, the bar, the list. The same nodes are
  // drawn in the warm-up copy and in the panel, so the first opening draws nothing new.
  const breakdown = (
    <>
      <motion.div variants={ITEM} className="flex items-center gap-2">
      {/* What the numbers are about, then the numbers: "Context 9k/128k Tokens". */}
      <p className="flex min-w-0 flex-1 items-baseline gap-1.5 tabular-nums">
        <span className="text-xs text-muted-foreground">{t("label")}</span>
        <span className="flex items-baseline">
          <AnimatedNumber
            value={used}
            format={(tokens) => formatTokens(Math.round(tokens))}
            duration={reduce || instant ? 0 : 0.6}
            startOnView={false}
            className="text-xl font-semibold tracking-tight"
          />
          <span className="text-xs text-muted-foreground">
            {known ? t("tokens", { limit: limitText }) : t("tokensUnknown")}
          </span>
        </span>
      </p>
      {onCompact && (
        <Tooltip content={compacting ? t("compacting") : t("compact")} side="top">
          <button
            type="button"
            disabled={compacting || compactDisabled}
            aria-busy={compacting}
            aria-label={compacting ? t("compacting") : t("compact")}
            onClick={onCompact}
            className={cn(
              "inline-flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground    disabled:pointer-events-none",
              level !== "normal" && LEVEL_TEXT[level],
            )}
          >
            {compacting ? (
              <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
            ) : (
              <Shrink aria-hidden="true" className="size-4" />
            )}
          </button>
        </Tooltip>
      )}
      </motion.div>

      <motion.div variants={ITEM} className="mt-2">
        {/* Without a window there is no share to draw: the bar would be empty and say
            nothing, so it is left out and the list below carries the numbers. */}
        {known ? (
          <MeterBar
            segments={segments}
            ends={ends}
            fill={fill}
            springIn={!(reduce || instant)}
          />
        ) : null}
      </motion.div>

      <ul className="mt-3 space-y-1.5 text-xs">
        {segments.map((segment, index) => {
          const tokens = Math.max(0, segment.tokens);
          return (
            <motion.li key={segment.key} variants={ITEM} className="flex items-center gap-2">
              <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", shade(index))} />
              <span className="min-w-0 flex-1 truncate">{segment.label}</span>
              <span className="text-muted-foreground tabular-nums">{formatTokens(tokens)}</span>
              {known ? (
                <span className="w-[4ch] text-right text-muted-foreground tabular-nums">
                  {Math.round((tokens / limit) * 100)}%
                </span>
              ) : null}
            </motion.li>
          );
        })}
        {cacheHit && cacheHit.input > 0 ? (
          <motion.li variants={ITEM} data-testid="context-cache" className="flex items-center gap-2 text-muted-foreground">
            <span aria-hidden="true" className="size-2 shrink-0 rounded-full border border-border" />
            <span className="min-w-0 flex-1 truncate">{t("cacheHit")}</span>
            <span className="tabular-nums">{formatTokens(cacheHit.cached)}</span>
            <span className="w-[4ch] text-right tabular-nums">{Math.round((cacheHit.cached / cacheHit.input) * 100)}%</span>
          </motion.li>
        ) : null}
        {known ? (
          <motion.li variants={ITEM} className="flex items-center gap-2 text-muted-foreground">
            <span aria-hidden="true" className="size-2 shrink-0 rounded-full border border-border" />
            <span className="min-w-0 flex-1 truncate">{t("free")}</span>
            <span className="tabular-nums">{formatTokens(Math.max(0, limit - used))}</span>
            <span className="w-[4ch] text-right tabular-nums">{100 - percent}%</span>
          </motion.li>
        ) : (
          <motion.li variants={ITEM} className="text-muted-foreground">
            {t("unknownWindow")}
          </motion.li>
        )}
      </ul>

      {level !== "normal" && (
        <motion.p
          variants={ITEM}
          className={cn("mt-3 flex items-start gap-1.5 text-xs", LEVEL_TEXT[level])}
        >
          <TriangleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0" />
          {level === "danger" ? t("danger") : t("warning")}
        </motion.p>
      )}
    </>
  );

  const pillContent = (
    <>
      <Ring progress={progress} level={level} />
      {/* Fixed width so 9% and 100% take the same room and nothing shifts; what has been used when
          there is no window to take a share of. */}
      <span className="min-w-[4ch] text-right tabular-nums">{known ? `${percent}%` : usedText}</span>
    </>
  );
  // A fixed mark of where the panel opens, not a disclosure that turns: it points up because the
  // panel rises above its pill whichever end the pill sits at. (The rows that fold in the
  // conversation turn their own triangle; this one has no closed and open states to show.)
  const chevron = (
    <ChevronDown
      aria-hidden="true"
      className="size-4 rotate-180 text-muted-foreground"
    />
  );
  // The row the panel's header and the warm-up copy share: the pill's own content and the chevron.
  const headerRow = (
    <>
      {align === "end" && chevron}
      {align === "end" && <span className="flex-1" />}
      {pillContent}
      {align === "start" && <span className="flex-1" />}
      {align === "start" && chevron}
    </>
  );

  return (
    <div ref={rootRef} className={cn("relative inline-flex", className)} {...props}>
      {/* Reserves the pill's room: the pill itself and the panel are both absolute, so the page
          around the meter never moves. The pill stays mounted and in place the whole time the
          panel is open — only the panel above it animates. */}
      <div aria-hidden inert className={cn(ROW, "invisible rounded-full border border-transparent")}>
        {pillContent}
      </div>

      {/* The panel's own content, drawn once unseen beside the pill, so that the first opening has
          nothing new to mount, lay out or paint. Dropped the moment the panel really opens. */}
      {!warmed ? (
        <div
          aria-hidden
          inert
          className={cn(anchor, "pointer-events-none z-0 w-72 max-w-[calc(100vw-2rem)] opacity-0")}
        >
          <div className={cn("flex", side === "top" ? "flex-col-reverse" : "flex-col")}>
            <div className={cn(ROW, "w-full")}>{headerRow}</div>
            <div className="px-3 pt-1 pb-3">{breakdown}</div>
          </div>
        </div>
      ) : null}

      {/* The pill never unmounts and never moves. While the panel is open it hides behind the
          panel's header row, which carries the same ring and percentage on the same row shape,
          so the number a person is reading does not shift by a pixel. */}
      <button
        ref={triggerRef}
        type="button"
        inert={open}
        tabIndex={open ? -1 : undefined}
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={known
          ? t("trigger", { percent, used: usedText, limit: limitText })
          : t("triggerUnknown", { used: usedText })}
        // `detail` is 0 for a click the keyboard made (Enter, Space): no panel motion.
        onClick={(event) => setOpen(true, event.detail === 0)}
        style={{ borderRadius: PILL_RADIUS }}
        className={cn(
          ROW,
          anchor,
          "z-10 border border-border bg-background text-foreground outline-none transition-colors hover:bg-hover",
        )}
      >
        {/* Only the ring and percent: the chevron is the panel header's mark, and a
            pill carrying it would be wider than the room reserved for it. Right-aligned
            in align="end" (left in "start") under the same anchor as the panel, this
            lands the percent exactly where the header row puts it. */}
        {pillContent}
      </button>

      <AnimatePresence initial={false}>
        {open ? (
          <motion.div
            key="panel"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{
              opacity: 0,
              transition: reduce || instant ? INSTANT : PANEL_OUT,
            } as unknown as { opacity: number; transition: Transition }}
            transition={reduce || instant ? INSTANT : PANEL_IN}
            style={{ borderRadius: PANEL_RADIUS }}
            className={cn(
              anchor,
              "pointer-events-none z-30 w-72 max-w-[calc(100vw-2rem)] overflow-hidden border border-border bg-background text-foreground",
            )}
          >
            {/* The panel covers the pill for the whole close, so its contents stop taking
                clicks and focus as soon as it leaves. */}
            <PresenceGate>
              {({ gate }) => (
                <div
                  {...gate}
                  id={panelId}
                  className={cn("flex", side === "top" ? "flex-col-reverse" : "flex-col")}
                >
                  {/* The header row over the pill: pressing it folds the panel back. The
                      ring and percent are the pill's own, drawn in place. */}
                  <button
                    ref={headerRef}
                    type="button"
                    aria-expanded={open}
                    aria-controls={panelId}
                    aria-label={t("collapse")}
                    onClick={(event) => setOpen(false, event.detail === 0)}
                    // The panel's 1px bottom border sits between this row and the pill
                    // underneath; 2px of top padding moves the flex-centered ring and
                    // percentage down that 1px, so they stay exactly where the pill had them.
                    className={cn(ROW, "w-full pt-0.5 outline-none focus-visible:bg-muted/60")}
                  >
                    {headerRow}
                  </button>

                  <motion.div
                    // A keyboard open or reduced motion shows the rows at once.
                    initial={reduce || instant ? false : "hidden"}
                    animate="show"
                    exit={{ opacity: 0, transition: { duration: reduce || instant ? 0 : PANEL_OUT.duration } }}
                    variants={LIST}
                    className="px-3 pt-1 pb-3"
                  >
                    {breakdown}
                  </motion.div>
                </div>
              )}
            </PresenceGate>
          </motion.div>
        ) : null}
      </AnimatePresence>

      <span className="sr-only" aria-live="polite">
        {announcement}
      </span>
    </div>
  );
}
