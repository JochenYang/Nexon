"use client";

import { motion, type HTMLMotionProps, useReducedMotion } from "motion/react";
import { type CSSProperties, useState } from "react";
import { EASE_OUT } from "@/lib/ease";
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

/**
 * Shared reveal for collapsible agent content: a clip, fade and short drop,
 * never an animated height. The box takes its height as soon as it opens and
 * gives it up only once the closing reveal has played, so the exit is seen
 * and mirrors the entrance.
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
      onAnimationComplete={(definition) => {
        if (!open) setCollapsed(true);
        onAnimationComplete?.(definition);
      }}
      className={cn("overflow-hidden", className)}
      style={{
        ...style,
        height: collapsed ? 0 : openHeight,
        pointerEvents: open ? undefined : "none",
        transformOrigin: "top",
      }}
    >
      {/* Nexon: what is folded away is not drawn. A long conversation has dozens of folded tool
          groups and thoughts, each of them a tool output or a thought with its own rows and code
          tokens; clipped to nothing they still cost every frame and every open of the
          conversation. `collapsed` is set once the closing reveal has played, so the exit is still
          seen, and a box that starts closed never draws its content at all. */}
      {collapsed ? null : children}
    </motion.div>
  );
}
