"use client";

import { motion, type HTMLMotionProps, useReducedMotion } from "motion/react";
import { type CSSProperties, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { EASE_OUT, EASE_OUT_CSS } from "@/lib/ease";
import { cn } from "@/lib/utils";

export interface AgentDisclosureProps
  extends Omit<HTMLMotionProps<"div">, "animate" | "initial"> {
  open: boolean;
  openHeight?: CSSProperties["height"];
  /**
   * Lets what the box paints outside its border — a floating panel's shadow — be seen while it is
   * open: the clip then reaches past the box on every side. Without it the shadow exists only
   * inside the box's rectangle, so it shows in the notches of the rounded corners alone, as a
   * dark wedge under each corner.
   */
  bleed?: boolean;
}

/** How long the box takes to grow, and to shrink. */
const GROW_MS = 240;
const SHRINK_MS = 170;

/**
 * Shared reveal for collapsible agent content: a clip, fade and short drop, and a height that
 * moves with the content.
 *
 * Nexon: the box grows from nothing to its content and shrinks back, instead of taking its height
 * the moment it opens. A box that takes its height at once moves everything below it in one frame,
 * which in a conversation reads as the whole thread jumping; moving the height lets the rows below
 * travel with it.
 */
export function AgentDisclosure({
  open,
  openHeight = "auto",
  bleed = false,
  className,
  style,
  transition,
  onAnimationComplete,
  children,
  ...props
}: AgentDisclosureProps) {
  const reduce = useReducedMotion() ?? false;
  const [collapsed, setCollapsed] = useState(!open);
  if (open && collapsed) setCollapsed(false);
  const inner = useRef<HTMLDivElement>(null);
  /** What the content measures; null until it has been on screen and measured. */
  const [measured, setMeasured] = useState<number | null>(null);
  /**
   * Once the opening reveal finishes on an unconstrained disclosure (`openHeight === "auto"`), let
   * `height` return to `"auto"` so nested disclosures or streaming content resize natively without
   * fighting a 240 ms CSS height transition on every ResizeObserver tick.
   */
  const [settled, setSettled] = useState(open && openHeight === "auto");
  const settledRef = useRef(settled);
  settledRef.current = settled;
  const [closingHeight, setClosingHeight] = useState<number | null>(null);

  useLayoutEffect(() => {
    if (open) {
      setClosingHeight(null);
      if (collapsed) return;
      const node = inner.current;
      if (!node) return;
      const read = () => {
        if (typeof document !== "undefined" && document.hidden && node.offsetHeight === 0) return;
        setMeasured(node.offsetHeight);
      };
      read();
      if (typeof ResizeObserver === "undefined") return;
      const observer = new ResizeObserver(read);
      observer.observe(node);
      return () => observer.disconnect();
    }
    if (settledRef.current) {
      setSettled(false);
      // Minimized or hidden windows freeze requestAnimationFrame while timers still fire, which
      // would cancel the frame that clears `closingHeight` and leave a blank gap behind.
      if (reduce || (typeof document !== "undefined" && document.hidden)) {
        setClosingHeight(null);
        setCollapsed(true);
        return;
      }
      const current = inner.current?.offsetHeight ?? 0;
      if (current > 0) setClosingHeight(current);
    }
  }, [collapsed, open, reduce]);

  useEffect(() => {
    if (!open || openHeight !== "auto") {
      if (!open) setSettled(false);
      return;
    }
    if (reduce) {
      setSettled(true);
      return;
    }
    const timer = window.setTimeout(() => setSettled(true), GROW_MS);
    return () => window.clearTimeout(timer);
  }, [open, openHeight, reduce]);

  // Clear `closingHeight` on the next paint frame independently of `collapsed` so the collapse
  // timer or a hidden-to-visible transition can never leave a stale pixel height behind.
  useEffect(() => {
    if (open || closingHeight === null) return;
    if (reduce || (typeof document !== "undefined" && document.hidden)) {
      setClosingHeight(null);
      return;
    }
    const frame = requestAnimationFrame(() => setClosingHeight(null));
    return () => cancelAnimationFrame(frame);
  }, [open, closingHeight, reduce]);

  // Once the closing move has played, what is folded away is not drawn. A long conversation has
  // dozens of folded tool groups and thoughts, each of them a tool output or a thought with its
  // own rows and code tokens; clipped to nothing they still cost every frame and every open of the
  // conversation.
  useEffect(() => {
    if (open) return;
    if (reduce || (typeof document !== "undefined" && document.hidden)) {
      setClosingHeight(null);
      setCollapsed(true);
      return;
    }
    const timer = window.setTimeout(() => {
      setClosingHeight(null);
      setCollapsed(true);
    }, SHRINK_MS + 60);
    const onVisibility = () => {
      setClosingHeight(null);
      setCollapsed(true);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [open, reduce]);

  const cap = typeof openHeight === "number" ? openHeight : Number.POSITIVE_INFINITY;
  const height: CSSProperties["height"] = !open
    ? (collapsed ? 0 : (closingHeight ?? 0))
    : collapsed
      ? 0
      : settled && openHeight === "auto"
        ? "auto"
        : measured === null
          ? openHeight
          : Math.min(measured, cap);

  return (
    <motion.div
      {...props}
      aria-hidden={!open}
      inert={!open}
      initial={false}
      animate={
        reduce
          ? { opacity: open ? 1 : 0 }
          : {
              opacity: open ? 1 : 0,
              // The open clip reaches past the box when the box has a shadow to show. Both ends of
              // the move are written with the same units, so every frame between them is a valid
              // inset and the reveal plays as one; a percentage beside a length would not.
              clipPath: open
                ? (bleed ? "inset(-40px -40px -40px -40px)" : "inset(0 0 0% 0)")
                : (bleed ? "inset(0px 0px 100% 0px)" : "inset(0 0 100% 0)"),
              y: open ? 0 : -4,
            }
      }
      transition={
        transition ?? {
          duration: reduce ? 0 : open ? 0.22 : 0.14,
          ease: EASE_OUT,
        }
      }
      onAnimationComplete={onAnimationComplete}
      className={cn("overflow-hidden", className)}
      style={{
        ...style,
        height,
        // The height is the one thing that moves on its own: opacity, clip and drop are animated
        // by motion, and a CSS transition on `height` alone does not touch them.
        transitionProperty: "height",
        transitionDuration: reduce ? "0ms" : `${open ? GROW_MS : SHRINK_MS}ms`,
        transitionTimingFunction: EASE_OUT_CSS,
        pointerEvents: open ? undefined : "none",
        transformOrigin: "top",
      }}
    >
      <div ref={inner} className="min-w-0">
        {collapsed ? null : (children as ReactNode)}
      </div>
    </motion.div>
  );
}
